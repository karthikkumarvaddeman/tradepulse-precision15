import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument, resolveFuturesInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const endOf = (c: Candle) => new Date(Date.parse(c.timestamp) + 5 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const endMinOf = (d: Date) => { const p = new Date(d.toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };

async function fetchRange(token: number, interval: string, from: Date, to: Date, oi = false): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        for (const c of await fetchHistoricalCandles(creds, token, interval, new Date(s), e, oi, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) { if ((err as { status?: number }).status !== 429 || a === 5) throw err; await sleep(5000 * (a + 1)); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

function emaSeries(closes: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length < period) return out;
  let e = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = e;
  for (let i = period; i < closes.length; i++) { e = closes[i]! * k + e * (1 - k); out[i] = e; }
  return out;
}

// VWAP per candle end-time, reset each day, from futures candles (real volume)
function vwapByEnd(fut: Candle[]): Map<string, number> {
  const map = new Map<string, number>();
  let cumPV = 0, cumV = 0, lastDay = "";
  for (const c of fut) {
    const dk = dayKey(endOf(c));
    if (dk !== lastDay) { cumPV = 0; cumV = 0; lastDay = dk; }
    const tp = (c.high + c.low + c.close) / 3;
    cumPV += tp * c.volume; cumV += c.volume;
    if (cumV > 0) map.set(endOf(c).toISOString(), cumPV / cumV);
  }
  return map;
}

const ENTRY_LO = 14 * 60 + 15, ENTRY_HI = 15 * 60; // candle end 14:15–15:00

function exits(s: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number) {
  const entry = s[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s.length; j++) {
    const cc = s[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true };
  }
  return { pts: dir * (s[Math.min(dayEnd, s.length - 1)]!.close - entry), won: false };
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 120);
  const TARGET_R = Number(process.env.R_MULT ?? 1.5);

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const futEx = symbol === "NIFTY" ? "NFO" : "BFO";
    const [spotMaster, futMaster] = await Promise.all([getInstruments(creds, spotEx), getInstruments(creds, futEx)]);
    const index = resolveIndexInstrument(spotMaster, symbol);
    const fut = resolveFuturesInstrument(futMaster, symbol, new Date());
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const [spotRaw, futRaw] = await Promise.all([
      fetchRange(index.instrumentToken, "5minute", from, now),
      fetchRange(fut.instrumentToken, "5minute", from, now, true),
    ]);
    const spot = completedCandles(spotRaw.map(toCandle), 5, now);
    const futC = completedCandles(futRaw.map(toCandle), 5, now);
    const vwapMap = vwapByEnd(futC);
    const closes = spot.map((c) => c.close);
    const ema9 = emaSeries(closes, 9), ema20 = emaSeries(closes, 20);
    console.log(`${symbol}: ${spot.length} spot 5m candles, ${futC.length} fut`);

    const dayStarts: number[] = [];
    for (let i = 1; i < spot.length; i++) {
      if (dayKey(endOf(spot[i]!)) !== dayKey(endOf(spot[i - 1]!))) dayStarts.push(i);
    }
    let trades = 0, wins = 0, pts = 0;
    const reasons = { noVwap: 0, noEma: 0, noBreak: 0, badCandle: 0, badStop: 0 };

    for (const ds of dayStarts) {
      if (ds < 100) continue;
      let dayEnd = ds;
      while (dayEnd + 1 < spot.length && dayKey(endOf(spot[dayEnd + 1]!)) === dayKey(endOf(spot[ds]!))) dayEnd++;
      let busyUntil = -1;
      for (let i = ds + 21; i < dayEnd; i++) {
        if (i <= busyUntil) continue;
        const m = endMinOf(endOf(spot[i]!));
        if (m < ENTRY_LO || m > ENTRY_HI) continue;
        const c = spot[i]!;
        const v = vwapMap.get(endOf(c).toISOString());
        if (v == null) { reasons.noVwap++; continue; }
        const e9 = ema9[i], e20 = ema20[i];
        if (e9 == null || e20 == null) { reasons.noEma++; continue; }
        const prev3Hi = Math.max(spot[i - 3]!.high, spot[i - 2]!.high, spot[i - 1]!.high);
        const prev3Lo = Math.min(spot[i - 3]!.low, spot[i - 2]!.low, spot[i - 1]!.low);
        let dir = 0;
        if (c.close > v && e9 > e20 && c.close > prev3Hi && c.close > c.open) dir = 1;
        else if (c.close < v && e9 < e20 && c.close < prev3Lo && c.close < c.open) dir = -1;
        if (!dir) { reasons.noBreak++; continue; }
        const entryIdx = i + 1;
        if (entryIdx > dayEnd) break;
        const entry = spot[entryIdx]!.open;
        const stopPx = dir === 1 ? c.low : c.high;
        const stopDist = dir === 1 ? entry - stopPx : stopPx - entry;
        if (!(stopDist > 0)) { reasons.badStop++; continue; }
        // exits with configurable R
        let res: { pts: number; won: boolean };
        const tgt = TARGET_R;
        const stop = entry - dir * stopDist, target = entry + dir * tgt * stopDist;
        let done = false;
        for (let j = entryIdx; j <= dayEnd && j < spot.length; j++) {
          const cc = spot[j]!;
          if (dir === 1 ? cc.low <= stop : cc.high >= stop) { res = { pts: dir * (stop - entry), won: false }; done = true; break; }
          if (dir === 1 ? cc.high >= target : cc.low <= target) { res = { pts: dir * (target - entry), won: true }; done = true; break; }
        }
        if (!done) res = { pts: dir * (spot[Math.min(dayEnd, spot.length - 1)]!.close - entry), won: false };
        trades++; pts += res.pts; if (res.won) wins++;
        busyUntil = dayEnd; // one trade per day per symbol (PM window is short)
      }
    }
    const wr = trades ? ((wins / trades) * 100).toFixed(1) : "0";
    console.log(`\n${symbol} RESULT (${daysBack}d, R=${TARGET_R}): ${trades} trades  win ${wr}%  pts ${Math.round(pts)}  pts/tr ${trades ? (pts / trades).toFixed(1) : "0"}`);
    console.log(`  skips: ${JSON.stringify(reasons)}`);
    await sleep(400);
  }
}
main().catch(console.error);
