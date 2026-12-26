import { readFileSync } from "node:fs";

/**
 * M/W pattern backtest on NIFTY 5-minute candles.
 *
 * W (double bottom -> BUY):  pivotLow L1 -> pivotHigh P -> pivotLow L2 (~= L1)
 *   -> close above P (the "base"/neckline) => BUY next bar open.
 * M (double top -> SELL):    pivotHigh H1 -> pivotLow T -> pivotHigh H2 (~= H1)
 *   -> close below T => SELL next bar open.
 *
 * "Zero as base" interpretation: the middle pivot (P for W, T for M) is the
 * reference/base level — the trade triggers only when price breaks it.
 *
 * Exits: SL beyond the second extreme (L2/H2) minus buffer; TP = 1.5R;
 * time-stop = end of day. One position at a time, non-overlapping patterns.
 */

interface Bar { t: string; o: number; h: number; l: number; c: number }

const csv = readFileSync("data/NIFTY-minute-180d.csv", "utf8").trim().split("\n");
const mins: Bar[] = csv.slice(1).map((line) => {
  const [t, o, h, l, c] = line.split(",");
  return { t: t!, o: +o!, h: +h!, l: +l!, c: +c! };
});

// resample 1m -> 5m
const bars: Bar[] = [];
for (let i = 0; i < mins.length; i += 5) {
  const chunk = mins.slice(i, i + 5);
  if (chunk.length < 5) continue;
  bars.push({
    t: chunk[0]!.t, o: chunk[0]!.o,
    h: Math.max(...chunk.map((b) => b.h)), l: Math.min(...chunk.map((b) => b.l)),
    c: chunk[chunk.length - 1]!.c,
  });
}
console.log(`5m bars: ${bars.length} (${bars[0]!.t} -> ${bars.at(-1)!.t})`);

const K = 3;                 // pivot window each side
const TOL = 0.003;           // second extreme within 0.3% of first
const R_MULT = 1.5;
const BUF = 0.0005;          // SL buffer beyond extreme

function pivots(arr: Bar[]): { low: number[]; high: number[] } {
  const low: number[] = [], high: number[] = [];
  for (let i = K; i < arr.length - K; i++) {
    const b = arr[i]!;
    let isLow = true, isHigh = true;
    for (let j = i - K; j <= i + K; j++) {
      if (j === i) continue;
      if (arr[j]!.l < b.l) isLow = false;
      if (arr[j]!.h > b.h) isHigh = false;
    }
    if (isLow) low.push(i);
    if (isHigh) high.push(i);
  }
  return { low, high };
}

const dayOf = (t: string) => t.slice(0, 10);
const piv = pivots(bars);

interface Trade { pat: "W" | "M"; dir: 1 | -1; day: string; entryT: string; entry: number; exitT: string; exit: number; reason: string; pnl: number; r: number }
const trades: Trade[] = [];
let busyUntil = -1;

function simulate(entryIdx: number, dir: 1 | -1, sl: number, pat: "W" | "M", day: string): void {
  const entry = bars[entryIdx + 1]!.o; // next bar open
  const risk = Math.abs(entry - sl);
  if (risk <= 0) return;
  const tp = entry + dir * R_MULT * risk;
  let exitIdx = -1, exit = 0, reason = "EOD";
  for (let j = entryIdx + 1; j < bars.length; j++) {
    if (dayOf(bars[j]!.t) !== day) { exitIdx = j - 1; break; }
    const b = bars[j]!;
    if (dir === 1) {
      if (b.l <= sl) { exitIdx = j; exit = sl; reason = "SL"; break; }
      if (b.h >= tp) { exitIdx = j; exit = tp; reason = "TP"; break; }
    } else {
      if (b.h >= sl) { exitIdx = j; exit = sl; reason = "SL"; break; }
      if (b.l <= tp) { exitIdx = j; exit = tp; reason = "TP"; break; }
    }
  }
  if (exitIdx < 0) { exitIdx = bars.length - 1; exit = bars[exitIdx]!.c; }
  if (!exit) exit = bars[exitIdx]!.c;
  const pnl = dir * (exit - entry);
  trades.push({ pat, dir, day, entryT: bars[entryIdx]!.t, entry, exitT: bars[exitIdx]!.t, exit, reason, pnl, r: pnl / risk });
  busyUntil = exitIdx;
}

// scan for patterns — combined pivot stream in time order
const stream: { idx: number; type: "L" | "H" }[] = [
  ...piv.low.map((i) => ({ idx: i, type: "L" as const })),
  ...piv.high.map((i) => ({ idx: i, type: "H" as const })),
].sort((a, b) => a.idx - b.idx);

