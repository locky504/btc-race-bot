// SteadyTrend — a 24-hour cbBTC trend-following bot for agent-fun/bars-replay/v1.
//
// The window is 1,440 one-minute bars of a single long-only asset. A full-size
// round trip costs roughly 26-33 bps in fees, modelled slippage and pool price
// impact, so this bot is built around three ideas:
//
//   1. Trade rarely, only with the trend. Entries need the fast EMA (20 bars)
//      above the slow EMA (48 bars) by a volatility-scaled margin, 45-bar
//      momentum above a cost-clearing threshold, price above the fast EMA,
//      and price not materially below a slow regime EMA (240 bars). A second,
//      stricter entry path catches explosive moves the EMA gap lags: a close
//      at the 90-bar high with 30-bar momentum above max(60 bps, 6 sigma) and
//      the fast EMA already above the slow one. The hysteresis between the
//      entry and exit margins, a 15-bar minimum hold and a 15-bar cooldown
//      keep churn (and fees) low: on the published dev window the bot makes
//      two round trips.
//   2. Size by volatility. The stake is the cash balance scaled by
//      7.5 bps / current 1-minute sigma (clamped to 30%-100%), halved below
//      the regime line or in drawdown, and trimmed if the pool impact of the
//      order would exceed ~30 bps at the latest close depth.
//   3. Guard the downside. A hard stop 180 bps under cost, a volatility-scaled
//      trailing stop from the best close since entry, a trend-break exit, and
//      an equity drawdown guard (halve size past 3.5% drawdown, pause new
//      entries past 7%, exit past 11%) keep the maximum drawdown far inside
//      the 25% guardrail. No new entries in the last hour; any position is
//      closed before the final bars so the end-of-window flatten is a formality.
//
// Protocol notes: the harness sends hello once, then one batch per minute
// carrying that minute's bar, the fills of the orders decided on the previous
// batch and the account; this bot answers every batch with orders decided on
// the bar's close, which fill at the next bar's open. Indicators update only
// on a fresh CBBTC bar; a batch without one gets an empty reply. Everything is
// deterministic float64 arithmetic (+ - * / and Math.sqrt) seeded from the bar
// stream alone: no clock, no environment, no randomness, so two executions on
// the same data produce byte-identical orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TOTAL_BARS = 1440; // the published window length (24h of 1-minute bars)

// --- trend geometry (bars) ---
const FAST_SPAN = 20;
const SLOW_SPAN = 48;
const REGIME_SPAN = 240;
const MOM_BARS = 45;
const MIN_BARS = 35; // closes needed before any decision

// --- entry / exit margins (bps, scaled by 1-minute sigma) ---
const ENTRY_K = 1.0;
const ENTRY_MIN_BPS = 12;
const MOM_MIN_BPS = 20;
const REGIME_SLACK_BPS = 15;
const EXIT_K = 2.5;
const EXIT_MIN_BPS = 10;
// Breakout entry: 90-bar high close, 30-bar momentum above max(60 bps, 6 sigma).
const BREAKOUT_BARS = 90;
const BREAKOUT_MOM_BARS = 30;
const BREAKOUT_MIN_BPS = 60;
const BREAKOUT_K = 6;
const TRAIL_K = 12;
const TRAIL_MIN_BPS = 150;
const TRAIL_MAX_BPS = 320;
const HARD_STOP_BPS = 180;

// --- discipline ---
const MIN_HOLD = 15;
const COOLDOWN = 15;
const FEE_GUARD_AFTER = 10; // round trips after which entries must clear a higher bar
const FEE_GUARD_MULT = 1.6;
const RETRY_PAUSE = 3; // bars to wait after a rejected buy before trying again

// --- sizing / risk ---
const VOL_REF_BPS = 7.5;
const W_MIN = 0.3;
const W_MAX = 1.0;
const BELOW_REGIME_W = 0.5;
const IMPACT_CAP_BPS = 30;
const DD_HALF = 0.035;
const DD_BLOCK = 0.07;
const DD_EXIT = 0.11;
const DD_BLOCK_BARS = 300;

// --- window edges / slippage caps ---
const LATE_NO_ENTRY = 60; // no new entries this many bars before the end
const LATE_EXIT = 8; // close any position this many bars before the end
const SLIP_ENTRY = 120;
const SLIP_EXIT = 250;
const SLIP_URGENT = 10000;

// EWMA weight for the variance of 1-minute returns: 1 - 0.5^(1/90) (90-bar half-life).
const VOL_ALPHA = 0.007672053737056483;
const DEFAULT_SIGMA_BPS = 7;

class Ema {
  private readonly k: number;
  private readonly seedAt: number;
  private buf: number[] = [];
  value: number | null = null;

  constructor(span: number) {
    this.k = 2 / (span + 1);
    this.seedAt = Math.min(span, 30);
  }

  step(x: number): number | null {
    if (this.value !== null) {
      this.value += this.k * (x - this.value);
      return this.value;
    }
    this.buf.push(x);
    if (this.buf.length >= this.seedAt) {
      let sum = 0;
      for (const v of this.buf) sum += v;
      this.value = sum / this.buf.length;
      this.buf = [];
    }
    return this.value;
  }
}

const fast = new Ema(FAST_SPAN);
const slow = new Ema(SLOW_SPAN);
const regime = new Ema(REGIME_SPAN);

const closes: number[] = []; // recent closes, oldest first, capped
let barIdx = -1; // 0-based index of the latest CBBTC bar
let prevClose: number | null = null;
let varEwma: number | null = null;

