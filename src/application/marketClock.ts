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

/** NSE equity + F&O trading holidays (IST dates, "YYYY-MM-DD").
 *  Source: NSE circular, notified 22-Dec-2026. Oct-29 is Diwali Laxmi Pujan —
 *  Muhurat trading is a short special session, treated as closed here. */
const MARKET_HOLIDAYS = new Set<string>([
  // 2027
  "2027-01-26", // Republic Day (Tue)
  "2027-03-10", // Id-ul-Fitr / Ramzan Eid (Wed)
  "2027-03-22", // Holi (Mon)
  "2027-03-26", // Good Friday (Fri)
  "2027-04-14", // Dr. Baba Saheb Ambedkar Jayanti (Wed)
  "2027-04-15", // Shri Ram Navami (Thu)
  "2027-04-19", // Shri Mahavir Jayanti (Mon)
  "2027-05-17", // Bakri Id (Mon)
  "2027-06-16", // Muharram (Wed)
  "2027-10-29", // Diwali Laxmi Pujan — Muhurat session only (Fri)
]);

function isHoliday(parts: ZonedParts): boolean {
  const key = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
  return MARKET_HOLIDAYS.has(key);
}

export function isMarketOpen(now: Date, timeZone: string): boolean {
  const p = zonedParts(now, timeZone);
  if (p.weekday === "Sat" || p.weekday === "Sun" || isHoliday(p)) return false;
  const minutes = toMinutes(p);
  return minutes >= MARKET_OPEN_MIN && minutes < CASH_CLOSE_MIN;
}

export function isWithinEntryWindow(now: Date, timeZone: string): boolean {
  const p = zonedParts(now, timeZone);
  if (p.weekday === "Sat" || p.weekday === "Sun" || isHoliday(p)) return false;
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

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function isTradingDay(year: number, month: number, day: number): boolean {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return !MARKET_HOLIDAYS.has(key);
}

/** If `year-month-day` is not a trading day, step back to the previous trading day.
 *  NSE moves expiry to the prior trading day when the scheduled expiry is a holiday. */
function previousTradingDay(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day));
  for (;;) {
    d.setUTCDate(d.getUTCDate() - 1);
    const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, dd = d.getUTCDate();
    if (isTradingDay(y, m, dd)) return { year: y, month: m, day: dd };
  }
}

/** Check if the given date is an F&O expiry day.
 *  NIFTY: weekly every Tuesday (monthly = last Tuesday, same day).
 *  SENSEX: weekly every Thursday (monthly = last Thursday, same day).
 *  A holiday on expiry day shifts expiry to the previous trading day. */
export function isFoExpiryDay(date: Date, timeZone: string, symbol: "NIFTY" | "SENSEX"): boolean {
  const p = zonedParts(date, timeZone);
  const targetDow = symbol === "NIFTY" ? 2 : 4; // Tue / Thu
  const dow = WEEKDAY_INDEX[p.weekday] ?? -1;
  if (dow < 0) return false;

  // Scheduled expiry = target weekday of this Mon–Sun week, shifted back over holidays.
  const daysSinceMonday = (dow + 6) % 7; // Mon=0 … Sun=6
  const scheduled = new Date(Date.UTC(p.year, p.month - 1, p.day - daysSinceMonday + (targetDow - 1)));
  const sy = scheduled.getUTCFullYear(), sm = scheduled.getUTCMonth() + 1, sd = scheduled.getUTCDate();
  const expiry = isTradingDay(sy, sm, sd)
    ? { year: sy, month: sm, day: sd }
    : previousTradingDay(sy, sm, sd);
  return p.year === expiry.year && p.month === expiry.month && p.day === expiry.day;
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
