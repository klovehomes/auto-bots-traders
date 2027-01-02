/**
 * User-adjustable bot params (v45) — the single source of truth.
 *
 * Every money rule and strategy knob the dashboard settings panel can
 * edit is declared here once: which bot file section it lives in
 * (`risk:` for money rules, `rules:` for strategy — existing keys keep
 * their historical section), its plain-language label and help line,
 * default, allowed range, and which direction increases risk (the UI
 * confirms risk-increasing changes before saving).
 *
 * The engine, the API, and the web UI all read this schema, so a param
 * can never be editable in one place and unknown in another. Values
 * persist in each bot's bots/<codename>.md frontmatter; a missing,
 * unparseable, or out-of-range value falls back to the schema default
 * (the same numericOr/leadingNumber discipline the runners always
 * used), so a hand-edited bot file can never wedge a runner.
 *
 * This module is pure (no Node imports) so the web bundle can import
 * it via "@fleet/shared/params".
 */

export type ParamGroup = "Money rules" | "Strategy";
export type ParamSection = "risk" | "rules";
export type ParamType = "number" | "boolean" | "enum";
/** One selectable value of an enum param (v55/PM17). */
export interface ParamOption { value: string; label: string; }
/** Which direction of change increases risk ("none" = no confirm). */
export type RiskDirection = "higher" | "lower" | "none";

