import {
  detectHomingPigeon,
  rsiWilder,
  sma,
  stdDev,
  type TimedBar,
} from "./indicators.js";

/**
 * Snapback-style crypto mean reversion (v54 / PM16 hourly;
 * v55 / PM17 timeframe + entry-mode params).
 *
 * PolyCrypt9000's crypto sleeve trades like Snapback — buy the
 * stretch, sell the snap back — on a panel-chosen timeframe
 * (1h / 4h / 1d bars, one decision per completed bar, 24/7).
 * Periods count bars of that timeframe. The fast hourly setting
 * remains available, but the paper preset is daily z-only: the
 * Jan 1, 2027 fee model found hourly/4h variants net-negative
 * after Coinbase fees, with daily z-only the only variant
 * positive at entry taker over two years.
 *
 * Entry (per crypto_entry_mode, trend filter permitting):
 *   - z-score of the last completed close vs the mean_period
 *     mean (population SD, Snapback's convention) below z_entry,
 *   - RSI(rsi_period) below rsi_entry,
 *   combined as z-or-RSI / z-only / RSI-only / z-and-RSI, or
 *   - a confirmed homing pigeon on timeframe candles (toggle).
 * Trend filter (toggle): last close above the trend_period
 * average — only buy dips in an intact uptrend, Snapback's rule.
 *
 * Exits (first to fire): stop_loss_pct, take_profit_pct,
 * max hold in bars, mean overshoot z >= mean_exit_z (only for
 * positions entered below the mean — Snapback's Phase 6 guard).
 *
 * Pure functions over completed bars; the runner owns orders,
 * sizing, and the Risk Gate.
 */

export type CryptoTimeframe = "1h" | "4h" | "1d";
export type CryptoEntryMode = "z_or_rsi" | "z_only" | "rsi_only" | "z_and_rsi";

export const CRYPTO_TIMEFRAME_MS: Record<CryptoTimeframe, number> = {
  "1h": 3_600_000,
  "4h": 4 * 3_600_000,
  "1d": 24 * 3_600_000,
};

export function parseCryptoTimeframe(raw: unknown): CryptoTimeframe {
  return raw === "4h" || raw === "1d" ? raw : "1h";
}

export function parseCryptoEntryMode(raw: unknown): CryptoEntryMode {
  return raw === "z_only" || raw === "rsi_only" || raw === "z_and_rsi"
    ? raw
    : "z_or_rsi";
}

/**
 * Aggregate ascending hourly bars into UTC-aligned timeframe bars
 * (4h buckets at 00/04/08… UTC, daily at UTC midnight — the same
 * aggregation the fee model used). 1h returns the input as-is.
 * The in-progress final bucket is included; callers filter to
 * completed bars. Pure, harness-tested.
 */
export function aggregateBars(bars: TimedBar[], timeframe: CryptoTimeframe): TimedBar[] {
  if (timeframe === "1h") return bars;
  const bucketMs = CRYPTO_TIMEFRAME_MS[timeframe];
  const out: TimedBar[] = [];
  for (const b of bars) {
    const t = Date.parse(b.timestamp);
    if (!Number.isFinite(t)) continue;
    const start = Math.floor(t / bucketMs) * bucketMs;
    const last = out[out.length - 1];
    if (last && Date.parse(last.timestamp) === start) {
      last.high = Math.max(last.high, b.high);
      last.low = Math.min(last.low, b.low);
      last.close = b.close;
      last.volume = (last.volume ?? 0) + (b.volume ?? 0);
    } else {
      out.push({ ...b, timestamp: new Date(start).toISOString() });
    }
  }
  return out;
}

/** Latch key for the latest completed bar — one evaluation per bar. */
export function cryptoBarKey(nowMs: number, timeframe: CryptoTimeframe): string {
  const bucketMs = CRYPTO_TIMEFRAME_MS[timeframe];
  const latestCompletedStart = Math.floor((nowMs - bucketMs) / bucketMs) * bucketMs;
  return `${timeframe}:${new Date(latestCompletedStart).toISOString()}`;
}

export interface CryptoMeanReversionParams {
  timeframe: CryptoTimeframe;
  entryMode: CryptoEntryMode;
  zEntry: number;
  rsiPeriod: number;
  rsiEntry: number;
  meanPeriod: number;
  meanExitZ: number;
  takeProfitPct: number;
  stopLossPct: number;
  /** Max hold in bars of the timeframe (legacy key crypto_max_hold_hours). */
  maxHoldBars: number;
  trendFilterEnabled: boolean;
  trendPeriod: number;
  homingPigeonEnabled: boolean;
}

export interface CryptoMeanReversionSignal {
  trigger: "z-score" | "rsi" | "z-score+rsi" | "homing-pigeon";
  /** Last completed bar close the signal fired on. */
  price: number;
  z: number | null;
  rsi: number | null;
  mean: number | null;
  trendAverage: number | null;
  /** Entry price sits below the mean (mean-exit guard input). */
  belowMean: boolean;
  detail: string;
}

/** Z-score of the latest close vs the trailing mean_period closes. */
export function barZScore(
  closes: number[],
  meanPeriod: number,
): { z: number; mean: number; sd: number } | null {
  if (closes.length < meanPeriod || meanPeriod < 2) return null;
  const window = closes.slice(-meanPeriod);
  const mean = sma(window, meanPeriod);
  const sd = stdDev(window);
  if (mean === null || sd === null || sd <= 0) return null;
  return { z: (closes[closes.length - 1]! - mean) / sd, mean, sd };
}

