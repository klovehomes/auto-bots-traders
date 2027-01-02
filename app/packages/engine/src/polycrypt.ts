import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { readBotParams, type BotConfig, type FleetEvent } from "@fleet/shared";
import {
  allocationCeilingVerdict,
  allocationSizingEquity,
  explicitAllocationUsd,
} from "./allocation.js";
import type { AlpacaClientLike, AlpacaOrder } from "./alpaca.js";
import {
  coinbaseProductId,
  type CoinbaseClientLike,
  type CoinbaseGranularity,
} from "./coinbase.js";
import {
  aggregateBars,
  CRYPTO_TIMEFRAME_MS,
  cryptoBarKey,
  evaluateCryptoMeanReversionEntry,
  evaluateCryptoMeanReversionExit,
  parseCryptoEntryMode,
  parseCryptoTimeframe,
  type CryptoMeanReversionParams,
} from "./crypto-mean-reversion.js";
import type { KalshiClientLike, KalshiMarket } from "./kalshi.js";
import type { PaperControl } from "./paper.js";
import {
  atrTimed,
  priorHighTimed,
  type TimedBar,
} from "./indicators.js";

/**
 * PHASE 12 (v21) — PolyCrypt9000 paper trading, both sleeves.
 *
 * She ran the simulator until now. Her bot file (the law) splits her
 * $10,000 book 50/50 under ONE combined risk cap (2.5% daily loss):
 *
 * - CRYPTO SLEEVE (Alpaca PAPER): BTC/USD, ETH/USD, SOL/USD, XRP/USD. 20-period
 *   Donchian breakout on timeframe bars, confirmed by volume and ATR
 *   expansion; 2× ATR trailing stop; long or flat, never short. Real
 *   paper orders through the Risk Gate, state-only reconcile like the
 *   other runners (broker reports crypto as BTCUSD — both spellings
 *   are hers; anything else at the broker is foreign and ignored).
 *   Max 15% of the book per position, max 3 positions.
 *
 * - PREDICTION SLEEVE (Kalshi DEMO): Polymarket has no paper/testnet
 *   mode, so her mispricing sleeve practices on Kalshi's demo venue —
 *   real demo orders, RSA-PSS signed (see kalshi.ts). The Polymarket
 *   sleeve itself stays SHADOW bookkeeping exactly as designed: a
 *   shadow decision record per day states the sleeve placed no orders
 *   (there is no venue to place paper orders on), and nothing about it
 *   is faked — no shadow fills, no shadow PnL.
 *
 *   Mispricing model, adapted to Kalshi's data (documented honestly —
 *   her Polymarket model probability has no Kalshi equivalent field):
 *   the ANCHOR is the market's last traded YES price — the most recent
 *   consensus print. The edge is how far the executable offer sits
 *   below that anchor: buy YES when anchor − yesAsk ≥ 3 points, buy NO
 *   when (1 − anchor) − noAsk ≥ 3 points. She trades only when the
 *   offer is stale against consensus by her file's 3-point threshold.
 *   Skips: markets closing within 24h, no last trade, spread wider
 *   than 15 points (thin/ambiguous), volume under 100 contracts.
 *   Sizing: quarter-Kelly, halved until calibration is proven, exactly
 *   as her file says; hard caps 3% of the book per position, 5% per
 *   market, max 10 prediction positions. Exits: the edge closing
 *   (executable bid back within 1 point of the anchor), the market
 *   entering its final hour, or settlement (realized at the result).
 *
 *   CARRY trigger (Keith, 2026-11-22; volume floor lowered 1,000 → 500
 *   on 2026-12-05, PM14; band/window/gates widened 2026-12-19): a
 *   second, independent way into a Kalshi demo position — buy YES
 *   or NO when that side's executable offer itself sits in the
 *   75–90¢ near-certainty band, the market closes 6h–14d out, the
 *   book is reasonably tight (spread ≤ 10 points, demo-calibrated)
 *   and volume is ≥ 100 contracts (demo-calibrated). The scan reads
 *   the non-multivariate universe, cursor-paginated (combo markets
 *   excluded at the venue — the unfiltered first page was almost
 *   all placeholder combo quotes and starved the sleeve). There is
 *   no model edge at those prices — the offer IS
 *   the crowd's probability — so carry entries size at the flat
 *   per-position cap (3% of the book) instead of quarter-Kelly; the
 *   5%-per-market cap and the 10-position max still bind, and a market
 *   she already holds is never re-entered. Carry positions ride the
 *   settlement and final-hour exits; the edge-closed exit does not
 *   apply to them (there is no mispricing edge to close). Decision
 *   records name the trigger: MISPRICING vs CARRY.
 *
 * Kill switch: halt cancels her open orders on both venues;
 * kill+liquidate sells the crypto positions (quantity-sized, her
 * tracked qty only) and exits Kalshi positions at the best bid.
 *
 * State at POLYCRYPT_STATE_PATH. Sleeves keep separate sub-ledgers
 * (cryptoRealized / kalshiRealized) exactly as her file requires; the
 * daily loss cap reads the COMBINED realized-by-day ledger.
 */

const STARTING_CAPITAL = 10000;
const LEGACY_STARTING_CAPITAL = 5000;
const TICK_MS =
  Number(process.env.POLYCRYPT_TICK_MS ?? process.env.PAPER_TICK_MS ?? 30_000) ||
  30_000;
const CRYPTO_PAIRS = ["BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD"] as const;
const DONCHIAN_PERIOD = 20;
const ATR_PERIOD = 14;
const TRAIL_ATR_MULTIPLE = 2;
const CRYPTO_MAX_POSITION_PCT = 15;
const CRYPTO_MAX_POSITIONS = 3;
const EDGE_MIN_POINTS = 3;
const PREDICTION_MAX_POSITION_PCT = 3;
const PREDICTION_MAX_MARKET_PCT = 5;
const PREDICTION_MAX_POSITIONS = 10;
const PREDICTION_MIN_VOLUME = 100;
const PREDICTION_MAX_SPREAD = 0.15;
const PREDICTION_MARKETS_FETCH = 10_000; // non-combo markets per scan, cursor-paginated in 1,000-market pages (2026-12-19 fetch fix)
const CARRY_PRICE_MIN = 0.75; // Keith's near-certainty band, widened 82–89¢ → 75–90¢ (2026-12-19); defaults — the params panel can override
const CARRY_PRICE_MAX = 0.9;
const CARRY_MIN_HOURS_TO_CLOSE = 6; // stays safely above the final-hour exit
const CARRY_MAX_DAYS_TO_CLOSE = 14;
// Demo-calibrated gates (2026-12-19): demo books are synthetic and
// thin — spread ≤10pts / volume ≥100 is what lets carry fire there.
// A future production path must re-tighten these deliberately.
const CARRY_MAX_SPREAD = 0.1;
const CARRY_MIN_VOLUME = 100;
const KELLY_FRACTION = 0.25; // quarter-Kelly…
const KELLY_CALIBRATION_HAIRCUT = 0.5; // …halved until calibration is proven
const COMBINED_DAILY_LOSS_PCT = 2.5;
// Bars of history the crypto evaluation wants: enough for the
// trend average (200 bars at preset) plus buffer, whatever the
// timeframe — computed in evaluateCrypto from the params.

export interface PolyCryptDeps {
  now?: () => Date;
  statePath?: string;
  tickMs?: number;
}

export interface PolyCryptClients {
  alpaca: AlpacaClientLike | null;
  kalshi: KalshiClientLike | null;
  /**
   * LIVE Coinbase client (v54/PM16). Non-null only when the
   * Coinbase live gate passed (CONNECTED ceiling + bot mode
   * connected + COINBASE_LIVE_ENABLED + keys); when present the
   * crypto sleeve trades live spot instead of Alpaca paper.
   */
  coinbase?: CoinbaseClientLike | null;
}

interface CryptoPosition {
  pair: string;
  qty: number;
  entryPrice: number;
  peak: number;
  /** ATR(14) at entry — the trailing stop rides 2× this. */
  entryAtr: number;
  entryDate: string;
  decisionId: string;
  /** Venue that holds the position; absent in older state = alpaca. */
  venue?: "alpaca" | "coinbase";
  /** Strategy that opened it; absent in older state = breakout. */
  entryKind?: "breakout" | "mean-reversion";
  /** ISO entry fill time (max-hold-bars clock). */
  entryTime?: string;
  /** Entered below the mean (mean-exit guard). */
  entryBelowMean?: boolean;
}

interface KalshiPosition {
  ticker: string;
  title: string;
  side: "yes" | "no";
  count: number;
  entryPrice: number;
  /** Last-traded anchor at entry (dollars, YES terms). */
  anchor: number;
  /** Which trigger opened the position; absent in pre-carry state = mispricing. */
  entryKind?: "mispricing" | "carry";
  entryDate: string;
  closeTime: string;
  decisionId: string;
}

interface PendingCryptoOrder {
  orderId: string;
  pair: string;
  kind: "entry" | "exit";
  qty: number;
  decisionId: string;
  entryAtr: number;
  trigger: string | null;
  entryPrice: number | null;
  venue?: "alpaca" | "coinbase";
  entryKind?: "breakout" | "mean-reversion";
  entryBelowMean?: boolean;
  /** USD amount of a Coinbase quote_size buy (deployed-capital read). */
  usdAmount?: number;
}

interface PendingKalshiOrder {
  orderId: string;
  ticker: string;
  kind: "entry" | "exit";
  side: "yes" | "no";
  count: number;
  price: number;
  decisionId: string;
  title: string;
  anchor: number;
  entryKind?: "mispricing" | "carry";
  closeTime: string;
  trigger: string | null;
  entryPrice: number | null;
}