export interface BotParamSpec {
  /** Frontmatter key inside the section, e.g. "max_position_pct". */
  key: string;
  /** Frontmatter block the key lives in. */
  section: ParamSection;
  label: string;
  group: ParamGroup;
  type: ParamType;
  default: number | boolean | string;
  /** Selectable values when type is "enum". */
  options?: ParamOption[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  help: string;
  riskIncreasing: RiskDirection;
}

export type ParamValues = Record<string, number | boolean | string>;

/** Cross-field rules: the first key must stay below the second. */
export const PARAM_CROSS_CHECKS: Record<string, [string, string][]> = {
  trendia: [["rsi_min", "rsi_max"]],
  snapback: [],
  vega: [["expiry_min_days", "expiry_max_days"]],
  wesley: [
    ["underlying_price_min", "underlying_price_max"],
    ["otm_min_pct", "otm_max_pct"],
    ["delta_min", "delta_max"],
  ],
  polycrypt9000: [["carry_price_min", "carry_price_max"]],
};

type NumOpts = Partial<
  Pick<BotParamSpec, "min" | "max" | "step" | "unit" | "riskIncreasing">
>;

function num(
  section: ParamSection,
  group: ParamGroup,
  key: string,
  label: string,
  def: number,
  help: string,
  opts: NumOpts = {},
): BotParamSpec {
  return {
    key,
    section,
    label,
    group,
    type: "number",
    default: def,
    min: opts.min,
    max: opts.max,
    step: opts.step ?? 1,
    unit: opts.unit,
    help,
    riskIncreasing: opts.riskIncreasing ?? "none",
  };
}

const money = (
  key: string,
  label: string,
  def: number,
  help: string,
  opts: NumOpts = {},
): BotParamSpec => num("risk", "Money rules", key, label, def, help, opts);

const strat = (
  key: string,
  label: string,
  def: number,
  help: string,
  opts: NumOpts = {},
): BotParamSpec => num("rules", "Strategy", key, label, def, help, opts);

/** Strategy param whose key historically lives in the risk: block. */
const stratRisk = (
  key: string,
  label: string,
  def: number,
  help: string,
  opts: NumOpts = {},
): BotParamSpec => num("risk", "Strategy", key, label, def, help, opts);

/** Enum (select) strategy param (v55/PM17: crypto timeframe / entry mode). */
const stratEnum = (
  key: string,
  label: string,
  def: string,
  options: ParamOption[],
  help: string,
): BotParamSpec => ({
  key,
  section: "rules",
  label,
  group: "Strategy",
  type: "enum",
  default: def,
  options,
  help,
  riskIncreasing: "none",
});

const pct = (def: number, extra: NumOpts = {}): NumOpts => ({
  min: 0.1,
  max: 100,
  step: 0.1,
  unit: "%",
  riskIncreasing: "higher",
  ...extra,
  ...(def > 100 ? { max: def } : {}),
});

const count = (max = 50): NumOpts => ({
  min: 1,
  max,
  step: 1,
  riskIncreasing: "higher",
});

const dollars = (): NumOpts => ({
  min: 1,
  max: 100000,
  step: 1,
  unit: "$",
  riskIncreasing: "higher",
});


/**
 * Per-bot dollar allocation (v49): the bot's total book. Position
 * sizing, the daily loss cap, and anti-stall buys all scale off it,
 * and deployed capital (open positions at cost + pending buys) may
 * never exceed it. Default matches the historical $10,000 virtual
 * book, so an untouched bot file behaves exactly as before.
 */
const allocation = (): BotParamSpec =>
  money("allocation_usd", "Allocation", 10000,
    "Total dollars this bot may deploy — its whole book. Position size %, daily loss cap and anti-stall sizing scale off it, and deployed capital never exceeds it.",
    { min: 100, max: 1000000, step: 50, unit: "$", riskIncreasing: "higher" });

export const BOT_PARAM_SCHEMAS: Record<string, BotParamSpec[]> = {
  trendia: [
    allocation(),
    money("max_position_pct", "Max position size", 20,
      "Largest single position, as a share of the book.", pct(20)),
    money("max_positions", "Max positions", 5,
      "Most stocks held at once.", count()),
    money("min_notional", "Minimum purchase", 95,
      "Smallest buy per position; orders size up to reach it.", dollars()),
    money("max_daily_loss_pct", "Daily loss cap", 1.5,
      "Realized loss in a day that blocks new buys (never forces sells).", pct(1.5)),
    strat("breakout_days", "Breakout window", 20,
      "Buy when price closes above the highest close of this many prior days.",
      { min: 2, max: 250, step: 1, unit: "days" }),
    strat("rsi_period", "RSI period", 14,
      "Lookback for the RSI momentum reading at entry.",
      { min: 2, max: 50, step: 1, unit: "days" }),
    strat("rsi_min", "RSI entry minimum", 55,
      "RSI must be at least this strong to enter.",
      { min: 0, max: 100, step: 1, riskIncreasing: "lower" }),
    strat("rsi_max", "RSI entry maximum", 80,
      "RSI above this is too hot — no entry.",
      { min: 0, max: 100, step: 1, riskIncreasing: "higher" }),
    stratRisk("exit_below_50dma_pct", "Exit below 50-day average", 4,
      "Sell only when the daily close falls more than this far below the 50-day moving average — the only sell trigger.",
      pct(4)),
    strat("anti_stall_days", "Anti-stall inactivity", 5,
      "Trading days without any trade before the anti-stall buy fires.",
      { min: 1, max: 60, step: 1, unit: "days", riskIncreasing: "lower" }),
    strat("anti_stall_top_n", "Anti-stall buys", 2,
      "How many top scan movers a stall-buy takes.",
      { min: 1, max: 10, step: 1, riskIncreasing: "higher" }),
  ],
  snapback: [
    allocation(),
    money("max_position_pct", "Max position size", 20,
      "Largest single position, as a share of the book.", pct(20)),
    money("max_positions", "Max positions", 6,
      "Most stocks held at once.", count()),
    money("min_notional", "Minimum purchase", 95,
      "Smallest buy per position; orders size up to reach it.", dollars()),
    money("max_daily_loss_pct", "Daily loss cap", 1.5,
      "Realized loss in a day that blocks new buys.", pct(1.5)),
    strat("z_entry", "Z-score entry", -2.0,
      "Buy when price is this many standard deviations below its mean (more negative = deeper dip required).",
      { min: -5, max: -0.5, step: 0.1, riskIncreasing: "higher" }),
    strat("rsi_period", "RSI period", 2,
      "Lookback for the short RSI dip reading.",
      { min: 2, max: 50, step: 1, unit: "days" }),
    strat("rsi_entry", "RSI entry", 10,
      "Buy when RSI falls below this (oversold).",
      { min: 1, max: 99, step: 1, riskIncreasing: "higher" }),
    strat("mean_period", "Mean period", 20,
      "Days in the average price she expects a snap back to.",
      { min: 2, max: 250, step: 1, unit: "days" }),
    strat("mean_exit_z", "Mean exit z", 0,
      "Sell when price rises this many standard deviations above its 20-day mean (0 = sell at the mean; higher lets winners run further before selling).",
      { min: -1, max: 3, step: 0.1, riskIncreasing: "higher" }),
    strat("take_profit_pct", "Take profit", 12,
      "Sell when a position is up this much from entry.",
      { min: 0.1, max: 200, step: 0.1, unit: "%", riskIncreasing: "higher" }),
    stratRisk("stop_loss_pct", "Stop loss", 5,
      "Sell when a position is down this much from entry.", pct(5)),
    strat("max_hold_days", "Max hold", 20,
      "Sell after this many trading days, win or lose.",
      { min: 1, max: 60, step: 1, unit: "days", riskIncreasing: "higher" }),
    {
      key: "homing_pigeon_enabled",
      section: "rules",
      label: "Homing pigeon trigger",
      group: "Strategy",
      type: "boolean",
      default: true,
      help: "Also buy on a confirmed homing-pigeon candle pattern.",
      riskIncreasing: "none",
    },
  ],
  vega: [
    allocation(),
    money("max_position_pct", "Max position size", 6,
      "Most premium paid per options position, as a share of the book.", pct(6)),
    money("max_positions", "Max positions", 6,
      "Most option positions held at once.", count()),
    money("min_premium_dollars", "Minimum premium", 95,
      "Smallest premium per position; contracts size up to reach it.", dollars()),
    money("max_daily_loss_pct", "Daily loss cap", 3,
      "Realized loss in a day that blocks new entries.", pct(3)),
    strat("underlying_price_min", "Minimum share price", 5,
      "Underlyings cheaper than this are skipped (no ceiling).",
      { min: 0.1, max: 10000, step: 0.1, unit: "$", riskIncreasing: "lower" }),
    strat("atr_min_pct", "Volatility screen (ATR)", 3.5,
      "20-day average true range must be at least this share of the share price.",
      { min: 0.1, max: 50, step: 0.1, unit: "%", riskIncreasing: "lower" }),
    strat("otm_target_pct", "Strike distance", 5,
      "Strike sits this far out of the money (nearest listed at-or-beyond).",
      { min: 0, max: 50, step: 0.1, unit: "%" }),
    strat("expiry_min_days", "Expiry window start", 14,
      "Contracts expiring sooner than this are skipped.",
      { min: 1, max: 365, step: 1, unit: "days" }),
    strat("expiry_max_days", "Expiry window end", 28,
      "Contracts expiring later than this are skipped.",
      { min: 1, max: 365, step: 1, unit: "days" }),
    stratRisk("take_profit_pct", "Take profit", 50,
      "Sell when the contract is up this much on premium paid.",
      { min: 0.1, max: 1000, step: 1, unit: "%", riskIncreasing: "higher" }),
    stratRisk("stop_loss_pct", "Stop loss", 35,
      "Sell when the contract is down this much on premium paid.", pct(35)),
    stratRisk("exit_before_expiry_days", "Expiry exit", 4,
      "Exit any contract this many days before expiration if neither target hit.",
      { min: 0, max: 60, step: 1, unit: "days", riskIncreasing: "higher" }),
    strat("earnings_guard_days", "Earnings guard", 5,
      "No new entries within this many days of the underlying's earnings.",
      { min: 0, max: 60, step: 1, unit: "days", riskIncreasing: "lower" }),
    strat("oi_min", "Open interest floor", 1000,
      "Contracts need at least this much open interest.",
      { min: 0, max: 1000000, step: 1, unit: "contracts", riskIncreasing: "lower" }),
    strat("spread_max_pct", "Max bid/ask spread", 10,
      "Bid/ask spread must be within this share of mid price.",
      { min: 0.1, max: 100, step: 0.1, unit: "%", riskIncreasing: "higher" }),
  ],
  wesley: [
    allocation(),
    money("max_position_pct", "Max position size", 100,
      "Largest single position, as a share of the book (the wheel trades 100-share blocks).",
      pct(100)),
    money("max_positions", "Max positions", 4,
      "Most wheel positions held at once.", count()),
    money("min_notional", "Minimum purchase", 95,
      "Smallest commitment per position (one contract always clears it).", dollars()),
    money("max_daily_loss_pct", "Daily loss cap", 6,
      "Realized loss in a day that blocks new entries.", pct(6)),
    strat("underlying_price_min", "Minimum share price", 5,
      "Underlyings cheaper than this are skipped.",
      { min: 0.1, max: 10000, step: 0.1, unit: "$", riskIncreasing: "lower" }),
    strat("underlying_price_max", "Maximum share price", 55,
      "Underlyings pricier than this are skipped (100-share blocks get expensive).",
      { min: 0.1, max: 10000, step: 0.1, unit: "$", riskIncreasing: "higher" }),
    strat("otm_min_pct", "Strike distance minimum", 5,
      "Strikes sit at least this far out of the money.",
      { min: 0, max: 50, step: 0.1, unit: "%", riskIncreasing: "lower" }),
    strat("otm_max_pct", "Strike distance maximum", 10,
      "Strikes sit at most this far out of the money.",
      { min: 0, max: 50, step: 0.1, unit: "%", riskIncreasing: "lower" }),
    strat("delta_min", "Delta minimum", 0.2,
      "Contract delta must be at least this.",
      { min: 0.01, max: 0.99, step: 0.01, riskIncreasing: "higher" }),
    strat("delta_max", "Delta maximum", 0.3,
      "Contract delta must be at most this.",
      { min: 0.01, max: 0.99, step: 0.01, riskIncreasing: "higher" }),
    strat("premium_floor_pct", "Premium floor", 1,
      "Skip contracts paying less than this share of the cash secured (puts) or share value (calls).",
      { min: 0.01, max: 50, step: 0.01, unit: "%", riskIncreasing: "lower" }),
    strat("early_exit_fraction", "Early exit (young)", 0.5,
      "Buy back when the option falls to this fraction of premium collected, while the position is young.",
      { min: 0.01, max: 0.99, step: 0.01, riskIncreasing: "lower" }),
    strat("early_exit_fraction_aged", "Early exit (aged)", 0.2,
      "Once aged, buy back only at or below this fraction of premium collected.",
      { min: 0.01, max: 0.99, step: 0.01, riskIncreasing: "lower" }),
    strat("early_exit_age_days", "Early-exit age tier", 5,
      "Positions this many days old switch to the aged early-exit fraction.",
      { min: 0, max: 90, step: 1, unit: "days" }),
    strat("defense_multiple", "Defense trigger", 2,
      "Buy back or roll when the option reaches this multiple of premium collected.",
      { min: 1, max: 10, step: 0.1, unit: "×", riskIncreasing: "higher" }),
    strat("oi_min", "Open interest floor", 500,
      "Contracts need at least this much open interest.",
      { min: 0, max: 1000000, step: 1, unit: "contracts", riskIncreasing: "lower" }),
    strat("spread_max_pct", "Max bid/ask spread", 8,
      "Bid/ask spread must be within this share of mid price.",
      { min: 0.1, max: 100, step: 0.1, unit: "%", riskIncreasing: "higher" }),
  ],
  polycrypt9000: [
    allocation(),
    money("prediction_max_position_pct", "Max position (prediction)", 3,
      "Largest prediction-market position, as a share of the book.", pct(3)),
    money("crypto_max_position_pct", "Max position (crypto)", 15,
      "Largest crypto position, as a share of the book.", pct(15)),
    money("prediction_max_positions", "Max positions (prediction)", 10,
      "Most prediction positions held at once.", count(100)),
    money("crypto_max_positions", "Max positions (crypto)", 3,
      "Most crypto positions held at once.", count()),
    money("exposure_cap_pct", "Per-market exposure cap", 5,
      "Most exposure to any single prediction market, as a share of the book.", pct(5)),
    money("max_daily_loss_pct", "Daily loss cap", 2.5,
      "Combined realized loss across both sleeves that blocks new entries.", pct(2.5)),
    strat("edge_min_points", "Mispricing edge", 3,
      "Trade only when market price differs from the model anchor by at least this many points.",
      { min: 0.1, max: 50, step: 0.1, unit: "pts", riskIncreasing: "lower" }),
    strat("kelly_fraction", "Kelly fraction", 0.25,
      "Fraction of full Kelly used for prediction sizing.",
      { min: 0.01, max: 1, step: 0.01, riskIncreasing: "higher" }),
    strat("kelly_haircut", "Kelly haircut", 0.5,
      "Extra multiplier on Kelly sizing until calibration is proven.",
      { min: 0.01, max: 1, step: 0.01, riskIncreasing: "higher" }),
    strat("carry_price_min", "Carry band low", 0.75,
      "Carry trigger buys YES or NO at or above this price.",
      { min: 0.5, max: 0.99, step: 0.01, unit: "$", riskIncreasing: "lower" }),
    strat("carry_price_max", "Carry band high", 0.9,
      "Carry trigger buys YES or NO at or below this price.",
      { min: 0.5, max: 0.99, step: 0.01, unit: "$", riskIncreasing: "higher" }),
    strat("carry_max_days_to_close", "Carry window", 14,
      "Carry markets must close within this many days.",
      { min: 1, max: 90, step: 1, unit: "days", riskIncreasing: "higher" }),
    strat("carry_max_spread", "Carry spread cap", 0.1,
      "Carry book must be this tight or tighter (price points). Demo-calibrated — re-tighten for production.",
      { min: 0.001, max: 0.5, step: 0.001, riskIncreasing: "higher" }),
    strat("carry_min_volume", "Carry volume floor", 100,
      "Carry markets need at least this many contracts traded. Demo-calibrated — re-tighten for production.",
      { min: 0, max: 10000000, step: 1, unit: "contracts", riskIncreasing: "lower" }),
    strat("donchian_period", "Crypto breakout window", 20,
      "Donchian channel length (bars of the crypto timeframe) for the crypto breakout.",
      { min: 2, max: 250, step: 1, unit: "bars" }),
    strat("trail_atr_multiple", "Crypto trailing stop", 2,
      "Trailing stop distance as a multiple of ATR at entry.",
      { min: 0.1, max: 10, step: 0.1, unit: "× ATR", riskIncreasing: "higher" }),
    // v54 / PM16: Snapback-style crypto mean reversion; v55 / PM17
    // adds timeframe + entry-mode params. Schema defaults stay
    // backward-compatible (1h, z-or-RSI — the v54 behavior); the
    // bot file presets daily z-only (fee model Jan 1, 2027:
    // hourly/4h net-negative after Coinbase fees; daily z-only was
    // the only variant positive at entry taker over 2 years).
    // Periods count BARS of the chosen timeframe; param keys are
    // unchanged from v54 (crypto_max_hold_hours now counts bars —
    // the key name is legacy, the label/help say bars).
    {
      key: "crypto_mean_reversion_enabled",
      section: "rules",
      label: "Crypto mean reversion (Snapback-style)",
      group: "Strategy",
      type: "boolean",
      default: true,
      help: "On: crypto buys dips Snapback-style (z-score / RSI / homing pigeon) on the timeframe below. Off: the Donchian breakout strategy above.",
      riskIncreasing: "none",
    },
    stratEnum("crypto_timeframe", "Crypto timeframe", "1h",
      [
        { value: "1h", label: "1 hour (fast)" },
        { value: "4h", label: "4 hours" },
        { value: "1d", label: "1 day" },
      ],
      "Bar size the crypto sleeve evaluates on — one decision per completed bar. Periods below count bars of this timeframe. Preset is 1 day: hourly trading modeled net-negative after Coinbase fees."),
    stratEnum("crypto_entry_mode", "Crypto entry mode", "z_or_rsi",
      [
        { value: "z_or_rsi", label: "Z-score or RSI (either)" },
        { value: "z_only", label: "Z-score only" },
        { value: "rsi_only", label: "RSI only" },
        { value: "z_and_rsi", label: "Z-score and RSI (both)" },
      ],
      "Which dip signal(s) can open a crypto position. Preset is z-score only: the RSI entry modeled as buying falling knives on daily bars. Homing pigeon stays a separate toggle."),
    strat("crypto_z_entry", "Crypto z-score entry", -2.0,
      "Buy when price is this many standard deviations below its mean (more negative = deeper dip required).",
      { min: -5, max: -0.5, step: 0.1, riskIncreasing: "higher" }),
    strat("crypto_rsi_period", "Crypto RSI period", 2,
      "Lookback (bars) for the short RSI dip reading.",
      { min: 2, max: 50, step: 1, unit: "bars" }),
    strat("crypto_rsi_entry", "Crypto RSI entry", 10,
      "Buy when RSI falls below this (oversold) — only in entry modes that use RSI.",
      { min: 1, max: 99, step: 1, riskIncreasing: "higher" }),
    strat("crypto_mean_period", "Crypto mean period", 20,
      "Bars in the average price the sleeve expects a snap back to (20 daily bars at the preset).",
      { min: 2, max: 250, step: 1, unit: "bars" }),
    strat("crypto_mean_exit_z", "Crypto mean exit z", 0,
      "Sell when price rises this many standard deviations above its mean (0 = sell at the mean; higher lets winners run further).",
      { min: -1, max: 3, step: 0.1, riskIncreasing: "higher" }),
    strat("crypto_take_profit_pct", "Crypto take profit", 12,
      "Sell when a crypto position is up this much from entry.",
      { min: 0.1, max: 200, step: 0.1, unit: "%", riskIncreasing: "higher" }),
    stratRisk("crypto_stop_loss_pct", "Crypto stop loss", 5,
      "Sell when a crypto position is down this much from entry.", pct(5)),
    strat("crypto_max_hold_hours", "Crypto max hold", 20,
      "Sell after this many bars, win or lose (20 daily bars at the preset; 20 hours on the 1h timeframe).",
      { min: 1, max: 720, step: 1, unit: "bars", riskIncreasing: "higher" }),
    {
      key: "crypto_trend_filter_enabled",
      section: "rules",
      label: "Crypto trend filter",
      group: "Strategy",
      type: "boolean",
      default: true,
      help: "Only buy crypto dips while price is above its long average (uptrend intact).",
      riskIncreasing: "none",
    },
    strat("crypto_trend_period", "Crypto trend average", 200,
      "Bars in the long average the trend filter reads (200 daily bars at the preset).",
      { min: 10, max: 1000, step: 1, unit: "bars" }),
    {
      key: "crypto_homing_pigeon_enabled",
      section: "rules",
      label: "Crypto homing pigeon trigger",
      group: "Strategy",
      type: "boolean",
      default: true,
      help: "Also buy on a confirmed homing-pigeon pattern on timeframe candles.",
      riskIncreasing: "none",
    },
    money("crypto_min_notional", "Minimum purchase (crypto)", 95,
      "Smallest crypto buy per position; orders size up to reach it.", dollars()),
  ],
};

/** The param schema for a bot, or null for an unknown codename. */
export function botParamSchema(codename: string): BotParamSpec[] | null {
  return BOT_PARAM_SCHEMAS[codename.toLowerCase()] ?? null;
}

/**
 * Parse one raw frontmatter value for a spec. Bot files carry prose
 * ("95 (minimum purchase...)"), so strings contribute their leading
 * number. Returns null when absent/unparseable/out of range — the
 * caller falls back to the default.
 */
export function parseParamValue(
  spec: BotParamSpec,
  raw: unknown,
): number | boolean | string | null {
  if (spec.type === "enum") {
    if (typeof raw !== "string") return null;
    const value = raw.trim().split(/\s+/)[0] ?? "";
    return spec.options?.some((o) => o.value === value) ? value : null;
  }
  if (spec.type === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  }
  let value: number | null = null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    value = raw;
  } else if (typeof raw === "string") {
    const m = raw.match(/-?\d+(?:\.\d+)?/);
    if (m) value = Number(m[0]);
  }
  if (value === null || !Number.isFinite(value)) return null;
  if (spec.min !== undefined && value < spec.min) return null;
  if (spec.max !== undefined && value > spec.max) return null;
  return value;
}

