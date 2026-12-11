# Four-Category Scan service (v41 — Trendia anti-stall)

Runs the $200B bearish-to-bullish movers scan once a day and writes
the dated JSON the engine's anti-stall rule reads. Without this
service Trendia's stall-buy can never fire on the VM: the engine
logs a decision and makes no trade when no scan file is present.

## What runs

- `four_category_scan.py` + `stock_screener.py` — vendored copies of
  `~/workspace/briefing/four_category_scan.py` and
  `~/workspace/briefing/stock_screener.py`. The scan service only
  ever imports `TICKERS` from the screener; it never runs the
  screener's main. **If the briefing copies change, copy them here
  again — do not edit the two copies apart.**
- `run_scan.py` — the daily loop. Runs once at startup, then every
  day at 17:05 America/New_York (after the 16:00 ET close, so bars
  are complete). The as-of date is today only after 16:30 ET,
  otherwise yesterday, so a run never uses a partial intraday bar.
  A failed run leaves the previous JSON in place; the engine treats
  a missing/stale scan as no-trade, never as a reason to guess.
- Output: `four_category_scan_YYYY-MM-DD.json` (+ a human-readable
  `.md` twin) in `SCAN_OUT_DIR` (default `/data/scan-mcap200`,
  the shared `fleet-data` volume). The engine reads the same path
  through `TRENDIA_SCAN_DIR`.

## Wiring

`docker-compose.yml` runs this as the `scan` service (shared
`fleet-data` volume) and sets `TRENDIA_SCAN_DIR=/data/scan-mcap200`
on the engine. No API keys: yfinance is public market data. Deploy
is Keith's normal step — `git pull` + `docker compose up -d --build`
— and the first scan lands within minutes of the container starting.

## Checking it

- `docker compose exec scan ls /data/scan-mcap200` — dated JSONs.
- `docker compose logs scan` — one line per run ("running $200B
  scan as-of … -> /data/scan-mcap200", then "done").
- The engine logs a `PAPER · ANTI-STALL` decision whenever the
  stall rule fires, is skipped, or finds no usable scan.
