import {
  detectHomingPigeon,
  rsiWilder,
  sma,
  stdDev,
  type TimedBar,
} from "./indicators.js";

/**
 * Snapback-style crypto mean reversion on HOURLY bars (v54 / PM16).
 *
 * The User's direction: PolyCrypt9000's crypto sleeve trades like
 * Snapback — buy the stretch, sell the snap back — compressed from
 * Snapback's daily bars to a fast hourly timeframe. Evaluation runs
 * once per completed hourly candle, 24/7; it is swing logic at an
 * hourly pace, not intraday flipping.
 *
 * Entry (any one leg, trend filter permitting):
 *   - z-score of the last completed hourly close vs the
 *     mean_period hourly mean (population SD, Snapback's convention)
 *     below z_entry, or
 *   - RSI(rsi_period) below rsi_entry, or
 *   - a confirmed homing pigeon on hourly candles (toggle).
 * Trend filter (toggle): last close above the trend_period hourly
 * average — only buy dips in an intact uptrend, Snapback's rule.
 *
 * Exits (first to fire): mean overshoot z >= mean_exit_z (only for
 * positions entered below the mean — Snapback's Phase 6 guard),
 * take_profit_pct, stop_loss_pct, max_hold_hours.
 *
 * Pure functions over completed hourly bars; the runner owns orders,
 * sizing, and the Risk Gate.
 */

export interface CryptoMeanReversionParams {
  zEntry: number;
  rsiPeriod: number;
  rsiEntry: number;
  meanPeriod: number;
  meanExitZ: number;
  takeProfitPct: number;
  stopLossPct: number;
  maxHoldHours: number;
  trendFilterEnabled: boolean;
  trendPeriod: number;
  homingPigeonEnabled: boolean;
}

export interface CryptoMeanReversionSignal {
  trigger: "z-score" | "rsi" | "homing-pigeon";
  /** Last completed hourly close the signal fired on. */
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
export function hourlyZScore(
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
 * Entry evaluation on completed hourly bars. Returns the signal or
 * null. Bars must be completed candles only — the caller filters
 * the in-progress hour out, exactly as the breakout path does.
 */
export function evaluateCryptoMeanReversionEntry(
  bars: TimedBar[],
  params: CryptoMeanReversionParams,
): CryptoMeanReversionSignal | null {
  const needed = Math.max(params.meanPeriod, params.rsiPeriod + 1, 12);
  if (bars.length < needed) return null;
  const closes = bars.map((b) => b.close);
  const price = closes[closes.length - 1]!;
  const zInfo = hourlyZScore(closes, params.meanPeriod);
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
  const trendText = params.trendFilterEnabled
    ? `; trend filter: close above the ${params.trendPeriod}-hour average ${trendAverage!.toFixed(2)} (uptrend intact)`
    : "; trend filter off";
  if (zInfo !== null && zInfo.z < params.zEntry) {
    return {
      ...base,
      trigger: "z-score",
      detail:
        `z-score ${zInfo.z.toFixed(2)} below ${params.zEntry} on the ${params.meanPeriod}-hour mean ` +
        `${zInfo.mean.toFixed(2)} (SD ${zInfo.sd.toFixed(2)}, last completed hour closed ${price.toFixed(2)})${trendText}`,
    };
  }
  if (rsi !== null && rsi < params.rsiEntry) {
    return {
      ...base,
      trigger: "rsi",
      detail:
        `RSI(${params.rsiPeriod}) ${rsi.toFixed(1)} below ${params.rsiEntry} on hourly closes ` +
        `(last completed hour closed ${price.toFixed(2)})${trendText}`,
    };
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
          `confirmed homing pigeon on hourly candles (confirmation close ${pigeon.confirmClose.toFixed(2)} ` +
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
  /** Completed hourly bars for the mean-overshoot read; may be []. */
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
  const heldHours = (input.nowMs - input.entryTimeMs) / 3_600_000;
  if (heldHours >= params.maxHoldHours) {
    return `max hold: ${heldHours.toFixed(1)}h held (limit ${params.maxHoldHours}h)`;
  }
  if (input.entryBelowMean && input.bars.length >= params.meanPeriod) {
    const closes = input.bars.map((b) => b.close);
    const zInfo = hourlyZScore(closes, params.meanPeriod);
    if (zInfo !== null && zInfo.z >= params.meanExitZ) {
      return (
        `mean overshoot exit: z ${zInfo.z.toFixed(2)} at/above mean_exit_z ${params.meanExitZ} ` +
        `on the ${params.meanPeriod}-hour mean ${zInfo.mean.toFixed(2)}`
      );
    }
  }
  return null;
}
