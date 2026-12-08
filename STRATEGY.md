# STRATEGY.md — BTC Ledger bot

## Summary

This bot trades ETH, SOL and RAY quoted in BTC using a two-horizon trend signal. It can hold several assets at once and can have one order pending per asset. The key execution correction is a **previous-step fill barrier**. The harness sends one candle line at a time and requires an answer before the next line, but all prior-step orders fill before the first line of the new step. The bot cannot know a fill price until the corresponding asset's line arrives. It therefore updates the close history as lines arrive but answers `hold` on earlier lines until every previous-step order has either filled or been rejected. It resumes decisions only when its local cash and all positions reflect every possible fill. Unlike a one-position workaround, this preserves multi-asset exposure while keeping the ledger synchronized.

The signal parameters are: enter on a long-horizon rise greater than 1.50% over 32 candles and a short-horizon rise greater than 0.75% over 8 candles; exit on a short-horizon fall greater than 2.50% over 8 candles or when the long-horizon close is no higher than its 32-candle reference. Each entry spends 50% of total holdings. An exit requests 100% of total holdings, which the engine caps at the whole position when the requested quantity is larger. A 4.00% drawdown permanently stops new entries and triggers liquidation. No new entry is opened at or after step 280.

## Feed and execution order

Input is one JSON line per candle, with integer-string pBTC prices and an epoch-millisecond close timestamp. Assets arrive in this fixed order: ETH, SOL, RAY. Missing candles produce no line. Every input line receives exactly one decision: `hold`, `buy` with a whole-number percentage, or `sell` with a whole-number percentage.

Orders decided at timestamp `t` fill at that asset's open at `t + 15 minutes`. If that asset has no candle at the next step, the engine rejects the order; it does not carry the order forward. All orders from the preceding step fill in decision order before the first line of the current step is sent. Buy spend remains in the BTC balance until the fill. Pending buy amounts are reserved against other pending buys, and pending sell proceeds are not added to BTC until they fill.

## Ledger state

The bot keeps the following state:

- `btc`: available BTC balance in pBTC.
- Per asset: rolling close history, latest close, quantity held, one pending order and cooldown end step.
- `peakE`: highest completed-step equity observed so far.
- `halted`: permanent portfolio-level drawdown stop.
- `lastGlobalT`: most recently processed candle timestamp.

Equity at a line is BTC cash plus every position marked at its latest close, as of that line. It excludes pending orders: pending buys have not reduced BTC or added quantity, and pending sells have not reduced positions or added proceeds.

## Fill barrier and missing candles

When a new timestamp begins, the bot first finalizes the previous step's equity, before applying any current-step fill. It then updates the current asset's close history and resolves that asset's prior-step order at the current open.

For every unresolved order from an earlier timestamp:

- If its expected next-step timestamp is later than the current line, it remains pending.
- If its expected timestamp is the current timestamp and its asset is the current line's asset, it fills at this line's open.
- If its expected timestamp is current but its asset ranks before the current line, that asset's line has already been passed without appearing; the order is rejected and cleared.
- If its expected timestamp is current but its asset ranks after the current line, the line may still arrive later in this step. The order remains pending and the bot returns `hold` until it is resolved or rejected.
- If the current timestamp is later than the order's expected timestamp, its next-step candle was absent; the engine rejected it, so the bot clears it without changing cash or quantity.

This barrier fixes the previous ledger bug. On an ETH line, for example, the engine may already have filled both ETH and RAY orders at their respective opens, but the bot has not yet received RAY's open. It settles ETH, holds while RAY is unresolved, and does not calculate equity or make a new decision until RAY's line arrives (or its missing candle can be established). Once the barrier clears, all previous-step fills have been mirrored in the correct decision order. Orders created at the current timestamp do not trigger the barrier; they remain pending for the next step and are included in pending-buy reservations.

## Exact accounting

All amounts are integers:

- Initial BTC balance: `1,000,000,000,000` pBTC.
- Price: pBTC per whole asset unit.
- Quantity: 10^-12 asset units.
- `value(q, p) = floor(q * p / 10^12)`.
- `afterFee(x) = floor(x * 9970 / 10000)`.

