import { supertrend, bollinger, ema, atr } from "../indicators/indicators.js";
import type { Candle } from "../domain/types.js";

export type AltAction = "BUY_CALL" | "BUY_PUT" | null;
export type AltStrategyMode = "vwap" | "gapfade" | "combo" | "combo-late" | "combo-regime" | "supertrend";

/**
 * Alternative entry rules evaluated on the latest completed 15m candle of the
 * current IST session. `dayCandles` must be today's completed candles in
 * chronological order (>=3). Returns the signal direction or null.
 *
 * Backtested ~positive on 6 months of NIFTY/SENSEX data; still unproven live.
 */
/** Supertrend(14,3) flip at a specific index of a completed-candle series. */
export function supertrendFlipAt(series: Candle[], idx: number): AltAction {
  if (idx < 1) return null;
  const nowSt = supertrend(series.slice(0, idx + 1), 14, 3);
  const prevSt = supertrend(series.slice(0, idx), 14, 3);
  if (!nowSt || !prevSt || nowSt === prevSt) return null;
  return nowSt === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}

/** Developing day high/low breakout on hourly close (first break of running extreme). */
export function dayHiLoBreakout(dayCandles: Candle[], i: number): AltAction {
  if (i % 4 !== 3 || i < 8) return null;
  const prior = dayCandles.slice(0, i - 3);
  if (!prior.length) return null;
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = dayCandles[i]!.close;
  const prev = dayCandles[i - 4]!.close;
  if (prev <= runHi && cur > runHi) return "BUY_CALL";
  if (prev >= runLo && cur < runLo) return "BUY_PUT";
  return null;
}

/**
 * Squeeze-fire (KC+BB): Bollinger(20,2) contracting inside Keltner(EMA20 ± 2*ATR10)
 * then expanding back outside = volatility release. Backtested +15-18 pts/tr on
 * 240d/120d NIFTY+SENSEX 15m — positive both windows, ~30% win rate.
 */
export function squeezeFire15m(series: Candle[], idx: number): AltAction {
  if (idx < 30 || series.length < 40) return null;
  const win = series.slice(Math.max(0, idx - 60), idx + 1);
  const closes = win.map((c) => c.close);
  const e20 = ema(closes, 20);
  const a10 = atr(win, 10);
  const bbNow = bollinger(closes, 20, 2);
  const closesPrev = closes.slice(0, -1);
  const bbPrev = bollinger(closesPrev, 20, 2);
  if (e20 == null || a10 == null || !bbNow || !bbPrev) return null;
  // Keltner on current and prior windows
  const winPrev = series.slice(Math.max(0, idx - 61), idx);
  const e20p = ema(winPrev.map((c) => c.close), 20);
  const a10p = atr(winPrev, 10);
  if (e20p == null || a10p == null) return null;
  const kcUpNow = e20 + 2 * a10, kcLoNow = e20 - 2 * a10;
  const kcUpPrev = e20p + 2 * a10p, kcLoPrev = e20p - 2 * a10p;
  const wasIn = bbPrev.upper < kcUpPrev && bbPrev.lower > kcLoPrev;
  if (!wasIn) return null;
  if (bbNow.upper > kcUpNow) return "BUY_CALL";
  if (bbNow.lower < kcLoNow) return "BUY_PUT";
  return null;
}

/**
 * MOM3: 3 consecutive same-direction 15m closes, only when NOT inside a
 * KC(EMA20 ± 2*ATR10) squeeze. Combo-sweep: +19/+36 pts/tr both windows;
 * premium backtest 62d: +₹1,137 over 85 trades, 56% win, PF 1.14 — the only
 * new formula positive at both index and premium level. Paper evidence tier.
 */
export function mom3Fire15m(series: Candle[], idx: number): AltAction {
  if (idx < 4 || series.length < 45) return null;
  const d1 = Math.sign(series[idx]!.close - series[idx - 1]!.close);
  const d2 = Math.sign(series[idx - 1]!.close - series[idx - 2]!.close);
  const d3 = Math.sign(series[idx - 2]!.close - series[idx - 3]!.close);
  if (!(d1 !== 0 && d1 === d2 && d2 === d3)) return null;
  const win = series.slice(Math.max(0, idx - 60), idx + 1);
  const closes = win.map((c) => c.close);
  const bb = bollinger(closes, 20, 2);
  const e20 = ema(closes, 20);
  const a10 = atr(win, 10);
  if (!bb || e20 == null || a10 == null) return null;
  const inSqueeze = bb.upper < e20 + 2 * a10 && bb.lower > e20 - 2 * a10;
  if (inSqueeze) return null;
  return d1 === 1 ? "BUY_CALL" : "BUY_PUT";
}

