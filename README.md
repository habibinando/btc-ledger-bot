# btc-ledger-bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic trading bot for the make.fun **BTC Ledger** bounty
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`): it starts with
1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute
candles, judged on the BTC it keeps and how shallow its worst drawdown
stays — score = final BTC × (1 − worst drawdown).

## Strategy

Two-horizon trend following with a drawdown guard. It buys an asset only
when the close is up more than 1.50% over the last 32 candles (8 hours)
**and** up more than 0.75% over the last 8 candles (2 hours), sized at 50%
of total holdings per entry. It sells everything when the short horizon
falls more than 2.50% or the long horizon stops rising, and liquidates all
positions if total holdings fall 4.00% below their running peak. All prices
are `BigInt` in pBTC — no float ever touches a price — and the bot is fully
deterministic: no randomness, no clock, no network, no file reads. See
[STRATEGY.md](STRATEGY.md) for the full write-up and backtest numbers.

Practice window (1–4 Dec 2026): score **1.052730 BTC** (final 1.075246 BTC,
worst drawdown 2.094%, 8 trades) vs 1.000000 for hold and 0.620892 for the
momentum baseline.

## Run

```sh
node main.ts
```

`main.ts` is a single file with no imports or dependencies (Node 22
erasable TypeScript). It reads one JSON candle per line on stdin and writes
exactly one JSON decision per line on stdout, in lockstep, until stdin
closes:

- in: `{"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}`
- out: `{"action":"hold"}` or `{"action":"buy","pct":N}` or `{"action":"sell","pct":N}`

## License

MIT — see [LICENSE](LICENSE).
