import { env } from "../config/env.js";
import { cancelOrder, fetchQuotes, getOrderStatus, placeOrder, type KiteCredentials, type KiteOrderStatus } from "./kiteClient.js";
import type { OrderBook, OrderRecord } from "./orderService.js";
import type { SignalStore } from "../application/signalStore.js";
import type { TelegramNotifier } from "../notifications/telegram.js";
import { isMarketOpen } from "../application/marketClock.js";

const EOD_EXIT_MINUTES = 15 * 60 + 10; // 15:10 IST — flatten before broker square-off

/** Map a Kite order status string onto our record status. */
function mapStatus(raw: string, role: string): OrderRecord["status"] | null {
  switch (raw) {
    case "COMPLETE": return role === "ENTRY" ? "FILLED" : "COMPLETE";
    case "CANCELLED": return "CANCELLED";
    case "REJECTED": return "REJECTED";
    case "TRIGGER PENDING": return "TRIGGERED";
    case "OPEN":
    case "TRIGGERED":
    case "PUT ORDER REQ RECEIVED":
    case "VALIDATION PENDING":
    case "MODIFY PENDING":
    case "AMO REQ RECEIVED": return "PLACED";
    default: return null; // unknown state — leave record untouched
  }
}

function isWorking(status: OrderRecord["status"]): boolean {
  return status === "PLACED" || status === "TRIGGERED" || status === "UNKNOWN";
}

/**
 * Phase-2 auto-exit manager. Each engine tick it:
 *  1. Polls pending ENTRY orders -> on fill, places SL-M + TARGET exits.
 *  2. Polls working EXIT orders -> on fill, cancels the sibling exit and
 *     books realized P&L through the signal store.
 *  3. At 15:10 IST, flattens any still-open auto position with a marketable
 *     LIMIT sell and cancels working exits.
 *
 * Everything is gated on AUTO_TRADE_ENABLED — with the flag off this is a no-op.
 */
export class AutoExitManager {
  constructor(
    private readonly credentials: KiteCredentials,
    private readonly orderBook: OrderBook,
    private readonly store: SignalStore,
    private readonly telegram: TelegramNotifier | null,
    private readonly timeZone: string,
  ) {}

  async tick(now: Date): Promise<void> {
    if (env.AUTO_TRADE_ENABLED !== "true") return;
    if (!isMarketOpen(now, this.timeZone) && !this.eodWindow(now)) return;
    await this.reconcileEntries(now);
    await this.reconcileExits(now);
    if (this.eodWindow(now)) await this.flattenOpenPositions(now);
  }

