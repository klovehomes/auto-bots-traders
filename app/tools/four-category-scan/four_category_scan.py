"""Four-Category Scan — BEARISH-TO-BULLISH MOVERS.

VENDORED COPY (v41, 2026-12-10): this file and stock_screener.py are
copies of ~/workspace/briefing/four_category_scan.py and
~/workspace/briefing/stock_screener.py, kept in the repo so the
fleet's `scan` service can run the $200B scan on the VM without
depending on a path that only exists on the dev machine. If the
briefing copies change, copy them here again — do not edit the two
copies apart. The scan criteria and their ambiguities are documented
in ~/workspace/trading-bots/four-category-scan-spec.md.

Source criteria (from a third-party bot's screenshot, "Four-Category Scan —
2026-12-03", category BEARISH-TO-BULLISH MOVERS):
    new entrant + MACD+/above 50MA, golden cross <=10d, or first +MACD
    hist in 60d

Operational definitions (pinned down for this run; see
~/workspace/trading-bots/four-category-scan-spec.md for the full spec):
  * Universe: TICKERS from stock_screener.py with market cap >= $10B
    (yfinance info, same filter as the morning briefing screener).
  * Price data: daily closes, 2 years of history (need 200-day MA).
  * Indicators (standard): 50-day SMA, 200-day SMA, MACD = EMA12 - EMA26,
    signal = EMA9 of MACD, histogram = MACD - signal.
  * Gate: close > 50-day SMA on the as-of close.
  * Trigger A (MACD+ combined state): (hist > 0 AND close > 50MA) is true
    now, and the current contiguous run of that state started within the
    last 60 trading days (run length <= 60).
  * Trigger B (golden cross): 50-day SMA crossed above the 200-day SMA on
    one of the last 10 trading days.
  * Trigger C (first +MACD hist in 60d): the most recent histogram sign
    change from negative to positive happened within the last 60 trading
    days, and the histogram was not already positive 60 trading days ago.
  * Days = trading days since the earliest qualifying trigger first fired,
    counting the as-of close as day 1 (so a trigger firing on the as-of
    close shows Days = 1).
  * Day % = as-of close vs prior close, in percent.
  * Sort: Day % descending (matches the screenshot's order).

Usage: ~/workspace/briefing/venv/bin/python four_category_scan.py [--out dir]
Writes four_category_scan_YYYY-MM-DD.md and .json into the out dir
(default: the script's directory).
"""

import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import numpy as np
import pandas as pd
import yfinance as yf

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stock_screener import TICKERS

import argparse as _argparse
_parser = _argparse.ArgumentParser()
_parser.add_argument("--min-mcap", type=float, default=10e9)
_parser.add_argument("--out", default=None)
_parser.add_argument("--asof", default=None,
                     help="YYYY-MM-DD: ignore bars after this date (use a prior close instead of today's partial bar)")
_args, _unknown = _parser.parse_known_args()
MKT_CAP_MIN = _args.min_mcap
HISTORY_PERIOD = "2y"
MIN_HISTORY_BARS = 250
MACD_WINDOW_DAYS = 60
GOLDEN_CROSS_WINDOW_DAYS = 10


def fetch_info(ticker, retries=3):
    for attempt in range(retries):
        try:
            info = yf.Ticker(ticker).info
            mc = info.get("marketCap")
            name = info.get("longName") or info.get("shortName") or ticker
            if mc:
                return ticker, {"market_cap": mc, "name": name}
            return ticker, None
        except Exception:
            time.sleep(2 * (attempt + 1))
    return ticker, None


