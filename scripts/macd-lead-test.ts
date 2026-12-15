import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, macd } from "../src/indicators/indicators.js";
import { supertrendFlipAt, swingBreak8Confirmed } from "../src/strategy/altStrategies.js";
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

const VARIANT = process.argv[3] ?? "26v15";

function macdCross(full: Candle[], idx: number): Action {
  if (VARIANT === "std") {
    // standard MACD(12,26,9): MACD line vs its 9-EMA signal line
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

interface Sig { j: number; action: Action }

// simulate one trade entered at candle j (entry next candle open), returns pts
function tradePts(candles: Candle[], j: number, action: Action, atr14: number): number {
  const entryIdx = j + 1;
  if (entryIdx >= candles.length) return 0;
  const entry = candles[entryIdx]!.open;
  const dir = action === "BUY_CALL" ? 1 : -1;
  const stopDist = 1.5 * atr14;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let i = entryIdx; i < candles.length; i++) {
    const c = candles[i]!;
    if (dir === 1 ? c.low <= stop : c.high >= stop) return dir * (stop - entry);
    if (dir === 1 ? c.high >= target : c.low <= target) return dir * (target - entry);
  }
  return dir * (candles.at(-1)!.close - entry);
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  // offset = macdJ - engineJ  (negative => MACD fired BEFORE the engine)
  const offsets = new Map<number, number>();
  let paired = 0, macdBefore = 0, macdAfter = 0, sameCandle = 0, noPair = 0;
  const leadBuckets = { "-4..-3": 0, "-2..-1": 0, "0": 0, "1..2": 0, "3..4": 0 } as Record<string, number>;
  // P&L: MACD entry vs engine entry on the SAME underlying move (paired events)
  let macdPts = 0, enginePts = 0, pairCount = 0;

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
      const dayAtr = atr(full.slice(Math.max(0, base - 60), base)) ?? atr14;

      const engineSigs: Sig[] = [];
      const macdSigs: Sig[] = [];
      for (let j = 1; j < candles.length - 1; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
        const idx = base + j;
        if (idx < 60) continue;
        const flip = supertrendFlipAt(full, idx);
        if (flip && dayAtr > 0 && (full[idx]!.high - full[idx]!.low) >= 0.8 * dayAtr) engineSigs.push({ j, action: flip });
        const sw = swingBreak8Confirmed(full, idx, atr14);
        if (sw) engineSigs.push({ j, action: sw });
        const m = macdCross(full, idx);
        if (m) macdSigs.push({ j, action: m });
      }
      if (!engineSigs.length || !macdSigs.length) continue;

      // for each engine signal, find nearest MACD signal within +-4 candles (same direction preferred)
      for (const e of engineSigs) {
        let best: Sig | null = null;
        let bestDist = 99;
        for (const m of macdSigs) {
          if (m.action !== e.action) continue;
          const d = Math.abs(m.j - e.j);
          if (d <= 4 && d < bestDist) { best = m; bestDist = d; }
        }
        if (!best) { noPair++; continue; }
        paired++;
        const off = best.j - e.j;
        offsets.set(off, (offsets.get(off) ?? 0) + 1);
        if (off < 0) macdBefore++; else if (off > 0) macdAfter++; else sameCandle++;
        if (off <= -3 && off >= -4) leadBuckets["-4..-3"]++;
        else if (off <= -1 && off >= -2) leadBuckets["-2..-1"]++;
        else if (off === 0) leadBuckets["0"]++;
        else if (off >= 1 && off <= 2) leadBuckets["1..2"]++;
        else if (off >= 3 && off <= 4) leadBuckets["3..4"]++;
        // compare entry P&L: MACD entry vs engine entry on this move
        const mp = tradePts(candles, best.j, best.action, atr14);
        const ep = tradePts(candles, e.j, e.action, atr14);
        macdPts += mp; enginePts += ep; pairCount++;
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n=== Does MACD (${VARIANT}) LEAD ST/swing8? (same-direction pairs within ±4 candles) ===`);
  console.log(`Paired events: ${paired} | no nearby MACD: ${noPair}`);
  console.log(`MACD BEFORE engine: ${macdBefore} | same candle: ${sameCandle} | MACD AFTER: ${macdAfter}`);
  console.log(`\nOffset histogram (macdJ - engineJ; negative = MACD earlier):`);
  for (const [k, v] of [...offsets.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  ${k > 0 ? "+" : ""}${k}: ${v}`);
  }
  console.log(`\nBuckets: ${JSON.stringify(leadBuckets)}`);
  console.log(`\nEntry P&L on paired moves (${pairCount} pairs):`);
  console.log(`  MACD entry:  ${Math.round(macdPts)} pts (${(macdPts / pairCount).toFixed(1)}/trade)`);
  console.log(`  Engine entry:${Math.round(enginePts)} pts (${(enginePts / pairCount).toFixed(1)}/trade)`);
  console.log(`  MACD advantage: ${Math.round(macdPts - enginePts)} pts total`);
}

main().catch(console.error);
