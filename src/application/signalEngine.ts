import crypto from "node:crypto";
import path from "node:path";
import { env, kiteConfigured } from "../config/env.js";
import { updateEnvValue } from "../config/envFile.js";
import { DEFAULTS } from "../config/defaults.js";
import type { Candle, IndexSymbol, MarketSnapshot, OptionCandidate, OptionType, SignalDecision, TradingSignal } from "../domain/types.js";
import { getInstruments, listOptionContracts, nearestExpiry, resolveFuturesInstrument, resolveIndexInstrument, type Instrument } from "../broker/instrumentMaster.js";
import { fetchHistoricalCandles, fetchQuotes, requestAccessToken, type KiteCredentials, type KiteCandle } from "../broker/kiteClient.js";
import { buildFuturesIndicators, buildHourlyIndicators, buildSpotIndicators15m } from "./snapshotBuilder.js";
import { completedCandles, getFoCloseTime, isFoExpiryDay, isMarketOpen, isWithinEntryWindow, istDateKey } from "./marketClock.js";
import { evaluatePrecision15 } from "../strategy/precisionStrategy.js";
import { altEntryAction, approximatePOC, bbBreakout20x1_5, dayHiLoBreakout, pocSignal, stFlipHistWithRange, supertrendFlipAt, swingBreak8, swingBreak8Confirmed } from "../strategy/altStrategies.js";
import { atr, ema, supertrend, vwap } from "../indicators/indicators.js";
import { chooseLiquidOption } from "../options/optionSelector.js";
import { calculateAffordableLots, DEFAULT_RISK_CONFIG, hasHitDailyLossLimit } from "../risk/riskManager.js";
import { DailySignalLimiter } from "./dailySignalLimiter.js";
import { SignalStore } from "./signalStore.js";
import { PaperTradeLog, type PaperTierSummary } from "./paperTradeLog.js";
import { PaperStateStore, type TierPaperState } from "./paperStateStore.js";
import { TelegramNotifier } from "../notifications/telegram.js";

const SYMBOLS: IndexSymbol[] = ["NIFTY", "SENSEX"];
// Nifty 50 equity basket for stock buy/sell alerts (ST flip on 15m, manual execution).
export const NIFTY50: string[] = ["ADANIENT","ADANIPORTS","APOLLOHOSP","ASIANPAINT","AXISBANK","BAJAJ-AUTO","BAJFINANCE","BAJAJFEST","BEL","BHARTIARTL","CIPLA","COALINDIA","DRREDDY","EICHERMOT","GRASIM","HCLTECH","HDFCBANK","HDFCLIFE","HEROMOTOCO","HINDALCO","HINDUNILVR","ICICIBANK","ITC","INDUSINDBK","INFY","JSWSTEEL","KOTAKBANK","LT","M&M","MARUTI","NTPC","NESTLEIND","ONGC","POWERGRID","RELIANCE","SBILIFE","SBIN","SHRIRAMFIN","SUNPHARMA","TCS","TATACONSUM","TATASTEEL","TECHM","TITAN","TRENT","ULTRACEMCO","UNITDSPR","WIPRO"];
const SPOT_EXCHANGE: Record<IndexSymbol, string> = { NIFTY: "NSE", SENSEX: "BSE" };
const FUTURES_EXCHANGE: Record<IndexSymbol, "NFO" | "BFO"> = { NIFTY: "NFO", SENSEX: "BFO" };
const OPTION_RULES = {
  maxSpreadPercent: DEFAULTS.maxSpreadPercent,
  maxQuoteAgeMs: 120_000,
  minimumVolume: 1_000,
  minimumOpenInterest: 500,
};
const ESTIMATED_COSTS_PER_LOT_INR = 60;
const SLIPPAGE_BUFFER_PCT = 0.002;
const SIGNAL_VALIDITY_MINUTES = 30;

export interface SymbolStatus {
  symbol: IndexSymbol;
  evaluatedAt: string | null;
  candleTimestamp: string | null;
  dataAsOf: string | null;
  decision: SignalDecision | null;
  suppressedReason: string | null;
  error: string | null;
}

export interface EngineStatus {
  time: string;
  timeZone: string;
  kiteConfigured: boolean;
  marketOpen: boolean;
  entryWindowOpen: boolean;
  capitalConfigured: boolean;
  dailyRealizedPnlInr: number;
  dailyLossLimitHit: boolean;
  symbols: Record<IndexSymbol, SymbolStatus>;
  latestSignals: Partial<Record<IndexSymbol, TradingSignal>>;
  stockPaper: StockPaperTrade[];
  stockPaperClosed: StockPaperTrade[];
  bbPaper: StockPaperTrade[];
  bbPaperClosed: StockPaperTrade[];
  swingPaper: StockPaperTrade[];
  swingPaperClosed: StockPaperTrade[];
  swing3mPaper: StockPaperTrade[];
  swing3mPaperClosed: StockPaperTrade[];
  futuresPaper: StockPaperTrade[];
  futuresPaperClosed: StockPaperTrade[];
  pocPaper: StockPaperTrade[];
  pocPaperClosed: StockPaperTrade[];
  paperSummary?: PaperTierSummary[];
}

export interface StockPaperTrade {
  sym: string; action: string; entry: number; sl: number; tgt: number;
  entryTs: string; status: "OPEN" | "WIN" | "LOSS" | "EOD";
  pnlPct: number | null; exit?: number;
}

function toCandle(k: KiteCandle): Candle {
  return { timestamp: k.timestamp, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume, complete: true };
}

/** Candles whose 15m completion falls on `now`'s IST date (intraday session pool). */
function sessionCandlesToday(series: Candle[], now: Date, timeZone: string): Candle[] {
  const todayKey = istDateKey(now, timeZone);
  return series.filter((c) => istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), timeZone) === todayKey);
}

function roundToTick(price: number, tickSize: number, round: "up" | "down"): number {
  const ticks = price / tickSize;
  const rounded = round === "up" ? Math.ceil(ticks - 1e-9) : Math.floor(ticks + 1e-9);
  return Number((rounded * tickSize).toFixed(4));
}

function optionTypeFor(action: "BUY_CALL" | "BUY_PUT"): OptionType {
  return action === "BUY_CALL" ? "CE" : "PE";
}

/** Options swing8: no new entries on candles ending after 13:30 IST (300d test: late entries weaker, costs amplify). */
const SWING_OPTIONS_LAST_ENTRY_MIN = 13 * 60 + 30;

