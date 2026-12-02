[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Tidaksukasatir/stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Tidaksukasatir/stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Hourly Momentum + Dip Scalp — tokenized stocks bot

A bot for the make.fun [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) bounty. It trades NVDAX, QQQX, SPYX and TSLAX (xStocks on Solana) minute by minute against USDC, starting from $1,000 of paper money.

## Strategy

One-minute bars of these assets are mostly noise — 15-minute returns are
~uncorrelated — but hourly returns show mild positive autocorrelation, so the
signal lives at the hourly scale.

- **Core sleeve (hourly momentum):** once an hour, buys an asset whose
  trailing 3-hour return tops +0.5%, sized at 40% of equity. Exits when that
  3-hour return falls below -0.2%, on a 2% hard stop from entry, or on a 2%
  trailing stop from the peak.
- **Scalp sleeve (15-minute dips):** buys a trailing 15-minute drop of at
  least -0.4% in the two most volatile assets (re-picked hourly by trailing
  60-bar realised volatility), sized at 8% of equity. Sells on a +0.5%
  rebound, a -0.5% stop, or after 60 minutes. Small size keeps each round
  trip cheap while the sleeve supplies the trade count the race window's
  guardrail asks for (at least 20 trades).

Everything is deterministic: no clock, no randomness, no network. All
decisions are pure functions of the bars the harness sends.

## Local result (dev window)

Backtested on the kit's dev window with the harness fill model (fill at next
open, 10 bps fee, 5 bps slippage, constant-product impact): net PnL about
+$8, 32 trades, max drawdown about 1.2%. Run the authoritative check with:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

## Layout

- `main.ts` — the bot (Node 22, standard library only)
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  byte-identical to `sdk/makefun-bars.ts`
- `LICENSE` — MIT
