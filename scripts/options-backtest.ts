import { writeFileSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ema, adx, supertrend, atr, bollinger } from "../src/indicators/indicators.js";
import { swingBreak8Confirmed, squeezeFire15m, mom3Fire15m } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

/**
 * NIFTY options-buying backtest on real 1m premium data (nifty_options.sqlite3).
 * Strategies: A=EMA20/50+ADX+15m breakout, B=VWAPproxy+ORB, C=ST+ADX+pullback.
 * Conservative: signal on completed 15m candle -> enter next 1m option candle open + slippage.
 */

// ---------- config ----------
const SLIP = Number(process.env.SLIP ?? 1.0);          // premium points slippage per side
const SL_PCT = Number(process.env.SL_PCT ?? 0.20);    // premium stop = entry*(1-SL_PCT)
const TARGET_R = Number(process.env.TARGET_R ?? 1.5);
const MAX_RISK = Number(process.env.MAX_RISK ?? 500); // INR per trade
const MAX_TRADES_DAY = 2;
const ENTRY_LO = 9 * 60 + 45, ENTRY_HI = 15 * 60;     // candle end minutes IST
const EOD_EXIT_MIN = 15 * 60 + 15;                    // exit at last 1m candle starting <=15:15
const CHUNK = 15;
const TZ = "Asia/Kolkata";

// charges (Zerodha-like intraday options, configurable assumptions)
const BROKERAGE = 20, STT_SELL = 0.001, TXN = 0.0005, GST = 0.18, STAMP = 0.00003;

// ---------- types ----------
interface OCandle extends Candle { oi?: number | null }
interface Contract { token: number; symbol: string; expiry: string; strike: number; type: "CE" | "PE"; lot: number }
interface Trade {
  strategy: string; date: string; side: "CE" | "PE"; moneyness: "ATM" | "ITM";
  signalTime: string; entryTime: string; exitTime: string; exitReason: string;
  entryPx: number; exitPx: number; slPx: number; tgtPx: number; qty: number; lot: number;
  grossPnl: number; charges: number; netPnl: number; underlyingEntry: number;
}

const dayKey = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ });
const startMin = (iso: string) => { const p = new Date(new Date(iso).toLocaleString("en-US", { timeZone: TZ })); return p.getHours() * 60 + p.getMinutes(); };
const endMin = (iso: string) => startMin(new Date(Date.parse(iso) + CHUNK * 60_000).toISOString());

// ---------- load data ----------
const db = new DatabaseSync("data/nifty_options.sqlite3");
const contracts = new Map<number, Contract>();
for (const r of db.prepare("SELECT instrument_token t, tradingsymbol s, expiry e, strike k, option_type ty, lot_size l FROM contracts").all() as any[]) {
  contracts.set(r.t, { token: r.t, symbol: r.s, expiry: r.e, strike: r.k, type: r.ty as "CE" | "PE", lot: r.l });
}
// expiry -> sorted strikes per type lookup: key `${expiry}|${strike}|${type}`
const contractByKey = new Map<string, Contract>();
for (const c of contracts.values()) contractByKey.set(`${c.expiry}|${c.strike}|${c.type}`, c);
const expiries = [...new Set([...contracts.values()].map((c) => c.expiry))].sort();

const optCandles = new Map<number, OCandle[]>();
{
  const rows = db.prepare("SELECT instrument_token t, candle_time ts, open o, high h, low l, close c, volume v, oi FROM candles_1m ORDER BY candle_time").all() as any[];
  for (const r of rows) {
    let arr = optCandles.get(r.t);
    if (!arr) { arr = []; optCandles.set(r.t, arr); }
    arr.push({ timestamp: r.ts, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, oi: r.oi, complete: true });
  }
}
const spot1m: OCandle[] = (db.prepare("SELECT candle_time ts, open o, high h, low l, close c, volume v FROM spot_1m ORDER BY candle_time").all() as any[])
  .map((r) => ({ timestamp: r.ts, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, complete: true }));
