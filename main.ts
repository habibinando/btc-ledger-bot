// BTC Ledger bot: two-horizon trend following with an exact multi-asset ledger.
//
// The harness sends one candle line at a time (ETH, SOL, RAY) and requires an
// answer before sending the next line. Orders from the previous step fill before
// the first line of the new step, but an order's asset open is only visible when
// that asset's line arrives. The ledger therefore uses a fill barrier: while any
// previous-step order is still unresolved, the bot updates candle history but
// answers HOLD. Once every prior order has filled or been rejected, local BTC,
// quantities and marked equity are synchronized with the engine again.
//
// Strategy: buy on a +1.50% 32-candle trend AND a +0.75% 8-candle trend; sell on a
// -2.50% 8-candle reversal or a flat/down 32-candle trend. Each entry spends 50%
// of total equity; exits request 100%. A 4% drawdown permanently stops new buys
// and liquidates positions. No new entry at or after step 280.
//
// All accounting and signal calculations use BigInt. No randomness, wall clock,
// network, filesystem access, or runtime dependencies. Decisions are deterministic.

const STEP_MS = 15 * 60_000;
const WINDOW_STEPS = 288;
const PRACTICE_START_T = Date.UTC(2026, 11, 1, 0, 15);
const FINAL_START_T = Date.UTC(2026, 11, 11, 12, 15);
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const BPS = 10_000n;

// --- strategy constants ---
const LONG_K = 32;
const SHORT_K = 8;
const ENTRY_BPS = 150;
const SHORT_MIN_BPS = 75;
const EXIT_BPS = 250;
const BUY_PCT = 50;
const SELL_PCT = 100;
const DD_BPS = 400;
const COOLDOWN = 8;
const LATE_STEP = 280;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];
type Side = 'buy' | 'sell';

const ASSET_RANK: Record<Asset, number> = { ETH: 0, SOL: 1, RAY: 2 };
const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  side: Side;
  amount: bigint;
  t: number;
}

interface AssetView {
  closes: bigint[];
  latestClose: bigint | null;
  lastT: number | null;
  qty: bigint;
  pending: PendingOrder | null;
  coolUntil: number;
}

const views = new Map<Asset, AssetView>(
  ASSETS.map((asset) => [asset, {
    closes: [],
    latestClose: null,
    lastT: null,
    qty: 0n,
    pending: null,
    coolUntil: -1,
  }]),
);

let btc = START_PBTC;
let peakE = START_PBTC;
let halted = false;
let t0: number | null = null;
let lastGlobalT: number | null = null;
let lastAssetRank = -1;
const seenAtT = new Set<Asset>();

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(amount: bigint): bigint {
  return (amount * 9970n) / BPS;
}

/** Current BTC equity, marked at each asset's latest close. */
function equity(): bigint {
  let total = btc;
  for (const view of views.values()) {
    if (view.qty > 0n && view.latestClose !== null) {
      total += value(view.qty, view.latestClose);
    }
  }
  return total;
}

function waitingBuySpend(): bigint {
  let total = 0n;
  for (const view of views.values()) {
    if (view.pending?.side === 'buy') total += view.pending.amount;
  }
  return total;
}

function upMoreThan(now: bigint, then: bigint, bps: number): boolean {
  return now * BPS > then * (BPS + BigInt(bps));
}

function downMoreThan(now: bigint, then: bigint, bps: number): boolean {
  return now * BPS < then * (BPS - BigInt(bps));
}

function isAsset(value: unknown): value is Asset {
  return typeof value === 'string' && (ASSETS as readonly string[]).includes(value);
}

function isPositiveIntegerString(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{1,20}$/.test(value) && BigInt(value) > 0n;
}

function getStep(t: number): number {
  // Anchor to the published grading windows: missing opening candles must not
  // shift the step-280 entry cutoff or the cooldown clock.
  for (const start of [PRACTICE_START_T, FINAL_START_T]) {
    if (t >= start && t < start + WINDOW_STEPS * STEP_MS) {
      return Math.floor((t - start) / STEP_MS);
    }
  }
  // Deterministic fallback for local synthetic runs outside the official windows.
  if (t0 === null) t0 = t;
  return Math.floor((t - t0) / STEP_MS);
}

/**
 * The engine's drawdown curve is measured after each step's closes, not after
 * every individual asset line. The prior step is complete when the next timestamp
 * begins. At that instant pending orders for the prior step have not yet filled
 * in the local mirror, so this is exactly the prior step's closing equity.
 */
function finalizePreviousStep(): void {
  const e = equity();
  if (e > peakE) peakE = e;
  if (peakE > 0n && e * BPS < peakE * (BPS - BigInt(DD_BPS))) {
    halted = true;
  }
}

function settleOrder(asset: Asset, order: PendingOrder, open: bigint, fillStep: number): void {
  const view = views.get(asset)!;
  // Remove this order before checking the other buys still awaiting their fills.
  view.pending = null;

  if (order.side === 'buy') {
    const available = btc - waitingBuySpend();
    if (order.amount <= 0n || order.amount > available) return;

    const bought = (afterFee(order.amount) * QTY_PER_UNIT) / open;
    if (bought > 0n) {
      btc -= order.amount;
      view.qty += bought;
    }
    return;
  }

  if (view.qty <= 0n || order.amount <= 0n) return;
  const sold = order.amount < view.qty ? order.amount : view.qty;
  if (sold <= 0n) return;

  btc += afterFee(value(sold, open));
  view.qty -= sold;
  if (view.qty === 0n) {
    // Cooldown begins at the actual fill, not when the sell was requested.
    view.coolUntil = fillStep + COOLDOWN + 1;
  }
}

