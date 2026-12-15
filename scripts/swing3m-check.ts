import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import type { IndexSymbol } from "../src/domain/types.js";
const SYMBOLS: IndexSymbol[] = ["NIFTY", "SENSEX"];
const SPOT_EXCHANGE: Record<IndexSymbol, string> = { NIFTY: "NSE", SENSEX: "BSE" };
import { completedCandles, istDateKey } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

function resampleTo15m(candles: Candle[], candleMinutes: number, timeZone: string): Candle[] {
  const groups = new Map<string, Candle[]>();
  for (const c of candles) {
    const end = new Date(Date.parse(c.timestamp) + candleMinutes * 60_000);
    const date = istDateKey(end, timeZone);
    const hm = end.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = hm.split(":").map(Number);
    const bucketMin = Math.floor(((h ?? 0) * 60 + (m ?? 0)) / 15) * 15;
    const key = `${date}|${bucketMin}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(c);
  }
  const out: Candle[] = [];
  for (const arr of groups.values()) {
    arr.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    out.push({ timestamp: arr[0]!.timestamp, open: arr[0]!.open, high: Math.max(...arr.map(x => x.high)), low: Math.min(...arr.map(x => x.low)), close: arr.at(-1)!.close, volume: arr.reduce((a, x) => a + (x.volume ?? 0), 0), complete: true });
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

const now = new Date();
const from = new Date(now.getTime() - 7 * 86400e3);
for (const symbol of SYMBOLS) {
  const master = await getInstruments(creds, SPOT_EXCHANGE[symbol]);
  const index = resolveIndexInstrument(master, symbol);
  const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "3minute", from, now, false, TZ);
  const m3 = completedCandles(raw.map(toCandle), 3, now);
  const s15 = resampleTo15m(m3, 3, TZ);
  const last = m3.at(-1)!;
  const lastEnd = Date.parse(last.timestamp) + 3 * 60_000;
  let bucketIdx = -1;
  for (let i = s15.length - 1; i >= 0; i--) {
    const s = s15[i]!;
    const sStart = Date.parse(s.timestamp);
    if (lastEnd > sStart && lastEnd <= sStart + 15 * 60_000) { bucketIdx = i; break; }
    if (sStart + 15 * 60_000 <= lastEnd - 15 * 60_000) break;
  }
  const prior = s15.slice(Math.max(0, bucketIdx - 8), bucketIdx);
  const runHi = Math.max(...prior.map(x => x.high));
  const runLo = Math.min(...prior.map(x => x.low));
  console.log(`${symbol}: m3=${m3.length} s15=${s15.length} bucketIdx=${bucketIdx} last3mEnd=${new Date(lastEnd).toISOString()} close=${last.close.toFixed(2)} | 8x15m hi=${runHi.toFixed(2)} lo=${runLo.toFixed(2)} | signal=${last.close > runHi ? "BUY_CALL" : last.close < runLo ? "BUY_PUT" : "none"}`);
}
