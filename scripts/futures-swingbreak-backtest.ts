import { env } from "../src/config/env.js";
import { getInstruments, resolveFuturesInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles, istDateKey } from "../src/application/marketClock.js";
import { swingBreak8 } from "../src/strategy/altStrategies.js";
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
  const daysBack = Number(process.argv[2] ?? 400);
  const LOT: Record<string, number> = { NIFTY: 75, SENSEX: 20 };
  const COST = 50; // ₹/lot round-trip futures (brokerage+STT+txn, tight spread)

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const futEx = symbol === "NIFTY" ? "NFO" : "BFO";
    const master = await getInstruments(creds, futEx);
    const fut = resolveFuturesInstrument(master, symbol, new Date());
    console.log(`${symbol}: ${fut.tradingsymbol} exp ${fut.expiry}`);
    const raw = await fetchRange(fut.instrumentToken, "15minute", new Date(Date.now() - daysBack * 86400e3), new Date(), true);
    const all = completedCandles(raw.map(toCandle), 15, new Date());
    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    const dayList = [...byDay.keys()].sort();
    console.log(`  ${all.length} candles across ${dayList.length} days (${dayList[0]} → ${dayList.at(-1)})`);

    const detectors: Record<string, (s: Candle[], i: number, a: number) => Action> = {
      "swing break N=8": swingBreak8,
      "ST14x3 flip": (s, i, a) => {
        if (i < 1) return null;
        const now = supertrend(s.slice(0, i + 1), 14, 3);
        const prev = supertrend(s.slice(0, i), 14, 3);
        if (!now || !prev || now === prev) return null;
        const c = s[i]!;
        if (c.high - c.low < 0.8 * a) return null;
        return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
      },
      "BB20x1.5": (s, i) => {
        if (i < 21) return null;
        const closes = s.slice(0, i + 1).map((c) => c.close);
        const prevCloses = s.slice(0, i).map((c) => c.close);
        // inline bollinger
        const bb = (arr: number[]) => {
          const w = arr.slice(-20); if (w.length < 20) return null;
          const mid = w.reduce((x, y) => x + y, 0) / 20;
          const sd = Math.sqrt(w.reduce((x, y) => x + (y - mid) ** 2, 0) / 20);
          return { upper: mid + 1.5 * sd, lower: mid - 1.5 * sd };
        };
        const n = bb(closes), p = bb(prevCloses);
        if (!n || !p) return null;
        const cur = s[i]!.close, prev = s[i - 1]!.close;
        if (prev <= p.upper && cur > n.upper) return "BUY_CALL";
        if (prev >= p.lower && cur < n.lower) return "BUY_PUT";
        return null;
      },
      "ST+BB+swing (live chain)": (s, i, a) => {
        const st = detectors["ST14x3 flip"]!(s, i, a);
        if (st) return st;
        const bb = detectors["BB20x1.5"]!(s, i);
        if (bb) return bb;
        return swingBreak8(s, i, a);
      },
    };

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
      const lot = LOT[symbol]!;
      const grossInr = pts * lot;
      const netInr = grossInr - trades * COST;
      const wr = trades ? ((wins / trades) * 100).toFixed(1) : "0.0";
      console.log(`  ${name.padEnd(24)} trades=${String(trades).padStart(4)} win%=${wr.padStart(5)} pts=${String(Math.round(pts)).padStart(8)} gross₹=${String(Math.round(grossInr)).padStart(10)} NET₹=${String(Math.round(netInr)).padStart(10)}`);
    }
  }
  console.log(`\nCost: ₹${COST}/lot RT | 1 position at a time | entry window 9:45-15:15`);
}

main().catch(console.error);
