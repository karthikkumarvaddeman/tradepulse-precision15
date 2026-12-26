import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const TF_MIN = 3;
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchChunk(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  for (let a = 0; a < 6; a++) {
    try { return await fetchHistoricalCandles(creds, token, "3minute", from, to, false, TZ); }
    catch (e) { if ((e as { status?: number }).status !== 429 || a === 5) throw e; await sleep(5000 * (a + 1)); }
  }
  return [];
}
async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 3 * 86400e3) {
    const e = new Date(Math.min(s + 3 * 86400e3, to.getTime()));
    for (const c of await fetchChunk(token, new Date(s), e)) {
      if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

const endT = (c: Candle) => new Date(Date.parse(c.timestamp) + TF_MIN * 60_000);

function bucket15Key(t: Date): string {
  const p = new Date(t.toLocaleString("en-US", { timeZone: TZ }));
  const mins = p.getHours() * 60 + p.getMinutes();
  const b = Math.floor(mins / 15) * 15;
  return `${dayKey(t)}|${String(Math.floor(b / 60)).padStart(2, "0")}:${String(b % 60).padStart(2, "0")}`;
}
function resample15(m: Candle[]): Candle[] {
  const groups = new Map<string, Candle[]>();
  for (const c of m) {
    const k = bucket15Key(endT(c));
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const out: Candle[] = [];
  for (const arr of groups.values()) {
    arr.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    out.push({ timestamp: arr[0]!.timestamp, open: arr[0]!.open, high: Math.max(...arr.map((x) => x.high)), low: Math.min(...arr.map((x) => x.low)), close: arr.at(-1)!.close, volume: arr.reduce((a, x) => a + (x.volume ?? 0), 0), complete: true });
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

type Action = "BUY_CALL" | "BUY_PUT" | null;
interface Gates {
  marginAtr?: number;      // require close beyond level + margin*ATR
  bodyMin?: number;        // candle body >= bodyMin * range
  closePosMin?: number;    // close position in range >= this for CALL (<= 1-this for PUT)
  confirm2?: boolean;      // require prev candle also beyond level (enter on 2nd)
  volMin?: number;         // volume >= volMin * avg20 volume
  emaTrend?: boolean;      // CALL only if close > EMA50(15m), PUT only if < 
}

function simulate(mDay: Candle[], s15: Candle[], bucketOf: (c: Candle) => number, atr14: number, g: Gates): { pts: number; trades: number; wins: number; skipped: number } {
  const res = { pts: 0, trades: 0, wins: 0, skipped: 0 };
  const stopDist = 1.5 * atr14;
  // EMA50 on 15m closes for trend gate
  const closes15 = s15.map((c) => c.close);
  const ema50: (number | null)[] = new Array(s15.length).fill(null);
  {
    const k = 2 / 51; let e: number | null = null, n = 0;
    for (let i = 0; i < closes15.length; i++) {
      if (e === null) { n++; if (n === 50) { e = closes15.slice(0, 50).reduce((a, b) => a + b, 0) / 50; ema50[i] = e; } continue; }
      e = closes15[i]! * k + e * (1 - k); ema50[i] = e;
    }
  }
  let busyUntil = -1;
  let pos: { dir: number; entry: number; stop: number; target: number } | null = null;

  for (let i = 0; i < mDay.length; i++) {
    const c = mDay[i]!;
    if (pos) {
      const hitSl = pos.dir === 1 ? c.low <= pos.stop : c.high >= pos.stop;
      const hitTg = pos.dir === 1 ? c.high >= pos.target : c.low <= pos.target;
      if (hitSl || hitTg) {
        const exit = hitSl ? pos.stop : pos.target;
        res.pts += pos.dir * (exit - pos.entry);
        res.trades++; if (!hitSl) res.wins++;
        pos = null; busyUntil = i;
      }
      continue;
    }
    if (i <= busyUntil) continue;
    const end = endT(c);
    if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
    const b = bucketOf(c);
    if (b < 9) continue;
    const prior = s15.slice(b - 8, b);
    if (prior.length < 8) continue;
    const runHi = Math.max(...prior.map((x) => x.high));
    const runLo = Math.min(...prior.map((x) => x.low));
    const close = c.close;
    const margin = (g.marginAtr ?? 0) * atr14;
    let action: Action = null;
    if (close > runHi + margin) action = "BUY_CALL";
    else if (close < runLo - margin) action = "BUY_PUT";
    if (!action) continue;

    // ---- gates ----
    const range = c.high - c.low;
    if (g.bodyMin != null && range > 0) {
      const body = Math.abs(c.close - c.open);
      if (body < g.bodyMin * range) { res.skipped++; continue; }
    }
    if (g.closePosMin != null && range > 0) {
      const posN = (c.close - c.low) / range;
      if (action === "BUY_CALL" ? posN < g.closePosMin : posN > 1 - g.closePosMin) { res.skipped++; continue; }
    }
    if (g.confirm2) {
      const prev = mDay[i - 1];
      if (!prev) { res.skipped++; continue; }
      const prevBeyond = action === "BUY_CALL" ? prev.close > runHi + margin : prev.close < runLo - margin;
      if (!prevBeyond) { res.skipped++; continue; }
    }
    if (g.volMin != null) {
      const prevVols = mDay.slice(Math.max(0, i - 20), i).map((x) => x.volume ?? 0).filter((v) => v > 0);
      if (prevVols.length >= 10) {
        const avgV = prevVols.reduce((a, b) => a + b, 0) / prevVols.length;
        if ((c.volume ?? 0) < g.volMin * avgV) { res.skipped++; continue; }
      }
    }
    if (g.emaTrend) {
      const e50 = ema50[b];
      if (e50 != null) {
        if (action === "BUY_CALL" && close <= e50) { res.skipped++; continue; }
        if (action === "BUY_PUT" && close >= e50) { res.skipped++; continue; }
      }
    }

    const nxt = mDay[i + 1];
    if (!nxt) break;
    const dir = action === "BUY_CALL" ? 1 : -1;
    const entry = nxt.open;
    pos = { dir, entry, stop: entry - dir * stopDist, target: entry + dir * 1.5 * stopDist };
    busyUntil = i;
  }
  if (pos) {
    const last = mDay.at(-1)!;
    res.pts += pos.dir * (last.close - pos.entry);
    res.trades++;
  }
  return res;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 90);
  const GATE_SETS: [string, Gates][] = [
    ["raw (baseline)", {}],
    ["+0.1ATR margin", { marginAtr: 0.1 }],
    ["+body>=50% range", { bodyMin: 0.5 }],
    ["+close pos>=0.7", { closePosMin: 0.7 }],
    ["+2-candle confirm", { confirm2: true }],
    ["+vol>=1.2x avg20", { volMin: 1.2 }],
    ["+EMA50(15m) trend", { emaTrend: true }],
    ["+margin+body+vol", { marginAtr: 0.1, bodyMin: 0.5, volMin: 1.2 }],
    ["+margin+confirm2", { marginAtr: 0.1, confirm2: true }],
  ];
  const results: Record<string, { pts: number; trades: number; wins: number; skipped: number }> = {};
  for (const [n] of GATE_SETS) results[n] = { pts: 0, trades: 0, wins: 0, skipped: 0 };

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - daysBack * 86400e3);
    const [rawT, raw15] = await Promise.all([
      fetchRange(index.instrumentToken, from, now),
      fetchRange15(index.instrumentToken, new Date(now.getTime() - (daysBack + 20) * 86400e3), now),
    ]);
    const mAll = completedCandles(rawT.map(toCandle), TF_MIN, now);
    const all15 = completedCandles(raw15.map(toCandle), 15, now);
    console.log(`${symbol}: ${mAll.length} ${TF_MIN}m, ${all15.length} 15m candles`);

    const byDayT = new Map<string, Candle[]>();
    for (const c of mAll) { const k = dayKey(endT(c)); (byDayT.get(k) ?? byDayT.set(k, []).get(k)!).push(c); }
    const dayList = [...byDayT.keys()].sort();
    const bucketIdxOf = (c: Candle, dayStartIdx: number): number => {
      const tEnd = Date.parse(c.timestamp) + TF_MIN * 60_000;
      for (let i = dayStartIdx; i < all15.length; i++) {
        const s = all15[i]!;
        const sStart = Date.parse(s.timestamp);
        if (tEnd > sStart && tEnd <= sStart + 15 * 60_000) return i;
      }
      return -1;
    };

    for (const dk of dayList) {
      const mDay = byDayT.get(dk)!;
      if (mDay.length < 40) continue;
      const day15 = all15.filter((c) => dayKey(end15ish(c)) === dk);
      if (day15.length < 15) continue;
      const firstTs = day15[0]!.timestamp;
      const dayStartIdx = all15.findIndex((c) => c.timestamp === firstTs);
      if (dayStartIdx < 0) continue;
      const priorAll = all15.slice(0, dayStartIdx);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;
      const s15 = all15;
      for (const [name, g] of GATE_SETS) {
        const r = simulate(mDay, s15, (c) => bucketIdxOf(c, dayStartIdx), atr14, g);
        const t = results[name]!;
        t.pts += r.pts; t.trades += r.trades; t.wins += r.wins; t.skipped += r.skipped;
      }
    }
    await sleep(400);
  }

  console.log(`\n=== ${daysBack} days, NIFTY+SENSEX, ${TF_MIN}m trigger, index points ===`);
  console.log("variant".padEnd(24) + "trades".padStart(7) + "win%".padStart(7) + "pts".padStart(9) + "pts/tr".padStart(8) + "gated".padStart(7));
  console.log("-".repeat(62));
  for (const [name, r] of Object.entries(results)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(name.padEnd(24) + String(r.trades).padStart(7) + wr.padStart(7) + String(Math.round(r.pts)).padStart(9) + avg.padStart(8) + String(r.skipped).padStart(7));
  }
}

async function fetchRange15(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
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
const end15ish = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
main().catch(console.error);
