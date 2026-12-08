import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STEP = 15 * 60_000;
const START_T = 1_800_000_000_000;

function runBot(lines) {
  const input = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'main.ts'], {
    cwd: root,
    input,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.status, 0, 'bot exited ' + result.status + ': ' + result.stderr);
  assert.equal(result.stderr, '', 'bot must not write diagnostics to stderr');
  const output = result.stdout.trimEnd().split('\n');
  assert.equal(output.length, lines.length, 'one output decision per valid or invalid input line');
  return output.map((line) => JSON.parse(line));
}

function candle(asset, step, close, open = close) {
  return {
    asset,
    t: START_T + step * STEP,
    open: String(open),
    high: String(close > open ? close : open),
    low: String(close < open ? close : open),
    close: String(close),
    volume: '0',
  };
}

function trendPrice(step) {
  const base = 100_000_000_000n;
  return step <= 24 ? base : base + BigInt(step - 24) * 300_000_000n;
}

test('rejects zero or malformed prices without crashing or corrupting later input', () => {
  const lines = [
    { asset: 'ETH', t: START_T, open: '0', close: '100', volume: '0' },
    { asset: 'ETH', t: START_T + STEP, open: '100', close: '0', volume: '0' },
    candle('ETH', 2, 100_000_000_000n),
  ];
  const decisions = runBot(lines);
  assert.deepEqual(decisions, [
    { action: 'hold' },
    { action: 'hold' },
    { action: 'hold' },
  ]);
});

test('serializes orders across assets and waits for the pending asset open', () => {
  const lines = [];
  for (let step = 0; step <= 32; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, trendPrice(step)));
  }
  // RAY's signal arrives last at step 32 and is the only entry order.
  lines.push(candle('ETH', 33, 100_000_000_000n));
  lines.push(candle('SOL', 33, 100_000_000_000n));
  lines.push(candle('RAY', 33, trendPrice(33)));
  // The position is RAY-only. Later ETH/SOL lines must never create a second order.
  lines.push(candle('ETH', 34, 100_000_000_000n));
  lines.push(candle('SOL', 34, 100_000_000_000n));
  lines.push(candle('RAY', 34, trendPrice(34)));

  const decisions = runBot(lines);
  const buys = decisions
    .map((decision, index) => ({ decision, index }))
    .filter(({ decision }) => decision.action === 'buy');
  assert.equal(buys.length, 1, 'only one global entry can be outstanding');
  assert.equal(buys[0].index, 32 * 3 + 2, 'entry is on the RAY signal line');
  assert.deepEqual(decisions.slice(33 * 3, 33 * 3 + 2), [
    { action: 'hold' },
    { action: 'hold' },
  ], 'earlier asset lines wait until the RAY open is visible');
  assert.deepEqual(decisions[33 * 3 + 2], { action: 'hold' }, 'RAY fill settles without another entry');
  assert.deepEqual(decisions.slice(34 * 3), [
    { action: 'hold' },
    { action: 'hold' },
    { action: 'hold' },
  ], 'no concurrent positions are opened');
});

test('drawdown guard liquidates globally and permanently blocks re-entry', () => {
  const lines = [];
  for (let step = 0; step <= 33; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, trendPrice(step)));
  }
  // A sharp close decline after entry breaches the 4% equity drawdown threshold.
  lines.push(candle('ETH', 34, 100_000_000_000n));
  lines.push(candle('SOL', 34, 100_000_000_000n));
  lines.push(candle('RAY', 34, 90_000_000_000n));
  // The next step settles the sell at the RAY open, after ETH/SOL lines are held.
  lines.push(candle('ETH', 35, 100_000_000_000n));
  lines.push(candle('SOL', 35, 100_000_000_000n));
  lines.push(candle('RAY', 35, 90_000_000_000n));
  // Future strong RAY trend signals must not restart the bot after the global stop.
  for (let step = 36; step <= 70; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, 110_000_000_000n + BigInt(step - 70) * 100_000_000n));
  }

  const decisions = runBot(lines);
  const sellIndices = decisions
    .map((decision, index) => ({ decision, index }))
    .filter(({ decision }) => decision.action === 'sell')
    .map(({ index }) => index);
  assert.equal(sellIndices.length, 1, 'drawdown causes exactly one liquidation order');
  assert.equal(sellIndices[0], 34 * 3 + 2, 'liquidation is decided on the held RAY close');
  const finalStepStart = 36 * 3;
  assert.equal(
    decisions.slice(finalStepStart).some((decision) => decision.action === 'buy'),
    false,
    'no buy is allowed after a global drawdown stop',
  );
});

test('same input produces byte-identical action logs', () => {
  const lines = [];
  for (let step = 0; step <= 35; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, trendPrice(step)));
  }
  const first = runBot(lines);
  const second = runBot(lines);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test('an order for an asset missing on the next step is rejected, not carried forward', () => {
  const lines = [];
  for (let step = 0; step <= 32; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, trendPrice(step)));
  }
  // RAY buy is pending. RAY has no candle in the immediate next step, so no fill.
  lines.push(candle('ETH', 33, 100_000_000_000n));
  lines.push(candle('SOL', 33, 100_000_000_000n));
  // At step 34 the stale order must be cleared before RAY is considered again.
  lines.push(candle('ETH', 34, 100_000_000_000n));
  lines.push(candle('SOL', 34, 100_000_000_000n));
  lines.push(candle('RAY', 34, trendPrice(34)));

  const decisions = runBot(lines);
  assert.deepEqual(decisions[32 * 3 + 2], { action: 'buy', pct: 50 });
  assert.deepEqual(decisions[33 * 3], { action: 'hold' });
  assert.deepEqual(decisions[33 * 3 + 1], { action: 'hold' });
  assert.deepEqual(decisions.at(-1), { action: 'buy', pct: 50 }, 'the unfilled order is retried from a flat ledger');
});

test('missing candles at the start of the final window do not shift the late-entry cutoff', () => {
  const finalStart = Date.UTC(2026, 11, 11, 12, 15);
  const lines = [];
  // Steps 0 and 1 are absent. The first observed candle is actual phase step 2.
  for (let step = 2; step <= 279; step += 1) {
    lines.push({
      asset: 'RAY',
      t: finalStart + step * STEP,
      open: '100000000000',
      high: '100000000000',
      low: '100000000000',
      close: '100000000000',
      volume: '0',
    });
  }
  // This candle creates a valid two-horizon signal, but it is already step 280.
  lines.push({
    asset: 'RAY',
    t: finalStart + 280 * STEP,
    open: '102000000000',
    high: '102000000000',
    low: '102000000000',
    close: '102000000000',
    volume: '0',
  });
  const decisions = runBot(lines);
  assert.deepEqual(decisions.at(-1), { action: 'hold' }, 'late-entry cutoff is tied to the phase start, not first observed candle');
});
