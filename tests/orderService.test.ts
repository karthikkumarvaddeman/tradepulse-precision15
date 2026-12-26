import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { env } from "../src/config/env.js";
import { autoTradeGate, autoTradeEngines, OrderBook, type OrderRecord } from "../src/broker/orderService.js";
import type { TradingSignal } from "../src/domain/types.js";

const baseSignal: TradingSignal = {
  id: "sig-1",
  symbol: "NIFTY",
  action: "BUY_CALL",
  status: "CANDIDATE",
  regime: "TRENDING",
  score: 0,
  reasons: [],
  rejectedReasons: [],
  candleTimestamp: "2026-12-23T05:00:00.000Z",
  createdAt: "2026-12-23T05:15:00.000Z",
  engine: "mom3",
  quantity: 65,
  entryLimitPrice: 100.5,
  option: {
    exchange: "NFO",
    tradingsymbol: "NIFTY26D2326000CE",
    instrumentToken: 1,
    underlying: "NIFTY",
    optionType: "CE",
    expiry: "2026-12-24",
    strike: 26000,
    lotSize: 65,
    tickSize: 0.05,
    ltp: 100,
    bid: 99,
    ask: 100.5,
    volume: 10000,
    openInterest: 5000,
    quoteAsOf: "2026-12-23T05:15:00.000Z",
  },
};

const ENV_KEYS = ["AUTO_TRADE_ENABLED", "AUTO_TRADE_ENGINES", "AUTO_TRADE_MAX_TRADES_PER_DAY", "LIVE_ORDER_PLACEMENT_ENABLED", "KITE_STATIC_IP_CONFIRMED"] as const;
let saved: Record<string, unknown> = {};

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) saved[k] = (env as unknown as Record<string, unknown>)[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) (env as unknown as Record<string, unknown>)[k] = saved[k];
});

function enableAll(engines = "mom3", max = 1) {
  (env as unknown as Record<string, unknown>).AUTO_TRADE_ENABLED = "true";
  (env as unknown as Record<string, unknown>).AUTO_TRADE_ENGINES = engines;
  (env as unknown as Record<string, unknown>).AUTO_TRADE_MAX_TRADES_PER_DAY = max;
  (env as unknown as Record<string, unknown>).LIVE_ORDER_PLACEMENT_ENABLED = "true";
  (env as unknown as Record<string, unknown>).KITE_STATIC_IP_CONFIRMED = "true";
}

describe("autoTradeGate", () => {
  it("denies when AUTO_TRADE_ENABLED is false (default fail-closed)", () => {
    const g = autoTradeGate(baseSignal, 0);
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/AUTO_TRADE_ENABLED/);
  });

  it("denies when live-order flags are off even if auto-trade is enabled", () => {
    (env as unknown as Record<string, unknown>).AUTO_TRADE_ENABLED = "true";
    (env as unknown as Record<string, unknown>).AUTO_TRADE_ENGINES = "mom3";
    const g = autoTradeGate(baseSignal, 0);
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/Live order placement disabled/);
  });

  it("denies engines not in the allowlist", () => {
    enableAll("supertrend");
    const g = autoTradeGate(baseSignal, 0);
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/allowlist/);
  });

  it("denies when the daily auto-trade cap is reached", () => {
    enableAll("mom3", 1);
    const g = autoTradeGate(baseSignal, 1);
    expect(g.allowed).toBe(false);
    expect(g.reason).toMatch(/daily cap/);
  });

  it("denies signals missing order fields", () => {
    enableAll("mom3");
    const g = autoTradeGate({ ...baseSignal, entryLimitPrice: undefined }, 0);
    expect(g.allowed).toBe(false);
  });

  it("allows a fully-gated mom3 signal", () => {
    enableAll("mom3", 2);
    const g = autoTradeGate(baseSignal, 0);
    expect(g.allowed).toBe(true);
  });

  it("parses the engine allowlist case-insensitively", () => {
    enableAll("MOM3, kcbb");
    expect(autoTradeEngines().has("mom3")).toBe(true);
    expect(autoTradeEngines().has("kcbb")).toBe(true);
    expect(autoTradeEngines().has("swing8")).toBe(false);
  });
});

describe("OrderBook", () => {
  it("persists and counts orders per date", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tp-orders-"));
    try {
      const file = path.join(dir, "orders.json");
      const book = new OrderBook(file);
      const rec: OrderRecord = {
        orderId: "OID1", signalId: "s1", engine: "mom3", symbol: "NIFTY",
        side: "BUY_CALL", exchange: "NFO", tradingsymbol: "X", quantity: 65,
        limitPrice: 100, product: "MIS", placedAt: new Date().toISOString(), status: "PLACED",
      };
      book.add(rec);
      const reloaded = new OrderBook(file);
      expect(reloaded.all()).toHaveLength(1);
      const todayKey = new Date().toLocaleDateString("en-CA", { timeZone: env.APP_TIMEZONE });
      expect(reloaded.forDate(todayKey)).toHaveLength(1);
      expect(reloaded.forDate("1999-01-01")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
