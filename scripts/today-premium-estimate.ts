import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles, isWithinEntryWindow, istDateKey } from "../src/application/marketClock.js";
import { atr } from "../src/indicators/indicators.js";
import { supertrendFlipAt, swingBreak8Confirmed, mom3Fire15m, squeezeFire15m, dayHiLoBreakout } from "../src/strategy/altStrategies.js";
import { DatabaseSync } from "node:sqlite";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const endMin = (c: Candle) => { const e = new Date(Date.parse(c.timestamp) + 15 * 60_000); const hm = e.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }); const [h, m] = hm.split(":").map(Number); return (h ?? 0) * 60 + (m ?? 0); };
const db = new DatabaseSync("data/nifty_options.sqlite3");

const ENGINES = ["supertrend", "breakout", "swing8", "mom3", "kcbb"] as const;
function triggerAt(kind: string, all: Candle[], i: number, ds: number, dayCandles: Candle[], dayAtr: number, symbol: string) {
  const em = endMin(all[i]!);
  if (kind === "supertrend") return supertrendFlipAt(all, i);
  if (kind === "breakout") return dayHiLoBreakout(dayCandles, i - ds);
  if (kind === "swing8") { if (symbol === "SENSEX" || em > 13 * 60 || !(dayAtr > 0)) return null; return swingBreak8Confirmed(all, i, dayAtr); }
  if (kind === "mom3") return mom3Fire15m(all, i);
  if (kind === "kcbb") return squeezeFire15m(all, i);
  return null;
}

// option candle lookup: nearest 1m candle at/after a UTC ms time for a contract token
const optStmt = db.prepare("SELECT open, high, low, close FROM candles_1m WHERE instrument_token=? AND candle_time>=? ORDER BY candle_time LIMIT 1");
const optAt = (token: number, iso: string, col: "open" | "high" | "low" | "close" = "open") => {
  const r = optStmt.get(token, iso) as Record<string, number> | undefined;
  return r ? r[col] : null;
};
const lastBefore = db.prepare("SELECT close FROM candles_1m WHERE instrument_token=? AND candle_time<=? ORDER BY candle_time DESC LIMIT 1");
const closeAt = (token: number, iso: string) => (lastBefore.get(token, iso) as { close: number } | undefined)?.close ?? null;

// contracts: pick nearest expiry ATM CE/PE for symbol at a given time
const contracts = db.prepare("SELECT instrument_token, underlying, strike, expiry, lot_size, option_type FROM contracts ORDER BY expiry, strike").all() as { instrument_token: number; underlying: string; strike: number; expiry: string; lot_size: number; option_type: string }[];
function pickContract(symbol: string, spot: number, dir: number, asOfIso: string) {
  const mine = contracts.filter((c) => c.underlying === symbol);
  const exps = [...new Set(mine.map((c) => c.expiry))].sort();
  for (const exp of exps) {
    const cands = mine.filter((c) => c.expiry === exp && ((dir === 1 && c.option_type === "CE") || (dir === -1 && c.option_type === "PE")));
    if (!cands.length) continue;
    const atm = cands.reduce((b, c) => Math.abs(c.strike - spot) < Math.abs(b.strike - spot) ? c : b);
    const probe = optAt(atm.instrument_token, asOfIso);
    if (probe != null) return atm;
  }
  return null;
}

const targetDate = "2026-12-22";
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
  if (!dayCandles.length) continue;
  const ds = all.length - dayCandles.length;
  let dayEnd = ds;
  while (dayEnd + 1 < all.length && istDateKey(new Date(Date.parse(all[dayEnd + 1]!.timestamp) + 15 * 60_000), TZ) === targetDate) dayEnd++;
  const dayAtr = atr(all.slice(Math.max(0, ds - 60), ds)) ?? 0;
  console.log(`\n=== ${symbol} ${targetDate} ===`);
  for (const eng of ENGINES) {
    let trades = 0, busyUntil = -1;
    for (let i = ds + 5; i <= dayEnd && trades < 2; i++) {
      if (i <= busyUntil) continue;
      const em = endMin(all[i]!);
      if (!isWithinEntryWindow(new Date(Date.parse(all[i]!.timestamp) + 15 * 60_000), TZ)) continue;
      if (em >= 13 * 60 && em < 14 * 60) continue;
      const a14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
      if (!(a14 > 0)) continue;
      const a = triggerAt(eng, all, i, ds, dayCandles, dayAtr, symbol);
      if (!a) continue;
      const dir = a === "BUY_CALL" ? 1 : -1;
      // underlying sim for exit timing
      const entryU = all[i + 1]?.open ?? all[i]!.close;
      const stopDist = 1.5 * a14, stop = entryU - dir * stopDist, tgt = entryU + dir * 1.5 * stopDist;
      let exitIdx = dayEnd, reason = "EOD";
      for (let j = i + 1; j <= dayEnd; j++) {
        const c = all[j]!;
        if (dir === 1 ? c.low <= stop : c.high >= stop) { exitIdx = j; reason = "SL"; break; }
        if (dir === 1 ? c.high >= tgt : c.low <= tgt) { exitIdx = j; reason = "T1"; break; }
      }
      const sigEndIso = new Date(Date.parse(all[i]!.timestamp) + 15 * 60_000).toISOString();
      const exitIso = new Date(Date.parse(all[exitIdx]!.timestamp) + 15 * 60_000).toISOString();
      const spotAtSig = all[i]!.close;
      const contract = pickContract(symbol, spotAtSig, dir, sigEndIso);
      if (!contract) { console.log(`  ${eng} ${a} — no contract data`); busyUntil = i + 1; trades++; continue; }
      const entryPx = optAt(contract.instrument_token, sigEndIso);
      const exitPx = closeAt(contract.instrument_token, exitIso);
      const hm = endMin(all[i]!); const hh = Math.floor(hm / 60), mm = hm % 60;
      if (entryPx == null || exitPx == null) { console.log(`  ${eng} ${String(hh).padStart(2)}:${String(mm).padStart(2)} ${a} ${contract.expiry} K${contract.strike} — missing option candles`); busyUntil = exitIdx; trades++; continue; }
      const gross = (exitPx - entryPx) * contract.lot_size; // long premium: P&L is premium change regardless of CE/PE
      const charges = 100; // approx brokerage+STT+GST+slippage per side-round
      const net = gross - charges;
      console.log(`  ${eng.padEnd(11)} ${String(hh).padStart(2)}:${String(mm).padStart(2)} ${a.padEnd(8)} ${contract.expiry.slice(5)} K${contract.strike} ${dir === 1 ? "CE" : "PE"} lot${contract.lot_size} | ${entryPx.toFixed(1)}→${exitPx.toFixed(1)} | ${reason} | net ₹${net.toFixed(0)}`);
      busyUntil = exitIdx; trades++;
    }
    if (!trades) console.log(`  ${eng.padEnd(11)} — no signals`);
  }
}