interface BotParamSource {
  codename: string;
  risk: Record<string, unknown>;
  rules: Record<string, unknown>;
}

/**
 * A bot's effective param values: file value when present and valid,
 * schema default otherwise. Cross-field pairs that violate their
 * ordering in the file both fall back to defaults. Unknown bots get
 * an empty record.
 */
export function readBotParams(bot: BotParamSource): ParamValues {
  const schema = botParamSchema(bot.codename);
  if (!schema) return {};
  const out: ParamValues = {};
  for (const spec of schema) {
    const raw = (spec.section === "risk" ? bot.risk : bot.rules)[spec.key];
    out[spec.key] = parseParamValue(spec, raw) ?? spec.default;
  }
  for (const [lo, hi] of PARAM_CROSS_CHECKS[bot.codename.toLowerCase()] ?? []) {
    const a = out[lo];
    const b = out[hi];
    if (typeof a === "number" && typeof b === "number" && !(a < b)) {
      const specA = schema.find((s) => s.key === lo);
      const specB = schema.find((s) => s.key === hi);
      if (specA) out[lo] = specA.default;
      if (specB) out[hi] = specB.default;
    }
  }
  return out;
}

/** Schema defaults for a bot (the reset target). */
export function defaultBotParams(codename: string): ParamValues {
  const schema = botParamSchema(codename);
  const out: ParamValues = {};
  for (const spec of schema ?? []) out[spec.key] = spec.default;
  return out;
}

