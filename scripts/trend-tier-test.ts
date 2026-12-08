import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const daysBack = Number(process.argv[2] ?? 180);
const rangeStart = new Date(Date.now() - daysBack * 86400e3);
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);

async function fetchChunk(token: number, interval: string, from: Date, to: Date): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, interval, from, to, false, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, interval: string, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, interval, new Date(s), e)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
type Action = "BUY_CALL" | "BUY_PUT" | null;

interface DayData { symbol: string; date: string; candles: Candle[]; prior15: Candle[]; atr14: number; prevDayClose: number }

function stFlipHist(d: DayData, i: number, period = 14, mult = 3): Action {
  if (i < 1) return null;
  const now = supertrend([...d.prior15, ...d.candles.slice(0, i + 1)], period, mult);
  const prev = supertrend([...d.prior15, ...d.candles.slice(0, i)], period, mult);
  if (!now || !prev || now === prev) return null;
  return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}
function gapFollow(d: DayData, i: number, minGap = 0.004): Action {
  if (d.candles.length < 3 || i < 2) return null;
  const open = d.candles[0]!.open;
  const gapPct = (open - d.prevDayClose) / d.prevDayClose;
  if (Math.abs(gapPct) <= minGap) return null;
  const prev = d.candles[i - 1]!.close, cur = d.candles[i]!.close;
  if (gapPct > minGap && prev <= open && cur > open) return "BUY_CALL";
  if (gapPct < -minGap && prev >= open && cur < open) return "BUY_PUT";
  return null;
}
function dayHiLoBreakout(d: DayData, i: number): Action {
  if (i % 4 !== 3 || i < 8) return null;
  const prior = d.candles.slice(0, i - 3);
  if (!prior.length) return null;
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const curH = d.candles[i]!.close, prevH = d.candles[i - 4]!.close;
  if (prevH <= runHi && curH > runHi) return "BUY_CALL";
  if (prevH >= runLo && curH < runLo) return "BUY_PUT";
  return null;
}
const trendCatch = (d: DayData, i: number): Action => gapFollow(d, i) ?? (i % 4 === 3 ? dayHiLoBreakout(d, i) : null);

function simulate(dayCandles: Candle[], evalIdx: number, action: Action, entry: number, atr14: number) {
  const dir = action === "BUY_CALL" ? 1 : -1;
  const stopDist = 1.5 * atr14;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let i = evalIdx + 1; i < dayCandles.length; i++) {
    const c = dayCandles[i]!;
    const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
    const hitTarget = dir === 1 ? c.high >= target : c.low <= target;
    if (hitStop) return { result: "LOSS" as const, pnl: dir * (stop - entry) };
    if (hitTarget) return { result: "WIN" as const, pnl: dir * (target - entry) };
  }
  const exit = dayCandles.at(-1)!.close;
  return { result: "EOD" as const, pnl: dir * (exit - entry) };
}

const days: DayData[] = [];
for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, spotEx);
  const index = resolveIndexInstrument(master, symbol);
  const fetchFrom = new Date(rangeStart.getTime() - 45 * 86400e3);
  const spot15 = (await fetchRange(index.instrumentToken, "15minute", fetchFrom, new Date())).map(toCandle);
  console.log(`${symbol}: ${spot15.length} candles`);
  const byDay = new Map<string, Candle[]>();
  for (const c of spot15) {
    const k = dayKey(candleEnd(c));
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
  }
  const sorted = [...byDay.keys()].sort();
  for (let di = 0; di < sorted.length; di++) {
    const date = sorted[di]!;
    if (date < rangeStart.toLocaleDateString("en-CA", { timeZone: TZ })) continue;
    const candles = byDay.get(date)!;
    if (candles.length < 10) continue;
    const dayStart = Date.parse(candles[0]!.timestamp);
    const priorAll = spot15.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
    const atr14 = atr(priorAll.slice(-60)) ?? 0;
    if (!(atr14 > 0)) continue;
    const prevDayCandles = di > 0 ? byDay.get(sorted[di - 1]!)! : [];
    const prevClose = prevDayCandles.length ? prevDayCandles.at(-1)!.close : candles[0]!.open;
    days.push({ symbol, date, candles, prior15: priorAll.slice(-150), atr14, prevDayClose: prevClose });
  }
}
console.log(`Trading days loaded: ${days.length}`);

function firstSignal(d: DayData, fn: (d: DayData, i: number) => Action): { i: number; action: Action } | null {
  for (let i = 0; i < d.candles.length; i++) {
    const end = candleEnd(d.candles[i]!);
    if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
    const a = fn(d, i);
    if (a) return { i, action: a };
  }
  return null;
}

// Two independent tiers per symbol-day: ST flip (primary) + trend-catch (secondary)
const st = { w: 0, l: 0, e: 0, pts: 0, n: 0 };
const tr = { w: 0, l: 0, e: 0, pts: 0, n: 0 };
let bothDays = 0, stOnlyDays = 0, trOnlyDays = 0, neitherDays = 0;
const trendTrades: string[] = [];
for (const d of days) {
  const s = firstSignal(d, (dd, i) => stFlipHist(dd, i));
  const t = firstSignal(d, trendCatch);
  const sp = s ? simulate(d.candles, s.i, s.action, d.candles[s.i]!.close, d.atr14) : null;
  const tp = t ? simulate(d.candles, t.i, t.action, d.candles[t.i]!.close, d.atr14) : null;
  if (sp) { st.n++; st.pts += sp.pnl; if (sp.result === "WIN") st.w++; else if (sp.result === "LOSS") st.l++; else st.e++; }
  if (tp) {
    tr.n++; tr.pts += tp.pnl; if (tp.result === "WIN") tr.w++; else if (tp.result === "LOSS") tr.l++; else tr.e++;
    const hhmm = candleEnd(d.candles[t.i]!).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
    trendTrades.push(`${d.date} ${hhmm} ${d.symbol} ${t.action} -> ${tp.result} ${tp.pnl >= 0 ? "+" : ""}${tp.pnl.toFixed(0)}`);
  }
  if (sp && tp) bothDays++; else if (sp) stOnlyDays++; else if (tp) trOnlyDays++; else neitherDays++;
}
const fmt = (x: { w: number; l: number; e: number; pts: number; n: number }) =>
  `signals=${x.n} W=${x.w} L=${x.l} EOD=${x.e} pts=${x.pts >= 0 ? "+" : ""}${x.pts.toFixed(0)} (~${(x.pts / Math.max(1, x.n)).toFixed(1)}/trade)`;
console.log(`\nST14x3-15m (primary):  ${fmt(st)}`);
console.log(`TrendCatch (secondary): ${fmt(tr)}`);
console.log(`Combined pts: ${(st.pts + tr.pts) >= 0 ? "+" : ""}${(st.pts + tr.pts).toFixed(0)}  (ST alone: ${st.pts >= 0 ? "+" : ""}${st.pts.toFixed(0)})`);
console.log(`\nDays: both=${bothDays} stOnly=${stOnlyDays} trendOnly=${trOnlyDays} neither=${neitherDays}`);
console.log(`\nLast 30 trend-tier trades:`);
for (const t of trendTrades.slice(-30)) console.log(`  ${t}`);
