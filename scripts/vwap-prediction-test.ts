import { env } from "../src/config/env.js";
import { getInstruments, resolveIndexInstrument } from "../src/broker/instrumentMaster.js";
import { fetchHistoricalCandles, type KiteCredentials } from "../src/broker/kiteClient.js";

const TZ = "Asia/Kolkata";
const creds: KiteCredentials = { apiKey: env.KITE_API_KEY ?? "", accessToken: env.KITE_ACCESS_TOKEN };
const dayKey = (t: Date) => t.toLocaleDateString("en-CA", { timeZone: TZ });

function vwap(candles: { high: number; low: number; close: number; volume: number }[]): number {
  let sumPV = 0, sumV = 0;
  for (const c of candles) {
    const tp = (c.high + c.low + c.close) / 3;
    sumPV += tp * c.volume;
    sumV += c.volume;
  }
  return sumV > 0 ? sumPV / sumV : 0;
}

async function main() {
  const results: { date: string; symbol: string; prevVwap: number; prevClose: number; aboveVwap: boolean; nextOpen: number; gapPct: number; predictedUp: boolean; actualUp: boolean; correct: boolean }[] = [];

  for (const symbol of ["NIFTY", "SENSEX"] as const) {
    const spotEx = symbol === "NIFTY" ? "NSE" : "BSE";
    const master = await getInstruments(creds, spotEx);
    const index = resolveIndexInstrument(master, symbol);

    // Fetch 90 days of daily candles for VWAP calculation
    const from = new Date(new Date().getTime() - 90 * 86400e3);
    const to = new Date();
    const daily = await fetchHistoricalCandles(creds, index.instrumentToken, "day", from, to, false, TZ);
    daily.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    // Fetch 15m candles for each day to calculate VWAP
    const from15m = new Date(new Date().getTime() - 90 * 86400e3);
    const candles15m = await fetchHistoricalCandles(creds, index.instrumentToken, "15minute", from15m, to, false, TZ);
    candles15m.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    // Group 15m candles by day
    const byDay = new Map<string, typeof candles15m>();
    for (const c of candles15m) {
      const k = dayKey(new Date(c.timestamp));
      (byDay.get(k) ?? byDay.set(k, []).get(k)!).push(c);
    }

    // For each day, calculate VWAP and check next day's gap
    for (let i = 1; i < daily.length; i++) {
      const prevDay = daily[i - 1]!;
      const todayDay = daily[i]!;
      const prevDate = dayKey(new Date(prevDay.timestamp));
      const todayDate = dayKey(new Date(todayDay.timestamp));

      const prevDay15m = byDay.get(prevDate) ?? [];
      if (prevDay15m.length < 10) continue;

      const prevVwap = vwap(prevDay15m);
      const prevClose = prevDay.close;
      const aboveVwap = prevClose > prevVwap;

      const todayOpen = todayDay.open;
      const gapPct = ((todayOpen - prevClose) / prevClose) * 100;
      const actualUp = gapPct > 0.1;
      const predictedUp = aboveVwap;
      const correct = predictedUp === actualUp;

      results.push({
        date: todayDate,
        symbol,
        prevVwap,
        prevClose,
        aboveVwap,
        nextOpen: todayOpen,
        gapPct,
        predictedUp,
        actualUp,
        correct,
      });
    }
  }

  // Statistics
  const correct = results.filter((r) => r.correct);
  const incorrect = results.filter((r) => !r.correct);
  const accuracy = (correct.length / results.length) * 100;

  console.log(`\nVWAP Prediction Test (Last 90 days, NIFTY + SENSEX):`);
  console.log(`Total predictions: ${results.length}`);
  console.log(`Correct: ${correct.length} (${accuracy.toFixed(1)}%)`);
  console.log(`Incorrect: ${incorrect.length} (${(100 - accuracy).toFixed(1)}%)`);

  // Breakdown by symbol
  for (const sym of ["NIFTY", "SENSEX"] as const) {
    const symResults = results.filter((r) => r.symbol === sym);
    const symCorrect = symResults.filter((r) => r.correct);
    const symAccuracy = (symCorrect.length / symResults.length) * 100;
    console.log(`\n${sym}: ${symResults.length} predictions, ${symAccuracy.toFixed(1)}% accuracy`);
  }

  // Breakdown by prediction type
  const predictedUp = results.filter((r) => r.predictedUp);
  const predictedDown = results.filter((r) => !r.predictedUp);
  const upCorrect = predictedUp.filter((r) => r.correct);
  const downCorrect = predictedDown.filter((r) => r.correct);

  console.log(`\nWhen VWAP predicted UP (${predictedUp.length} times):`);
  console.log(`  Correct: ${upCorrect.length} (${((upCorrect.length / predictedUp.length) * 100).toFixed(1)}%)`);
  console.log(`When VWAP predicted DOWN (${predictedDown.length} times):`);
  console.log(`  Correct: ${downCorrect.length} (${((downCorrect.length / predictedDown.length) * 100).toFixed(1)}%)`);

  // Recent examples
  console.log(`\nRecent 10 predictions:`);
  results.slice(-10).forEach((r) => {
    const signal = r.aboveVwap ? "ABOVE_VWAP" : "BELOW_VWAP";
    const prediction = r.predictedUp ? "UP" : "DOWN";
    const actual = r.actualUp ? "UP" : "DOWN";
    const status = r.correct ? "✅" : "❌";
    console.log(`${r.date} ${r.symbol}: ${signal} → predicted ${prediction}, actual ${actual} ${status} (gap ${r.gapPct >= 0 ? "+" : ""}${r.gapPct.toFixed(2)}%)`);
  });

  // Conclusion
  console.log(`\nConclusion:`);
  if (accuracy > 55) {
    console.log(`VWAP has some predictive power (${accuracy.toFixed(1)}% accuracy)`);
  } else if (accuracy > 50) {
    console.log(`VWAP has weak predictive power (${accuracy.toFixed(1)}% accuracy)`);
  } else {
    console.log(`VWAP has no predictive power (${accuracy.toFixed(1)}% accuracy)`);
  }
}

main().catch(console.error);
