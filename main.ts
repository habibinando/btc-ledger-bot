// BTC Ledger bot: serialized two-horizon trend following with an exact local ledger.
//
// The harness sends one asset candle at a time and requires the answer before the
// next line. The engine fills every order from the previous step before the first
// line of the new step, but the bot sees each asset's open only when that asset's
// line arrives. A multi-position local ledger therefore cannot know all cross-asset
// fills when answering the first line. This bot deliberately keeps at most one
// position and one global pending order. It waits for that order's asset line before
// making another decision, so its BTC balance, quantity and equity remain exact.
//
// Strategy signals are unchanged from the original version:
//   - Enter when close is up >1.50% over 32 candles AND >0.75% over 8 candles.
//   - Exit when close is down >2.50% over 8 candles OR not up over 32 candles.
//   - Spend 50% of equity on entry; sell 100% on exit.
//   - A 4% global drawdown trips a permanent halt and liquidates the one position.
//   - Do not open a new position at or after step 280.
//
// Prices and quantities use BigInt only. No randomness, clock, network or file reads.
// Exactly one deterministic JSON decision is emitted for every input line.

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
const BUY_PCT = 50; // Valid engine order size: 20..100 inclusive.
const DD_BPS = 400;
const COOLDOWN = 8;
const LATE_STEP = 280;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const HOLD = { action: 'hold' } as const;
type Side = 'buy' | 'sell';

interface AssetView {
  closes: bigint[];
  latestClose: bigint | null;
  lastT: number | null;
  coolUntil: number;
}

interface PendingOrder {
  side: Side;
  asset: Asset;
  /** Buy: BTC spend. Sell: asset quantity requested by the engine at decision time. */
  amount: bigint;
  t: number;
}

const views = new Map<Asset, AssetView>(
  ASSETS.map((asset) => [asset, { closes: [], latestClose: null, lastT: null, coolUntil: -1 }]),
);

let btc = START_PBTC;
let positionAsset: Asset | null = null;
let positionQty = 0n;
let pending: PendingOrder | null = null;
let peakE = START_PBTC;
let halted = false;
let t0: number | null = null;
let lastGlobalT: number | null = null;
const seenAtT = new Set<Asset>();

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(amount: bigint): bigint {
  return (amount * 9970n) / BPS;
}

function equity(): bigint {
  if (positionAsset === null || positionQty === 0n) return btc;
  const latest = views.get(positionAsset)?.latestClose;
  return latest === null || latest === undefined ? btc : btc + value(positionQty, latest);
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
  // Use the known phase boundary so missing candles at the start of a window do
  // not shift the late-entry cutoff or cooldown clock. Keep a deterministic fallback
  // for local/synthetic runs outside the two published grading windows.
  for (const start of [PRACTICE_START_T, FINAL_START_T]) {
    if (t >= start && t < start + WINDOW_STEPS * STEP_MS) {
      return Math.floor((t - start) / STEP_MS);
    }
  }
  if (t0 === null) t0 = t;
  return Math.floor((t - t0) / STEP_MS);
}

/**
 * Resolve the one pending order only when its asset's next-step candle is visible.
 *
 * On earlier asset lines in that same step we cannot know its fill open yet, so we
 * must HOLD. If the next step has passed without that asset's candle, the engine
 * rejected the order (no candle on the next step); clear it without changing the
 * ledger. This mirrors the rule that a missing next-step candle does not fill.
 */
function settlePending(asset: Asset, t: number, open: bigint, step: number): 'settled' | 'waiting' | 'none' {
  if (pending === null) return 'none';

  const expectedT = pending.t + STEP_MS;
  if (t < expectedT) return 'waiting';

  if (t === expectedT) {
    if (asset !== pending.asset) return 'waiting';

    const order = pending;
    pending = null;

    if (order.side === 'buy') {
      // The engine spends the requested BTC amount only if the exact quantity is >0.
      if (order.amount <= 0n || order.amount > btc) return 'settled';
      const bought = (afterFee(order.amount) * QTY_PER_UNIT) / open;
      if (bought > 0n) {
        btc -= order.amount;
        // The single-position invariant is checked defensively. An impossible local
        // state must fail closed instead of corrupting the mirrored ledger.
        if (positionAsset === null && positionQty === 0n) {
          positionAsset = order.asset;
          positionQty = bought;
        } else {
          halted = true;
        }
      }
    } else {
      if (positionAsset !== order.asset || positionQty <= 0n) return 'settled';
      const sold = order.amount < positionQty ? order.amount : positionQty;
      if (sold > 0n) {
        btc += afterFee(value(sold, open));
        positionQty -= sold;
        if (positionQty === 0n) {
          positionAsset = null;
          views.get(order.asset)!.coolUntil = step + COOLDOWN + 1;
        }
      }
    }
    return 'settled';
  }

  // The expected step has passed, and therefore the pending asset had no candle at
  // that step. The house engine rejects rather than carrying the order forward.
  pending = null;
  return 'settled';
}

