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
type Filter = (ctx: { s: Candle[]; i: number; atr14: number; action: Action; end: Date }) => boolean;

const baseBreak = (s: Candle[], i: number, atr14: number): Action => {
  if (i < 10) return null;
  const prior = s.slice(i - 8, i);
  const runHi = Math.max(...prior.map((c) => c.high));
  const runLo = Math.min(...prior.map((c) => c.low));
  const cur = s[i]!.close, prev = s[i - 1]!.close;
  if (s[i]!.high - s[i]!.low < 0.8 * atr14) return null;
  if (prev <= runHi && cur > runHi) return "BUY_CALL";
  if (prev >= runLo && cur < runLo) return "BUY_PUT";
  return null;
};

const filters: Record<string, Filter> = {
  "base (no filter)": () => true,
  "skip before 10:00": ({ end }) => {
    const t = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = t.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0) >= 10 * 60;
  },
  "skip before 10:30": ({ end }) => {
    const t = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = t.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0) >= 10 * 60 + 30;
  },
  "break margin 0.1ATR": ({ s, i, atr14, action }) => {
    if (i < 10 || !action) return false;
    const prior = s.slice(i - 8, i);
    const level = action === "BUY_CALL" ? Math.max(...prior.map((c) => c.high)) : Math.min(...prior.map((c) => c.low));
    return Math.abs(s[i]!.close - level) >= 0.1 * atr14;
  },
  "strong close (body>50%, near extreme)": ({ s, i, action }) => {
    if (!action) return false;
    const c = s[i]!;
    const range = c.high - c.low;
    if (range <= 0) return false;
    const body = Math.abs(c.close - c.open);
    if (body < 0.5 * range) return false;
    // close in the extreme 25% of the candle in signal direction
    const pos = (c.close - c.low) / range;
    return action === "BUY_CALL" ? pos >= 0.75 : pos <= 0.25;
  },
  "ST direction agree": ({ s, i, action }) => {
    if (!action) return false;
    const st = supertrend(s.slice(0, i + 1), 14, 3);
    if (!st) return false;
    return (action === "BUY_CALL") === (st === "BULLISH");
  },
  "prior-day extreme break": ({ s, i, action }) => {
    // break must also clear prior day's high (call) / low (put) — bigger level
    if (!action || i < 20) return false;
    // find yesterday's candles in s: walk back to previous day boundary
    // approximate: use candles from i-25..i-1 as "prior day" proxy is unreliable;
    // instead require the 8-candle level to be beyond the 20-candle extreme
    const prior20 = s.slice(i - 20, i);
    const hi20 = Math.max(...prior20.map((c) => c.high));
    const lo20 = Math.min(...prior20.map((c) => c.low));
    const cur = s[i]!.close;
    return action === "BUY_CALL" ? cur > hi20 : cur < lo20;
  },
  "margin + strong close": ({ s, i, atr14, action }) => {
    if (!action || i < 10) return false;
    const prior = s.slice(i - 8, i);
    const level = action === "BUY_CALL" ? Math.max(...prior.map((c) => c.high)) : Math.min(...prior.map((c) => c.low));
    if (Math.abs(s[i]!.close - level) < 0.1 * atr14) return false;
    const c = s[i]!;
    const range = c.high - c.low;
    if (range <= 0) return false;
    const body = Math.abs(c.close - c.open);
    if (body < 0.5 * range) return false;
    const pos = (c.close - c.low) / range;
    return action === "BUY_CALL" ? pos >= 0.75 : pos <= 0.25;
  },
  "time + ST agree": ({ s, i, action, end }) => {
    if (!action) return false;
    const t = end.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = t.split(":").map(Number);
    if ((h ?? 0) * 60 + (m ?? 0) < 10 * 60) return false;
    const st = supertrend(s.slice(0, i + 1), 14, 3);
    if (!st) return false;
    return (action === "BUY_CALL") === (st === "BULLISH");
  },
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
  for (const n of Object.keys(filters)) results.set(n, { pts: 0, trades: 0, wins: 0 });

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

      for (const [name, filt] of Object.entries(filters)) {
        const signals: { idx: number; action: Action }[] = [];
        for (let j = 1; j < candles.length - 1; j++) {
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          if (idx < 60) continue;
          const action = baseBreak(full, idx, atr14);
          if (!action) continue;
          if (!filt({ s: full, i: idx, atr14, action, end })) continue;
          signals.push({ idx: j, action });
        }
        const res = simulateSeq(candles, signals, atr14);
        const r = results.get(name)!;
        r.pts += res.pts; r.trades += res.trades; r.wins += res.wins;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Filter".padEnd(34)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Total pts".padStart(10)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(70));
  for (const [name, r] of [...results.entries()].sort((a, b) => b[1].pts - a[1].pts)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${name.padEnd(34)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(10)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