/** Swing break N=8: close breaks prior 8-candle high/low with range >= 0.8*ATR.
 *  Earlier trigger than ST flip — backtested positive on futures. */
export function swingBreak8(series: Candle[], idx: number, atr14: number): AltAction {
  if (idx < 10 || series.length < 20) return null;
  const prior = series.slice(idx - 8, idx);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = series[idx]!.close;
  const prev = series[idx - 1]!.close;
  if (series[idx]!.high - series[idx]!.low < 0.8 * atr14) return null;
  if (prev <= runHi && cur > runHi) return "BUY_CALL";
  if (prev >= runLo && cur < runLo) return "BUY_PUT";
  return null;
}

/** Swing break N=8 with fakeout filters: close must clear the level by >=0.1*ATR
 *  AND the break candle must close strong (body >50% of range, close in extreme
 *  25% in signal direction). Backtested: +22.6 pts/trade vs +14.8 unfiltered. */
export function swingBreak8Confirmed(series: Candle[], idx: number, atr14: number): AltAction {
  if (idx < 10 || series.length < 20) return null;
  const prior = series.slice(idx - 8, idx);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = series[idx]!.close;
  const prev = series[idx - 1]!.close;
  const c = series[idx]!;
  if (c.high - c.low < 0.8 * atr14) return null;

  let action: AltAction = null;
  let level = 0;
  if (prev <= runHi && cur > runHi) { action = "BUY_CALL"; level = runHi; }
  else if (prev >= runLo && cur < runLo) { action = "BUY_PUT"; level = runLo; }
  if (!action) return null;

  // margin filter: close must clear level by >= 0.1*ATR
  if (Math.abs(cur - level) < 0.1 * atr14) return null;

  // strong-close filter: body >50% of range, close in extreme 25% of candle
  const range = c.high - c.low;
  if (range <= 0) return null;
  const body = Math.abs(c.close - c.open);
  if (body < 0.5 * range) return null;
  const pos = (c.close - c.low) / range;
  return action === "BUY_CALL" ? (pos >= 0.75 ? action : null) : (pos <= 0.25 ? action : null);
}

/** Bollinger(20, 1.5) breakout on trailing history + day candles. Close crosses outside band → continuation. */
export function bbBreakout20x1_5(series: Candle[], idx: number): AltAction {
  if (idx < 1) return null;
  const nowCloses = series.slice(0, idx + 1).map((c) => c.close);
  const prevCloses = series.slice(0, idx).map((c) => c.close);
  const nowBB = bollinger(nowCloses, 20, 1.5);
  const prevBB = bollinger(prevCloses, 20, 1.5);
  if (!nowBB || !prevBB) return null;
  const cur = series[idx]!.close, prevClose = series[idx - 1]!.close;
  if (prevClose <= prevBB.upper && cur > nowBB.upper) return "BUY_CALL";
  if (prevClose >= prevBB.lower && cur < nowBB.lower) return "BUY_PUT";
  return null;
}

/** ST14x3 flip with range filter on trailing history + day candles. */
export function stFlipHistWithRange(dayData: { atr14: number }, series: Candle[], idx: number, period = 14, mult = 3): AltAction {
  if (idx < 1) return null;
  const now = supertrend(series.slice(0, idx + 1), period, mult);
  const prev = supertrend(series.slice(0, idx), period, mult);
  if (!now || !prev || now === prev) return null;
  const c = series[idx]!;
  const range = c.high - c.low;
  if (range < 0.8 * dayData.atr14) return null;
  return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}

/** Approximate POC from candle data: group by price bins, find highest volume level. */
export function approximatePOC(candles: Candle[], binSize = 10): number {
  if (candles.length < 5) return 0;

  const prices: number[] = [];
  const volumes: number[] = [];

  // Use typical price (H+L+C)/3 for each candle
  for (const c of candles) {
    const tp = (c.high + c.low + c.close) / 3;
    prices.push(tp);
    volumes.push(c.volume ?? 0);
  }

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const bins = Math.ceil((maxPrice - minPrice) / binSize) + 1;

  const binVolumes = new Array(bins).fill(0);

  for (let i = 0; i < prices.length; i++) {
    const binIndex = Math.floor((prices[i]! - minPrice) / binSize);
    binVolumes[binIndex] = (binVolumes[binIndex] ?? 0) + (volumes[i] ?? 0);
  }

  const pocIndex = binVolumes.indexOf(Math.max(...binVolumes));
  return minPrice + (pocIndex * binSize) + (binSize / 2);
}

