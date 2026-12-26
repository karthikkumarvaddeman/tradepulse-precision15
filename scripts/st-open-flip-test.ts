import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        for (const c of await fetchHistoricalCandles(creds, token, "15minute", new Date(s), e, false, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) { if ((err as { status?: number }).status !== 429 || a === 5) throw err; await sleep(5000 * (a + 1)); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

// Simulate a single trade from entryIdx: 1.5xATR stop, 1.5R target, EOD flatten.
function tradePts(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number): { pts: number; result: string } {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist;
  const target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), result: "LOSS" };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), result: "WIN" };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), result: "EOD" };
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  // buckets: flip on candle index within day (0=9:15-9:30 candle, 1=9:30-9:45, 2=9:45-10:00...)
  const buckets: Record<string, { pts: number; trades: number; wins: number }> = {
    "flip on 1st candle (9:30)": { pts: 0, trades: 0, wins: 0 },
    "flip on 2nd candle (9:45)": { pts: 0, trades: 0, wins: 0 },
    "flip 3rd-4th (10:00-10:30)": { pts: 0, trades: 0, wins: 0 },
    "flip in entry window (baseline-ish)": { pts: 0, trades: 0, wins: 0 },
  };

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), 15, now);
    console.log(`${symbol}: ${all.length} candles`);

    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(end15(all[i]!)) !== dayKey(end15(all[i - 1]!))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      if (ds < 320) continue;
      let dayEnd = ds;
      while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
      // ST direction per candle via rolling 300-candle window (cache not needed, ~25/day)
      const stDir: (number | null)[] = new Array(all.length).fill(null);
      for (let i = ds; i <= dayEnd; i++) {
        const w = all.slice(Math.max(0, i - 300), i + 1);
        const st = supertrend(w, 14, 3);
        stDir[i] = st === "BULLISH" ? 1 : st === "BEARISH" ? -1 : null;
      }
      // need prev direction: use candle ds-1
      const wPrev = all.slice(Math.max(0, ds - 301), ds);
      const stPrevDay = supertrend(wPrev, 14, 3);
      let prevDir = stPrevDay === "BULLISH" ? 1 : stPrevDay === "BEARISH" ? -1 : null;

      for (let i = ds; i <= dayEnd; i++) {
        const dir = stDir[i];
        if (dir == null || prevDir == null || dir === prevDir) { prevDir = dir ?? prevDir; continue; }
        // flip detected at candle i. candleIdxInDay = i - ds
        const candleInDay = i - ds;
        const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
        if (!(atr14 > 0)) { prevDir = dir; continue; }
        const entryIdx = i + 1;
        if (entryIdx > dayEnd) { prevDir = dir; continue; }
        const stopDist = 1.5 * atr14;
        const { pts, result } = tradePts(all, entryIdx, dir, stopDist, dayEnd);
        let bucket: string | null = null;
        if (candleInDay === 0) bucket = "flip on 1st candle (9:30)";
        else if (candleInDay === 1) bucket = "flip on 2nd candle (9:45)";
        else if (candleInDay <= 3) bucket = "flip 3rd-4th (10:00-10:30)";
        else if (isWithinEntryWindow(end15(all[i]!), TZ)) bucket = "flip in entry window (baseline-ish)";
        if (bucket) {
          const b = buckets[bucket]!;
          b.pts += pts; b.trades++; if (result === "WIN") b.wins++;
        }
        prevDir = dir;
        i = dayEnd; // one flip per day per symbol for clean bucketing? no — break to next day
        break;
      }
    }
    await sleep(400);
  }

  console.log(`\n=== ${daysBack} days, first-flip-of-day only, index points ===`);
  for (const [name, b] of Object.entries(buckets)) {
    const wr = b.trades ? ((b.wins / b.trades) * 100).toFixed(1) : "0.0";
    const avg = b.trades ? (b.pts / b.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(38)} ${String(b.trades).padStart(5)} trades  win ${wr.padStart(5)}%  pts ${String(Math.round(b.pts)).padStart(7)}  pts/tr ${avg.padStart(7)}`);
  }
}
main().catch(console.error);
