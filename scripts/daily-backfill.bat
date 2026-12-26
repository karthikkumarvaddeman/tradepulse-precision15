@echo off
REM Daily NIFTY option-candle backfill — runs after market close on weekdays.
REM Refreshes the last 10 days of 1m candles for live CE/PE contracts into
REM data\nifty_options.sqlite3 (schema-compatible with nifty_option_collector).
cd /d "C:\Users\busir\PlayWriteTestCases\tradepulse-precision15"
echo === %DATE% %TIME% backfill start === >> data\backfill.log
"C:\Program Files\nodejs\npx.cmd" tsx scripts\option-backfill.ts 10 800 2 >> data\backfill.log 2>&1
echo === %DATE% %TIME% backfill exit %ERRORLEVEL% === >> data\backfill.log