/**
 * Entry evaluation on completed timeframe bars. Returns the signal
 * or null. Bars must be completed candles only — the caller filters
 * the in-progress bar out, exactly as the breakout path does.
 * Entry mode decides how the z/RSI legs combine; z_only ignores
 * the RSI leg entirely (the daily paper preset), rsi_only ignores
 * z, z_and_rsi requires both. Homing pigeon is a separate toggle.
 */
export function evaluateCryptoMeanReversionEntry(
  bars: TimedBar[],
  params: CryptoMeanReversionParams,
): CryptoMeanReversionSignal | null {
  const needed = Math.max(params.meanPeriod, params.rsiPeriod + 1, 12);
  if (bars.length < needed) return null;
  const closes = bars.map((b) => b.close);
  const price = closes[closes.length - 1]!;
  const zInfo = barZScore(closes, params.meanPeriod);
  const rsi = rsiWilder(closes, params.rsiPeriod);
  const trendAverage = params.trendFilterEnabled
    ? sma(closes, params.trendPeriod)
    : null;
  if (params.trendFilterEnabled) {
    // Not enough history to prove the uptrend = no dip-buying.
    if (trendAverage === null || price <= trendAverage) return null;
  }
  const belowMean = zInfo !== null && price < zInfo.mean;
  const base = {
    price,
    z: zInfo?.z ?? null,
    rsi,
    mean: zInfo?.mean ?? null,
    trendAverage,
    belowMean,
  };
  const tf = params.timeframe;
  const trendText = params.trendFilterEnabled
    ? `; trend filter: close above the ${params.trendPeriod}-bar (${tf}) average ${trendAverage!.toFixed(2)} (uptrend intact)`
    : "; trend filter off";
  const zHit = zInfo !== null && zInfo.z < params.zEntry;
  const rsiHit = rsi !== null && rsi < params.rsiEntry;
  const zText = zInfo
    ? `z-score ${zInfo.z.toFixed(2)} below ${params.zEntry} on the ${params.meanPeriod}-bar (${tf}) mean ` +
      `${zInfo.mean.toFixed(2)} (SD ${zInfo.sd.toFixed(2)}, last completed ${tf} bar closed ${price.toFixed(2)})`
    : "";
  const rsiText =
    rsi !== null
      ? `RSI(${params.rsiPeriod}) ${rsi.toFixed(1)} below ${params.rsiEntry} on ${tf} closes ` +
        `(last completed ${tf} bar closed ${price.toFixed(2)})`
      : "";
  const mode = params.entryMode;
  if (mode === "z_and_rsi" && zHit && rsiHit) {
    return { ...base, trigger: "z-score+rsi", detail: `${zText}; and ${rsiText}${trendText}` };
  }
  if ((mode === "z_or_rsi" || mode === "z_only") && zHit) {
    return { ...base, trigger: "z-score", detail: `${zText}${trendText}` };
  }
  if ((mode === "z_or_rsi" || mode === "rsi_only") && rsiHit) {
    return { ...base, trigger: "rsi", detail: `${rsiText}${trendText}` };
  }
  if (params.homingPigeonEnabled) {
    const pigeon = detectHomingPigeon(
      bars.map((b) => ({
        date: b.timestamp,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
      })),
    );
    if (pigeon) {
      return {
        ...base,
        trigger: "homing-pigeon",
        detail:
          `confirmed homing pigeon on ${tf} candles (confirmation close ${pigeon.confirmClose.toFixed(2)} ` +
          `above pattern close ${pigeon.secondClose.toFixed(2)})${trendText}`,
      };
    }
  }
  return null;
}

export interface CryptoMeanReversionExitInput {
  entryPrice: number;
  entryTimeMs: number;
  entryBelowMean: boolean;
  /** Latest price (live tick or last completed close). */
  price: number;
  /** Completed timeframe bars for the mean-overshoot read; may be []. */
  bars: TimedBar[];
  nowMs: number;
}

/**
 * Exit evaluation. Order mirrors Snapback: stop and take-profit and
 * max-hold preempt the mean exit. Returns the trigger text or null.
 */
export function evaluateCryptoMeanReversionExit(
  input: CryptoMeanReversionExitInput,
  params: CryptoMeanReversionParams,
): string | null {
  const { entryPrice, price } = input;
  if (!(entryPrice > 0) || !(price > 0)) return null;
  const changePct = ((price - entryPrice) / entryPrice) * 100;
  if (changePct <= -params.stopLossPct) {
    return `stop loss: ${changePct.toFixed(2)}% from entry ${entryPrice.toFixed(2)} (stop ${params.stopLossPct}%)`;
  }
  if (changePct >= params.takeProfitPct) {
    return `take profit: +${changePct.toFixed(2)}% from entry ${entryPrice.toFixed(2)} (target ${params.takeProfitPct}%)`;
  }
  const heldBars =
    (input.nowMs - input.entryTimeMs) / CRYPTO_TIMEFRAME_MS[params.timeframe];
  if (heldBars >= params.maxHoldBars) {
    return `max hold: ${heldBars.toFixed(1)} ${params.timeframe} bars held (limit ${params.maxHoldBars} bars)`;
  }
  if (input.entryBelowMean && input.bars.length >= params.meanPeriod) {
    const closes = input.bars.map((b) => b.close);
    const zInfo = barZScore(closes, params.meanPeriod);
    if (zInfo !== null && zInfo.z >= params.meanExitZ) {
      return (
        `mean overshoot exit: z ${zInfo.z.toFixed(2)} at/above mean_exit_z ${params.meanExitZ} ` +
        `on the ${params.meanPeriod}-bar (${params.timeframe}) mean ${zInfo.mean.toFixed(2)}`
      );
    }
  }
  return null;
}