  private eodWindow(now: Date): boolean {
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = hm.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0) >= EOD_EXIT_MINUTES;
  }

  // ---------- 1. Entry fill -> place exits ----------

  private async reconcileEntries(now: Date): Promise<void> {
    for (const entry of this.orderBook.pendingEntries()) {
      if (!entry.orderId) continue;
      let st: KiteOrderStatus | null;
      try {
        st = await getOrderStatus(this.credentials, entry.orderId);
      } catch {
        continue; // transient — retry next tick
      }
      if (!st) continue;
      const mapped = mapStatus(st.status, "ENTRY");
      if (!mapped) continue;
      if (mapped === "FILLED") {
        this.orderBook.update(entry.orderId, {
          status: "FILLED",
          filledQuantity: st.filledQuantity,
          averagePrice: st.averagePrice,
        });
        await this.placeExits(entry, st.filledQuantity, st.averagePrice, now);
        void this.telegram?.send(`✅ AUTO-ENTRY FILLED — ${entry.tradingsymbol}\nQty ${st.filledQuantity} @ ₹${st.averagePrice.toFixed(2)} | SL+target orders placed`);
      } else if (mapped === "REJECTED" || mapped === "CANCELLED") {
        this.orderBook.update(entry.orderId, { status: mapped, statusMessage: st.statusMessage });
        void this.telegram?.send(`❌ AUTO-ENTRY ${mapped} — ${entry.tradingsymbol}\n${st.statusMessage ?? st.status} | signal stays available for manual entry`);
      } else {
        this.orderBook.update(entry.orderId, { status: mapped });
      }
    }
  }

  private async placeExits(entry: OrderRecord, filledQty: number, avgPrice: number, now: Date): Promise<void> {
    const signal = this.store.all().find((s) => s.id === entry.signalId);
    if (!signal || filledQty <= 0) return;
    const sl = signal.stopLossPremium;
    const tgt = signal.targetPremium;
    const side = "SELL" as const;
    const base = {
      exchange: entry.exchange,
      tradingsymbol: entry.tradingsymbol,
      transactionType: side,
      quantity: filledQty,
      product: "MIS" as const,
      tag: entry.signalId.slice(0, 8),
    };
    // Protective stop: SL-M triggers a market sell when premium hits the stop.
    if (sl != null && Number.isFinite(sl) && sl > 0) {
      try {
        const { orderId } = await placeOrder(this.credentials, { ...base, orderType: "SL-M", triggerPrice: roundTick(sl, signal.option?.tickSize ?? 0.05, "down"), price: 0 });
        this.orderBook.add({
          orderId, signalId: entry.signalId, engine: entry.engine, symbol: entry.symbol,
          side: entry.side, exchange: entry.exchange, tradingsymbol: entry.tradingsymbol,
          quantity: filledQty, limitPrice: sl, product: "MIS", placedAt: now.toISOString(),
          role: "SL", triggerPrice: sl, parentOrderId: entry.orderId, status: "PLACED",
        });
      } catch (error) {
        void this.telegram?.send(`⚠️ AUTO-SL FAILED — ${entry.tradingsymbol}: ${errMsg(error)}. Position is UNPROTECTED — manage manually!`);
      }
    }
    // Profit target: LIMIT sell at the premium target.
    if (tgt != null && Number.isFinite(tgt) && tgt > 0) {
      try {
        const { orderId } = await placeOrder(this.credentials, { ...base, orderType: "LIMIT", price: roundTick(tgt, signal.option?.tickSize ?? 0.05, "up") });
        this.orderBook.add({
          orderId, signalId: entry.signalId, engine: entry.engine, symbol: entry.symbol,
          side: entry.side, exchange: entry.exchange, tradingsymbol: entry.tradingsymbol,
          quantity: filledQty, limitPrice: tgt, product: "MIS", placedAt: now.toISOString(),
          role: "TARGET", parentOrderId: entry.orderId, status: "PLACED",
        });
      } catch (error) {
        void this.telegram?.send(`⚠️ AUTO-TARGET FAILED — ${entry.tradingsymbol}: ${errMsg(error)}`);
      }
    }
  }

  // ---------- 2. Exit fills -> close position ----------

  private async reconcileExits(now: Date): Promise<void> {
    for (const exit of this.orderBook.pendingExits()) {
      if (!exit.orderId) continue;
      let st: KiteOrderStatus | null;
      try {
        st = await getOrderStatus(this.credentials, exit.orderId);
      } catch {
        continue;
      }
      if (!st) continue;
      const mapped = mapStatus(st.status, exit.role ?? "TARGET");
      if (!mapped) continue;
      if (mapped === "COMPLETE") {
        this.orderBook.update(exit.orderId, { status: "COMPLETE", filledQuantity: st.filledQuantity, averagePrice: st.averagePrice });
        await this.closePosition(exit, st.averagePrice, now);
      } else if (mapped === "REJECTED" || mapped === "CANCELLED") {
        this.orderBook.update(exit.orderId, { status: mapped, statusMessage: st.statusMessage });
        void this.telegram?.send(`⚠️ AUTO-EXIT ${exit.role} ${mapped} — ${exit.tradingsymbol}: ${st.statusMessage ?? st.status}. Remaining position is UNPROTECTED.`);
      } else {
        this.orderBook.update(exit.orderId, { status: mapped });
      }
    }
  }

  /** An exit filled: cancel the sibling exit, compute P&L, close the signal. */
  private async closePosition(exit: OrderRecord, exitAvg: number, now: Date): Promise<void> {
    const entry = exit.parentOrderId ? this.orderBook.all().find((r) => r.orderId === exit.parentOrderId) : null;
    // Cancel the sibling working exit for the same position.
    for (const sibling of this.orderBook.pendingExits()) {
      if (sibling.parentOrderId === exit.parentOrderId && sibling.orderId !== exit.orderId && isWorking(sibling.status)) {
        try { await cancelOrder(this.credentials, sibling.orderId); } catch { /* may already be done */ }
        this.orderBook.update(sibling.orderId, { status: "CANCELLED" });
      }
    }
    const signal = this.store.all().find((s) => s.id === exit.signalId);
    if (entry?.averagePrice != null && signal) {
      const qty = exit.filledQuantity ?? exit.quantity;
      const pnl = (exitAvg - entry.averagePrice) * qty;
      this.store.close(exit.signalId, pnl, now);
      void this.telegram?.send(`🏁 AUTO-EXIT ${exit.role} FILLED — ${exit.tradingsymbol}\nExit ₹${exitAvg.toFixed(2)} x${qty} | realized P&L ₹${pnl.toFixed(0)} | sibling exit cancelled`);
    }
  }

  // ---------- 3. EOD flatten ----------

  private async flattenOpenPositions(now: Date): Promise<void> {
    for (const entry of this.orderBook.openPositions()) {
      // Skip if a working exit already covers it (it will fill or get cancelled below only if needed).
      const qty = entry.filledQuantity ?? entry.quantity;
      if (qty <= 0) continue;
      // Marketable LIMIT sell at the best bid (fresh quote; recorded price fallback).
      let price = entry.averagePrice ?? entry.limitPrice;
      try {
        const quotes = await fetchQuotes(this.credentials, [`${entry.exchange}:${entry.tradingsymbol}`]);
        const q = quotes[`${entry.exchange}:${entry.tradingsymbol}`];
        price = q?.depth?.buy?.[0]?.price ?? q?.last_price ?? price;
      } catch { /* fall back to recorded price */ }
      try {
        const { orderId } = await placeOrder(this.credentials, {
          exchange: entry.exchange,
          tradingsymbol: entry.tradingsymbol,
          transactionType: "SELL",
          orderType: "LIMIT",
          quantity: qty,
          product: "MIS",
          price: Math.max(0.05, price - (entry.exchange === "NFO" ? 1 : 5)),
          tag: entry.signalId.slice(0, 8),
        });
        this.orderBook.add({
          orderId, signalId: entry.signalId, engine: entry.engine, symbol: entry.symbol,
          side: entry.side, exchange: entry.exchange, tradingsymbol: entry.tradingsymbol,
          quantity: qty, limitPrice: price, product: "MIS", placedAt: now.toISOString(),
          role: "EOD", parentOrderId: entry.orderId, status: "PLACED",
        });
        // Cancel the now-redundant SL/TARGET exits so they can't double-sell.
        for (const exit of this.orderBook.pendingExits()) {
          if (exit.parentOrderId === entry.orderId && exit.role !== "EOD") {
            try { await cancelOrder(this.credentials, exit.orderId); } catch { /* best effort */ }
            this.orderBook.update(exit.orderId, { status: "CANCELLED" });
          }
        }
        void this.telegram?.send(`⏹ EOD AUTO-EXIT PLACED — ${entry.tradingsymbol} SELL ${qty} @ ~₹${price.toFixed(2)} (protective exits cancelled)`);
      } catch (error) {
        void this.telegram?.send(`🚨 EOD AUTO-EXIT FAILED — ${entry.tradingsymbol}: ${errMsg(error)}. CLOSE MANUALLY NOW.`);
      }
    }
  }
}

function roundTick(price: number, tick: number, dir: "up" | "down"): number {
  if (!(tick > 0)) return price;
  const f = price / tick;
  return (dir === "up" ? Math.ceil(f) : Math.floor(f)) * tick;
}

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200);
}
