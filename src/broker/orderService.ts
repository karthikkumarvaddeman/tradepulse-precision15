import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { env, kiteConfigured } from "../config/env.js";
import { istDateKey } from "../application/marketClock.js";
import { placeOrder, type KiteCredentials } from "./kiteClient.js";
import type { TradingSignal } from "../domain/types.js";

export type OrderRole = "ENTRY" | "SL" | "TARGET" | "EOD";

export interface OrderRecord {
  orderId: string;
  signalId: string;
  engine: string;
  symbol: string;
  side: "BUY_CALL" | "BUY_PUT";
  exchange: "NFO" | "BFO";
  tradingsymbol: string;
  quantity: number;
  limitPrice: number;
  product: "MIS";
  placedAt: string;
  role?: OrderRole;
  /** SL-M trigger price for protective exits. */
  triggerPrice?: number;
  /** Entry order this exit belongs to. */
  parentOrderId?: string;
  filledQuantity?: number;
  averagePrice?: number;
  status: "PLACED" | "REJECTED" | "UNKNOWN" | "FILLED" | "CANCELLED" | "COMPLETE" | "TRIGGERED";
  statusMessage?: string;
}

export interface AutoTradeGateResult {
  allowed: boolean;
  reason: string;
}

/** Comma-separated engine allowlist. Empty = no engine may auto-trade. */
export function autoTradeEngines(): Set<string> {
  return new Set(env.AUTO_TRADE_ENGINES.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
}

/** Live orders require BOTH flags — mirrors env.isLiveOrderEnabled but reads env live so tests can toggle. */
function liveOrdersAllowed(): boolean {
  return env.LIVE_ORDER_PLACEMENT_ENABLED === "true" && env.KITE_STATIC_IP_CONFIRMED === "true";
}

/** Pure gate check — every condition must pass. Fail-closed by default. */
export function autoTradeGate(signal: TradingSignal, ordersToday: number, now = new Date()): AutoTradeGateResult {
  if (env.AUTO_TRADE_ENABLED !== "true") return { allowed: false, reason: "AUTO_TRADE_ENABLED is not true." };
  if (!liveOrdersAllowed()) return { allowed: false, reason: "Live order placement disabled (LIVE_ORDER_PLACEMENT_ENABLED / KITE_STATIC_IP_CONFIRMED)." };
  if (!kiteConfigured()) return { allowed: false, reason: "Kite credentials not configured." };
  const engine = (signal.engine ?? "").toLowerCase();
  if (!engine || !autoTradeEngines().has(engine)) return { allowed: false, reason: `Engine '${engine || "?"}' not in AUTO_TRADE_ENGINES allowlist.` };
  if (ordersToday >= env.AUTO_TRADE_MAX_TRADES_PER_DAY) return { allowed: false, reason: `Auto-trade daily cap reached (${env.AUTO_TRADE_MAX_TRADES_PER_DAY}).` };
  if (!signal.option || signal.quantity == null || signal.entryLimitPrice == null) return { allowed: false, reason: "Signal missing option/quantity/limit price." };
  void now;
  return { allowed: true, reason: "ok" };
}

/** Persistent record of every auto-placed order (data/orders.json). */
export class OrderBook {
  private readonly filePath: string;
  private records: OrderRecord[] = [];

  constructor(filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { orders?: OrderRecord[] };
        this.records = Array.isArray(parsed.orders) ? parsed.orders : [];
      } catch {
        this.records = [];
      }
    }
  }

  all(): OrderRecord[] {
    return [...this.records];
  }

  forDate(dateKey: string): OrderRecord[] {
    return this.records.filter((r) => istDateKey(new Date(r.placedAt), env.APP_TIMEZONE) === dateKey);
  }

  add(record: OrderRecord): void {
    this.records.push(record);
    this.persist();
  }

  /** Merge a patch into the record for an orderId and persist. */
  update(orderId: string, patch: Partial<OrderRecord>): OrderRecord | null {
    const rec = this.records.find((r) => r.orderId === orderId);
    if (!rec) return null;
    Object.assign(rec, patch);
    this.persist();
    return rec;
  }

  /** All records for a signal (entry + its exits). */
  forSignal(signalId: string): OrderRecord[] {
    return this.records.filter((r) => r.signalId === signalId);
  }

  /** Entry orders still awaiting a broker status (PLACED/UNKNOWN) with a real order id. */
  pendingEntries(): OrderRecord[] {
    return this.records.filter((r) => (r.role ?? "ENTRY") === "ENTRY" && r.orderId !== "" && (r.status === "PLACED" || r.status === "UNKNOWN"));
  }

  /** Exit orders still working at the broker. */
  pendingExits(): OrderRecord[] {
    return this.records.filter((r) => r.role && r.role !== "ENTRY" && r.orderId !== "" && (r.status === "PLACED" || r.status === "TRIGGERED" || r.status === "UNKNOWN"));
  }

  /** Entry records that filled and still have a working exit — open positions. */
  openPositions(): OrderRecord[] {
    return this.records.filter((r) => (r.role ?? "ENTRY") === "ENTRY" && r.status === "FILLED");
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify({ orders: this.records }, null, 2));
  }
}

/**
 * Place the entry LIMIT order for an auto-approved signal.
 * Returns the broker order id, or null on failure (recorded as REJECTED/UNKNOWN).
 * Never retries — an ambiguous failure is recorded, not re-submitted.
 */
export async function placeAutoOrder(
  signal: TradingSignal,
  credentials: KiteCredentials,
  orderBook: OrderBook,
  now = new Date(),
): Promise<{ orderId: string } | { error: string }> {
  const option = signal.option;
  if (!option || signal.quantity == null || signal.entryLimitPrice == null) {
    return { error: "Signal missing option/quantity/limit price." };
  }
  try {
    const { orderId } = await placeOrder(credentials, {
      exchange: option.exchange === "BFO" ? "BFO" : "NFO",
      tradingsymbol: option.tradingsymbol,
      transactionType: "BUY",
      orderType: "LIMIT",
      quantity: signal.quantity,
      product: "MIS",
      price: signal.entryLimitPrice,
      tag: signal.id.slice(0, 8),
    });
    orderBook.add({
      orderId,
      signalId: signal.id,
      engine: signal.engine ?? "unknown",
      symbol: signal.symbol,
      side: signal.action === "BUY_PUT" ? "BUY_PUT" : "BUY_CALL",
      exchange: option.exchange === "BFO" ? "BFO" : "NFO",
      tradingsymbol: option.tradingsymbol,
      quantity: signal.quantity,
      limitPrice: signal.entryLimitPrice,
      product: "MIS",
      placedAt: now.toISOString(),
      status: "PLACED",
    });
    return { orderId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Network/timeout errors are ambiguous — the order may have reached Kite.
    // Record UNKNOWN so it can be reconciled; never auto-retry.
    orderBook.add({
      orderId: "",
      signalId: signal.id,
      engine: signal.engine ?? "unknown",
      symbol: signal.symbol,
      side: signal.action === "BUY_PUT" ? "BUY_PUT" : "BUY_CALL",
      exchange: option.exchange === "BFO" ? "BFO" : "NFO",
      tradingsymbol: option.tradingsymbol,
      quantity: signal.quantity,
      limitPrice: signal.entryLimitPrice,
      product: "MIS",
      placedAt: now.toISOString(),
      status: /timeout|network|fetch|ECONN|socket/i.test(message) ? "UNKNOWN" : "REJECTED",
      statusMessage: message.slice(0, 300),
    });
    return { error: message };
  }
}
