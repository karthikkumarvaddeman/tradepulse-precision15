import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, macd } from "../src/indicators/indicators.js";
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

// MACD-26 line vs MACD-15 line cross: fast=12 for both, slow differs.
// Cross up: m26 crosses above m15 -> BUY_CALL; cross down -> BUY_PUT.
function macdCross(full: Candle[], idx: number): Action {
  if (idx < 40) return null;
  const closes = full.slice(0, idx + 1).map((c) => c.close);
  const prevCloses = full.slice(0, idx).map((c) => c.close);
  const now26 = macd(closes, 12, 26, 9);
  const now15 = macd(closes, 12, 15, 9);
  const prev26 = macd(prevCloses, 12, 26, 9);
  const prev15 = macd(prevCloses, 12, 15, 9);
  if (!now26 || !now15 || !prev26 || !prev15) return null;
  const nowDiff = now26.macd - now15.macd;
  const prevDiff = prev26.macd - prev15.macd;
  if (prevDiff <= 0 && nowDiff > 0) return "BUY_CALL";
  if (prevDiff >= 0 && nowDiff < 0) return "BUY_PUT";
  return null;
}

// also test: MACD-26 vs its own signal line (standard cross) for comparison
function macdSignalCross(full: Candle[], idx: number): Action {
  if (idx < 40) return null;
  const closes = full.slice(0, idx + 1).map((c) => c.close);
  const prevCloses = full.slice(0, idx).map((c) => c.close);
  const now = macd(closes, 12, 26, 9);
  const prev = macd(prevCloses, 12, 26, 9);
  if (!now || !prev) return null;
  const nowDiff = now.macd - now.signal;
  const prevDiff = prev.macd - prev.signal;
  if (prevDiff <= 0 && nowDiff > 0) return "BUY_CALL";
  if (prevDiff >= 0 && nowDiff < 0) return "BUY_PUT";
  return null;
}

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
  const variants: Record<string, (full: Candle[], idx: number) => Action> = {
    "MACD-26 vs MACD-15 cross": macdCross,
    "MACD(12,26,9) signal cross": macdSignalCross,
  };
  const results = new Map<string, { pts: number; trades: number; wins: number }>();
  for (const n of Object.keys(variants)) results.set(n, { pts: 0, trades: 0, wins: 0 });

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

      for (const [name, fn] of Object.entries(variants)) {
        const signals: { idx: number; action: Action }[] = [];
        for (let j = 1; j < candles.length - 1; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          const action = fn(full, idx);
          if (action) signals.push({ idx: j, action });
        }
        const res = simulateSeq(candles, signals, atr14);
        const r = results.get(name)!;
        r.pts += res.pts; r.trades += res.trades; r.wins += res.wins;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Variant".padEnd(30)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Total pts".padStart(10)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(68));
  for (const [name, r] of [...results.entries()].sort((a, b) => b[1].pts - a[1].pts)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(30)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(10)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
