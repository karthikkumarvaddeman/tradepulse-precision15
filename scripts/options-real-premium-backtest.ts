import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument, type Instrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend, bollinger } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import { swingBreak8 } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const COST_PER_LOT = Number(process.argv[2] ?? 100);
const EXPIRY_OFFSET = Number(process.argv[3] ?? 0); // 0 = nearest expiry, 1 = next weekly, etc.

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

// detectors on full series at idx (same rules as live)
function stFlip(s: Candle[], i: number, atr14: number): Action {
  if (i < 1) return null;
  const now = supertrend(s.slice(0, i + 1), 14, 3);
  const prev = supertrend(s.slice(0, i), 14, 3);
  if (!now || !prev || now === prev) return null;
  const c = s[i]!;
  if (c.high - c.low < 0.8 * atr14) return null;
  return now === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
}
function bb15(s: Candle[], i: number): Action {
  if (i < 21) return null;
  const closes = s.slice(0, i + 1).map((c) => c.close);
  const prevCloses = s.slice(0, i).map((c) => c.close);
  const n = bollinger(closes, 20, 1.5), p = bollinger(prevCloses, 20, 1.5);
  if (!n || !p) return null;
  const cur = s[i]!.close, prev = s[i - 1]!.close;
  if (prev <= p.upper && cur > n.upper) return "BUY_CALL";
  if (prev >= p.lower && cur < n.lower) return "BUY_PUT";
  return null;
}

/** Find nearest-strike option for expiry/type near price. */
function pickOption(opts: Instrument[], expiry: string, type: "CE" | "PE", price: number): Instrument | null {
  const cands = opts.filter((o) => o.expiry === expiry && o.instrumentType === type && o.strike > 0);
  if (!cands.length) return null;
  return cands.sort((a, b) => Math.abs(a.strike - price) - Math.abs(b.strike - price))[0]!;
}

interface OptBar { timestamp: string; open: number; high: number; low: number; close: number }

