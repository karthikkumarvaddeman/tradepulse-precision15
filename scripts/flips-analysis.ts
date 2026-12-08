import { env } from "../src/config/env.js";
import { getInstruments, resolveFuturesInstrument, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isMarketOpen, isWithinEntryWindow, istDateKey } from "../src/application/marketClock.js";
import { atr, supertrend, vwap } from "../src/indicators/indicators.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const daysBack = Number(process.argv[2] ?? 180);
const rangeStart = new Date(Date.now() - daysBack * 86400e3);
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);

async function fetchChunk(token: number, interval: string, from: Date, to: Date, oi: boolean): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, interval, from, to, oi, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, interval: string, from: Date, to: Date, oi: boolean): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, interval, new Date(s), e, oi)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

function simulate(dayCandles: Candle[], evalIdx: number, dir: 1 | -1, entry: number, atr14: number) {
  const stopDist = 1.5 * atr14;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  let mfe = 0;
  for (let i = evalIdx + 1; i < dayCandles.length; i++) {
    const c = dayCandles[i]!;
    const fav = dir === 1 ? c.high - entry : entry - c.low;
    if (fav > mfe) mfe = fav;
    const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
    const hitTarget = dir === 1 ? c.high >= target : c.low <= target;
    if (hitStop) return { result: "LOSS" as const, pnl: dir * (stop - entry), mfe };
    if (hitTarget) return { result: "WIN" as const, pnl: dir * (target - entry), mfe };
  }
  const exit = dayCandles.at(-1)!.close;
  return { result: "EOD" as const, pnl: dir * (exit - entry), mfe };
}

interface Flip { symbol: string; date: string; time: string; action: string; result: string; pnl: number;
  rangeATR: number; volRatio: number; timeMin: number; gapPct: number; prevRetPct: number; distVWAP: number; }

const flips: Flip[] = [];

for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
  const futEx = symbol === "NIFTY" ? "NFO" : "BFO";
  const [spotMaster, futMaster] = await Promise.all([getInstruments(creds, spotEx), getInstruments(creds, futEx)]);
  const index = resolveIndexInstrument(spotMaster, symbol);
  const fut = resolveFuturesInstrument(futMaster, symbol, new Date());
  const fetchFrom = new Date(rangeStart.getTime() - 45 * 86400e3);
  const nowD = new Date();
  const [spot15, fut15] = await Promise.all([
    fetchRange(index.instrumentToken, "15minute", fetchFrom, nowD, false).then((r) => r.map(toCandle)),
    fetchRange(fut.instrumentToken, "15minute", fetchFrom, nowD, true).then((r) => r.map(toCandle)),
  ]);
  const s15 = completedCandles(spot15, 15, nowD);
  const f15 = completedCandles(fut15, 15, nowD);
  const futByTs = new Map(f15.map((c) => [c.timestamp, c]));

  const byDay = new Map<string, Candle[]>();
  for (const c of s15) {
    const k = dayKey(candleEnd(c));
    const arr = byDay.get(k) ?? [];
    arr.push(c);
    byDay.set(k, arr);
  }
  const sortedDays = [...byDay.keys()].sort();

  for (let di = 1; di < sortedDays.length; di++) {
    const date = sortedDays[di]!;
    if (date < rangeStart.toLocaleDateString("en-CA", { timeZone: TZ })) continue;
    const candles = byDay.get(date)!;
    if (candles.length < 10) continue;
    const dayStart = Date.parse(candles[0]!.timestamp);
    const priorAll = s15.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
    const prior15 = priorAll.slice(-150);
    const atr14 = atr(priorAll.slice(-60)) ?? 0;
    if (!(atr14 > 0)) continue;
    const prevDay = byDay.get(sortedDays[di - 1]!) ?? [];
    const prevClose = prevDay.at(-1)?.close ?? candles[0]!.open;
    const prevOpen = prevDay[0]?.open ?? prevClose;
    const prevRetPct = prevOpen > 0 ? (prevClose - prevOpen) / prevOpen : 0;
    const open = candles[0]!.open;
    const gapPct = prevClose > 0 ? (open - prevClose) / prevClose : 0;

    let signaled = false;
    for (let i = 0; i < candles.length; i++) {
      const end = candleEnd(candles[i]!);
      if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
      const series = [...prior15, ...candles.slice(0, i + 1)];
      const prevSeries = [...prior15, ...candles.slice(0, i)];
      const nowSt = supertrend(series, 14, 3);
      const prevSt = supertrend(prevSeries, 14, 3);
      if (!nowSt || !prevSt || nowSt === prevSt) continue;
      if (signaled) break; // one signal per symbol-day like live
      const action = nowSt === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
      const dir = action === "BUY_CALL" ? 1 : -1;
      const entry = candles[i]!.close;
      const out = simulate(candles, i, dir, entry, atr14);
      // features knowable at flip time
      const c = candles[i]!;
      const rangeATR = (c.high - c.low) / atr14;
      const vols = candles.slice(0, i).map((x) => futByTs.get(x.timestamp)?.volume ?? 0).filter((v) => v > 0);
      const avgVol = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : 0;
      const volRatio = avgVol > 0 ? (futByTs.get(c.timestamp)?.volume ?? 0) / avgVol : 0;
      const hm = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      const timeMin = (hh ?? 0) * 60 + (mm ?? 0);
      const sess = candles.slice(0, i + 1).map((x) => futByTs.get(x.timestamp)).filter(Boolean) as Candle[];
      const vv = vwap(sess);
      const distVWAP = vv && vv > 0 ? ((entry - vv) / vv) * 100 * dir : 0; // positive = with direction
      flips.push({ symbol, date, time: hm, action, result: out.result, pnl: out.pnl, rangeATR, volRatio, timeMin, gapPct: gapPct * 100, prevRetPct: prevRetPct * 100, distVWAP });
      signaled = true;
    }
  }
  console.log(`${symbol}: flips recorded so far ${flips.length}`);
}

