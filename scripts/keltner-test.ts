import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, bollinger, ema } from "../src/indicators/indicators.js";
import { completedCandles, isWithinEntryWindow } from "../src/application/marketClock.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const end15 = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchRange(token: number, from: Date, to: Date): Promise<KiteCandle[]> {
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

interface Res { pts: number; trades: number; wins: number }
const blank = (): Res => ({ pts: 0, trades: 0, wins: 0 });
const add = (a: Res, b: { pts: number; won: boolean }) => { a.pts += b.pts; a.trades++; if (b.won) a.wins++; };

function exits(s15: Candle[], entryIdx: number, dir: number, stopDist: number, dayEnd: number) {
  const entry = s15[entryIdx]!.open;
  const stop = entry - dir * stopDist, target = entry + dir * 1.5 * stopDist;
  for (let j = entryIdx; j <= dayEnd && j < s15.length; j++) {
    const cc = s15[j]!;
    if (dir === 1 ? cc.low <= stop : cc.high >= stop) return { pts: dir * (stop - entry), won: false };
    if (dir === 1 ? cc.high >= target : cc.low <= target) return { pts: dir * (target - entry), won: true };
  }
  return { pts: dir * (s15[Math.min(dayEnd, s15.length - 1)]!.close - entry), won: false };
}

// KC: EMA20 ± 2*ATR(10); BB: SMA20 ± 2sd (bollinger() returns upper/lower/middle?)
// squeeze = BB inside KC on prior candle
function kcBands(series: Candle[], idx: number) {
  const win = series.slice(Math.max(0, idx - 60), idx + 1);
  const closes = win.map((c) => c.close);
  const e20 = ema(closes, 20);
  const a10 = atr(win, 10);
  const bb = bollinger(closes, 20, 2);
  if (e20 == null || a10 == null || !bb) return null;
  return {
    kcUp: e20 + 2 * a10, kcLo: e20 - 2 * a10,
    bbUp: bb.upper, bbLo: bb.lower,
  };
}

// returns dir if signal fires at idx
function signal(all: Candle[], i: number, mode: string): number | null {
  const now = kcBands(all, i);
  const prev = kcBands(all, i - 1);
  if (!now || !prev) return null;
  const c = all[i]!, pc = all[i - 1]!;
  const squeezed = prev.bbUp < prev.kcUp && prev.bbLo > prev.kcLo; // BB inside KC = squeeze
  let dir: number | null = null;
  if (mode === "kc-break") {
    // close beyond KC band, prev close inside
    if (pc.close <= prev.kcUp && c.close > now.kcUp) dir = 1;
    else if (pc.close >= prev.kcLo && c.close < now.kcLo) dir = -1;
  } else if (mode === "squeeze-break") {
    // only after squeeze, break of KC
    if (!squeezed) return null;
    if (pc.close <= prev.kcUp && c.close > now.kcUp) dir = 1;
    else if (pc.close >= prev.kcLo && c.close < now.kcLo) dir = -1;
  } else if (mode === "bb-kc-cross") {
    // BB breaks OUT of KC (band expansion) — classic squeeze fire
    const wasIn = prev.bbUp < prev.kcUp && prev.bbLo > prev.kcLo;
    const nowOut = now.bbUp > now.kcUp || now.bbLo < now.kcLo;
    if (!wasIn || !nowOut) return null;
    dir = c.close > (prev.bbUp + prev.kcUp) / 2 ? 1 : -1;
  } else if (mode === "revert") {
    // mean reversion: close outside BB but inside KC -> fade back toward mean
    const aboveBBinKC = c.close > now.bbUp && c.close < now.kcUp;
    const belowBBinKC = c.close < now.bbLo && c.close > now.kcLo;
    if (aboveBBinKC) dir = -1;
    else if (belowBBinKC) dir = 1;
  }
  if (dir == null) return null;
  // candle direction sanity: breakout candle should close in trade direction
  if (dir === 1 && c.close <= c.open) return null;
  if (dir === -1 && c.close >= c.open) return null;
  return dir;
}

async function main() {
  const daysBack = Number(process.argv[2] ?? 240);
  const MODES = ["kc-break", "squeeze-break", "bb-kc-cross", "revert"];
  const res = new Map<string, Res>(MODES.map((m) => [m, blank()]));

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const now = new Date();
    const from = new Date(now.getTime() - (daysBack + 20) * 86400e3);
    const raw = await fetchRange(index.instrumentToken, from, now);
    const all = completedCandles(raw.map(toCandle), 15, now);
    console.log(`${symbol}: ${all.length} candles`);

    const dayStarts: number[] = [];
    for (let i = 1; i < all.length; i++) {
      if (dayKey(end15(all[i]!)) !== dayKey(end15(all[i - 1]!))) dayStarts.push(i);
    }
    for (const ds of dayStarts) {
      if (ds < 100) continue;
      let dayEnd = ds;
      while (dayEnd + 1 < all.length && dayKey(end15(all[dayEnd + 1]!)) === dayKey(end15(all[ds]!))) dayEnd++;
      for (const mode of MODES) {
        const r = res.get(mode)!;
        let busyUntil = -1;
        for (let i = ds + 5; i < dayEnd; i++) {
          if (i <= busyUntil) continue;
          const end = end15(all[i]!);
          if (!isWithinEntryWindow(end, TZ)) continue;
          const dir = signal(all, i, mode);
          if (!dir) continue;
          const atr14 = atr(all.slice(Math.max(0, i - 60), i + 1)) ?? 0;
          if (!(atr14 > 0)) continue;
          const ex = exits(all, i + 1, dir, 1.5 * atr14, dayEnd);
          r.pts += ex.pts; r.trades++; if (ex.won) r.wins++;
          busyUntil = i + 1;
        }
      }
    }
    await sleep(400);
  }

  console.log(`\n=== ${daysBack}d | KC(EMA20,ATR10x2) + BB(20,2) | 15m | 1.5ATR/1.5R/EOD ===`);
  for (const [m, r] of res) {
    const wr = r.trades ? ((r.wins / r.trades) * 100).toFixed(1) : "0.0";
    const avg = r.trades ? (r.pts / r.trades).toFixed(1) : "0.0";
    console.log(`${m.padEnd(14)} ${String(r.trades).padStart(5)} trades  win ${wr.padStart(5)}%  pts ${String(Math.round(r.pts)).padStart(7)}  pts/tr ${avg.padStart(7)}`);
  }
}
main().catch(console.error);
