import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, istDateKey } from "../src/application/marketClock.js";
import { atr } from "../src/indicators/indicators.js";
import { swingBreak8, swingBreak8Confirmed } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const now = new Date();
const from = new Date(now.getTime() - 10 * 86400e3);

const master = await getInstruments(creds, "NSE");
const index = resolveIndexInstrument(master, "NIFTY");
const all = completedCandles((await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from, now, false, TZ)).map(toCandle), 15, now);
const todayKey = istDateKey(now, TZ);
const idxs = all.map((c, i) => istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), TZ) === todayKey ? i : -1).filter((i) => i >= 0);
const ds = idxs[0]!;
const dayAtr = atr(all.slice(Math.max(0, ds - 60), ds));
console.log("dayAtr(pre-today):", dayAtr?.toFixed(1));
for (const i of idxs) {
  const c = all[i]!;
  const hm = new Date(Date.parse(c.timestamp) + 15 * 60_000).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
  const rollAtr = atr(all.slice(Math.max(0, i - 60), i + 1));
  const prior = all.slice(i - 8, i);
  const runHi = Math.max(...prior.map((x) => x.high));
  const runLo = Math.min(...prior.map((x) => x.low));
  const prev = all[i - 1]!.close;
  console.log(`${hm} close=${c.close.toFixed(1)} runHi=${runHi.toFixed(1)} runLo=${runLo.toFixed(1)} prevC=${prev.toFixed(1)} rollAtr=${rollAtr?.toFixed(1)} | raw8=${swingBreak8(all, i, rollAtr ?? 0) ?? "-"} conf8_dayAtr=${swingBreak8Confirmed(all, i, dayAtr ?? 0) ?? "-"} conf8_roll=${swingBreak8Confirmed(all, i, rollAtr ?? 0) ?? "-"}`);
}
