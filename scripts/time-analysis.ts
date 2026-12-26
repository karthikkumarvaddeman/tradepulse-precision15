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
const istParts = (d: Date) => {
  const p = new Date(d.toLocaleString("en-US", { timeZone: TZ }));
  return { hour: p.getHours(), dow: p.getDay() }; // dow: 0=Sun
};
const SWING_LAST_ENTRY_MIN = Number(process.env.SWING_CUTOFF_MIN ?? 13 * 60 + 30);
const endMin = (d: Date) => { const p = istParts(d); return p.hour * 60 + (d.getMinutes?.() ?? 0); };
const endMinOf = (d: Date) => { const p = new Date(d.toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };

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

interface Trade { engine: string; hour: number; dow: number; pts: number; won: boolean }

function exits(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number) {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false, exitIdx: j };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true, exitIdx: j };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), won: false, exitIdx: dayEnd };
}

function simST(all: Candle[], ds: number, out: Trade[]) {
  let dayEnd = ds;
  while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
  const stDir: (number | null)[] = new Array(all.length).fill(null);
  for (let i = ds; i <= dayEnd; i++) {
    const w = all.slice(Math.max(0, i - 300), i + 1);
    const st = supertrend(w, 14, 3);
    stDir[i] = st === "BULLISH" ? 1 : st === "BEARISH" ? -1 : null;
  }
  const wPrev = all.slice(Math.max(0, ds - 301), ds);
  const stPrev = supertrend(wPrev, 14, 3);
  let prevDir = stPrev === "BULLISH" ? 1 : stPrev === "BEARISH" ? -1 : null;
  let busyUntil = -1;
  for (let i = ds; i <= dayEnd; i++) {
    const dir = stDir[i];
    if (dir == null || prevDir == null || dir === prevDir) { prevDir = dir ?? prevDir; continue; }
    if (i <= busyUntil) { prevDir = dir; continue; }
    const end = end15(all[i]!);
    if (!isWithinEntryWindow(end, TZ)) { prevDir = dir; continue; }
    const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
    if (!(atr14 > 0)) { prevDir = dir; continue; }
    const entryIdx = i + 1;
    if (entryIdx > dayEnd) break;
    const r = exits(all, entryIdx, dir, 1.5 * atr14, dayEnd);
    const { hour, dow } = istParts(end);
    out.push({ engine: "ST", hour, dow, pts: r.pts, won: r.won });
    busyUntil = r.exitIdx;
    prevDir = dir;
  }
}

function swing8Action(series: Candle[], idx: number, atr14: number): "BUY_CALL" | "BUY_PUT" | null {
  if (idx < 10 || series.length < 20) return null;
  const prior = series.slice(idx - 8, idx);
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

function simSwing(all: Candle[], ds: number, out: Trade[]) {
  let dayEnd = ds;
  while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
  let busyUntil = -1;
  for (let i = ds + 1; i < dayEnd; i++) {
    if (i <= busyUntil) continue;
    const end = end15(all[i]!);
    if (!isWithinEntryWindow(end, TZ)) continue;
    if (endMinOf(end) >= SWING_LAST_ENTRY_MIN) continue;
    const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
    if (!(atr14 > 0)) continue;
    const action = swing8Action(all, i, atr14);
    if (!action) continue;
    const dir = action === "BUY_CALL" ? 1 : -1;
    const entryIdx = i + 1;
    if (entryIdx > dayEnd) break;
    const r = exits(all, entryIdx, dir, 1.5 * atr14, dayEnd);
    const { hour, dow } = istParts(end);
    out.push({ engine: "SWING8", hour, dow, pts: r.pts, won: r.won });
    busyUntil = r.exitIdx;
  }
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const trades: Trade[] = [];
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
      simST(all, ds, trades);
      simSwing(all, ds, trades);
    }
    await sleep(400);
  }

  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const bucket = (key: (t: Trade) => string | number, label: string) => {
    const m = new Map<string | number, { n: number; pts: number; wins: number }>();
    for (const t of trades) {
      const k = key(t);
      const b = m.get(k) ?? { n: 0, pts: 0, wins: 0 };
      b.n++; b.pts += t.pts; if (t.won) b.wins++;
      m.set(k, b);
    }
    console.log(`\n--- ${label} ---`);
    for (const [k, b] of [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      const avg = (b.pts / b.n).toFixed(1);
      const wr = ((b.wins / b.n) * 100).toFixed(0);
      console.log(`${String(k).padStart(6)}  ${String(b.n).padStart(4)} trades  win ${wr.padStart(3)}%  pts ${String(Math.round(b.pts)).padStart(6)}  pts/tr ${avg.padStart(7)}`);
    }
  };

  console.log(`\n=== ${daysBack}d | ${trades.length} trades | ST + swing8 ===`);
  bucket((t) => `${t.hour}:00`, "Entry hour (IST, candle end)");
  bucket((t) => DOW[t.dow] ?? "?", "Day of week");
  bucket((t) => `${t.engine} ${t.hour}:00`, "Engine x entry hour");
}
main().catch(console.error);
