import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { supertrend, atr, bollinger } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);

function toCandle(k: KiteCandle): Candle {
  return { timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true };
}

async function main() {
  // Optional date arg: YYYY-MM-DD (IST). Defaults to today.
  const targetDateArg = process.argv[2];
  const targetDay = targetDateArg
    ? new Date(`${targetDateArg}T12:00:00+05:30`).toLocaleDateString("en-CA", { timeZone: TZ })
    : dayKey(new Date());
  // For past dates, fetch up to end of that day
  const fetchTo = targetDateArg
    ? new Date(`${targetDateArg}T23:59:59+05:30`)
    : new Date();

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, spotEx);
    const index = resolveIndexInstrument(master, symbol);

    // Fetch today's candles + prior 30 days for context
    const from = new Date(new Date().getTime() - 45 * 86400e3);
    const to = fetchTo;
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from, to, false, TZ);
    const allCandles = completedCandles(raw.map(toCandle), 15, fetchTo);

    // Filter for target day
    const today = targetDay;
    const todayCandles = allCandles.filter((c) => dayKey(candleEnd(c)) === today);
    const priorCandles = allCandles.filter((c) => dayKey(candleEnd(c)) !== today);

    console.log(`\n${symbol} - Today (${today}):`);
    console.log(`Total candles today: ${todayCandles.length}`);
    console.log(`Prior candles: ${priorCandles.length}`);

    if (todayCandles.length === 0) {
      console.log("No candles found for today");
      continue;
    }

    // Day summary
    const open = todayCandles[0]!.open;
    const high = Math.max(...todayCandles.map((c) => c.high));
    const low = Math.min(...todayCandles.map((c) => c.low));
    const close = todayCandles.at(-1)!.close;
    const range = high - low;
    const rangePct = (range / close) * 100;

    console.log(`\nDay Summary:`);
    console.log(`  Open: ${open.toFixed(2)}`);
    console.log(`  High: ${high.toFixed(2)}`);
    console.log(`  Low: ${low.toFixed(2)}`);
    console.log(`  Close: ${close.toFixed(2)}`);
    console.log(`  Range: ${range.toFixed(2)} (${rangePct.toFixed(2)}%)`);

    // Previous day close
    const prevClose = priorCandles.at(-1)?.close ?? 0;
    const gapPct = ((open - prevClose) / prevClose) * 100;
    console.log(`  Prev Close: ${prevClose.toFixed(2)}`);
    console.log(`  Gap: ${gapPct >= 0 ? "+" : ""}${gapPct.toFixed(2)}%`);

    // ATR and Supertrend
    const atr14 = atr(priorCandles.slice(-60)) ?? 0;
    const st = supertrend([...priorCandles.slice(-150), ...todayCandles], 14, 3);
    const stPrev = supertrend([...priorCandles.slice(-150), ...todayCandles.slice(0, -1)], 14, 3);

    console.log(`\nIndicators:`);
    console.log(`  ATR(14): ${atr14.toFixed(2)}`);
    console.log(`  Supertrend: ${st} (prev: ${stPrev})`);
    console.log(`  Supertrend flip: ${st !== stPrev ? "YES" : "NO"}`);

    // Bollinger Bands
    const closes = [...priorCandles.slice(-150), ...todayCandles].map((c) => c.close);
    const bb = bollinger(closes, 20, 1.5);
    if (bb) {
      const lastClose = todayCandles.at(-1)!.close;
      const prevClose = todayCandles.at(-2)?.close ?? lastClose;
      const aboveUpper = lastClose > bb.upper;
      const belowLower = lastClose < bb.lower;
      const prevAboveUpper = prevClose > bb.upper;
      const prevBelowLower = prevClose < bb.lower;

      console.log(`  BB(20,1.5): Upper=${bb.upper.toFixed(2)}, Mid=${bb.middle.toFixed(2)}, Lower=${bb.lower.toFixed(2)}`);
      console.log(`  Price vs BB: ${aboveUpper ? "ABOVE UPPER" : belowLower ? "BELOW LOWER" : "INSIDE"}`);
      console.log(`  BB Breakout: ${aboveUpper && !prevAboveUpper ? "BUY_CALL" : belowLower && !prevBelowLower ? "BUY_PUT" : "NO"}`);
    }

    // Hour-by-hour analysis
    console.log(`\nHourly Breakdown:`);
    const hourly = new Map<string, Candle[]>();
    for (const c of todayCandles) {
      const end = candleEnd(c);
      const hour = end.getHours();
      const key = `${hour}:00-${hour + 1}:00`;
      (hourly.get(key) ?? hourly.set(key, []).get(key)!).push(c);
    }

    for (const [hour, candles] of hourly) {
      const hOpen = candles[0]!.open;
      const hHigh = Math.max(...candles.map((c) => c.high));
      const hLow = Math.min(...candles.map((c) => c.low));
      const hClose = candles.at(-1)!.close;
      const hRange = hHigh - hLow;
      const hChange = ((hClose - hOpen) / hOpen) * 100;

      console.log(`  ${hour}: O=${hOpen.toFixed(0)} H=${hHigh.toFixed(0)} L=${hLow.toFixed(0)} C=${hClose.toFixed(0)} | Range=${hRange.toFixed(0)} | Change=${hChange >= 0 ? "+" : ""}${hChange.toFixed(2)}%`);
    }

    // Signal check
    console.log(`\nSignal Check:`);
    for (let i = 0; i < todayCandles.length; i++) {
      const c = todayCandles[i]!;
      const end = candleEnd(c);
      if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;

      const series = [...priorCandles.slice(-150), ...todayCandles.slice(0, i + 1)];
      const stNow = supertrend(series, 14, 3);
      const stPrev = supertrend(series.slice(0, -1), 14, 3);

      if (stNow && stPrev && stNow !== stPrev) {
        const action = stNow === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
        console.log(`  ${end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" })} IST: ST FLIP → ${action}`);
      }
    }

    console.log(`\n${"=".repeat(60)}\n`);
  }
}

main().catch(console.error);