/** POC-based signal: price tests POC level, direction based on position vs POC.
 *  `pocCandles` should be the current session's completed candles (intraday
 *  value area). Falls back to the full series prefix when not provided. */
export function pocSignal(series: Candle[], idx: number, atr14: number, pocCandles?: Candle[]): AltAction {
  if (idx < 1 || series.length < 20) return null;

  const pool = pocCandles ?? series.slice(0, idx + 1);
  if (pool.length < 8) return null;
  const poc = approximatePOC(pool, 10);
  if (poc === 0) return null;

  const c = series[idx]!;
  const price = c.close;
  const distanceToPOC = Math.abs(price - poc);
  const threshold = atr14 * 0.5;

  if (distanceToPOC > threshold) return null;

  // Direction based on price position vs POC
  if (price > poc) return "BUY_CALL";
  if (price < poc) return "BUY_PUT";
  return null;
}

export function altEntryAction(
  mode: AltStrategyMode,
  dayCandles: { open: number; high: number; low: number; close: number }[],
  prevDayClose: number,
  sessionVwap: number,
  latestCandleEndMinutes?: number,
  prevDayRetPct = 0,
  history15m?: Candle[],
): AltAction {
  if (dayCandles.length < 3 || !(sessionVwap > 0) || !(prevDayClose > 0)) return null;
  const prev = dayCandles[dayCandles.length - 2]!;
  const cur = dayCandles[dayCandles.length - 1]!;
  const open = dayCandles[0]!.open;
  const gapPct = (open - prevDayClose) / prevDayClose;
  const isGapDay = Math.abs(gapPct) > 0.004;

  // combo-regime: regime gate by yesterday's day return.
  // calm (|ret| <= 0.4%) -> gaps are noise, fade them; skip VWAP.
  // trending (|ret| > 0.4%) -> don't fade gaps; late VWAP crosses only.
  if (mode === "combo-regime") {
    const calm = Math.abs(prevDayRetPct) <= 0.004;
    if (isGapDay) {
      if (!calm) return null;
      if (gapPct > 0.004 && prev.close >= open && cur.close < open && cur.close > prevDayClose) return "BUY_PUT";
      if (gapPct < -0.004 && prev.close <= open && cur.close > open && cur.close < prevDayClose) return "BUY_CALL";
      return null;
    }
    if (calm) return null;
    if (latestCandleEndMinutes !== undefined && latestCandleEndMinutes < 13 * 60) return null;
    if (prev.close <= sessionVwap && cur.close > sessionVwap) return "BUY_CALL";
    if (prev.close >= sessionVwap && cur.close < sessionVwap) return "BUY_PUT";
    return null;
  }

  // supertrend: 15m Supertrend(14,3) direction flip on trailing history
  // (chart-style calculation). 180d sweep: 73 trades, +2093 underlying pts.
  // Day-candles-only Supertrend was tested and rejected — without history the
  // bands never catch up and flips are missed (e.g. 2026-11-23 selloff).
  if (mode === "supertrend") {
    const series = (history15m?.length ? history15m : dayCandles) as Candle[];
    if (series.length < 15) return null;
    return supertrendFlipAt(series, series.length - 1);
  }

  // gapfade: fade >0.4% opening gaps back toward previous day's close.
  // Only fire while price is still on the gap side of prevDayClose (target ahead).
  // In combo modes this rule owns gap days exclusively.
  if (mode === "gapfade" || ((mode === "combo" || mode === "combo-late") && isGapDay)) {
    if (gapPct > 0.004 && prev.close >= open && cur.close < open && cur.close > prevDayClose) return "BUY_PUT";
    if (gapPct < -0.004 && prev.close <= open && cur.close > open && cur.close < prevDayClose) return "BUY_CALL";
    return null;
  }

  // combo-late restricts the VWAP leg to candles ending at/after 13:00 IST —
  // backtest showed afternoon crosses carry the edge; midday crosses are noise.
  if (mode === "combo-late" && latestCandleEndMinutes !== undefined && latestCandleEndMinutes < 13 * 60) return null;

  if (prev.close <= sessionVwap && cur.close > sessionVwap) return "BUY_CALL";
  if (prev.close >= sessionVwap && cur.close < sessionVwap) return "BUY_PUT";
  return null;
}