db.close();
console.log(`Loaded ${contracts.size} contracts, ${optCandles.size} candle series, ${spot1m.length} spot 1m`);

// ---------- resample spot to 15m ----------
function resample(src: OCandle[], mins: number): OCandle[] {
  const out: OCandle[] = [];
  let cur: OCandle | null = null, key = "";
  for (const c of src) {
    const d = new Date(Date.parse(c.timestamp) + mins * 60_000);
    const p = new Date(d.toLocaleString("en-US", { timeZone: TZ }));
    const k = `${p.getFullYear()}-${p.getMonth()}-${p.getDate()}-${p.getHours()}:${Math.floor(p.getMinutes() / mins)}`;
    if (k !== key) { if (cur) out.push(cur); cur = { ...c }; key = k; }
    else { cur!.high = Math.max(cur!.high, c.high); cur!.low = Math.min(cur!.low, c.low); cur!.close = c.close; cur!.volume += c.volume; }
  }
  if (cur) out.push(cur);
  return out;
}
const spot15 = resample(spot1m, 15);
// group indices by day
const days = [...new Set(spot15.map((c) => dayKey(c.timestamp)))].sort();
const dayIdx = new Map<string, number[]>();
spot15.forEach((c, i) => { const k = dayKey(c.timestamp); (dayIdx.get(k) ?? dayIdx.set(k, []).get(k)!).push(i); });

// ---------- helpers ----------
function strikesFor(expiry: string, type: "CE" | "PE"): number[] {
  return [...contractByKey.keys()].filter((k) => k.startsWith(`${expiry}|`) && k.endsWith(`|${type}`))
    .map((k) => Number(k.split("|")[1])).sort((a, b) => a - b);
}
const EXPIRY_OVERRIDE = process.env.EXPIRY_OVERRIDE || "";
function pickContract(date: string, spot: number, type: "CE" | "PE", moneyness: "ATM" | "ITM"): Contract | null {
  const exp = EXPIRY_OVERRIDE || (expiries.find((e) => e >= date) ?? expiries.at(-1)!);
  const strikes = strikesFor(exp, type);
  if (!strikes.length) return null;
  const step = strikes.length > 1 ? strikes[1]! - strikes[0]! : 50;
  const atm = strikes.reduce((a, b) => Math.abs(b - spot) < Math.abs(a - spot) ? b : a);
  const target = moneyness === "ATM" ? atm : (type === "CE" ? atm - step : atm + step);
  // if ITM target missing/out of range, walk toward ATM until found
  for (let s = target; moneyness === "ITM" ? (type === "CE" ? s <= atm : s >= atm) : s === target; s += type === "CE" ? step : -step) {
    const c = contractByKey.get(`${exp}|${s}|${type}`);
    if (c) return c;
    if (moneyness === "ATM") break;
    if (type === "CE" ? s >= atm : s <= atm) break;
  }
  return null;
}

function findEntry(series: OCandle[], afterIso: string, maxTry = 3): { idx: number; px: number } | null {
  const t0 = Date.parse(afterIso);
  let lo = 0, hi = series.length - 1, pos = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (Date.parse(series[m]!.timestamp) >= t0) { pos = m; hi = m - 1; } else lo = m + 1; }
  if (pos < 0) return null;
  for (let j = pos; j < Math.min(pos + maxTry, series.length); j++) {
    const c = series[j]!;
    if (startMin(c.timestamp) > ENTRY_HI) return null;
    if (c.close > 0) return { idx: j, px: c.open };
  }
  return null;
}

