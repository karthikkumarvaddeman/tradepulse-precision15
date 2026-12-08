import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend, ema, rsi, macd } from "../src/indicators/indicators.js";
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

const detectors: Record<string, (s: Candle[], i: number, atr14: number) => Action> = {
  "EMA9x21 cross": (s, i) => {
    if (i < 25) return null;
    const closes = s.map((c) => c.close);
    const e9n = ema(closes.slice(0, i + 1), 9), e21n = ema(closes.slice(0, i + 1), 21);
    const e9p = ema(closes.slice(0, i), 9), e21p = ema(closes.slice(0, i), 21);
    if (e9n == null || e21n == null || e9p == null || e21p == null) return null;
    if (e9p <= e21p && e9n > e21n) return "BUY_CALL";
    if (e9p >= e21p && e9n < e21n) return "BUY_PUT";
    return null;
  },
  "RSI50 cross": (s, i) => {
    if (i < 20) return null;
    const closes = s.map((c) => c.close);
    const rn = rsi(closes.slice(0, i + 1), 14), rp = rsi(closes.slice(0, i), 14);
    if (rn == null || rp == null) return null;
    if (rp <= 50 && rn > 50) return "BUY_CALL";
    if (rp >= 50 && rn < 50) return "BUY_PUT";
    return null;
  },
  "MACD hist flip": (s, i) => {
    if (i < 40) return null;
    const closes = s.map((c) => c.close);
    const mn = macd(closes.slice(0, i + 1)), mp = macd(closes.slice(0, i));
    if (!mn || !mp) return null;
    if (mp.histogram <= 0 && mn.histogram > 0) return "BUY_CALL";
    if (mp.histogram >= 0 && mn.histogram < 0) return "BUY_PUT";
    return null;
  },
  "swing break N=8": (s, i, atr14) => {
    if (i < 10) return null;
    const prior = s.slice(i - 8, i);
    const runHi = Math.max(...prior.map((c) => c.high));
    const runLo = Math.min(...prior.map((c) => c.low));
    const cur = s[i]!.close, prev = s[i - 1]!.close;
    if (s[i]!.high - s[i]!.low < 0.8 * atr14) return null;
    if (prev <= runHi && cur > runHi) return "BUY_CALL";
    if (prev >= runLo && cur < runLo) return "BUY_PUT";
    return null;
  },
  "momentum candle 1.5ATR": (s, i, atr14) => {
    if (i < 1) return null;
    const c = s[i]!;
    if (c.high - c.low < 1.5 * atr14) return null;
    const body = c.close - c.open;
    if (body > 0.6 * (c.high - c.low)) return "BUY_CALL";
    if (body < -0.6 * (c.high - c.low)) return "BUY_PUT";
    return null;
  },
};

function simulate(candles: Candle[], entryIdx: number, action: "BUY_CALL" | "BUY_PUT", entry: number, atr14: number) {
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
  const names = [...Object.keys(detectors), "ST14x3 (baseline)"];
  const results = new Map<string, { standalone: number; n1: number; confirmed: number; nc: number; leadSum: number; leadN: number }>();
  for (const n of names) results.set(n, { standalone: 0, n1: 0, confirmed: 0, nc: 0, leadSum: 0, leadN: 0 });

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

      // full series = trailing 150 prior + today's candles; stDir[k] is causal ST at index k
      const base = Math.min(150, priorAll.length);
      const full = [...priorAll.slice(-base), ...candles];
      const stDir: ("BULLISH" | "BEARISH" | null)[] = new Array(full.length).fill(null);
      for (let k = 14; k < full.length; k++) stDir[k] = supertrend(full.slice(0, k + 1), 14, 3);

      for (let j = 1; j < candles.length - 1; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;
        const idx = base + j;
        if (idx < 60) continue;
        const entryIdx = j + 1;
        if (entryIdx >= candles.length) continue;
        const entry = candles[entryIdx]!.open;

        const stNow = stDir[idx], stPrev = stDir[idx - 1];
        const stFlip = stNow && stPrev && stNow !== stPrev && (c.high - c.low) >= 0.8 * atr14;
        if (stFlip) {
          const action = stNow === "BULLISH" ? "BUY_CALL" : "BUY_PUT";
          const r = results.get("ST14x3 (baseline)")!;
          r.standalone += simulate(candles, entryIdx, action, entry, atr14); r.n1++;
        }

        for (const [name, det] of Object.entries(detectors)) {
          const action = det(full, idx, atr14);
          if (!action) continue;
          const r = results.get(name)!;
          r.standalone += simulate(candles, entryIdx, action, entry, atr14); r.n1++;

          // ST-confirmed: does ST flip to matching direction within next 4 candles?
          const want = action === "BUY_CALL" ? "BULLISH" : "BEARISH";
          for (let k = idx + 1; k <= Math.min(idx + 4, full.length - 1); k++) {
            if (stDir[k] === want && stDir[k - 1] !== want) {
              r.confirmed += simulate(candles, entryIdx, action, entry, atr14); r.nc++;
              r.leadSum += k - idx; r.leadN++;
              break;
            }
          }
        }
      }
    }
    console.log(`${symbol} done`);
  }

  console.log(`\n${"Signal".padEnd(24)} ${"all N".padStart(5)} ${"all pts/tr".padStart(10)} ${"conf N".padStart(7)} ${"conf pts/tr".padStart(12)} ${"avg lead".padStart(9)}`);
  console.log("-".repeat(72));
  const rows = [...results.entries()].map(([name, r]) => ({
    name, n: r.n1,
    avgAll: r.n1 ? r.standalone / r.n1 : 0,
    nc: r.nc,
    avgConf: r.nc ? r.confirmed / r.nc : 0,
    lead: r.leadN ? (r.leadSum / r.leadN).toFixed(1) : "-",
  })).sort((a, b) => b.avgConf - a.avgConf);
  for (const row of rows) {
    console.log(`${row.name.padEnd(24)} ${String(row.n).padStart(5)} ${row.avgAll.toFixed(1).padStart(10)} ${String(row.nc).padStart(7)} ${row.nc ? row.avgConf.toFixed(1) : "-".padStart(12)} ${String(row.lead).padStart(9)}`);
  }
}

main().catch(console.error);
