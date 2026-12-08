import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles, istDateKey } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);

function toCandle(k: KiteCandle): Candle {
  return { timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true };
}

/** Approximate POC from candle data: group by price bins, find highest volume level */
function approximatePOC(candles: Candle[], binSize = 10): number {
  if (candles.length < 5) return 0;

  const prices: number[] = [];
  const volumes: number[] = [];

  // Use typical price (H+L+C)/3 for each candle
  for (const c of candles) {
    const tp = (c.high + c.low + c.close) / 3;
    prices.push(tp);
    volumes.push(c.volume);
  }

  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const bins = Math.ceil((maxPrice - minPrice) / binSize) + 1;

  const binVolumes = new Array(bins).fill(0);

  for (let i = 0; i < prices.length; i++) {
    const binIndex = Math.floor((prices[i]! - minPrice) / binSize);
    binVolumes[binIndex]! += volumes[i]!;
  }

  const pocIndex = binVolumes.indexOf(Math.max(...binVolumes));
  return minPrice + (pocIndex * binSize) + (binSize / 2);
}

interface Trade {
  date: string;
  symbol: string;
  action: "BUY_CALL" | "BUY_PUT";
  entry: number;
  poc: number;
  stop: number;
  target: number;
  result: "WIN" | "LOSS" | "EOD";
  pnl: number;
}

async function main() {
  const trades: Trade[] = [];

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, spotEx);
    const index = resolveIndexInstrument(master, symbol);

    // Fetch 120 days of 15m candles
    const from = new Date(new Date().getTime() - 120 * 86400e3);
    const to = new Date();
    const raw = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from, to, false, TZ);
    const allCandles = completedCandles(raw.map(toCandle), 15, new Date());

    // Group by day
    const byDay = new Map<string, Candle[]>();
    for (const c of allCandles) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }

    const days = [...byDay.keys()].sort();

    for (let i = 30; i < days.length; i++) {
      const date = days[i]!;
      const candles = byDay.get(date)!;
      if (candles.length < 10) continue;

      const dayStart = Date.parse(candles[0]!.timestamp);
      const priorAll = allCandles.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;

      // Find first candle that tests the developing session POC.
      // POC is computed only from candles up to and including j — no lookahead.
      for (let j = 0; j < candles.length; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;

        const pool = candles.slice(0, j + 1);
        if (pool.length < 8) continue;
        const dayPOC = approximatePOC(pool, 10);
        if (dayPOC === 0) continue;

        const price = c.close;
        const distanceToPOC = Math.abs(price - dayPOC);
        const threshold = atr14 * 0.5; // Within 0.5×ATR of POC

        if (distanceToPOC > threshold) continue;

        // Determine direction based on price position vs POC
        let action: "BUY_CALL" | "BUY_PUT";
        if (price > dayPOC) {
          action = "BUY_CALL"; // Above POC = bullish
        } else {
          action = "BUY_PUT"; // Below POC = bearish
        }

        // Entry at next candle open
        const entryIdx = j + 1;
        if (entryIdx >= candles.length) break;
        const entry = candles[entryIdx]!.open;

        // Stop: 1.5×ATR from entry, or just beyond POC
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        const stop = entry - dir * stopDist;
        const target = entry + dir * 1.5 * stopDist;

        // Simulate trade
        let result: "WIN" | "LOSS" | "EOD" = "EOD";
        let pnl = 0;

        for (let k = entryIdx; k < candles.length; k++) {
          const tc = candles[k]!;
          const hitStop = dir === 1 ? tc.low <= stop : tc.high >= stop;
          const hitTarget = dir === 1 ? tc.high >= target : tc.low <= target;

          if (hitStop) {
            result = "LOSS";
            pnl = dir * (stop - entry);
            break;
          }
          if (hitTarget) {
            result = "WIN";
            pnl = dir * (target - entry);
            break;
          }
        }

        if (result === "EOD") {
          const exit = candles.at(-1)!.close;
          pnl = dir * (exit - entry);
        }

        trades.push({
          date,
          symbol,
          action,
          entry,
          poc: dayPOC,
          stop,
          target,
          result,
          pnl,
        });

        break; // Only one trade per day per symbol
      }
    }
  }

  // Statistics
  const wins = trades.filter((t) => t.result === "WIN");
  const losses = trades.filter((t) => t.result === "LOSS");
  const eods = trades.filter((t) => t.result === "EOD");
  const totalPnl = trades.reduce((sum, t) => sum + t.pnl, 0);
  const avgPnl = totalPnl / trades.length;

  console.log(`\nPOC Approximation Backtest (120 days, NIFTY + SENSEX):`);
  console.log(`Total trades: ${trades.length}`);
  console.log(`Wins: ${wins.length} (${((wins.length / trades.length) * 100).toFixed(1)}%)`);
  console.log(`Losses: ${losses.length} (${((losses.length / trades.length) * 100).toFixed(1)}%)`);
  console.log(`EOD: ${eods.length} (${((eods.length / trades.length) * 100).toFixed(1)}%)`);
  console.log(`Total P&L: ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(0)} points`);
  console.log(`Avg P&L per trade: ${avgPnl >= 0 ? "+" : ""}${avgPnl.toFixed(1)} points`);

  // By symbol
  for (const sym of ["NIFTY", "SENSEX"] as const) {
    const symTrades = trades.filter((t) => t.symbol === sym);
    const symPnl = symTrades.reduce((sum, t) => sum + t.pnl, 0);
    const symWins = symTrades.filter((t) => t.result === "WIN").length;
    const symLosses = symTrades.filter((t) => t.result === "LOSS").length;

    console.log(`\n${sym}: ${symTrades.length} trades, ${symWins}W/${symLosses}L, P&L ${symPnl >= 0 ? "+" : ""}${symPnl.toFixed(0)} pts`);
  }

  // Recent trades
  console.log(`\nRecent 10 trades:`);
  trades.slice(-10).forEach((t) => {
    console.log(`${t.date} ${t.symbol} ${t.action} @${t.entry.toFixed(0)} POC=${t.poc.toFixed(0)} → ${t.result} ${t.pnl >= 0 ? "+" : ""}${t.pnl.toFixed(0)}pts`);
  });

  // Conclusion
  console.log(`\nConclusion:`);
  if (totalPnl > 500) {
    console.log(`POC approximation shows positive edge (${totalPnl.toFixed(0)} pts)`);
  } else if (totalPnl > 0) {
    console.log(`POC approximation shows marginal edge (${totalPnl.toFixed(0)} pts)`);
  } else {
    console.log(`POC approximation shows no edge (${totalPnl.toFixed(0)} pts)`);
  }
}

main().catch(console.error);
