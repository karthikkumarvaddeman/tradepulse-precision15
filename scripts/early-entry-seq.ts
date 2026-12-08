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

/** Returns {action, exitIdx} simulating one-position-at-a-time sequential trading. */
function simulateSeq(
  candles: Candle[], signals: { idx: number; action: Action }[], atr14: number,
): { pnl: number; trades: number; wins: number } {
  let pnl = 0, trades = 0, wins = 0;
  let busyUntil = -1; // candle index until which we're in a trade
  for (const sig of signals) {
    if (!sig.action || sig.idx <= busyUntil) continue;
    const entryIdx = sig.idx + 1;
    if (entryIdx >= candles.length) break;
    const entry = candles[entryIdx]!.open;
    const dir = sig.action === "BUY_CALL" ? 1 : -1;
    const stopDist = 1.5 * atr14;
    const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
    let exitIdx = candles.length - 1;
    let exitPnl = dir * (candles.at(-1)!.close - entry);
    let result: "WIN" | "LOSS" | "EOD" = "EOD";
    for (let i = entryIdx; i < candles.length; i++) {
      const c = candles[i]!;
      if (dir === 1 ? c.low <= stop : c.high >= stop) { exitIdx = i; exitPnl = dir * (stop - entry); result = "LOSS"; break; }
      if (dir === 1 ? c.high >= target : c.low <= target) { exitIdx = i; exitPnl = dir * (target - entry); result = "WIN"; break; }
    }
    pnl += exitPnl; trades++;
    if (result === "WIN") wins++;
    busyUntil = exitIdx;
  }
  return { pnl, trades, wins };
}

// Leading detectors (same as before, minus MACD which was sparse)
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
function momentum(s: Candle[], i: number, atr14: number): Action {
  if (i < 1) return null;
  const c = s[i]!;
  if (c.high - c.low < 1.5 * atr14) return null;
  const body = c.close - c.open;
  if (body > 0.6 * (c.high - c.low)) return "BUY_CALL";
  if (body < -0.6 * (c.high - c.low)) return "BUY_PUT";
  return null;
}
function swingAndMomentum(s: Candle[], i: number, atr14: number): Action {
  const a = swingBreak(s, i, atr14);
  const b = momentum(s, i, atr14);
  return a && a === b ? a : null;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const detectors: Record<string, (s: Candle[], i: number, atr14: number) => Action> = {
    "swing break N=8": swingBreak,
    "momentum 1.5ATR": momentum,
    "swing+momentum": swingAndMomentum,
    "ST14x3 flip": (s, i, atr14) => {
      if (i < 1) return null;
      const now = supertrend(s.slice(0, i + 1), 14, 3);
      const prev = supertrend(s.slice(0, i), 14, 3);
      if (!now || !prev || now === prev) return null;
      const c = s[i]!;
      if (c.high - c.low < 0.8 * atr14) return null;
      return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
    },
  };
  const results = new Map<string, { pnl: number; trades: number; wins: number }>();
  for (const n of Object.keys(detectors)) results.set(n, { pnl: 0, trades: 0, wins: 0 });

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

      for (const [name, det] of Object.entries(detectors)) {
        const signals: { idx: number; action: Action }[] = [];
        for (let j = 1; j < candles.length - 1; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          if (idx < 60) continue;
          signals.push({ idx: j, action: det(full, idx, atr14) });
        }
        const r = results.get(name)!;
        const res = simulateSeq(candles, signals, atr14);
        r.pnl += res.pnl; r.trades += res.trades; r.wins += res.wins;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Signal (1 pos at a time)".padEnd(30)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"P&L".padStart(9)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(66));
  for (const [name, r] of [...results.entries()].sort((a, b) => b[1].pnl - a[1].pnl)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pnl / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(30)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pnl)).padStart(9)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
