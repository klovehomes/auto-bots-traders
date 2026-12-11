"""Daily runner for the $200B four-category scan (v41, Trendia anti-stall).

Runs four_category_scan.py once a day at 17:05 America/New_York —
after the 16:00 ET close, so the bars are complete — and writes
four_category_scan_<last-trading-day>.json into SCAN_OUT_DIR
(default /data/scan-mcap200, the shared fleet-data volume the engine
reads through TRENDIA_SCAN_DIR).

Never runs intraday: the as-of date is today only after 16:30 ET,
otherwise yesterday, so a run that happens while the market is open
(or a container restart mid-session) pins to the last real close
instead of a partial bar. Runs once immediately at startup with
that same rule, so a fresh deploy has a scan within minutes instead
of waiting for 17:05.

Env:
  SCAN_OUT_DIR  where the JSON/MD land (default /data/scan-mcap200)
"""

import os
import subprocess
import sys
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
OUT_DIR = os.environ.get("SCAN_OUT_DIR", "/data/scan-mcap200")
RUN_HOUR, RUN_MINUTE = 17, 5
# Only use today's bars once the close is safely in (16:00 ET) plus a
# buffer for yfinance to publish them; before that, pin to yesterday.
CLOSE_BUFFER_MINUTES = 30


def asof_for(now: datetime) -> str:
    """The as-of date a run at `now` may use: today after the close
    buffer, otherwise the previous calendar day (the scan script then
    stamps by the last trading day in the data)."""
    if now.hour * 60 + now.minute >= 16 * 60 + CLOSE_BUFFER_MINUTES:
        return now.date().isoformat()
    return (now.date() - timedelta(days=1)).isoformat()


def run_once(asof: str) -> None:
    print(f"[scan] running $200B scan as-of {asof} -> {OUT_DIR}", flush=True)
    result = subprocess.run(
        [
            sys.executable,
            os.path.join(os.path.dirname(os.path.abspath(__file__)),
                         "four_category_scan.py"),
            "--min-mcap", "200e9",
            "--asof", asof,
            "--out", OUT_DIR,
        ],
        check=False,
    )
    if result.returncode != 0:
        print(f"[scan] scan failed (exit {result.returncode}) — "
              f"previous JSON stays in place; engine treats a missing "
              f"scan as no-trade", flush=True)
    else:
        print("[scan] done", flush=True)


def next_run(now: datetime) -> datetime:
    target = now.replace(hour=RUN_HOUR, minute=RUN_MINUTE,
                         second=0, microsecond=0)
    if target <= now:
        target += timedelta(days=1)
    return target


def main() -> None:
    run_once(asof_for(datetime.now(ET)))
    while True:
        wait = (next_run(datetime.now(ET)) - datetime.now(ET)).total_seconds()
        print(f"[scan] next run at 17:05 ET (in {wait / 3600:.1f}h)",
              flush=True)
        time.sleep(wait)
        run_once(asof_for(datetime.now(ET)))


if __name__ == "__main__":
    main()
