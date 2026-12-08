import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles, istDateKey } from "../src/application/marketClock.js";
import { approximatePOC } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

interface Variant {
  name: string;
  thrMult: number;      // distance threshold = thrMult * ATR
  targetR: number;      // target = targetR * stop distance
  stopMult: number;     // stop = stopMult * ATR
  rejection: boolean;   // require wick into POC zone + close back on same side
  stFilter: boolean;    // require Supertrend direction agreement
  maxPerDay: number;    // max trades per symbol per day (1 = first only)
}

interface Trade { date: string; symbol: string; action: string; pnl: number; result: string }

function simulate(dayCandles: Candle[], entryIdx: number, action: "BUY_CALL" | "BUY_PUT", entry: number, stopDist: number, targetDist: number): { result: string; pnl: number } {
  const dir = action === "BUY_CALL" ? 1 : -1;
  const stop = entry - dir * stopDist, target = entry + dir * targetDist;
  for (let i = entryIdx; i < dayCandles.length; i++) {
    const c = dayCandles[i]!;
    const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
    const hitTarget = dir === 1 ? c.high >= target : c.low <= target;
    if (hitStop) return { result: "LOSS", pnl: dir * (stop - entry) };
    if (hitTarget) return { result: "WIN", pnl: dir * (target - entry) };
  }
  const exit = dayCandles.at(-1)!.close;
  return { result: "EOD", pnl: dir * (exit - entry) };
}

async function main() {
  // Fetch data once per symbol
  const data = new Map<string, { days: Map<string, Candle[]>; all: Candle[] }>();
  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", new Date(Date.now() - 125 * 86400e3), new Date(), false, TZ);
    const all = completedCandles(raw.map(toCandle), 15, new Date());
    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    data.set(symbol, { days: byDay, all });
    console.log(`${symbol}: ${all.length} candles, ${byDay.size} days`);
  }

  const variants: Variant[] = [
    { name: "baseline (thr.5/R1.5/stop1.5)", thrMult: 0.5, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "tight touch (thr.3)", thrMult: 0.3, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "loose touch (thr.8)", thrMult: 0.8, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "1R target", thrMult: 0.5, targetR: 1.0, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "1R target + tight", thrMult: 0.3, targetR: 1.0, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "wide stop 2xATR", thrMult: 0.5, targetR: 1.5, stopMult: 2.0, rejection: false, stFilter: false, maxPerDay: 1 },
    { name: "rejection only", thrMult: 0.8, targetR: 1.5, stopMult: 1.5, rejection: true, stFilter: false, maxPerDay: 1 },
    { name: "ST filter", thrMult: 0.5, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: true, maxPerDay: 1 },
    { name: "ST + rejection", thrMult: 0.8, targetR: 1.5, stopMult: 1.5, rejection: true, stFilter: true, maxPerDay: 1 },
    { name: "multi-entry (3/day)", thrMult: 0.5, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 3 },
    { name: "POC break (close beyond)", thrMult: 0.5, targetR: 1.5, stopMult: 1.5, rejection: false, stFilter: false, maxPerDay: 1, breakOut: true } as Variant & { breakOut?: boolean },
  ];

  const results: { v: Variant; trades: Trade[] }[] = [];

  for (const v of variants) {
    const trades: Trade[] = [];
    for (const [symbol, { days, all }] of data) {
      const dayList = [...days.keys()].sort();
      for (let di = 30; di < dayList.length; di++) {
        const date = dayList[di]!;
        const candles = days.get(date)!;
        if (candles.length < 12) continue;
        const dayStart = Date.parse(candles[0]!.timestamp);
        const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
        const atr14 = atr(priorAll.slice(-60)) ?? 0;
        if (!(atr14 > 0)) continue;

        let taken = 0;
        for (let j = 0; j < candles.length && taken < v.maxPerDay; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const pool = candles.slice(0, j + 1);
          if (pool.length < 8) continue;
          const poc = approximatePOC(pool, 10);
          if (poc === 0) continue;
          const price = c.close;
          const thr = v.thrMult * atr14;
          const dist = Math.abs(price - poc);
          const breakOut = (v as Variant & { breakOut?: boolean }).breakOut === true;

          let action: "BUY_CALL" | "BUY_PUT" | null = null;
          if (breakOut) {
            // close crosses beyond POC by threshold → continuation
            const prev = candles[j - 1];
            if (!prev) continue;
            if (prev.close <= poc + thr && price > poc + thr) action = "BUY_CALL";
            else if (prev.close >= poc - thr && price < poc - thr) action = "BUY_PUT";
          } else {
            if (dist > thr) continue;
            if (v.rejection) {
              // wick must pierce POC zone but close on same side as direction
              const wickBelow = c.low < poc - thr * 0.25, wickAbove = c.high > poc + thr * 0.25;
              if (price > poc && !(wickBelow && c.close > poc)) continue;
              if (price < poc && !(wickAbove && c.close < poc)) continue;
            }
            action = price > poc ? "BUY_CALL" : price < poc ? "BUY_PUT" : null;
          }
          if (!action) continue;

          if (v.stFilter) {
            const sub = [...priorAll.slice(-150), ...candles.slice(0, j + 1)];
            const stNow = supertrend(sub, 14, 3);
            const want = action === "BUY_CALL" ? "BULLISH" : "BEARISH";
            if (stNow !== want) continue;
          }

          const entryIdx = j + 1;
          if (entryIdx >= candles.length) break;
          const entry = candles[entryIdx]!.open;
          const dir = action === "BUY_CALL" ? 1 : -1;
          const stopDist = v.stopMult * atr14;
          const targetDist = v.targetR * stopDist;
          const { result, pnl } = simulate(candles, entryIdx, action, entry, stopDist, targetDist);
          trades.push({ date, symbol, action, pnl, result });
          taken++;
        }
      }
    }
    results.push({ v, trades });
  }

  console.log(`\n${"Variant".padEnd(32)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"P&L".padStart(9)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(70));
  for (const { v, trades } of results.sort((a, b) => b.trades.reduce((s, t) => s + t.pnl, 0) - a.trades.reduce((s, t) => s + t.pnl, 0))) {
    const pnl = trades.reduce((s, t) => s + t.pnl, 0);
    const wins = trades.filter((t) => t.result === "WIN").length;
    const wr = trades.length ? ((wins / trades.length) * 100).toFixed(1) : "0.0";
    const avg = trades.length ? (pnl / trades.length).toFixed(1) : "0.0";
    console.log(`${v.name.padEnd(32)} ${String(trades.length).padStart(6)} ${wr.padStart(6)} ${String(Math.round(pnl)).padStart(9)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