for (let s = 0; s < stream.length - 2; s++) {
  const [a, b, c] = [stream[s]!, stream[s + 1]!, stream[s + 2]!];
  if (busyUntil >= a.idx) continue;
  const day = dayOf(bars[a.idx]!.t);
  if (dayOf(bars[c.idx]!.t) !== day) continue; // same-day patterns only

  if (a.type === "L" && b.type === "H" && c.type === "L") {
    // W: two lows around middle high
    const L1 = bars[a.idx]!.l, L2 = bars[c.idx]!.l, P = bars[b.idx]!.h;
    if (Math.abs(L2 - L1) / L1 > TOL) continue;
    if (P <= Math.max(L1, L2)) continue;
    // entry: first close above P after c.idx
    for (let j = c.idx + 1; j < Math.min(c.idx + 20, bars.length); j++) {
      if (dayOf(bars[j]!.t) !== day) break;
      if (bars[j]!.c > P) {
        const sl = Math.min(L1, L2) * (1 - BUF);
        simulate(j, 1, sl, "W", day);
        break;
      }
      if (bars[j]!.l < Math.min(L1, L2) * (1 - BUF)) break; // pattern failed
    }
  } else if (a.type === "H" && b.type === "L" && c.type === "H") {
    // M: two highs around middle low
    const H1 = bars[a.idx]!.h, H2 = bars[c.idx]!.h, T = bars[b.idx]!.l;
    if (Math.abs(H2 - H1) / H1 > TOL) continue;
    if (T >= Math.min(H1, H2)) continue;
    for (let j = c.idx + 1; j < Math.min(c.idx + 20, bars.length); j++) {
      if (dayOf(bars[j]!.t) !== day) break;
      if (bars[j]!.c < T) {
        const sl = Math.max(H1, H2) * (1 + BUF);
        simulate(j, -1, sl, "M", day);
        break;
      }
      if (bars[j]!.h > Math.max(H1, H2) * (1 + BUF)) break;
    }
  }
}

// ---- results ----
const wins = trades.filter((t) => t.pnl > 0);
const losses = trades.filter((t) => t.pnl <= 0);
const net = trades.reduce((a, t) => a + t.pnl, 0);
const grossW = wins.reduce((a, t) => a + t.pnl, 0), grossL = -losses.reduce((a, t) => a + t.pnl, 0);
console.log(`\n=== M/W BACKTEST — NIFTY 5m, ${bars[0]!.t.slice(0, 10)} -> ${bars.at(-1)!.t.slice(0, 10)} ===`);
console.log(`trades=${trades.length} | W=${trades.filter(t=>t.pat==="W").length} M=${trades.filter(t=>t.pat==="M").length}`);
console.log(`win%=${(100*wins.length/trades.length).toFixed(1)} | net=${net.toFixed(1)} pts | avg=${(net/trades.length).toFixed(2)} pts/trade`);
console.log(`PF=${grossL>0?(grossW/grossL).toFixed(2):"inf"} | grossW=${grossW.toFixed(0)} grossL=${grossL.toFixed(0)}`);
const byReason = new Map<string, { n: number; pnl: number }>();
for (const t of trades) { const b = byReason.get(t.reason) ?? { n: 0, pnl: 0 }; b.n++; b.pnl += t.pnl; byReason.set(t.reason, b); }
console.log("exits:", [...byReason.entries()].map(([k, v]) => `${k}:${v.n}(${v.pnl.toFixed(0)})`).join(" "));
const byPat = new Map<string, { n: number; pnl: number; w: number }>();
for (const t of trades) { const b = byPat.get(t.pat) ?? { n: 0, pnl: 0, w: 0 }; b.n++; b.pnl += t.pnl; if (t.pnl > 0) b.w++; byPat.set(t.pat, b); }
for (const [k, v] of byPat) console.log(`${k}: n=${v.n} win=${v.w} pnl=${v.pnl.toFixed(1)} avg=${(v.pnl/v.n).toFixed(2)}`);
console.log("\nlast 10 trades:");
for (const t of trades.slice(-10)) console.log(` ${t.day} ${t.pat} entry=${t.entry.toFixed(1)} exit=${t.exit.toFixed(1)} ${t.reason} pnl=${t.pnl.toFixed(1)} (${t.entryT.slice(11,16)}->${t.exitT.slice(11,16)})`);
