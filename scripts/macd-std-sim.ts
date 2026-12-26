import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, macd } from "../src/indicators/indicators.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const MODE = process.env.MODE ?? "signal";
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

// MACD(12,26,9): signal when MACD line crosses its signal line.
// macd() returns final values only — compute per-candle via rolling window.
function macdAt(closes: number[], i: number): { macd: number; signal: number } | null {
  // need enough history: use last ~60 closes up to i
  const sub = closes.slice(Math.max(0, i - 80), i + 1);
  const m = macd(sub, 12, 26, 9);
  if (!m) return null;
  return { macd: m.macd, signal: m.signal };
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const res = { pts: 0, trades: 0, wins: 0, histCross: 0 };

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), 15, now);
    console.log(`${symbol}: ${all.length} candles`);
    const closes = all.map((c) => c.close);

    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(end15(all[i]!)) !== dayKey(end15(all[i - 1]!))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      let dayEnd = ds;
      while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
      if (ds < 100) continue; // MACD warmup
      let busyUntil = -1;
      for (let i = ds + 1; i < dayEnd; i++) {
        if (i <= busyUntil) continue;
        if (!isWithinEntryWindow(end15(all[i]!), TZ)) continue;
        const cur = macdAt(closes, i);
        const prev = macdAt(closes, i - 1);
        if (!cur || !prev) continue;
        // MODE=zero: macd line crosses zero; MODE=signal (default): macd-signal cross
        const MODE = process.env.MODE ?? "signal";
        const diffNow = MODE === "zero" ? cur.macd : cur.macd - cur.signal;
        const diffPrev = MODE === "zero" ? prev.macd : prev.macd - prev.signal;
        if (diffNow === 0 || diffPrev === 0 || Math.sign(diffNow) === Math.sign(diffPrev)) continue;
        const dir = diffNow > 0 ? 1 : -1;
        const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
        if (!(atr14 > 0)) continue;
        const entryIdx = i + 1;
        if (entryIdx > dayEnd) break;
        const entry = all[entryIdx]!.open;
        const stopDist = 1.5 * atr14;
        const stop = entry - dir * stopDist;
        const target = entry + dir * 1.5 * stopDist;
        let exitIdx = dayEnd, pts = 0, won = false, exited = false;
        for (let j = entryIdx; j <= dayEnd; j++) {
          const cc = all[j]!;
          if (dir === 1 ? cc.low <= stop : cc.high >= stop) { exitIdx = j; pts = dir * (stop - entry); exited = true; break; }
          if (dir === 1 ? cc.high >= target : cc.low <= target) { exitIdx = j; pts = dir * (target - entry); won = true; exited = true; break; }
        }
        if (!exited) pts = dir * (all[dayEnd]!.close - entry);
        res.pts += pts; res.trades++; if (won) res.wins++;
        busyUntil = exitIdx;
      }
    }
    await sleep(400);
  }

  const wr = res.trades ? ((res.wins / res.trades) * 100).toFixed(1) : "0.0";
  const avg = res.trades ? (res.pts / res.trades).toFixed(1) : "0.0";
  console.log(`\n=== MACD(12,26,9) ${MODE==="zero"?"zero-line":"signal"} cross | ${daysBack}d | NIFTY+SENSEX | 1.5ATR/1.5R/EOD ===`);
  console.log(`trades ${res.trades}  win ${wr}%  pts ${Math.round(res.pts)}  pts/trade ${avg}`);
}
main().catch(console.error);
