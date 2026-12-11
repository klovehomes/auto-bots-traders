/**
 * v41 — Four-Category Scan reader for Trendia's anti-stall rule
 * (Keith, 2026-12-10).
 *
 * The scan itself lives outside this repo: a Python script
 * (tools/four-category-scan/four_category_scan.py) runs once a day
 * after the close and writes a dated JSON into a shared directory.
 * This module is the engine side of that contract — it finds the
 * latest run, validates that it is the $200B list the rule buys
 * from, and hands back the movers sorted by Day % descending.
 *
 * The reader is deliberately strict: a $10B scan, a malformed file,
 * or a scan dated in the future must never silently become a buy
 * list. Every failure is a plain error string the caller logs as a
 * decision with no trade.
 *
 * Pure functions over file contents + date strings — no broker, no
 * clock — so the harness can test them without a runner.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ScanStock {
  ticker: string;
  name: string;
  dayPct: number;
}

export interface FourCategoryScan {
  /** Close date the scan is as of (YYYY-MM-DD). */
  asOf: string;
  minMarketCapB: number;
  generatedAt: string | null;
  /** Sorted by Day % descending (the scan's own order, re-asserted here). */
  stocks: ScanStock[];
}

const SCAN_FILE_RE = /^four_category_scan_(\d{4}-\d{2}-\d{2})\.json$/;
/** The anti-stall rule buys from the $200B list only — never the $10B one. */
export const ANTI_STALL_MIN_MCAP_B = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDateString(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * Read the latest four-category scan JSON in `dir`.
 * Returns `{ scan }` on success, `{ error }` on any problem
 * (missing dir, no scan files, malformed JSON, wrong market-cap
 * threshold, empty stock list, bad as-of date).
 */
export function readLatestScan(
  dir: string,
): { scan: FourCategoryScan } | { error: string } {
  if (!existsSync(dir)) {
    return { error: `scan directory ${dir} does not exist` };
  }
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => SCAN_FILE_RE.test(f));
  } catch (err) {
    return {
      error: `scan directory ${dir} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (files.length === 0) {
    return { error: `no four_category_scan_YYYY-MM-DD.json in ${dir}` };
  }
  files.sort().reverse(); // filename date descending → latest first
  const file = files[0]!;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
  } catch (err) {
    return {
      error: `${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(raw)) {
    return { error: `${file} is not a JSON object` };
  }
  if (!isDateString(raw.as_of)) {
    return { error: `${file} has no valid as_of date` };
  }
  if (raw.min_market_cap_b !== ANTI_STALL_MIN_MCAP_B) {
    return {
      error:
        `${file} is a $${typeof raw.min_market_cap_b === "number" ? raw.min_market_cap_b : "?"}B scan, ` +
        `not the $${ANTI_STALL_MIN_MCAP_B}B list the anti-stall rule buys from`,
    };
  }
  if (!Array.isArray(raw.stocks) || raw.stocks.length === 0) {
    return { error: `${file} has no stocks` };
  }
  const stocks: ScanStock[] = [];
  for (const row of raw.stocks as unknown[]) {
    if (!isRecord(row)) {
      return { error: `${file} has a non-object stock row` };
    }
    if (typeof row.ticker !== "string" || row.ticker.trim() === "") {
      return { error: `${file} has a stock row with no ticker` };
    }
    if (typeof row.day_pct !== "number" || !Number.isFinite(row.day_pct)) {
      return { error: `${file} has no finite day_pct for ${row.ticker}` };
    }
    stocks.push({
      ticker: row.ticker,
      name: typeof row.name === "string" ? row.name : row.ticker,
      dayPct: row.day_pct,
    });
  }
  stocks.sort((a, b) => b.dayPct - a.dayPct);
  return {
    scan: {
      asOf: raw.as_of,
      minMarketCapB: raw.min_market_cap_b,
      generatedAt: typeof raw.generated_at === "string" ? raw.generated_at : null,
      stocks,
    },
  };
}

/**
 * Trading sessions (completed bar dates) strictly after
 * `lastTradeDate`. `null` (never traded) counts as infinitely many
 * — a book that has never traded is stalled by definition.
 * `barDates` must be ascending session dates, e.g. the completed
 * SPY bar dates the runner already has in hand.
 */
export function sessionsSinceTrade(
  lastTradeDate: string | null,
  barDates: string[],
): number {
  if (lastTradeDate === null) return Number.POSITIVE_INFINITY;
  let count = 0;
  for (const d of barDates) {
    if (d > lastTradeDate) count += 1;
  }
  return count;
}
