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

interface Sig { j: number; action: Action }

function simulateSeq(candles: Candle[], signals: Sig[], atr14: number) {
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

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const overlapWindow = Number(process.argv[3] ?? 2); // candles either side
  const stats = {
    macdTotal: 0, sameCandle: 0, nearCandle: 0, unique: 0,
    uniquePts: 0, uniqueTrades: 0, uniqueWins: 0,
    sharedPts: 0, sharedTrades: 0, sharedWins: 0,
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

      const stSigs: number[] = [];
      const swSigs: number[] = [];
      const macdSigs: Sig[] = [];

      for (let j = 1; j < candles.length - 1; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
        const idx = base + j;
        if (idx < 60) continue;
        const flip = supertrendFlipAt(full, idx);
        if (flip && dayAtr > 0 && (full[idx]!.high - full[idx]!.low) >= 0.8 * dayAtr) stSigs.push(j);
        const sw = swingBreak8Confirmed(full, idx, atr14);
        if (sw) swSigs.push(j);
        const m = macdCross(full, idx);
        if (m) macdSigs.push({ j, action: m });
      }

      const near = (arr: number[], j: number) => arr.some((x) => Math.abs(x - j) <= overlapWindow);
      const uniq: Sig[] = [];
      const shared: Sig[] = [];
      for (const s of macdSigs) {
        stats.macdTotal++;
        const isSame = stSigs.includes(s.j) || swSigs.includes(s.j);
        const isNear = near(stSigs, s.j) || near(swSigs, s.j);
        if (isSame) { stats.sameCandle++; shared.push(s); }
        else if (isNear) { stats.nearCandle++; shared.push(s); }
        else { stats.unique++; uniq.push(s); }
      }
      const ru = simulateSeq(candles, uniq, atr14);
      const rs = simulateSeq(candles, shared, atr14);
      stats.uniquePts += ru.pts; stats.uniqueTrades += ru.trades; stats.uniqueWins += ru.wins;
      stats.sharedPts += rs.pts; stats.sharedTrades += rs.trades; stats.sharedWins += rs.wins;
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n=== MACD-26v15 overlap vs ST+SWING8 (±${overlapWindow} candles) ===`);
  console.log(`Total MACD signals:        ${stats.macdTotal}`);
  console.log(`Same candle as ST/swing:   ${stats.sameCandle} (${((stats.sameCandle / stats.macdTotal) * 100).toFixed(1)}%)`);
  console.log(`Near (±${overlapWindow}):        ${stats.nearCandle} (${((stats.nearCandle / stats.macdTotal) * 100).toFixed(1)}%)`);
  console.log(`Unique (no ST/swing near): ${stats.unique} (${((stats.unique / stats.macdTotal) * 100).toFixed(1)}%)`);
  console.log(`\n--- P&L split (sequential sim each group independently) ---`);
  console.log(`Shared-with-engines: ${stats.sharedTrades} trades, ${stats.sharedWins}W, ${Math.round(stats.sharedPts)} pts (${stats.sharedTrades ? (stats.sharedPts / stats.sharedTrades).toFixed(1) : 0}/trade)`);
  console.log(`Unique-only:         ${stats.uniqueTrades} trades, ${stats.uniqueWins}W, ${Math.round(stats.uniquePts)} pts (${stats.uniqueTrades ? (stats.uniquePts / stats.uniqueTrades).toFixed(1) : 0}/trade)`);
}

main().catch(console.error);
