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
  assert.equal(output.length, lines.length, 'one output decision per input line');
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

function lineIndex(step, assetRank) {
  return step * 3 + assetRank;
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

test('allows concurrent entries but waits for every previous-step fill before acting', () => {
  const lines = [];
  for (let step = 0; step <= 32; step += 1) {
    lines.push(candle('ETH', step, trendPrice(step)));
    lines.push(candle('SOL', step, trendPrice(step)));
    lines.push(candle('RAY', step, 100_000_000_000n));
  }
  // Both ETH and SOL qualify on step 32. Each may reserve half of the BTC balance.
  // ETH gaps down at the next open/close. Its exit signal must not be evaluated
  // until the still-pending SOL order has also reached (or missed) its next open.
  lines.push(candle('ETH', 33, 90_000_000_000n, trendPrice(33)));
  lines.push(candle('SOL', 33, trendPrice(33)));
  lines.push(candle('RAY', 33, 100_000_000_000n));
  // The step-33 close is now below the global drawdown threshold. At step 34 the
  // global stop must liquidate both positions, even though SOL's own trend is up.
  lines.push(candle('ETH', 34, 90_000_000_000n));
  lines.push(candle('SOL', 34, trendPrice(34)));
  lines.push(candle('RAY', 34, 100_000_000_000n));
  // Fill the sells, then provide strong RAY signals; a permanent global halt forbids buys.
  for (let step = 35; step <= 70; step += 1) {
    lines.push(candle('ETH', step, 90_000_000_000n));
    lines.push(candle('SOL', step, trendPrice(step)));
    lines.push(candle('RAY', step, trendPrice(step)));
  }

  const decisions = runBot(lines);
  assert.deepEqual(decisions[lineIndex(32, 0)], { action: 'buy', pct: 50 });
  assert.deepEqual(decisions[lineIndex(32, 1)], { action: 'buy', pct: 50 });
  assert.deepEqual(decisions[lineIndex(32, 2)], { action: 'hold' }, 'the cash balance is fully reserved');
  assert.deepEqual(decisions[lineIndex(33, 0)], { action: 'hold' }, 'ETH cannot act while the prior SOL fill is unknown');
  assert.deepEqual(decisions[lineIndex(33, 1)], { action: 'hold' }, 'SOL fill is settled before any new action');
  assert.deepEqual(decisions[lineIndex(34, 0)], { action: 'sell', pct: 100 });
  assert.deepEqual(decisions[lineIndex(34, 1)], { action: 'sell', pct: 100 }, 'global stop sells the second asset too');
  assert.equal(
    decisions.slice(lineIndex(35, 0)).some((decision) => decision.action === 'buy'),
    false,
    'no asset may reopen after the global drawdown stop',
  );
});

test('settles fills at the matching asset open and does not carry an order past a missing candle', () => {
  const lines = [];
  for (let step = 0; step <= 32; step += 1) {
    lines.push(candle('ETH', step, 100_000_000_000n));
    lines.push(candle('SOL', step, 100_000_000_000n));
    lines.push(candle('RAY', step, trendPrice(step)));
  }
  // RAY buys on step 32, but has no candle at the immediate next step.
  lines.push(candle('ETH', 33, 100_000_000_000n));
  lines.push(candle('SOL', 33, 100_000_000_000n));
  // At step 34, the stale RAY order is rejected before a new signal is considered.
  lines.push(candle('ETH', 34, 100_000_000_000n));
  lines.push(candle('SOL', 34, 100_000_000_000n));
  lines.push(candle('RAY', 34, trendPrice(34)));

  const decisions = runBot(lines);
  assert.deepEqual(decisions[lineIndex(32, 2)], { action: 'buy', pct: 50 });
  assert.deepEqual(decisions[lineIndex(33, 0)], { action: 'hold' });
  assert.deepEqual(decisions[lineIndex(33, 1)], { action: 'hold' });
  assert.deepEqual(decisions.at(-1), { action: 'buy', pct: 50 }, 'rejected order is cleared and a new buy can be sent');
});

test('same input produces byte-identical action logs', () => {
  const lines = [];
  for (let step = 0; step <= 40; step += 1) {
    lines.push(candle('ETH', step, trendPrice(step)));
    lines.push(candle('SOL', step, trendPrice(step)));
    lines.push(candle('RAY', step, 100_000_000_000n));
  }
  const first = runBot(lines);
  const second = runBot(lines);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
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
  // This creates a valid trend signal, but the published phase step is already 280.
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
  assert.deepEqual(decisions.at(-1), { action: 'hold' }, 'late-entry cutoff is tied to phase start, not first observed candle');
});
