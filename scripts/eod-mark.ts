import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles } from "../src/application/marketClock.js";
import type { IndexSymbol } from "../src/domain/types.js";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const now = new Date();
for (const symbol of ["NIFTY", "SENSEX"] as IndexSymbol[]) {
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const m = await getInstruments(creds, ex);
  const idx = resolveIndexInstrument(m, symbol);
  const raw = await fetchHistoricalCandles(creds, idx.instrumentToken, "15minute", new Date(now.getTime() - 2 * 86400e3), now, false, "Asia/Kolkata");
  const cs = completedCandles(raw.map((k: KiteCandle) => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true })), 15, now);
  const last = cs.at(-1);
  console.log(symbol, "last15m close:", last?.close, "ts:", last?.timestamp);
}
