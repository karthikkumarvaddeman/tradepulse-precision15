import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StockPaperTrade } from "./signalEngine.js";

export interface TierPaperState {
  open: StockPaperTrade[];
  closed: StockPaperTrade[];
  seen: string[];
}

export interface PaperState {
  date: string;
  tiers: Record<string, TierPaperState>;
}

/** Persists in-memory paper-tier state (open positions, closed trades, dedup sets)
 *  so tsx watch restarts and crashes do not silently drop the day's paper book. */
export class PaperStateStore {
  constructor(private readonly filePath: string) {}

  load(): PaperState | null {
    try {
      if (!existsSync(this.filePath)) return null;
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as PaperState;
      if (!parsed || typeof parsed.date !== "string" || typeof parsed.tiers !== "object" || !parsed.tiers) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  save(state: PaperState): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify(state));
    } catch {
      // persistence failure is non-fatal; trading continues in memory
    }
  }
}