function simulate(contract: Contract, entryAfterIso: string, dir: 1 | -1, spotEntry: number): Omit<Trade, "strategy" | "date" | "side" | "moneyness" | "signalTime" | "underlyingEntry"> | { skip: string } {
  const series = optCandles.get(contract.token);
  if (!series?.length) return { skip: "no option candles" };
  const e = findEntry(series, entryAfterIso);
  if (!e) return { skip: "no entry candle" };
  const entryPx = e.px + dir * 0; // slippage applied below uniformly
  const slipEntry = entryPx + SLIP;
  const slDist = slipEntry * SL_PCT;
  const slPx = slipEntry - slDist;
  const tgtPx = slipEntry + slDist * TARGET_R;
  const riskPerLot = slDist * contract.lot;
  const qty = Math.floor(MAX_RISK / riskPerLot);
  if (qty < 1) return { skip: `risk/lot ₹${riskPerLot.toFixed(0)} > ₹${MAX_RISK}` };
  const lots = qty; // qty already in lots? define qty = lots
  // exits on 1m candles
  const exitIdxLimit = series.findIndex((c) => startMin(c.timestamp) > EOD_EXIT_MIN);
  const end = Math.max(exitIdxLimit === -1 ? series.length : exitIdxLimit, e.idx + 1);
  let exitPx = 0, exitTime = "", reason = "EOD";
  if (end <= e.idx + 1) {
    exitPx = series[e.idx]!.close; exitTime = series[e.idx]!.timestamp; reason = "EOD-no-window";
  } else {
  for (let j = e.idx + 1; j < end; j++) {
    const c = series[j]!;
    const hitSl = dir === 1 ? c.low <= slPx : c.high >= slPx;
    const hitTgt = dir === 1 ? c.high >= tgtPx : c.low <= tgtPx;
    if (hitSl && hitTgt) { exitPx = slPx; reason = "SL+TGT same candle→SL"; exitTime = c.timestamp; break; }
    if (hitSl) { exitPx = slPx; reason = "SL"; exitTime = c.timestamp; break; }
    if (hitTgt) { exitPx = tgtPx; reason = "TARGET"; exitTime = c.timestamp; break; }
  }
  if (!exitTime) { const c = series[Math.min(end - 1, series.length - 1)]!; exitPx = c.close; exitTime = c.timestamp; }
  }
  const effEntry = slipEntry, effExit = exitPx - SLIP;
  const gross = dir * (effExit - effEntry) * contract.lot * lots;
  const turnover = (effEntry + effExit) * contract.lot * lots;
  const sellTurnover = effExit * contract.lot * lots;
  const charges = BROKERAGE * 2 + STT_SELL * sellTurnover + TXN * turnover + GST * (BROKERAGE * 2 + TXN * turnover) + STAMP * effEntry * contract.lot * lots;
  return { exitTime, exitReason: reason, entryPx: effEntry, exitPx: effExit, slPx, tgtPx, qty: lots, lot: contract.lot, grossPnl: gross, charges, netPnl: gross - charges, underlyingEntry: spotEntry };
}

