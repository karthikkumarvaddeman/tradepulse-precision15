import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, bollinger, ema } from "../src/indicators/indicators.js";
import { completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function main() {
  const master = await getInstruments(creds, "NSE");
  const index = resolveIndexInstrument(master, "NIFTY");
  const now = new Date(); const from = new Date(now.getTime() - 60 * 86400e3);
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < now.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, now.getTime()));
    for (const c of await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", new Date(s), e, false, "Asia/Kolkata")) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  const all = completedCandles(out.map(toCandle), 15, now);
  let bandOk = 0, kcUpBreak = 0, kcLoBreak = 0, bbInsideKC = 0, bbOutsideKC = 0, atrNull = 0;
  for (let i = 60; i < all.length; i++) {
    const win = all.slice(Math.max(0, i - 60), i + 1);
    const closes = win.map((c) => c.close);
    const e20 = ema(closes, 20); const a10 = atr(win, 10); const bb = bollinger(closes, 20, 2);
    if (e20 == null || a10 == null || !bb) { atrNull++; continue; }
    bandOk++;
    const kcUp = e20 + 2 * a10, kcLo = e20 - 2 * a10;
    if (bb.upper < kcUp && bb.lower > kcLo) bbInsideKC++; else bbOutsideKC++;
    const c = all[i]!;
    if (c.close > kcUp) kcUpBreak++;
    if (c.close < kcLo) kcLoBreak++;
  }
  console.log({ candles: all.length, bandOk, atrNull, bbInsideKC, bbOutsideKC, kcUpBreak, kcLoBreak });
}
main().catch(console.error);