For a buy of `N` percent, the BTC spend is `floor(E * N / 100)`. It is rejected if the spend exceeds BTC balance less the spend of other buys still waiting to fill. At the next-step open, the purchased quantity is `floor(afterFee(spend) * 10^12 / open)`. A buy whose quantity floors to zero is rejected and does not consume BTC.

For a sell of `N` percent, the requested quantity is `floor(floor(E * N / 100) * 10^12 / latestClose)`. If this is at least the position quantity, the engine sells the whole position. Otherwise, it sells the requested quantity. At the next-step open, proceeds are `afterFee(value(quantitySold, open))` and are added to BTC. For `pct=100`, the requested quantity will normally be at least the value-equivalent of the entire position; the engine caps it at the position actually held.

When mirroring fills, buys are resolved in the same asset-line order in which they were decided. Before settling a buy, the bot removes that order from the pending set and checks its spend against BTC less all other buys still pending. Sells update quantity and proceeds only at their actual fill line. A completed full sale starts that asset's cooldown at the fill step; the next eight complete steps are blocked, and re-entry can first be considered on fill step + 9.

## Entry and exit rules

For each asset, the bot retains up to 33 closes. Let `C` be the current close, `L` the close 32 candles earlier and `S` the close 8 candles earlier. An entry requires:

- `C * 10000 > L * 10150` (more than +1.50% over 32 candles).
- `C * 10000 > S * 10075` (more than +0.75% over 8 candles).

The bot enters only when the asset is not already held, has no unresolved order of its own, is past cooldown, the global stop has not fired and `step < 280`. The requested spend is `floor(E * 50 / 100)`, and it is submitted only when BTC less all current pending-buy reservations can cover it.

An open position is sold when either:

- `C * 10000 < S * 9750` (more than 2.50% below the close 8 candles earlier), or
- `C <= L` (the 32-candle trend is flat or down), or
- the global drawdown stop has fired.

Sell size is 100% of total holdings. The engine caps the requested amount at the position, so small residual positions can always be closed.

## Global drawdown guard

The scorer's equity curve is measured after each complete timestamp's closes, not between individual asset lines. The bot finalizes the prior timestamp when the next timestamp begins, before that new step's orders are mirrored. At this boundary it calculates equity from BTC plus every held position at the latest closes, updates the high-water mark, and trips the permanent stop when:

`E * 10000 < peakE * 9600`.

Once tripped, `halted` never resets. No new buy can be submitted. Every held asset is sent a `sell 100` decision when its line next becomes available; the orders fill at the following opens. Existing orders from the step that breached the threshold cannot be cancelled and are still mirrored according to the engine's fill rules. This guard is global, so moving to another asset cannot bypass it.

## Phase step and late-entry cutoff

The official windows are anchored to their published first close timestamps:

- Practice: `2026-12-01T00:15:00Z`.
- Final: `2026-12-11T12:15:00Z`.

Step count is calculated from those timestamps, not the first observed line. This ensures missing candles at the beginning of either window cannot shift the step-280 no-new-entry cutoff or cooldown clock. A deterministic first-line fallback is used only for synthetic tests outside those two windows.

## Determinism and failure handling

- Price, quantity, fee, equity and signal calculations use `BigInt`; floating point never determines a trade.
- Invalid JSON, unknown assets, duplicate/out-of-order asset lines, non-positive or malformed prices and impossible arithmetic fail closed to `hold`.
- A per-line exception guard prevents malformed input from terminating the process.
- The process reads only stdin and writes one compact JSON decision per line to stdout. It writes no logs to stderr.
- No randomness, clock, network or external runtime files are used.

## Verification status

The offline test suite covers invalid price handling, two concurrent buys and the prior-step fill barrier, global drawdown liquidation across positions, rejection of an order whose asset misses the next step, phase-anchored late-entry gating when initial candles are absent, and byte-identical output across repeated runs. A separate 288-step synthetic test feeds decisions into an independent reference ledger implementing the published fill, fee, reservation, and forced-final-sale rules; it checks that the bot does not submit trades rejected for insufficient reserved cash, missing positions, or zero size. This local simulator is a validation aid, not the official make.fun grader or dataset.

The previously published 1.052730 BTC practice score was produced by an earlier implementation. It is not evidence for this corrected ledger. No current practice score or top-10 claim is made until this exact revision has been replayed with the official make.fun kit and dataset.