// ---------- signal generators (per day, on 15m series) ----------
interface Sig { idx: number; dir: 1 | -1 }
function sigsFor(strategy: string, idxs: number[]): Sig[] {
  const sigs: Sig[] = [];
  const dayCandles = idxs.map((i) => spot15[i]!);
  for (let k = 5; k < dayCandles.length; k++) {
    const gi = idxs[k]!;
    const c = spot15[gi]!;
    const em = endMin(c.timestamp);
    if (em < ENTRY_LO || em > ENTRY_HI) continue;
    const atr14 = atr(spot15.slice(Math.max(0, gi - 60), gi + 1)) ?? 0;
    if (!(atr14 > 0)) continue;
    // indicators on global window (includes prior days for warmup)
    const win = spot15.slice(Math.max(0, gi - 300), gi + 1);
    const winCloses = win.map((x) => x.close);
    const slice = dayCandles.slice(0, k + 1); // day-relative for levels/ORB/VWAP

    if (strategy === "A") {
      const e20 = ema(winCloses, 20), e50 = ema(winCloses, 50);
      const ad = adx(win, 14);
      if (e20 == null || e50 == null || !ad || ad.adx < 22) continue;
      const dir = e20 > e50 ? 1 : -1;
      const prior = slice.slice(-4, -1); // prev 3 candles of the day
      if (prior.length < 3) continue;
      const lvl = dir === 1 ? Math.max(...prior.map((x) => x.high)) : Math.min(...prior.map((x) => x.low));
      const prevC = slice[slice.length - 2]!.close;
      if (dir === 1 ? (prevC <= lvl && c.close > lvl && c.close > c.open) : (prevC >= lvl && c.close < lvl && c.close < c.open)) sigs.push({ idx: gi, dir });
    } else if (strategy === "B") {
      if (k < 2) continue;
      const orC = slice[0]!;
      const orHi = orC.high, orLo = orC.low;
      let pv = 0; for (const x of slice) pv += (x.high + x.low + x.close) / 3;
      const vwapProxy = pv / slice.length;
      const prevC = slice[slice.length - 2]!.close;
      if (prevC <= orHi && c.close > orHi && c.close > vwapProxy && c.close > c.open) sigs.push({ idx: gi, dir: 1 });
      else if (prevC >= orLo && c.close < orLo && c.close < vwapProxy && c.close < c.open) sigs.push({ idx: gi, dir: -1 });
    } else if (strategy === "C") {
      const ad = adx(win, 14);
      if (!ad || ad.adx < 25) continue;
      const st = supertrend(win, 14, 3);
      const dir = st === "BULLISH" ? 1 : st === "BEARISH" ? -1 : 0;
      if (!dir) continue;
      const e9 = ema(winCloses, 9);
      if (e9 == null) continue;
      const touched = dir === 1 ? c.low <= e9 : c.high >= e9;
      const resumed = dir === 1 ? c.close > slice[slice.length - 2]!.close && c.close > c.open : c.close < slice[slice.length - 2]!.close && c.close < c.open;
      if (touched && resumed) sigs.push({ idx: gi, dir });
    } else if (strategy.startsWith("D")) {
      // Live ST engine: 15m Supertrend(14,3) flip, range>=0.8ATR filter, midday lull, expiry-eve guard
      const em2 = em;
      if (em2 >= 13 * 60 && em2 < 14 * 60) continue; // midday lull
      const stNow = supertrend(win, 14, 3);
      const winPrev = spot15.slice(Math.max(0, gi - 301), gi);
      const stPrev = supertrend(winPrev, 14, 3);
      const dir = stNow === "BULLISH" ? 1 : stNow === "BEARISH" ? -1 : 0;
      const prevDir = stPrev === "BULLISH" ? 1 : stPrev === "BEARISH" ? -1 : 0;
      if (!dir || dir === prevDir) continue;
      if ((c.high - c.low) < 0.8 * atr14) continue; // flip range filter
      sigs.push({ idx: gi, dir });
    } else if (strategy.startsWith("E")) {
      // Live swing8 engine: confirmed 8-candle break, <=13:00 cutoff, lull, expiry-eve guard
      if (em > 13 * 60) continue;
      const a = swingBreak8Confirmed(spot15, gi, atr14);
      if (!a) continue;
      sigs.push({ idx: gi, dir: a === "BUY_CALL" ? 1 : -1 });
    } else if (strategy.startsWith("F")) {
      // swing8 + EMA20/50 alignment filter (combo-sweep winner: +26/+33 pts/tr both windows)
      if (em > 13 * 60) continue;
      const a = swingBreak8Confirmed(spot15, gi, atr14);
      if (!a) continue;
      const dir = a === "BUY_CALL" ? 1 : -1;
      const e20 = ema(winCloses, 20), e50 = ema(winCloses, 50);
      if (e20 == null || e50 == null) continue;
      if (dir === 1 ? e20 <= e50 : e20 >= e50) continue;
      sigs.push({ idx: gi, dir });
    } else if (strategy.startsWith("G")) {
      // swing8 + ADX>=25 filter (+19.5 pts/tr identical both windows)
      if (em > 13 * 60) continue;
      const a = swingBreak8Confirmed(spot15, gi, atr14);
      if (!a) continue;
      const ad = adx(win, 14);
      if (!ad || ad.adx < 25) continue;
      sigs.push({ idx: gi, dir: a === "BUY_CALL" ? 1 : -1 });
    } else if (strategy.startsWith("H")) {
      // ST flip, morning-only entries (combo-sweep: +51/+39 pts/tr, 55% win)
      if (em >= 12 * 60) continue;
      const stNow = supertrend(win, 14, 3);
      const winPrev = spot15.slice(Math.max(0, gi - 301), gi);
      const stPrev = supertrend(winPrev, 14, 3);
      const dir = stNow === "BULLISH" ? 1 : stNow === "BEARISH" ? -1 : 0;
      const prevDir = stPrev === "BULLISH" ? 1 : stPrev === "BEARISH" ? -1 : 0;
      if (!dir || dir === prevDir) continue;
      if ((c.high - c.low) < 0.8 * atr14) continue;
      sigs.push({ idx: gi, dir });
    } else if (strategy.startsWith("I")) {
      // emaX+morning: EMA9/21 cross, entries before 12:00 (+89/+86 pts/tr both windows, ~55% win)
      if (em >= 12 * 60) continue;
      if (winCloses.length < 22) continue;
      const e9 = ema(winCloses, 9), e21 = ema(winCloses, 21);
      const e9p = ema(winCloses.slice(0, -1), 9), e21p = ema(winCloses.slice(0, -1), 21);
      if (e9 == null || e21 == null || e9p == null || e21p == null) continue;
      if (e9p <= e21p && e9 > e21) sigs.push({ idx: gi, dir: 1 });
      else if (e9p >= e21p && e9 < e21) sigs.push({ idx: gi, dir: -1 });
    } else if (strategy.startsWith("J")) {
      // bbBreak+adx25: close beyond BB(20,2) with ADX>=25 (+37/+51 pts/tr both windows)
      const ad = adx(win, 14);
      const bb = bollinger(winCloses, 20, 2);
      if (!ad || ad.adx < 25 || !bb) continue;
      if (c.close > bb.upper) sigs.push({ idx: gi, dir: 1 });
      else if (c.close < bb.lower) sigs.push({ idx: gi, dir: -1 });
    } else if (strategy.startsWith("K")) {
      // mom3+notSqueeze: 3 consecutive closes, only outside KC squeeze (+19/+36 pts/tr)
      if (gi < 3) continue;
      const d1 = Math.sign(spot15[gi]!.close - spot15[gi - 1]!.close);
      const d2 = Math.sign(spot15[gi - 1]!.close - spot15[gi - 2]!.close);
      const d3 = Math.sign(spot15[gi - 2]!.close - spot15[gi - 3]!.close);
      if (!(d1 !== 0 && d1 === d2 && d2 === d3)) continue;
      // squeeze check: BB(20,2) inside KC(EMA20 +/- 2*ATR10) on 60-candle window
      const sw = spot15.slice(Math.max(0, gi - 60), gi + 1);
      const sCloses = sw.map((x) => x.close);
      const sbb = bollinger(sCloses, 20, 2), se20 = ema(sCloses, 20), sa10 = atr(sw, 10);
      if (!sbb || se20 == null || sa10 == null) continue;
      const inSqueeze = sbb.upper < se20 + 2 * sa10 && sbb.lower > se20 - 2 * sa10;
      if (inSqueeze) continue;
      sigs.push({ idx: gi, dir: d1 as 1 | -1 });
    } else if (strategy.startsWith("L")) {
      // donch40+morning: 40-candle Donchian break, entries before 12:00 (+17/+49 pts/tr)
      if (em >= 12 * 60 || gi < 40) continue;
      let hi = -Infinity, lo = Infinity;
      for (let j = gi - 40; j < gi; j++) { hi = Math.max(hi, spot15[j]!.high); lo = Math.min(lo, spot15[j]!.low); }
      if (c.close > hi) sigs.push({ idx: gi, dir: 1 });
      else if (c.close < lo) sigs.push({ idx: gi, dir: -1 });
    } else if (strategy.startsWith("M")) {
      // KCBB squeeze-fire on 15m (paper tier formula, premium test)
      const a = squeezeFire15m(spot15, gi);
      if (a) sigs.push({ idx: gi, dir: a === "BUY_CALL" ? 1 : -1 });
    } else if (strategy.startsWith("N")) {
      // MOM3 3-consecutive-close momentum outside KC squeeze (premium test)
      const a = mom3Fire15m(spot15, gi);
      if (a) sigs.push({ idx: gi, dir: a === "BUY_CALL" ? 1 : -1 });
    }
  }
  return sigs;
}