export interface ParamValidation {
  ok: boolean;
  errors: string[];
  /** Current values with the accepted updates applied (when ok). */
  merged: ParamValues;
}

/**
 * Validate a partial update against the schema: unknown keys, wrong
 * types, non-finite or out-of-range numbers, non-integer counts, and
 * cross-field ordering (checked on the merged result) are all
 * rejected with plain-language errors. Nothing is coerced silently.
 */
export function validateParamValues(
  codename: string,
  values: Record<string, unknown>,
  current: ParamValues,
): ParamValidation {
  const schema = botParamSchema(codename);
  if (!schema) {
    return { ok: false, errors: [`unknown bot: ${codename}`], merged: current };
  }
  const byKey = new Map(schema.map((s) => [s.key, s]));
  const errors: string[] = [];
  const merged: ParamValues = { ...current };
  for (const [key, raw] of Object.entries(values)) {
    const spec = byKey.get(key);
    if (!spec) {
      errors.push(`unknown param: ${key}`);
      continue;
    }
    if (spec.type === "boolean") {
      if (typeof raw !== "boolean") {
        errors.push(`${spec.label} must be true or false`);
        continue;
      }
      merged[key] = raw;
      continue;
    }
    if (spec.type === "enum") {
      if (
        typeof raw !== "string" ||
        !spec.options?.some((o) => o.value === raw)
      ) {
        errors.push(
          `${spec.label} must be one of: ${(spec.options ?? []).map((o) => o.value).join(", ")}`,
        );
        continue;
      }
      merged[key] = raw;
      continue;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      errors.push(`${spec.label} must be a number`);
      continue;
    }
    if (spec.min !== undefined && raw < spec.min) {
      errors.push(`${spec.label} must be at least ${spec.min}`);
      continue;
    }
    if (spec.max !== undefined && raw > spec.max) {
      errors.push(`${spec.label} must be at most ${spec.max}`);
      continue;
    }
    if (
      spec.step !== undefined &&
      Number.isInteger(spec.step) &&
      spec.step >= 1 &&
      !Number.isInteger(raw)
    ) {
      errors.push(`${spec.label} must be a whole number`);
      continue;
    }
    merged[key] = raw;
  }
  for (const [lo, hi] of PARAM_CROSS_CHECKS[codename.toLowerCase()] ?? []) {
    const a = merged[lo];
    const b = merged[hi];
    if (typeof a === "number" && typeof b === "number" && !(a < b)) {
      const labelA = byKey.get(lo)?.label ?? lo;
      const labelB = byKey.get(hi)?.label ?? hi;
      errors.push(`${labelA} must be below ${labelB}`);
    }
  }
  return { ok: errors.length === 0, errors, merged };
}

/** True when moving old → new increases risk per the schema direction. */
export function isRiskIncreasing(
  spec: BotParamSpec,
  oldValue: number | boolean | string,
  newValue: number | boolean | string,
): boolean {
  if (typeof oldValue !== "number" || typeof newValue !== "number") {
    return false;
  }
  if (spec.riskIncreasing === "higher") return newValue > oldValue;
  if (spec.riskIncreasing === "lower") return newValue < oldValue;
  return false;
}
