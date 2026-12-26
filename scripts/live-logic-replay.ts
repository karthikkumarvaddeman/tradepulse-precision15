import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow, istDateKey } from "../src/application/marketClock.js";
import { supertrend, atr } from "../src/indicators/indicators.js";
import { swingBreak8Confirmed, dayHiLoBreakout, supertrendFlipAt } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const now = new Date();
const from = new Date(now.getTime() - 10 * 86400e3);

for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, ex);
  const index = resolveIndexInstrument(master, symbol);
  const spot15m = completedCandles((await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from, now, false, TZ)).map(toCandle), 15, now);
  const byDay = new Map<string, Candle[]>();
  for (const c of spot15m) {
    const k = istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), TZ);
    (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
  }
  const keys = [...byDay.keys()].sort();
  const todayCandles = byDay.get(keys.at(-1)!)!;
  const dayStartIdx = spot15m.length - todayCandles.length;
  const dayAtr = atr(spot15m.slice(Math.max(0, dayStartIdx - 60), dayStartIdx));
  console.log(`\n=== ${symbol} ${keys.at(-1)} dayAtr=${dayAtr?.toFixed(1)} ===`);
  for (let i = dayStartIdx; i < spot15m.length; i++) {
    const fc = spot15m[i]!;
    const hm = new Date(Date.parse(fc.timestamp) + 15 * 60_000).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
    const flipA = supertrendFlipAt(spot15m, i);
    const bbA = flipA ? null : dayHiLoBreakout(todayCandles, i - dayStartIdx);
    const swA = swingBreak8Confirmed(spot15m, i, dayAtr ?? 0);
    const rng = (fc.high - fc.low).toFixed(1);
    const inWin = isWithinEntryWindow(new Date(Date.parse(fc.timestamp) + 15 * 60_000), TZ);
    console.log(`${hm} rng=${rng} flip=${flipA ?? "-"} bb=${bbA ?? "-"} sw8=${swA ?? "-"} win=${inWin}`);
  }
}
