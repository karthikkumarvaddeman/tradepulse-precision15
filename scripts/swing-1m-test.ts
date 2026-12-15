import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchChunk(token: number, interval: string, from: Date, to: Date, oi: boolean): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, interval, from, to, oi, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
// intraday candles: chunk in 3-day windows (~1100 candles each, under API limits)
const TF_MIN = Number(process.env.TF_MIN ?? 1);
const KITE_INTERVAL = TF_MIN === 1 ? "minute" : `${TF_MIN}minute`;
async function fetchRange1m(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  const STEP = 3 * 86400e3;
  for (let s = from.getTime(); s < to.getTime(); s += STEP) {
    const e = new Date(Math.min(s + STEP, to.getTime()));
    for (const c of await fetchChunk(token, KITE_INTERVAL, new Date(s), e, false)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}
async function fetchRange(token: number, interval: string, from: Date, to: Date, oi: boolean): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, interval, new Date(s), e, oi)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

type Action = "BUY_CALL" | "BUY_PUT" | null;
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const end1 = (c: Candle) => new Date(Date.parse(c.timestamp) + TF_MIN * 60_000);

// 15m bucket key for a 1m candle: floor IST minutes since midnight /15 within session
function bucket15Key(t: Date): string {
  const p = new Date(t.toLocaleString("en-US", { timeZone: TZ }));
  // minutes since IST midnight
  const mins = p.getHours() * 60 + p.getMinutes();
  const b = Math.floor(mins / 15) * 15;
  return `${dayKey(t)}|${String(Math.floor(b / 60)).padStart(2, "0")}:${String(b % 60).padStart(2, "0")}`;
}

// Build 15m candles from 1m candles
function resample15(m1: Candle[]): Candle[] {
  const groups = new Map<string, Candle[]>();
  for (const c of m1) {
    const k = bucket15Key(new Date(Date.parse(c.timestamp) + 60_000));
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const out: Candle[] = [];
  for (const arr of groups.values()) {
    arr.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    out.push({
      timestamp: arr[0]!.timestamp,
      open: arr[0]!.open,
      high: Math.max(...arr.map((c) => c.high)),
      low: Math.min(...arr.map((c) => c.low)),
      close: arr.at(-1)!.close,
      volume: arr.reduce((a, c) => a + c.volume, 0),
      complete: true,
    });
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

interface DayResult { pts: number; trades: number; wins: number }
const blank = (): DayResult => ({ pts: 0, trades: 0, wins: 0 });
const add = (r: DayResult, o: DayResult) => { r.pts += o.pts; r.trades += o.trades; r.wins += o.wins; };

// Simulate 1m-triggered swing break entries; exits evaluated on 1m candles.
// levelSource: prior N completed 15m candles before the current 15m bucket.
function simulate1m(
  m1Day: Candle[], s15: Candle[], bucketOf: (c: Candle) => number,
  atr14: number, marginAtr: number, entryWindow: boolean,
): DayResult {
  const res = blank();
  let busyUntilIdx = -1;
  let pos: { dir: number; entry: number; stop: number; target: number } | null = null;
  const stopDist = 1.5 * atr14;

  for (let i = 0; i < m1Day.length; i++) {
    const c = m1Day[i]!;
    if (pos) {
      // exits on this 1m candle
      const hitSl = pos.dir === 1 ? c.low <= pos.stop : c.high >= pos.stop;
      const hitTg = pos.dir === 1 ? c.high >= pos.target : c.low <= pos.target;
      if (hitSl || hitTg) {
        const exit = hitSl ? pos.stop : pos.target;
        res.pts += pos.dir * (exit - pos.entry);
        res.trades++;
        if (!hitSl) res.wins++;
        pos = null;
        busyUntilIdx = i;
      }
      continue;
    }
    if (i <= busyUntilIdx) continue;
    const end = end1(c);
    if (!isMarketOpen(end, TZ)) continue;
    if (entryWindow && !isWithinEntryWindow(end, TZ)) continue;
    // current 15m bucket index within s15 (the day series incl. history)
    const b = bucketOf(c);
    if (b < 9) continue; // need 8 prior + current forming context
    const prior = s15.slice(b - 8, b);
    if (prior.length < 8) continue;
    const runHi = Math.max(...prior.map((x) => x.high));
    const runLo = Math.min(...prior.map((x) => x.low));
    const close = c.close;
    let action: Action = null;
    if (close > runHi + marginAtr * atr14) action = "BUY_CALL";
    else if (close < runLo - marginAtr * atr14) action = "BUY_PUT";
    if (!action) continue;
    // enter next 1m candle open
    const nxt = m1Day[i + 1];
    if (!nxt) break;
    const dir = action === "BUY_CALL" ? 1 : -1;
    const entry = nxt.open;
    pos = { dir, entry, stop: entry - dir * stopDist, target: entry + dir * 1.5 * stopDist };
    busyUntilIdx = i;
  }
  // EOD flatten at last 1m close
  if (pos) {
    const last = m1Day.at(-1)!;
    res.pts += pos.dir * (last.close - pos.entry);
    res.trades++;
  }
  return res;
}

// 15m-close swing8Confirmed equivalent on same days (baseline): enter next 15m open, exits on 15m
function simulate15m(day15: Candle[], s15: Candle[], dayStartIdx: number, atr14: number): DayResult {
  const res = blank();
  let busyUntil = -1;
  const stopDist = 1.5 * atr14;
  for (let j = 1; j < day15.length - 1; j++) {
    if (j <= busyUntil) continue;
    const c = day15[j]!;
    const end = end15(c);
    if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
    const idx = dayStartIdx + j;
    if (idx < 10) continue;
    const prior = s15.slice(idx - 8, idx);
    const runHi = Math.max(...prior.map((x) => x.high));
    const runLo = Math.min(...prior.map((x) => x.low));
    const cur = s15[idx]!.close, prev = s15[idx - 1]!.close;
    const range = c.high - c.low;
    if (range < 0.8 * atr14 || range <= 0) continue;
    let action: Action = null; let level = 0;
    if (prev <= runHi && cur > runHi) { action = "BUY_CALL"; level = runHi; }
    else if (prev >= runLo && cur < runLo) { action = "BUY_PUT"; level = runLo; }
    if (!action) continue;
    if (Math.abs(cur - level) < 0.1 * atr14) continue;
    const body = Math.abs(c.close - c.open);
    if (body < 0.5 * range) continue;
    const posN = (c.close - c.low) / range;
    if (action === "BUY_CALL" ? posN < 0.75 : posN > 0.25) continue;
    // entry next 15m candle open, exits on 15m
    const entryIdx = j + 1;
    if (entryIdx >= day15.length) break;
    const entry = day15[entryIdx]!.open;
    const dir = action === "BUY_CALL" ? 1 : -1;
    const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
    let exitIdx = day15.length - 1;
    let exitPts = dir * (day15.at(-1)!.close - entry);
    let result: "WIN" | "LOSS" | "EOD" = "EOD";
    for (let i = entryIdx; i < day15.length; i++) {
      const cc = day15[i]!;
      if (dir === 1 ? cc.low <= stop : cc.high >= stop) { exitIdx = i; exitPts = dir * (stop - entry); result = "LOSS"; break; }
      if (dir === 1 ? cc.high >= target : cc.low <= target) { exitIdx = i; exitPts = dir * (target - entry); result = "WIN"; break; }
    }
    res.pts += exitPts; res.trades++;
    if (result === "WIN") res.wins++;
    busyUntil = exitIdx;
  }
  return res;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 40); // 1m data limited by Kite history (~60d)
  const offsetDays = Number(process.argv[3] ?? 0); // skip most recent N days (for sub-period tests)
  const results = {
    "1m break raw": blank(),
    "1m break +0.1ATR margin": blank(),
    "15m confirmed (baseline)": blank(),
  };

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date(Date.now() - offsetDays * 86400e3);
    const from15 = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const from1 = new Date(now.getTime() - daysBack * 86400e3);
    const [raw15, raw1] = await Promise.all([
      fetchRange(index.instrumentToken, "15minute", from15, now, false),
      fetchRange1m(index.instrumentToken, from1, now),
    ]);
    const all15 = completedCandles(raw15.map(toCandle), 15, now);
    const all1 = completedCandles(raw1.map(toCandle), TF_MIN, now);
    console.log(`${symbol}: ${all15.length} 15m candles, ${all1.length} 1m candles`);

    // 15m series per day + index offsets
    const byDay15 = new Map<string, Candle[]>();
    for (const c of all15) {
      const k = dayKey(end15(c));
      (byDay15.get(k) ?? byDay15.set(k, []).get(k)!).push(c);
    }
    const dayList15 = [...byDay15.keys()].sort();
    const posInAll15 = new Map<string, number>();
    all15.forEach((c, i) => posInAll15.set(`${dayKey(end15(c))}|${c.timestamp}`, i));

    // 1m candles grouped by day
    const byDay1 = new Map<string, Candle[]>();
    for (const c of all1) {
      const k = dayKey(end1(c));
      (byDay1.get(k) ?? byDay1.set(k, []).get(k)!).push(c);
    }

    for (const dk of dayList15) {
      const m1Day = byDay1.get(dk);
      const day15 = byDay15.get(dk)!;
      if (!m1Day || m1Day.length < 40 || day15.length < 15) continue;
      // find start index of this day in all15
      const firstTs = day15[0]!.timestamp;
      const dayStartIdx = all15.findIndex((c) => c.timestamp === firstTs);
      if (dayStartIdx < 0) continue;
      const priorAll = all15.slice(0, dayStartIdx);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const s15 = all15; // full series; bucket index = absolute index in all15
      // map each 1m candle to its 15m bucket absolute index
      const bucketIdxOf = (c: Candle): number => {
        // find the 15m candle whose [ts, ts+15m) contains this 1m candle end
        const t1End = Date.parse(c.timestamp) + 60_000;
        // binary search-ish: linear from dayStartIdx is fine (~25 candles)
        for (let i = dayStartIdx; i < all15.length; i++) {
          const s = all15[i]!;
          const sStart = Date.parse(s.timestamp);
          const sEnd = sStart + 15 * 60_000;
          if (t1End > sStart && t1End <= sEnd) return i;
        }
        return -1;
      };
      const r1raw = simulate1m(m1Day, s15, bucketIdxOf, atr14, 0, true);
      const r1m = simulate1m(m1Day, s15, bucketIdxOf, atr14, 0.1, true);
      const r15 = simulate15m(day15, s15, dayStartIdx, atr14);
      add(results["1m break raw"], r1raw);
      add(results["1m break +0.1ATR margin"], r1m);
      add(results["15m confirmed (baseline)"], r15);
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Variant".padEnd(30)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Total pts".padStart(10)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(66));
  for (const [name, r] of Object.entries(results)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(30)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(10)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
