# btc-ledger-bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic paper-trading bot for make.fun's BTC Ledger bounty. The actual grading market contains **ETH, SOL and RAY quoted in BTC**; BTC is the cash balance, not a fourth input asset.

## Strategy and execution model

The bot uses two-horizon trend following, but deliberately holds **at most one asset position and one pending order globally**. The harness requires a response after every individual asset line, while fills for all assets occur before the first line of the next step. A multi-asset bot cannot know every fill open when it must answer that first line. Serial execution avoids that information gap: while an order is pending, the bot holds on every line until the ordered asset's next-step open is visible. This keeps the bot's local cash, position quantity and equity synchronized with the engine.

Entry: close is up more than 1.50% over 32 candles and more than 0.75% over 8 candles. The bot spends 50% of equity. Exit: close is down more than 2.50% over 8 candles or is no higher than the close 32 candles earlier. A 4.00% global drawdown trips a permanent halt and liquidates the single open position. It does not open a new position at or after step 280. See [STRATEGY.md](STRATEGY.md) for the exact accounting and state transitions.

## Run

Requires Node.js 22.16 or newer. No external package dependencies are used.

```sh
npm start
npm test
```

The bot reads one JSON candle per line from stdin and writes exactly one decision per line to stdout, in lockstep, until stdin closes:

- Input: `{"asset":"ETH","t":<close_ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}`
- Output: `{"action":"hold"}`, `{"action":"buy","pct":50}`, or `{"action":"sell","pct":100}`

All prices and quantities are exact `BigInt` values in pBTC / 10^-12 asset units. The process does not use network access, randomness, the wall clock or external data files.

## Tests and score status

`npm test` runs offline synthetic protocol tests for invalid price handling, serialized fills, global drawdown liquidation and byte-identical output across repeated runs. These are not a substitute for the official make.fun kit grader.

The 1.052730 BTC practice score previously reported by this repository belongs to the earlier multi-position implementation. It is **not** a verified score for the serialized implementation in this revision and must not be used to estimate its leaderboard rank. No new practice score is claimed until the official kit and dataset have been replayed.

## License

MIT — see [LICENSE](LICENSE).
