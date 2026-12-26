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

const SWING_LAST_ENTRY_MIN = 13 * 60 + 30; // matches SWING_OPTIONS_LAST_ENTRY_MIN
const endMin = (d: Date) => { const p = new Date(d.toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };

interface Res { pts: number; trades: number; wins: number }
const blank = (): Res => ({ pts: 0, trades: 0, wins: 0 });
const add = (a: Res, b: Res) => { a.pts += b.pts; a.trades += b.trades; a.wins += b.wins; };

function exits(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number): { pts: number; won: boolean; exitIdx: number } {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false, exitIdx: j };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true, exitIdx: j };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), won: false, exitIdx: dayEnd };
}

// ST flip sim with parametrized (period, multiplier)
function simST(all: Candle[], ds: number, period: number, mult: number): Res {
  const res = blank();
  let dayEnd = ds;
  while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
  const stDir: (number | null)[] = new Array(all.length).fill(null);
  for (let i = ds; i <= dayEnd; i++) {
    const w = all.slice(Math.max(0, i - 300), i + 1);
    const st = supertrend(w, period, mult);
    stDir[i] = st === "BULLISH" ? 1 : st === "BEARISH" ? -1 : null;
  }
  const wPrev = all.slice(Math.max(0, ds - 301), ds);
  const stPrev = supertrend(wPrev, period, mult);
  let prevDir = stPrev === "BULLISH" ? 1 : stPrev === "BEARISH" ? -1 : null;
  let busyUntil = -1;
  for (let i = ds; i <= dayEnd; i++) {
    const dir = stDir[i];
    if (dir == null || prevDir == null || dir === prevDir) { prevDir = dir ?? prevDir; continue; }
    if (i <= busyUntil) { prevDir = dir; continue; }
    if (!isWithinEntryWindow(end15(all[i]!), TZ)) { prevDir = dir; continue; }
    const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
    if (!(atr14 > 0)) { prevDir = dir; continue; }
    const entryIdx = i + 1;
    if (entryIdx > dayEnd) break;
    const r = exits(all, entryIdx, dir, 1.5 * atr14, dayEnd);
    res.pts += r.pts; res.trades++; if (r.won) res.wins++;
    busyUntil = r.exitIdx;
    prevDir = dir;
  }
  return res;
}

// swingBreak8Confirmed replica with parametrized N
function swing8Action(series: Candle[], idx: number, atr14: number, n: number): "BUY_CALL" | "BUY_PUT" | null {
  if (idx < n + 2 || series.length < 20) return null;
  const prior = series.slice(idx - n, idx);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = series[idx]!.close, prev = series[idx - 1]!.close, c = series[idx]!;
  if (c.high - c.low < 0.8 * atr14) return null;
  let action: "BUY_CALL" | "BUY_PUT" | null = null, level = 0;
  if (prev <= runHi && cur > runHi) { action = "BUY_CALL"; level = runHi; }
  else if (prev >= runLo && cur < runLo) { action = "BUY_PUT"; level = runLo; }
  if (!action) return null;
  if (Math.abs(cur - level) < 0.1 * atr14) return null;
  const range = c.high - c.low;
  if (range <= 0) return null;
  const body = Math.abs(c.close - c.open);
  if (body < 0.5 * range) return null;
  const pos = (c.close - c.low) / range;
  return action === "BUY_CALL" ? (pos >= 0.75 ? action : null) : (pos <= 0.25 ? action : null);
}

function simSwing(all: Candle[], ds: number, n: number): Res {
  const res = blank();
  let dayEnd = ds;
  while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
  let busyUntil = -1;
  for (let i = ds + 1; i < dayEnd; i++) {
    if (i <= busyUntil) continue;
    const c = all[i]!;
    const end = end15(c);
    if (!isWithinEntryWindow(end, TZ)) continue;
    if (endMin(end) >= SWING_LAST_ENTRY_MIN) continue; // options-tier 13:30 cutoff
    const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
    if (!(atr14 > 0)) continue;
    const action = swing8Action(all, i, atr14, n);
    if (!action) continue;
    const dir = action === "BUY_CALL" ? 1 : -1;
    const entryIdx = i + 1;
    if (entryIdx > dayEnd) break;
    const r = exits(all, entryIdx, dir, 1.5 * atr14, dayEnd);
    res.pts += r.pts; res.trades++; if (r.won) res.wins++;
    busyUntil = r.exitIdx;
  }
  return res;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const ST_PARAMS: [number, number][] = [[10, 3], [14, 2], [14, 3], [14, 4], [20, 3], [10, 2]];
  const SWING_N: number[] = [6, 8, 10, 12];
  const stRes = new Map<string, Res>(ST_PARAMS.map(([p, m]) => [`ST(${p},${m})`, blank()]));
  const swRes = new Map<number, Res>(SWING_N.map((n) => [n, blank()]));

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
      for (const [p, m] of ST_PARAMS) add(stRes.get(`ST(${p},${m})`)!, simST(all, ds, p, m));
      for (const n of SWING_N) add(swRes.get(n)!, simSwing(all, ds, n));
    }
    await sleep(400);
  }

  const line = (name: string, r: Res) => {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(14)} ${String(r.trades).padStart(5)} trades  win ${wr.padStart(5)}%  pts ${String(Math.round(r.pts)).padStart(7)}  pts/tr ${avg.padStart(7)}`);
  };
  console.log(`\n=== ${daysBack}d param sweep | NIFTY+SENSEX | 1.5ATR/1.5R/EOD ===`);
  console.log("--- Supertrend period/multiplier (flip entries) ---");
  for (const [p, m] of ST_PARAMS) line(`ST(${p},${m})`, stRes.get(`ST(${p},${m})`)!);
  console.log("--- Swing8 lookback N (confirmed filters + 13:30 cutoff) ---");
  for (const n of SWING_N) line(`swing N=${n}`, swRes.get(n)!);
}
main().catch(console.error);
