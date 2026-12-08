import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STEP_MS = 15 * 60_000;
const START_T = 1_800_000_000_000;
const SCALE = 1_000_000_000_000n;
const START_BTC = SCALE;
const FEE_NUM = 9970n;
const BPS = 10_000n;
const ASSETS = ['ETH', 'SOL', 'RAY'];

function floorDiv(n, d) {
  assert.ok(d > 0n);
  return n / d;
}

function assetPrice(step, offset) {
  const phase = (step + offset) % 120;
  const base = 100_000_000_000n;
  let factorBps;
  if (phase < 32) {
    factorBps = 10_000;
  } else if (phase < 58) {
    factorBps = 10_000 + (phase - 32) * 105;
  } else if (phase < 76) {
    factorBps = 12_730 - (phase - 58) * 145;
  } else if (phase < 94) {
    factorBps = 10_120;
  } else {
    factorBps = 10_120 + (phase - 94) * 125;
  }
  return (base * BigInt(factorBps)) / BPS;
}

function buildDataset() {
  const rows = [];
  const byStep = new Map();
  for (let step = 0; step < 288; step += 1) {
    const candles = new Map();
    ASSETS.forEach((asset, rank) => {
      // A deterministic sparse feed exercises next-step no-candle rejection.
      if ((step + rank * 11) % 53 === 0) return;
      const close = assetPrice(step, rank * 9);
      const previous = step === 0 ? close : assetPrice(step - 1, rank * 9);
      const open = previous;
      const candle = {
        asset,
        t: START_T + step * STEP_MS,
        open: String(open),
        high: String(open > close ? open : close),
        low: String(open < close ? open : close),
        close: String(close),
        volume: '0',
      };
      rows.push(candle);
      candles.set(asset, candle);
    });
    byStep.set(step, candles);
  }
  return { rows, byStep };
}

function runBot(rows) {
  const input = rows.map((row) => JSON.stringify(row)).join('\\n') + '\\n';
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'main.ts'], {
    cwd: root,
    input,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(run.status, 0, `bot exited ${run.status}: ${run.stderr}`);
  assert.equal(run.stderr, '', 'bot must not write diagnostics to stderr');
  const lines = run.stdout.trimEnd().split('\\n');
  assert.equal(lines.length, rows.length, 'one response per input candle');
  return lines.map((line) => JSON.parse(line));
}

/**
 * Independent reference replay of the make.fun BTC Ledger rules. It consumes the
 * bot's decisions but owns its own cash, quantities, pending orders and candle marks.
 */
