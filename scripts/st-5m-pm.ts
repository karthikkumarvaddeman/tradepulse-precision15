import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const endOf = (c: Candle, mins: number) => new Date(Date.parse(c.timestamp) + mins * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const endMinOf = (d: Date) => { const p = new Date(d.toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };
const INTERVAL = 5;

async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        for (const c of await fetchHistoricalCandles(creds, token, "5minute", new Date(s), e, false, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) { if ((err as { status?: number }).status !== 429 || a === 5) throw err; await sleep(5000 * (a + 1)); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

const ENTRY_LO = 14 * 60, ENTRY_HI = 15 * 60 + 15;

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
  let trades = 0, wins = 0, pts = 0;
  const byHour = new Map<number, { n: number; p: number; w: number }>();

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), INTERVAL, now);
    console.log(`${symbol}: ${all.length} 5m candles`);

    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(endOf(all[i]!, INTERVAL)) !== dayKey(endOf(all[i - 1]!, INTERVAL))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      if (ds < 200) continue;
      let dayEnd = ds;
      while (dayEnd + 1 < all.length && dayKey(endOf(all[dayEnd + 1]!, INTERVAL)) === dayKey(endOf(all[ds]!, INTERVAL))) dayEnd++;
      const stDir: (number | null)[] = new Array(all.length).fill(null);
      for (let i = ds; i <= dayEnd; i++) {
        const w = all.slice(Math.max(0, i - 500), i + 1);
        const st = supertrend(w, 14, 3);
        stDir[i] = st === "BULLISH" ? 1 : st === "BEARISH" ? -1 : null;
      }
      const stPrev = supertrend(all.slice(Math.max(0, ds - 501), ds), 14, 3);
      let prevDir = stPrev === "BULLISH" ? 1 : stPrev === "BEARISH" ? -1 : null;
      let busyUntil = -1;
      for (let i = ds; i <= dayEnd; i++) {
        const dir = stDir[i];
        if (dir == null || prevDir == null || dir === prevDir) { prevDir = dir ?? prevDir; continue; }
        if (i <= busyUntil) { prevDir = dir; continue; }
        const end = endOf(all[i]!, INTERVAL);
        const m = endMinOf(end);
        if (m < ENTRY_LO || m > ENTRY_HI) { prevDir = dir; continue; }
        const atr14 = atr(all.slice(Math.max(0, i - 100), i + 1)) ?? 0;
        if (!(atr14 > 0)) { prevDir = dir; continue; }
        const entryIdx = i + 1;
        if (entryIdx > dayEnd) break;
        const r = exits(all, entryIdx, dir, 1.5 * atr14, dayEnd);
        trades++; pts += r.pts; if (r.won) wins++;
        const h = Math.floor(m / 60);
        const b = byHour.get(h) ?? { n: 0, p: 0, w: 0 };
        b.n++; b.p += r.pts; if (r.won) b.w += 1; byHour.set(h, b);
        busyUntil = i + 1;
        prevDir = dir;
      }
    }
    await sleep(400);
  }

  const wr = trades ? ((wins / trades) * 100).toFixed(1) : "0";
  console.log(`\n=== ${daysBack}d | ST(14,3) flips on 5m | entries 14:00–15:15 IST | ${trades} trades ===`);
  console.log(`total pts ${Math.round(pts)}  win ${wr}%  pts/tr ${(pts / Math.max(1, trades)).toFixed(1)}`);
  for (const [h, b] of [...byHour.entries()].sort()) {
    console.log(`  ${h}:00–${h}:59  ${String(b.n).padStart(4)} trades  win ${((b.w / b.n) * 100).toFixed(0).padStart(3)}%  pts ${String(Math.round(b.p)).padStart(6)}  pts/tr ${(b.p / b.n).toFixed(1)}`);
  }
}
main().catch(console.error);
