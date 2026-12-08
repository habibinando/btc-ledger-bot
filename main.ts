// BTC Ledger bot: multi-candle trend following against BTC, with a drawdown guard.
//
// How it decides, one candle line at a time:
//   - Every price is a BigInt in pBTC; no float ever touches a price. A return over K
//     candles is tested by cross-multiplication (close_now * 10000 against
//     close_then * (10000 + bps)), so no division and no rounding decide anything.
//   - It buys an asset it does not hold when the trend is up on two horizons at once:
//     the close is up more than ENTRY_BPS over the last LONG_K candles AND up more
//     than SHORT_MIN_BPS over the last SHORT_K candles. That two-horizon check is
//     the whole edge over the baseline momentum bot, which flips on a single candle
//     and pays the 0.3% fee 440 times.
//   - It sells everything it holds of an asset when the short horizon turns down more
//     than EXIT_BPS, or the long horizon turns flat-to-down. It never sells a part:
//     a partial exit leaves a stub that keeps bleeding fees on the next flip.
//   - It tracks its own BTC balance, quantities and pending orders exactly the way
//     the ledger fills them (fill at the next candle's open, 0.3% fee), so it knows
//     its total holdings E and its running peak. When E falls DD_BPS below its peak
//     it sells every position at once: the score is final BTC times (1 - worst
//     drawdown), so capping the drawdown is worth as much as the return itself.
//   - It never buys after step 280 (the last two hours): a late buy fills once and
//     is force-sold at the final close, paying the round-trip fee for one candle.
//   - After selling an asset it waits COOLDOWN candles before buying it again, so a
//     whipsaw cannot make it pay the round-trip fee twice in a row.
//   - One decision per line, in lockstep; nothing on stderr; exits on stdin EOF.
//
// Deterministic: no randomness, no clock, no network, no file reads. Two runs over
// the same candles give byte-identical answers.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const BPS = 10_000n;

// --- tuned constants (see STRATEGY.md) ---
const LONG_K = 32; // long horizon, candles (8 hours)
const SHORT_K = 8; // short horizon, candles (2 hours)
const ENTRY_BPS = 150; // long-horizon rise needed to enter: +1.50%
const SHORT_MIN_BPS = 75; // short-horizon rise needed to confirm the entry
const EXIT_BPS = 250; // short-horizon fall that exits: -2.50%
const BUY_PCT = 50; // percent of total holdings spent per entry
const DD_BPS = 400; // equity drawdown guard: -4.00% from peak sells all
const COOLDOWN = 8; // candles to wait before re-buying an asset just sold
const LATE_STEP = 280; // no new buys at or after this step

const HOLD = { action: 'hold' } as const;

/** One asset's view: close history, what it holds, the order waiting to fill. */
interface AssetView {
  closes: bigint[];
  qty: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  coolUntil: number;
}

const views = new Map<string, AssetView>();
let btc = START_PBTC;
let peakE = START_PBTC;
let t0: number | null = null;

/** floor(q * p / 10^12): the pBTC q units are worth at price p. */
function value(q: bigint, p: bigint): bigint {
  return (q * p) / QTY_PER_UNIT;
}

function afterFee(x: bigint): bigint {
  return (x * 9970n) / BPS;
}

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) {
    if (v.qty > 0n && v.closes.length > 0) e += value(v.qty, v.closes[v.closes.length - 1]);
  }
  return e;
}

/** True when close_now is up more than `bps` basis points over close_then. */
function upMoreThan(now: bigint, then: bigint, bps: number): boolean {
  return now * BPS > then * (BPS + BigInt(bps));
}

/** True when close_now is down more than `bps` basis points under close_then. */
function downMoreThan(now: bigint, then: bigint, bps: number): boolean {
  return now * BPS < then * (BPS - BigInt(bps));
}

/** True when close_now is up at all over close_then. */
function upAtAll(now: bigint, then: bigint): boolean {
  return now > then;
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

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tt = t as number;
  if (t0 === null) t0 = tt;
  const step = Math.floor((tt - t0) / STEP_MS);
  const o = BigInt(open);
  const k = BigInt(close);

  let v = views.get(asset as string);
  if (v === undefined) views.set(asset as string, (v = { closes: [], qty: 0n, pending: null, coolUntil: -1 }));

  // The order decided on this asset's previous line filled at this candle's open
  // only when this is the very next step; otherwise it was rejected (no_candle).
  if (v.pending !== null) {
    if (tt === v.pending.t + STEP_MS) {
      if (v.pending.side === 'buy') {
        const q = (afterFee(v.pending.amount) * QTY_PER_UNIT) / o;
        if (q > 0n) {
          btc -= v.pending.amount;
          v.qty += q;
        }
      } else {
        btc += afterFee(value(v.pending.amount, o));
        v.qty -= v.pending.amount;
      }
    }
    v.pending = null;
  }
  v.closes.push(k);
  if (v.closes.length > LONG_K + 1) v.closes.shift();

  // Update the equity peak with this line's closes in, then check the guard.
  const e = equity();
  if (e > peakE) peakE = e;
  const inDrawdown = peakE > 0n && e * BPS < peakE * (BPS - BigInt(DD_BPS));

  if (v.qty > 0n) {
    // Holding: exit on reversal, on a dead long trend, or on the drawdown guard.
    const n = v.closes.length;
    let exit = inDrawdown;
    if (!exit && n > SHORT_K && downMoreThan(k, v.closes[n - 1 - SHORT_K], EXIT_BPS)) exit = true;
    if (!exit && n > LONG_K && !upAtAll(k, v.closes[n - 1 - LONG_K])) exit = true;
    if (exit) {
      v.pending = { side: 'sell', t: tt, amount: v.qty };
      // A drawdown-guard exit is a regime alarm, not a routine flip: stay out
      // far longer afterwards so the guard cannot whipsaw the bot in and out.
      v.coolUntil = step + (inDrawdown ? 48 : COOLDOWN);
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Not holding: enter only on a two-horizon uptrend, in time, off cooldown.
  if (v.pending !== null || step >= LATE_STEP || step < v.coolUntil) return HOLD;
  const n = v.closes.length;
  if (n > LONG_K && n > SHORT_K) {
    const longUp = upMoreThan(k, v.closes[n - 1 - LONG_K], ENTRY_BPS);
    const shortUp = upMoreThan(k, v.closes[n - 1 - SHORT_K], SHORT_MIN_BPS);
    if (longUp && shortUp) {
      // Spend is floor(E * BUY_PCT / 100), exactly as the ledger sizes a buy.
      const spend = (equity() * BigInt(BUY_PCT)) / 100n;
      const waiting = [...views.values()].reduce(
        (s, w) => (w.pending !== null && w.pending.side === 'buy' ? s + w.pending.amount : s),
        0n,
      );
      if (spend > 0n && spend <= btc - waiting) {
        v.pending = { side: 'buy', t: tt, amount: spend };
        return { action: 'buy', pct: BUY_PCT };
      }
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
