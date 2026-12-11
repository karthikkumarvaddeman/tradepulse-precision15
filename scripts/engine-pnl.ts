import { readFileSync } from "node:fs";
import path from "node:path";

const file = path.resolve(process.cwd(), "data/signals.json");
const store = JSON.parse(readFileSync(file, "utf8")) as {
  signals: { id: string; reasons?: string[]; symbol: string; action: string }[];
  closedTrades?: { signalId: string; closedAt: string; realizedPnlInr: number; engine?: string }[];
};

const byId = new Map(store.signals.map((s) => [s.id, s]));

function engineOf(sig: { reasons?: string[] } | undefined, recordEngine?: string): string {
  if (recordEngine) return recordEngine;
  const r = (sig?.reasons ?? []).join(" ");
  if (r.includes("Supertrend")) return "supertrend";
  if (r.includes("Swing break")) return "swing8";
  if (r.includes("BB(20")) return "bbband";
  if (r.includes("breakout")) return "breakout";
  if (r.includes("VWAP")) return "vwap";
  if (r.includes("gap")) return "gapfade";
  return "unknown";
}

const groups = new Map<string, { n: number; wins: number; pnl: number }>();
for (const t of store.closedTrades ?? []) {
  const eng = engineOf(byId.get(t.signalId), t.engine);
  const g = groups.get(eng) ?? { n: 0, wins: 0, pnl: 0 };
  g.n++;
  if (t.realizedPnlInr >= 0) g.wins++;
  g.pnl += t.realizedPnlInr;
  groups.set(eng, g);
}

console.log(`${"Engine".padEnd(14)} ${"Trades".padStart(7)} ${"Win%".padStart(7)} ${"Total ₹".padStart(12)} ${"Avg ₹".padStart(10)}`);
console.log("-".repeat(56));
for (const [eng, g] of [...groups.entries()].sort((a, b) => b[1].pnl - a[1].pnl)) {
  console.log(
    eng.padEnd(14),
    String(g.n).padStart(7),
    `${((g.wins / g.n) * 100).toFixed(0)}%`.padStart(7),
    `₹${g.pnl.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`.padStart(12),
    `₹${(g.pnl / g.n).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`.padStart(10),
  );
}
