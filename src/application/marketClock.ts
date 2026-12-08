export interface ZonedParts {
  year: number; month: number; day: number;
  hour: number; minute: number; second: number;
  weekday: string;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hour12: false, weekday: "short",
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get("year"), month: get("month"), day: get("day"),
    hour: get("hour") % 24, minute: get("minute"), second: get("second"),
    weekday: parts.find((p) => p.type === "weekday")?.value ?? "",
  };
}

function toMinutes(parts: ZonedParts): number {
  return parts.hour * 60 + parts.minute + parts.second / 60;
}

const MARKET_OPEN_MIN = 9 * 60 + 15;
const CASH_CLOSE_MIN = 15 * 60 + 30;
const FO_CLOSE_MIN = 15 * 60 + 45; // From Dec 7, 2026
const FO_EXPIRY_CLOSE_MIN = 15 * 60 + 30; // Expiring index contracts on expiry day
const ENTRY_START_MIN = 9 * 60 + 45;
const ENTRY_END_MIN = 15 * 60 + 15; // Adjusted to allow time before 15:45 close

// December 7, 2026 is the cutoff date for new F&O timings
const FO_TIMINGS_CHANGE_DATE = new Date("2026-12-07T00:00:00Z");

export function isMarketOpen(now: Date, timeZone: string): boolean {
  const p = zonedParts(now, timeZone);
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const minutes = toMinutes(p);
  return minutes >= MARKET_OPEN_MIN && minutes < CASH_CLOSE_MIN;
}

export function isWithinEntryWindow(now: Date, timeZone: string): boolean {
  const p = zonedParts(now, timeZone);
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  const minutes = toMinutes(p);
  return minutes >= ENTRY_START_MIN && minutes < ENTRY_END_MIN;
}

/** Get F&O close time for a given date (handles the Dec 7, 2026 change and expiry day logic). */
export function getFoCloseTime(date: Date, timeZone: string, isExpiryDay = false): number {
  // Before Dec 7, 2026: F&O closed at 15:30
  if (date < FO_TIMINGS_CHANGE_DATE) {
    return CASH_CLOSE_MIN;
  }
  // After Dec 7, 2026: regular F&O closes at 15:45, expiry day contracts at 15:30
  return isExpiryDay ? FO_EXPIRY_CLOSE_MIN : FO_CLOSE_MIN;
}

/** Check if the given date is an F&O expiry day (weekly for NIFTY, monthly for SENSEX). */
export function isFoExpiryDay(date: Date, timeZone: string, symbol: "NIFTY" | "SENSEX"): boolean {
  const p = zonedParts(date, timeZone);
  // NIFTY weekly expiry: Thursday (from Sep 2020)
  // SENSEX monthly expiry: last Thursday of the month
  if (p.weekday !== "Thu") return false;

  if (symbol === "NIFTY") {
    // NIFTY weekly expiry every Thursday
    return true;
  } else if (symbol === "SENSEX") {
    // SENSEX monthly expiry: last Thursday of the month
    const lastDayOfMonth = new Date(p.year, p.month, 0).getDate();
    const lastThursday = new Date(p.year, p.month - 1, lastDayOfMonth);
    while (lastThursday.getDay() !== 4) {
      lastThursday.setDate(lastThursday.getDate() - 1);
    }
    return p.day === lastThursday.getDate();
  }
  return false;
}

/** Drop candles whose interval has not fully completed by `now`. */
export function completedCandles<T extends { timestamp: string }>(candles: T[], intervalMinutes: number, now: Date): T[] {
  const cutoff = now.getTime();
  return candles.filter((c) => Date.parse(c.timestamp) + intervalMinutes * 60_000 <= cutoff);
}

export function istDateKey(date: Date, timeZone = "Asia/Kolkata"): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
