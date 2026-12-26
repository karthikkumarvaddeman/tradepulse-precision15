import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow, istDateKey } from "../src/application/marketClock.js";
import { atr } from "../src/indicators/indicators.js";
import { supertrendFlipAt, swingBreak8Confirmed, mom3Fire15m, squeezeFire15m, dayHiLoBreakout } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const endMin = (c: Candle) => { const e = new Date(Date.parse(c.timestamp) + 15 * 60_000); const hm = e.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }); const [h, m] = hm.split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };

const ENGINES = ["supertrend", "breakout", "swing8", "mom3", "kcbb"] as const;

function triggerAt(kind: string, all: Candle[], i: number, dayStartIdx: number, dayCandles: Candle[], dayAtr: number, symbol: string): "BUY_CALL" | "BUY_PUT" | null {
  const em = endMin(all[i]!);
  if (kind === "supertrend") return supertrendFlipAt(all, i);
  if (kind === "breakout") return dayHiLoBreakout(dayCandles, i - dayStartIdx);
  if (kind === "swing8") {
    if (symbol === "SENSEX" || em > 13 * 60 || !(dayAtr > 0)) return null;
    return swingBreak8Confirmed(all, i, dayAtr);
  }
  if (kind === "mom3") return mom3Fire15m(all, i);
  if (kind === "kcbb") return squeezeFire15m(all, i);
  return null;
}

function simulate(all: Candle[], entryIdx: number, dir: number, dayEnd: number, atr14: number) {
  const entry = all[entryIdx + 1]?.open ?? all[entryIdx]!.close;
  const stopDist = 1.5 * atr14;
  const stop = entry - dir * stopDist, tgt = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx + 1; j <= dayEnd && j < all.length; j++) {
    const c = all[j]!;
    if (dir === 1 ? c.low <= stop : c.high >= stop) return { pts: dir * (stop - entry), exit: "SL", j };
    if (dir === 1 ? c.high >= tgt : c.low <= tgt) return { pts: dir * (tgt - entry), exit: "T1", j };
  }
  const last = all[Math.min(dayEnd, all.length - 1)]!;
  return { pts: dir * (last.close - entry), exit: "EOD", j: Math.min(dayEnd, all.length - 1) };
}

const targetDate = process.argv[2] ?? istDateKey(new Date(), TZ);
const now = new Date();
const from = new Date(now.getTime() - 10 * 86400e3);

for (const symbol of ["NIFTY", "SENSEX"] as const) {
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, ex);
  const index = resolveIndexInstrument(master, symbol);
  const all = completedCandles((await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from, now, false, TZ)).map(toCandle), 15, now);
  const byDay = new Map<string, Candle[]>();
  for (const c of all) { const k = istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), TZ); (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c); }
  const dayCandles = byDay.get(targetDate) ?? [];
  if (!dayCandles.length) { console.log(`${symbol}: no candles for ${targetDate}`); continue; }
  const dayStartIdx = all.length - dayCandles.length;
  let dayEnd = dayStartIdx;
  while (dayEnd + 1 < all.length && istDateKey(new Date(Date.parse(all[dayEnd + 1]!.timestamp) + 15 * 60_000), TZ) === targetDate) dayEnd++;
  const dayAtr = atr(all.slice(Math.max(0, dayStartIdx - 60), dayStartIdx)) ?? 0;
  console.log(`\n=== ${symbol} ${targetDate} | ${dayCandles.length} candles | dayAtr=${dayAtr.toFixed(1)} | open=${dayCandles[0]!.open} close=${dayCandles.at(-1)!.close} ===`);
  // per-engine independent tracking (each engine max 2 trades/day like live caps are per-symbol shared, here per-engine for clarity)
  for (const eng of ENGINES) {
    let trades = 0, busyUntil = -1;
    for (let i = dayStartIdx + 5; i <= dayEnd && trades < 2; i++) {
      if (i <= busyUntil) continue;
      const em = endMin(all[i]!);
      if (!isWithinEntryWindow(new Date(Date.parse(all[i]!.timestamp) + 15 * 60_000), TZ)) continue;
      if (em >= 13 * 60 && em < 14 * 60) continue; // midday lull
      const a14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
      if (!(a14 > 0)) continue;
      const a = triggerAt(eng, all, i, dayStartIdx, dayCandles, dayAtr, symbol);
      if (!a) continue;
      const dir = a === "BUY_CALL" ? 1 : -1;
      const ex = simulate(all, i, dir, dayEnd, a14);
      const hm = endMin(all[i]!);
      const h = Math.floor(hm / 60), m = hm % 60;
      console.log(`  ${eng.padEnd(11)} ${String(h).padStart(2)}:${String(m).padStart(2)} ${a.padEnd(8)} entry~${(dir === 1 ? all[i + 1]?.open ?? all[i]!.close : all[i + 1]?.open ?? all[i]!.close).toFixed(1)} -> ${ex.exit} ${ex.pts >= 0 ? "+" : ""}${ex.pts.toFixed(1)}pts`);
      busyUntil = ex.j; trades++;
    }
    if (!trades) console.log(`  ${eng.padEnd(11)} — no signals`);
  }
}