interface PolyCryptState {
  startCapital: number;
  cryptoRealized: number;
  kalshiRealized: number;
  realizedByDay: Record<string, number>;
  crypto: Record<string, CryptoPosition>;
  kalshi: Record<string, KalshiPosition>;
  pendingCrypto: PendingCryptoOrder[];
  pendingKalshi: PendingKalshiOrder[];
  lastCryptoHour: string | null;
  lastKalshiScanKey: string | null;
  /** ET date of the last Polymarket SHADOW bookkeeping note (1/day). */
  shadowNoteDate: string | null;
  /** Set once the Kalshi-keys-missing NO-TRADE has been emitted this boot. */
  kalshiMissingNoted: boolean;
  decisionCounter: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const roundQty = (n: number): number => Math.round(n * 1e6) / 1e6;
const money = (n: number): string =>
  `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number): string => `${Math.round(n * 100)}%`;

function etDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
  }).format(d);
}

/** 30-minute bucket key (her Polymarket scan cadence, applied to Kalshi). */
function scanKey(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 13)}:${d.getUTCMinutes() < 30 ? "00" : "30"}`;
}

/** Broker-side spelling of a crypto pair ("BTC/USD" → "BTCUSD"). */
export function brokerCryptoSymbol(pair: string): string {
  return pair.replace("/", "");
}

/**
 * The mispricing scan, pure for harness testing. Returns the tradable
 * candidates (best edge first) under her file's rules as adapted in
 * the header: 3-point edge vs the last-traded anchor, 24h+ to close,
 * spread ≤ 15 points, volume ≥ 100, two-sided quotes required.
 */
export interface ScanEdgesOpts {
  edgeMinPoints?: number;
}

export function scanKalshiEdges(
  markets: KalshiMarket[],
  now: Date,
  opts: ScanEdgesOpts = {},
): {
  market: KalshiMarket;
  side: "yes" | "no";
  price: number;
  anchor: number;
  edge: number;
}[] {
  const out: {
    market: KalshiMarket;
    side: "yes" | "no";
    price: number;
    anchor: number;
    edge: number;
  }[] = [];
  const horizon = now.getTime() + 24 * 3_600_000;
  for (const m of markets) {
    if (m.lastPrice === null) continue;
    const closeMs = Date.parse(m.closeTime);
    if (!Number.isFinite(closeMs) || closeMs < horizon) continue;
    if (m.volume < PREDICTION_MIN_VOLUME) continue;
    const anchor = m.lastPrice;
    if (m.yesAsk > 0 && m.yesBid > 0 && m.yesAsk - m.yesBid <= PREDICTION_MAX_SPREAD) {
      const edge = anchor - m.yesAsk;
      if (edge >= (opts.edgeMinPoints ?? EDGE_MIN_POINTS) / 100) {
        out.push({ market: m, side: "yes", price: m.yesAsk, anchor, edge });
      }
    }
    if (m.noAsk > 0 && m.noBid > 0 && m.noAsk - m.noBid <= PREDICTION_MAX_SPREAD) {
      const edge = 1 - anchor - m.noAsk;
      if (edge >= (opts.edgeMinPoints ?? EDGE_MIN_POINTS) / 100) {
        out.push({ market: m, side: "no", price: m.noAsk, anchor, edge });
      }
    }
  }
  return out.sort((a, b) => b.edge - a.edge || b.market.volume - a.market.volume);
}

/** Quarter-Kelly (halved) contract count under the hard caps. */
export interface KalshiSizeOpts {
  kellyFraction?: number;
  kellyHaircut?: number;
  maxPositionPct?: number;
  exposureCapPct?: number;
}

export function kalshiOrderSize(
  edge: number,
  price: number,
  sleeveEquity: number,
  bookEquity: number,
  opts: KalshiSizeOpts = {},
): number {
  if (price <= 0 || price >= 1 || edge <= 0) return 0;
  const kelly = edge / (1 - price);
  const fraction =
    (opts.kellyFraction ?? KELLY_FRACTION) *
    (opts.kellyHaircut ?? KELLY_CALIBRATION_HAIRCUT) *
    kelly;
  const kellyDollars = fraction * sleeveEquity;
  const capDollars = Math.min(
    ((opts.maxPositionPct ?? PREDICTION_MAX_POSITION_PCT) / 100) * bookEquity,
    ((opts.exposureCapPct ?? PREDICTION_MAX_MARKET_PCT) / 100) * bookEquity,
  );
  return Math.floor(Math.min(kellyDollars, capDollars) / price);
}

/**
 * Local quality ranking of the fetched universe, pure for harness
 * testing: two-sided quotes first, then highest volume, then the
 * tightest book, then soonest close. The trigger scans apply their
 * own ranking on top; this just puts the most tradable markets in
 * front of them first.
 */
