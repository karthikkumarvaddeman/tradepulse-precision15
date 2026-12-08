import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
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

interface DayData { symbol: string; date: string; candles: Candle[]; prior15: Candle[]; atr14: number }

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

// After a breakout, wait for price to pull back X% toward the breakout level before entering
function breakoutWithPullback(d: DayData, i: number, pullbackPct = 0.002): Action {
  if (i % 4 !== 3 || i < 8) return null;
  const prior = d.candles.slice(0, i - 3);
  if (!prior.length) return null;
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const curH = d.candles[i]!.close, prevH = d.candles[i - 4]!.close;
  const action: Action = prevH <= runHi && curH > runHi ? "BUY_CALL" : prevH >= runLo && curH < runLo ? "BUY_PUT" : null;
  if (!action) return null;
  const level = action === "BUY_CALL" ? runHi : runLo;
  const buf = level * pullbackPct;
  // Look ahead up to 3 candles for a pullback into the zone
  for (let j = i + 1; j < Math.min(i + 4, d.candles.length); j++) {
    const c = d.candles[j]!;
    const hitZone = action === "BUY_CALL" ? c.low <= level + buf && c.low >= level - buf : c.high >= level - buf && c.high <= level + buf;
    if (hitZone) return action; // entry at the pullback candle's close
  }
  return null; // no pullback within window, skip
}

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
    days.push({ symbol, date, candles, prior15: priorAll.slice(-150), atr14 });
  }
}
console.log(`Trading days loaded: ${days.length}`);

const STRATS: [string, (d: DayData, i: number) => Action][] = [
  ["DayHiLo-1h (immediate)", (d, i) => dayHiLoBreakout(d, i)],
  ["DayHiLo-1h + pullback 0.1%", (d, i) => breakoutWithPullback(d, i, 0.001)],
  ["DayHiLo-1h + pullback 0.2%", (d, i) => breakoutWithPullback(d, i, 0.002)],
  ["DayHiLo-1h + pullback 0.3%", (d, i) => breakoutWithPullback(d, i, 0.003)],
  ["DayHiLo-1h + pullback 0.5%", (d, i) => breakoutWithPullback(d, i, 0.005)],
];

for (const [name, fn] of STRATS) {
  let w = 0, l = 0, e = 0, pts = 0, signals = 0, mfes = 0;
  const trades: string[] = [];
  const openDays = new Set<string>();
  for (const d of days) {
    const posKey = `${d.symbol}:${d.date}`;
    if (openDays.has(posKey)) continue;
    for (let i = 0; i < d.candles.length; i++) {
      const end = candleEnd(d.candles[i]!);
      if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
      const action = fn(d, i);
      if (!action) continue;
      const entry = d.candles[i]!.close;
      const out = simulate(d.candles, i, action, entry, d.atr14);
      signals++;
      if (out.result === "WIN") w++; else if (out.result === "LOSS") l++; else e++;
      pts += out.pnl;
      const hhmm = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
      trades.push(`${d.date} ${hhmm} ${d.symbol} ${action} -> ${out.result} ${out.pnl >= 0 ? "+" : ""}${out.pnl.toFixed(0)}`);
      openDays.add(posKey);
      break;
    }
  }
  console.log(`\n${name.padEnd(30)} signals=${String(signals).padStart(4)}  W=${w} L=${l} EOD=${e}  pts=${pts >= 0 ? "+" : ""}${pts.toFixed(0)}  pts/trade=${(pts / Math.max(1, signals)).toFixed(1)}`);
  for (const t of trades.slice(-40)) console.log(`  ${t}`);
  if (trades.length > 40) console.log(`  ... +${trades.length - 40} earlier trades`);
}