// ---------- run ----------
const strategies = ["A", "B", "C", "D-ST", "E-SWING8", "F-SW8+EMA", "G-SW8+ADX", "H-ST+AM", "I-EMA9X21+AM", "J-BB+ADX", "K-MOM3", "L-DONCH40+AM", "M-KCBB", "N-MOM3F"];
const trades: Trade[] = [];
const excluded: Record<string, number> = {};
const skip = (why: string) => { excluded[why] = (excluded[why] ?? 0) + 1; };

// each (strategy, moneyness) cohort is an independent backtest with its own caps
for (const strat of strategies) {
  for (const m of ["ATM", "ITM"] as const) {
    for (const date of days) {
      const idxs = dayIdx.get(date)!;
      if (idxs.length < 10) continue;
      let busyUntilIso = "", dayTrades = 0;
      for (const sig of sigsFor(strat, idxs)) {
        if (dayTrades >= MAX_TRADES_DAY) break;
        const c = spot15[sig.idx]!;
        const em = endMin(c.timestamp);
        if (em < ENTRY_LO || em > ENTRY_HI) continue;
        const signalEndIso = new Date(Date.parse(c.timestamp) + CHUNK * 60_000).toISOString();
        if (signalEndIso < busyUntilIso) continue; // prior position still open
        const type = sig.dir === 1 ? "CE" : "PE";
        const contract = pickContract(date, c.close, type, m);
        if (!contract) { skip(`no contract ${m} ${type} @${date}`); continue; }
        const dte = Math.round((Date.parse(`${contract.expiry}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86400000);
        if (process.env.BYPASS_DTE_GUARD !== "1" && dte <= 1) { skip(`expiry-eve guard ${contract.expiry} @${date}`); continue; }
        const res = simulate(contract, signalEndIso, sig.dir, c.close);
        if ("skip" in res) { skip(res.skip); continue; }
        trades.push({ strategy: `${strat}-${m}`, date, side: type, moneyness: m, signalTime: c.timestamp, ...res });
        busyUntilIso = res.exitTime;
        dayTrades++;
      }
    }
  }
}

// ---------- stats ----------
function stats(ts: Trade[]) {
  const n = ts.length;
  const wins = ts.filter((t) => t.netPnl > 0);
  const losses = ts.filter((t) => t.netPnl <= 0);
  const gp = wins.reduce((a, t) => a + t.netPnl, 0), gl = -losses.reduce((a, t) => a + t.netPnl, 0);
  let eq = 0, peak = 0, maxDd = 0, consec = 0, maxConsec = 0;
  const sorted = [...ts].sort((a, b) => a.exitTime.localeCompare(b.exitTime));
  for (const t of sorted) { eq += t.netPnl; peak = Math.max(peak, eq); maxDd = Math.max(maxDd, peak - eq); consec = t.netPnl <= 0 ? consec + 1 : 0; maxConsec = Math.max(maxConsec, consec); }
  return {
    trades: n, winRate: n ? (wins.length / n) * 100 : 0,
    netPnl: ts.reduce((a, t) => a + t.netPnl, 0), grossPnl: ts.reduce((a, t) => a + t.grossPnl, 0),
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0,
    avgWin: wins.length ? gp / wins.length : 0, avgLoss: losses.length ? gl / losses.length : 0,
    expectancy: n ? ts.reduce((a, t) => a + t.netPnl, 0) / n : 0,
    maxDrawdown: maxDd, maxConsecLosses: maxConsec,
    totalCharges: ts.reduce((a, t) => a + t.charges, 0),
  };
}

// ---------- outputs ----------
const OUT = process.env.OUT_DIR ?? "data/backtest"; mkdirSync(OUT, { recursive: true });
const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
writeFileSync(OUT + "/trades.csv",
  "strategy,date,side,moneyness,signal_time,entry_time,exit_time,exit_reason,entry_premium,exit_premium,sl_premium,target_premium,lots,lot_size,gross_pnl,charges,net_pnl,underlying_entry\n" +
  trades.map((t) => [t.strategy, t.date, t.side, t.moneyness, t.signalTime, t.entryTime ?? "", t.exitTime, t.exitReason, t.entryPx.toFixed(2), t.exitPx.toFixed(2), t.slPx.toFixed(2), t.tgtPx.toFixed(2), t.qty, t.lot, t.grossPnl.toFixed(2), t.charges.toFixed(2), t.netPnl.toFixed(2), t.underlyingEntry.toFixed(2)].map(esc).join(",")).join("\n"));

const compRows = strategies.flatMap((s) => ["ATM", "ITM"].map((m) => ({ strategy: `${s}-${m}`, ...stats(trades.filter((t) => t.strategy === `${s}-${m}`)) })));
const stratOnly = strategies.map((s) => ({ strategy: s, ...stats(trades.filter((t) => t.strategy.startsWith(`${s}-`))) }));
writeFileSync(OUT + "/strategy_comparison.csv",
  "strategy,trades,win_rate_pct,net_pnl,gross_pnl,profit_factor,avg_win,avg_loss,expectancy,max_drawdown,max_consec_losses,total_charges\n" +
  [...stratOnly, ...compRows].map((r) => [r.strategy, r.trades, r.winRate.toFixed(1), r.netPnl.toFixed(0), r.grossPnl.toFixed(0), r.profitFactor === Infinity ? "inf" : r.profitFactor.toFixed(2), r.avgWin.toFixed(0), r.avgLoss.toFixed(0), r.expectancy.toFixed(0), r.maxDrawdown.toFixed(0), r.maxConsecLosses, r.totalCharges.toFixed(0)].join(",")).join("\n"));

// monthly (only ~1 month of data — group by expiry week instead + month)
const monthly = new Map<string, Trade[]>();
for (const t of trades) { const k = t.date.slice(0, 7); (monthly.get(k) ?? monthly.set(k, []).get(k)!).push(t); }
writeFileSync(OUT + "/monthly_performance.csv",
  "month,trades,win_rate_pct,net_pnl,expectancy\n" +
  [...monthly.entries()].sort().map(([m, ts]) => { const s = stats(ts); return [m, s.trades, s.winRate.toFixed(1), s.netPnl.toFixed(0), s.expectancy.toFixed(0)].join(","); }).join("\n"));

const byExpiry = new Map<string, Trade[]>();
for (const t of trades) { /* expiry not stored on trade; approximate by date */ }
// equity curve (all strategies combined + per strategy)
const eqRows: string[] = ["date,cum_pnl_all"];
{
  const byDate = new Map<string, number>();
  for (const t of trades) byDate.set(t.date, (byDate.get(t.date) ?? 0) + t.netPnl);
  let cum = 0;
  for (const d of [...byDate.keys()].sort()) { cum += byDate.get(d)!; eqRows.push(`${d},${cum.toFixed(0)}`); }
}
writeFileSync(OUT + "/equity_curve.csv", eqRows.join("\n"));

// console report
console.log("\n=== STRATEGY COMPARISON (net of charges) ===");
for (const r of [...stratOnly, ...compRows]) {
  console.log(`${r.strategy.padEnd(8)} ${String(r.trades).padStart(4)} tr  win ${r.winRate.toFixed(0).padStart(3)}%  net ₹${Math.round(r.netPnl).toLocaleString("en-IN").padStart(8)}  PF ${r.profitFactor === Infinity ? "inf" : r.profitFactor.toFixed(2)}  exp ₹${Math.round(r.expectancy)}  maxDD ₹${Math.round(r.maxDrawdown)}`);
}
console.log("\nCE vs PE / ATM vs ITM splits:");
for (const side of ["CE", "PE"]) for (const m of ["ATM", "ITM"]) {
  const ts = trades.filter((t) => t.side === side && t.moneyness === m);
  if (ts.length) { const s = stats(ts); console.log(`  ${side} ${m}: ${s.trades} tr, net ₹${Math.round(s.netPnl)}`); }
}
console.log("\nExcluded:", JSON.stringify(excluded));
console.log("Days:", days.length, "| Trades:", trades.length);

// HTML report
const html = `<!doctype html><html><head><meta charset="utf-8"><title>TradePulse Options Backtest</title>
<style>body{font-family:Consolas,monospace;margin:2rem;background:#0f1115;color:#dde}table{border-collapse:collapse;margin:1rem 0}td,th{border:1px solid #333;padding:4px 10px;text-align:right}th{background:#1c2028}h1{color:#7fd}h2{color:#adf}.warn{color:#fc6}</style></head><body>
<h1>NIFTY Options Backtest — real premium data</h1>
<p>Period: ${days[0]} → ${days.at(-1)} (${days.length} trading days) | Contracts: Dec-22/Dec-29 expiries, strikes 24850–26400 | Slippage ₹${SLIP}/side | SL ${SL_PCT * 100}% premium, target ${TARGET_R}R | Max risk ₹${MAX_RISK}/trade | Charges: Zerodha-like assumptions</p>
<p class="warn">⚠ Small sample: ~3 weeks of data, single expiry cycle. Treat all results as exploratory, not predictive.</p>
<h2>Strategy Comparison (net P&L)</h2><table><tr><th>Strategy</th><th>Trades</th><th>Win%</th><th>Net ₹</th><th>PF</th><th>Expectancy ₹</th><th>MaxDD ₹</th><th>MaxConsecL</th></tr>
${[...stratOnly, ...compRows].map((r) => `<tr><td>${r.strategy}</td><td>${r.trades}</td><td>${r.winRate.toFixed(1)}</td><td>${Math.round(r.netPnl)}</td><td>${r.profitFactor === Infinity ? "inf" : r.profitFactor.toFixed(2)}</td><td>${Math.round(r.expectancy)}</td><td>${Math.round(r.maxDrawdown)}</td><td>${r.maxConsecLosses}</td></tr>`).join("")}</table>
<h2>CE vs PE / ATM vs ITM</h2><table><tr><th>Cohort</th><th>Trades</th><th>Net ₹</th><th>Win%</th></tr>
${["CE", "PE"].flatMap((s) => ["ATM", "ITM"].map((m) => { const ts = trades.filter((t) => t.side === s && t.moneyness === m); const st = stats(ts); return ts.length ? `<tr><td>${s} ${m}</td><td>${st.trades}</td><td>${Math.round(st.netPnl)}</td><td>${st.winRate.toFixed(0)}</td></tr>` : ""; })).join("")}</table>
<h2>Excluded / Missing Data</h2><pre>${JSON.stringify(excluded, null, 2)}</pre>
<p>Files: trades.csv, strategy_comparison.csv, monthly_performance.csv, equity_curve.csv</p></body></html>`;
writeFileSync(OUT + "/backtest_report.html", html);
console.log("\nWrote data/backtest/{trades,strategy_comparison,monthly_performance,equity_curve}.csv + backtest_report.html");
