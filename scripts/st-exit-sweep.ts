import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { atr, supertrend } from "../src/indicators/indicators.js";
import { isMarketOpen, isWithinEntryWindow, completedCandles } from "../src/application/marketClock.js";
import { approximatePOC } from "../src/strategy/altStrategies.js";
import type { Candle } from "../src/domain/types.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });
const candleEnd = (c: Candle) => new Date(Date.parse(c.timestamp) + 15 * 60_000);
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

interface ExitRule {
  name: string;
  stopMult: number;   // initial stop = stopMult * ATR
  targetR: number;    // fixed target = targetR * stopDist (0 = no fixed target)
  trailAfterR: number;// after this much profit (in R), move stop to breakeven+trailMult*ATR trail
  trailMult: number;  // trailing distance in ATR once activated (0 = breakeven only)
  pocFilter: boolean; // require close on correct side of session POC
}

function simulate(candles: Candle[], entryIdx: number, action: "BUY_CALL" | "BUY_PUT", entry: number, atr14: number, rule: ExitRule): { result: string; pnl: number } {
  const dir = action === "BUY_CALL" ? 1 : -1;
  const stopDist = rule.stopMult * atr14;
  let stop = entry - dir * stopDist;
  const fixedTarget = rule.targetR > 0 ? entry + dir * rule.targetR * stopDist : null;
  const beTrigger = rule.trailAfterR > 0 ? entry + dir * rule.trailAfterR * stopDist : null;
  let trailed = false;

  for (let i = entryIdx; i < candles.length; i++) {
    const c = candles[i]!;
    // trail update using candle extremes (conservative: check stop first)
    if (beTrigger && !trailed) {
      const favor = dir === 1 ? c.high : c.low;
      if (dir === 1 ? favor >= beTrigger : favor <= beTrigger) {
        trailed = true;
        stop = rule.trailMult > 0 ? c.close - dir * rule.trailMult * atr14 : entry;
      }
    } else if (trailed && rule.trailMult > 0) {
      // ratchet trail: stop follows price by trailMult*ATR, never loosens
      const candidate = c.close - dir * rule.trailMult * atr14;
      if (dir === 1 ? candidate > stop : candidate < stop) stop = candidate;
    }

    const hitStop = dir === 1 ? c.low <= stop : c.high >= stop;
    const hitTarget = fixedTarget != null && (dir === 1 ? c.high >= fixedTarget : c.low <= fixedTarget);
    if (hitStop) return { result: "LOSS", pnl: dir * (stop - entry) };
    if (hitTarget) return { result: "WIN", pnl: dir * (fixedTarget! - entry) };
  }
  const exit = candles.at(-1)!.close;
  return { result: "EOD", pnl: dir * (exit - entry) };
}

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

