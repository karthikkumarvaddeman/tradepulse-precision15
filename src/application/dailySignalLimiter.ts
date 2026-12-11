import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { IndexSymbol, TradingSignal } from "../domain/types.js";

interface LimiterStateFile {
  seen?: Record<string, string[]>;
  emitted?: Record<string, string[]>;
}

/** In-memory guard; SignalStore is the durable source restored on startup.
 *  When stateFilePath is given, per-date seen/emitted dedup sets are persisted
 *  so restarts don't re-emit signals for candles already evaluated. */
export class DailySignalLimiter {
  private readonly emittedByDate = new Map<string, Set<string>>();
  private readonly seenByDate = new Map<string, Set<string>>();
  private readonly openSymbols = new Set<IndexSymbol>();

  constructor(
    private readonly maxSignalsPerDay = 2,
    private readonly maxOpenPositions = 1,
    private readonly stateFilePath?: string,
  ) {
    this.loadState();
  }

  private loadState(): void {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.stateFilePath, "utf8")) as LimiterStateFile;
      for (const [date, keys] of Object.entries(parsed.seen ?? {})) {
        if (Array.isArray(keys)) this.seenByDate.set(date, new Set(keys.filter((k) => typeof k === "string")));
      }
      for (const [date, keys] of Object.entries(parsed.emitted ?? {})) {
        if (Array.isArray(keys)) this.emittedByDate.set(date, new Set(keys.filter((k) => typeof k === "string")));
      }
    } catch {
      // damaged state file must not block the engine — start clean
    }
  }

  private persistState(): void {
    if (!this.stateFilePath) return;
    try {
      mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload: LimiterStateFile = {
        seen: Object.fromEntries([...this.seenByDate.entries()].map(([d, s]) => [d, [...s]])),
        emitted: Object.fromEntries([...this.emittedByDate.entries()].map(([d, s]) => [d, [...s]])),
      };
      writeFileSync(this.stateFilePath, JSON.stringify(payload));
    } catch {
      // persistence failure only risks a duplicate signal after restart — non-fatal
    }
  }

  canEmit(dateKey: string, symbol: IndexSymbol, candleTimestamp: string): boolean {
    const key = `${symbol}:${candleTimestamp}`;
    const seen = this.seenByDate.get(dateKey) ?? new Set<string>();
    const emitted = this.emittedByDate.get(dateKey) ?? new Set<string>();
    return !seen.has(key) && emitted.size < this.maxSignalsPerDay && this.openSymbols.size < this.maxOpenPositions;
  }

  /**
   * Mark an evaluation as seen to suppress repeat notifications for the same
   * candle. Risk-budget skips do not consume the actionable daily quota.
   */
  record(signal: TradingSignal, dateKey: string, countTowardsDailyCap = true): void {
    const key = `${signal.symbol}:${signal.candleTimestamp}`;
    const seen = this.seenByDate.get(dateKey) ?? new Set<string>();
    seen.add(key);
    this.seenByDate.set(dateKey, seen);
    if (countTowardsDailyCap) {
      const emitted = this.emittedByDate.get(dateKey) ?? new Set<string>();
      emitted.add(key);
      this.emittedByDate.set(dateKey, emitted);
    }
    this.persistState();
  }

  markPositionOpen(symbol: IndexSymbol): void { this.openSymbols.add(symbol); }
  markPositionClosed(symbol: IndexSymbol): void { this.openSymbols.delete(symbol); }
}
