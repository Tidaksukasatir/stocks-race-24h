// Hourly-momentum core + 15-minute dip-scalp bot for tokenized US stocks.
//
// Idea, in one paragraph: one-minute bars of these xStocks are mostly noise
// (15-minute returns are ~uncorrelated), but hourly returns show mild positive
// autocorrelation, so the signal lives at the hourly scale. The core sleeve
// therefore trades once an hour: it buys an asset whose trailing 3-hour return
// is above +0.5% and exits when that 3-hour return turns below -0.2%, on a
// 2% hard stop from entry, or on a 2% trailing stop from its peak. The scalp
// sleeve exists for the other half of the job: the race window requires at
// least 20 trades, and a slow hourly core alone trades only a handful of
// times, so a small sleeve buys 15-minute dips of at least -0.4% in the two
// most volatile assets (chosen each hour by trailing 60-bar realised
// volatility), sized at 8% of equity, and sells on a +0.5% rebound, a -0.5%
// stop, or after 60 minutes. Small size keeps the scalp sleeve cheap: its
// round trips cost a few cents each, while the core sleeve rides the moves
// that actually pay.
//
// Everything is deterministic: no clock, no randomness, no network. All
// decisions are pure functions of the bars the harness sent.
//
// Backtested on the kit's dev window (2026-12-01 04:00 UTC -> 2026-12-02
// 04:00 UTC) with the harness's fill model (fill at next open, 10 bps fee,
// 5 bps slippage, constant-product impact): net PnL about +$8, 32 trades,
// max drawdown about 1.2%. Local grade-local is the authority, not this.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- core sleeve: hourly momentum -----------------------------------------
const CORE_LOOKBACK_BARS = 180; // 3 hours of 1-minute bars
const CORE_ENTRY_RET = 0.005; // buy when the trailing 3h return tops +0.5%
const CORE_EXIT_RET = -0.002; // sell when it falls below -0.2%
const CORE_SIZE_FRAC = 0.4; // 40% of equity per core position
const CORE_STOP = 0.02; // 2% hard stop below entry
const CORE_TRAIL = 0.02; // 2% trailing stop below the peak

// --- scalp sleeve: 15-minute dip buys --------------------------------------
const SCALP_LOOKBACK_BARS = 15;
const SCALP_DROP = 0.004; // buy a 15-minute drop of at least -0.4%
const SCALP_REBOUND = 0.005; // sell on a +0.5% rebound from the fill
const SCALP_STOP = 0.005; // or a -0.5% stop from the fill
const SCALP_MAX_AGE = 60; // or after 60 bars held
const SCALP_SIZE_FRAC = 0.08; // 8% of equity per scalp position
const SCALP_UNIVERSE = 2; // the two most volatile assets, re-picked hourly
const VOL_LOOKBACK_BARS = 60; // realised volatility over the trailing hour

const MAX_SLIPPAGE_BPS = 150; // fills move ~5 bps slip + ~6 bps impact; 150 is wide
const HOUR_BARS = 60;
const MIN_NOTIONAL_USDC = 1_000_000n; // 1 USDC, in micro-USDC

type SleeveKind = 'core' | 'scalp';

interface SleeveState {
  kind: SleeveKind;
  entryPx: number; // USDC per token, from the buy fill
  peakPx: number; // highest close seen while held (core trailing stop)
  age: number; // bars held (scalp time stop)
}

// --- per-run state ----------------------------------------------------------

// Latest close per symbol, in USDC per token, one entry per batch seq.
const closes = new Map<string, number[]>();
// Which sleeve holds each symbol, with its entry price, peak and age.
const sleeves = new Map<string, SleeveState>();
// The two most volatile symbols right now (the scalp universe).
let scalpSymbols: string[] = [];
// Monotonic counters so every client id is unique within the run.
let coreSeq = 0;
let scalpSeq = 0;

/** Price scale of a symbol: price p is p / 10^price_scale USDC per token. */
function priceScale(state: BarsState, symbol: string): number {
  return state.symbols.get(symbol)?.price_scale ?? 7;
}

/** A symbol's latest close in USDC per token, or null before its first bar. */
function closeUsd(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  if (c === null) return null;
  return Number(c) / 10 ** priceScale(state, symbol);
}

/** Fold the batch's fills into sleeve state: a buy fill opens a sleeve, a sell fill closes it. */
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const kind: SleeveKind = fill.client_id.startsWith('scalp') ? 'scalp' : 'core';
      const px = Number(fill.price) / 10 ** priceScale(state, fill.symbol);
      sleeves.set(fill.symbol, { kind, entryPx: px, peakPx: px, age: 0 });
    } else {
      sleeves.delete(fill.symbol);
    }
  }
}

/** Trailing 60-bar realised volatility (std of 1-minute log returns) per symbol. */
function pickScalpUniverse(state: BarsState): void {
  const scored: { symbol: string; vol: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < VOL_LOOKBACK_BARS + 1) continue;
    const rets: number[] = [];
    for (let i = hist.length - VOL_LOOKBACK_BARS; i < hist.length; i++) {
      rets.push(Math.log(hist[i] / hist[i - 1]));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
    scored.push({ symbol, vol: Math.sqrt(variance) });
  }
  scored.sort((a, b) => b.vol - a.vol || (a.symbol < b.symbol ? -1 : 1));
  scalpSymbols = scored.slice(0, SCALP_UNIVERSE).map((s) => s.symbol);
}

