# STRATEGY.md — BTC Ledger bot

## Summary

This bot trades ETH, SOL and RAY quoted in BTC using a two-horizon trend signal. Its most important execution constraint is that it holds **at most one position and one pending order globally**. This is intentional: the harness sends one asset candle at a time and requires an answer before sending the next line, but all orders from the previous step fill before the first line of the new step. If orders can be pending for several assets, the bot cannot observe every fill open before it must calculate equity for the first asset line. Serializing the portfolio removes that unsynchronizable cross-asset state.

The signal parameters are retained from the previous strategy: enter on a long-horizon rise greater than 1.50% over 32 candles and a short-horizon rise greater than 0.75% over 8 candles; exit on a short-horizon fall greater than 2.50% over 8 candles or when the long-horizon close is no higher than its 32-candle reference. Entries spend 50% of equity. Exits request 100% of equity-derived position size. A 4.00% equity drawdown triggers a permanent global stop and liquidation. No new entry is opened at or after step 280.

## Protocol and state machine

Input is one JSON line per candle. The line contains the asset, close timestamp in milliseconds, and integer-string open/high/low/close prices. Input asset order is ETH, SOL, RAY; a missing candle produces no line. Each line receives exactly one JSON decision. The phase step is calculated from the published practice or final window start timestamp, rather than the first observed line, so a missing candle at the beginning cannot shift the step-280 entry cutoff or the cooldown clock.

The bot keeps a separate rolling close history for each asset, but only one global position and one global pending order:

- `btc`: cash balance in pBTC.
- `positionAsset`, `positionQty`: the one open asset position and its quantity in 10^-12 units.
- `pending`: the one buy or sell waiting for the next-step open of its own asset.
- Per-asset `closes`, `latestClose`, `coolUntil`: signal history, valuation mark and post-liquidation cooldown.
- `peakE`, `halted`: global equity high-water mark and drawdown stop state.

When an order is issued at timestamp `t`, every subsequent asset line is answered with `hold` until the pending asset's candle at `t + 15 minutes` arrives. If that asset has no candle at the next step, the engine rejects the order; the bot clears the pending order when it sees a later timestamp and does not change its ledger. It does not carry the order forward. If the pending asset is RAY, for example, the ETH and SOL lines at the fill step are held while the bot waits for RAY's open.

This waiting behavior is essential. It prevents the bot from making an equity calculation using BTC or position quantities that the engine has already changed at a fill price the bot has not received yet. Because no other order can be outstanding, the ledger can be settled exactly at the pending asset's line.

## Exact accounting

All amounts are integers:

- Initial cash: `1,000,000,000,000` pBTC.
- Price: integer pBTC per whole asset unit.
- Quantity: integer 10^-12 asset units.
- `value(q, p) = floor(q * p / 10^12)`.
- `afterFee(x) = floor(x * 9970 / 10000)`.
- Equity `E` is BTC cash plus the active position at its latest close. With no active position, `E` is just BTC cash.

For a buy, the bot records `floor(E * 50 / 100)` as the pending BTC spend. At the ordered asset's next-step open, it calculates `floor(afterFee(spend) * 10^12 / open)`. Cash is reduced only when the resulting quantity is nonzero, matching the engine's rejected-zero-quantity behavior.

For a sell, the bot calculates the exact `pct=100` requested quantity at decision time: `floor(E * 10^12 / latestClose)`, capped at the actual position quantity. At the next-step open, it adds `afterFee(value(quantitySold, open))` to cash and subtracts the sold quantity. If integer flooring leaves a residual, the position remains active and the strategy can issue another sell when its exit condition still holds.

Only the active position's latest close changes portfolio equity. On lines for other assets, the held asset remains marked at its most recent close, which is the engine's as-of-line valuation. The high-water mark is updated from this same equity value.

## Entry and exit rules

For each asset, the bot retains up to 33 closes. A buy is considered only when the bot is flat, no order is pending, the asset is past its cooldown, the global drawdown stop has not fired, and `step < 280`.

Let `C` be the current close, `L` the close 32 candles earlier, and `S` the close 8 candles earlier. Entry requires both:

- `C * 10000 > L * 10150` (+1.50% over 32 candles).
- `C * 10000 > S * 10075` (+0.75% over 8 candles).

The first asset in stream order that satisfies the entry condition may be selected while the bot is flat. Once it creates an order, all other asset lines are held until that order is resolved. Once a position is open, signals from other assets are ignored until it is closed.

A position is sold when either:

- `C * 10000 < S * 9750` (more than 2.50% below the close 8 candles earlier), or
- `C <= L` (the 32-candle trend is flat or down), or
- the global drawdown stop has fired.

A full sale starts an 8-complete-step cooldown for that asset after the actual fill step, not from the order-decision step. The fill step is step 0; the next eight steps are blocked, and re-entry can first be considered on fill step + 9. An order that does not fill does not start a cooldown.

## Global drawdown guard

The guard compares current equity `E` with the highest equity seen so far `peakE`. It fires when:

`E * 10000 < peakE * 9600`.

When it fires, `halted` becomes permanent. If a position is open, the bot submits a full liquidation order; after the fill, no asset may be bought again. If the bot is already flat, it simply stops entering. This is a global stop, not a per-asset cooldown, so switching assets cannot bypass it.

## Determinism and failure handling

- All price, quantity, fee, equity and signal calculations use `BigInt`; no floating-point arithmetic affects a decision.
- Invalid JSON, unknown assets, non-positive or malformed prices, duplicate/out-of-order timestamps and impossible local states fail closed to `hold`.
- The decision loop has a final exception guard so one malformed line does not terminate the process.
- The bot reads only stdin and writes one compact JSON decision per line to stdout. It writes no logs to stderr.
- There is no random seed, network access, wall-clock dependency or filesystem access at runtime.

## Verification status

The repository's offline tests exercise malformed-price handling, a pending RAY order that must wait through the ETH/SOL lines, missing-next-step candle rejection, a global drawdown liquidation, start-of-window missing candles, and byte-identical repeated runs. They pass under Node.js 22.16.

The previously published practice score (1.052730 BTC) was produced by the earlier implementation that allowed multiple simultaneous positions. It is not evidence for this serialized implementation. The current score is intentionally marked unverified until the official make.fun kit, practice dataset and grader are run against this exact revision. No top-10 result is claimed without that replay.
