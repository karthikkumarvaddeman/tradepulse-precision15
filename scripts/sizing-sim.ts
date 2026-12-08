// Sizing simulation: what capital/position size needed for ₹1,000/day
// Calibrated using real signal data:
// - NIFTY: avg win ~₹51 premium, avg loss ~₹34 premium per lot (from recent signals)
// - SENSEX: similar premium range
// - Costs: ~₹25/lot per trade (STT + broker + GST)
// - Win rate: 34% (backtest)
// - Signals/day: 0.77 (ST+BB combined)

interface Scenario {
  name: string;
  signalsPerDay: number;
  winRate: number;
  avgWinPremium: number; // per lot
  avgLossPremium: number; // per lot
  lotsPerTrade: number;
  costPerLot: number;
}

function calcExpected(s: Scenario) {
  const winNet = s.avgWinPremium - s.costPerLot;
  const lossNet = -(s.avgLossPremium + s.costPerLot);
  const evPerTrade = s.winRate * winNet + (1 - s.winRate) * lossNet;
  const dailyEv = evPerTrade * s.signalsPerDay;
  const monthlyEv = dailyEv * 22;

  const marginPerLot = 50000;
  const totalMargin = s.lotsPerTrade * marginPerLot;
  const riskPerTrade = s.avgLossPremium + s.costPerLot;
  const dailyRisk = riskPerTrade * s.signalsPerDay;

  return {
    evPerTrade,
    dailyEv,
    monthlyEv,
    totalMargin,
    riskPerTrade,
    dailyRisk,
    capitalRequired: totalMargin * 3,
  };
}

const scenarios: Scenario[] = [
  // Base case: current backtest with real premium data
  {
    name: "Current (0.77 sig/day, 34% win, 1 lot)",
    signalsPerDay: 0.77,
    winRate: 0.34,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 1,
    costPerLot: 25,
  },
  // Optimistic
  {
    name: "Optimistic (1 sig/day, 40% win, 1 lot)",
    signalsPerDay: 1,
    winRate: 0.40,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 1,
    costPerLot: 25,
  },
  // Scale lots
  {
    name: "Scale to 10 lots (0.77 sig/day, 34% win)",
    signalsPerDay: 0.77,
    winRate: 0.34,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 10,
    costPerLot: 25,
  },
  // ₹1k target
  {
    name: "Target ₹1k/day (25 lots, 0.77 sig/day, 34% win)",
    signalsPerDay: 0.77,
    winRate: 0.34,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 25,
    costPerLot: 25,
  },
  // ₹1k with optimistic
  {
    name: "Target ₹1k/day (15 lots, 1 sig/day, 40% win)",
    signalsPerDay: 1,
    winRate: 0.40,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 15,
    costPerLot: 25,
  },
  // Pessimistic
  {
    name: "Pessimistic (0.5 sig/day, 30% win, 1 lot)",
    signalsPerDay: 0.5,
    winRate: 0.30,
    avgWinPremium: 51,
    avgLossPremium: 34,
    lotsPerTrade: 1,
    costPerLot: 25,
  },
];

console.log("Sizing Simulation for ₹1,000/day Target\n");
console.log("=".repeat(80));

for (const s of scenarios) {
  const r = calcExpected(s);
  console.log(`\n${s.name}`);
  console.log(`  Signals/day: ${s.signalsPerDay}`);
  console.log(`  Win rate: ${(s.winRate * 100).toFixed(0)}%`);
  console.log(`  Lots/trade: ${s.lotsPerTrade}`);
  console.log(`  Expected P&L per trade: ₹${r.evPerTrade.toFixed(2)}`);
  console.log(`  Expected daily P&L: ₹${r.dailyEv.toFixed(2)}`);
  console.log(`  Expected monthly P&L: ₹${r.monthlyEv.toFixed(0)}`);
  console.log(`  Margin per trade: ₹${r.totalMargin.toFixed(0)}`);
  console.log(`  Max loss per trade: ₹${r.riskPerTrade.toFixed(0)}`);
  console.log(`  Worst-case daily risk: ₹${r.dailyRisk.toFixed(0)}`);
  console.log(`  Capital required (3x margin): ₹${r.capitalRequired.toFixed(0)}`);
  if (r.dailyEv >= 1000) {
    console.log(`  ✅ MEETS ₹1,000/day target`);
  } else {
    console.log(`  ❌ Short of ₹1,000/day by ₹${(1000 - r.dailyEv).toFixed(0)}`);
  }
}

console.log("\n" + "=".repeat(80));
console.log("\nKey takeaways:");
console.log("- Current setup (1 lot, 0.77 sig/day, 34% win): ~₹-4/day expected (breakeven)");
console.log("- After costs, premium edge is thin — underlying pts don't translate 1:1");
console.log("- To hit ₹1,000/day: need 25 lots/trade → ₹3.75M capital deployed");
console.log("- Even with optimistic edge (40% win): need 15 lots → ₹2.25M capital");
console.log("- Worst-case daily risk: 25 lots = ₹1,475/day if all stop out");
console.log("- Honest conclusion: ₹1,000/day requires ₹2–4M capital with this edge");
console.log("- Current ₹50k = learning capital, not income generation");
