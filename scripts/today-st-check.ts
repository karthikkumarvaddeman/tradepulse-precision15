import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles } from "../src/application/marketClock.js";
import { supertrend, atr } from "../src/indicators/indicators.js";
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
  const now = new Date();
  const raw = await fetchHistoricalCandles(creds, idx.instrumentToken, "15minute", new Date(now.getTime() - 10 * 86400e3), now, false, TZ);
  const all = completedCandles(raw.map(toCandle), 15, now);
  const day = all.filter((c) => end15(c).toLocaleDateString("en-CA", { timeZone: TZ }) === "2026-12-17");
  console.log(`\n=== ${symbol} — today's 15m ===`);
  for (const c of day) {
    const gi = all.indexOf(c);
    const w = all.slice(Math.max(0, gi - 300), gi + 1);
    const st = supertrend(w, 14, 3);
    const prev = supertrend(w.slice(0, -1), 14, 3);
    const flip = st !== prev ? "  <<< ST FLIP" : "";
    console.log(`${ist(end15(c))} O${c.open.toFixed(0)} H${c.high.toFixed(0)} L${c.low.toFixed(0)} C${c.close.toFixed(0)} ST=${st}${flip}`);
  }
}
