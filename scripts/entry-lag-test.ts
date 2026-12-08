import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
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

// simulate from entryIdx+1 onward; entry at candles[entryIdx].close
function simulate(dayCandles: Candle[], entryIdx: number, dir: 1 | -1, entry: number, atr14: number) {
  const stopDist = 1.5 * atr14;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let i = entryIdx + 1; i < dayCandles.length; i++) {
    const c = dayCandles[i]!;
    const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
    const hitTarget = dir === 1 ? c.high >= target : c.low <= target;
    if (hitStop) return { result: "LOSS" as const, pnl: dir * (stop - entry) };
    if (hitTarget) return { result: "WIN" as const, pnl: dir * (target - entry) };
  }
  const exit = dayCandles.at(-1)!.close;
  return { result: "EOD" as const, pnl: dir * (exit - entry) };
}

const sums = { close: 0, nextOpen: 0, nextClose: 0 };
const counts = { close: [0, 0, 0], nextOpen: [0, 0, 0], nextClose: [0, 0, 0] }; // W,L,E
let n = 0;

for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const [master] = await Promise.all([getInstruments(creds, ex)]);
  const index = resolveIndexInstrument(master, symbol);
  const fetchFrom = new Date(rangeStart.getTime() - 45 * 86400e3);
  const nowD = new Date();
  const s15 = completedCandles((await fetchRange(index.instrumentToken, "15minute", fetchFrom, nowD, false)).map(toCandle), 15, nowD);
  const byDay = new Map<string, Candle[]>();
  for (const c of s15) {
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
    const priorAll = s15.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
    const atr14 = atr(priorAll.slice(-60)) ?? 0;
    if (!(atr14 > 0)) continue;
    let signaled = false;
    for (let i = 0; i < candles.length; i++) {
      const end = candleEnd(candles[i]!);
      if (!isWithinEntryWindow(end, TZ)) continue;
      const gi = s15.indexOf(candles[i]!);
      if (gi < 1) continue;
      const nowSt = supertrend(s15.slice(0, gi + 1), 14, 3);
      const prevSt = supertrend(s15.slice(0, gi), 14, 3);
      if (!nowSt || !prevSt || nowSt === prevSt) continue;
      if (signaled) break;
      const dir = nowSt === "BULLISH" ? 1 : -1;
      // A: entry at flip candle close (baseline, i)
      const a = simulate(candles, i, dir, candles[i]!.close, atr14);
      // B: entry at next candle open (i+1)
      let b = { result: "EOD" as const, pnl: 0 };
      // C: entry at next candle close (i+1)
      let c = { result: "EOD" as const, pnl: 0 };
      if (i + 1 < candles.length) {
        b = simulate(candles, i, dir, candles[i + 1]!.open, atr14); // enter at open, exits evaluated from i+1? simulate starts i+1 -> includes candle i+1 itself; use entryIdx=i so loop from i+1 — candle i+1 can hit stop/target same candle. acceptable approx
        c = simulate(candles, i + 1, dir, candles[i + 1]!.close, atr14);
      }
      sums.close += a.pnl; sums.nextOpen += b.pnl; sums.nextClose += c.pnl;
      const wi = a.result === "WIN" ? 0 : a.result === "LOSS" ? 1 : 2; counts.close[wi]!++;
      const wj = b.result === "WIN" ? 0 : b.result === "LOSS" ? 1 : 2; counts.nextOpen[wj]!++;
      const wk = c.result === "WIN" ? 0 : c.result === "LOSS" ? 1 : 2; counts.nextClose[wk]!++;
      n++;
      signaled = true;
    }
  }
  console.log(`${symbol} done`);
}

console.log(`\n=== Entry-lag test: ${n} flips, ${daysBack}d ===`);
console.log(`entry@flip close : pts=${sums.close >= 0 ? "+" : ""}${sums.close.toFixed(0)}  W${counts.close[0]} L${counts.close[1]} E${counts.close[2]}`);
console.log(`entry@next open   : pts=${sums.nextOpen >= 0 ? "+" : ""}${sums.nextOpen.toFixed(0)}  W${counts.nextOpen[0]} L${counts.nextOpen[1]} E${counts.nextOpen[2]}`);
console.log(`entry@next close  : pts=${sums.nextClose >= 0 ? "+" : ""}${sums.nextClose.toFixed(0)}  W${counts.nextClose[0]} L${counts.nextClose[1]} E${counts.nextClose[2]}`);
console.log(`cost of 1-candle lag (open): ${(sums.close - sums.nextOpen).toFixed(0)} pts | (close): ${(sums.close - sums.nextClose).toFixed(0)} pts`);
