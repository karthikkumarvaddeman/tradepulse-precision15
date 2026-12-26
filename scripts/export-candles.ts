import { writeFileSync } from "node:fs";
import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials, type KiteCandle } from "../src/broker/kiteClient.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchRange(token: number, interval: string, from: Date, to: Date): Promise<KiteCandle[]> {
  const out: KiteCandle[] = []; const seen = new Set<string>();
  for (let s = from.getTime(); s < to.getTime(); s += 30 * 86400e3) {
    const e = new Date(Math.min(s + 30 * 86400e3, to.getTime()));
    for (let a = 0; a < 6; a++) {
      try {
        for (const c of await fetchHistoricalCandles(creds, token, interval, new Date(s), e, false, TZ)) {
          if (!seen.has(c.timestamp)) { seen.add(c.timestamp); out.push(c); }
        }
        break;
      } catch (err) {
        const msg = String((err as Error).message ?? err);
        if ((err as { status?: number }).status !== 429 || a === 5) {
          console.error(`chunk ${new Date(s).toISOString().slice(0, 10)} failed: ${msg}`);
          break;
        }
        await sleep(5000 * (a + 1));
      }
    }
    await sleep(400);
  }
  return out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

async function main() {
  const symbol = (process.argv[2] ?? "NIFTY").toUpperCase();
  const interval = process.argv[3] ?? "15minute";
  const days = Number(process.argv[4] ?? (interval === "minute" ? 60 : 240));
  const ex = symbol === "NIFTY" ? "NSE" : "BSE";
  const master = await getInstruments(creds, ex);
  const index = resolveIndexInstrument(master, symbol as "NIFTY" | "SENSEX");
  const now = new Date();
  const from = new Date(now.getTime() - days * 86400e3);
  console.log(`Fetching ${symbol} ${interval} ${days}d (${from.toISOString().slice(0, 10)} → now)...`);
  const candles = await fetchRange(index.instrumentToken, interval, from, now);
  if (!candles.length) { console.log("No candles returned."); return; }
  const rows = candles.map((c) => {
    const ist = new Date(new Date(c.timestamp).getTime() + 0); // timestamp already UTC ISO; convert to IST
    const istStr = new Date(Date.parse(c.timestamp) ).toLocaleString("en-CA", { timeZone: TZ, hour12: false }).replace(", ", " ");
    void ist;
    return `${istStr},${c.open},${c.high},${c.low},${c.close},${c.volume}`;
  });
  const file = `data/${symbol}-${interval}-${days}d.csv`;
  writeFileSync(file, `timestamp_ist,open,high,low,close,volume\n${rows.join("\n")}\n`);
  console.log(`${candles.length} candles → ${file}`);
  console.log(`range: ${rows[0]?.split(",")[0]} → ${rows.at(-1)?.split(",")[0]}`);
}
main().catch(console.error);