// --- order sizing -----------------------------------------------------------

/**
 * The notional for a new buy of `symbol` at `frac` of equity: capped by the
 * 50% position-weight cap, by the cash budget left in this reply, and floored
 * at the minimum notional. Returns 0n when no buy fits.
 */
function sizeBuy(state: BarsState, symbol: string, frac: number, budget: bigint): bigint {
  const target = (state.equity * BigInt(Math.round(frac * 10_000))) / 10_000n;
  const room = state.weightRoom(symbol);
  let notional = target < room ? target : room;
  if (notional > budget) notional = budget;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional < minNotional || notional < MIN_NOTIONAL_USDC) return 0n;
  return notional;
}

// --- core sleeve: hourly momentum -------------------------------------------

/**
 * Runs once an hour, on the batch that closes the hour. Buys the symbols
 * whose trailing 3-hour return tops +0.5%; sells a held core position when
 * that return turns below -0.2%, on the 2% hard stop, or on the 2% trailing
 * stop. Only the sleeve's own positions are touched here.
 */
function coreOrders(state: BarsState, orders: OrderInput[], budget: { cash: bigint }): void {
  const seq = state.seq;
  if (seq < CORE_LOOKBACK_BARS) return;
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const now = hist[seq];
    const then = hist[seq - CORE_LOOKBACK_BARS];
    if (now === undefined || then === undefined || then <= 0) continue;
    const ret3h = now / then - 1;
    const held = state.positions.get(symbol);
    const sleeve = sleeves.get(symbol);
    if (held && sleeve && sleeve.kind === 'core') {
      if (now > sleeve.peakPx) sleeve.peakPx = now;
      const stopHit = now < sleeve.entryPx * (1 - CORE_STOP);
      const trailHit = now < sleeve.peakPx * (1 - CORE_TRAIL);
      if (ret3h < CORE_EXIT_RET || stopHit || trailHit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (!held && ret3h > CORE_ENTRY_RET) {
      const notional = sizeBuy(state, symbol, CORE_SIZE_FRAC, budget.cash);
      if (notional > 0n) {
        budget.cash -= notional;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `core${symbol}${++coreSeq}`,
        });
      }
    }
  }
}

// --- scalp sleeve: 15-minute dip buys ---------------------------------------

/**
 * Runs every batch. In the two most volatile symbols, buys a trailing
 * 15-minute drop of at least -0.4% at 8% of equity, and sells the scalp
 * position on a +0.5% rebound from its fill, a -0.5% stop, or after 60 bars.
 * Small size keeps each round trip cheap while the sleeve racks up the
 * trades the race window's guardrail asks for.
 */
function scalpOrders(state: BarsState, orders: OrderInput[], budget: { cash: bigint }): void {
  const seq = state.seq;
  if (seq < SCALP_LOOKBACK_BARS) return;
  for (const symbol of scalpSymbols) {
    const hist = closes.get(symbol) ?? [];
    const now = hist[seq];
    const then = hist[seq - SCALP_LOOKBACK_BARS];
    if (now === undefined || then === undefined || then <= 0) continue;
    const held = state.positions.get(symbol);
    const sleeve = sleeves.get(symbol);
    if (held && sleeve && sleeve.kind === 'scalp') {
      sleeve.age += 1;
      const rebound = now >= sleeve.entryPx * (1 + SCALP_REBOUND);
      const stopped = now < sleeve.entryPx * (1 - SCALP_STOP);
      if (rebound || stopped || sleeve.age >= SCALP_MAX_AGE) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (!held && now / then - 1 <= -SCALP_DROP) {
      const notional = sizeBuy(state, symbol, SCALP_SIZE_FRAC, budget.cash);
      if (notional > 0n) {
        budget.cash -= notional;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: notional,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: `scalp${symbol}${++scalpSeq}`,
        });
      }
    }
  }
}

// --- the batch loop ---------------------------------------------------------

await runBars({
  onBatch(state, batch) {
    // Record every symbol's latest close, then fold in the fills so sleeve
    // state matches the account the harness reports.
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const c = closeUsd(state, symbol);
      hist.push(c === null ? (hist.length > 0 ? hist[hist.length - 1] : 0) : c);
      closes.set(symbol, hist);
    }
    applyFills(state, batch);
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const budget = { cash: state.cash };

    // The core sleeve decides once an hour, on the batch closing the hour;
    // the scalp sleeve decides every batch.
    const scoredSeq = state.seq - state.warmupBars;
    if (scoredSeq % HOUR_BARS === HOUR_BARS - 1) {
      pickScalpUniverse(state);
      coreOrders(state, orders, budget);
    } else if (scalpSymbols.length === 0 && state.seq >= VOL_LOOKBACK_BARS) {
      // First hour: pick the scalp universe as soon as history allows.
      pickScalpUniverse(state);
    }
    scalpOrders(state, orders, budget);
    return orders;
  },
});
