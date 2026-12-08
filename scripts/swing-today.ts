import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { completedCandles, istDateKey, isMarketOpen, isWithinEntryWindow } from "../src/application/marketClock.js";
import { swingBreak8, bbBreakout20x1_5 } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

function stFlipAt(s: Candle[], i: number, atr14: number) {
  const now = supertrend(s.slice(0, i + 1), 14, 3);
  const prev = supertrend(s.slice(0, i), 14, 3);
  if (!now || !prev || now === prev) return null;
  const c = s[i]!;
  if (c.high - c.low < 0.8 * atr14) return null;
  return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}

async function main() {
  const targetDate = process.argv[2] ?? istDateKey(new Date(), TZ);
  const fetchTo = targetDate === istDateKey(new Date(), TZ) ? new Date() : new Date(`${targetDate}T23:59:59+05:30`);

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", new Date(Date.now() - 30 * 86400e3), fetchTo, false, TZ);
    const series = completedCandles(raw.map(toCandle), 15, fetchTo);

    const todayIdx: number[] = [];
    for (let i = 0; i < series.length; i++) {
      if (dayKey(candleEnd(series[i]!)) === targetDate) todayIdx.push(i);
    }
    if (!todayIdx.length) { console.log(`${symbol}: no candles for ${targetDate}`); continue; }

    console.log(`\n${symbol} — ${targetDate} (${todayIdx.length} candles)`);
    let swingN = 0, bbN = 0, stN = 0;
    for (const i of todayIdx) {
      const c = series[i]!;
      const end = candleEnd(c);
      const inWin = isMarketOpen(end, TZ) && isWithinEntryWindow(end, TZ);
      const sub = series.slice(0, i + 1);
      const atr14 = atr(sub.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const swing = swingBreak8(sub, i, atr14);
      const bb = bbBreakout20x1_5(sub, i);
      const st = stFlipAt(sub, i, atr14);
      if (swing) { swingN++; console.log(`  ${end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} IST SWING8 ${swing} @${c.close.toFixed(2)} ${inWin ? "" : "[outside window]"}`); }
      if (bb) { bbN++; console.log(`  ${end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} IST BB1.5 ${bb} @${c.close.toFixed(2)} ${inWin ? "" : "[outside window]"}`); }
      if (st) { stN++; console.log(`  ${end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} IST ST-FLIP ${st} @${c.close.toFixed(2)} ${inWin ? "" : "[outside window]"}`); }
    }
    console.log(`  → SWING8: ${swingN} | BB: ${bbN} | ST: ${stN}`);
  }
}

main().catch(console.error);