console.log(`\n=== ${flips.length} flips ===`);
const wins = flips.filter((f) => f.result === "WIN" || (f.result === "EOD" && f.pnl > 0));
const losses = flips.filter((f) => f.result === "LOSS" || (f.result === "EOD" && f.pnl <= 0));
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };
const avg = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;
for (const [name, key] of [["range/ATR", "rangeATR"], ["volRatio", "volRatio"], ["timeMin", "timeMin"], ["gapPct", "gapPct"], ["prevRetPct", "prevRetPct"], ["distVWAP%", "distVWAP"]] as const) {
  console.log(`${name.padEnd(12)} WIN avg=${avg(wins.map((f) => f[key])).toFixed(2)} med=${med(wins.map((f) => f[key])).toFixed(2)} | LOSS avg=${avg(losses.map((f) => f[key])).toFixed(2)} med=${med(losses.map((f) => f[key])).toFixed(2)}`);
}
console.log(`\nWinners: ${wins.length}  Losers: ${losses.length}  total pts=${flips.reduce((s, f) => s + f.pnl, 0).toFixed(0)}`);
// try simple thresholds
for (const [label, pred] of [
  ["volRatio>=1.0", (f: Flip) => f.volRatio >= 1.0],
  ["volRatio>=1.2", (f: Flip) => f.volRatio >= 1.2],
  ["timeMin>=13:00", (f: Flip) => f.timeMin >= 780],
  ["rangeATR>=0.8", (f: Flip) => f.rangeATR >= 0.8],
  ["distVWAP>0 (with VWAP)", (f: Flip) => f.distVWAP > 0],
  ["gapPct>0.4 same dir", (f: Flip) => Math.sign(f.gapPct) === (f.action === "BUY_CALL" ? 1 : -1) && Math.abs(f.gapPct) > 0.4],
] as const) {
  const sel = flips.filter(pred);
  const pts = sel.reduce((s, f) => s + f.pnl, 0);
  const w = sel.filter((f) => f.pnl > 0).length;
  console.log(`${label.padEnd(24)} n=${String(sel.length).padStart(3)} pts=${pts >= 0 ? "+" : ""}${pts.toFixed(0)} winRate=${(100 * w / Math.max(1, sel.length)).toFixed(0)}%`);
}
