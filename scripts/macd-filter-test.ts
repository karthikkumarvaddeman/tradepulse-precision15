import { env } from "../src/config/env.js";
import { getInstruments, resolveFuturesInstrument, resolveIndexInstrument, type Instrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { adx, atr, macd } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const FUT_EX: Record<string, string> = { NIFTY: "NFO", SENSEX: "BFO" };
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
type Ctx = { full: Candle[]; idx: number; atr14: number; action: Action; dayAtr: number; vwap?: number | null };
type Filter = (ctx: Ctx) => boolean;

function macdStd(full: Candle[], idx: number): Action {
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

const filters: Record<string, Filter> = {
  "base (no filter)": () => true,
  "+ candle range >=0.8xATR": ({ full, idx, dayAtr }) => {
    const c = full[idx]!;
    return dayAtr > 0 && (c.high - c.low) >= 0.8 * dayAtr;
  },
  "+ ADX >= 20": ({ full, idx, action }) => {
    const a = adx(full.slice(0, idx + 1), 14);
    if (!a || a.adx < 20) return false;
    return action === "BUY_CALL" ? a.plusDi >= a.minusDi : a.minusDi >= a.plusDi;
  },
  "+ ADX >= 25": ({ full, idx, action }) => {
    const a = adx(full.slice(0, idx + 1), 14);
    if (!a || a.adx < 25) return false;
    return action === "BUY_CALL" ? a.plusDi >= a.minusDi : a.minusDi >= a.plusDi;
  },
  "+ range + ADX>=20": ({ full, idx, action, dayAtr }) => {
    const c = full[idx]!;
    if (!(dayAtr > 0 && (c.high - c.low) >= 0.8 * dayAtr)) return false;
    const a = adx(full.slice(0, idx + 1), 14);
    if (!a || a.adx < 20) return false;
    return action === "BUY_CALL" ? a.plusDi >= a.minusDi : a.minusDi >= a.plusDi;
  },
  "+ VWAP agree (futures)": ({ full, idx, action, vwap }) => {
    if (vwap == null) return false;
    const close = full[idx]!.close;
    return action === "BUY_CALL" ? close > vwap : close < vwap;
  },
};

function simulateSeq(candles: Candle[], signals: { j: number; action: Action }[], atr14: number) {
  let pts = 0, trades = 0, wins = 0;
  let busyUntil = -1;
  for (const sig of signals) {
    if (!sig.action || sig.j <= busyUntil) continue;
    const entryIdx = sig.j + 1;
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

// cumulative session VWAP per timestamp for futures candles of one day
function dayVwapMap(futDay: Candle[]): Map<string, number> {
  const map = new Map<string, number>();
  let pv = 0, vol = 0;
  for (const c of futDay) {
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * c.volume; vol += c.volume;
    map.set(c.timestamp, vol > 0 ? pv / vol : NaN);
  }
  return map;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const results = new Map<string, { pts: number; trades: number; wins: number }>();
  for (const n of Object.keys(filters)) results.set(n, { pts: 0, trades: 0, wins: 0 });

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const [spotMaster, futMaster] = await Promise.all([getInstruments(creds, ex), getInstruments(creds, FUT_EX[symbol]!)]);
    const index = resolveIndexInstrument(spotMaster, symbol);
    const fut = resolveFuturesInstrument(futMaster, symbol, new Date());
    const from = new Date(Date.now() - (daysBack + 45) * 86400e3);
    const [rawSpot, rawFut] = await Promise.all([
      fetchRange(index.instrumentToken, "15minute", from, new Date(), false),
      fetchRange(fut.instrumentToken, "15minute", from, new Date(), true),
    ]);
    const all = completedCandles(rawSpot.map(toCandle), 15, new Date());
    const futCandles = completedCandles(rawFut.map(toCandle), 15, new Date());
    const futByDay = new Map<string, Candle[]>();
    for (const c of futCandles) {
      const k = dayKey(candleEnd(c));
      (futByDay.get(k) ?? futByDay.set(k, []).get(k)!).push(c);
    }
    const vwapByDay = new Map<string, Map<string, number>>();
    for (const [k, arr] of futByDay) vwapByDay.set(k, dayVwapMap(arr));

    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    const dayList = [...byDay.keys()].sort();

    for (let di = 30; di < dayList.length; di++) {
      const dk = dayList[di]!;
      const candles = byDay.get(dk)!;
      if (candles.length < 15) continue;
      const dayStart = Date.parse(candles[0]!.timestamp);
      const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const base = Math.min(150, priorAll.length);
      const full = [...priorAll.slice(-base), ...candles];
      const dayAtr = atr(full.slice(Math.max(0, base - 60), base)) ?? atr14;
      const vwapMap = vwapByDay.get(dk);

      for (const [name, filt] of Object.entries(filters)) {
        const signals: { j: number; action: Action }[] = [];
        for (let j = 1; j < candles.length - 1; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          if (idx < 60) continue;
          const action = macdStd(full, idx);
          if (!action) continue;
          const vwap = vwapMap?.get(c.timestamp) ?? null;
          if (!filt({ full, idx, atr14, action, dayAtr, vwap: Number.isFinite(vwap as number) ? vwap : null })) continue;
          signals.push({ j, action });
        }
        const res = simulateSeq(candles, signals, atr14);
        const r = results.get(name)!;
        r.pts += res.pts; r.trades += res.trades; r.wins += res.wins;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Filter".padEnd(30)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Total pts".padStart(10)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(68));
  for (const [name, r] of [...results.entries()].sort((a, b) => b[1].pts - a[1].pts)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(30)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(10)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