async function main() {
  const daysBack = Number(process.argv[2] ?? 300);
  const data = new Map<string, { days: Map<string, Candle[]>; all: Candle[] }>();
  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const ex = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, ex);
    const index = resolveIndexInstrument(master, symbol);
    const raw = await fetchRange(index.instrumentToken, "15minute", new Date(Date.now() - daysBack * 86400e3), new Date(), false);
    const all = completedCandles(raw.map(toCandle), 15, new Date());
    const byDay = new Map<string, Candle[]>();
    for (const c of all) {
      const k = dayKey(candleEnd(c));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }
    data.set(symbol, { days: byDay, all });
  }

  const rules: ExitRule[] = [
    { name: "current 1.5xATR/1.5R", stopMult: 1.5, targetR: 1.5, trailAfterR: 0, trailMult: 0, pocFilter: false },
    { name: "stop1.0/tgt2R", stopMult: 1.0, targetR: 2.0, trailAfterR: 0, trailMult: 0, pocFilter: false },
    { name: "stop1.0/tgt3R", stopMult: 1.0, targetR: 3.0, trailAfterR: 0, trailMult: 0, pocFilter: false },
    { name: "stop2.0/tgt1.5R", stopMult: 2.0, targetR: 1.5, trailAfterR: 0, trailMult: 0, pocFilter: false },
    { name: "BE@1R no trail", stopMult: 1.5, targetR: 0, trailAfterR: 1.0, trailMult: 0, pocFilter: false },
    { name: "BE@1R + 1ATR trail", stopMult: 1.5, targetR: 0, trailAfterR: 1.0, trailMult: 1.0, pocFilter: false },
    { name: "trail 1.5ATR always", stopMult: 1.5, targetR: 0, trailAfterR: 0.5, trailMult: 1.5, pocFilter: false },
    { name: "1.5R + BE@1R", stopMult: 1.5, targetR: 1.5, trailAfterR: 1.0, trailMult: 0, pocFilter: false },
    { name: "POC filter only", stopMult: 1.5, targetR: 1.5, trailAfterR: 0, trailMult: 0, pocFilter: true },
    { name: "POC + BE@1R", stopMult: 1.5, targetR: 0, trailAfterR: 1.0, trailMult: 0, pocFilter: true },
  ];

  const results: { r: ExitRule; pnl: number; n: number; wins: number }[] = rules.map((r) => ({ r, pnl: 0, n: 0, wins: 0 }));

  for (const [symbol, { days, all }] of data) {
    const dayList = [...days.keys()].sort();
    for (let di = 30; di < dayList.length; di++) {
      const date = dayList[di]!;
      const candles = days.get(date)!;
      if (candles.length < 12) continue;
      const dayStart = Date.parse(candles[0]!.timestamp);
      const priorAll = all.filter((c) => Date.parse(c.timestamp) + 15 * 60_000 <= dayStart);
      const atr14 = atr(priorAll.slice(-60)) ?? 0;
      if (!(atr14 > 0)) continue;

      // session POC pool grows through the day
      const sessionPocAt = (j: number) => {
        const pool = candles.slice(0, j + 1);
        return pool.length >= 8 ? approximatePOC(pool, 10) : 0;
      };

      for (let j = 1; j < candles.length; j++) {
        const c = candles[j]!;
        const end = candleEnd(c);
        if (!isMarketOpen(end, TZ) || !isWithinEntryWindow(end, TZ)) continue;

        // ST flip at this candle (same as live stFlipHistWithRange minus range gate? keep range gate)
        const sub = [...priorAll.slice(-150), ...candles.slice(0, j + 1)];
        const stNow = supertrend(sub, 14, 3);
        const stPrev = supertrend(sub.slice(0, -1), 14, 3);
        if (!stNow || !stPrev || stNow === stPrev) continue;
        const range = c.high - c.low;
        if (range < 0.8 * atr14) continue;
        const action: "BUY_CALL" | "BUY_PUT" = stNow === "BULLISH" ? "BUY_CALL" : "BUY_PUT";

        const entryIdx = j + 1;
        if (entryIdx >= candles.length) continue;
        const entry = candles[entryIdx]!.open;

        for (const res of results) {
          if (res.r.pocFilter) {
            const poc = sessionPocAt(j);
            if (poc === 0) continue;
            if (action === "BUY_CALL" && c.close <= poc) continue;
            if (action === "BUY_PUT" && c.close >= poc) continue;
          }
          const { result, pnl } = simulate(candles, entryIdx, action, entry, atr14, res.r);
          res.pnl += pnl; res.n++; if (result === "WIN") res.wins++;
        }
      }
    }
  }

  console.log(`\n${"Exit rule".padEnd(28)} ${"Trades".padStart(6)} ${"Win%".padStart(6)} ${"P&L".padStart(9)} ${"pts/trade".padStart(10)}`);
  console.log("-".repeat(64));
  for (const res of results.sort((a, b) => b.pnl - a.pnl)) {
    const wr = res.n ? ((res.wins / res.n) * 100).toFixed(1) : "0.0";
    const avg = res.n ? (res.pnl / res.n).toFixed(1) : "0.0";
    console.log(`${res.r.name.padEnd(28)} ${String(res.n).padStart(6)} ${wr.padStart(6)} ${String(Math.round(res.pnl)).padStart(9)} ${avg.padStart(10)}`);
  }
}

main().catch(console.error);
