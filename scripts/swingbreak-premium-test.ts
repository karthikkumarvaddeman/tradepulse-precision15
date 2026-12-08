import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Premium model: option premium move ≈ index pts × DELTA. Costs per lot round-trip.
const DELTA = 0.5;
const LOT: Record<string, number> = { NIFTY: 75, SENSEX: 20 };
const COST_PER_LOT = Number(process.argv[3] ?? 100); // ₹ per lot round-trip (brokerage+STT+spread est.)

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

function swingBreak(s: Candle[], i: number, atr14: number): Action {
  if (i < 10) return null;
  const prior = s.slice(i - 8, i);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = s[i]!.close, prev = s[i - 1]!.close;
  if (s[i]!.high - s[i]!.low < 0.8 * atr14) return null;
  if (prev <= runHi && cur > runHi) return "BUY_CALL";
  if (prev >= runLo && cur < runLo) return "BUY_PUT";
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

function momentum(s: Candle[], i: number, atr14: number): Action {
  if (i < 1) return null;
  const c = s[i]!;
  if (c.high - c.low < 1.5 * atr14) return null;
  const body = c.close - c.open;
  if (body > 0.6 * (c.high - c.low)) return "BUY_CALL";
  if (body < -0.6 * (c.high - c.low)) return "BUY_PUT";
  return null;
}

function stDirAt(s: Candle[], i: number): "BULLISH" | "BEARISH" | null {
  return supertrend(s.slice(0, i + 1), 14, 3);
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const detectors: Record<string, (s: Candle[], i: number, atr14: number) => Action> = {
    "swing break N=8": swingBreak,
    "swing+momentum": (s, i, atr14) => {
      const a = swingBreak(s, i, atr14);
      const b = momentum(s, i, atr14);
      return a && a === b ? a : null;
    },
    "swing+ST agree": (s, i, atr14) => {
      const a = swingBreak(s, i, atr14);
      if (!a) return null;
      const st = stDirAt(s, i);
      if (!st) return null;
      return (a === "BUY_CALL") === (st === "BULLISH") ? a : null;
    },
    "swing vs VWAP": (s, i, atr14) => {
      const a = swingBreak(s, i, atr14);
      if (!a) return null;
      // session VWAP proxy: typical-price*volume over last ~25 candles up to i
      const pool = s.slice(Math.max(0, i - 24), i + 1);
      let pv = 0, vv = 0;
      for (const c of pool) {
        const tp = (c.high + c.low + c.close) / 3;
        pv += tp * (c.volume ?? 0); vv += c.volume ?? 0;
      }
      if (vv <= 0) return null;
      const vwap = pv / vv;
      const px = s[i]!.close;
      return (a === "BUY_CALL") === (px > vwap) ? a : null;
    },
    "ST14x3 flip": (s, i, atr14) => {
      if (i < 1) return null;
      const now = supertrend(s.slice(0, i + 1), 14, 3);
      const prev = supertrend(s.slice(0, i), 14, 3);
      if (!now || !prev || now === prev) return null;
      const c = s[i]!;
      if (c.high - c.low < 0.8 * atr14) return null;
      return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
    },
    // hybrid: swing break only if it agrees with ST direction OR ST flat-neutral? test raw for now
  };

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
    const lot = LOT[symbol]!;

    for (const [name, det] of Object.entries(detectors)) {
      let pts = 0, trades = 0, wins = 0;
      for (let di = 30; di < dayList.length; di++) {
        const candles = byDay.get(dayList[di]!)!;
        if (candles.length < 15) continue;
        const dayStart = Date.parse(candles[0]!.timestamp);
        const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
        const atr14 = atr(priorAll.slice(-60)) ?? 0;
        if (!(atr14 > 0)) continue;
        const base = Math.min(150, priorAll.length);
        const full = [...priorAll.slice(-base), ...candles];
        const signals: { idx: number; action: Action }[] = [];
        for (let j = 1; j < candles.length - 1; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          if (idx < 60) continue;
          signals.push({ idx: j, action: det(full, idx, atr14) });
        }
        const res = simulateSeq(candles, signals, atr14);
        pts += res.pts; trades += res.trades; wins += res.wins;
      }
      // premium ₹ estimate: pts × delta × lot, minus costs
      const grossInr = pts * DELTA * lot;
      const costsInr = trades * COST_PER_LOT;
      const netInr = grossInr - costsInr;
      const wr = trades ? ((wins / trades) * 100).toFixed(1) : "0.0";
      console.log(`${symbol.padEnd(7)} ${name.padEnd(16)} trades=${String(trades).padStart(4)} win%=${wr.padStart(5)} pts=${Math.round(pts).toString().padStart(7)} gross₹=${Math.round(grossInr).toString().padStart(9)} costs₹=${Math.round(costsInr).toString().padStart(8)} NET₹=${Math.round(netInr).toString().padStart(9)} (₹${(netInr / Math.max(trades, 1)).toFixed(0)}/trade)`);
    }
  }
  console.log(`\nCost assumption: ₹${COST_PER_LOT}/lot round-trip | delta=${DELTA} | NOTE: theta NOT modeled (hurts options, helps nothing)`);
}

main().catch(console.error);