def evaluate(closes: pd.Series):
    """Return (qualifies, days, day_pct, triggers) for one ticker's closes.

    closes: daily close Series, ascending by date, last bar = as-of close.
    """
    c = closes.values.astype(float)
    n = len(c)
    if n < MIN_HISTORY_BARS:
        return None
    s = pd.Series(c)
    sma50 = s.rolling(50).mean().values
    sma200 = s.rolling(200).mean().values
    ema12 = s.ewm(span=12, adjust=False).mean().values
    ema26 = s.ewm(span=26, adjust=False).mean().values
    macd = ema12 - ema26
    signal = pd.Series(macd).ewm(span=9, adjust=False).mean().values
    hist = macd - signal

    last = n - 1
    # Gate: currently above the 50-day MA.
    if np.isnan(sma50[last]) or c[last] <= sma50[last]:
        return None

    combined = (hist > 0) & (c > sma50)  # NaN comparisons -> False
    if not combined[last]:
        # Trigger A needs the combined state true now; B/C can still fire
        # only if the gate holds, which it does — but B/C also require the
        # stock to be in a bullish turn, so keep evaluating them.
        pass

    days_list = []
    triggers = []

    # Trigger A: MACD+ combined state — current run started within 60 days.
    if combined[last]:
        start = last
        while start - 1 >= 0 and combined[start - 1]:
            start -= 1
        run_len = last - start + 1  # counting the as-of close as day 1
        if run_len <= MACD_WINDOW_DAYS:
            days_list.append(run_len)
            triggers.append("A:MACD+")

    # Trigger B: golden cross within the last 10 trading days.
    cross = (sma50[1:] > sma200[1:]) & (sma50[:-1] <= sma200[:-1])
    # cross[i] refers to the cross happening on bar i+1.
    for bar in range(max(1, last - GOLDEN_CROSS_WINDOW_DAYS + 1), last + 1):
        if cross[bar - 1]:
            days_list.append(last - bar + 1)
            triggers.append("B:golden-cross")
            break  # earliest cross in the window = longest ago

    # Trigger C: first +MACD hist in 60d — most recent neg->pos histogram
    # crossing within the last 60 trading days, and the histogram was not
    # already positive 60 trading days ago.
    neg_to_pos = (hist[1:] > 0) & (hist[:-1] < 0)
    hist_60_ago = hist[last - MACD_WINDOW_DAYS]
    if not (np.isnan(hist_60_ago) or hist_60_ago > 0):
        for bar in range(last, max(0, last - MACD_WINDOW_DAYS), -1):
            if neg_to_pos[bar - 1]:
                days_list.append(last - bar + 1)
                triggers.append("C:first+hist")
                break  # most recent crossing

    if not days_list:
        return None

    # Days = since the EARLIEST qualifying trigger first fired.
    days = max(days_list)
    day_pct = (c[last] / c[last - 1] - 1.0) * 100.0
    return {"days": int(days), "day_pct": round(float(day_pct), 2),
            "triggers": triggers}