function parseCandle(line: string): { asset: Asset; t: number; open: bigint; close: bigint } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const c = parsed as Record<string, unknown>;
  if (!isAsset(c.asset)) return null;
  if (!Number.isSafeInteger(c.t) || (c.t as number) <= 0) return null;
  if (!isPositiveIntegerString(c.open) || !isPositiveIntegerString(c.close)) return null;
  return { asset: c.asset, t: c.t as number, open: BigInt(c.open), close: BigInt(c.close) };
}

function decide(line: string): object {
  const candle = parseCandle(line);
  if (candle === null) return HOLD;

  const { asset, t, open, close } = candle;
  if (lastGlobalT !== null && t < lastGlobalT) return HOLD;
  if (lastGlobalT === null || t > lastGlobalT) {
    lastGlobalT = t;
    seenAtT.clear();
  }
  if (seenAtT.has(asset)) return HOLD;
  seenAtT.add(asset);

  const view = views.get(asset)!;
  if (view.lastT !== null && t <= view.lastT) return HOLD;
  view.lastT = t;
  view.latestClose = close;
  view.closes.push(close);
  if (view.closes.length > LONG_K + 1) view.closes.shift();

  const step = getStep(t);
  const settlement = settlePending(asset, t, open, step);

  // An order can be pending across the earlier asset lines of its fill step. Until
  // the matching asset line supplies its open, no other trade decision is safe.
  if (settlement === 'waiting' || pending !== null) return HOLD;

  // With one position, equity changes only when the held asset's close changes.
  // Updating on every line is harmless on unrelated assets and matches the engine's
  // as-of-line equity because the held asset remains marked at its latest close.
  let e = equity();
  if (e > peakE) peakE = e;
  const inDrawdown = peakE > 0n && e * BPS < peakE * (BPS - BigInt(DD_BPS));
  if (inDrawdown) halted = true;

  if (positionAsset !== null && positionQty > 0n) {
    // Other assets cannot change a single held position's valuation or trend.
    if (asset !== positionAsset) return HOLD;

    const n = view.closes.length;
    let exit = halted || inDrawdown;
    if (!exit && n > SHORT_K && downMoreThan(close, view.closes[n - 1 - SHORT_K], EXIT_BPS)) exit = true;
    if (!exit && n > LONG_K && close <= view.closes[n - 1 - LONG_K]) exit = true;

    if (exit) {
      // Match the engine's exact sell amount for pct=100 at decision-time equity
      // and latest close. The engine caps this at the whole position if larger.
      const requested = (e * QTY_PER_UNIT) / close;
      const amount = requested < positionQty ? requested : positionQty;
      if (amount > 0n) {
        pending = { side: 'sell', asset, amount, t };
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }

  // A drawdown stop is global and permanent. No asset can reopen after it fires.
  if (halted || inDrawdown || step >= LATE_STEP) return HOLD;
  if (step < view.coolUntil) return HOLD;

  const n = view.closes.length;
  if (n > LONG_K && n > SHORT_K) {
    const longUp = upMoreThan(close, view.closes[n - 1 - LONG_K], ENTRY_BPS);
    const shortUp = upMoreThan(close, view.closes[n - 1 - SHORT_K], SHORT_MIN_BPS);
    if (longUp && shortUp) {
      // No other order or position exists, so E is the exact available BTC equity.
      e = equity();
      const spend = (e * BigInt(BUY_PCT)) / 100n;
      if (spend > 0n && spend <= btc) {
        pending = { side: 'buy', asset, amount: spend, t };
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
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  let decision: object;
  try {
    decision = decide(line);
  } catch {
    // Invalid data or an impossible internal state must produce a safe HOLD, not
    // terminate the process and fail the entire grading run.
    decision = HOLD;
  }
  if (!process.stdout.write(JSON.stringify(decision) + '\n')) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
