import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials } from "../src/broker/kiteClient.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };

async function main() {
  const results: { date: string; symbol: string; prevClose: number; todayOpen: number; gapPct: number; gapDirection: string }[] = [];

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, spotEx);
    const index = resolveIndexInstrument(master, symbol);

    // Fetch 60 days of daily candles
    const from = new Date(new Date().getTime() - 60 * 86400e3);
    const to = new Date();
    const daily = await fetchHistoricalCandles(creds, index.instrumentToken, "day", from, to, false, TZ);

    // Sort by date
    daily.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    // Calculate gaps
    for (let i = 1; i < daily.length; i++) {
      const prev = daily[i - 1]!;
      const cur = daily[i]!;
      const prevClose = prev.close;
      const todayOpen = cur.open;
      const gapPct = ((todayOpen - prevClose) / prevClose) * 100;
      const gapDirection = gapPct > 0.1 ? "GAP_UP" : gapPct < -0.1 ? "GAP_DOWN" : "FLAT";

      results.push({
        date: cur.timestamp.split("T")[0]!,
        symbol,
        prevClose,
        todayOpen,
        gapPct,
        gapDirection,
      });
    }
  }

  // Statistics
  const gapUps = results.filter((r) => r.gapDirection === "GAP_UP");
  const gapDowns = results.filter((r) => r.gapDirection === "GAP_DOWN");
  const flat = results.filter((r) => r.gapDirection === "FLAT");

  console.log(`\nGap Analysis (Last 60 days, NIFTY + SENSEX):`);
  console.log(`Total days analyzed: ${results.length}`);
  console.log(`GAP_UP (>0.1%): ${gapUps.length} (${((gapUps.length / results.length) * 100).toFixed(1)}%)`);
  console.log(`GAP_DOWN (<-0.1%): ${gapDowns.length} (${((gapDowns.length / results.length) * 100).toFixed(1)}%)`);
  console.log(`FLAT (±0.1%): ${flat.length} (${((flat.length / results.length) * 100).toFixed(1)}%)`);

  const avgGapUp = gapUps.reduce((sum, r) => sum + r.gapPct, 0) / gapUps.length;
  const avgGapDown = gapDowns.reduce((sum, r) => sum + r.gapPct, 0) / gapDowns.length;

  console.log(`\nAverage gap up: +${avgGapUp.toFixed(2)}%`);
  console.log(`Average gap down: ${avgGapDown.toFixed(2)}%`);

  // By symbol
  for (const sym of ["NIFTY", "SENSEX"] as const) {
    const symResults = results.filter((r) => r.symbol === sym);
    const symGapUps = symResults.filter((r) => r.gapDirection === "GAP_UP");
    const symGapDowns = symResults.filter((r) => r.gapDirection === "GAP_DOWN");
    console.log(`\n${sym}: ${symResults.length} days, ${symGapUps.length} gap ups, ${symGapDowns.length} gap downs`);
  }

  // Recent examples
  console.log(`\nRecent 10 gaps:`);
  results.slice(-10).forEach((r) => {
    console.log(`${r.date} ${r.symbol}: ${r.gapDirection} ${r.gapPct >= 0 ? "+" : ""}${r.gapPct.toFixed(2)}% (close ${r.prevClose.toFixed(0)} → open ${r.todayOpen.toFixed(0)})`);
  });
}

main().catch(console.error);