def main():
    out_dir = (
        sys.argv[sys.argv.index("--out") + 1]
        if "--out" in sys.argv
        else os.path.dirname(os.path.abspath(__file__))
    )
    os.makedirs(out_dir, exist_ok=True)

    print(f"Fetching info for {len(TICKERS)} tickers...", flush=True)
    infos = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for ticker, data in ex.map(fetch_info, TICKERS):
            if data:
                infos[ticker] = data
    print(f"Got info for {len(infos)} tickers", flush=True)

    big = {t: d for t, d in infos.items() if d["market_cap"] >= MKT_CAP_MIN}
    print(f"{len(big)} tickers at/above ${MKT_CAP_MIN/1e9:.0f}B market cap", flush=True)

    print(f"Downloading {HISTORY_PERIOD} daily history...", flush=True)
    hist = yf.download(
        tickers=list(big.keys()), period=HISTORY_PERIOD, interval="1d",
        auto_adjust=False, progress=False, threads=True,
    )
    closes = hist["Close"]
    closes.index = (
        closes.index.tz_convert(None)
        if closes.index.tz is not None
        else closes.index
    )
    if _args.asof:
        from datetime import date as _date
        _cutoff = _date.fromisoformat(_args.asof)
        closes = closes.loc[closes.index.date <= _cutoff]
        print(f"Pinned to bars on/before {_cutoff}", flush=True)
    last_date = closes.index[-1].date()
    print(f"Last trading day in data: {last_date}", flush=True)

    results = []
    skipped = []
    for ticker, data in big.items():
        if ticker not in closes:
            skipped.append((ticker, "no history returned"))
            continue
        series = closes[ticker].dropna()
        if len(series) < MIN_HISTORY_BARS:
            skipped.append((ticker, f"only {len(series)} bars"))
            continue
        ev = evaluate(series)
        if ev is None:
            continue
        results.append({
            "ticker": ticker,
            "name": data["name"],
            "day_pct": ev["day_pct"],
            "days": ev["days"],
            "triggers": ev["triggers"],
            "market_cap_b": round(data["market_cap"] / 1e9, 1),
        })

    # Sort the way the screenshot does: Day % descending.
    results.sort(key=lambda r: r["day_pct"], reverse=True)

    stamp = str(last_date)
    payload = {
        "scan": "Four-Category Scan — BEARISH-TO-BULLISH MOVERS",
        "as_of": stamp,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "universe_size": len(TICKERS),
        "min_market_cap_b": MKT_CAP_MIN / 1e9,
        "universe_above_mincap": len(big),
        "qualified_count": len(results),
        "skipped": [{"ticker": t, "reason": r} for t, r in skipped],
        "stocks": results,
    }
    with open(os.path.join(out_dir, f"four_category_scan_{stamp}.json"), "w") as f:
        json.dump(payload, f, indent=2)

    lines = [
        f"# Four-Category Scan — BEARISH-TO-BULLISH MOVERS (as of {stamp})",
        "",
        f"US stocks with market cap >= ${MKT_CAP_MIN/1e9:.0f}B, close above the 50-day moving "
        f"average, with at least one trigger: MACD+ combined state "
        f"(histogram > 0 and above 50MA) first true within 60 trading days, "
        f"golden cross (50MA above 200MA) within 10 trading days, or first "
        f"positive MACD histogram in 60 trading days. **{len(results)} qualify.** "
        f"Universe: {len(TICKERS)} tickers from the morning-briefing screener; "
        f"{len(big)} above ${MKT_CAP_MIN/1e9:.0f}B; {len(skipped)} skipped "
        f"(insufficient history / no data). Sorted by Day % descending, "
        f"matching the source bot's order.",
        "",
        "| Ticker | Day % | Days | Name | Triggers |",
        "|--------|------:|-----:|------|----------|",
    ]
    for r in results:
        lines.append(
            f"| {r['ticker']} | {r['day_pct']:+.2f}% | {r['days']} | "
            f"{r['name']} | {', '.join(r['triggers'])} |"
        )
    lines += [
        "",
        "Definitions: **Day %** = as-of close vs prior close. **Days** = "
        "trading days since the earliest qualifying trigger first fired, "
        "counting the as-of close as day 1. **Triggers** — A:MACD+ = combined "
        "state (MACD histogram > 0 and close > 50MA) first true within 60 "
        "trading days; B:golden-cross = 50MA crossed above 200MA within 10 "
        "trading days; C:first+hist = most recent negative-to-positive MACD "
        "histogram crossing within 60 trading days. Full spec: "
        "~/workspace/trading-bots/four-category-scan-spec.md",
    ]
    md_path = os.path.join(out_dir, f"four_category_scan_{stamp}.md")
    with open(md_path, "w") as f:
        f.write("\n".join(lines) + "\n")

    print(f"Qualified: {len(results)}, skipped: {len(skipped)}", flush=True)
    for r in results:
        print(f"  {r['ticker']}: {r['day_pct']:+.2f}%  Days {r['days']}  "
              f"{r['name'][:40]}  [{', '.join(r['triggers'])}]", flush=True)
    print(f"Wrote {md_path}", flush=True)


if __name__ == "__main__":
    main()
