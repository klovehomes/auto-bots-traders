"""Morning-briefing stock screener.

VENDORED COPY (v41, 2026-12-10): copy of
~/workspace/briefing/stock_screener.py, kept in the repo only because
four_category_scan.py imports TICKERS from it. The scan service never
runs this file's main() — it only needs the universe list. If the
briefing copy changes, copy it here again — do not edit the two
copies apart.

Original docstring: universe is curated large-cap US tickers; filter
is market cap > $10B AND last close > 50-day moving average; ranks by
market cap, takes top 80; flags new entries (did NOT pass the filter
10 trading days ago).
"""

import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import yfinance as yf

# ----------------------------------------------------------------------------
# Candidate universe: large-cap US-listed stocks (the $10B filter does the rest)
# ----------------------------------------------------------------------------
TICKERS = [
    # mega-cap tech / comm
    "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "GOOG", "META", "AVGO", "ORCL",
    "AMD", "NFLX", "CRM", "ADBE", "INTU", "NOW", "PLTR", "UBER", "COIN",
    "SHOP", "SQ", "PYPL", "ABNB", "DASH", "ARM", "SNOW", "CRWD", "PANW",
    "TEAM", "WDAY", "ADSK", "ANSS", "CDNS", "SNPS", "FTNT", "MSI", "AMAT",
    "LRCX", "KLAC", "MU", "DDOG", "ZS", "NET", "OKTA", "RBLX", "TTWO", "EA",
    "APP", "HOOD", "DKNG",
    # telecom / media
    "TMUS", "VZ", "T", "CMCSA", "CHTR", "WBD", "OMC",
    # consumer discretionary
    "TSLA", "HD", "MCD", "BKNG", "LOW", "TJX", "SBUX", "NKE", "MAR", "HLT",
    "GM", "F", "RIVN", "DHI", "LEN", "NVR", "DPZ", "YUM", "CMG", "EBAY",
    "ETSY", "GPC", "APTV", "LULU", "DECK", "ROST", "AZO", "ORLY", "TSCO",
    "BBY", "MGM", "LVS", "H", "EXPE", "CCL", "RCL", "NCLH",
    # consumer staples
    "WMT", "PG", "KO", "PEP", "COST", "PM", "MO", "MDLZ", "CL", "KMB",
    "GIS", "KHC", "STZ", "MNST", "KDP", "HSY", "MKC", "CHD", "CLX", "SJM",
    "CAG", "TSN", "ADM", "EL", "K", "TAP",
    # energy
    "XOM", "CVX", "COP", "EOG", "SLB", "MPC", "PSX", "VLO", "OXY", "HES",
    "DVN", "FANG", "EQT", "WMB", "KMI", "OKE", "LNG", "TRGP", "HAL", "BKR",
    "CTRA", "MRO",
    # financials
    "BRK-B", "JPM", "V", "MA", "BAC", "WFC", "MS", "GS", "C", "AXP",
    "SPGI", "BLK", "CME", "ICE", "AON", "MMC", "AJG", "PNC", "USB", "TFC",
    "COF", "SCHW", "BK", "STT", "AIG", "MET", "PRU", "AFL", "ALL", "TRV",
    "CB", "PGR", "AMP", "TROW", "LPLA", "RJF", "FITB", "HBAN", "RF", "KEY",
    "CFG", "MTB", "NTRS", "BEN", "IVZ", "BX", "KKR", "APO", "ARES", "CG",
    "ALLY", "DFS", "SYF", "PFG", "GL", "RGA", "L", "CINF", "ERIE", "WRB",
    # health care
    "LLY", "UNH", "JNJ", "ABBV", "MRK", "PFE", "TMO", "DHR", "ABT", "BMY",
    "AMGN", "GILD", "VRTX", "REGN", "ISRG", "SYK", "MDT", "BSX", "EW",
    "ZBH", "BDX", "ELV", "CI", "HUM", "CVS", "MCK", "COR", "CAH", "IQV",
    "A", "IDXX", "MTD", "WST", "RMD", "ALNY", "BIIB", "MRNA", "INCY",
    "TECH", "PODD", "DXCM", "GEHC", "SOLV", "HCA", "UHS", "DVA",
    # industrials
    "CAT", "DE", "HON", "UNP", "RTX", "BA", "LMT", "GD", "NOC", "GE",
    "MMM", "EMR", "ETN", "PH", "ITW", "CMI", "PCAR", "ODFL", "CSX", "NSC",
    "FDX", "UPS", "DAL", "UAL", "AAL", "LUV", "JBLU", "WM", "RSG", "CTAS",
    "CPRT", "FAST", "PAYX", "GWW", "XYL", "DOV", "ROK", "AME", "FTV",
    "TDG", "HEI", "HWM", "TXT", "ALLE", "IR", "OTIS", "CARR", "JCI",
    "TT", "AOS", "PNR", "SWK", "SNA",
    # materials
    "LIN", "APD", "SHW", "ECL", "DD", "DOW", "NEM", "FCX", "NUE", "STLD",
    "VMC", "MLM", "PKG", "BALL", "AVY", "IFF", "PPG", "ALB", "CE",
    # real estate / REITs
    "AMT", "PLD", "CCI", "EQIX", "PSA", "DLR", "O", "SPG", "WELL", "AVB",
    "EQR", "VICI", "CBRE", "CSGP",
    # utilities
    "NEE", "DUK", "SO", "D", "AEP", "EXC", "SRE", "XEL", "ED", "WEC",
    "ES", "PEG", "PPL", "EIX", "FE", "ETR", "CMS", "DTE", "AEE", "NI",
    "LNT", "ATO",
    # other large-cap US-listed names
    "SPOT", "MELI", "NU", "SE", "CEG", "GEV", "AXON", "TTD", "CRH", "VST",
]

