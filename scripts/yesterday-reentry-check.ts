import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle, IndexSymbol } from "../src/domain/types.js";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const TZ = "Asia/Kolkata";
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const ist = (t: Date) => t.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });

for (const symbol of ["NIFTY", "SENSEX"] as IndexSymbol[]) {
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, ex);
  const idx = resolveIndexInstrument(master, symbol);
  const raw = await fetchHistoricalCandles(creds, idx.instrumentToken, "15minute", new Date("2026-12-15T00:00:00+05:30"), new Date("2026-12-16T16:00:00+05:30"), false, TZ);
  const all = completedCandles(raw.map(toCandle), 15, new Date("2026-12-16T16:00:00+05:30"));
  const day = all.filter((c) => { const d = end15(c).toLocaleDateString("en-CA", { timeZone: TZ }); return d === "2026-12-16"; });
  console.log(`\n=== ${symbol} Dec-16 15m candles ===`);
  // find index of each candle within full series for prior-8 calc
  for (let i = 0; i < day.length; i++) {
    const c = day[i]!;
    const gi = all.indexOf(c);
    const prior = all.slice(Math.max(0, gi - 8), gi);
    if (prior.length < 8) continue;
    const runHi = Math.max(...prior.map(x => x.high));
    const runLo = Math.min(...prior.map(x => x.low));
    const brokeLo = c.close < runLo, brokeHi = c.close > runHi;
    if (brokeLo || brokeHi) {
      console.log(`${ist(end15(c))} close=${c.close.toFixed(1)} broke ${brokeLo ? "LOW" : "HIGH"} (level ${brokeLo ? runLo.toFixed(1) : runHi.toFixed(1)}) window=${isWithinEntryWindow(end15(c), TZ) ? "Y" : "N"}`);
    }
  }
}
