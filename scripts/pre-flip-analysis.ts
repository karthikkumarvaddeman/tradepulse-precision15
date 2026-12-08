import { env } from "../src/config/env.js";
import { getInstruments, resolveFuturesInstrument, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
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

interface Feat { avgRangeATR: number; maxVolRatio: number; bullCount: number; bigPrior: boolean }
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : NaN; };
const avg = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;

const flipFeats: Feat[] = [];
const baseFeats: Feat[] = [];
const BASE_SAMPLE = 400;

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
  const futVol = new Map(f15.map((c) => [c.timestamp, c.volume]));

  const byDay = new Map<string, Candle[]>();
  for (const c of s15) {
    const k = dayKey(candleEnd(c));
    const arr = byDay.get(k) ?? [];
    arr.push(c);
    byDay.set(k, arr);
  }
  const sortedDays = [...byDay.keys()].sort();

  const featAt = (gi: number, atr14: number): Feat | null => {
    if (gi < 4) return null;
    const prior = s15.slice(gi - 3, gi); // 3 candles before index gi
    const ranges = prior.map((c) => (c.high - c.low) / atr14);
    const vols = prior.map((c) => {
      const v = futVol.get(c.timestamp) ?? 0;
      const hist = s15.slice(Math.max(0, gi - 23), gi - 3).map((x) => futVol.get(x.timestamp) ?? 0).filter((x) => x > 0);
      const avgV = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
      return avgV > 0 ? v / avgV : 0;
    });
    return {
      avgRangeATR: avg(ranges),
      maxVolRatio: Math.max(...vols, 0),
      bullCount: prior.filter((c) => c.close > c.open).length,
      bigPrior: ranges.some((r) => r >= 0.8),
    };
  };

  let sampled = 0;
  for (let di = 0; di < sortedDays.length; di++) {
    const date = sortedDays[di]!;
    if (date < dayKey(rangeStart)) continue;
    const candles = byDay.get(date)!;
    if (candles.length < 10) continue;
    const dayStart = Date.parse(candles[0]!.timestamp);
    const priorAll = s15.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
    const atr14 = atr(priorAll.slice(-60)) ?? 0;
    if (!(atr14 > 0)) continue;
    let signaled = false;
    for (let i = 0; i < candles.length; i++) {
      const end = candleEnd(candles[i]!);
      if (!isWithinEntryWindow(end, TZ)) continue;
      const gi = s15.indexOf(candles[i]!);
      if (gi < 4) continue;
      const nowSt = supertrend(s15.slice(0, gi + 1), 14, 3);
      const prevSt = supertrend(s15.slice(0, gi), 14, 3);
      if (nowSt && prevSt && nowSt !== prevSt) {
        if (!signaled) {
          const f = featAt(gi, atr14);
          if (f) flipFeats.push(f);
          signaled = true;
        }
        continue;
      }
      // baseline: sample non-flip candles (same window), max ~BASE_SAMPLE per symbol
      if (!signaled && sampled < BASE_SAMPLE && Math.random() < 0.08) {
        const f = featAt(gi, atr14);
        if (f) { baseFeats.push(f); sampled++; }
      }
    }
  }
  console.log(`${symbol}: flips=${flipFeats.length} baseline=${baseFeats.length}`);
}

console.log(`\n=== Pre-flip analysis (${flipFeats.length} flips vs ${baseFeats.length} baseline candles) ===`);
for (const [name, key] of [["avgRange/ATR (prior 3)", "avgRangeATR"], ["maxVolRatio (prior 3)", "maxVolRatio"], ["bullish candles (prior 3)", "bullCount"]] as const) {
  console.log(`${name.padEnd(26)} FLIP med=${med(flipFeats.map((f) => f[key])).toFixed(2)} avg=${avg(flipFeats.map((f) => f[key])).toFixed(2)} | BASE med=${med(baseFeats.map((f) => f[key])).toFixed(2)} avg=${avg(baseFeats.map((f) => f[key])).toFixed(2)}`);
}
const flipBig = flipFeats.filter((f) => f.bigPrior).length / Math.max(1, flipFeats.length);
const baseBig = baseFeats.filter((f) => f.bigPrior).length / Math.max(1, baseFeats.length);
console.log(`prior-3 had a >=0.8 ATR candle: FLIP ${(100 * flipBig).toFixed(0)}% | BASE ${(100 * baseBig).toFixed(0)}%`);