export function rankKalshiMarkets(markets: KalshiMarket[]): KalshiMarket[] {
  const twoSided = (m: KalshiMarket): number =>
    (m.yesBid > 0 && m.yesAsk > 0) || (m.noBid > 0 && m.noAsk > 0) ? 0 : 1;
  const bestSpread = (m: KalshiMarket): number => {
    const spreads: number[] = [];
    if (m.yesBid > 0 && m.yesAsk > 0) spreads.push(m.yesAsk - m.yesBid);
    if (m.noBid > 0 && m.noAsk > 0) spreads.push(m.noAsk - m.noBid);
    return spreads.length > 0 ? Math.min(...spreads) : Number.POSITIVE_INFINITY;
  };
  const closeMs = (m: KalshiMarket): number => {
    const t = Date.parse(m.closeTime);
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  return [...markets].sort(
    (a, b) =>
      twoSided(a) - twoSided(b) ||
      b.volume - a.volume ||
      bestSpread(a) - bestSpread(b) ||
      closeMs(a) - closeMs(b),
  );
}

/**
 * The carry scan, pure for harness testing. Keith's second trigger
 * (2026-11-22; band/window/gates widened 2026-12-19): buy YES or NO
 * when that side's executable offer itself sits in the 75–90¢
 * near-certainty band, the market closes 6h–14d out, the book is
 * reasonably tight (spread ≤ 10 points, demo-calibrated) and volume
 * is ≥ 100 contracts (demo-calibrated). Highest volume first —
 * there is no edge to rank by. One candidate per market: if both
 * sides somehow qualify, the tighter book wins. Band/window/gates
 * are params-panel adjustable on the fleet app via opts.
 */
export interface ScanCarryOpts {
  carryPriceMin?: number;
  carryPriceMax?: number;
  carryMaxDaysToClose?: number;
  carryMaxSpread?: number;
  carryMinVolume?: number;
}

export function scanKalshiCarry(
  markets: KalshiMarket[],
  now: Date,
  opts: ScanCarryOpts = {},
): { market: KalshiMarket; side: "yes" | "no"; price: number }[] {
  const out: { market: KalshiMarket; side: "yes" | "no"; price: number }[] = [];
  const earliest = now.getTime() + CARRY_MIN_HOURS_TO_CLOSE * 3_600_000;
  const latest =
    now.getTime() +
    (opts.carryMaxDaysToClose ?? CARRY_MAX_DAYS_TO_CLOSE) * 24 * 3_600_000;
  for (const m of markets) {
    const closeMs = Date.parse(m.closeTime);
    if (!Number.isFinite(closeMs) || closeMs < earliest || closeMs > latest) continue;
    if (m.volume < (opts.carryMinVolume ?? CARRY_MIN_VOLUME)) continue;
    const sides = [
      { side: "yes" as const, bid: m.yesBid, ask: m.yesAsk },
      { side: "no" as const, bid: m.noBid, ask: m.noAsk },
    ]
      .filter(
        (sd) =>
          sd.ask > 0 &&
          sd.bid > 0 &&
          sd.ask - sd.bid <= (opts.carryMaxSpread ?? CARRY_MAX_SPREAD) &&
          sd.ask >= (opts.carryPriceMin ?? CARRY_PRICE_MIN) &&
          sd.ask <= (opts.carryPriceMax ?? CARRY_PRICE_MAX),
      )
      .sort((a, b) => a.ask - a.bid - (b.ask - b.bid));
    const best = sides[0];
    if (best) out.push({ market: m, side: best.side, price: best.ask });
  }
  return out.sort((a, b) => b.market.volume - a.market.volume);
}

/**
 * Carry contract count: no model edge (the offer is the crowd's
 * probability), so the flat per-position dollar cap — the same
 * 3%-of-book hard cap that bounds Kelly sizing — with no Kelly
 * fraction applied. One position per market, so the 5%-per-market
 * cap sits above this by construction.
 */
export function kalshiCarryOrderSize(
  price: number,
  bookEquity: number,
  maxPositionPct: number = PREDICTION_MAX_POSITION_PCT,
): number {
  if (price <= 0 || price >= 1) return 0;
  const capDollars = (maxPositionPct / 100) * bookEquity;
  return Math.floor(capDollars / price);
}

export function startPolyCryptTrader(
  bot: BotConfig,
  clients: PolyCryptClients,
  post: (event: FleetEvent) => Promise<void>,
  control: PaperControl,
  deps: PolyCryptDeps = {},
): void {
  const now = deps.now ?? (() => new Date());
  const { alpaca, kalshi } = clients;
  const coinbase = clients.coinbase ?? null;
  const cryptoLive = coinbase !== null;
  const cryptoLabel = cryptoLive ? "LIVE (Coinbase)" : "PAPER";
  // v45: adjustable params from the shared schema.
  const p = readBotParams(bot);
  const params = {
    allocationUsd: Number(p.allocation_usd),
    predictionMaxPositionPct: Number(p.prediction_max_position_pct),
    cryptoMaxPositionPct: Number(p.crypto_max_position_pct),
    predictionMaxPositions: Number(p.prediction_max_positions),
    cryptoMaxPositions: Number(p.crypto_max_positions),
    exposureCapPct: Number(p.exposure_cap_pct),
    maxDailyLossPct: Number(p.max_daily_loss_pct),
    edgeMinPoints: Number(p.edge_min_points),
    kellyFraction: Number(p.kelly_fraction),
    kellyHaircut: Number(p.kelly_haircut),
    carryPriceMin: Number(p.carry_price_min),
    carryPriceMax: Number(p.carry_price_max),
    carryMaxDaysToClose: Number(p.carry_max_days_to_close),
    carryMaxSpread: Number(p.carry_max_spread),
    carryMinVolume: Number(p.carry_min_volume),
    donchianPeriod: Number(p.donchian_period),
    trailAtrMultiple: Number(p.trail_atr_multiple),
    cryptoMeanReversionEnabled: p.crypto_mean_reversion_enabled === true,
    cryptoMinNotional: Number(p.crypto_min_notional),
  };
  const mrParams: CryptoMeanReversionParams = {
    timeframe: parseCryptoTimeframe(p.crypto_timeframe),
    entryMode: parseCryptoEntryMode(p.crypto_entry_mode),
    zEntry: Number(p.crypto_z_entry),
    rsiPeriod: Number(p.crypto_rsi_period),
    rsiEntry: Number(p.crypto_rsi_entry),
    meanPeriod: Number(p.crypto_mean_period),
    meanExitZ: Number(p.crypto_mean_exit_z),
    takeProfitPct: Number(p.crypto_take_profit_pct),
    stopLossPct: Number(p.crypto_stop_loss_pct),
    maxHoldBars: Number(p.crypto_max_hold_hours),
    trendFilterEnabled: p.crypto_trend_filter_enabled === true,
    trendPeriod: Number(p.crypto_trend_period),
    homingPigeonEnabled: p.crypto_homing_pigeon_enabled === true,
  };
  const statePath =
    deps.statePath ??
    process.env.POLYCRYPT_STATE_PATH ??
    "data/paper-polycrypt-state.json";
  const tickMs = deps.tickMs ?? TICK_MS;

  // v49 allocation: explicit allocation_usd is authoritative for
  // the book size (sleeves split it 50/50); absent, legacy
  // seed/re-seed behavior applies.
  const explicitAllocation = explicitAllocationUsd(bot);
  const seedCapital = explicitAllocation ?? STARTING_CAPITAL;

  const freshState = (): PolyCryptState => ({
    startCapital: seedCapital,
    cryptoRealized: 0,
    kalshiRealized: 0,
    realizedByDay: {},
    crypto: {},
    kalshi: {},
    pendingCrypto: [],
    pendingKalshi: [],
    lastCryptoHour: null,
    lastKalshiScanKey: null,
    shadowNoteDate: null,
    kalshiMissingNoted: false,
    decisionCounter: 0,
  });

  let state: PolyCryptState = freshState();
  let persistedRaw: Partial<PolyCryptState> | null = null;
  try {
    if (existsSync(statePath)) {
      persistedRaw = JSON.parse(readFileSync(statePath, "utf8")) as PolyCryptState;
      state = { ...freshState(), ...persistedRaw };
      if (typeof persistedRaw.startCapital !== "number") {
        state.startCapital = LEGACY_STARTING_CAPITAL;
      }
      console.log(`[polycrypt] ${bot.name}: restored state from ${statePath}`);
    }
  } catch (err) {
    console.warn(
      `[polycrypt] ${bot.name}: state file unreadable, starting fresh:`,
      err instanceof Error ? err.message : err,
    );
  }

  const save = (): void => {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2));
      renameSync(`${statePath}.tmp`, statePath);
    } catch (err) {
      console.warn(
        `[polycrypt] ${bot.name}: state save failed:`,
        err instanceof Error ? err.message : err,
      );
    }
  };

  if (
    explicitAllocation !== null &&
    persistedRaw !== null &&
    state.startCapital !== explicitAllocation
  ) {
    // Allocation change on an existing book: base moves, realized
    // PnL / positions / pending orders preserved; over-allocation
    // blocks new entries via the ceiling, never force-sells.
    const from = state.startCapital;
    state.startCapital = explicitAllocation;
    console.log(
      `[polycrypt] ${bot.name}: allocation applied ${money(from)} → ${money(explicitAllocation)} (book base resized; crypto realized ${money(state.cryptoRealized)}, kalshi realized ${money(state.kalshiRealized)}, ${Object.keys(state.crypto).length} crypto + ${Object.keys(state.kalshi).length} prediction position(s) and pending orders preserved)`,
    );
    save();
  } else if (
    explicitAllocation === null &&
    persistedRaw !== null &&
    state.startCapital !== STARTING_CAPITAL
  ) {
    const untouched =
      state.cryptoRealized === 0 &&
      state.kalshiRealized === 0 &&
      Object.keys(state.crypto).length === 0 &&
      Object.keys(state.kalshi).length === 0;
    if (untouched) {
      state.startCapital = STARTING_CAPITAL;
      console.log(
        `[polycrypt] ${bot.name}: book re-seeded ${money(LEGACY_STARTING_CAPITAL)} → ${money(STARTING_CAPITAL)} (starting capital changed; book was untouched)`,
      );
    } else {
      console.log(
        `[polycrypt] ${bot.name}: starting capital changed but the book is not untouched — resize skipped, book keeps its ${money(state.startCapital)} start`,
      );
    }
    save();
  }

  const bookEquity = (): number =>
    state.startCapital + state.cryptoRealized + state.kalshiRealized;
  const sleeveEquity = (sleeve: "crypto" | "kalshi"): number =>
    state.startCapital / 2 +
    (sleeve === "crypto" ? state.cryptoRealized : state.kalshiRealized);
  /** %-of-book sizing base: capped at an explicit allocation (v49). */
  const sizingEquity = (): number =>
    allocationSizingEquity(bookEquity(), explicitAllocation);
  /** Sleeve sizing base: capped at half an explicit allocation. */
  const sizingSleeveEquity = (sleeve: "crypto" | "kalshi"): number =>
    explicitAllocation === null
      ? sleeveEquity(sleeve)
      : Math.min(sleeveEquity(sleeve), explicitAllocation / 2);
  /**
   * Capital deployed at cost across both sleeves: open crypto and
   * prediction positions plus pending entry orders. Pending crypto
   * entries carry no fill price yet, so their quantity is valued
   * at the entry decision's stored price when present, else 0 —
   * the ceiling re-checks at every subsequent entry once filled.
   */
  const deployedCapital = (): number =>
    Object.values(state.crypto).reduce(
      (sum, pos) => sum + pos.qty * pos.entryPrice,
      0,
    ) +
    Object.values(state.kalshi).reduce(
      (sum, pos) => sum + pos.count * pos.entryPrice,
      0,
    ) +
    state.pendingCrypto
      .filter((o) => o.kind === "entry")
      .reduce((sum, o) => sum + (o.usdAmount ?? o.qty * (o.entryPrice ?? 0)), 0) +
    state.pendingKalshi
      .filter((o) => o.kind === "entry")
      .reduce((sum, o) => sum + o.count * o.price, 0);
  const realizedToday = (): number => state.realizedByDay[etDate(now())] ?? 0;
  const addRealized = (sleeve: "crypto" | "kalshi", pnl: number): void => {
    if (sleeve === "crypto") state.cryptoRealized = round2(state.cryptoRealized + pnl);
    else state.kalshiRealized = round2(state.kalshiRealized + pnl);
    const day = etDate(now());
    state.realizedByDay[day] = round2((state.realizedByDay[day] ?? 0) + pnl);
  };
  const dailyCapHit = (): boolean =>
    realizedToday() <= -((params.maxDailyLossPct / 100) * state.startCapital);

  const emit = (
    partial: Omit<FleetEvent, "bot" | "decision_id" | "ts"> & { ts?: string },
    decisionId?: string,
  ): string => {
    let id = decisionId;
    if (!id) {
      state.decisionCounter += 1;
      id = `${bot.codename}-${state.decisionCounter}`;
    }
    const event: FleetEvent = {
      ...partial,
      bot: bot.name,
      decision_id: id,
      ts: partial.ts ?? now().toISOString(),
    };
    console.log(
      `[polycrypt] ${event.bot} ${event.type} ${event.symbol ?? ""} ${event.side ?? ""} ` +
        `qty=${event.qty ?? "-"} @ ${event.price ?? "-"} ` +
        `${event.pnl !== null ? `pnl=${event.pnl.toFixed(2)} ` : ""}— ${event.reason}`,
    );
    void post(event);
    return id;
  };

  const paramsSnapshot = (): string =>
    `params snapshot: allocation ${money(params.allocationUsd)}, 50/50 sleeves under one cap — crypto (${cryptoLive ? "Coinbase LIVE spot" : "Alpaca paper"}): ` +
    (params.cryptoMeanReversionEnabled
      ? `Snapback-style mean reversion on ${mrParams.timeframe} bars, entry mode ${mrParams.entryMode} — z < ${mrParams.zEntry} on the ${mrParams.meanPeriod}-bar mean, RSI(${mrParams.rsiPeriod}) < ${mrParams.rsiEntry}` +
        `${mrParams.homingPigeonEnabled ? ", homing pigeon on" : ""}${mrParams.trendFilterEnabled ? `, only above the ${mrParams.trendPeriod}-bar average` : ""}; ` +
        `exits: mean overshoot z ≥ ${mrParams.meanExitZ}, take profit ${mrParams.takeProfitPct}%, stop ${mrParams.stopLossPct}%, max hold ${mrParams.maxHoldBars} bars; `
      : `Donchian(${params.donchianPeriod}) ${mrParams.timeframe} breakout + volume/ATR confirmation, ${params.trailAtrMultiple}× ATR(${ATR_PERIOD}) trailing stop; `) +
    `max ${params.cryptoMaxPositionPct}% per position, max ${params.cryptoMaxPositions} positions, min purchase ${money(params.cryptoMinNotional)}; ` +
    `prediction (Kalshi demo): edge ≥ ${params.edgeMinPoints}pts vs last-traded anchor, Kelly ${params.kellyFraction}×${params.kellyHaircut}, max ${params.predictionMaxPositionPct}% per position / ` +
    `${params.exposureCapPct}% per market, max ${params.predictionMaxPositions} positions, skip <24h to close; ` +
    `carry: YES/NO ${pct(params.carryPriceMin)}–${pct(params.carryPriceMax)} band, closes ${CARRY_MIN_HOURS_TO_CLOSE}h–${params.carryMaxDaysToClose}d, spread ≤${Math.round(params.carryMaxSpread * 100)}pts, volume ≥${params.carryMinVolume.toLocaleString("en-US")} (demo-calibrated gates), flat ${params.predictionMaxPositionPct}% cap sizing; Polymarket sleeve SHADOW (no paper venue); ` +
    `combined daily_loss_cap ${params.maxDailyLossPct}%`;

  let haltCancelHandled = false;
  let booted = false;
  /** The last Reset All Data id this runner applied (v22 idempotency). */
  let lastResetId: string | null = null;
  let tickBusy = false;

  function completedBars(bars: TimedBar[]): TimedBar[] {
    const t = now().getTime();
    const barMs = CRYPTO_TIMEFRAME_MS[mrParams.timeframe];
    return bars.filter((b) => new Date(b.timestamp).getTime() + barMs <= t);
  }

  // ---------------------------------------------------------------- crypto

  // Crypto venue helpers (v54/PM16): one strategy/sizing/guard path,
  // two execution venues — Alpaca paper by default, Coinbase LIVE
  // spot only when the live gate constructed a client. Exits always
  // sell the tracked quantity, never the account balance.
  const cryptoVenueAvailable = (): boolean => cryptoLive || alpaca !== null;

  async function cryptoLatestPrice(pair: string): Promise<number> {
    if (coinbase) return coinbase.getLatestPrice(coinbaseProductId(pair));
    return alpaca!.getCryptoLatestPrice(pair);
  }

  /**
   * Timeframe bars for a pair (v55/PM17): native granularity at
   * the venue where available (Coinbase ONE_HOUR/FOUR_HOUR/
   * ONE_DAY, Alpaca 1Hour/4Hour/1Day); a Coinbase client without
   * getCandles (older mocks) falls back to hourly + UTC-aligned
   * local aggregation.
   */
  async function cryptoBars(pair: string, startISO: string): Promise<TimedBar[]> {
    const tf = mrParams.timeframe;
    if (coinbase) {
      const granularity: CoinbaseGranularity =
        tf === "1d" ? "ONE_DAY" : tf === "4h" ? "FOUR_HOUR" : "ONE_HOUR";
      if (coinbase.getCandles) {
        return coinbase.getCandles(coinbaseProductId(pair), startISO, granularity);
      }
      return aggregateBars(
        await coinbase.getHourlyCandles(coinbaseProductId(pair), startISO),
        tf,
      );
    }
    const alpacaTf = tf === "1d" ? "1Day" : tf === "4h" ? "4Hour" : "1Hour";
    return alpaca!.getCryptoBars(pair, startISO, alpacaTf);
  }

  async function pollCryptoPending(): Promise<void> {
    for (const p of [...state.pendingCrypto]) {
      const venue = p.venue ?? "alpaca";
      let status: string;
      let filledQty: number;
      let filledAvgPrice: number | null;
      try {
        if (venue === "coinbase") {
          if (!coinbase) continue;
          const order = await coinbase.getOrder(p.orderId);
          status = order.status.toLowerCase();
          filledQty = order.filledQty;
          filledAvgPrice = order.filledAvgPrice;
        } else {
          if (!alpaca) continue;
          const order = await alpaca.getOrder(p.orderId);
          status = order.status;
          filledQty = order.filledQty;
          filledAvgPrice = order.filledAvgPrice;
        }
      } catch {
        continue;
      }
      const label = venue === "coinbase" ? "LIVE (Coinbase)" : "PAPER";
      const terminal = ["canceled", "cancelled", "expired", "rejected", "failed"].includes(
        status,
      );
      const done = ["filled", "executed"].includes(status) || terminal;
      if (filledQty > 0 && filledAvgPrice !== null && done) {
        state.pendingCrypto = state.pendingCrypto.filter(
          (x) => x.orderId !== p.orderId,
        );
        if (p.kind === "entry") {
          state.crypto[p.pair] = {
            pair: p.pair,
            qty: filledQty,
            entryPrice: filledAvgPrice,
            peak: filledAvgPrice,
            entryAtr: p.entryAtr,
            entryDate: etDate(now()),
            decisionId: p.decisionId,
            venue,
            entryKind: p.entryKind ?? "breakout",
            entryTime: now().toISOString(),
            entryBelowMean: p.entryBelowMean ?? false,
          };
          emit(
            {
              type: "open",
              symbol: p.pair,
              side: "buy",
              qty: filledQty,
              price: round2(filledAvgPrice),
              pnl: null,
              reason:
                `${label} · crypto entry filled @ ${money(filledAvgPrice)} — ${filledQty} × ${p.pair} ` +
                (venue === "coinbase"
                  ? `on the Coinbase live account`
                  : `on the Alpaca paper account`) +
                (p.entryKind === "mean-reversion"
                  ? `; mean-reversion exits armed (mean overshoot z ≥ ${mrParams.meanExitZ}, take profit ${mrParams.takeProfitPct}%, stop ${mrParams.stopLossPct}%, max hold ${mrParams.maxHoldBars} ${mrParams.timeframe} bars)`
                  : `; trailing stop armed at peak − ${params.trailAtrMultiple}× ATR ${money(p.entryAtr)}`),
            },
            p.decisionId,
          );
        } else {
          const pos = state.crypto[p.pair];
          const entryPrice = p.entryPrice ?? pos?.entryPrice ?? filledAvgPrice;
          const pnl = round2((filledAvgPrice - entryPrice) * filledQty);
          addRealized("crypto", pnl);
          if (pos && filledQty >= pos.qty) delete state.crypto[p.pair];
          else if (pos) pos.qty = roundQty(pos.qty - filledQty);
          emit(
            {
              type: "close",
              symbol: p.pair,
              side: "sell",
              qty: filledQty,
              price: round2(filledAvgPrice),
              pnl,
              reason: `${label} · crypto exit filled @ ${money(filledAvgPrice)} — ${p.trigger ?? "exit"}`,
            },
            p.decisionId,
          );
        }
        save();
        continue;
      }
      if (terminal) {
        state.pendingCrypto = state.pendingCrypto.filter(
          (x) => x.orderId !== p.orderId,
        );
        emit(
          {
            type: "signal",
            symbol: p.pair,
            side: p.kind === "entry" ? "buy" : "sell",
            qty: p.qty,
            price: null,
            pnl: null,
            reason: `${label} · crypto ${p.kind} order ${status} before filling — no position change (decision #${p.decisionId})`,
          },
          p.decisionId,
        );
        save();
      }
    }
  }

  async function submitCryptoExit(
    pair: string,
    trigger: string,
    currentPrice: number,
  ): Promise<void> {
    const pos = state.crypto[pair];
    if (!pos) return;
    // Pending-exit guard: one exit order per pair, ever.
    if (state.pendingCrypto.some((p) => p.pair === pair && p.kind === "exit")) return;
    const venue = pos.venue ?? (cryptoLive ? "coinbase" : "alpaca");
    if (venue === "coinbase" ? !coinbase : !alpaca) return;
    const label = venue === "coinbase" ? "LIVE (Coinbase)" : "PAPER";
    const decisionId = emit({
      type: "signal",
      symbol: pair,
      side: "sell",
      qty: pos.qty,
      price: round2(currentPrice),
      pnl: null,
      reason: `${label} · CRYPTO EXIT — ${trigger} · Risk Gate: APPROVED (exit, tracked qty ${pos.qty} only) · ${paramsSnapshot()}`,
    });
    // Quantity-sized exit: the tracked quantity, never the full
    // account balance (the account may hold the User's own crypto).
    const orderId =
      venue === "coinbase"
        ? (
            await coinbase!.marketSellQty(
              coinbaseProductId(pair),
              pos.qty,
              `${decisionId}-exit`,
            )
          ).id
        : (
            await alpaca!.createOrder({
              symbol: pair,
              qty: pos.qty,
              side: "sell",
              type: "market",
              timeInForce: "gtc",
            })
          ).id;
    state.pendingCrypto.push({
      orderId,
      pair,
      kind: "exit",
      qty: pos.qty,
      decisionId,
      entryAtr: pos.entryAtr,
      trigger,
      entryPrice: pos.entryPrice,
      venue,
      entryKind: pos.entryKind,
    });
    save();
  }

  /**
   * Per-tick exit checks (crypto never sleeps): breakout positions
   * ride the ATR trailing stop; mean-reversion positions check
   * stop / take-profit / max-hold-bars against the live price
   * (the mean-overshoot leg reads completed timeframe bars in
   * evaluateCrypto). Exits are never blocked by caps or halts
   * beyond the kill switch itself.
   */
  async function manageCrypto(): Promise<void> {
    if (!cryptoVenueAvailable()) return;
    for (const [pair, pos] of Object.entries(state.crypto)) {
      let price: number;
      try {
        price = await cryptoLatestPrice(pair);
      } catch {
        continue;
      }
      if (!Number.isFinite(price) || price <= 0) continue;
      if (price > pos.peak) {
        pos.peak = price;
        save();
      }
      if (pos.entryKind === "mean-reversion") {
        const trigger = evaluateCryptoMeanReversionExit(
          {
            entryPrice: pos.entryPrice,
            entryTimeMs: Date.parse(pos.entryTime ?? pos.entryDate),
            entryBelowMean: pos.entryBelowMean ?? false,
            price,
            bars: [],
            nowMs: now().getTime(),
          },
          mrParams,
        );
        if (trigger) await submitCryptoExit(pair, trigger, price);
        continue;
      }
      const stop = pos.peak - params.trailAtrMultiple * pos.entryAtr;
      if (price <= stop) {
        await submitCryptoExit(
          pair,
          `${params.trailAtrMultiple}× ATR trailing stop: ${pair} @ ${money(price)} is at/below the stop ${money(stop)} (peak ${money(pos.peak)} − ${params.trailAtrMultiple}× ATR ${money(pos.entryAtr)} since entry ${money(pos.entryPrice)})`,
          price,
        );
      }
    }
  }

  /**
   * Crypto evaluation once per completed timeframe bar (1h/4h/1d,
   * 24/7; paper preset daily): mean-reversion entries/exits by
   * default, Donchian breakout when the panel toggle is off. One
   * position per pair; duplicate-entry and pending-order guards
   * refuse re-entry while held/pending.
   */
  async function evaluateCrypto(): Promise<void> {
    if (!cryptoVenueAvailable()) return;
    // Enough bars for the trend average + mean + breakout/ATR
    // windows, plus buffer for venue gaps.
    const barsWanted =
      Math.max(mrParams.trendPeriod, mrParams.meanPeriod, params.donchianPeriod) +
      ATR_PERIOD +
      30;
    const startISO = new Date(
      now().getTime() - barsWanted * CRYPTO_TIMEFRAME_MS[mrParams.timeframe],
    ).toISOString();
    for (const pair of CRYPTO_PAIRS) {
      let bars: TimedBar[];
      try {
        bars = completedBars(await cryptoBars(pair, startISO));
      } catch (err) {
        emit({
          type: "signal",
          symbol: pair,
          side: "buy",
          qty: null,
          price: null,
          pnl: null,
          reason: `${cryptoLabel} · CRYPTO — NO TRADE — ${mrParams.timeframe} bars fetch failed for ${pair}: ${err instanceof Error ? err.message : String(err)} · ${paramsSnapshot()}`,
        });
        continue;
      }
      const held = state.crypto[pair];
      // Mean-overshoot exit leg for held mean-reversion positions
      // (reads completed timeframe bars; other legs run per-tick).
      if (held?.entryKind === "mean-reversion") {
        const lastClose = bars[bars.length - 1]?.close ?? held.entryPrice;
        const trigger = evaluateCryptoMeanReversionExit(
          {
            entryPrice: held.entryPrice,
            entryTimeMs: Date.parse(held.entryTime ?? held.entryDate),
            entryBelowMean: held.entryBelowMean ?? false,
            price: lastClose,
            bars,
            nowMs: now().getTime(),
          },
          mrParams,
        );
        if (trigger) await submitCryptoExit(pair, trigger, lastClose);
        continue;
      }
      if (held || state.pendingCrypto.some((p) => p.pair === pair)) {
        continue; // one position per pair, long or flat
      }

      let signalText: string;
      let entryKind: "breakout" | "mean-reversion";
      let entryBelowMean = false;
      let entryAtr = 0;
      let lastClose: number;
      if (params.cryptoMeanReversionEnabled) {
        const signal = evaluateCryptoMeanReversionEntry(bars, mrParams);
        if (!signal) continue;
        signalText = `Snapback-style ${mrParams.timeframe} mean reversion (${signal.trigger}): ${signal.detail}`;
        entryKind = "mean-reversion";
        entryBelowMean = signal.belowMean;
        lastClose = signal.price;
        entryAtr = atrTimed(bars, ATR_PERIOD) ?? 0;
      } else {
        if (bars.length < params.donchianPeriod + ATR_PERIOD + 2) continue;
        const last = bars[bars.length - 1]!;
        const level = priorHighTimed(bars, params.donchianPeriod);
        if (level === null || last.close <= level) continue;
        const atrNow = atrTimed(bars, ATR_PERIOD);
        const atrPrev = atrTimed(bars.slice(0, -1), ATR_PERIOD);
        if (atrNow === null || atrPrev === null) continue;
        const priorVolumes = bars
          .slice(-(params.donchianPeriod + 1), -1)
          .map((b) => b.volume ?? 0);
        const avgVolume =
          priorVolumes.reduce((s, v) => s + v, 0) / Math.max(1, priorVolumes.length);
        const volumeOk = (last.volume ?? 0) > avgVolume && avgVolume > 0;
        const atrOk = atrNow > atrPrev;
        signalText =
          `Donchian(${params.donchianPeriod}) breakout: last completed ${mrParams.timeframe} bar closed ${money(last.close)}, above the prior ${params.donchianPeriod}-bar high ${money(level)}; ` +
          `volume ${Math.round(last.volume ?? 0)} vs ${params.donchianPeriod}-bar avg ${Math.round(avgVolume)} (${volumeOk ? "confirmed" : "NOT confirmed"}); ` +
          `ATR(${ATR_PERIOD}) ${atrNow.toFixed(2)} vs prior ${atrPrev.toFixed(2)} (${atrOk ? "expanding" : "NOT expanding"})`;
        if (!volumeOk || !atrOk) {
          emit({
            type: "signal",
            symbol: pair,
            side: "buy",
            qty: null,
            price: round2(last.close),
            pnl: null,
            reason: `${cryptoLabel} · CRYPTO signal — ${signalText} · NO TRADE — her rules require BOTH volume and ATR-expansion confirmation · ${paramsSnapshot()}`,
          });
          continue;
        }
        entryKind = "breakout";
        entryAtr = atrNow;
        lastClose = last.close;
      }

      // ---- Risk Gate -------------------------------------------------
      const openCount =
        Object.keys(state.crypto).length +
        state.pendingCrypto.filter((p) => p.kind === "entry").length;
      let verdict: string | null = null;
      if (dailyCapHit()) {
        verdict = `combined daily loss cap hit — realized ${money(realizedToday())} today vs cap ${money(-((params.maxDailyLossPct / 100) * state.startCapital))} (both sleeves, one cap)`;
      } else if (openCount >= params.cryptoMaxPositions) {
        verdict = `max crypto positions reached (${openCount}/${params.cryptoMaxPositions})`;
      }
      let target = Math.min(
        (params.cryptoMaxPositionPct / 100) * sizingEquity(),
        sizingSleeveEquity("crypto"),
      );
      // Minimum purchase: size up to the floor when the caps allow.
      if (target < params.cryptoMinNotional) target = params.cryptoMinNotional;
      if (cryptoLive && coinbase) {
        // Live sizing also respects actual USD available at Coinbase.
        try {
          const balances = await coinbase.getBalances();
          const usd = balances.find((b) => b.currency === "USD")?.available ?? 0;
          if (usd < target) target = usd;
        } catch (err) {
          verdict ??= `Coinbase balance read failed (${err instanceof Error ? err.message : String(err)}) — no live entry without a verified balance`;
        }
      }
      const qty = roundQty(target / lastClose);
      if (verdict === null && (qty <= 0 || target < params.cryptoMinNotional)) {
        verdict = `position sizing ${money(target)} is below the ${money(params.cryptoMinNotional)} minimum purchase at ${money(lastClose)}`;
      }
      if (verdict === null) {
        verdict = allocationCeilingVerdict(
          deployedCapital(),
          target,
          explicitAllocation,
          money,
        );
      }
      if (verdict !== null) {
        emit({
          type: "signal",
          symbol: pair,
          side: "buy",
          qty: null,
          price: round2(lastClose),
          pnl: null,
          reason: `${cryptoLabel} · CRYPTO signal — ${signalText} · Risk Gate: REJECTED — ${verdict} · ${paramsSnapshot()}`,
        });
        continue;
      }
      const decisionId = emit({
        type: "signal",
        symbol: pair,
        side: "buy",
        qty,
        price: round2(lastClose),
        pnl: null,
        reason:
          `${cryptoLabel} · CRYPTO signal — ${signalText} · Risk Gate: APPROVED — ${params.cryptoMaxPositionPct}% of the ${money(sizingEquity())} book capped by the crypto sleeve (${money(sizingSleeveEquity("crypto"))}) and the allocation ceiling → ${money(target)} of ${pair} (≈${qty} units); ` +
          `positions ${openCount}/${params.cryptoMaxPositions} · ${paramsSnapshot()} · order: ${cryptoLive ? "Coinbase market buy by USD amount (quote_size, IOC)" : "market buy (gtc, crypto)"}`,
      });
      const orderId = cryptoLive
        ? (
            await coinbase!.marketBuyUsd(
              coinbaseProductId(pair),
              round2(target),
              `${decisionId}-entry`,
            )
          ).id
        : (
            await alpaca!.createOrder({
              symbol: pair,
              qty,
              side: "buy",
              type: "market",
              timeInForce: "gtc",
            })
          ).id;
      state.pendingCrypto.push({
        orderId,
        pair,
        kind: "entry",
        qty,
        decisionId,
        entryAtr,
        trigger: null,
        entryPrice: null,
        venue: cryptoLive ? "coinbase" : "alpaca",
        entryKind,
        entryBelowMean,
        usdAmount: cryptoLive ? round2(target) : undefined,
      });
      save();
    }
    console.log(
      `[polycrypt] ${bot.name}: ${mrParams.timeframe} crypto evaluation complete (${cryptoLabel}) — positions ${Object.keys(state.crypto).length}/${params.cryptoMaxPositions}; crypto sleeve ${money(sleeveEquity("crypto"))}, book ${money(bookEquity())}`,
    );
  }

  // ---------------------------------------------------------------- kalshi

  async function pollKalshiPending(): Promise<void> {
    if (!kalshi) return;
    for (const p of [...state.pendingKalshi]) {
      let order;
      try {
        order = await kalshi.getOrder(p.orderId);
      } catch {
        continue;
      }
      const filled = order.filledCount > 0 && order.status !== "canceled";
      const terminal = ["canceled", "cancelled", "expired", "rejected"].includes(
        order.status,
      );
      if (filled && (order.status === "executed" || order.status === "filled" || terminal || order.filledCount >= p.count)) {
        state.pendingKalshi = state.pendingKalshi.filter(
          (x) => x.orderId !== p.orderId,
        );
        if (p.kind === "entry") {
          state.kalshi[p.ticker] = {
            ticker: p.ticker,
            title: p.title,
            side: p.side,
            count: order.filledCount,
            entryPrice: order.price ?? p.price,
            anchor: p.anchor,
            entryKind: p.entryKind ?? "mispricing",
            entryDate: etDate(now()),
            closeTime: p.closeTime,
            decisionId: p.decisionId,
          };
          emit(
            {
              type: "open",
              symbol: p.ticker,
              side: "buy",
              qty: order.filledCount,
              price: round2(order.price ?? p.price),
              pnl: null,
              reason: `PAPER (Kalshi demo) · entry filled — ${order.filledCount} × ${p.side.toUpperCase()} @ ${pct(order.price ?? p.price)} on "${p.title}" (anchor ${pct(p.anchor)})${p.entryKind === "carry" ? ` · CARRY ${p.side.toUpperCase()} entry (${pct(params.carryPriceMin)}–${pct(params.carryPriceMax)} band)` : ""}`,
            },
            p.decisionId,
          );
        } else {
          const pos = state.kalshi[p.ticker];
          const entryPrice = p.entryPrice ?? pos?.entryPrice ?? p.price;
          const exitPrice = order.price ?? p.price;
          const pnl = round2((exitPrice - entryPrice) * order.filledCount);
          addRealized("kalshi", pnl);
          if (pos && order.filledCount >= pos.count) delete state.kalshi[p.ticker];
          else if (pos) pos.count -= order.filledCount;
          emit(
            {
              type: "close",
              symbol: p.ticker,
              side: "sell",
              qty: order.filledCount,
              price: round2(exitPrice),
              pnl,
              reason: `PAPER (Kalshi demo) · exit filled @ ${pct(exitPrice)} — ${p.trigger ?? "exit"} on "${p.title}"`,
            },
            p.decisionId,
          );
        }
        save();
        continue;
      }
      if (terminal) {
        state.pendingKalshi = state.pendingKalshi.filter(
          (x) => x.orderId !== p.orderId,
        );
        emit(
          {
            type: "signal",
            symbol: p.ticker,
            side: p.kind === "entry" ? "buy" : "sell",
            qty: p.count,
            price: null,
            pnl: null,
            reason: `PAPER (Kalshi demo) · ${p.kind} order ${order.status} before filling — no position change (decision #${p.decisionId})`,
          },
          p.decisionId,
        );
        save();
      }
    }
  }

  /** Exit checks for open Kalshi positions: settlement, final hour, edge closed. */
  async function manageKalshi(): Promise<void> {
    if (!kalshi) return;
    for (const [ticker, pos] of Object.entries(state.kalshi)) {
      if (state.pendingKalshi.some((p) => p.ticker === ticker)) continue;
      const market = await kalshi.getMarket(ticker).catch(() => null);
      if (!market) continue;
      // Settlement: the venue finalized the market — book the result.
      if (market.result === "yes" || market.result === "no") {
        const payout = pos.side === market.result ? 1 : 0;
        const pnl = round2((payout - pos.entryPrice) * pos.count);
        addRealized("kalshi", pnl);
        delete state.kalshi[ticker];
        emit(
          {
            type: "close",
            symbol: ticker,
            side: "sell",
            qty: pos.count,
            price: payout,
            pnl,
            reason: `PAPER (Kalshi demo) · SETTLED ${market.result.toUpperCase()} — "${pos.title}" paid ${pct(payout)} on the ${pos.side.toUpperCase()} bought @ ${pct(pos.entryPrice)}; realized ${money(pnl)}`,
          },
          pos.decisionId,
        );
        save();
        continue;
      }
      const bid = pos.side === "yes" ? market.yesBid : market.noBid;
      if (bid <= 0) continue;
      const bidInAnchorTerms =
        pos.side === "yes" ? bid : 1 - bid;
      const anchorGap = Math.abs(bidInAnchorTerms - pos.anchor);
      const msToClose = Date.parse(market.closeTime) - now().getTime();
      // Carry positions have no mispricing edge to close, so the
      // edge-closed exit applies to mispricing entries only; the
      // settlement and final-hour exits above/below apply to both.
      let trigger: string | null = null;
      if (msToClose <= 3_600_000) {
        trigger = `final hour before close (${market.closeTime}) — exit at the bid rather than ride settlement variance`;
      } else if (pos.entryKind !== "carry" && anchorGap <= 0.01) {
        trigger = `edge closed — executable bid ${pct(bid)} is back within 1pt of the ${pct(pos.anchor)} anchor the position was bought against`;
      }
      if (trigger === null) continue;
      const decisionId = emit({
        type: "signal",
        symbol: ticker,
        side: "sell",
        qty: pos.count,
        price: round2(bid),
        pnl: null,
        reason: `PAPER (Kalshi demo) · EXIT — ${trigger} · Risk Gate: APPROVED (exit) · ${paramsSnapshot()}`,
      });
      const order = await kalshi.createOrder({
        ticker,
        side: pos.side,
        action: "sell",
        count: pos.count,
        price: bid,
      });
      state.pendingKalshi.push({
        orderId: order.id,
        ticker,
        kind: "exit",
        side: pos.side,
        count: pos.count,
        price: bid,
        decisionId,
        title: pos.title,
        anchor: pos.anchor,
        closeTime: pos.closeTime,
        trigger,
        entryPrice: pos.entryPrice,
      });
      save();
    }
  }

  /** The 30-minute prediction scan: mispricing edges first, then the carry trigger (Kalshi demo expression of her Polymarket rules). */
  async function scanKalshi(): Promise<void> {
    // Polymarket shadow bookkeeping: one explicit record per day that
    // the sleeve placed NO orders — there is no paper venue, and this
    // build does not pretend otherwise.
    if (state.shadowNoteDate !== etDate(now())) {
      state.shadowNoteDate = etDate(now());
      emit({
        type: "signal",
        symbol: null,
        side: null,
        qty: null,
        price: null,
        pnl: null,
        reason:
          `SHADOW · Polymarket sleeve bookkeeping — Polymarket offers no paper/testnet venue, so this sleeve places no orders and books no fills; ` +
          `her prediction-market paper trading runs on the Kalshi demo venue in this build · ${paramsSnapshot()}`,
      });
      save();
    }

    if (!kalshi) {
      if (!state.kalshiMissingNoted) {
        state.kalshiMissingNoted = true;
        emit({
          type: "signal",
          symbol: null,
          side: null,
          qty: null,
          price: null,
          pnl: null,
          reason:
            `PAPER · PREDICTION sleeve — NO TRADE — Kalshi demo keys not loaded (no KALSHI_API_KEY_ID / readable KALSHI_PRIVATE_KEY_PATH in the keys file or environment), ` +
            `so no demo orders can be placed. The crypto sleeve and the Polymarket shadow bookkeeping are unaffected · ${paramsSnapshot()}`,
        });
        save();
      }
      return;
    }

    let markets: KalshiMarket[];
    let fetchPages = 0;
    let fetchRateLimited = false;
    try {
      const fetched = await kalshi.getOpenMarkets(PREDICTION_MARKETS_FETCH);
      markets = rankKalshiMarkets(fetched.markets);
      fetchPages = fetched.pages;
      fetchRateLimited = fetched.rateLimited;
    } catch (err) {
      emit({
        type: "signal",
        symbol: null,
        side: null,
        qty: null,
        price: null,
        pnl: null,
        reason: `PAPER (Kalshi demo) · scan — NO TRADE — markets fetch failed: ${err instanceof Error ? err.message : String(err)} · ${paramsSnapshot()}`,
      });
      return;
    }
    const candidates = scanKalshiEdges(markets, now(), { edgeMinPoints: params.edgeMinPoints });
    let entered = 0;
    // PM14: per-scan summary — veto buckets, counted in both loops below
    // so the Decisions tab shows why a scan produced no entries instead
    // of silence.
    let vetoDailyCap = 0;
    let vetoMaxPositions = 0;
    let vetoSizing = 0;
    for (const cand of candidates) {
      const { market, side, price, anchor, edge } = cand;
      if (state.kalshi[market.ticker]) continue;
      if (state.pendingKalshi.some((p) => p.ticker === market.ticker)) continue;
      const openCount =
        Object.keys(state.kalshi).length +
        state.pendingKalshi.filter((p) => p.kind === "entry").length;
      const count = kalshiOrderSize(edge, price, sizingSleeveEquity("kalshi"), sizingEquity(), {
        kellyFraction: params.kellyFraction,
        kellyHaircut: params.kellyHaircut,
        maxPositionPct: params.predictionMaxPositionPct,
        exposureCapPct: params.exposureCapPct,
      });
      let verdict: string | null = null;
      let vetoKind: "daily-cap" | "max-positions" | "sizing" | null = null;
      if (dailyCapHit()) {
        verdict = `combined daily loss cap hit — realized ${money(realizedToday())} today vs cap ${money(-((params.maxDailyLossPct / 100) * state.startCapital))} (both sleeves, one cap)`;
        vetoKind = "daily-cap";
      } else if (openCount >= params.predictionMaxPositions) {
        verdict = `max prediction positions reached (${openCount}/${params.predictionMaxPositions})`;
        vetoKind = "max-positions";
      } else if (count < 1) {
        verdict = `quarter-Kelly (halved) sizing rounds below one contract at ${pct(price)} (edge ${Math.round(edge * 100)}pts, sleeve ${money(sleeveEquity("kalshi"))})`;
        vetoKind = "sizing";
      } else if (
        allocationCeilingVerdict(
          deployedCapital(),
          count * price,
          explicitAllocation,
          money,
        ) !== null
      ) {
        verdict = allocationCeilingVerdict(
          deployedCapital(),
          count * price,
          explicitAllocation,
          money,
        );
        vetoKind = "sizing";
      }
      const signalText =
        `"${market.title}" — last traded ${pct(anchor)}, ${side.toUpperCase()} offered @ ${pct(price)}: a ${Math.round(edge * 100)}pt edge vs the anchor ` +
        `(her threshold ${params.edgeMinPoints}pts); volume ${Math.round(market.volume).toLocaleString("en-US")}, closes ${market.closeTime}`;
      if (verdict !== null) {
        if (vetoKind === "daily-cap") vetoDailyCap += 1;
        else if (vetoKind === "max-positions") vetoMaxPositions += 1;
        else if (vetoKind === "sizing") vetoSizing += 1;
        emit({
          type: "signal",
          symbol: market.ticker,
          side: "buy",
          qty: Math.max(count, 0),
          price: round2(price),
          pnl: null,
          reason: `PAPER (Kalshi demo) · MISPRICING signal — ${signalText} · Risk Gate: REJECTED — ${verdict} · ${paramsSnapshot()}`,
        });
        continue;
      }
      const decisionId = emit({
        type: "signal",
        symbol: market.ticker,
        side: "buy",
        qty: count,
        price: round2(price),
        pnl: null,
        reason:
          `PAPER (Kalshi demo) · MISPRICING signal — ${signalText} · Risk Gate: APPROVED — Kelly ${params.kellyFraction}×${params.kellyHaircut} → ${count} contract(s) ≈ ${money(count * price)} ` +
          `(caps: ${params.predictionMaxPositionPct}% of book per position); positions ${openCount}/${params.predictionMaxPositions} · ${paramsSnapshot()} · order: limit buy at the offer`,
      });
      const order = await kalshi.createOrder({
        ticker: market.ticker,
        side,
        action: "buy",
        count,
        price,
      });
      state.pendingKalshi.push({
        orderId: order.id,
        ticker: market.ticker,
        kind: "entry",
        side,
        count,
        price,
        decisionId,
        title: market.title,
        anchor,
        entryKind: "mispricing",
        closeTime: market.closeTime,
        trigger: null,
        entryPrice: null,
      });
      entered += 1;
      save();
    }

    // Carry trigger (Keith, 2026-11-22; widened 2026-12-19):
    // near-certainty YES or NO in the 75–90¢ band. Runs after
    // mispricing — a market entered above is pending now, so the
    // held/pending skips keep her to one position per market across
    // both triggers and both sides.
    const carryCandidates = scanKalshiCarry(markets, now(), {
      carryPriceMin: params.carryPriceMin,
      carryPriceMax: params.carryPriceMax,
      carryMaxDaysToClose: params.carryMaxDaysToClose,
      carryMaxSpread: params.carryMaxSpread,
      carryMinVolume: params.carryMinVolume,
    });
    let carryEntered = 0;
    for (const cand of carryCandidates) {
      const { market, side, price } = cand;
      if (state.kalshi[market.ticker]) continue;
      if (state.pendingKalshi.some((p) => p.ticker === market.ticker)) continue;
      const openCount =
        Object.keys(state.kalshi).length +
        state.pendingKalshi.filter((p) => p.kind === "entry").length;
      const count = kalshiCarryOrderSize(price, sizingEquity(), params.predictionMaxPositionPct);
      let verdict: string | null = null;
      let vetoKind: "daily-cap" | "max-positions" | "sizing" | null = null;
      if (dailyCapHit()) {
        verdict = `combined daily loss cap hit — realized ${money(realizedToday())} today vs cap ${money(-((params.maxDailyLossPct / 100) * state.startCapital))} (both sleeves, one cap)`;
        vetoKind = "daily-cap";
      } else if (openCount >= params.predictionMaxPositions) {
        verdict = `max prediction positions reached (${openCount}/${params.predictionMaxPositions})`;
        vetoKind = "max-positions";
      } else if (count < 1) {
        verdict = `flat ${params.predictionMaxPositionPct}%-of-book cap sizing rounds below one contract at ${pct(price)} (book ${money(bookEquity())})`;
        vetoKind = "sizing";
      } else if (
        allocationCeilingVerdict(
          deployedCapital(),
          count * price,
          explicitAllocation,
          money,
        ) !== null
      ) {
        verdict = allocationCeilingVerdict(
          deployedCapital(),
          count * price,
          explicitAllocation,
          money,
        );
        vetoKind = "sizing";
      }
      const daysToClose =
        (Date.parse(market.closeTime) - now().getTime()) / 86_400_000;
      const sideSpread =
        side === "yes" ? market.yesAsk - market.yesBid : market.noAsk - market.noBid;
      const signalText =
        `"${market.title}" — ${side.toUpperCase()} offered @ ${pct(price)}, inside her carry band (${pct(params.carryPriceMin)}–${pct(params.carryPriceMax)}); ` +
        `book spread ${Math.round(sideSpread * 100)}pts ≤ ${Math.round(params.carryMaxSpread * 100)}pt cap (demo-calibrated), ` +
        `volume ${Math.round(market.volume).toLocaleString("en-US")} (floor ${params.carryMinVolume.toLocaleString("en-US")}), closes in ${daysToClose.toFixed(1)}d (window ${CARRY_MIN_HOURS_TO_CLOSE}h–${params.carryMaxDaysToClose}d)`;
      if (verdict !== null) {
        if (vetoKind === "daily-cap") vetoDailyCap += 1;
        else if (vetoKind === "max-positions") vetoMaxPositions += 1;
        else if (vetoKind === "sizing") vetoSizing += 1;
        emit({
          type: "signal",
          symbol: market.ticker,
          side: "buy",
          qty: Math.max(count, 0),
          price: round2(price),
          pnl: null,
          reason: `PAPER (Kalshi demo) · CARRY ${side.toUpperCase()} signal — ${signalText} · Risk Gate: REJECTED — ${verdict} · ${paramsSnapshot()}`,
        });
        continue;
      }
      const decisionId = emit({
        type: "signal",
        symbol: market.ticker,
        side: "buy",
        qty: count,
        price: round2(price),
        pnl: null,
        reason:
          `PAPER (Kalshi demo) · CARRY ${side.toUpperCase()} signal — ${signalText} · Risk Gate: APPROVED — flat per-position cap sizing (no model edge at band prices) → ${count} contract(s) ≈ ${money(count * price)} ` +
          `(caps: ${params.predictionMaxPositionPct}% of book per position); positions ${openCount}/${params.predictionMaxPositions} · ${paramsSnapshot()} · order: limit buy at the offer`,
      });
      const order = await kalshi.createOrder({
        ticker: market.ticker,
        side,
        action: "buy",
        count,
        price,
      });
      state.pendingKalshi.push({
        orderId: order.id,
        ticker: market.ticker,
        kind: "entry",
        side,
        count,
        price,
        decisionId,
        title: market.title,
        anchor: market.lastPrice ?? (side === "yes" ? price : 1 - price),
        entryKind: "carry",
        closeTime: market.closeTime,
        trigger: null,
        entryPrice: null,
      });
      carryEntered += 1;
      save();
    }
    // PM14: one summary record per scan, so a quiet scan is visible in
    // the Decisions tab instead of silence — markets fetched, candidates
    // found, entries made, vetoes by reason. (The fetch-failure path
    // above returns early with its own record, so no summary lands
    // when the fetch itself failed.)
    emit({
      type: "signal",
      symbol: null,
      side: null,
      qty: null,
      price: null,
      pnl: null,
      reason:
        `PAPER (Kalshi demo) · SCAN summary — fetched ${markets.length} non-combo markets across ${fetchPages} page(s)${fetchRateLimited ? (markets.length > 0 ? " (rate-limited 429 — partial fetch used)" : " (rate-limited 429 — scan skipped)") : ""}; edge candidates ${candidates.length}, carry candidates ${carryCandidates.length}; ` +
        `entries: ${entered} mispricing + ${carryEntered} carry; vetoes: daily-cap ${vetoDailyCap}, max-positions ${vetoMaxPositions}, sizing ${vetoSizing}`,
    });
    console.log(
      `[polycrypt] ${bot.name}: Kalshi scan complete (PAPER) — ${markets.length} non-combo markets fetched across ${fetchPages} page(s)${fetchRateLimited ? " (rate-limited)" : ""}, ${candidates.length} edge candidates, ${entered} entries submitted; ${carryCandidates.length} carry candidates, ${carryEntered} carry entries submitted; prediction positions ${Object.keys(state.kalshi).length}/${params.predictionMaxPositions}; kalshi sleeve ${money(sleeveEquity("kalshi"))}`,
    );
  }

  // ---------------------------------------------------------------- control

  async function cancelOpenOrders(): Promise<void> {
    if (alpaca) {
      const open = await alpaca.getOpenOrders().catch(() => [] as AlpacaOrder[]);
      for (const p of [...state.pendingCrypto]) {
        if ((p.venue ?? "alpaca") !== "alpaca") continue;
        if (open.some((o) => o.id === p.orderId)) {
          await alpaca.cancelOrder(p.orderId).catch(() => undefined);
          console.log(`[polycrypt] ${bot.name}: cancelled open crypto order ${p.orderId} (${p.pair})`);
        }
      }
    }
    if (coinbase) {
      for (const p of [...state.pendingCrypto]) {
        if (p.venue !== "coinbase") continue;
        await coinbase.cancelOrder(p.orderId).catch(() => undefined);
        console.log(`[polycrypt] ${bot.name}: cancelled open Coinbase order ${p.orderId} (${p.pair})`);
      }
    }
    state.pendingCrypto = [];
    if (kalshi) {
      for (const p of [...state.pendingKalshi]) {
        await kalshi.cancelOrder(p.orderId).catch(() => undefined);
        console.log(`[polycrypt] ${bot.name}: cancelled open Kalshi order ${p.orderId} (${p.ticker})`);
      }
    }
    state.pendingKalshi = [];
  }

  async function handleLiquidations(): Promise<void> {
    for (const req of control.drainLiquidations()) {
      if (req.codename !== bot.codename) continue;
      const closed: {
        codename: string;
        symbol: string;
        qty: number | null;
        price: number | null;
        pnl: number | null;
      }[] = [];
      const failed: { codename: string; symbol: string; reason: string }[] = [];
      try {
        await cancelOpenOrders();
        for (const [pair, pos] of Object.entries(state.crypto)) {
          const venue = pos.venue ?? (cryptoLive ? "coinbase" : "alpaca");
          if (venue === "coinbase" ? !coinbase : !alpaca) {
            failed.push({
              codename: bot.codename,
              symbol: pair,
              reason: `${venue === "coinbase" ? "Coinbase" : "Alpaca"} client unavailable — position left open and reported, never dropped`,
            });
            continue;
          }
          try {
            let price = pos.entryPrice;
            try {
              price = await cryptoLatestPrice(pair);
            } catch {
              /* report at entry */
            }
            // Tracked quantity only — never the full account balance.
            const orderId =
              venue === "coinbase"
                ? (await coinbase!.marketSellQty(coinbaseProductId(pair), pos.qty, `${pos.decisionId}-liquidate`)).id
                : (await alpaca!.createOrder({
                    symbol: pair,
                    qty: pos.qty,
                    side: "sell",
                    type: "market",
                    timeInForce: "gtc",
                  })).id;
            state.pendingCrypto.push({
              orderId,
              pair,
              kind: "exit",
              qty: pos.qty,
              decisionId: pos.decisionId,
              entryAtr: pos.entryAtr,
              trigger: "KILL + LIQUIDATE",
              entryPrice: pos.entryPrice,
              venue,
              entryKind: pos.entryKind,
            });
            closed.push({
              codename: bot.codename,
              symbol: pair,
              qty: pos.qty,
              price: round2(price),
              pnl: round2((price - pos.entryPrice) * pos.qty),
            });
          } catch (err) {
            failed.push({
              codename: bot.codename,
              symbol: pair,
              reason: `crypto sell failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
        for (const [ticker, pos] of Object.entries(state.kalshi)) {
          if (!kalshi) {
            failed.push({
              codename: bot.codename,
              symbol: ticker,
              reason: "Kalshi client unavailable — position left open and reported, never dropped",
            });
            continue;
          }
          try {
            const market = await kalshi.getMarket(ticker);
            const bid = market
              ? pos.side === "yes"
                ? market.yesBid
                : market.noBid
              : 0;
            if (!market || bid <= 0) {
              failed.push({
                codename: bot.codename,
                symbol: ticker,
                reason: "no executable bid on Kalshi demo — position left open and reported, never dropped",
              });
              continue;
            }
            const order = await kalshi.createOrder({
              ticker,
              side: pos.side,
              action: "sell",
              count: pos.count,
              price: bid,
            });
            state.pendingKalshi.push({
              orderId: order.id,
              ticker,
              kind: "exit",
              side: pos.side,
              count: pos.count,
              price: bid,
              decisionId: pos.decisionId,
              title: pos.title,
              anchor: pos.anchor,
              closeTime: pos.closeTime,
              trigger: "KILL + LIQUIDATE",
              entryPrice: pos.entryPrice,
            });
            closed.push({
              codename: bot.codename,
              symbol: ticker,
              qty: pos.count,
              price: round2(bid),
              pnl: round2((bid - pos.entryPrice) * pos.count),
            });
          } catch (err) {
            failed.push({
              codename: bot.codename,
              symbol: ticker,
              reason: `Kalshi exit failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
        save();
      } catch (err) {
        failed.push({
          codename: bot.codename,
          symbol: "(all)",
          reason: `liquidation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      await control.reportLiquidation(req.id, bot.codename, closed, failed);
      console.log(
        `[polycrypt] ${bot.name}: KILL + LIQUIDATE executed — ${closed.length} exit orders submitted, ${failed.length} failures`,
      );
    }
  }

  /** Boot reconcile — STATE-ONLY for the crypto sleeve (the Phase 4 rule). */
  async function reconcile(): Promise<void> {
    if (coinbase) {
      // Shared-account safety: balances include crypto the User
      // holds personally. Foreign holdings are logged, never
      // adopted; tracked positions are never dropped on a balance
      // read (the balance cannot prove which units are the bot's).
      const balances = await coinbase.getBalances().catch(() => []);
      for (const pair of CRYPTO_PAIRS) {
        const currency = pair.split("/")[0]!;
        const bal = balances.find((b) => b.currency === currency);
        const held = (bal?.available ?? 0) + (bal?.hold ?? 0);
        const tracked = state.crypto[pair];
        if (held > 0 && !tracked) {
          console.log(
            `[polycrypt] ${bot.name}: foreign Coinbase balance ignored at boot — ${held} × ${currency} is held on the shared account but is not in PolyCrypt9000's state (state-only reconcile; never adopted, never sold)`,
          );
        } else if (tracked && held < tracked.qty) {
          console.warn(
            `[polycrypt] ${bot.name}: tracked ${pair} qty ${tracked.qty} exceeds Coinbase balance ${held} — keeping the tracked position and reporting, never silently dropping`,
          );
        }
      }
      save();
      return;
    }
    if (!alpaca) return;
    const positions = await alpaca.getPositions();
    for (const pos of positions) {
      const pair = CRYPTO_PAIRS.find(
        (p) => brokerCryptoSymbol(p) === pos.symbol || p === pos.symbol,
      );
      if (!pair) continue;
      if (!state.crypto[pair]) {
        console.log(
          `[polycrypt] ${bot.name}: foreign crypto position ignored at boot — ${pos.qty} × ${pos.symbol} is held on the shared account but is not in PolyCrypt9000's state (state-only reconcile; never adopted)`,
        );
      }
    }
    for (const pair of Object.keys(state.crypto)) {
      const held = positions.some(
        (p) => brokerCryptoSymbol(pair) === p.symbol || pair === p.symbol,
      );
      if (!held && !state.pendingCrypto.some((p) => p.pair === pair)) {
        console.log(
          `[polycrypt] ${bot.name}: ${pair} in state but not at broker — dropping from tracking`,
        );
        delete state.crypto[pair];
      }
    }
    save();
  }

  async function onHalt(): Promise<void> {
    await cancelOpenOrders();
    save();
    console.log(
      `[polycrypt] ${bot.name}: HALTED — open orders cancelled on both venues, no order flow until resumed`,
    );
  }

  async function tick(): Promise<void> {
    if (tickBusy) return;
    tickBusy = true;
    try {
      // Reset All Data (v22): checked first, before liquidations and
      // polls, so nothing from either sleeve's old book can act or
      // report into the fresh history. Idempotent per reset id.
      // Broker caveat: this wipes the APP book only — positions open
      // at Alpaca/Kalshi are NOT closed; they become untracked
      // ("foreign") and the state-only reconcile ignores them.
      const pendingReset = control.pendingReset?.();
      if (pendingReset && pendingReset.id !== lastResetId) {
        lastResetId = pendingReset.id;
        await cancelOpenOrders().catch(() => {});
        state = freshState();
        haltCancelHandled = false;
        booted = false;
        save();
        control.noteResetApplied?.(pendingReset.id, bot.codename);
        console.log(
          `[polycrypt] ${bot.name}: DATA RESET applied — book wiped back to the ${money(seedCapital)} allocation start; app positions erased (venue-side positions untouched, now untracked)`,
        );
        return;
      }

      await handleLiquidations();
      await pollCryptoPending();
      await pollKalshiPending();

      if (control.isHalted(bot.codename)) {
        if (!haltCancelHandled) {
          haltCancelHandled = true;
          await onHalt();
        }
        return;
      }
      haltCancelHandled = false;

      if (!booted) {
        booted = true;
        await reconcile();
      }

      await manageCrypto();
      await manageKalshi();

      // Crypto evaluates once per completed timeframe bar, 24/7
      // (her markets never sleep; paper preset daily).
      // v50 stamp-then-run latches (see guard.ts): a throw mid-pass
      // must not re-fire the pass and its orders next tick. No
      // market-hours or same-day duplicate guard here — crypto and
      // Kalshi trade 24/7 and entries are already refused while a
      // position or pending order in the symbol exists.
      const hk = cryptoBarKey(now().getTime(), mrParams.timeframe);
      if (state.lastCryptoHour !== hk) {
        state.lastCryptoHour = hk;
        save();
        await evaluateCrypto();
      }
      // Prediction scan every 30 minutes, 24/7.
      const sk = scanKey(now());
      if (state.lastKalshiScanKey !== sk) {
        state.lastKalshiScanKey = sk;
        save();
        await scanKalshi();
      }
    } catch (err) {
      console.error(
        `[polycrypt] ${bot.name}: tick failed (will retry):`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      tickBusy = false;
    }
  }

  console.log(
    `[polycrypt] ${bot.name}: runner started — crypto sleeve ${coinbase ? `Coinbase LIVE spot (Snapback-style ${mrParams.timeframe} mean reversion, ${mrParams.entryMode})` : alpaca ? "Alpaca paper" : "UNAVAILABLE (no Alpaca keys)"}, ` +
      `prediction sleeve ${kalshi ? "Kalshi demo" : "UNAVAILABLE (no Kalshi demo keys)"}, Polymarket sleeve SHADOW; ` +
      `book ${money(bookEquity())} (crypto ${money(sleeveEquity("crypto"))} / prediction ${money(sleeveEquity("kalshi"))})`,
  );
  void tick();
  setInterval(() => void tick(), tickMs);
}