function replayReference(rows, decisions, byStep) {
  let btc = START_BTC;
  const qty = new Map(ASSETS.map((asset) => [asset, 0n]));
  const latestClose = new Map();
  let pending = [];
  let decisionIndex = 0;
  let filled = 0;
  let rejectedMissing = 0;
  let rejectedFunds = 0;
  let rejectedNoPosition = 0;
  let rejectedZero = 0;
  let peak = START_BTC;
  let worstDrawdownNumerator = 0n;
  let worstDrawdownDenominator = 1n;

  const value = (q, p) => floorDiv(q * p, SCALE);
  const afterFee = (amount) => floorDiv(amount * FEE_NUM, BPS);
  const equity = () => {
    let total = btc;
    for (const asset of ASSETS) {
      const q = qty.get(asset);
      const p = latestClose.get(asset);
      if (q > 0n && p !== undefined) total += value(q, p);
    }
    return total;
  };

  for (let step = 0; step < 288; step += 1) {
    const candles = byStep.get(step);
    const previousOrders = pending;
    pending = [];

    // Engine fills all orders from the previous step in the order they were issued.
    for (let orderIndex = 0; orderIndex < previousOrders.length; orderIndex += 1) {
      const order = previousOrders[orderIndex];
      const candle = candles.get(order.asset);
      if (!candle) {
        rejectedMissing += 1;
        continue;
      }

      if (order.side === 'buy') {
        const otherWaiting = previousOrders.slice(orderIndex + 1).reduce(
          (sum, item) => sum + (item.side === 'buy' ? item.amount : 0n),
          0n,
        );
        const available = btc - otherWaiting;
        if (order.amount > available) {
          rejectedFunds += 1;
          continue;
        }
        const bought = floorDiv(afterFee(order.amount) * SCALE, BigInt(candle.open));
        if (bought === 0n) {
          rejectedZero += 1;
          continue;
        }
        btc -= order.amount;
        qty.set(order.asset, qty.get(order.asset) + bought);
        filled += 1;
      } else {
        const held = qty.get(order.asset);
        if (held === 0n) {
          rejectedNoPosition += 1;
          continue;
        }
        const sold = order.amount < held ? order.amount : held;
        if (sold === 0n) {
          rejectedZero += 1;
          continue;
        }
        btc += afterFee(value(sold, BigInt(candle.open)));
        qty.set(order.asset, held - sold);
        filled += 1;
      }
    }

    for (const asset of ASSETS) {
      const candle = candles.get(asset);
      if (!candle) continue;
      latestClose.set(asset, BigInt(candle.close));
      const decision = decisions[decisionIndex++];
      assert.ok(decision && typeof decision === 'object', 'decision must be a JSON object');
      const action = decision.action;
      if (action === 'hold') {
        assert.deepEqual(decision, { action: 'hold' });
        continue;
      }
      assert.ok(action === 'buy' || action === 'sell', `unknown action ${String(action)}`);
      assert.ok(Number.isInteger(decision.pct) && decision.pct >= 20 && decision.pct <= 100,
        'trade percent must be an integer in [20, 100]');

      const e = equity();
      const notional = floorDiv(e * BigInt(decision.pct), 100n);
      if (action === 'buy') {
        const spendReserved = pending.reduce(
          (sum, item) => sum + (item.side === 'buy' ? item.amount : 0n),
          0n,
        );
        const available = btc - spendReserved;
        if (notional > available) {
          rejectedFunds += 1;
          continue;
        }
        pending.push({ side: 'buy', asset, amount: notional, decisionStep: step });
      } else {
        const requested = floorDiv(notional * SCALE, BigInt(candle.close));
        if (requested === 0n || qty.get(asset) === 0n) {
          rejectedNoPosition += 1;
          continue;
        }
        pending.push({ side: 'sell', asset, amount: requested, decisionStep: step });
      }
    }

    const e = equity();
    if (e > peak) peak = e;
    // Store the worst drawdown as max((peak - e) / peak) using exact products.
    const ddN = peak - e;
    const ddD = peak;
    if (ddN * worstDrawdownDenominator > worstDrawdownNumerator * ddD) {
      worstDrawdownNumerator = ddN;
      worstDrawdownDenominator = ddD;
    }
    assert.ok(btc >= 0n, 'reference engine BTC cash must never become negative');
    for (const asset of ASSETS) assert.ok(qty.get(asset) >= 0n, `${asset} quantity must not become negative`);
  }

  assert.equal(decisionIndex, decisions.length, 'all bot decisions consumed exactly once');

  // At the end the engine force-sells every still-held position at its latest close.
  for (const asset of ASSETS) {
    const held = qty.get(asset);
    const close = latestClose.get(asset);
    if (held > 0n && close !== undefined) {
      btc += afterFee(value(held, close));
      qty.set(asset, 0n);
    }
  }
  return {
    filled,
    rejectedMissing,
    rejectedFunds,
    rejectedNoPosition,
    rejectedZero,
    finalBtc: btc,
    worstDrawdownNumerator,
    worstDrawdownDenominator,
  };
}

test('288-step deterministic replay produces valid fills with no ledger-induced order rejections', () => {
  const { rows, byStep } = buildDataset();
  const first = runBot(rows);
  const second = runBot(rows);
  assert.deepEqual(first, second, 'the action log must be byte-for-byte deterministic');

  const result = replayReference(rows, first, byStep);
  assert.ok(result.filled >= 1, 'bot must make at least one filled trade');
  assert.ok(result.rejectedMissing >= 0, 'missing-candle rejections are permitted by the protocol');
  assert.equal(result.rejectedFunds, 0, 'bot must reserve cash correctly for concurrent pending buys');
  assert.equal(result.rejectedNoPosition, 0, 'bot must not sell assets it does not hold');
  assert.equal(result.rejectedZero, 0, 'bot must not submit zero-sized trades');
  assert.ok(result.finalBtc > 0n, 'final BTC must remain positive');
});