async function main() {
  const today = new Date();
  const optCache = new Map<number, OptBar[]>();

  async function optCandles(token: number, from: Date, to: Date): Promise<OptBar[]> {
    if (optCache.has(token)) return optCache.get(token)!;
    const raw = await fetchRange(token, "15minute", from, to, false);
    const bars = raw.map((k) => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close }));
    optCache.set(token, bars);
    await sleep(300);
    return bars;
  }

  const setups: { symbol: string; spotEx: string; optEx: string; spot: Instrument }[] = [];
  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const optEx = symbol === "NIFTY" ? "NFO" : "BFO";
    const [spotMaster, optMaster] = await Promise.all([getInstruments(creds, spotEx), getInstruments(creds, optEx)]);
    setups.push({ symbol, spotEx, optEx, spot: resolveIndexInstrument(spotMaster, symbol) });
    void optMaster;
  }

  // Per-symbol results per detector
  const results = new Map<string, { trades: number; wins: number; pnlInr: number; pts: number }>();
  const bump = (key: string, pnlInr: number, pts: number, win: boolean) => {
    const r = results.get(key) ?? { trades: 0, wins: 0, pnlInr: 0, pts: 0 };
    r.trades++; r.pnlInr += pnlInr; r.pts += pts; if (win) r.wins++;
    results.set(key, r);
  };

  for (const { symbol, spotEx, optEx, spot } of setups) {
    const optMaster = await getInstruments(creds, optEx);
    const opts = optMaster.filter((o) => o.exchange === optEx && o.name === symbol && o.instrumentType !== "FUT" && o.strike > 0);
    // expiries available
    const expiries = [...new Set(opts.map((o) => o.expiry))].sort();
    console.log(`\n${symbol}: option expiries in master: ${expiries.join(", ")}`);

    // expiry at offset among those >= today (0=nearest, 1=next weekly...)
    const futureExpiries = expiries.filter((e) => e >= dayKey(today));
    const activeExpiry = futureExpiries[Math.min(EXPIRY_OFFSET, futureExpiries.length - 1)] ?? expiries.at(-1)!;
    console.log(`  using expiry ${activeExpiry} (offset ${EXPIRY_OFFSET}, ${futureExpiries.length} future expiries)`);

    // Fetch index candles for ~60 days (need 30 warmup + signal days)
    const idxRaw = await fetchRange(spot.instrumentToken, "15minute", new Date(Date.now() - 60 * 86400e3), today, false);
    const all = completedCandles(idxRaw.map(toCandle), 15, today);
    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    const dayList = [...byDay.keys()].sort();

    const detectors: Record<string, (s: Candle[], i: number, a: number) => Action> = {
      "ST14x3": stFlip,
      "BB20x1.5": bb15,
      "swing break N=8": swingBreak8,
      "ST+BB+swing": (s, i, a) => stFlip(s, i, a) ?? bb15(s, i) ?? swingBreak8(s, i, a),
    };

    for (const [name, det] of Object.entries(detectors)) {
      for (let di = 30; di < dayList.length; di++) {
        let busyUntil = -1;
        const candles = byDay.get(dayList[di]!)!;
        if (candles.length < 15) continue;
        const dayStart = Date.parse(candles[0]!.timestamp);
        const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
        const atr14 = atr(priorAll.slice(-60)) ?? 0;
        if (!(atr14 > 0)) continue;
        const base = Math.min(150, priorAll.length);
        const full = [...priorAll.slice(-base), ...candles];

        for (let j = 1; j < candles.length - 1; j++) {
          if (j <= busyUntil) continue;
          const c = candles[j]!;
          const end = candleEnd(c);
          if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
          const idx = base + j;
          if (idx < 60) continue;
          const action = det(full, idx, atr14);
          if (!action) continue;

          // entry at next candle open on index → option entry at same timestamp's next candle open
          const entryIdx = j + 1;
          if (entryIdx >= candles.length) continue;
          const entryTs = candles[entryIdx]!.timestamp;
          const idxEntry = candles[entryIdx]!.open;

          // index stop/target levels
          const dir = action === "BUY_CALL" ? 1 : -1;
          const stopDist = 1.5 * atr14;
          const stopLvl = idxEntry - dir * stopDist;
          const tgtLvl = idxEntry + dir * 1.5 * stopDist;

          // pick option: nearest strike to entry index price, type CE/PE
          const type = action === "BUY_CALL" ? "CE" : "PE";
          const opt = pickOption(opts, activeExpiry, type, idxEntry);
          if (!opt) continue;

          const bars = await optCandles(opt.instrumentToken, new Date(dayStart - 5 * 86400e3), today);
          const barMap = new Map(bars.map((b) => [b.timestamp, b]));
          // bars grouped by IST day for same-day exit fallback
          const barsByDay = new Map<string, OptBar[]>();
          for (const b of bars) {
            const k = dayKey(new Date(Date.parse(b.timestamp) + 15 * 60_000));
            (barsByDay.get(k) ?? barsByDay.set(k, []).get(k)!).push(b);
          }
          const dayBars = barsByDay.get(dayKey(candleEnd(candles[0]!))) ?? [];
          if (!dayBars.length) continue; // contract not trading on signal day
          // entry bar = option candle starting at entryTs (Kite timestamps = candle start? verify by matching index ts)
          const entryBar = barMap.get(entryTs) ?? bars.find((b) => b.timestamp === entryTs);
          if (!entryBar) continue;
          const entryPrem = entryBar.open;
          if (!(entryPrem > 0)) continue;

          // find exit: scan index candles from entryIdx; exit premium = option bar close at same ts
          let exitPrem: number | null = null;
          let exitIdx = candles.length - 1;
          for (let k = entryIdx; k < candles.length; k++) {
            const ic = candles[k]!;
            const hitStop = dir === 1 ? ic.low <= stopLvl : ic.high >= stopLvl;
            const hitTgt = dir === 1 ? ic.high >= tgtLvl : ic.low <= tgtLvl;
            if (hitStop || hitTgt) {
              const ob = barMap.get(ic.timestamp);
              if (ob) { exitPrem = ob.close; exitIdx = k; }
              break;
            }
          }
          if (exitPrem == null) {
            // EOD exit: last available option bar on the SAME day as the last index candle
            const lastIc = candles.at(-1)!;
            const sameDay = barsByDay.get(dayKey(candleEnd(lastIc))) ?? [];
            const ob = barMap.get(lastIc.timestamp) ?? sameDay.at(-1);
            if (!ob) continue;
            exitPrem = ob.close; exitIdx = candles.length - 1;
          }
          void exitIdx;

          const lot = opt.lotSize || (symbol === "NIFTY" ? 75 : 20);
          // Both CE and PE are BOUGHT — premium P&L is always long premium
          const pnlInr = (exitPrem - entryPrem) * lot - COST_PER_LOT;
          const idxPts = dir * (candles[exitIdx]!.close - idxEntry);
          const premWin = exitPrem > entryPrem;
          if (process.env.DEBUG_TRADES === "1") {
            console.log(`    ${symbol} ${name} ${dayList[di]} ${action} ${opt.tradingsymbol} strike=${opt.strike} entryIdx=${idxEntry.toFixed(2)} entryPrem=${entryPrem.toFixed(2)} exitPrem=${exitPrem.toFixed(2)} idxPts=${idxPts.toFixed(0)} pnl=₹${Math.round(pnlInr)}`);
          }
          bump(`${symbol}|${name}`, pnlInr, idxPts, premWin);
          busyUntil = exitIdx;
        }
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n=== REAL PREMIUM BACKTEST (actual option candles, ₹${COST_PER_LOT}/lot costs) ===`);
  console.log(`${"Signal".padEnd(40)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"Idx pts".padStart(9)} ${"Net ₹".padStart(10)} ${"₹/trade".padStart(9)}`);
  console.log("-".repeat(82));
  for (const [key, r] of [...results.entries()].sort((a, b) => b[1].pnlInr - a[1].pnlInr)) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pnlInr / r.trades).toFixed(0) : "0";
    console.log(`${key.padEnd(40)} ${String(r.trades).padStart(6)} ${wr.padStart(6)} ${String(Math.round(r.pts)).padStart(9)} ${String(Math.round(r.pnlInr)).padStart(10)} ${avg.padStart(9)}`);
  }
}

main().catch(console.error);
