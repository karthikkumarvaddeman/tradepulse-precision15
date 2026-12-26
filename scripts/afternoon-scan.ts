import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

interface Res { pts: number; trades: number; wins: number }
const blank = (): Res => ({ pts: 0, trades: 0, wins: 0 });
const add = (a: Res, b: { pts: number; won: boolean }) => { a.pts += b.pts; a.trades++; if (b.won) a.wins++; };

function exits(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number) {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), won: false };
}

const ENTRY_LO = 14 * 60;      // candle end >= 14:00
const ENTRY_HI = 15 * 60 + 15; // candle end <= 15:15

// A: afternoon swing-N break with swing8-style confirmed filters
function swingNAction(series: Candle[], idx: number, atr14: number, n: number): number | null {
  if (idx < n + 2) return null;
  const prior = series.slice(idx - n, idx);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = series[idx]!.close, prev = series[idx - 1]!.close, c = series[idx]!;
  if (c.high - c.low < 0.8 * atr14) return null;
  let dir: number | null = null, level = 0;
  if (prev <= runHi && cur > runHi) { dir = 1; level = runHi; }
  else if (prev >= runLo && cur < runLo) { dir = -1; level = runLo; }
  if (dir == null) return null;
  if (Math.abs(cur - level) < 0.1 * atr14) return null;
  const range = c.high - c.low;
  if (range <= 0) return null;
  const body = Math.abs(c.close - c.open);
  if (body < 0.5 * range) return null;
  const pos = (c.close - c.low) / range;
  if (dir === 1 ? pos < 0.75 : pos > 0.25) return null;
  return dir;
}

// B: break of day's running high/low (only counts levels set before 14:00)
function dayHiLoAction(day: Candle[], idxInDay: number): number | null {
  if (idxInDay < 3) return null;
  const cur = day[idxInDay]!;
  const prior = day.slice(0, idxInDay);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const prev = day[idxInDay - 1]!.close;
  if (prev <= runHi && cur.close > runHi) return 1;
  if (prev >= runLo && cur.close < runLo) return -1;
  return null;
}

// C: 14:00 opening-range breakout — OR = candles ending 14:15,14:30,14:45; trade breaks on 15:00,15:15
function orb14Action(day: Candle[], idxInDay: number): number | null {
  const orCandles = day.filter((c) => { const m = endMinOf(end15(c)); return m === 14 * 60 + 15 || m === 14 * 60 + 30 || m === 14 * 60 + 45; });
  if (orCandles.length < 2) return null;
  const orHi = Math.max(...orCandles.map((c) => c.high));
  const orLo = Math.min(...orCandles.map((c) => c.low));
  const m = endMinOf(end15(day[idxInDay]!));
  if (m !== 15 * 60 && m !== 15 * 60 + 15) return null;
  const cur = day[idxInDay]!, prev = day[idxInDay - 1]!.close;
  if (prev <= orHi && cur.close > orHi) return 1;
  if (prev >= orLo && cur.close < orLo) return -1;
  return null;
}

// D: 14:00 candle direction continuation — if candle ending 14:00 is a strong bull/bear, follow it next candle
function mom14Action(day: Candle[], idxInDay: number, atr14: number): number | null {
  const m = endMinOf(end15(day[idxInDay]!));
  if (m !== 14 * 60 + 15 && m !== 14 * 60 + 30) return null;
  const c = day[idxInDay - 1]!; // the 14:00-end candle
  const range = c.high - c.low;
  if (range < atr14) return null;
  const body = c.close - c.open;
  if (Math.abs(body) < 0.6 * range) return null;
  return body > 0 ? 1 : -1;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const res = { swing4: blank(), swing8pm: blank(), dayHiLo: blank(), orb14: blank(), mom14: blank() };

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
      const day = all.slice(ds, dayEnd + 1);
      let busyUntil = -1;
      for (let i = 1; i < day.length - 1; i++) {
        if (i <= busyUntil) continue;
        const m = endMinOf(end15(day[i]!));
        if (m < ENTRY_LO || m > ENTRY_HI) continue;
        const atr14 = atr(all.slice(Math.max(0, ds + i - 60), ds + i + 1)) ?? 0;
        if (!(atr14 > 0)) continue;
        const gi = ds + i;
        // collect all variant signals at this candle
        const sigs: { key: keyof typeof res; dir: number }[] = [];
        const s4 = swingNAction(all, gi, atr14, 4);
        if (s4) sigs.push({ key: "swing4", dir: s4 });
        const s8 = swingNAction(all, gi, atr14, 8);
        if (s8) sigs.push({ key: "swing8pm", dir: s8 });
        const dh = dayHiLoAction(day, i);
        if (dh) sigs.push({ key: "dayHiLo", dir: dh });
        const orb = orb14Action(day, i);
        if (orb) sigs.push({ key: "orb14", dir: orb });
        const mom = mom14Action(day, i, atr14);
        if (mom) sigs.push({ key: "mom14", dir: mom });
        for (const s of sigs) {
          const r = exits(all, gi + 1, s.dir, 1.5 * atr14, dayEnd);
          add(res[s.key], r);
          busyUntil = Math.max(busyUntil, gi + 1); // shared cooldown per day to avoid overlap
        }
      }
    }
    await sleep(400);
  }

  console.log(`\n=== ${daysBack}d | entries = candles ending 14:00–15:15 IST | 1.5ATR/1.5R/EOD ===`);
  for (const [k, v] of Object.entries(res)) {
    const wr = v.trades ? ((v.wins / v.trades) * 100).toFixed(1) : "0.0";
    const avg = v.trades ? (v.pts / v.trades).toFixed(1) : "0.0";
    console.log(`${k.padEnd(10)} ${String(v.trades).padStart(5)} trades  win ${wr.padStart(5)}%  pts ${String(Math.round(v.pts)).padStart(7)}  pts/tr ${avg.padStart(7)}`);
  }
}
main().catch(console.error);