/**
 * Resolve the previous-step orders that have reached their next open. If a prior
 * asset's line has already been passed without appearing, its order is rejected.
 * If a later asset still has a possible fill line in this step, return true and
 * force HOLD until that line arrives. Orders created at this current timestamp do
 * not activate the barrier; they are waiting for the next step.
 */
function resolvePriorOrders(currentAsset: Asset, t: number, open: bigint, step: number): boolean {
  const currentRank = ASSET_RANK[currentAsset];

  for (const asset of ASSETS) {
    const view = views.get(asset)!;
    const order = view.pending;
    if (order === null || order.t >= t) continue;

    const expectedT = order.t + STEP_MS;
    if (t > expectedT) {
      // The next step has passed: the engine rejected this order for no candle.
      view.pending = null;
      continue;
    }
    if (t < expectedT) continue;

    if (asset === currentAsset) {
      // This is the matching asset's next-step open; settle at this exact price.
      settleOrder(asset, order, open, step);
    } else if (ASSET_RANK[asset] < currentRank) {
      // This asset precedes the current line; its missing candle means no fill.
      view.pending = null;
    }
    // A later-ranked asset may still arrive at this timestamp. Keep its order and
    // let the barrier below prevent decisions until it is resolved or rejected.
  }

  for (const view of views.values()) {
    if (view.pending !== null && view.pending.t < t) return true;
  }
  return false;
}

function parseCandle(line: string): { asset: Asset; t: number; open: bigint; close: bigint } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const candle = parsed as Record<string, unknown>;
  if (!isAsset(candle.asset)) return null;
  if (!Number.isSafeInteger(candle.t) || (candle.t as number) <= 0) return null;
  if (!isPositiveIntegerString(candle.open) || !isPositiveIntegerString(candle.close)) return null;

  return {
    asset: candle.asset,
    t: candle.t as number,
    open: BigInt(candle.open),
    close: BigInt(candle.close),
  };
}

function decide(line: string): object {
  const candle = parseCandle(line);
  if (candle === null) return HOLD;

  const { asset, t, open, close } = candle;
  if (lastGlobalT !== null && t < lastGlobalT) return HOLD;

  if (lastGlobalT === null || t > lastGlobalT) {
    // Finalize the previous timestamp before this step's orders can fill.
    if (lastGlobalT !== null) finalizePreviousStep();
    lastGlobalT = t;
    lastAssetRank = -1;
    seenAtT.clear();
  }

  const rank = ASSET_RANK[asset];
  if (rank <= lastAssetRank || seenAtT.has(asset)) return HOLD;

  const view = views.get(asset)!;
  if (view.lastT !== null && t <= view.lastT) return HOLD;
  view.lastT = t;
  lastAssetRank = rank;
  seenAtT.add(asset);
  view.latestClose = close;
  view.closes.push(close);
  if (view.closes.length > LONG_K + 1) view.closes.shift();

  const step = getStep(t);
  const waitingForPriorFill = resolvePriorOrders(asset, t, open, step);
  if (waitingForPriorFill) return HOLD;

  // Once the barrier clears, every fill from the previous step is known, and the
  // current line's close has been marked. This is the exact as-of-line equity.
  const e = equity();

  if (view.qty > 0n) {
    const n = view.closes.length;
    let shouldSell = halted;
    if (!shouldSell && n > SHORT_K && downMoreThan(close, view.closes[n - 1 - SHORT_K], EXIT_BPS)) {
      shouldSell = true;
    }
    if (!shouldSell && n > LONG_K && close <= view.closes[n - 1 - LONG_K]) {
      shouldSell = true;
    }

    if (shouldSell) {
      const notional = (e * BigInt(SELL_PCT)) / 100n;
      const requestedQty = (notional * QTY_PER_UNIT) / close;
      if (requestedQty > 0n) {
        view.pending = { side: 'sell', amount: requestedQty, t };
        return { action: 'sell', pct: SELL_PCT };
      }
    }
    return HOLD;
  }

  // Never add risk after the global drawdown stop, at/after the late cutoff, or
  // while this asset has a current-step order already waiting to fill.
  if (halted || view.pending !== null || step >= LATE_STEP || step < view.coolUntil) return HOLD;

  const n = view.closes.length;
  if (n > LONG_K && n > SHORT_K) {
    const longUp = upMoreThan(close, view.closes[n - 1 - LONG_K], ENTRY_BPS);
    const shortUp = upMoreThan(close, view.closes[n - 1 - SHORT_K], SHORT_MIN_BPS);
    if (longUp && shortUp) {
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      const available = btc - waitingBuySpend();
      if (spend > 0n && spend <= available) {
        view.pending = { side: 'buy', amount: spend, t };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let newline = rest.indexOf(0x0a); newline !== -1; newline = rest.indexOf(0x0a)) {
      yield rest.subarray(0, newline).toString('utf8');
      rest = rest.subarray(newline + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  let decision: object;
  try {
    decision = decide(line);
  } catch {
    // Malformed input or impossible internal state fails closed to HOLD; a bad
    // line must never terminate the process and invalidate the complete grading run.
    decision = HOLD;
  }
  if (!process.stdout.write(JSON.stringify(decision) + '\n')) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