function candleEndIstMinutes(c: Candle, timeZone: string): number {
  const end = new Date(Date.parse(c.timestamp) + 15 * 60_000);
  const hm = end.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
  const [h, m] = hm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Aggregate intraday candles (3m) into 15m buckets keyed by IST wall-clock bucket. */
function resampleTo15m(candles: Candle[], candleMinutes: number, timeZone: string): Candle[] {
  const groups = new Map<string, Candle[]>();
  for (const c of candles) {
    const end = new Date(Date.parse(c.timestamp) + candleMinutes * 60_000);
    const date = istDateKey(end, timeZone);
    const hm = end.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [h, m] = hm.split(":").map(Number);
    const bucketMin = Math.floor(((h ?? 0) * 60 + (m ?? 0)) / 15) * 15;
    const key = `${date}|${bucketMin}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(c);
  }
  const out: Candle[] = [];
  for (const arr of groups.values()) {
    arr.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    out.push({
      timestamp: arr[0]!.timestamp,
      open: arr[0]!.open,
      high: Math.max(...arr.map((x) => x.high)),
      low: Math.min(...arr.map((x) => x.low)),
      close: arr.at(-1)!.close,
      volume: arr.reduce((a, x) => a + (x.volume ?? 0), 0),
      complete: true,
    });
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

export class SignalEngine {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private tickInProgress = false;
  private readonly limiter: DailySignalLimiter;
  private readonly statuses = new Map<IndexSymbol, SymbolStatus>();
  private readonly credentials: KiteCredentials;
  private readonly store: SignalStore;
  private readonly telegram: TelegramNotifier | null;
  private readonly timeZone: string;
  private readonly pollMs: number;
  private telegramTimer: NodeJS.Timeout | null = null;
  private telegramOffset = 0;
  private telegramPrimed = false;
  private readonly watchlistSeen = new Set<string>();
  private watchlistDateKey = "";
  private lastBriefAt = 0;
  private lastPreMarketKey = "";
  private stockScanSlot = -1;
  private stockScanDateKey = "";
  private readonly stockSeen = new Set<string>();
  private stockPaperDateKey = "";
  private readonly stockPaper = new Map<string, StockPaperTrade>();
  private readonly stockPaperClosed: StockPaperTrade[] = [];
  private bbPaperDateKey = "";
  private readonly bbPaper = new Map<string, StockPaperTrade>();
  private readonly bbPaperClosed: StockPaperTrade[] = [];
  private readonly bbSeen = new Set<string>();
  private swingPaperDateKey = "";
  private readonly swingPaper = new Map<string, StockPaperTrade>();
  private readonly swingPaperClosed: StockPaperTrade[] = [];
  private readonly swingSeen = new Set<string>();
  private swing3mScanSlot = -1;
  private swing3mPaperDateKey = "";
  private readonly swing3mPaper = new Map<string, StockPaperTrade>();
  private readonly swing3mPaperClosed: StockPaperTrade[] = [];
  private readonly swing3mSeen = new Set<string>();
  private futuresScanSlot = -1;
  private futuresScanDateKey = "";
  private readonly futuresSeen = new Set<string>();
  private readonly futuresPaper = new Map<string, StockPaperTrade>();
  private readonly futuresPaperClosed: StockPaperTrade[] = [];
  private pocScanSlot = -1;
  private pocScanDateKey = "";
  private readonly pocSeen = new Set<string>();
  private readonly pocPaper = new Map<string, StockPaperTrade>();
  private readonly pocPaperClosed: StockPaperTrade[] = [];
  private readonly envFilePath = path.resolve(process.cwd(), ".env");

  private readonly paperLog: PaperTradeLog | null;
  private readonly paperState: PaperStateStore | null;

  constructor(options: { store: SignalStore; pollMs?: number; paperLog?: PaperTradeLog | null; limiterStatePath?: string; paperStatePath?: string }) {
    this.store = options.store;
    this.paperLog = options.paperLog ?? null;
    this.paperState = options.paperStatePath ? new PaperStateStore(options.paperStatePath) : null;
    this.pollMs = options.pollMs ?? 30_000;
    this.credentials = { apiKey: env.KITE_API_KEY ?? "", apiSecret: env.KITE_API_SECRET, accessToken: env.KITE_ACCESS_TOKEN };
    this.timeZone = env.APP_TIMEZONE;
    this.telegram = env.TELEGRAM_ENABLED === "true" && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
      ? new TelegramNotifier({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID })
      : null;
    this.limiter = new DailySignalLimiter(env.MAX_TRADES_PER_DAY, env.MAX_OPEN_RECOMMENDATIONS, options.limiterStatePath);
    for (const symbol of SYMBOLS) {
      this.statuses.set(symbol, { symbol, evaluatedAt: null, candleTimestamp: null, dataAsOf: null, decision: null, suppressedReason: null, error: null });
    }
    this.restoreDailyState();
  }

  private restoreDailyState(): void {
    const today = new Date();
    const todayKey = istDateKey(today, this.timeZone);
    for (const signal of this.store.all()) {
      const signalIsToday = istDateKey(new Date(signal.createdAt), this.timeZone) === todayKey;
      if (signalIsToday && signal.status === "SKIPPED_RISK_BUDGET") {
        this.limiter.record(signal, todayKey, false);
        continue;
      }
      if (signal.status !== "CANDIDATE") continue;
      if (signalIsToday) this.limiter.record(signal, todayKey, true);
      if (!this.store.isClosed(signal.id)) this.limiter.markPositionOpen(signal.symbol);
    }
    this.restorePaperState(todayKey);
  }

  /** Tier table for paper-state persistence: name → live map/closed array/seen set. */
  private paperTiers(): { name: string; map: Map<string, StockPaperTrade>; closed: StockPaperTrade[]; seen: Set<string> }[] {
    return [
      { name: "STOCK", map: this.stockPaper, closed: this.stockPaperClosed, seen: this.stockSeen },
      { name: "BB", map: this.bbPaper, closed: this.bbPaperClosed, seen: this.bbSeen },
      { name: "SWING", map: this.swingPaper, closed: this.swingPaperClosed, seen: this.swingSeen },
      { name: "SWING3M", map: this.swing3mPaper, closed: this.swing3mPaperClosed, seen: this.swing3mSeen },
      { name: "FUTURES", map: this.futuresPaper, closed: this.futuresPaperClosed, seen: this.futuresSeen },
      { name: "POC", map: this.pocPaper, closed: this.pocPaperClosed, seen: this.pocSeen },
    ];
  }

  private restorePaperState(todayKey: string): void {
    const state = this.paperState?.load();
    if (!state || state.date !== todayKey) return;
    for (const tier of this.paperTiers()) {
      const saved = state.tiers[tier.name] as TierPaperState | undefined;
      if (!saved) continue;
      for (const t of saved.open ?? []) {
        if (t && typeof t.sym === "string" && typeof t.entryTs === "string") tier.map.set(`${t.sym}:${t.entryTs}`, t);
      }
      for (const t of saved.closed ?? []) {
        if (t && typeof t.sym === "string") tier.closed.push(t);
      }
      for (const k of saved.seen ?? []) if (typeof k === "string") tier.seen.add(k);
    }
    // Prevent the per-tier daily-reset guards from wiping the restored state.
    this.stockScanDateKey = todayKey; this.stockPaperDateKey = todayKey;
    this.bbPaperDateKey = todayKey;
    this.swingPaperDateKey = todayKey; this.swing3mPaperDateKey = todayKey;
    this.futuresScanDateKey = todayKey; this.pocScanDateKey = todayKey;
  }

  private persistPaperState(): void {
    if (!this.paperState) return;
    const tiers: Record<string, TierPaperState> = {};
    for (const t of this.paperTiers()) {
      tiers[t.name] = { open: [...t.map.values()], closed: [...t.closed], seen: [...t.seen] };
    }
    this.paperState.save({ date: istDateKey(new Date(), this.timeZone), tiers });
  }

  private eodFlattenDateKey = "";

  /**
   * End-of-day flatten for paper tiers. The per-scan EOD checks can never fire:
   * the last 15m candle completes exactly at the 15:30 cash close, when
   * isMarketOpen is already false, so scans stop before seeing it. This runs
   * once per day after 15:30 IST and marks every open paper position EOD at
   * the day's last completed 15m close.
   */
  private async maybeEodFlatten(now: Date): Promise<void> {
    const todayKey = istDateKey(now, this.timeZone);
    if (this.eodFlattenDateKey === todayKey) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    if ((hh ?? 0) * 60 + (mm ?? 0) < 15 * 60 + 30) return;
    const hasOpen = this.paperTiers().some((t) => [...t.map.values()].some((p) => p.status === "OPEN"));
    if (!hasOpen) { this.eodFlattenDateKey = todayKey; return; }
    if (!kiteConfigured()) return; // retry next tick until credentials exist
    const marks = new Map<string, number>();
    for (const symbol of SYMBOLS) {
      try {
        const spotEx = SPOT_EXCHANGE[symbol];
        const master = await getInstruments(this.credentials, spotEx);
        const index = resolveIndexInstrument(master, symbol);
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", new Date(now.getTime() - 3 * 86400e3), now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        const last = series.at(-1);
        if (last) marks.set(symbol, last.close);
      } catch { /* non-fatal; unmarked symbols keep positions open for retry */ }
      await new Promise((r) => setTimeout(r, 250));
    }
    const lines: string[] = [];
    for (const tier of this.paperTiers()) {
      for (const [k, pt] of [...tier.map.entries()]) {
        if (pt.status !== "OPEN") continue;
        const mark = marks.get(pt.sym);
        if (mark == null) continue;
        const dir = pt.action === "BUY_CALL" || pt.action === "BUY" ? 1 : -1;
        pt.status = "EOD";
        pt.exit = mark;
        pt.pnlPct = (dir * (mark - pt.entry) / pt.entry) * 100;
        tier.closed.push({ ...pt });
        this.paperLog?.record(tier.name, pt, this.timeZone);
        tier.map.delete(k);
        lines.push(`${tier.name} ${pt.sym} ${pt.action} → ${mark.toFixed(2)} (${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%)`);
      }
    }
    const stillOpen = this.paperTiers().some((t) => [...t.map.values()].some((p) => p.status === "OPEN"));
    if (!stillOpen) this.eodFlattenDateKey = todayKey;
    this.persistPaperState();
    if (lines.length && this.telegram?.isConfigured) {
      void this.telegram.send(`⏹ EOD PAPER CLOSE — ${lines.length} position(s)\n${lines.join("\n")}`);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.pollMs);
    this.timer.unref?.();
    if (this.telegram?.isConfigured) {
      void this.pollTelegram();
      this.telegramTimer = setInterval(() => void this.pollTelegram(), 10_000);
      this.telegramTimer.unref?.();
    }
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.telegramTimer) clearInterval(this.telegramTimer);
    this.timer = null;
    this.telegramTimer = null;
  }

  /** Persist a fresh Kite access token in memory and in .env so the engine uses it immediately. */
  setAccessToken(accessToken: string): void {
    this.credentials.accessToken = accessToken;
    env.KITE_ACCESS_TOKEN = accessToken;
    updateEnvValue(this.envFilePath, "KITE_ACCESS_TOKEN", accessToken);
  }

  private async pollTelegram(): Promise<void> {
    if (!this.telegram?.isConfigured) return;
    try {
      const updates = await this.telegram.getUpdates(this.telegramOffset);
      if (!this.telegramPrimed) {
        // discard backlog so old chat messages are not treated as commands
        this.telegramPrimed = true;
        if (updates.length) this.telegramOffset = updates[updates.length - 1]!.update_id + 1;
        return;
      }
      for (const update of updates) {
        this.telegramOffset = update.update_id + 1;
        const message = update.message;
        if (!message?.text) continue;
        if (String(message.chat.id) !== String(env.TELEGRAM_CHAT_ID)) continue;
        await this.handleTelegramMessage(message.text.trim());
      }
    } catch {
      // polling failure is non-fatal; try again next interval
    }
  }

  private async handleTelegramMessage(text: string): Promise<void> {
    if (!this.telegram) return;
    if (text === "/status") {
      const st = this.status();
      const lines = SYMBOLS.map((sym) => {
        const s = st.symbols[sym];
        return `${sym}: ${s.decision ? `${s.decision.action} (score ${s.decision.score})` : s.error ?? "evaluating"} | data ${s.dataAsOf ?? "—"}`;
      });
      await this.telegram.send(["TradePulse status", `Market ${st.marketOpen ? "open" : "closed"} · entry window ${st.entryWindowOpen ? "open" : "closed"}`, ...lines].join("\n"));
      return;
    }
    const result = await this.exchangeRequestToken(text);
    if (result.ok) {
      await this.telegram.send(`✅ Kite login successful (${result.userId}). Access token saved to .env — signals resume on the next poll.`);
    } else {
      await this.telegram.send(`❌ Token exchange failed: ${result.error}\nSend the request_token from the Zerodha redirect URL and try again.`);
    }
  }

  /** Exchange a Kite request_token for a daily access token. Saves to .env on success. */
  async exchangeRequestToken(requestToken: string): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
    if (!env.KITE_API_KEY || !env.KITE_API_SECRET) {
      return { ok: false, error: "KITE_API_KEY or KITE_API_SECRET is missing in .env." };
    }
    try {
      const result = await requestAccessToken(
        { apiKey: env.KITE_API_KEY, apiSecret: env.KITE_API_SECRET },
        requestToken,
      );
      this.setAccessToken(result.accessToken);
      return { ok: true, userId: result.userId };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  status(): EngineStatus {
    const symbols = {} as Record<IndexSymbol, SymbolStatus>;
    for (const symbol of SYMBOLS) symbols[symbol] = { ...this.statuses.get(symbol)! };
    const now = new Date();
    const capitalConfigured = env.TRADING_CAPITAL_INR > 0 && env.TRADING_CAPITAL_INR < env.MAX_CAPITAL_INR;
    const dailyRealizedPnlInr = this.store.dailyRealizedPnl(now, this.timeZone);
    return {
      time: now.toISOString(),
      timeZone: this.timeZone,
      kiteConfigured: kiteConfigured(),
      marketOpen: isMarketOpen(now, this.timeZone),
      entryWindowOpen: isWithinEntryWindow(now, this.timeZone),
      capitalConfigured,
      dailyRealizedPnlInr,
      dailyLossLimitHit: capitalConfigured && hasHitDailyLossLimit(env.TRADING_CAPITAL_INR, dailyRealizedPnlInr, env.MAX_DAILY_LOSS_PERCENT),
      symbols,
      latestSignals: Object.fromEntries(this.store.latestBySymbol()),
      stockPaper: [...this.stockPaper.values()],
      stockPaperClosed: [...this.stockPaperClosed],
      bbPaper: [...this.bbPaper.values()],
      bbPaperClosed: [...this.bbPaperClosed],
      swingPaper: [...this.swingPaper.values()],
      swingPaperClosed: [...this.swingPaperClosed],
      swing3mPaper: [...this.swing3mPaper.values()],
      swing3mPaperClosed: [...this.swing3mPaperClosed],
      futuresPaper: [...this.futuresPaper.values()],
      futuresPaperClosed: [...this.futuresPaperClosed],
      pocPaper: [...this.pocPaper.values()],
      pocPaperClosed: [...this.pocPaperClosed],
      paperSummary: this.paperLog?.summary(istDateKey(now, this.timeZone)),
    };
  }

  closeSignal(id: string, realizedPnlInr: number): boolean {
    const closed = this.store.close(id, realizedPnlInr);
    if (closed) {
      const signal = this.store.all().find((s) => s.id === id);
      if (signal) this.limiter.markPositionClosed(signal.symbol);
    }
    return closed;
  }

  dismissSignal(id: string): boolean {
    const dismissed = this.store.dismiss(id);
    if (dismissed) {
      const signal = this.store.all().find((s) => s.id === id);
      if (signal) this.limiter.markPositionClosed(signal.symbol);
    }
    return dismissed;
  }

  async tick(): Promise<void> {
    // Avoid overlapping poll cycles and process symbols sequentially. Both
    // guards matter: option quote requests are asynchronous, so parallel
    // NIFTY/SENSEX evaluation could otherwise pass the one-open gate twice.
    if (!this.running || this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      for (const symbol of SYMBOLS) {
        try {
          await this.evaluateSymbol(symbol);
        } catch (error) {
          const status = this.statuses.get(symbol)!;
          status.error = error instanceof Error ? error.message : String(error);
          status.evaluatedAt = new Date().toISOString();
        }
      }
      await this.updatePaperTrades(new Date());
      await this.updateWatchlist(new Date());
      await this.maybeMarketBrief(new Date());
      await this.maybePreMarketBrief(new Date());
      await this.maybeStockScan(new Date());
      await this.maybeBBScan(new Date());
      await this.maybeSwingScan(new Date());
      await this.maybeSwing3mScan(new Date());
      await this.maybeFuturesScan(new Date());
      await this.maybePOCScan(new Date());
      await this.maybeEodFlatten(new Date());
    } finally {
      this.tickInProgress = false;
    }
  }

  private async evaluateSymbol(symbol: IndexSymbol): Promise<void> {
    const status = this.statuses.get(symbol)!;
    status.error = null;
    status.suppressedReason = null;
    if (!kiteConfigured()) {
      status.error = "Kite credentials are not configured (KITE_API_KEY / KITE_ACCESS_TOKEN).";
      status.evaluatedAt = new Date().toISOString();
      return;
    }
    const now = new Date();
    const spotExchange = SPOT_EXCHANGE[symbol];
    const futuresExchange = FUTURES_EXCHANGE[symbol];

    const [spotMaster, futuresMaster] = await Promise.all([
      getInstruments(this.credentials, spotExchange),
      getInstruments(this.credentials, futuresExchange),
    ]);
    const indexInstrument = resolveIndexInstrument(spotMaster, symbol);
    const futuresInstrument = resolveFuturesInstrument(futuresMaster, symbol, now);

    const from15m = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const from1h = new Date(now.getTime() - 80 * 24 * 60 * 60 * 1000);
    const [spot15Raw, spot1hRaw, futures15Raw] = await Promise.all([
      fetchHistoricalCandles(this.credentials, indexInstrument.instrumentToken, "15minute", from15m, now, false, this.timeZone),
      fetchHistoricalCandles(this.credentials, indexInstrument.instrumentToken, "60minute", from1h, now, false, this.timeZone),
      fetchHistoricalCandles(this.credentials, futuresInstrument.instrumentToken, "15minute", from15m, now, true, this.timeZone),
    ]);
    // Historical endpoints may include the still-forming candle. Exclude it
    // before exposing the series to any strategy or trigger validation.
    const spot15m = completedCandles(spot15Raw.map(toCandle), 15, now);
    const spot1h = completedCandles(spot1hRaw.map(toCandle), 60, now);
    const futures15m = completedCandles(futures15Raw.map(toCandle), 15, now);

    const spotIndicators15m = buildSpotIndicators15m(spot15m, now);
    const spotIndicators1h = buildHourlyIndicators(spot1h, now);
    const futuresIndicators15m = buildFuturesIndicators(futures15m, now, this.timeZone);
    status.evaluatedAt = now.toISOString();
    if (!spotIndicators15m || !spotIndicators1h || !futuresIndicators15m) {
      status.decision = null;
      status.error = "Insufficient candle history or invalid indicator data (warm-up or stale feed).";
      return;
    }

    const snapshot: MarketSnapshot = {
      symbol,
      spot15m, spot1h, futures15m,
      spotIndicators15m, spotIndicators1h, futuresIndicators15m,
      marketOpen: isMarketOpen(now, this.timeZone),
    };

    if (env.STRATEGY_MODE !== "precision15") {
      const byDay = new Map<string, Candle[]>();
      for (const c of spot15m) {
        const k = istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), this.timeZone);
        const arr = byDay.get(k) ?? [];
        arr.push(c);
        byDay.set(k, arr);
      }
      const dayKeys = [...byDay.keys()].sort();
      const todayCandles = byDay.get(dayKeys.at(-1) ?? "") ?? [];
      const prevDayCandles = dayKeys.length > 1 ? byDay.get(dayKeys.at(-2)!) ?? [] : [];
      const prevDayClose = prevDayCandles.length ? prevDayCandles.at(-1)!.close : todayCandles[0]?.open ?? 0;
      const prevDayOpen = prevDayCandles.length ? prevDayCandles[0]!.open : prevDayClose;
      const prevDayRetPct = prevDayOpen > 0 ? (prevDayClose - prevDayOpen) / prevDayOpen : 0;
      const candleTs = spotIndicators15m.candleTimestamp;
      const latestCandleEnd = new Date(Date.parse(candleTs) + 15 * 60_000);
      const istHM = latestCandleEnd.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [ih, im] = istHM.split(":").map(Number);
      const latestCandleEndMinutes = (ih ?? 0) * 60 + (im ?? 0);
      const altDateKey = istDateKey(now, this.timeZone);
      let altAction: ReturnType<typeof altEntryAction> = null;
      let triggerCandleTs = candleTs;
      let catchUp = false;
      let altTriggerKind: "supertrend" | "breakout" | "swing8" | null = null;
      if (env.STRATEGY_MODE === "supertrend" && snapshot.marketOpen) {
        // Catch-up scan: walk every completed candle today so a flip that
        // occurred while the engine had no valid data (e.g. expired Kite
        // token) still produces a signal, marked as a late catch-up.
        const dayStartIdx = Math.max(0, spot15m.length - todayCandles.length);
        // Flip-validity filter (180d analysis): ignore flips on candles whose
        // range < 0.8x ATR — quiet-tape flips carried ~all of the edge.
        const dayAtr = atr(spot15m.slice(Math.max(0, dayStartIdx - 60), dayStartIdx));
        for (let i = dayStartIdx; i < spot15m.length; i++) {
          const flipA = supertrendFlipAt(spot15m, i);
          const bbA = flipA ? null : (env.INCLUDE_BREAKOUTS === "true" ? dayHiLoBreakout(todayCandles, i - dayStartIdx) : null);
          const swA = (flipA || bbA || env.SWING_SIGNALS_ENABLED !== "true" || dayAtr == null || !(dayAtr > 0) || candleEndIstMinutes(spot15m[i]!, this.timeZone) > SWING_OPTIONS_LAST_ENTRY_MIN)
            ? null
            : swingBreak8Confirmed(spot15m, i, dayAtr);
          const a = flipA ?? bbA ?? swA;
          if (!a) continue;
          const fc = spot15m[i]!;
          // Range filter applies to flips only (breakout candles are large by nature)
          if (flipA && dayAtr != null && dayAtr > 0 && (fc.high - fc.low) < 0.8 * dayAtr) continue;
          const ts = fc.timestamp;
          const candleEnd = new Date(Date.parse(ts) + 15 * 60_000);
          if (!isWithinEntryWindow(candleEnd, this.timeZone)) continue;
          if (!this.limiter.canEmit(altDateKey, symbol, ts)) continue;
          altAction = a;
          altTriggerKind = flipA ? "supertrend" : bbA ? "breakout" : "swing8";
          triggerCandleTs = ts;
          catchUp = ts !== candleTs;
          break;
        }
      } else {
        altAction = snapshot.marketOpen
          ? altEntryAction(env.STRATEGY_MODE, todayCandles, prevDayClose, futuresIndicators15m.vwap, latestCandleEndMinutes, prevDayRetPct, spot15m)
          : null;
      }
      status.decision = altAction
        ? { action: altAction, regime: "UNCLEAR", score: 0, reasons: [`STRATEGY_MODE=${env.STRATEGY_MODE} — underlying-level entry, no option contract`], rejectedReasons: [] }
        : { action: "HOLD", regime: "UNCLEAR", score: 0, reasons: [], rejectedReasons: ["No alternative-strategy trigger on the latest completed candle"] };
      status.candleTimestamp = altAction ? triggerCandleTs : candleTs;
      status.dataAsOf = spotIndicators15m.dataAsOf;
      if (!altAction) return;
      if (!this.limiter.canEmit(altDateKey, symbol, triggerCandleTs)) {
        status.suppressedReason = "Daily signal cap reached, duplicate candle, or an open recommendation exists.";
        return;
      }
      if (!isWithinEntryWindow(now, this.timeZone)) {
        status.suppressedReason = "Signal qualified but is outside the 09:45–15:00 IST entry window.";
        return;
      }
      const optionType = optionTypeFor(altAction);
      const option = await this.selectOption(symbol, optionType, spotIndicators15m.lastClose, now, futuresMaster);
      if (!option) {
        status.suppressedReason = "No liquid option contract passed spread/volume/OI/quote-age checks.";
        return;
      }
      const decision: SignalDecision = {
        action: altAction, regime: "UNCLEAR", score: 0,
        reasons: [`STRATEGY_MODE=${env.STRATEGY_MODE} — ${altTriggerKind === "swing8" ? "Swing break(8) confirmed — early-trend entry" : altTriggerKind === "breakout" ? "day high/low breakout" : env.STRATEGY_MODE === "vwap" ? "VWAP reclaim" : env.STRATEGY_MODE === "gapfade" ? "gap-fade" : env.STRATEGY_MODE === "supertrend" ? "15m Supertrend(14,3) flip" : env.STRATEGY_MODE === "combo-regime" ? "regime combo (calm=gap-fade / trend=late VWAP)" : "combo (gap-fade / late VWAP)"} entry`],
        rejectedReasons: [],
      };
      if (catchUp) decision.reasons.push(`Late catch-up: flip detected on candle ${triggerCandleTs} (engine was not evaluating at that time). Verify the move is still valid before entering.`);
      const signal = this.buildSignal(symbol, decision, option, { ...spotIndicators15m, candleTimestamp: triggerCandleTs }, futuresInstrument, now);
      if (!signal) {
        status.suppressedReason = "Risk budget check failed for the selected option.";
        return;
      }
      signal.engine = altTriggerKind ?? env.STRATEGY_MODE;
      const dayOpen = todayCandles[0]?.open ?? 0;
      const isGapDay = dayOpen > 0 && Math.abs((dayOpen - prevDayClose) / prevDayClose) > 0.004;
      const useGapFillTarget = env.STRATEGY_MODE === "gapfade" || ((env.STRATEGY_MODE === "combo" || env.STRATEGY_MODE === "combo-late" || env.STRATEGY_MODE === "combo-regime") && isGapDay);
      if (useGapFillTarget) {
        // Gap-fill exit: target is previous day's close, mapped to premium via delta approx
        const dir = altAction === "BUY_CALL" ? 1 : -1;
        signal.underlyingTargetLevel = Number(prevDayClose.toFixed(2));
        signal.targetPremium = roundToTick(
          (signal.entryLimitPrice ?? option.ask) + env.OPTION_DELTA_APPROX * dir * (prevDayClose - spotIndicators15m.lastClose),
          option.tickSize, "up");
        signal.reasons.push("Exit target = previous day's close (gap fill); premium target estimated via delta ~0.5");
      }
      this.store.add(signal);
      this.limiter.record(signal, altDateKey);
      this.limiter.markPositionOpen(symbol);
      status.suppressedReason = null;
      void this.notify(signal);
      return;
    }

    const decision = evaluatePrecision15(snapshot, {
      minSignalScore: env.MIN_SIGNAL_SCORE,
      minAdx: DEFAULTS.minAdx,
      minRelativeVolume: DEFAULTS.minRelativeVolume,
    }, now);
    status.decision = decision;
    status.candleTimestamp = spotIndicators15m.candleTimestamp;
    status.dataAsOf = spotIndicators15m.dataAsOf;

    if (decision.action === "HOLD") return;

    const dateKey = istDateKey(now, this.timeZone);
    const dailyPnl = this.store.dailyRealizedPnl(now, this.timeZone);
    if (hasHitDailyLossLimit(env.TRADING_CAPITAL_INR, dailyPnl, env.MAX_DAILY_LOSS_PERCENT)) {
      status.suppressedReason = `Daily loss limit reached. Realized P&L recorded today: ₹${dailyPnl.toFixed(2)}.`;
      return;
    }
    const candleTimestamp = spotIndicators15m.candleTimestamp;
    if (!this.limiter.canEmit(dateKey, symbol, candleTimestamp)) {
      status.suppressedReason = "Daily signal cap reached, duplicate candle, or an open recommendation exists.";
      return;
    }
    if (!isWithinEntryWindow(now, this.timeZone)) {
      status.suppressedReason = "Signal qualified but is outside the 09:45–15:00 IST entry window.";
      return;
    }
    const optionType = optionTypeFor(decision.action);
    const option = await this.selectOption(symbol, optionType, spotIndicators15m.lastClose, now, futuresMaster);
    if (!option) {
      status.suppressedReason = "No liquid option contract passed spread/volume/OI/quote-age checks.";
      return;
    }

    const signal = this.buildSignal(symbol, decision, option, spotIndicators15m, futuresInstrument, now);
    if (!signal) {
      status.suppressedReason = "Capital/risk budget check failed — one lot is not affordable within configured capital and per-trade risk allowance.";
      const skipped = this.recordSkipped(symbol, decision, option, "SKIPPED_RISK_BUDGET", "One lot fails configured capital or per-trade risk budget.", spotIndicators15m.candleTimestamp);
      this.limiter.record(skipped, dateKey, false);
      void this.notify(skipped);
      return;
    }

    this.store.add(signal);
    this.limiter.record(signal, dateKey);
    this.limiter.markPositionOpen(symbol);
    status.suppressedReason = null;
    void this.notify(signal);
  }

  /** Nifty 50 stock scan: once per completed 15m candle, ST(14,3) flip -> BUY/SELL alert. */
  private async maybeStockScan(now: Date): Promise<void> {
    if (env.STOCK_SIGNALS_ENABLED !== "true" || !this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) { this.stockScanSlot = -1; return; }
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins % 15 < 2) return; // wait ~2min after candle close for data to settle
    const slot = Math.floor(mins / 15);
    if (slot === this.stockScanSlot) return;
    this.stockScanSlot = slot;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.stockScanDateKey !== todayKey) { this.stockSeen.clear(); this.stockPaper.clear(); this.stockPaperClosed.length = 0; this.stockScanDateKey = todayKey; this.stockPaperDateKey = todayKey; }
    void this.scanNifty50Stocks(now).catch(() => {});
  }

  /** BB20x2.5 breakout scan: secondary signal tier, independent slot, paper-tracked. */
  private async maybeBBScan(now: Date): Promise<void> {
    if (!this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins % 15 < 2) return;
    const slot = Math.floor(mins / 15);
    if (slot === this.stockScanSlot) return; // reuse stock slot to sync
    const todayKey = istDateKey(now, this.timeZone);
    if (this.bbPaperDateKey !== todayKey) { this.bbSeen.clear(); this.bbPaper.clear(); this.bbPaperClosed.length = 0; this.bbPaperDateKey = todayKey; }
    void this.scanBBBreakouts(now).catch(() => {});
  }

  /** POC scan: volume-based level testing on NIFTY/SENSEX (options + futures). */
  private async maybePOCScan(now: Date): Promise<void> {
    if (env.POC_SIGNALS_ENABLED !== "true" || !this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins % 15 < 2) return;
    const slot = Math.floor(mins / 15);
    if (slot === this.pocScanSlot) return;
    this.pocScanSlot = slot;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.pocScanDateKey !== todayKey) { this.pocSeen.clear(); this.pocPaper.clear(); this.pocPaperClosed.length = 0; this.pocScanDateKey = todayKey; }
    void this.scanPOCOptions(now).catch(() => {});
  }

  /** Futures scan: ST+BB on index futures (no theta, direct edge). */
  private async maybeFuturesScan(now: Date): Promise<void> {
    if (env.FUTURES_SIGNALS_ENABLED !== "true" || !this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins % 15 < 2) return;
    const slot = Math.floor(mins / 15);
    if (slot === this.futuresScanSlot) return;
    this.futuresScanSlot = slot;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.futuresScanDateKey !== todayKey) { this.futuresSeen.clear(); this.futuresPaper.clear(); this.futuresPaperClosed.length = 0; this.futuresScanDateKey = todayKey; }
    void this.scanFutures(now).catch(() => {});
  }

  private async scanNifty50Stocks(now: Date): Promise<void> {
    if (!this.telegram) return;
    const nse = await getInstruments(this.credentials, "NSE");
    const bySymbol = new Map(nse.filter((i) => i.instrumentType === "EQ").map((i) => [i.tradingsymbol, i]));
    const from = new Date(now.getTime() - 12 * 86400e3);
    const flips: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
    for (const sym of NIFTY50) {
      const inst = bySymbol.get(sym);
      if (!inst) continue;
      try {
        const raw = await fetchHistoricalCandles(this.credentials, inst.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 30) continue;
        // Price filter: only include stocks below ₹100
        if (series.at(-1)!.close >= 100) continue;
        const pt = [...this.stockPaper.values()].find((t) => t.sym === sym && t.status === "OPEN");
        if (pt) this.updateStockPaper(pt, series);
        const cur = series.at(-1)!;
        const end = new Date(Date.parse(cur.timestamp) + 15 * 60_000);
        if (!isWithinEntryWindow(end, this.timeZone)) continue;
        const nowSt = supertrend(series, 14, 3);
        const prevSt = supertrend(series.slice(0, -1), 14, 3);
        if (!nowSt || !prevSt || nowSt === prevSt) continue;
        const key = `${sym}:${cur.timestamp}`;
        if (this.stockSeen.has(key)) continue;
        this.stockSeen.add(key);
        const action = nowSt === "BULLISH" ? "BUY" : "SELL";
        // Equity levels: 1.5xATR(14) stop, 1.5R target (same logic as index signals)
        const atr14 = atr(series.slice(-60)) ?? 0;
        const dir = action === "BUY" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        flips.push({
          sym, action, price: cur.close,
          sl: Number((cur.close - dir * stopDist).toFixed(2)),
          tgt: Number((cur.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.stockPaper.set(key, { sym, action, entry: cur.close, sl: Number((cur.close - dir * stopDist).toFixed(2)), tgt: Number((cur.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: cur.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // per-stock failures are non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (flips.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      // Attach nearest liquid option contract per flip (NFO stock options).
      const nfo = await getInstruments(this.credentials, "NFO");
      const todayKey = istDateKey(now, this.timeZone);
      const lines: string[] = [];
      for (const f of flips) {
        const optType: OptionType = f.action === "BUY" ? "CE" : "PE";
        const contracts = nfo
          .filter((i) => i.exchange === "NFO" && i.name === f.sym && i.instrumentType === optType && i.expiry >= todayKey && i.strike > 0 && i.lotSize > 0)
          .sort((a, b) => a.expiry.localeCompare(b.expiry));
        const expiry = contracts[0]?.expiry;
        const band = f.price * 0.02;
        const near = expiry
          ? contracts.filter((c) => c.expiry === expiry && Math.abs(c.strike - f.price) <= band)
              .sort((a, b) => Math.abs(a.strike - f.price) - Math.abs(b.strike - f.price)).slice(0, 40)
          : [];
        if (!near.length) { lines.push(`${f.action} ${f.sym} @${f.price.toFixed(2)} SL ${f.sl} T1 ${f.tgt} — no option chain`); continue; }
        const quotes = await fetchQuotes(this.credentials, near.map((c) => `NFO:${c.tradingsymbol}`));
        const candidates: OptionCandidate[] = [];
        for (const c of near) {
          const q = quotes[`NFO:${c.tradingsymbol}`];
          const bid = q?.depth?.buy?.[0]?.price, ask = q?.depth?.sell?.[0]?.price;
          if (!q || !q.timestamp || !bid || !ask) continue;
          candidates.push({ exchange: "NFO", tradingsymbol: c.tradingsymbol, instrumentToken: c.instrumentToken, underlying: f.sym as IndexSymbol, optionType: optType, expiry: c.expiry, strike: c.strike, lotSize: c.lotSize, tickSize: c.tickSize, ltp: q.last_price ?? 0, bid, ask, volume: q.volume ?? 0, openInterest: q.oi ?? 0, quoteAsOf: q.timestamp });
        }
        const opt = chooseLiquidOption(candidates, { ...OPTION_RULES, underlying: f.sym as IndexSymbol, optionType: optType, spotPrice: f.price, now });
        lines.push(opt
          ? `${f.action} ${f.sym} @${f.price.toFixed(2)} SL ${f.sl} T1 ${f.tgt} → ${opt.tradingsymbol} (₹${opt.strike} ${opt.optionType}, exp ${opt.expiry.slice(5)})`
          : `${f.action} ${f.sym} @${f.price.toFixed(2)} SL ${f.sl} T1 ${f.tgt} — no liquid option`);
      }
      await this.telegram.send(`📈 STOCK SIGNALS — ${flips.length} flip(s), scan ~${hmNow} IST\n${lines.join("\n")}\nST(14,3) on 15m | manual execution, verify contract & lot size`);
    }
  }

  /** Paper-trade an open stock signal against its SL/T1 levels until exit or EOD. */
  private updateStockPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 15 * 60_000);
      const closeMin = getFoCloseTime(end, this.timeZone, false);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} STOCK PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.stockPaperClosed.push({ ...pt });
      this.paperLog?.record("STOCK", pt, this.timeZone);
      for (const [k, v] of this.stockPaper) if (v === pt) this.stockPaper.delete(k);
      this.persistPaperState();
    }
  }

  /** BB20x2.5 breakout scan: secondary signal tier on NIFTY/SENSEX. */
  private async scanBBBreakouts(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 30 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 25) continue;
        const key = `${symbol}:${series.at(-1)!.timestamp}`;
        if (this.bbSeen.has(key)) continue;
        const action = bbBreakout20x1_5(series, series.length - 1);
        if (!action) continue;
        this.bbSeen.add(key);
        const last = series.at(-1)!;
        const atr14 = atr(series.slice(-60)) ?? 0;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        signals.push({
          sym: symbol, action, price: last.close,
          sl: Number((last.close - dir * stopDist).toFixed(2)),
          tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.bbPaper.set(key, { sym: symbol, action, entry: last.close, sl: Number((last.close - dir * stopDist).toFixed(2)), tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} @${s.price.toFixed(2)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🟡 BB-BREAKOUT — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\nBB(20,2.5) band breakout | secondary tier, paper-tracked | verify contract before entry`);
    }
    // Update BB paper trades against updated series
    for (const symbol of SYMBOLS) {
      const pt = [...this.bbPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        this.updateBBPaper(pt, series);
      } catch {
        // non-fatal
      }
    }
  }

  private updateBBPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY_CALL" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 15 * 60_000);
      const closeMin = getFoCloseTime(end, this.timeZone, false);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} BB PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.bbPaperClosed.push({ ...pt });
      this.paperLog?.record("BB", pt, this.timeZone);
      for (const [k, v] of this.bbPaper) if (v === pt) this.bbPaper.delete(k);
      this.persistPaperState();
    }
  }

  /** Swing-break N=8 scan: early-trend tier on NIFTY/SENSEX options, paper-tracked. */
  private async maybeSwingScan(now: Date): Promise<void> {
    if (env.SWING_SIGNALS_ENABLED !== "true" || !this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins % 15 < 2) return;
    const slot = Math.floor(mins / 15);
    if (slot === this.stockScanSlot) return; // reuse stock slot to sync
    const todayKey = istDateKey(now, this.timeZone);
    if (this.swingPaperDateKey !== todayKey) { this.swingSeen.clear(); this.swingPaper.clear(); this.swingPaperClosed.length = 0; this.swingPaperDateKey = todayKey; }
    void this.scanSwingBreaks(now).catch(() => {});
  }

  private async scanSwingBreaks(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 30 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 25) continue;
        if (candleEndIstMinutes(series.at(-1)!, this.timeZone) > SWING_OPTIONS_LAST_ENTRY_MIN) continue;
        const key = `${symbol}:${series.at(-1)!.timestamp}`;
        if (this.swingSeen.has(key)) continue;
        // one open swing position per symbol (matches backtest's sequential rule)
        if ([...this.swingPaper.values()].some((t) => t.sym === symbol && t.status === "OPEN")) continue;
        const atr14 = atr(series.slice(-60)) ?? 0;
        if (!(atr14 > 0)) continue;
        const action = swingBreak8Confirmed(series, series.length - 1, atr14);
        if (!action) continue;
        this.swingSeen.add(key);
        const last = series.at(-1)!;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        signals.push({
          sym: symbol, action, price: last.close,
          sl: Number((last.close - dir * stopDist).toFixed(2)),
          tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.swingPaper.set(key, { sym: symbol, action, entry: last.close, sl: Number((last.close - dir * stopDist).toFixed(2)), tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} @${s.price.toFixed(2)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🟠 SWING8 — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\nSwing break (8-candle high/low) | early-trend tier, paper-tracked | verify contract before entry`);
    }
    // Update swing paper trades
    for (const symbol of SYMBOLS) {
      const pt = [...this.swingPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        this.updateSwingPaper(pt, series);
      } catch {
        // non-fatal
      }
    }
  }

  private updateSwingPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY_CALL" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 15 * 60_000);
      const closeMin = getFoCloseTime(end, this.timeZone, false);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} SWING PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.swingPaperClosed.push({ ...pt });
      this.paperLog?.record("SWING", pt, this.timeZone);
      for (const [k, v] of this.swingPaper) if (v === pt) this.swingPaper.delete(k);
      this.persistPaperState();
    }
  }

  /** 3m early-entry tier: break of prior 8x15m high/low detected on 3m candles. */
  private async maybeSwing3mScan(now: Date): Promise<void> {
    if (env.SWING3M_ENABLED !== "true" || !this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    const slot = Math.floor(mins / 3);
    if (slot === this.swing3mScanSlot) return;
    this.swing3mScanSlot = slot;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.swing3mPaperDateKey !== todayKey) { this.swing3mScanSlot = -1; this.swing3mSeen.clear(); this.swing3mPaper.clear(); this.swing3mPaperClosed.length = 0; this.swing3mPaperDateKey = todayKey; }
    void this.scanSwing3mBreaks(now).catch(() => {});
  }

  private async scanSwing3mBreaks(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 7 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
    const openSeries = new Map<string, Candle[]>();
    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "3minute", from, now, false, this.timeZone);
        const m3 = completedCandles(raw.map(toCandle), 3, now);
        if (m3.length < 60) continue;
        const s15 = resampleTo15m(m3, 3, this.timeZone);
        if (s15.length < 70) continue;
        openSeries.set(symbol, m3);
        const last = m3.at(-1)!;
        const key = `${symbol}:${last.timestamp}`;
        if (this.swing3mSeen.has(key)) continue;
        // one open swing3m position per symbol (matches backtest's sequential rule)
        if ([...this.swing3mPaper.values()].some((t) => t.sym === symbol && t.status === "OPEN")) continue;
        // locate the (possibly forming) 15m bucket containing the last 3m candle
        const lastEnd = Date.parse(last.timestamp) + 3 * 60_000;
        // Match the backtest: entries only inside the 09:45–15:15 IST window,
        // evaluated on the signal candle's completion time.
        if (!isWithinEntryWindow(new Date(lastEnd), this.timeZone)) continue;
        let bucketIdx = -1;
        for (let i = s15.length - 1; i >= 0; i--) {
          const s = s15[i]!;
          const sStart = Date.parse(s.timestamp);
          if (lastEnd > sStart && lastEnd <= sStart + 15 * 60_000) { bucketIdx = i; break; }
          if (sStart + 15 * 60_000 <= lastEnd - 15 * 60_000) break;
        }
        if (bucketIdx < 9) continue;
        const prior = s15.slice(bucketIdx - 8, bucketIdx);
        if (prior.length < 8) continue;
        const runHi = Math.max(...prior.map((x) => x.high));
        const runLo = Math.min(...prior.map((x) => x.low));
        const close = last.close;
        const action: "BUY_CALL" | "BUY_PUT" | null = close > runHi ? "BUY_CALL" : close < runLo ? "BUY_PUT" : null;
        if (!action) continue;
        this.swing3mSeen.add(key);
        const atr14 = atr(s15.slice(-60)) ?? 0;
        if (!(atr14 > 0)) continue;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        signals.push({
          sym: symbol, action, price: close,
          sl: Number((close - dir * stopDist).toFixed(2)),
          tgt: Number((close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.swing3mPaper.set(key, { sym: symbol, action, entry: close, sl: Number((close - dir * stopDist).toFixed(2)), tgt: Number((close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} @${s.price.toFixed(2)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🔷 SWING3M — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\n8x15m level break on 3m candles | earliest-entry tier, paper-tracked | verify contract before entry`);
    }
    // Update open 3m paper trades on fresh 3m series
    for (const symbol of SYMBOLS) {
      const pt = [...this.swing3mPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const series = openSeries.get(symbol);
      if (series?.length) this.updateSwing3mPaper(pt, series);
      else {
        // series not fetched this scan (no new signal) — fetch for exit tracking
        const spotEx = SPOT_EXCHANGE[symbol];
        const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
        const index = resolveIndexInstrument(spotMaster, symbol);
        try {
          const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "3minute", from, now, false, this.timeZone);
          this.updateSwing3mPaper(pt, completedCandles(raw.map(toCandle), 3, now));
        } catch { /* non-fatal */ }
      }
    }
  }

  private updateSwing3mPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY_CALL" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 3 * 60_000);
      const closeMin = getFoCloseTime(end, this.timeZone, false);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} SWING3M PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.swing3mPaperClosed.push({ ...pt });
      this.paperLog?.record("SWING3M", pt, this.timeZone);
      for (const [k, v] of this.swing3mPaper) if (v === pt) this.swing3mPaper.delete(k);
      this.persistPaperState();
    }
  }

  private async scanFutures(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 30 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number }[] = [];
    for (const symbol of SYMBOLS) {
      const futEx = FUTURES_EXCHANGE[symbol];
      const [futMaster] = await Promise.all([getInstruments(this.credentials, futEx)]);
      const fut = resolveFuturesInstrument(futMaster, symbol, now);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, fut.instrumentToken, "15minute", from, now, true, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 25) continue;
        const atr14 = atr(series.slice(-60)) ?? 0;
        const key = `${symbol}:${series.at(-1)!.timestamp}`;
        if (this.futuresSeen.has(key)) continue;
        // one open futures position per symbol (matches backtest's sequential rule)
        if ([...this.futuresPaper.values()].some((t) => t.sym === symbol && t.status === "OPEN")) continue;
        const stAction = stFlipHistWithRange({ atr14 }, series, series.length - 1);
        const bbAction = bbBreakout20x1_5(series, series.length - 1);
        const swingAction = swingBreak8(series, series.length - 1, atr14);
        const action = stAction ?? bbAction ?? swingAction;
        if (!action) continue;
        this.futuresSeen.add(key);
        const last = series.at(-1)!;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        signals.push({
          sym: symbol, action, price: last.close,
          sl: Number((last.close - dir * stopDist).toFixed(2)),
          tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.futuresPaper.set(key, { sym: symbol, action, entry: last.close, sl: Number((last.close - dir * stopDist).toFixed(2)), tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} FUT @${s.price.toFixed(2)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🔵 FUTURES — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\nST+BB+SWING8 on futures | no theta | paper-tracked | verify lot size before entry`);
    }
    // Update futures paper trades
    for (const symbol of SYMBOLS) {
      const pt = [...this.futuresPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const futEx = FUTURES_EXCHANGE[symbol];
      const [futMaster] = await Promise.all([getInstruments(this.credentials, futEx)]);
      const fut = resolveFuturesInstrument(futMaster, symbol, now);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, fut.instrumentToken, "15minute", from, now, true, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        this.updateFuturesPaper(pt, series);
      } catch {
        // non-fatal
      }
    }
  }

  private async scanPOC(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 30 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number; poc: number }[] = [];
    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 25) continue;
        const atr14 = atr(series.slice(-60)) ?? 0;
        const key = `${symbol}:${series.at(-1)!.timestamp}`;
        if (this.pocSeen.has(key)) continue;
        const todayPool = sessionCandlesToday(series, now, this.timeZone);
        const action = pocSignal(series, series.length - 1, atr14, todayPool);
        if (!action) continue;
        this.pocSeen.add(key);
        const last = series.at(-1)!;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        const poc = approximatePOC(todayPool, 10);
        signals.push({
          sym: symbol, action, price: last.close, poc,
          sl: Number((last.close - dir * stopDist).toFixed(2)),
          tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.pocPaper.set(key, { sym: symbol, action, entry: last.close, sl: Number((last.close - dir * stopDist).toFixed(2)), tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} POC @${s.price.toFixed(2)} POC=${s.poc.toFixed(0)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🟣 POC — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\nPOC volume level test | paper-tracked | verify lot size before entry`);
    }
    // Update POC paper trades
    for (const symbol of SYMBOLS) {
      const pt = [...this.pocPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        this.updatePOCPaper(pt, series);
      } catch {
        // non-fatal
      }
    }
  }

  private async scanPOCOptions(now: Date): Promise<void> {
    if (!this.telegram) return;
    const from = new Date(now.getTime() - 30 * 86400e3);
    const signals: { sym: string; action: string; price: number; sl: number; tgt: number; poc: number }[] = [];
    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        if (series.length < 25) continue;
        const atr14 = atr(series.slice(-60)) ?? 0;
        const key = `${symbol}:${series.at(-1)!.timestamp}`;
        if (this.pocSeen.has(key)) continue;
        const todayPool = sessionCandlesToday(series, now, this.timeZone);
        const action = pocSignal(series, series.length - 1, atr14, todayPool);
        if (!action) continue;
        this.pocSeen.add(key);
        const last = series.at(-1)!;
        const dir = action === "BUY_CALL" ? 1 : -1;
        const stopDist = 1.5 * atr14;
        const poc = approximatePOC(todayPool, 10);
        signals.push({
          sym: symbol, action, price: last.close, poc,
          sl: Number((last.close - dir * stopDist).toFixed(2)),
          tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)),
        });
        this.pocPaper.set(key, { sym: symbol, action, entry: last.close, sl: Number((last.close - dir * stopDist).toFixed(2)), tgt: Number((last.close + dir * 1.5 * stopDist).toFixed(2)), entryTs: last.timestamp, status: "OPEN", pnlPct: null });
        this.persistPaperState();
      } catch {
        // non-fatal
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (signals.length) {
      const hmNow = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const lines = signals.map((s) => `${s.action} ${s.sym} POC @${s.price.toFixed(2)} POC=${s.poc.toFixed(0)} SL ${s.sl} T1 ${s.tgt}`);
      await this.telegram.send(`🟣 POC OPTIONS — ${signals.length} signal(s), scan ~${hmNow} IST\n${lines.join("\n")}\nPOC volume level test | paper-tracked | verify lot size before entry`);
    }
    // Update POC paper trades
    for (const symbol of SYMBOLS) {
      const pt = [...this.pocPaper.values()].find((t) => t.sym === symbol && t.status === "OPEN");
      if (!pt) continue;
      const spotEx = SPOT_EXCHANGE[symbol];
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, spotEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      try {
        const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
        const series = completedCandles(raw.map(toCandle), 15, now);
        this.updatePOCPaper(pt, series);
      } catch {
        // non-fatal
      }
    }
  }

  private updateFuturesPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY_CALL" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 15 * 60_000);
      const isExpiryDay = isFoExpiryDay(end, this.timeZone, pt.sym as "NIFTY" | "SENSEX");
      const closeMin = getFoCloseTime(end, this.timeZone, isExpiryDay);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} FUTURES PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.futuresPaperClosed.push({ ...pt });
      this.paperLog?.record("FUTURES", pt, this.timeZone);
      for (const [k, v] of this.futuresPaper) if (v === pt) this.futuresPaper.delete(k);
      this.persistPaperState();
    }
  }

  private updatePOCPaper(pt: StockPaperTrade, series: Candle[]): void {
    const dir = pt.action === "BUY_CALL" ? 1 : -1;
    const after = series.filter((c) => Date.parse(c.timestamp) > Date.parse(pt.entryTs));
    for (const c of after) {
      const hitSl = dir === 1 ? c.low <= pt.sl : c.high >= pt.sl;
      const hitTgt = dir === 1 ? c.high >= pt.tgt : c.low <= pt.tgt;
      if (hitSl) { pt.status = "LOSS"; pt.exit = pt.sl; pt.pnlPct = (dir * (pt.sl - pt.entry) / pt.entry) * 100; break; }
      if (hitTgt) { pt.status = "WIN"; pt.exit = pt.tgt; pt.pnlPct = (dir * (pt.tgt - pt.entry) / pt.entry) * 100; break; }
    }
    if (pt.status === "OPEN") {
      const last = series.at(-1)!;
      const end = new Date(Date.parse(last.timestamp) + 15 * 60_000);
      const closeMin = getFoCloseTime(end, this.timeZone, false);
      const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
      const [hh, mm] = hm.split(":").map(Number);
      if ((hh ?? 0) * 60 + (mm ?? 0) >= closeMin) {
        pt.status = "EOD";
        pt.exit = last.close;
        pt.pnlPct = (dir * (last.close - pt.entry) / pt.entry) * 100;
      }
    }
    if (pt.status !== "OPEN" && pt.pnlPct != null && this.telegram) {
      const icon = pt.status === "WIN" ? "✅" : pt.status === "LOSS" ? "❌" : "⏹";
      void this.telegram.send(`${icon} POC PAPER ${pt.status} ${pt.sym} ${pt.action} @${pt.entry.toFixed(2)} → ${pt.exit!.toFixed(2)} | ${pt.pnlPct >= 0 ? "+" : ""}${pt.pnlPct.toFixed(2)}%`);
      this.pocPaperClosed.push({ ...pt });
      this.paperLog?.record("POC", pt, this.timeZone);
      for (const [k, v] of this.pocPaper) if (v === pt) this.pocPaper.delete(k);
      this.persistPaperState();
    }
  }

  /** Pre-market brief: once daily in the 09:00–09:20 IST window, before the open. */
  private async maybePreMarketBrief(now: Date): Promise<void> {
    if (!this.telegram?.isConfigured || !kiteConfigured()) return;
    const hm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const [hh, mm] = hm.split(":").map(Number);
    const mins = (hh ?? 0) * 60 + (mm ?? 0);
    if (mins < 9 * 60 || mins > 9 * 60 + 20) return;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.lastPreMarketKey === todayKey) return;
    this.lastPreMarketKey = todayKey;
    try {
      await this.sendPreMarketBrief(now);
    } catch {
      // non-fatal; will not retry today
    }
  }

  private async sendPreMarketBrief(now: Date): Promise<void> {
    if (!this.telegram) return;
    const todayKey = istDateKey(now, this.timeZone);
    const dayKeyOf = (c: Candle) => istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), this.timeZone);
    const lines: string[] = [`🌅 Pre-market brief — ${hm(now)} IST`];

    function hm(d: Date): string {
      return d.toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });
    }

    for (const symbol of SYMBOLS) {
      const [spotMaster] = await Promise.all([getInstruments(this.credentials, SPOT_EXCHANGE[symbol])]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      const from = new Date(now.getTime() - 15 * 86400e3);
      const raw = await fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone);
      const spot = completedCandles(raw.map(toCandle), 15, now);
      const byDay = new Map<string, Candle[]>();
      for (const c of spot) {
        const k = dayKeyOf(c);
        const arr = byDay.get(k) ?? [];
        arr.push(c);
        byDay.set(k, arr);
      }
      const days = [...byDay.keys()].sort().filter((k) => k !== todayKey);
      if (days.length < 2) continue;
      const prev = byDay.get(days.at(-1)!)!;
      const pOpen = prev[0]!.open, pHigh = Math.max(...prev.map((c) => c.high));
      const pLow = Math.min(...prev.map((c) => c.low)), pClose = prev.at(-1)!.close;
      const pRet = pOpen > 0 ? ((pClose - pOpen) / pOpen) * 100 : 0;
      const last5 = days.slice(-5).map((k) => byDay.get(k)!);
      const r5 = Math.max(...last5.map((cs) => Math.max(...cs.map((c) => c.high))));
      const s5 = Math.min(...last5.map((cs) => Math.min(...cs.map((c) => c.low))));
      const closes = last5.map((cs) => cs.at(-1)!.close);
      const upDays = closes.filter((c, i) => i > 0 && c > closes[i - 1]!).length;
      lines.push(`${symbol} prev ${days.at(-1)}: O ${pOpen.toFixed(0)} H ${pHigh.toFixed(0)} L ${pLow.toFixed(0)} C ${pClose.toFixed(0)} (${pRet >= 0 ? "+" : ""}${pRet.toFixed(2)}%) | 5d ${upDays}up/${5 - upDays}down | levels R ${r5.toFixed(0)} / S ${s5.toFixed(0)}`);
    }
    lines.push("Watch: gap vs prev close at 09:15 open; signals on 15m Supertrend flips, entries 09:45–15:00 IST.");
    await this.telegram.send(lines.join("\n"));
  }

  /** Hourly market-trend brief to Telegram during market hours. */
  private async maybeMarketBrief(now: Date): Promise<void> {
    if (!this.telegram?.isConfigured || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone)) { this.lastBriefAt = 0; return; }
    if (now.getTime() - this.lastBriefAt < 55 * 60_000) return;
    this.lastBriefAt = now.getTime();
    try {
      await this.sendMarketBrief(now);
    } catch {
      // brief failure is non-fatal; retry next hour
    }
  }

  private async sendMarketBrief(now: Date): Promise<void> {
    if (!this.telegram) return;
    const todayKey = istDateKey(now, this.timeZone);
    const dayKeyOf = (c: Candle) => istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), this.timeZone);
    const lines: string[] = [`📈 Market brief — ${now.toLocaleTimeString("en-IN", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false })} IST`];
    const biases: string[] = [];

    for (const symbol of SYMBOLS) {
      const spotEx = SPOT_EXCHANGE[symbol];
      const futEx = FUTURES_EXCHANGE[symbol];
      const [spotMaster, futMaster] = await Promise.all([getInstruments(this.credentials, spotEx), getInstruments(this.credentials, futEx)]);
      const index = resolveIndexInstrument(spotMaster, symbol);
      const fut = resolveFuturesInstrument(futMaster, symbol, now);
      const from = new Date(now.getTime() - 8 * 86400e3);
      const from1h = new Date(now.getTime() - 30 * 86400e3);
      const [spotRaw, futRaw, hourRaw] = await Promise.all([
        fetchHistoricalCandles(this.credentials, index.instrumentToken, "15minute", from, now, false, this.timeZone),
        fetchHistoricalCandles(this.credentials, fut.instrumentToken, "15minute", from, now, true, this.timeZone),
        fetchHistoricalCandles(this.credentials, index.instrumentToken, "60minute", from1h, now, false, this.timeZone),
      ]);
      const spot = completedCandles(spotRaw.map(toCandle), 15, now);
      const futs = completedCandles(futRaw.map(toCandle), 15, now);
      const hours = completedCandles(hourRaw.map(toCandle), 60, now);
      const today = spot.filter((c) => dayKeyOf(c) === todayKey);
      const prevClose = [...spot].reverse().find((c) => dayKeyOf(c) !== todayKey)?.close ?? 0;
      const last = spot.at(-1);
      if (!last || !today.length || !(prevClose > 0)) continue;

      const open = today[0]!.open;
      const hi = Math.max(...today.map((c) => c.high));
      const lo = Math.min(...today.map((c) => c.low));
      const chgPct = ((last.close - prevClose) / prevClose) * 100;
      const futVwap = vwap(futs.filter((c) => dayKeyOf(c) === todayKey));
      const st = supertrend(spot, 14, 3);
      const e20 = ema(hours.map((c) => c.close), 20);
      const e50 = ema(hours.map((c) => c.close), 50);
      const vsVwap = futVwap && last.close > futVwap ? "above VWAP" : futVwap ? "below VWAP" : "VWAP n/a";
      const h1 = e20 != null && e50 != null ? (e20 > e50 ? "1h bull" : "1h bear") : "1h n/a";

      lines.push(`${symbol} ${last.close.toFixed(1)} (${chgPct >= 0 ? "+" : ""}${chgPct.toFixed(2)}%) | range ${lo.toFixed(0)}–${hi.toFixed(0)} | ${vsVwap} ${futVwap ? `@${futVwap.toFixed(0)}` : ""} | ST ${st?.toLowerCase() ?? "-"} | ${h1}`);
      if (st === "BULLISH" && futVwap && last.close > futVwap) biases.push("bullish");
      else if (st === "BEARISH" && futVwap && last.close < futVwap) biases.push("bearish");
      else biases.push("mixed");
    }

    const allBull = biases.length > 0 && biases.every((b) => b === "bullish");
    const allBear = biases.length > 0 && biases.every((b) => b === "bearish");
    lines.push(`Trend read: ${allBull ? "bullish — price above VWAP with bullish Supertrend" : allBear ? "bearish — price below VWAP with bearish Supertrend" : "mixed/chop — no clear trend agreement"}`);
    lines.push("Signals fire only on 15m Supertrend flips, 09:45–15:00 IST. Price/volume data only — no news feed.");
    await this.telegram.send(lines.join("\n"));
  }

  /**
   * Watchlist mode: evaluate extra stocks with the same alt-strategy triggers
   * and send Telegram "watch-only" alerts. Never creates signals, paper
   * trades, or consumes daily caps — informational only.
   */
  private async updateWatchlist(now: Date): Promise<void> {
    if (env.WATCHLIST_ENABLED !== "true" || env.STRATEGY_MODE === "precision15" || !kiteConfigured()) return;
    if (!isMarketOpen(now, this.timeZone) || !this.telegram?.isConfigured) return;
    const stocks = env.WATCHLIST_STOCKS.split(",").map((x) => x.trim()).filter(Boolean);
    if (!stocks.length) return;
    const todayKey = istDateKey(now, this.timeZone);
    if (this.watchlistDateKey !== todayKey) { this.watchlistSeen.clear(); this.watchlistDateKey = todayKey; }

    const [nse, nfo] = await Promise.all([getInstruments(this.credentials, "NSE"), getInstruments(this.credentials, "NFO")]);
    const from = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    for (const symbol of stocks) {
      try {
        const spot = nse.find((i) => i.tradingsymbol === symbol && i.instrumentType === "EQ");
        if (!spot) continue;
        const expiry = nearestExpiry(nfo, symbol, "NFO", now);
        const fut = nfo.find((i) => i.exchange === "NFO" && i.name === symbol && i.instrumentType === "FUT" && i.expiry === expiry);
        if (!fut) continue;
        const [spotRaw, futRaw] = await Promise.all([
          fetchHistoricalCandles(this.credentials, spot.instrumentToken, "15minute", from, now, false, this.timeZone),
          fetchHistoricalCandles(this.credentials, fut.instrumentToken, "15minute", from, now, true, this.timeZone),
        ]);
        const spot15 = completedCandles(spotRaw.map(toCandle), 15, now);
        const fut15 = completedCandles(futRaw.map(toCandle), 15, now);
        if (spot15.length < 30 || !fut15.length) continue;

        const byDay = new Map<string, Candle[]>();
        for (const c of spot15) {
          const k = istDateKey(new Date(Date.parse(c.timestamp) + 15 * 60_000), this.timeZone);
          const arr = byDay.get(k) ?? [];
          arr.push(c);
          byDay.set(k, arr);
        }
        const dayKeys = [...byDay.keys()].sort();
        const todayCandles = byDay.get(dayKeys.at(-1) ?? "") ?? [];
        const prevDayCandles = dayKeys.length > 1 ? byDay.get(dayKeys.at(-2)!) ?? [] : [];
        if (todayCandles.length < 3 || !prevDayCandles.length) continue;
        const prevDayOpen = prevDayCandles[0]!.open;
        const prevDayClose = prevDayCandles.at(-1)!.close;
        const prevDayRetPct = prevDayOpen > 0 ? (prevDayClose - prevDayOpen) / prevDayOpen : 0;

        // session VWAP from today's futures candles (typical price x volume)
        const futToday = new Map(fut15.map((c) => [c.timestamp, c]));
        let pv = 0, vv = 0;
        for (const c of todayCandles) {
          const f = futToday.get(c.timestamp);
          if (!f || !f.volume) continue;
          pv += ((f.high + f.low + f.close) / 3) * f.volume;
          vv += f.volume;
        }
        const sessionVwap = vv > 0 ? pv / vv : 0;
        if (!(sessionVwap > 0)) continue;

        const lastCandleTs = spot15.at(-1)!.timestamp;
        const end = new Date(Date.parse(lastCandleTs) + 15 * 60_000);
        const hm = end.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
        const [hh, mm] = hm.split(":").map(Number);
        const endMinutes = (hh ?? 0) * 60 + (mm ?? 0);

        const action = altEntryAction(env.STRATEGY_MODE, todayCandles, prevDayClose, sessionVwap, endMinutes, prevDayRetPct);
        if (!action) continue;
        const dedupeKey = `${symbol}:${istDateKey(now, this.timeZone)}:${lastCandleTs}`;
        if (this.watchlistSeen.has(dedupeKey)) continue;
        this.watchlistSeen.add(dedupeKey);
        const px = todayCandles.at(-1)!.close;
        await this.telegram.send(`WATCH ${symbol} ${action} @${px.toFixed(2)} — ${env.STRATEGY_MODE} trigger | watch-only, not a trade signal`);
      } catch {
        // per-stock failures are non-fatal
      }
    }
  }

  private async selectOption(
    symbol: IndexSymbol,
    optionType: OptionType,
    spotPrice: number,
    now: Date,
    futuresMaster: Instrument[],
  ): Promise<OptionCandidate | null> {
    const exchange = FUTURES_EXCHANGE[symbol];
    const contracts = listOptionContracts(futuresMaster, symbol, optionType, spotPrice, 0.02, now);
    if (!contracts.length) return null;
    const keys = contracts.map((c) => `${exchange}:${c.tradingsymbol}`);
    const quotes = await fetchQuotes(this.credentials, keys);
    const candidates: OptionCandidate[] = [];
    for (const contract of contracts) {
      const quote = quotes[`${exchange}:${contract.tradingsymbol}`];
      const bid = quote?.depth?.buy?.[0]?.price;
      const ask = quote?.depth?.sell?.[0]?.price;
      // Missing exchange timestamps must fail closed; do not disguise an
      // un-timestamped quote as fresh by substituting the current local time.
      if (!quote || !quote.timestamp || !bid || !ask) continue;
      candidates.push({
        exchange,
        tradingsymbol: contract.tradingsymbol,
        instrumentToken: contract.instrumentToken,
        underlying: symbol,
        optionType,
        expiry: contract.expiry,
        strike: contract.strike,
        lotSize: contract.lotSize,
        tickSize: contract.tickSize,
        ltp: quote.last_price,
        bid,
        ask,
        volume: quote.volume,
        openInterest: quote.oi ?? 0,
        quoteAsOf: quote.timestamp,
      });
    }
    return chooseLiquidOption(candidates, {
      underlying: symbol,
      optionType,
      spotPrice,
      now,
      ...OPTION_RULES,
    });
  }

  private buildSignal(
    symbol: IndexSymbol,
    decision: SignalDecision,
    option: OptionCandidate,
    indicators: NonNullable<ReturnType<typeof buildSpotIndicators15m>>,
    futuresInstrument: Instrument,
    now: Date,
  ): TradingSignal | null {
    const premiumEntry = option.ask;
    const entryLimitPrice = roundToTick(premiumEntry, option.tickSize, "up");
    const direction = decision.action === "BUY_CALL" ? 1 : -1;
    const underlyingStopDistance = env.STOP_ATR_MULTIPLE * indicators.atr14;
    const premiumStopDistance = Math.min(underlyingStopDistance * env.OPTION_DELTA_APPROX, entryLimitPrice * 0.6);
    const premiumStop = roundToTick(entryLimitPrice - premiumStopDistance, option.tickSize, "down");
    if (!(entryLimitPrice > 0 && premiumStop > 0 && premiumStop < entryLimitPrice)) return null;
    const targetDistance = env.TARGET_R_MULTIPLE * (entryLimitPrice - premiumStop);
    const targetPremium = roundToTick(entryLimitPrice + targetDistance, option.tickSize, "up");
    const underlyingStopLevel = Number((indicators.lastClose - direction * underlyingStopDistance).toFixed(2));
    const underlyingTargetLevel = Number((indicators.lastClose + direction * env.TARGET_R_MULTIPLE * underlyingStopDistance).toFixed(2));

    const riskConfig = {
      ...DEFAULT_RISK_CONFIG,
      maxCapitalInr: env.MAX_CAPITAL_INR,
      riskPerTradePercent: env.RISK_PER_TRADE_PERCENT,
      dailyLossLimitPercent: env.MAX_DAILY_LOSS_PERCENT,
    };
    const capitalConfigured = env.TRADING_CAPITAL_INR > 0 && env.TRADING_CAPITAL_INR < env.MAX_CAPITAL_INR;
    const ignoreRiskBudget = env.IGNORE_RISK_BUDGET === "true";
    let affordableLots = 1;
    let riskPerLotInr = (entryLimitPrice - premiumStop) * option.lotSize + ESTIMATED_COSTS_PER_LOT_INR + entryLimitPrice * option.lotSize * SLIPPAGE_BUFFER_PCT;
    if (capitalConfigured && !ignoreRiskBudget) {
      const risk = calculateAffordableLots({
        capitalInr: env.TRADING_CAPITAL_INR,
        premiumEntry: entryLimitPrice,
        premiumStop,
        lotSize: option.lotSize,
        estimatedCostsPerLot: ESTIMATED_COSTS_PER_LOT_INR,
        slippageBufferPerLot: entryLimitPrice * option.lotSize * SLIPPAGE_BUFFER_PCT,
      }, riskConfig);
      if (!risk.affordable) return null;
      // A long option is paid for in full. Risk-budget sizing alone must not
      // recommend a premium notional larger than the capital configured by the user.
      const notionalPerLot = entryLimitPrice * option.lotSize + ESTIMATED_COSTS_PER_LOT_INR;
      const lotsAffordableByCapital = Math.floor(env.TRADING_CAPITAL_INR / notionalPerLot);
      affordableLots = Math.min(risk.affordableLots, lotsAffordableByCapital);
      if (affordableLots < 1) return null;
      riskPerLotInr = risk.riskPerLotInr;
    }
    const quantity = affordableLots * option.lotSize;

    return {
      id: crypto.randomUUID(),
      symbol,
      action: decision.action,
      status: "CANDIDATE",
      regime: decision.regime,
      score: decision.score,
      reasons: [...decision.reasons, `Futures contract: ${futuresInstrument.tradingsymbol} (expiry ${futuresInstrument.expiry})`, ...(ignoreRiskBudget ? ["Risk budget check bypassed (IGNORE_RISK_BUDGET=true) — verify you can afford 1 lot before entering."] : []), "Premium stop/target are approximations (configured delta proxy; no verified Greeks) — verify manually."],
      rejectedReasons: decision.rejectedReasons,
      candleTimestamp: indicators.candleTimestamp,
      createdAt: now.toISOString(),
      option,
      quantity,
      entryLimitPrice,
      stopLossPremium: premiumStop,
      targetPremium,
      underlyingStopLevel,
      underlyingTargetLevel,
      maxRiskInr: riskPerLotInr * affordableLots,
      approvalExpiresAt: new Date(Date.parse(indicators.candleTimestamp) + SIGNAL_VALIDITY_MINUTES * 60_000).toISOString(),
    };
  }

  private recordSkipped(symbol: IndexSymbol, decision: SignalDecision, option: OptionCandidate, status: TradingSignal["status"], reason: string, candleTimestamp: string): TradingSignal {
    const skipped: TradingSignal = {
      id: crypto.randomUUID(),
      symbol,
      action: decision.action === "HOLD" ? "BUY_CALL" : decision.action,
      status,
      regime: decision.regime,
      score: decision.score,
      reasons: decision.reasons,
      rejectedReasons: [...decision.rejectedReasons, reason],
      candleTimestamp,
      createdAt: new Date().toISOString(),
      option,
    };
    this.store.add(skipped);
    return skipped;
  }

  /** Paper-trade each open signal's option against its premium stop/target until EOD. */
  private async updatePaperTrades(now: Date): Promise<void> {
    const open = this.store.all().filter((s) =>
      s.status === "CANDIDATE" && s.option && s.entryLimitPrice != null &&
      s.stopLossPremium != null && s.targetPremium != null && s.quantity != null);
    if (!open.length || !kiteConfigured()) return;
    const keys = open.map((s) => `${s.option!.exchange}:${s.option!.tradingsymbol}`);
    let quotes: Record<string, { last_price?: number }>;
    try {
      quotes = await fetchQuotes(this.credentials, keys);
    } catch {
      return; // quote failure must not affect signal state
    }
    const hhmm = now.toLocaleTimeString("en-GB", { timeZone: this.timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
    const isEod = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3)) >= 15 * 60 + 15;
    for (const s of open) {
      const q = quotes[`${s.option!.exchange}:${s.option!.tradingsymbol}`];
      const ltp = q?.last_price;
      if (ltp == null || !(ltp > 0)) continue;
      const entry = s.entryLimitPrice!;
      let exit: number | null = null;
      if (ltp <= s.stopLossPremium!) exit = s.stopLossPremium!;
      else if (ltp >= s.targetPremium!) exit = s.targetPremium!;
      else if (isEod) exit = ltp;
      if (exit == null) continue;
      const pnlInr = (exit - entry) * s.quantity!;
      this.store.close(s.id, Math.round(pnlInr * 100) / 100, now);
      this.limiter.markPositionClosed(s.symbol);
      void this.notifyPaperResult(s, exit, pnlInr);
    }
  }

  private async notifyPaperResult(signal: TradingSignal, exitPrice: number, pnlInr: number): Promise<void> {
    if (!this.telegram?.isConfigured) return;
    const result = pnlInr >= 0 ? "WIN" : "LOSS";
    const lines = [
      `Paper ${result} — ${signal.symbol} ${signal.action}`,
      `Entry ~${signal.entryLimitPrice} → exit ${exitPrice.toFixed(2)} | P&L ₹${pnlInr.toFixed(0)}`,
      `Contract: ${signal.option?.exchange}:${signal.option?.tradingsymbol}`,
    ];
    try {
      await this.telegram.send(lines.join("\n"));
    } catch {
      // notification failure must not affect signal state
    }
  }

  private async notify(signal: TradingSignal): Promise<void> {
    if (!this.telegram?.isConfigured) return;
    if (!signal.option) {
      const lines = [
        `📈 TradePulse ${signal.action} — ${signal.symbol} [${env.STRATEGY_MODE}]`,
        `Entry ~${signal.entryLimitPrice} | SL ~${signal.underlyingStopLevel ?? "—"} | Target ~${signal.underlyingTargetLevel ?? "—"}`,
        `Valid ~30min — execute manually → http://127.0.0.1:${env.PORT}`,
      ];
      try {
        await this.telegram.send(lines.join("\n"));
      } catch {
        // notification failure must not affect signal state
      }
      return;
    }
    const o = signal.option;
    const skipped = signal.status === "SKIPPED_RISK_BUDGET";
    const lines = [
      skipped
        ? `⚠️ TradePulse ${signal.action} SKIPPED — ${signal.symbol}`
        : `📈 TradePulse ${signal.action} — ${signal.symbol}`,
      `${o.tradingsymbol} | ${o.strike} ${o.optionType} exp ${o.expiry.slice(5)} | Qty ${signal.quantity ?? "-"}`,
      skipped
        ? "Suppressed by risk rules — no action needed → http://127.0.0.1:" + env.PORT
        : `Entry ~${signal.entryLimitPrice} | SL ~${signal.stopLossPremium} | Target ~${signal.targetPremium}\nValid until ${signal.approvalExpiresAt} → http://127.0.0.1:${env.PORT}`,
    ];
    try {
      await this.telegram.send(lines.join("\n"));
    } catch {
      // notification failure must not affect signal state
    }
  }
}
