import { env } from "../src/config/env.js";
import { NIFTY50 } from "../src/application/signalEngine.js";
import { getInstruments } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const daysBack = Number(process.argv[2] ?? 60);
const rangeStart = new Date(Date.now() - daysBack * 86400e3);
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);

async function fetchChunk(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, "15minute", from, to, false, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, new Date(s), e)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

function simulate(dayCandles: Candle[], evalIdx: number, dir: 1 | -1, entry: number, atr14: number) {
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

const nse = await getInstruments(creds, "NSE");
const bySymbol = new Map(nse.filter((i) => i.instrumentType === "EQ").map((i) => [i.tradingsymbol, i]));
const fetchFrom = new Date(rangeStart.getTime() - 15 * 86400e3);
const nowD = new Date();

let totFlips = 0, totPts = 0, totW = 0, totL = 0, totE = 0;
const rows: string[] = [];

for (const sym of NIFTY50) {
  const inst = bySymbol.get(sym);
  if (!inst) { rows.push(`${sym.padEnd(14)} no instrument`); continue; }
  let flips = 0, w = 0, l = 0, e = 0, pts = 0;
  try {
    const series = completedCandles((await fetchRange(inst.instrumentToken, fetchFrom, nowD)).map(toCandle), 15, nowD);
    const byDay = new Map<string, Candle[]>();
    for (const c of series) {
      const k = dayKey(candleEnd(c));
      const arr = byDay.get(k) ?? [];
      arr.push(c);
      byDay.set(k, arr);
    }
    const sortedDays = [...byDay.keys()].sort();
    for (let di = 0; di < sortedDays.length; di++) {
      const date = sortedDays[di]!;
      if (date < dayKey(rangeStart)) continue;
      const candles = byDay.get(date)!;
      if (candles.length < 10) continue;
      const dayStart = Date.parse(candles[0]!.timestamp);
      const priorAll = series.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      let signaled = false;
      for (let i = 0; i < candles.length; i++) {
        const end = candleEnd(candles[i]!);
        if (!isWithinEntryWindow(end, TZ)) continue;
        const idx = series.indexOf(candles[i]!);
        if (idx < 1) continue;
        const nowSt = supertrend(series.slice(0, idx + 1), 14, 3);
        const prevSt = supertrend(series.slice(0, idx), 14, 3);
        if (!nowSt || !prevSt || nowSt === prevSt) continue;
        if (signaled) break;
        const dir = nowSt === "BULLISH" ? 1 : -1;
        const out = simulate(candles, i, dir, candles[i]!.close, atr14);
        flips++; pts += out.pnl;
        if (out.result === "WIN") w++; else if (out.result === "LOSS") l++; else e++;
        signaled = true;
      }
    }
  } catch (err) {
    rows.push(`${sym.padEnd(14)} ERROR ${(err as Error).message?.slice(0, 40)}`);
    continue;
  }
  totFlips += flips; totPts += pts; totW += w; totL += l; totE += e;
  rows.push(`${sym.padEnd(14)} flips=${String(flips).padStart(3)} W${w} L${l} E${e} pts=${pts >= 0 ? "+" : ""}${pts.toFixed(0)}`);
  console.log(`done ${sym}: ${flips} flips, ${pts >= 0 ? "+" : ""}${pts.toFixed(0)} pts`);
}

console.log(`\n=== ${daysBack}d stock ST(14,3) flip sweep ===`);
for (const r of rows) console.log(r);
console.log(`\nTOTAL: ${totFlips} flips | W${totW} L${totL} E${totE} | pts=${totPts >= 0 ? "+" : ""}${totPts.toFixed(0)}`);
