# STRATEGY.md — BTC Ledger bot

## The idea in one paragraph

This bot is a **two-horizon trend follower** on ETH, SOL and RAY quoted in BTC.
It only buys an asset when the trend is up on two horizons at once — up more
than 1.50% over the last 32 candles (8 hours) **and** up more than 0.75% over
the last 8 candles (2 hours) — and it only sells when the trend is clearly
dead: the short horizon falls more than 2.50% or the long horizon stops rising.
It sizes each entry at 50% of total holdings, holds at most one position per
asset, and carries an equity drawdown guard that liquidates everything if
total holdings fall 4.00% below their running peak. The score is final BTC
times (1 − worst drawdown), so the guard and the slow exits matter as much as
the entries: a bot that chases every 15-minute wiggle pays the 0.3% fee on
every round trip and bleeds out, which is exactly what the baseline momentum
bot does (440 trades, score 0.621 on the practice window).

## How it decides, one candle line at a time

Input per line: one closed 15-minute candle, prices as integer strings in
pBTC per unit. Output per line: exactly one of `{"action":"hold"}`,
`{"action":"buy","pct":N}`, `{"action":"sell","pct":N}`.

- **Buy** (only when not holding the asset, not cooling down, before step
  280): long return over 32 candles > +1.50% **and** short return over 8
  candles > +0.75%. Spend is 50% of total holdings E (BTC balance + all
  positions at latest close). A buy fills at the asset's next candle open.
- **Sell** (only when holding): short return over 8 candles < −2.50%, or
  long return over 32 candles ≤ 0%, or the drawdown guard fires. Always
  `sell 100` — a partial exit leaves a stub that keeps bleeding fees on the
  next flip.
- **Drawdown guard**: the bot tracks its own BTC balance, quantities and
  pending orders exactly the way the ledger fills them (fill at next open,
  0.3% fee), so it knows its total holdings E and its running peak. If E
  falls 4.00% below peak, it sells every position at once and then stays out
  of that asset for 48 candles, so the guard cannot whipsaw it in and out.
  (A tight guard was tested at 1.50% and was a disaster — 68 trades, score
  0.932 — because normal pullbacks kept tripping it and the bot re-entered
  immediately. The loose 4.00% guard never fired on the practice window; it
  is insurance for the unseen final window, not a profit lever.)
- **Cooldown**: after any sell, the asset cannot be re-bought for 8 candles.
- **Late entries**: no new buys at or after step 280 — a late buy fills once
  and is force-sold at the final close, paying the round-trip fee for a
  single candle of exposure.

## Exactness

All prices are `BigInt` in pBTC; no float ever touches a price. A return is
tested by cross-multiplication (`close_now * 10000` against
`close_then * (10000 + bps)`), so no division and no rounding decide
anything. The bot is fully deterministic: no randomness, no clock, no
network, no file reads. Two runs over the same candles give byte-identical
answers (verified on the practice window).

## Parameters (chosen by backtest, not fitted to one wiggle)

| Parameter | Value | Meaning |
| --- | --- | --- |
| LONG_K | 32 candles | Long horizon (8 h) |
| SHORT_K | 8 candles | Short horizon (2 h) |
| ENTRY_BPS | 150 | Long-horizon rise to enter (+1.50%) |
| SHORT_MIN_BPS | 75 | Short-horizon rise to confirm (+0.75%) |
| EXIT_BPS | 250 | Short-horizon fall to exit (−2.50%) |
| BUY_PCT | 50 | % of total holdings per entry |
| DD_BPS | 400 | Equity drawdown guard (−4.00% from peak) |
| COOLDOWN | 8 candles | Wait after a sell before re-buying |
| LATE_STEP | 280 | No new buys at/after this step |

Tuning was a small grid (long horizon 16/24/32 × entry 100–300 bps, then
size 25–50%, exit 100–250 bps, guard 150–400 bps), and the final values sit
on a plateau: neighbouring settings score 1.03–1.05, not a single sharp
peak, which is what you want when the final window (11–14 Dec) is unseen.
In flat sub-windows (first 96 / 192 steps of practice) the bot scores
0.986 / 0.983 — it loses ~1.5% to a couple of false entries in chop, the
price of being ready for a real trend.

## Practice-window backtest (1–4 Dec 2026, exact integer ledger replica)

| Bot | Score (pBTC) | Final BTC | Worst drawdown | Trades |
| --- | --- | --- | --- | --- |
| **This bot** | **1,052,729,848,234** | 1.075246 | 2.094% | 8 |
| Hold baseline | 1,000,000,000,000 | 1.000000 | 0.000% | 0 (no prize) |
| Momentum baseline | 620,892,344,722 | 0.787967 | 21.203% | 440 |

Runner-up variants: BUY 40% / EXIT 250 / ENTRY 100 → 1.0420; BUY 50% /
EXIT 250 / ENTRY 125 → 1.0468; BUY 50% / EXIT 250 / ENTRY 150 with 28
candles → 1.0479. The chosen variant (1.0527) leads a tight plateau.

## What it does not do

No leverage, no shorting, no volume (always "0" in the feed), no use of
high/low beyond the close, no look-ahead: every decision uses only candles
already closed. It never trades BTC itself — BTC is the cash it holds
between positions.
