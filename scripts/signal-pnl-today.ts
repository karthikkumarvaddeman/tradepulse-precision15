import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { completedCandles, istDateKey } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

async function main() {
  const targetDate = process.argv[2] ?? "2026-12-09";
  const hhmm = process.argv[3] ?? "10:30"; // candle END time IST of the signal
  const DELTA = 0.5, LOT = 75, COST = 100;

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const lot = symbol === "NIFTY" ? 75 : 20;
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", new Date(Date.now() - 30 * 86400e3), new Date(), false, TZ);
    const series = completedCandles(raw.map(toCandle), 15, new Date());
    const dayIdx = series.map((c, i) => ({ c, i })).filter(({ c }) => dayKey(candleEnd(c)) === targetDate);
    if (!dayIdx.length) continue;
    const candles = dayIdx.map((d) => d.c);
    const prior = series.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= Date.parse(candles[0]!.timestamp));
    const atr14 = atr(prior.slice(-60)) ?? 0;

    // find signal candle whose END time matches hhmm
    const sig = dayIdx.find(({ c }) => {
      const t = candleEnd(c).toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
      return t === hhmm;
    });
    if (!sig) { console.log(`${symbol}: no candle ending ${hhmm} IST`); continue; }

    // signal candle close = signal price; entry = next candle open
    const j = dayIdx.findIndex((d) => d.i === sig.i);
    const sigCandle = candles[j]!;
    const entryIdx = j + 1;
    if (entryIdx >= candles.length) { console.log(`${symbol}: no next candle`); continue; }
    const entry = candles[entryIdx]!.open;
    const action = process.argv[4] === "CALL" ? "BUY_CALL" : "BUY_PUT";
    const dir = action === "BUY_CALL" ? 1 : -1;
    const stopDist = 1.5 * atr14;
    const stop = entry - dir * stopDist;
    const target = entry + dir * 1.5 * stopDist;

    let exitIdx = candles.length - 1, exit = candles.at(-1)!.close, result = "EOD";
    for (let k = entryIdx; k < candles.length; k++) {
      const c = candles[k]!;
      const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
      const hitTgt = dir === 1 ? c.high >= target : c.low <= target;
      if (hitStop) { exitIdx = k; exit = stop; result = "STOP"; break; }
      if (hitTgt) { exitIdx = k; exit = target; result = "TARGET"; break; }
    }
    const pts = dir * (exit - entry);
    const premPts = pts * DELTA;
    const grossInr = premPts * lot;
    const netInr = grossInr - COST;
    console.log(`${symbol} ${action} | signal@${hhmm} close=${sigCandle.close.toFixed(2)} | entry=${entry.toFixed(2)} (${candles[entryIdx]!.timestamp.slice(11, 16)}Z) | stop=${stop.toFixed(2)} target=${target.toFixed(2)}`);
    console.log(`  exit=${exit.toFixed(2)} [${result}] after ${exitIdx - entryIdx + 1} candles | idx pts=${pts.toFixed(1)} | est premium pts=${premPts.toFixed(1)} | gross₹=${Math.round(grossInr)} | NET₹=${Math.round(netInr)} (₹${COST}/lot cost, delta=${DELTA})`);
  }
}
main().catch(console.error);
