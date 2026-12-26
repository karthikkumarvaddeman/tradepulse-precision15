import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.enum(["127.0.0.1", "localhost", "::1"]).default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(3100),
  TRADING_CAPITAL_INR: z.coerce.number().nonnegative().default(0),
  MAX_CAPITAL_INR: z.coerce.number().positive().max(100000).default(100000),
  RISK_PER_TRADE_PERCENT: z.coerce.number().positive().max(5).default(0.5),
  MAX_DAILY_LOSS_PERCENT: z.coerce.number().positive().max(5).default(1.5),
  MAX_TRADES_PER_DAY: z.coerce.number().int().min(1).max(12).default(2),
  MIN_SIGNAL_SCORE: z.coerce.number().min(0).max(100).default(85),
  TRADING_MODE: z.enum(["PAPER", "LIVE"]).default("PAPER"),
  STRATEGY_MODE: z.enum(["precision15", "vwap", "gapfade", "combo", "combo-late", "combo-regime", "supertrend"]).default("combo"),
  WATCHLIST_ENABLED: z.string().default("false"),
  WATCHLIST_STOCKS: z.string().default("RELIANCE,TCS,HDFCBANK,ICICIBANK,SBIN,INFY,LT,AXISBANK,KOTAKBANK,BAJFINANCE,MARUTI,SUNPHARMA"),
  IGNORE_RISK_BUDGET: z.string().default("false"),
  STOCK_SIGNALS_ENABLED: z.string().default("false"),
  FUTURES_SIGNALS_ENABLED: z.string().default("false"),
  POC_SIGNALS_ENABLED: z.string().default("false"),
  SWING_SIGNALS_ENABLED: z.string().default("false"),
  SWING_TIER_ENABLED: z.string().default("true"),
  EXPIRY_EVE_SKIP_ENABLED: z.string().default("true"),
  MIDDAY_LULL_ENABLED: z.string().default("true"),
  MIDDAY_LULL_START_MIN: z.coerce.number().int().min(0).max(1439).default(780),
  MIDDAY_LULL_END_MIN: z.coerce.number().int().min(0).max(1439).default(840),
  BB_TIER_ENABLED: z.string().default("true"),
  KCBB_TIER_ENABLED: z.string().default("true"),
  MOM3_TIER_ENABLED: z.string().default("true"),
  PAPER_TELEGRAM_ENABLED: z.string().default("true"),
  MOM3_OPTION_SIGNALS_ENABLED: z.string().default("false"),
  KCBB_OPTION_SIGNALS_ENABLED: z.string().default("false"),
  SWING8_SENSEX_ENABLED: z.string().default("false"),
  CONFLUENCE_GATE_ENABLED: z.string().default("true"),
  ENGINE_KILL_ENABLED: z.string().default("true"),
  ENGINE_KILL_STREAK: z.coerce.number().default(3),
  INCLUDE_BREAKOUTS: z.string().default("false"),
  LIVE_ORDER_PLACEMENT_ENABLED: z.string().default("false"),
  KITE_STATIC_IP_CONFIRMED: z.string().default("false"),
  AUTO_TRADE_ENABLED: z.string().default("false"),
  AUTO_TRADE_ENGINES: z.string().default(""),
  AUTO_TRADE_MAX_TRADES_PER_DAY: z.coerce.number().int().min(1).max(12).default(1),
  LIVE_ORDER_CONFIRMATION_PHRASE: z.string().optional(),
  KITE_API_KEY: z.string().optional(),
  KITE_API_SECRET: z.string().optional(),
  KITE_ACCESS_TOKEN: z.string().optional(),
  KITE_REDIRECT_URL: z.string().optional(),
  APP_TIMEZONE: z.string().default("Asia/Kolkata"),
  MAX_OPEN_RECOMMENDATIONS: z.coerce.number().int().min(1).max(6).default(1),
  STOP_ATR_MULTIPLE: z.coerce.number().positive().default(1.5),
  TARGET_R_MULTIPLE: z.coerce.number().positive().default(1.5),
  OPTION_DELTA_APPROX: z.coerce.number().min(0.05).max(1).default(0.5),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  TELEGRAM_ENABLED: z.enum(["true", "false"]).default("false"),
  APP_LOCAL_ACCESS_TOKEN: z.string().min(16).default("change-this-to-a-long-random-value"),
});

export const env = schema.parse(process.env);
// Fail-closed: live orders require BOTH the explicit placement flag AND the
// user's static-IP compliance confirmation. AUTO_TRADE_ENABLED alone can never
// place orders — it only selects which approved signals skip manual approval.
export const isLiveOrderEnabled =
  env.LIVE_ORDER_PLACEMENT_ENABLED === "true" && env.KITE_STATIC_IP_CONFIRMED === "true";
export const capitalConfigured = env.TRADING_CAPITAL_INR > 0 && env.TRADING_CAPITAL_INR < env.MAX_CAPITAL_INR;
export const kiteConfigured = () => Boolean(env.KITE_API_KEY && env.KITE_ACCESS_TOKEN);
export const kiteSecretConfigured = () => Boolean(env.KITE_API_KEY && env.KITE_API_SECRET);
