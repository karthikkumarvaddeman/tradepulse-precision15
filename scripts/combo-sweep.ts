import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, adx, ema, rsi, supertrend, bollinger } from "../src/indicators/indicators.js";
import { swingBreak8Confirmed, dayHiLoBreakout } from "../src/strategy/altStrategies.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const endMinOf = (d: Date) => { const p = new Date(d.toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };

async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        for (const c of await fetchHistoricalCandles(creds, token, "15minute", new Date(s), e, false, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) { if ((err as { status?: number }).status !== 429 || a === 5) throw err; await sleep(5000 * (a + 1)); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// KC squeeze state helper (BB inside KC)
function squeezeState(series: Candle[], idx: number): boolean | null {
  if (idx < 40) return null;
  const win = series.slice(Math.max(0, idx - 60), idx + 1);
  const closes = win.map((c) => c.close);
  const bb = bollinger(closes, 20, 2);
  const e20 = ema(closes, 20);
  const a10 = atr(win, 10);
  if (!bb || e20 == null || a10 == null) return null;
  return bb.upper < e20 + 2 * a10 && bb.lower > e20 - 2 * a10;
}

// KCBB squeeze-fire trigger
function kcbbTrigger(series: Candle[], idx: number): number | null {
  if (idx < 45) return null;
  const bands = (i: number) => {
    const win = series.slice(Math.max(0, i - 60), i + 1);
    const closes = win.map((c) => c.close);
    const bb = bollinger(closes, 20, 2);
    const e20 = ema(closes, 20);
    const a10 = atr(win, 10);
    return bb && e20 != null && a10 != null ? { bb, kcUp: e20 + 2 * a10, kcLo: e20 - 2 * a10 } : null;
  };
  const now = bands(idx), prev = bands(idx - 1);
  if (!now || !prev) return null;
  const wasIn = prev.bb.upper < prev.kcUp && prev.bb.lower > prev.kcLo;
  if (!wasIn) return null;
  if (now.bb.upper > now.kcUp) return 1;
  if (now.bb.lower < now.kcLo) return -1;
  return null;
}

interface Ctx { dir: number; dayIdxInDay: number; dayCandles: Candle[] }

function triggerDir(name: string, all: Candle[], i: number, dayStartIdx: number, dayCandles: Candle[], atr14: number): number | null {
  const k = i - dayStartIdx;
  if (name === "swing8") { const a = swingBreak8Confirmed(all, i, atr14); return a === "BUY_CALL" ? 1 : a === "BUY_PUT" ? -1 : null; }
  if (name === "stflip") {
    const w = all.slice(Math.max(0, i - 300), i + 1);
    const wp = all.slice(Math.max(0, i - 301), i);
    const a = supertrend(w, 14, 3), b = supertrend(wp, 14, 3);
    const d1 = a === "BULLISH" ? 1 : a === "BEARISH" ? -1 : 0;
    const d0 = b === "BULLISH" ? 1 : b === "BEARISH" ? -1 : 0;
    return d1 && d0 && d1 !== d0 ? d1 : null;
  }
  if (name === "kcbb") return kcbbTrigger(all, i);
  if (name === "dayhilo") { const a = dayHiLoBreakout(dayCandles, k); return a === "BUY_CALL" ? 1 : a === "BUY_PUT" ? -1 : null; }

  const c = all[i]!;
  const win = all.slice(Math.max(0, i - 300), i + 1);
  const closes = win.map((x) => x.close);
  const w15 = all.slice(Math.max(0, i - 30), i + 1);

  if (name === "rsiRev") { // mean reversion: RSI extreme on completed candle
    const r = rsi(closes, 14);
    if (r == null) return null;
    return r < 30 ? 1 : r > 70 ? -1 : null;
  }
  if (name === "rsiRev2") { // stricter RSI extremes
    const r = rsi(closes, 14);
    if (r == null) return null;
    return r < 25 ? 1 : r > 75 ? -1 : null;
  }
  if (name === "emaX") { // EMA9/21 crossover
    const e9 = ema(closes, 9), e21 = ema(closes, 21);
    if (e9 == null || e21 == null || win.length < 22) return null;
    const e9p = ema(win.slice(0, -1).map((x) => x.close), 9), e21p = ema(win.slice(0, -1).map((x) => x.close), 21);
    if (e9p == null || e21p == null) return null;
    if (e9p <= e21p && e9 > e21) return 1;
    if (e9p >= e21p && e9 < e21) return -1;
    return null;
  }
  if (name === "donch") { // Donchian 20-candle breakout
    if (i < 20) return null;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - 20; j < i; j++) { hi = Math.max(hi, all[j]!.high); lo = Math.min(lo, all[j]!.low); }
    if (c.close > hi) return 1;
    if (c.close < lo) return -1;
    return null;
  }
  if (name === "donch40") { // wider Donchian 40
    if (i < 40) return null;
    let hi = -Infinity, lo = Infinity;
    for (let j = i - 40; j < i; j++) { hi = Math.max(hi, all[j]!.high); lo = Math.min(lo, all[j]!.low); }
    if (c.close > hi) return 1;
    if (c.close < lo) return -1;
    return null;
  }
  if (name === "mom3") { // 3 consecutive same-direction closes → continuation
    if (i < 3) return null;
    const d1 = Math.sign(all[i]!.close - all[i - 1]!.close);
    const d2 = Math.sign(all[i - 1]!.close - all[i - 2]!.close);
    const d3 = Math.sign(all[i - 2]!.close - all[i - 3]!.close);
    if (d1 !== 0 && d1 === d2 && d2 === d3) return d1;
    return null;
  }
  if (name === "mom3rev") { // 3 consecutive → fade (mean reversion)
    const d = triggerDir("mom3", all, i, dayStartIdx, dayCandles, atr14);
    return d == null ? null : -d;
  }
  if (name === "engulf") { // engulfing candle after 3+ directional closes
    if (i < 4) return null;
    const p = all[i - 1]!, cc = all[i]!;
    const bodyP = p.close - p.open, bodyC = cc.close - cc.open;
    if (bodyC > 0 && bodyP < 0 && cc.close > p.open && cc.open < p.close) {
      let downs = 0; for (let j = i - 1; j >= i - 3 && j >= 0; j--) if (all[j]!.close < all[j]!.open) downs++;
      if (downs >= 2) return 1;
    }
    if (bodyC < 0 && bodyP > 0 && cc.close < p.open && cc.open > p.close) {
      let ups = 0; for (let j = i - 1; j >= i - 3 && j >= 0; j--) if (all[j]!.close > all[j]!.open) ups++;
      if (ups >= 2) return -1;
    }
    return null;
  }
  if (name === "bbBreak") { // close beyond Bollinger(20,2) → breakout continuation
    if (i < 25) return null;
    const bb = bollinger(closes, 20, 2);
    if (!bb) return null;
    if (c.close > bb.upper) return 1;
    if (c.close < bb.lower) return -1;
    return null;
  }
  if (name === "bbFade") { // close beyond BB → fade back inside
    const d = triggerDir("bbBreak", all, i, dayStartIdx, dayCandles, atr14);
    return d == null ? null : -d;
  }
  if (name === "diX") { // +DI crosses above -DI
    if (i < 20) return null;
    const a = adx(w15, 14), b = adx(all.slice(Math.max(0, i - 31), i), 14);
    if (!a || !b) return null;
    if (b.plusDi <= b.minusDi && a.plusDi > a.minusDi) return 1;
    if (b.plusDi >= b.minusDi && a.plusDi < a.minusDi) return -1;
    return null;
  }
  if (name === "rangeX") { // wide-range candle closing in direction
    if (i < 15) return null;
    const a14 = atr(all.slice(Math.max(0, i - 15), i + 1), 14);
    if (!a14 || c.high - c.low < 1.5 * a14) return null;
    const pos = (c.close - c.low) / (c.high - c.low || 1);
    if (pos > 0.7) return 1;
    if (pos < 0.3) return -1;
    return null;
  }
  if (name === "inside") { // inside bar then break of mother-bar extreme
    if (i < 2) return null;
    const m = all[i - 2]!, ib = all[i - 1]!;
    if (!(ib.high < m.high && ib.low > m.low)) return null; // ib must be inside m
    if (c.close > m.high) return 1;
    if (c.close < m.low) return -1;
    return null;
  }
  if (name === "vwapX") { // session VWAP cross (typical-price proxy, no volume)
    if (k < 3) return null;
    const tp = (x: Candle) => (x.high + x.low + x.close) / 3;
    let vNow = 0, vPrev = 0;
    for (let j = 0; j <= k; j++) vNow += tp(dayCandles[j]!);
    for (let j = 0; j < k; j++) vPrev += tp(dayCandles[j]!);
    vNow /= k + 1; vPrev /= k;
    const prevClose = dayCandles[k - 1]!.close, curClose = c.close;
    if (prevClose <= vPrev && curClose > vNow) return 1;
    if (prevClose >= vPrev && curClose < vNow) return -1;
    return null;
  }
  return null;
}

function filterOk(name: string, all: Candle[], i: number, dir: number, dayCandles: Candle[]): boolean {
  const win = all.slice(Math.max(0, i - 300), i + 1);
  const closes = win.map((c) => c.close);
  if (name === "none") return true;
  if (name === "adx20" || name === "adx25") {
    const ad = adx(win, 14);
    const th = name === "adx20" ? 20 : 25;
    return !!ad && ad.adx >= th;
  }
  if (name === "emaAlign") {
    const e20 = ema(closes, 20), e50 = ema(closes, 50);
    if (e20 == null || e50 == null) return false;
    return dir === 1 ? e20 > e50 : e20 < e50;
  }
  if (name === "ema9") {
    const e9 = ema(closes, 9), e21 = ema(closes, 21);
    if (e9 == null || e21 == null) return false;
    return dir === 1 ? e9 > e21 : e9 < e21;
  }
  if (name === "morning") { const m = endMinOf(end15(all[i]!)); return m < 12 * 60; }
  if (name === "notSqueeze") { const s = squeezeState(all, i); return s === false; } // avoid firing inside squeeze
  if (name === "inSqueeze") { const s = squeezeState(all, i); return s === true; }
  if (name === "adx20+ema") {
    const ad = adx(win, 14); const e20 = ema(closes, 20), e50 = ema(closes, 50);
    if (!ad || ad.adx < 20 || e20 == null || e50 == null) return false;
    return dir === 1 ? e20 > e50 : e20 < e50;
  }
  return true;
}

function exits(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number) {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), won: false };
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const TRIGGERS = (process.argv[3] ?? "swing8,stflip,kcbb,dayhilo").split(",");
  const FILTERS = (process.argv[4] ?? "none,adx20,adx25,emaAlign,ema9,morning,notSqueeze,adx20+ema").split(",");
  const combos = TRIGGERS.flatMap((t) => FILTERS.map((f) => `${t}+${f}`));
  const res = new Map<string, { pts: number; trades: number; wins: number }>(combos.map((c) => [c, { pts: 0, trades: 0, wins: 0 }]));

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), 15, now);
    console.log(`${symbol}: ${all.length} candles`);

    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(end15(all[i]!)) !== dayKey(end15(all[i - 1]!))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      if (ds < 100) continue;
      let dayEnd = ds;
      while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
      const dayCandles = all.slice(ds, dayEnd + 1);
      for (const combo of combos) {
        const [trig, filt] = combo.split("+");
        const r = res.get(combo)!;
        let busyUntil = -1, dayTrades = 0;
        for (let i = ds + 5; i < dayEnd && dayTrades < 2; i++) {
          if (i <= busyUntil) continue;
          const end = end15(all[i]!);
          if (!isWithinEntryWindow(end, TZ)) continue;
          const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
          if (!(atr14 > 0)) continue;
          const dir = triggerDir(trig!, all, i, ds, dayCandles, atr14);
          if (!dir) continue;
          if (!filterOk(filt!, all, i, dir, dayCandles)) continue;
          const ex = exits(all, i + 1, dir, 1.5 * atr14, dayEnd);
          r.pts += ex.pts; r.trades++; if (ex.won) r.wins++;
          busyUntil = i + 1; dayTrades++;
        }
      }
    }
    await sleep(400);
  }

  const rows = [...res.entries()].map(([k, v]) => ({ k, ...v, avg: v.trades ? v.pts / v.trades : 0 })).sort((a, b) => b.avg - a.avg);
  console.log(`\n=== ${daysBack}d | trigger x filter | 15m | 1.5ATR/1.5R/EOD | NIFTY+SENSEX ===`);
  for (const r of rows) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(0) : "0";
    console.log(`${r.k.padEnd(22)} ${String(r.trades).padStart(4)} tr  win ${wr.padStart(3)}%  pts ${String(Math.round(r.pts)).padStart(6)}  pts/tr ${r.avg.toFixed(1).padStart(6)}`);
  }
}
main().catch(console.error);
