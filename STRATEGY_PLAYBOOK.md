# Data-Tuned Intraday NIFTY/SENDEX Strategy Playbook

## Today's Inputs (fill before execution)
- **Index Focus:** NIFTY / SENSEX / Both
- **Market Open & Levels:** GIFT Nifty cue at [___]; PDH [___] / PDL [___] / PDC [___]; Opening Range (9:15–9:30): High [___] / Low [___]
- **Volatility & Expiry Context:** India VIX [___]; Today is [NIFTY/SENSEX/Non] expiry; RBI/macro/earnings triggers: [list if any]
- **Chart Timeframes:** 15-min for structure, 5-min for execution

---

## 1. Instrument Selection Matrix (Backtest-Informed)

| Condition | Deploy Futures | Deploy Options |
|---|---|---|
| **India VIX > 18** (high volatility) | ✅ Preferred — bypass theta/skew | ❌ Avoid naked options — premium too rich |
| **India VIX ≤ 13** (low volatility) | ❌ Options offer better leverage | ✅ Buy ATM/ITM options on confirmed setups |
| **Confirmed ST flip** (Supertrend transition) | ✅ Either works — futures for purity, options for leverage | ✅ Options OK if premium ≤ 0.8% of spot and OI/volume pass gates |
| **BB band breakout** (2σ+ break) | ✅ Futures preferred — cleaner on rare strong moves | ❌ Options — breakouts are rare; avoid paying theta on false moves |
| **Weak setups** (gap-follow, fade, reversal) | ❌ Futures — tested negative | ❌ Options — these don't work; don't trade them |

**Liquidity gate (non-negotiable):** Option volume ≥ 1,000, OI ≥ 500, spread ≤ 0.5% of premium. If fails, use futures or skip.

---

## 2. Session-Wise Execution Rules (IST)

### 9:15–9:30 AM: Opening Range — Observe Only
- **No entries** — wait for first completed 15m candle (9:30 close). Flips don't fire before 9:45 anyway
- **Record OR high/low** — use as reference only. Gaps > 0.4% trend strongly; don't fade them (fade tested negative)
- **Spread check:** Bid-ask must be ≤ 2 ticks before any entry. If wider, wait

### 9:30–11:30 AM: Primary Signal Window
- **ST14x3 flip:** If Supertrend(14,3) flips BULLISH→BEARISH or vice versa on a completed 15m candle → **BUY_PUT / BUY_CALL** at close. This is your primary edge (~25 pts/trade, 34% win rate)
- **BB20x2.5 breakout:** If close crosses outside Bollinger(20, 2.5) band → consider secondary signal (tested ~40 pts/trade, rare)
- **Range filter:** Only take ST flip if candle range ≥ 0.8×ATR — eliminates weak flips, costs almost nothing
- **Volume filter:** **Do not apply** — tested; quiet flips outperform loud ones
- **HTF trend filter:** **Do not apply** — tested; adds no edge
- **Entry:** Signal fires at candle close. You have ~30 min to enter — don't chase; use limit orders near bid/ask

### 11:30 AM–1:30 PM: Midday Chop Filter
- **Automatic signal continuation:** Engine continues evaluating every 15m candle — if a flip fires here, trade it
- **Manual override:** If price has been consolidating in ±0.3% range for 1+ hour, skip new signals until a fresh 15m candle breaks the range with volume surge
- **No discretionary entries:** Don't invent fade trades or reversal plays — these don't work in your data

### 1:30–3:15 PM: Late Window
- **ST flips remain valid** until 15:00 — test showed entry window end doesn't hurt edge
- **No entries after 2:45 PM** — insufficient time for trend development before EOD
- **EOD exit:** All positions square off at 3:10 PM market price if neither stop nor target hit

### 3:15 PM: Hard Square-Off
- **Close everything** — no exceptions

---

## 3. Entry, Stop-Loss & Exit Rules (Backtest-Validated)

### Entry Triggers
- **ST flip:** Supertrend direction changes on completed 15m candle → enter at candle close
- **BB breakout:** Close outside Bollinger(20, 2.5) band → enter at close
- **No discretionary triggers:** Do not enter on OR breakouts, VWAP reclaims, EMA crosses, RSI divergences — all tested weaker or negative

### Stop-Loss Placement
- **Spot-level stop:** 1.5×ATR(14) beyond entry in adverse direction
- **Option premium stop:** 15% premium loss for ATM, 20% for OTM
- **Stop trail:** If price moves 1×ATR in favor, trail to breakeven. If 2×ATR, trail to 0.5×ATR in favor

### Target Rules
- **Primary target:** 1.5R (1.5× stop distance) — this is what the backtest used
- **EOD exit:** If neither stop nor target hit by 3:10 PM, close at market

### Minimum Point-Capture (Cost Recovery)
- **NIFTY futures:** 20 pts minimum
- **SENSEX futures:** 80 pts minimum
- **Options:** 0.5% of premium before any partial exit

---

## 4. Strict No-Trade & Kill-Switch Conditions

