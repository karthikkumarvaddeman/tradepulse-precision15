import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { completedCandles, istDateKey, isMarketOpen, isWithinEntryWindow } from "../src/application/marketClock.js";
import { pocSignal, approximatePOC } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

async function main() {
  const targetDate = process.argv[2] ?? istDateKey(new Date(), TZ);
  const fetchTo = targetDate === istDateKey(new Date(), TZ) ? new Date() : new Date(`${targetDate}T23:59:59+05:30`);

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", new Date(Date.now() - 30 * 86400e3), fetchTo, false, TZ);
    const series = completedCandles(raw.map(toCandle), 15, fetchTo);

    // Today's candle indices
    const todayIdx: number[] = [];
    for (let i = 0; i < series.length; i++) {
      if (dayKey(candleEnd(series[i]!)) === targetDate) todayIdx.push(i);
    }
    if (!todayIdx.length) { console.log(`${symbol}: no candles for ${targetDate}`); continue; }

    let signals = 0;
    const lines: string[] = [];
    for (const i of todayIdx) {
      const sub = series.slice(0, i + 1);
      const atr14 = atr(sub.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const dayPool = sub.filter((c) => dayKey(candleEnd(c)) === targetDate);
      const action = pocSignal(sub, sub.length - 1, atr14, dayPool);
      if (!action) continue;
      const c = series[i]!;
      const end = candleEnd(c);
      const inWindow = isWithinEntryWindow(end, TZ);
      const poc = approximatePOC(sub.slice(-50), 10);
      signals++;
      lines.push(`  ${end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} IST ${action} @${c.close.toFixed(2)} POC=${poc.toFixed(0)} ATR=${atr14.toFixed(1)} ${inWindow ? "[in-window]" : "[OUTSIDE entry window]"}`);
    }

    // Distance report for last candle
    const li = todayIdx.at(-1)!;
    const lsub = series.slice(0, li + 1);
    const latr = atr(lsub.slice(-60)) ?? 0;
    const lpoc = approximatePOC(lsub.filter((c) => dayKey(candleEnd(c)) === targetDate), 10);
    const ldist = Math.abs(series[li]!.close - lpoc);
    const lthr = latr * 0.5;

    console.log(`\n${symbol} POC replay ${targetDate}: ${signals} candle-level signal(s) across ${todayIdx.length} candles`);
    console.log(`  last candle close=${series[li]!.close.toFixed(2)} rollingPOC=${lpoc.toFixed(2)} dist=${ldist.toFixed(1)} threshold=${lthr.toFixed(1)} (${((ldist / lthr) * 100).toFixed(0)}% of threshold)`);
    for (const l of lines) console.log(l);
  }
}

main().catch(console.error);
