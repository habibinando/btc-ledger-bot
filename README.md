# btc-ledger-bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/habibinando/btc-ledger-bot/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic paper-trading bot for make.fun's BTC Ledger bounty. The actual grading market contains **ETH, SOL and RAY quoted in BTC**; BTC is the cash balance, not a fourth input asset.

## Strategy and execution model

The bot uses two-horizon trend following. It buys an asset only when its close is up more than 1.50% over 32 candles and more than 0.75% over 8 candles. Each entry spends 50% of total holdings. It sells an asset when its close is down more than 2.50% over 8 candles or no higher than its close 32 candles earlier. A 4.00% portfolio drawdown triggers a permanent global stop; all held assets are liquidated when their lines next arrive. New entries stop at step 280.

The ledger supports **simultaneous positions and one pending order per asset**. The important correction is a fill barrier: the feed is lockstep, while all previous-step orders fill before the first line of the new step. The bot settles each order only when that asset's next-step open is visible. Until every previous-step order has filled or been rejected, it returns `hold` on the earlier lines. This keeps cash, quantities, pending-buy reservations and marked equity synchronized with the engine without giving up multi-asset exposure.

The drawdown high-water mark is updated at completed step boundaries, not between individual asset lines. The bot finalizes the prior step when the next timestamp begins, before mirroring the new step's fills. This matches the scorer's step-close equity curve. See [STRATEGY.md](STRATEGY.md) for the exact state machine and integer arithmetic.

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

`npm test` runs offline protocol tests for invalid prices, concurrent entries with a previous-step fill barrier, missing-next-step candle rejection, global drawdown liquidation, phase-anchored late-entry gating, and byte-identical repeated output. It also runs a 288-step deterministic synthetic replay against an independent ledger simulator, checking that no trade is rejected for insufficient reserved cash, a missing position, or zero size. These synthetic tests are not a substitute for the official make.fun kit grader.

The 1.052730 BTC practice score previously reported by this repository belongs to the earlier implementation. It is **not** a verified score for this corrected ledger implementation and must not be used to estimate its leaderboard rank. No new practice score or top-10 result is claimed until the official kit and dataset have been replayed.

## License

MIT — see [LICENSE](LICENSE).
