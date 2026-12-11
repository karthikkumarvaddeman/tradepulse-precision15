import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StockPaperTrade } from "./signalEngine.js";
import { istDateKey } from "./marketClock.js";

const MAX_RECORDS = 5000;

export interface PaperTradeRecord {
  tier: string;
  date: string;
  sym: string;
  action: string;
  entry: number;
  exit: number | null;
  pnlPct: number | null;
  status: string;
  entryTs: string;
  closedAt: string;
}

export interface PaperTierSummary {
  tier: string;
  trades: number;
  wins: number;
  losses: number;
  eod: number;
  winRatePct: number | null;
  totalPnlPct: number;
  avgPnlPct: number | null;
}

/** Persistent log of closed paper trades so daily P&L survives restarts. */
export class PaperTradeLog {
  private records: PaperTradeRecord[] = [];

  constructor(private readonly filePath: string) {
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.filePath)) return;
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as { records?: PaperTradeRecord[] };
      this.records = Array.isArray(parsed.records) ? parsed.records.filter((r) => r && typeof r.sym === "string" && typeof r.tier === "string") : [];
    } catch {
      this.records = [];
    }
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify({ records: this.records.slice(-MAX_RECORDS) }, null, 2));
  }

  record(tier: string, trade: StockPaperTrade, timeZone: string): void {
    const now = new Date();
    this.records.push({
      tier,
      date: istDateKey(now, timeZone),
      sym: trade.sym,
      action: trade.action,
      entry: trade.entry,
      exit: trade.exit ?? null,
      pnlPct: trade.pnlPct ?? null,
      status: trade.status,
      entryTs: trade.entryTs,
      closedAt: now.toISOString(),
    });
    this.persist();
  }

  forDate(dateKey: string): PaperTradeRecord[] {
    return this.records.filter((r) => r.date === dateKey);
  }

  summary(dateKey?: string): PaperTierSummary[] {
    const rows = new Map<string, PaperTradeRecord[]>();
    for (const r of this.records) {
      if (dateKey && r.date !== dateKey) continue;
      const arr = rows.get(r.tier) ?? [];
      arr.push(r);
      rows.set(r.tier, arr);
    }
    return [...rows.entries()].map(([tier, list]) => {
      const decided = list.filter((r) => r.status === "WIN" || r.status === "LOSS");
      const pnlSum = list.reduce((a, r) => a + (r.pnlPct ?? 0), 0);
      return {
        tier,
        trades: list.length,
        wins: list.filter((r) => r.status === "WIN").length,
        losses: list.filter((r) => r.status === "LOSS").length,
        eod: list.filter((r) => r.status === "EOD").length,
        winRatePct: decided.length ? Number(((decided.filter((r) => r.status === "WIN").length / decided.length) * 100).toFixed(1)) : null,
        totalPnlPct: Number(pnlSum.toFixed(2)),
        avgPnlPct: list.length ? Number((pnlSum / list.length).toFixed(2)) : null,
      };
    });
  }
}
