import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";
import { completedCandles } from "../src/application/marketClock.js";
import { adx } from "../src/indicators/indicators.js";
import { readFileSync } from "node:fs";
import type { Candle, IndexSymbol } from "../src/domain/types.js";

const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const store = JSON.parse(readFileSync("data/signals.json", "utf8"));
const signals: any[] = store.signals ?? store;
const trades: any[] = store.closedTrades ?? [];
const toCandle = (k: KiteCandle): Candle => ({ timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true });

const byId = new Map(signals.map((s) => [s.id, s]));
const rows: { date: string; sym: string; engine: string; pnl: number; adx: number | null; diPlus: number; diMinus: number }[] = [];

for (const t of trades) {
  const s = byId.get(t.signalId);
  if (!s?.candleTimestamp) continue;
  const sym = s.symbol as IndexSymbol;
  const ex = sym === "NIFTY" ? "NSE" : "BSE";
  try {
    const master = await getInstruments(creds, ex);
    const idx = resolveIndexInstrument(master, sym);
    const candleTs = new Date(s.candleTimestamp);
    const raw = await fetchHistoricalCandles(creds, idx.instrumentToken, "15minute", new Date(candleTs.getTime() - 10 * 86400e3), new Date(candleTs.getTime() + 86400e3), false, "Asia/Kolkata");
    const series = completedCandles(raw.map(toCandle), 15, new Date(candleTs.getTime() + 86400e3));
    // find index of signal candle, compute adx on candles up to & incl it
    const idxC = series.findIndex((c) => c.timestamp === s.candleTimestamp);
    if (idxC < 30) { rows.push({ date: t.closedAt.slice(0, 10), sym, engine: s.engine ?? "?", pnl: t.realizedPnlInr, adx: null, diPlus: 0, diMinus: 0 }); continue; }
    const sub = series.slice(0, idxC + 1);
    const a = adx(sub, 14);
    rows.push({ date: t.closedAt.slice(0, 10), sym, engine: s.engine ?? "?", pnl: t.realizedPnlInr, adx: a?.adx ?? null, diPlus: a?.plusDI ?? 0, diMinus: a?.minusDI ?? 0 });
    await new Promise((r) => setTimeout(r, 250));
  } catch (e) { console.log("skip", sym, s.candleTimestamp, String(e).slice(0, 80)); }
}

console.log("date        sym     engine      pnl₹      ADX    +DI   -DI");
for (const r of rows.sort((a, b) => a.date.localeCompare(b.date))) {
  console.log(`${r.date}  ${r.sym.padEnd(7)} ${r.engine.padEnd(11)} ${String(Math.round(r.pnl)).padStart(7)}  ${r.adx == null ? "  n/a" : r.adx.toFixed(1).padStart(5)}  ${r.diPlus.toFixed(1).padStart(5)} ${r.diMinus.toFixed(1).padStart(5)}`);
}
const wins = rows.filter((r) => r.pnl > 0), losses = rows.filter((r) => r.pnl <= 0);
const avg = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
console.log(`\nWinners avg ADX: ${avg(wins.map((r) => r.adx ?? 0)).toFixed(1)} | Losers avg ADX: ${avg(losses.map((r) => r.adx ?? 0)).toFixed(1)}`);
