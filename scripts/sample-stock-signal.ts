import { env } from "../src/config/env.js";
import { NIFTY50 } from "../src/application/signalEngine.js";
import { getInstruments } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, fetchQuotes, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, istDateKey } from "../src/application/marketClock.js";
import { supertrend, atr } from "../src/indicators/indicators.js";
import { chooseLiquidOption } from "../src/options/optionSelector.js";
import type { Candle, OptionCandidate, OptionType } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const now = new Date();
const targetDate = process.argv[2] ?? istDateKey(now, TZ);
const todayKey = targetDate;

const [nse, nfo] = await Promise.all([getInstruments(creds, "NSE"), getInstruments(creds, "NFO")]);
const bySymbol = new Map(nse.filter((i) => i.instrumentType === "EQ").map((i) => [i.tradingsymbol, i]));
const from = new Date(now.getTime() - 12 * 86400e3);

const flips: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
for (const sym of NIFTY50) {
  const inst = bySymbol.get(sym);
  if (!inst) continue;
  try {
    const series = completedCandles((await fetchHistoricalCandles(creds, inst.instrumentToken, "15minute", from, now, false, TZ)).map(toCandle), 15, now);
    if (series.length < 30) continue;
    const today = series.filter((c) => istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), TZ) === todayKey);
    const last = today.at(-1) ?? series.at(-1)!;
    const idx = series.indexOf(last);
    if (idx < 1) continue;
    const nowSt = supertrend(series.slice(0, idx + 1), 14, 3);
    const prevSt = supertrend(series.slice(0, idx), 14, 3);
    if (!nowSt || !prevSt || nowSt === prevSt) continue;
    const atr14 = atr(series.slice(-60)) ?? 0;
    const dir = nowSt === "BULLISH" ? 1 : -1;
    const sd = 1.5 * atr14;
    flips.push({ sym, action: nowSt === "BULLISH" ? "BUY" : "SELL", price: last.close,
      sl: Number((last.close - dir * sd).toFixed(2)), tgt: Number((last.close + dir * 1.5 * sd).toFixed(2)) });
  } catch { /* skip */ }
  await new Promise((r) => setTimeout(r, 250));
}

console.log(`flips found today: ${flips.length}`);
const f = flips[0];
if (!f) { console.log("no flips today"); process.exit(0); }

const optType: OptionType = f.action === "BUY" ? "CE" : "PE";
const contracts = nfo
  .filter((i) => i.exchange === "NFO" && i.name === f.sym && i.instrumentType === optType && i.expiry >= todayKey && i.strike > 0 && i.lotSize > 0)
  .sort((a, b) => a.expiry.localeCompare(b.expiry));
const expiry = contracts[0]?.expiry;
const band = f.price * 0.02;
const near = expiry
  ? contracts.filter((c) => c.expiry === expiry && Math.abs(c.strike - f.price) <= band)
      .sort((a, b) => Math.abs(a.strike - f.price) - Math.abs(b.strike - f.price)).slice(0, 40)
  : [];
const quotes = await fetchQuotes(creds, near.map((c) => `NFO:${c.tradingsymbol}`));
const candidates: OptionCandidate[] = [];
for (const c of near) {
  const q = quotes[`NFO:${c.tradingsymbol}`];
  const bid = q?.depth?.buy?.[0]?.price, ask = q?.depth?.sell?.[0]?.price;
  if (!q || !q.timestamp || !bid || !ask) continue;
  candidates.push({ exchange: "NFO", tradingsymbol: c.tradingsymbol, instrumentToken: c.instrumentToken, underlying: f.sym as never, optionType: optType, expiry: c.expiry, strike: c.strike, lotSize: c.lotSize, tickSize: c.tickSize, ltp: q.last_price ?? 0, bid, ask, volume: q.volume ?? 0, openInterest: q.oi ?? 0, quoteAsOf: q.timestamp });
}
const opt = chooseLiquidOption(candidates, { maxSpreadPercent: 1, maxQuoteAgeMs: 120_000, minimumVolume: 1000, minimumOpenInterest: 500, underlying: f.sym as never, optionType: optType, spotPrice: f.price, now });

console.log(`\nall flips: ${flips.map((x) => `${x.action} ${x.sym}`).join(", ")}`);
console.log("\n--- SAMPLE TELEGRAM MESSAGE ---");
if (opt) {
  console.log(`📈 STOCK SIGNALS — 1 flip(s), scan ~${now.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false })} IST`);
  console.log(`${f.action} ${f.sym} @${f.price.toFixed(2)} SL ${f.sl} T1 ${f.tgt} → ${opt.tradingsymbol} (₹${opt.strike} ${opt.optionType}, exp ${opt.expiry.slice(5)}) LTP ${opt.ltp} bid ${opt.bid} ask ${opt.ask} vol ${opt.volume} OI ${opt.openInterest}`);
  console.log(`ST(14,3) on 15m | manual execution, verify contract & lot size`);
} else {
  console.log(`${f.action} ${f.sym} @${f.price.toFixed(2)} SL ${f.sl} T1 ${f.tgt} — no liquid option`);
}
// equity-level summary for all flips
console.log("\n--- EQUITY LEVELS (all flips) ---");
for (const x of flips) console.log(`${x.action} ${x.sym} @${x.price.toFixed(2)}  SL ${x.sl}  T1 ${x.tgt}`);