MKT_CAP_MIN = 10e9
# Allow override for testing thresholds: python stock_screener.py --min-mcap 25e9
import argparse as _argparse
_parser = _argparse.ArgumentParser()
_parser.add_argument("--min-mcap", type=float, default=MKT_CAP_MIN)
_parser.add_argument("--out", default=None)
_args, _unknown = _parser.parse_known_args()
MKT_CAP_MIN = _args.min_mcap
TOP_N = 80
LOOKBACK_TRADING_DAYS = 10


def fetch_info(ticker, retries=3):
    for attempt in range(retries):
        try:
            info = yf.Ticker(ticker).info
            mc = info.get("marketCap")
            price = info.get("currentPrice") or info.get("regularMarketPrice")
            name = info.get("longName") or info.get("shortName") or ticker
            if mc and price:
                return ticker, {"market_cap": mc, "price": price, "name": name}
            return ticker, None
        except Exception:
            time.sleep(2 * (attempt + 1))
    return ticker, None


def main():
    out_dir = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else os.path.dirname(os.path.abspath(__file__))
    os.makedirs(out_dir, exist_ok=True)

    print(f"Fetching info for {len(TICKERS)} tickers...", flush=True)
    infos = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for ticker, data in ex.map(fetch_info, TICKERS):
            if data:
                infos[ticker] = data
    print(f"Got info for {len(infos)} tickers", flush=True)

    # Download 6 months of daily history for everything in one batch call
    print("Downloading daily history...", flush=True)
    hist = yf.download(
        tickers=list(infos.keys()), period="6mo", interval="1d",
        auto_adjust=False, progress=False, threads=True,
    )
    closes = hist["Close"]
    # yfinance may return tz-aware index; normalize
    closes.index = closes.index.tz_convert(None) if closes.index.tz is not None else closes.index
    last_date = closes.index[-1].date()
    print(f"Last trading day in data: {last_date}", flush=True)

    qualified = []
    for ticker, data in infos.items():
        mc = data["market_cap"]
        if mc <= MKT_CAP_MIN:
            continue
        series = closes[ticker].dropna() if ticker in closes else None
        if series is None or len(series) < 61:
            continue
        c = series.values
        close_now = float(c[-1])
        ma50_now = float(c[-50:].mean())
        if close_now <= ma50_now:
            continue
        # 10 trading days ago
        close_10 = float(c[-1 - LOOKBACK_TRADING_DAYS])
        ma50_10 = float(c[-1 - LOOKBACK_TRADING_DAYS - 50:-LOOKBACK_TRADING_DAYS].mean())
        mc_10 = mc * (close_10 / close_now)
        qualified_10 = (mc_10 > MKT_CAP_MIN) and (close_10 > ma50_10)
        pct_above = (close_now / ma50_now - 1.0) * 100.0
        qualified.append({
            "ticker": ticker,
            "name": data["name"],
            "price": round(close_now, 2),
            "ma50": round(ma50_now, 2),
            "pct_above_ma50": round(pct_above, 2),
            "market_cap_b": round(mc / 1e9, 1),
            "new_entry": not qualified_10,
        })

    qualified.sort(key=lambda r: r["market_cap_b"], reverse=True)
    top = qualified[:TOP_N]
    new_entries = [r for r in top if r["new_entry"]]

    result = {
        "as_of": str(last_date),
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "universe_size": len(TICKERS),
        "qualified_count": len(qualified),
        "shown": len(top),
        "new_entries_count": len(new_entries),
        "stocks": top,
    }
    with open(os.path.join(out_dir, "screener_result.json"), "w") as f:
        json.dump(result, f, indent=2)

    lines = [
        f"# Stocks above 50-day moving average (as of {last_date})",
        "",
        f"US stocks with market cap above $10B trading above their 50-day moving average, ranked by market cap. "
        f"{len(qualified)} qualify; showing top {len(top)}. ★ = new entry (did not qualify 10 trading days ago).",
        "",
        "| # | ★ | Ticker | Company | Price | % above 50DMA | Mkt cap ($B) |",
        "|---|----|--------|---------|-------|---------------|--------------|",
    ]
    # Ticker links to its Yahoo Finance 6-month chart (Keith, 2026-11-14).
    # Verified 2026-11-14 in the live browser: Yahoo ignores ?range=6mo on
    # load (it opens 1D), but ?period1/&period2= with a 6-month window opens
    # with 6M selected, 1-day interval. period1 = last close minus 6 months,
    # period2 = last close plus 3 days (buffer past the last trading day).
    import calendar as _calendar
    from datetime import timedelta as _timedelta
    from datetime import timezone as _timezone

    _m = last_date.month - 6
    _y = last_date.year + (_m - 1) // 12
    _m = (_m - 1) % 12 + 1
    _p1 = last_date.replace(
        year=_y, month=_m,
        day=min(last_date.day, _calendar.monthrange(_y, _m)[1]),
    )
    _p2 = last_date + _timedelta(days=3)
    _ts = lambda d: int(
        __import__("datetime").datetime(d.year, d.month, d.day, tzinfo=_timezone.utc).timestamp()
    )
    _period1, _period2 = _ts(_p1), _ts(_p2)
    for i, r in enumerate(top, 1):
        star = "★" if r["new_entry"] else ""
        chart_url = (
            f"https://finance.yahoo.com/quote/{r['ticker']}/chart/"
            f"?period1={_period1}&period2={_period2}&interval=1d"
        )
        lines.append(
            f"| {i} | {star} | [{r['ticker']}]({chart_url}) | {r['name'][:38]} | ${r['price']:,.2f} | "
            f"{r['pct_above_ma50']:+.1f}% | {r['market_cap_b']:,.1f} |"
        )
    with open(os.path.join(out_dir, "screener_briefing.md"), "w") as f:
        f.write("\n".join(lines) + "\n")

    print(f"Qualified: {len(qualified)}, showing: {len(top)}, new entries: {len(new_entries)}", flush=True)
    for r in new_entries:
        print(f"  NEW: {r['ticker']} ({r['name'][:30]})", flush=True)


if __name__ == "__main__":
    main()
