import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchChunk(token: number, interval: string, from: Date, to: Date, oi: boolean): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, interval, from, to, oi, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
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

// swingBreak8Confirmed equivalent: 8-candle break + margin>=0.1ATR + strong close
const swingConfirmed = (s: Candle[], i: number, atr14: number): Action => {
  if (i < 10) return null;
  const prior = s.slice(i - 8, i);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = s[i]!.close, prev = s[i - 1]!.close;
  const c = s[i]!;
  const range = c.high - c.low;
  if (range < 0.8 * atr14 || range <= 0) return null;
  let action: Action = null;
  let level = 0;
  if (prev <= runHi && cur > runHi) { action = "BUY_CALL"; level = runHi; }
  else if (prev >= runLo && cur < runLo) { action = "BUY_PUT"; level = runLo; }
  if (!action) return null;
  if (Math.abs(cur - level) < 0.1 * atr14) return null;
  const body = Math.abs(c.close - c.open);
  if (body < 0.5 * range) return null;
  const pos = (c.close - c.low) / range;
  if (action === "BUY_CALL" ? pos < 0.75 : pos > 0.25) return null;
  return action;
};

const endMinutes = (end: Date) => {
  const t = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
  const [h, m] = t.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

// latest allowed candle-END time (IST minutes). null = no cutoff
const CUTOFFS: Record<string, number | null> = {
  "no cutoff (baseline)": null,
  "entries end by 13:15": 13 * 60 + 15,
  "entries end by 13:30": 13 * 60 + 30,
  "entries end by 14:00": 14 * 60,
  "entries end by 14:15": 14 * 60 + 15,
  "entries end by 14:30": 14 * 60 + 30,
};

function simulateSeq(candles: Candle[], signals: { idx: number; action: Action }[], atr14: number) {
  let pts = 0, trades = 0, wins = 0;
  let busyUntil = -1;
  for (const sig of signals) {
    if (!sig.action || sig.idx <= busyUntil) continue;
    const entryIdx = sig.idx + 1;
    if (entryIdx >= candles.length) break;
    const entry = candles[entryIdx]!.open;
    const dir = sig.action === "BUY_CALL" ? 1 : -1;
    const stopDist = 1.5 * atr14;
    const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
    let exitIdx = candles.length - 1;
    let exitPts = dir * (candles.at(-1)!.close - entry);
    let result: "WIN" | "LOSS" | "EOD" = "EOD";
    for (let i = entryIdx; i < candles.length; i++) {
      const c = candles[i]!;
      if (dir === 1 ? c.low <= stop : c.high >= stop) { exitIdx = i; exitPts = dir * (stop - entry); result = "LOSS"; break; }
      if (dir === 1 ? c.high >= target : c.low <= target) { exitIdx = i; exitPts = dir * (target - entry); result = "WIN"; break; }
    }
    pts += exitPts; trades++;
    if (result === "WIN") wins++;
    busyUntil = exitIdx;
  }
  return { pts, trades, wins };
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const results = new Map<string, { pts: number; trades: number; wins: number }>();
  for (const n of Object.keys(CUTOFFS)) results.set(n, { pts: 0, trades: 0, wins: 0 });

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchRange(index.instrumentToken, "15minute", new Date(Date.now() - (daysBack + 45) * 86400e3), new Date(), false);
    const all = completedCandles(raw.map(toCandle), 15, new Date());
    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    const dayList = [...byDay.keys()].sort();

    for (let di = 30; di < dayList.length; di++) {
      const candles = byDay.get(dayList[di]!)!;
      if (candles.length < 15) continue;
      const dayStart = Date.parse(candles[0]!.timestamp);
      const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const base = Math.min(150, priorAll.length);
      const full = [...priorAll.slice(-base), ...candles];

      // collect confirmed signals once per day
      const sigs: { j: number; action: Action; endMin: number }[] = [];
      for (let j = 1; j < candles.length - 1; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
        const idx = base + j;
        if (idx < 60) continue;
        const action = swingConfirmed(full, idx, atr14);
        if (!action) continue;
        sigs.push({ j, action, endMin: endMinutes(end) });
      }

      for (const [name, cutoff] of Object.entries(CUTOFFS)) {
        const filtered = cutoff == null ? sigs : sigs.filter((s) => s.endMin <= cutoff);
        const res = simulateSeq(candles, filtered.map((s) => ({ idx: s.j, action: s.action })), atr14);
        const r = results.get(name)!;
        r.pts += res.pts; r.trades += res.trades; r.wins += res.wins;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Cutoff".padEnd(26)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Total pts".padStart(10)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(64));
  for (const [name, r] of [...results.entries()].sort((a, b) => b[1].pts - a[1].pts)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(26)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(10)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
