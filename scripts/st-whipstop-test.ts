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

async function fetchChunk(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, "15minute", from, to, false, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, new Date(s), e)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

function emaSeries(values: number[], period: number): (number | null)[] {
  const k = 2 / (period + 1);
  const out: (number | null)[] = new Array(values.length).fill(null);
  let e: number | null = null, n = 0;
  for (let i = 0; i < values.length; i++) {
    if (e === null) { n++; if (n === period) { e = values.slice(0, period).reduce((a, b) => a + b, 0) / period; out[i] = e; } continue; }
    e = values[i]! * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

interface SimResult { pts: number; trades: number; wins: number; tsExits: number; pbSkipped: number }
const blank = (): SimResult => ({ pts: 0, trades: 0, wins: 0, tsExits: 0, pbSkipped: 0 });

// The loop above got convoluted; rewrite simulate cleanly.
function simulate2(dayCandles: Candle[], s15: Candle[], dayStart: number, opts: { timeStopCandles?: number; pullbackEma?: boolean }): SimResult {
  const res = blank();
  const closes = s15.map((c) => c.close);
  const ema9 = opts.pullbackEma ? emaSeries(closes, 9) : null;
  const dayKey0 = dayKey(end15(s15[dayStart]!));
  let dayEnd = dayStart;
  while (dayEnd + 1 < s15.length && dayKey(end15(s15[dayEnd + 1]!)) === dayKey0) dayEnd++;

  let busyUntil = -1; // absolute index in s15; one position at a time
  for (let i = dayStart + 1; i < dayEnd; i++) {
    if (i <= busyUntil) continue;
    const c = s15[i]!;
    if (!isWithinEntryWindow(end15(c), TZ)) continue;
    const w = s15.slice(Math.max(0, i - 300), i + 1);
    const stNow = supertrend(w, 14, 3);
    const stPrev = supertrend(w.slice(0, -1), 14, 3);
    if (!stNow || !stPrev || stNow === stPrev) continue;
    const dir = stNow === "BULLISH" ? 1 : -1;
    const atr14 = atr(s15.slice(Math.max(0, i - 60), i + 1)) ?? 0;
    if (!(atr14 > 0)) continue;
    const stopDist = 1.5 * atr14;

    let entryIdx = -1, entry = 0;
    if (opts.pullbackEma) {
      let filled = false;
      for (let j = i + 1; j <= Math.min(i + 8, dayEnd); j++) {
        const pc = s15[j]!;
        if (!isWithinEntryWindow(end15(pc), TZ)) break;
        const e9 = ema9?.[j];
        if (e9 == null) continue;
        if ((dir === 1 ? pc.low <= e9 : pc.high >= e9)) { entryIdx = j; entry = e9; filled = true; break; }
      }
      if (!filled) { res.pbSkipped++; continue; }
    } else {
      entryIdx = i + 1;
      if (entryIdx > dayEnd) break;
      entry = s15[entryIdx]!.open;
    }

    const stop = entry - dir * stopDist;
    const target = entry + dir * 1.5 * stopDist;
    const tsCheckIdx = opts.timeStopCandles ? entryIdx + opts.timeStopCandles : -1;
    let exitIdx = dayEnd, exitPts = 0, won = false;
    for (let j = entryIdx; j <= dayEnd; j++) {
      const cc = s15[j]!;
      if (dir === 1 ? cc.low <= stop : cc.high >= stop) { exitIdx = j; exitPts = dir * (stop - entry); break; }
      if (dir === 1 ? cc.high >= target : cc.low <= target) { exitIdx = j; exitPts = dir * (target - entry); won = true; break; }
      if (j === tsCheckIdx && dir * (cc.close - entry) < 0) { exitIdx = j; exitPts = dir * (cc.close - entry); res.tsExits++; break; }
    }
    if (exitIdx === dayEnd && exitPts === 0) exitPts = dir * (s15[dayEnd]!.close - entry);
    res.pts += exitPts; res.trades++; if (won) res.wins++;
    busyUntil = exitIdx;
  }
  return res;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const VARIANTS: [string, { timeStopCandles?: number; pullbackEma?: boolean }][] = [
    ["BASE (ST flip)", {}],
    ["+ time-stop 90m", { timeStopCandles: 6 }],
    ["+ time-stop 60m", { timeStopCandles: 4 }],
    ["+ pullback EMA9", { pullbackEma: true }],
    ["+ pullback EMA9 + TS90", { pullbackEma: true, timeStopCandles: 6 }],
  ];
  const totals = new Map<string, SimResult>(VARIANTS.map(([n]) => [n, blank()]));

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), 15, now);
    console.log(`${symbol}: ${all.length} 15m candles`);

    // group candle indices by IST day
    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(end15(all[i]!)) !== dayKey(end15(all[i - 1]!))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      // warmup: need ~300 candles history for ST; skip early days
      if (ds < 320) continue;
      for (const [name, opts] of VARIANTS) {
        const r = simulate2(all, all, ds, opts);
        const t = totals.get(name)!;
        t.pts += r.pts; t.trades += r.trades; t.wins += r.wins; t.tsExits += r.tsExits; t.pbSkipped += r.pbSkipped;
      }
    }
    await sleep(400);
  }

  console.log(`\n=== ${daysBack} days, NIFTY+SENSEX, index points ===`);
  console.log("variant                trades  win%   pts     pts/tr  tsExit  pbSkip");
  for (const [name] of VARIANTS) {
    const t = totals.get(name)!;
    console.log(`${name.padEnd(22)} ${String(t.trades).padStart(6)} ${((t.wins / Math.max(1, t.trades)) * 100).toFixed(1).padStart(6)} ${String(Math.round(t.pts)).padStart(8)} ${((t.pts / Math.max(1, t.trades))).toFixed(1).padStart(8)} ${String(t.tsExits).padStart(7)} ${String(t.pbSkipped).padStart(7)}`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