### Market Regime No-Trade Zones
- **Inside narrow day:** If daily range < 0.4% of spot by 1:00 PM → skip new signals
- **Pre-announcement:** RBI policy, major macro, earnings → stop 30 min before, resume 30 min after
- **Spread too wide:** If futures bid-ask > 3 ticks or option spread > 0.5% of premium → skip
- **Liquidity failure:** Option volume < 1,000 or OI < 500 → skip, use futures or don't trade

### Daily Stop-Trading Triggers
- **Max consecutive losses:** 3 consecutive losses ≥ 1×ATR each → stop for session
- **Daily drawdown cap:** −3% of allocated intraday capital → close all, halt
- **Volatility spike:** VIX > 25 → reduce size 50%, stop after 1 more loss

### Signal Override
- **If you missed the entry window (signal > 30 min old)** → do not enter. Backtest showed entering 1 candle late costs edge
- **If price has already moved 0.5% beyond signal level** → do not chase. The edge is in the flip, not the run

---

## Required Live Data Points Before Acting
- Current spot level (NIFTY / SENSEX)
- India VIX level
- Option chain: volume, OI, bid/ask at ATM and ±2 strikes
- Supertrend(14,3) direction on 15m chart
- ATR(14) on 15m chart
- Bollinger(20, 2.5) upper/lower bands (if using BB secondary)
- Futures bid-ask spread

---

## What This Playbook Excludes (Proven Negative)

These looked good on paper but failed your backtests — don't use them:
- ❌ Gap fade (gap → fade back to close): tested +2285/37 but win rate 19%, too risky
- ❌ RSI2 fade, BB fade, Streak fade: all negative or barely breakeven
- ❌ DayHiLo breakout + volume filter: destroyed edge
- ❌ ST + 1h trend filter: reduced points
- ❌ Pullback entries after breakouts: no improvement over immediate entry
- ❌ Chart patterns (engulfing, inside bar, prev-close cross): all negative

---

**Tuning Source:** 180–246 day backtests on NIFTY/SENSEX 15m candles, tested across 50+ strategy variants. This playbook reflects only the rules that demonstrated positive, replicable edge in your data.

**Disclaimer:** Educational framework only. Past performance ≠ future results. Test in paper mode before real capital.

---

## Tier Validation Status (as of 2026-12-11)

*Review this section when deciding which tiers deserve real capital. Update after ~20+ live paper trades per tier.*

| Tier | Instrument | Trigger | Evidence | Live Status | Verdict |
|---|---|---|---|---|---|
| **ST(14,3) flip** | Options | 15m Supertrend flip, range ≥0.8×ATR filter | 180-day backtest +36 pts/trade; live closed-trades ₹20.9k/13 trades (9W/4L) as of Dec 11 | ✅ Approval-gated option signals | **PRIMARY EDGE — keep** |
| **SWING8 confirmed** | Options | 8-candle high/low break + margin ≥0.1×ATR + strong close; **entries cut off after 13:30 IST** | 300-day sequential: +28 pts/trade, 35% WR (cutoff variant); real-premium backtest positive both expiry tenors but ~30 trades only | ✅ Approval-gated option signals + paper alerts | **PROMISING — observe 2–4 weeks** |
| **SWING8 base** | Futures | Same break, no confirmation filters, no time cutoff | 300-day spot: +10k pts total; futures 47-day window: breakeven/negative | ✅ Paper-tracked in futures chain | **WEAK — watch only** |
| **BB20x2.5 breakout** | Options | Band breakout | Real-premium backtest NEGATIVE (−₹1.5k to −₹2.6k per window); cost-fragile | 🟡 Telegram + paper alerts only | **DO NOT promote to signals** |
| **Futures chain (ST+BB+swing)** | Futures | First of ST/BB/swing per candle | BB carried 7-week futures window (+₹23k NIFTY / +₹15k SENSEX) | ✅ Paper-tracked | **Watch — best futures candidate** |
| **POC** | — | Volume-profile confluence | Lookahead bug found; honest retest −916 pts | ❌ Disabled (`POC_SIGNALS_ENABLED=false`) | **DEAD — do not revive without new evidence** |
| **Stocks/watchlist** | Equity | ST flips on stock candles | Not validated for this use | ❌ Disabled | **OFF** |

### Key numbers to remember
- Options costs (~₹100–250/lot incl. spread) kill high-frequency edges — per-trade quality > total capture for options
- Swing8's edge is *early entry*; its worst case is late-day signals (hence 13:30 cutoff)
- ST flip's edge is *confirmation*; fewer trades, bigger per-trade profit (~₹470/trade vs ~₹140 raw swing)
- Paper-tier results persist in `data/paper-trades.json`; query `/api/paper-log?date=YYYY-MM-DD`
- Manual signal closes with realized P&L persist in `data/signals.json` (`closedTrades`)

### Promotion rules
- A paper tier earns option-signal status only after ~20+ live paper trades with positive net P&L
- A signal tier gets demoted if live results contradict backtest over ~30 trades
- Never add a tier based on <30 backtest trades — that's noise
