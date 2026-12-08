import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow } from "../src/application/marketClock.js";
import { DEFAULTS } from "../src/config/defaults.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const daysBack = Number(process.argv[2] ?? 120);
const rangeStart = new Date(Date.now() - daysBack * 86400e3);
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 5 * 60_000);

async function fetchChunk(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, "5minute", from, to, false, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  // ~18 days per chunk keeps 5m candles under Kite's per-request cap
  for (let s = from.getTime(); s < to.getTime(); s += 18 * 86400e3) {
    const e = new Date(Math.min(s + 18 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, new Date(s), e)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

type Action = "BUY_CALL" | "BUY_PUT" | null;
interface DayData { symbol: string; date: string; candles: Candle[]; prior: Candle[]; atr14: number }

function stFlip(d: DayData, i: number, period: number, mult: number): Action {
  if (i < 1) return null;
  const now = supertrend([...d.prior, ...d.candles.slice(0, i + 1)], period, mult);
  const prev = supertrend([...d.prior, ...d.candles.slice(0, i)], period, mult);
  if (!now || !prev || now === prev) return null;
  return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}

function simulate(dayCandles: Candle[], evalIdx: number, action: Action, entry: number, atr14: number) {
  const dir = action === "BUY_CALL" ? 1 : -1;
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

const days: DayData[] = [];
for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, spotEx);
  const index = resolveIndexInstrument(master, symbol);
  const fetchFrom = new Date(rangeStart.getTime() - 10 * 86400e3); // ~10d prior for ST/ATR warmup
  const raw = (await fetchRange(index.instrumentToken, fetchFrom, new Date())).map(toCandle);
  console.log(`${symbol}: ${raw.length} 5m candles`);
  const byDay = new Map<string, Candle[]>();
  for (const c of raw) {
    const k = dayKey(candleEnd(c));
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
  }
  const sorted = [...byDay.keys()].sort();
  for (let di = 0; di < sorted.length; di++) {
    const date = sorted[di]!;
    if (date < rangeStart.toLocaleDateString("en-CA", { timeZone: TZ })) continue;
    const candles = byDay.get(date)!;
    if (candles.length < 20) continue;
    const dayStart = Date.parse(candles[0]!.timestamp);
    const priorAll = raw.filter((c) => Date.parse(c.timestamp) + 5 * 60_000 <= dayStart);
    const atr14 = atr(priorAll.slice(-60)) ?? 0;
    if (!(atr14 > 0)) continue;
    days.push({ symbol, date, candles, prior: priorAll.slice(-200), atr14 });
  }
}
console.log(`Trading days loaded: ${days.length}`);

const STRATS: [string, (d: DayData, i: number) => Action][] = [
  ["ST14x3-5m-flip", (d, i) => stFlip(d, i, 14, 3)],
  ["ST10x3-5m-flip", (d, i) => stFlip(d, i, 10, 3)],
  ["ST14x2-5m-flip", (d, i) => stFlip(d, i, 14, 2)],
  ["ST20x3-5m-flip", (d, i) => stFlip(d, i, 20, 3)],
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
      signals++; mfes += out.mfe;
      if (out.result === "WIN") w++; else if (out.result === "LOSS") l++; else e++;
      pts += out.pnl;
      const hhmm = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
      trades.push(`${d.date} ${hhmm} IST ${d.symbol} ${action} @${entry.toFixed(1)} -> ${out.result} ${out.pnl >= 0 ? "+" : ""}${out.pnl.toFixed(0)}pts (MFE +${out.mfe.toFixed(0)})`);
      openDays.add(posKey);
      break;
    }
  }
  console.log(`\n${name.padEnd(16)} signals=${String(signals).padStart(4)}  W=${w} L=${l} EOD=${e}  pts=${pts >= 0 ? "+" : ""}${pts.toFixed(0)}  avgMFE=+${(mfes / Math.max(1, signals)).toFixed(0)}`);
  for (const t of trades.slice(-40)) console.log(`  ${t}`);
  if (trades.length > 40) console.log(`  ... +${trades.length - 40} earlier trades`);
}
void DEFAULTS;
