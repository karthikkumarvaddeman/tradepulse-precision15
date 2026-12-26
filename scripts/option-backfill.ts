import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";

/**
 * Backfill NIFTY option 1m candles (with OI) into SQLite for currently-live
 * contracts. Schema-compatible with nifty_option_collector/collector.py so the
 * Python collector can keep appending daily going forward.
 *
 * Usage: npx tsx scripts/option-backfill.ts [days=30] [strikeRange=800] [expiries=2]
 */

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const DB_PATH = "data/nifty_options.sqlite3";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const istDate = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });

function openDb(): DatabaseSync {
  mkdirSync("data", { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS contracts (
      exchange TEXT NOT NULL, tradingsymbol TEXT NOT NULL, instrument_token INTEGER NOT NULL,
      underlying TEXT NOT NULL, expiry TEXT NOT NULL, strike REAL NOT NULL, option_type TEXT NOT NULL,
      lot_size INTEGER NOT NULL, tick_size REAL, snapshot_date TEXT NOT NULL,
      PRIMARY KEY (exchange, tradingsymbol, snapshot_date)
    );
    CREATE TABLE IF NOT EXISTS candles_1m (
      instrument_token INTEGER NOT NULL, tradingsymbol TEXT NOT NULL, candle_time TEXT NOT NULL,
      open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL,
      volume INTEGER NOT NULL, oi INTEGER,
      expiry TEXT NOT NULL, strike REAL NOT NULL, option_type TEXT NOT NULL, lot_size INTEGER NOT NULL,
      PRIMARY KEY (instrument_token, candle_time)
    );
    CREATE INDEX IF NOT EXISTS idx_candles_time ON candles_1m(candle_time);
    CREATE INDEX IF NOT EXISTS idx_candles_contract ON candles_1m(expiry, strike, option_type);
    CREATE TABLE IF NOT EXISTS spot_1m (
      candle_time TEXT NOT NULL, open REAL NOT NULL, high REAL NOT NULL,
      low REAL NOT NULL, close REAL NOT NULL, volume INTEGER NOT NULL,
      PRIMARY KEY (candle_time)
    );
  `);
  return db;
}

async function fetchChunked(token: number, interval: string, from: Date, to: Date, oi: boolean, chunkDays: number): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += chunkDays * 86400e3) {
    const e = new Date(Math.min(s + chunkDays * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        await sleep(400); // < 3 req/s
        for (const c of await fetchHistoricalCandles(creds, token, interval, new Date(s), e, oi, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) {
        const st = (err as { status?: number }).status;
        if (st === 429 || st === undefined || a === 5) { if (a === 5) throw err; await sleep(5000 * (a + 1)); continue; }
        throw err;
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

async function main() {
  const days = Number(process.argv[2] ?? 30);
  const strikeRange = Number(process.argv[3] ?? 800);
  const expiryCount = Number(process.argv[4] ?? 2);
  const today = istDate(new Date());
  const from = new Date(Date.now() - days * 86400e3);

  const [nfo, nse] = await Promise.all([getInstruments(creds, "NFO"), getInstruments(creds, "NSE")]);
  const spot = resolveIndexInstrument(nse, "NIFTY");

  // current spot proxy: last completed 15m candle close
  const spot15 = await fetchChunked(spot.instrumentToken, "15minute", new Date(Date.now() - 2 * 86400e3), new Date(), false, 2);
  const spotLtp = spot15.at(-1)?.close ?? 0;
  if (!(spotLtp > 0)) throw new Error("Could not determine spot price");
  console.log(`Spot ~${spotLtp.toFixed(1)} | backfill ${istDate(from)} → ${today} | ±${strikeRange} strikes | ${expiryCount} expiries`);

  const opts = nfo.filter((i) =>
    i.exchange === "NFO" && i.name === "NIFTY" && (i.instrumentType === "CE" || i.instrumentType === "PE") &&
    i.expiry && i.expiry >= today && i.strike > 0);
  const expiries = [...new Set(opts.map((o) => o.expiry!))].sort().slice(0, expiryCount);
  const selected = opts.filter((o) => expiries.includes(o.expiry!) && Math.abs(o.strike - spotLtp) <= strikeRange);
  console.log(`Expiries: ${expiries.join(", ")} | ${selected.length} contracts`);
  if (!selected.length) throw new Error("No contracts selected");

  const db = openDb();
  const insContract = db.prepare(`INSERT OR REPLACE INTO contracts
    (exchange, tradingsymbol, instrument_token, underlying, expiry, strike, option_type, lot_size, tick_size, snapshot_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insCandle = db.prepare(`INSERT OR REPLACE INTO candles_1m
    (instrument_token, tradingsymbol, candle_time, open, high, low, close, volume, oi, expiry, strike, option_type, lot_size)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insSpot = db.prepare(`INSERT OR REPLACE INTO spot_1m (candle_time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?)`);

  db.exec("BEGIN");
  for (const c of selected) {
    insContract.run(c.exchange, c.tradingsymbol, c.instrumentToken, c.name, c.expiry!, c.strike, c.instrumentType, c.lotSize, c.tickSize, today);
  }
  db.exec("COMMIT");

  // spot 1m for the whole window (for signal→premium mapping later)
  console.log("Fetching spot 1m...");
  const spot1m = await fetchChunked(spot.instrumentToken, "minute", from, new Date(), false, 10);
  db.exec("BEGIN");
  for (const k of spot1m) insSpot.run(k.timestamp, k.open, k.high, k.low, k.close, k.volume);
  db.exec("COMMIT");
  console.log(`spot_1m: ${spot1m.length} candles`);

  let done = 0, totalRows = 0;
  const t0 = Date.now();
  for (const c of selected) {
    try {
      const candles = await fetchChunked(c.instrumentToken, "minute", from, new Date(), true, 10);
      db.exec("BEGIN");
      for (const k of candles) {
        insCandle.run(c.instrumentToken, c.tradingsymbol, k.timestamp, k.open, k.high, k.low, k.close, k.volume, k.openInterest ?? null, c.expiry!, c.strike, c.instrumentType, c.lotSize);
      }
      db.exec("COMMIT");
      totalRows += candles.length;
      done++;
      if (done % 10 === 0 || done === selected.length) {
        const el = ((Date.now() - t0) / 1000).toFixed(0);
        console.log(`[${done}/${selected.length}] ${totalRows} candles | ${el}s elapsed`);
      }
    } catch (err) {
      console.error(`FAIL ${c.tradingsymbol}: ${(err as Error).message}`);
    }
  }
  const cnt = db.prepare("SELECT COUNT(*) n FROM candles_1m").get() as { n: number };
  console.log(`Done → ${DB_PATH} | candles_1m rows: ${cnt.n}`);
  db.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
