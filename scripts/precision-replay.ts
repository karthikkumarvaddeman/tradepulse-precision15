import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument, resolveFuturesInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow, istDateKey } from "../src/application/marketClock.js";
import { buildSpotIndicators15m, buildHourlyIndicators, buildFuturesIndicators } from "../src/application/snapshotBuilder.js";
import { evaluatePrecision15 } from "../src/strategy/precisionStrategy.js";
import { DEFAULTS } from "../src/config/defaults.js";
import type { Candle, MarketSnapshot } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const DAYS = Number(process.argv[2] ?? 5);
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const now = new Date();
const from15 = new Date(now.getTime() - 30 * 86400e3);
const from1h = new Date(now.getTime() - 80 * 86400e3);

const results: { sym: string; day: string; hm: string; action: string; score: number; reasons: string[] }[] = [];

for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
  const futEx = symbol === "NIFTY" ? "NFO" : "BFO";
  const [spotMaster, futMaster] = await Promise.all([getInstruments(creds, spotEx), getInstruments(creds, futEx)]);
  const index = resolveIndexInstrument(spotMaster, symbol);
  const fut = resolveFuturesInstrument(futMaster, symbol, now);
  const [s15, s1h, f15] = await Promise.all([
    fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from15, now, false, TZ),
    fetchHistoricalCandles(creds, index.instrumentToken, "60minute", from1h, now, false, TZ),
    fetchHistoricalCandles(creds, fut.instrumentToken, "15minute", from15, now, true, TZ),
  ]);
  const spot15m = completedCandles(s15.map(toCandle), 15, now);
  const spot1h = completedCandles(s1h.map(toCandle), 60, now);
  const futures15m = completedCandles(f15.map(toCandle), 15, now);

  // candidate evaluation points: last DAYS trading days, candles ending 09:45-15:00 IST
  const byDay = new Map<string, number[]>();
  spot15m.forEach((c, i) => {
    const k = istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), TZ);
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(i);
  });
  const dayKeys = [...byDay.keys()].sort().slice(-DAYS);
  const evalIdx = new Set<number>();
  for (const dk of dayKeys) for (const i of byDay.get(dk)!) {
    const end = new Date(Date.parse(spot15m[i]!.timestamp) + 15 * 60_000);
    if (isWithinEntryWindow(end, TZ)) evalIdx.add(i);
  }

  let nullInd = 0, evals = 0, maxScore = 0;
  const rejectCount = new Map<string, number>();
  // align futures candles to spot candle timestamps (same 15m grid)
  const futTs = futures15m.map((c) => c.timestamp);
  const futEndFor = (spotTs: string) => {
    let lo = 0, hi = futTs.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (futTs[mid]! <= spotTs) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };
  const h1EndFor = (candleEndMs: number) => {
    let lo = 0, hi = spot1h.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (Date.parse(spot1h[mid]!.timestamp) + 3600_000 <= candleEndMs) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans;
  };

  for (const i of [...evalIdx].sort((a, b) => a - b)) {
    const candleEnd = new Date(Date.parse(spot15m[i]!.timestamp) + 15 * 60_000);
    const fi = futEndFor(spot15m[i]!.timestamp);
    const hi = h1EndFor(candleEnd.getTime());
    if (fi < 0 || hi < 0) { nullInd++; continue; }
    const spotSlice = spot15m.slice(0, i + 1);
    const futSlice = futures15m.slice(0, fi + 1);
    const hSlice = spot1h.slice(0, hi + 1);
    // replay "now" = candle end so only completed candles are visible
    const si15 = buildSpotIndicators15m(spotSlice, candleEnd);
    const si1h = buildHourlyIndicators(hSlice, candleEnd);
    const fi15 = buildFuturesIndicators(futSlice, candleEnd, TZ);
    if (!si15 || !si1h || !fi15) { nullInd++; continue; }
    evals++;
    const snapshot: MarketSnapshot = { symbol, spot15m: spotSlice, spot1h: hSlice, futures15m: futSlice, spotIndicators15m: si15, spotIndicators1h: si1h, futuresIndicators15m: fi15, marketOpen: true };
    const d = evaluatePrecision15(snapshot, { minSignalScore: env.MIN_SIGNAL_SCORE, minAdx: DEFAULTS.minAdx, minRelativeVolume: DEFAULTS.minRelativeVolume }, candleEnd);
    if (d.score > maxScore) maxScore = d.score;
    for (const r of d.rejectedReasons.slice(0, 2)) rejectCount.set(r.split(":")[0]!.slice(0, 60), (rejectCount.get(r.split(":")[0]!.slice(0, 60)) ?? 0) + 1);
    if (d.action !== "HOLD") {
      const hm = candleEnd.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
      results.push({ sym: symbol, day: istDateKey(candleEnd, TZ), hm, action: d.action, score: d.score, reasons: d.reasons.slice(0, 3) });
    }
  }
  console.log(`${symbol}: evals=${evals} nullIndicators=${nullInd} maxScore=${maxScore}`);
  console.log("top rejections:", [...rejectCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6));
}

console.log(`precision15 replay — last ${DAYS} days, ${results.length} non-HOLD decisions\n`);
for (const r of results) console.log(`${r.day} ${r.hm} ${r.sym} ${r.action} score=${r.score} | ${r.reasons.join("; ").slice(0, 140)}`);
const calls = results.filter((r) => r.action === "BUY_CALL").length, puts = results.filter((r) => r.action === "BUY_PUT").length;
console.log(`\nBUY_CALL=${calls} BUY_PUT=${puts}`);