let equityPeak = 0;
let blockUntil = -1;
let entryBar = -1; // barIdx at which the current position was first seen
let peakClose = 0; // best close since entry
let lastExitBar = -1000000;
let roundTrips = 0;
let prevQty = 0n;
let lastBuyAttempt = -1000000;
let sellAttempts = 0; // consecutive rejected sells of the current position

function sigmaBps(): number {
  if (varEwma === null) return DEFAULT_SIGMA_BPS;
  const s = Math.sqrt(varEwma) * 10000;
  return s > 0 ? s : DEFAULT_SIGMA_BPS;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const equity = Number(state.equity);
    if (equity > equityPeak) equityPeak = equity;

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no fresh bar: nothing to decide on

    const sym = state.symbols.get(SYMBOL);
    if (sym === undefined) return [];
    const close = Number(bar.c) / 10 ** sym.price_scale;
    barIdx += 1;
    closes.push(close);
    if (closes.length > 400) closes.shift();

    const f = fast.step(close);
    const s = slow.step(close);
    const rg = regime.step(close);
    if (prevClose !== null && prevClose > 0) {
      const r = close / prevClose - 1;
      varEwma = varEwma === null ? r * r : varEwma + VOL_ALPHA * (r * r - varEwma);
    }
    prevClose = close;

    // Position bookkeeping from the authoritative account state.
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    if (qty > 0n && prevQty === 0n) {
      entryBar = barIdx;
      peakClose = close;
      sellAttempts = 0;
    }
    if (qty === 0n && prevQty > 0n) {
      lastExitBar = barIdx;
      roundTrips += 1;
      entryBar = -1;
      sellAttempts = 0;
    }
    if (qty > 0n && close > peakClose) peakClose = close;
    prevQty = qty;

    if (state.warmingUp) return [];
    if (f === null || s === null || rg === null || closes.length < MIN_BARS) return [];

    const sigma = sigmaBps();
    const gapBps = ((f - s) / close) * 10000;
    const dd = equityPeak > 0 ? 1 - equity / equityPeak : 0;
    const barsLeft = TOTAL_BARS - 1 - barIdx;

    if (qty > 0n && held !== undefined) {
      const heldBars = barIdx - entryBar;
      const value = state.value(SYMBOL, qty);
      const hardStop = value * 10000n <= held.cost * BigInt(10000 - HARD_STOP_BPS);
      const trailBps = clamp(TRAIL_K * sigma, TRAIL_MIN_BPS, TRAIL_MAX_BPS);
      const trailing = close < peakClose * (1 - trailBps / 10000);
      const trendBreak = gapBps < -Math.max(EXIT_MIN_BPS, EXIT_K * sigma);
      const ddExit = dd > DD_EXIT;
      const late = barsLeft <= LATE_EXIT;
      if (hardStop || ddExit || late || (heldBars >= MIN_HOLD && (trailing || trendBreak))) {
        const urgent = hardStop || ddExit;
        const slip = urgent ? SLIP_URGENT : sellAttempts >= 2 ? SLIP_URGENT : sellAttempts === 1 ? 600 : SLIP_EXIT;
        sellAttempts += 1;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: slip }];
      }
      return [];
    }

    // Flat: look for an entry.
    if (barsLeft <= LATE_NO_ENTRY) return [];
    if (barIdx - lastExitBar < COOLDOWN) return [];
    if (barIdx - lastBuyAttempt < RETRY_PAUSE) return [];
    if (dd > DD_BLOCK) {
      if (blockUntil < barIdx) blockUntil = barIdx + DD_BLOCK_BARS;
      if (barIdx < blockUntil) return [];
    }

    const mult = roundTrips >= FEE_GUARD_AFTER ? FEE_GUARD_MULT : 1;
    const entryThr = Math.max(ENTRY_MIN_BPS, ENTRY_K * sigma) * mult;
    const momBps = closes.length > MOM_BARS ? (close / closes[closes.length - 1 - MOM_BARS] - 1) * 10000 : 0;
    const aboveRegime = close >= rg * (1 - REGIME_SLACK_BPS / 10000);
    const trendEntry = gapBps > entryThr && momBps > MOM_MIN_BPS * mult;
    let breakoutEntry = false;
    if (closes.length >= BREAKOUT_BARS && gapBps > 0) {
      let windowHigh = 0;
      for (let i = closes.length - BREAKOUT_BARS; i < closes.length; i++) {
        if (closes[i] > windowHigh) windowHigh = closes[i];
      }
      const mom30 = (close / closes[closes.length - 1 - BREAKOUT_MOM_BARS] - 1) * 10000;
      breakoutEntry = close >= windowHigh && mom30 > Math.max(BREAKOUT_MIN_BPS, BREAKOUT_K * sigma) * mult;
    }
    if (!((trendEntry || breakoutEntry) && aboveRegime && close > f)) return [];

    let w = clamp(VOL_REF_BPS / Math.max(sigma, 1), W_MIN, W_MAX);
    if (close < rg) w *= BELOW_REGIME_W;
    if (dd > DD_HALF) w *= 0.5;

    let notional = BigInt(Math.floor(w * Number(state.cash)));
    const room = state.weightRoom(SYMBOL);
    if (notional > room) notional = room;
    if (notional > state.cash) notional = state.cash;

    // Keep the order's own price impact bounded at the latest known depth.
    const impact = state.impactBps(SYMBOL, notional);
    if (impact !== null && impact > BigInt(IMPACT_CAP_BPS)) {
      notional = (notional * BigInt(IMPACT_CAP_BPS)) / impact;
    }

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (notional < minNotional) return [];
    lastBuyAttempt = barIdx;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: SLIP_ENTRY }];
  },
});
