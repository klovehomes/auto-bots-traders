import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { readBotParams, type BotConfig, type FleetEvent } from "@fleet/shared";
import type {
  AlpacaClientLike,
  AlpacaOrder,
  AlpacaPosition,
} from "./alpaca.js";
import type { ControlClient, PendingLiquidation } from "./control.js";
import { priorHigh, rsiWilder, sma, type DailyBar } from "./indicators.js";
import {
  allocationCeilingVerdict,
  allocationSizingEquity,
  explicitAllocationUsd,
} from "./allocation.js";
import {
  ANTI_STALL_MIN_MCAP_B,
  readLatestScan,
  sessionsSinceTrade,
} from "./scan.js";
import {
  duplicateEntryVerdict,
  recordPlacedOrder,
  type OrderLedger,
} from "./guard.js";

/**
 * PHASE 1 — Trendia on the Alpaca PAPER account with real market data.
 *
 * Scope (per PLAN.md Phase 1): exactly one strategy plugin —
 * `momentum_trend` (Trendia) — runs end-to-end on real data:
 *
 * - Daily bars from Alpaca → Trendia's .md rules, computed exactly as
 *   written: trend filter (price > 200DMA, 50DMA > 200DMA), entry on a
 *   20-day high breakout with RSI(14) in 55–80, and ONE exit (v35,
 *   Keith 2026-11-19 — hold positions longer): sell when the daily
 *   close falls more than 4% below the 50DMA (close < 50DMA × 0.96),
 *   evaluated on completed daily closes in the daily evaluation. The
 *   pre-v35 exits — a 7% hard stop loss and an 8% trailing stop,
 *   checked intraday on live prices — are GONE, as is the old
 *   close-below-the-50DMA exit this rule replaces. SPY losing its own
 *   uptrend blocks new entries ("cash is a position" — her philosophy).
 * - v41 anti-stall (Keith, 2026-12-10): if she has not executed a
 *   trade on any stock in 5 trading days, she buys the top 2 movers
 *   by Day % from the latest close-based $200B four-category scan
 *   (scan.ts reads the daily JSON the scan service writes), each up
 *   to 20% of book, at market open. The stall-buy overrides the SPY
 *   regime gate; every other Risk Gate check still applies, and a
 *   stall-buy (or its rejection) is logged as a decision noting the
 *   inactivity trigger and the scan run it came from.
 * - Every entry/exit decision is written as a full decision record on the
 *   event stream: trigger text, indicator values at signal time, a
 *   snapshot of the params in force, and the Risk Gate verdict. Gate-
 *   rejected entries are logged as decisions with no trade. Routine
 *   no-signal symbols are counted in the engine log, not logged.
 * - The Risk Gate enforces the .md risk block BEFORE any order: max
 *   position %, max positions, the daily loss cap, and the kill switch
 *   (halted = no order flow; pending orders cancelled; kill+liquidate
 *   closes this bot's positions and reports honestly).
 * - Money: Trendia trades a virtual book inside the shared account.
 *   The book is the User's per-bot allocation_usd when set (v49 —
 *   Trendia is capped at $1,000 for live Schwab trading), else the
 *   historical $10,000 paper allocation ($5,000 originally, doubled
 *   fleet-wide 2026-11-03). Sizing and the loss cap are computed
 *   against the book, never the account balance. See allocation.ts
 *   for the exact change semantics.
 * - Schedule per the .md: evaluate on completed daily bars, entries fill
 *   at the next market open (time_in_force "opg").
 *
 * Durable state (entries, pending orders, realized PnL, decision
 * counter) persists to PAPER_STATE_PATH so restarts reconcile against
 * the broker instead of forgetting open positions. State files written
 * before v35 carry a per-entry `peak` field (the removed trailing
 * stop's high-water mark); it is ignored on load and dropped the next
 * time the entry is written.
 */

/**
 * Declared starting capital for Trendia's virtual book (Keith,
 * 2026-11-03: fleet-wide doubling, $5,000 → $10,000). Persisted in
 * state as startCapital; see the boot re-seed below.
 */
const STARTING_CAPITAL = 10000;
/** The only starting capital before 2026-11-03 — reads pre-doubling state files. */
const LEGACY_STARTING_CAPITAL = 5000;
/** Tick cadence; overridable for tests (PAPER_TICK_MS). */
const TICK_MS = Number(process.env.PAPER_TICK_MS ?? 30_000) || 30_000;
const BARS_LOOKBACK_DAYS = 420;

/* Anti-stall inactivity/top-N are user params (v45) — see params. */
/** A scan older than this many completed sessions is stale: no trade. */
const ANTI_STALL_MAX_SCAN_AGE_SESSIONS = 5;
/** Where the daily scan JSONs land; overridable (TRENDIA_SCAN_DIR). */
const DEFAULT_SCAN_DIR = "data/scan-mcap200";

export interface PaperControl {
  isHalted: (codename: string) => boolean;
  drainLiquidations: () => PendingLiquidation[];
  reportLiquidation: ControlClient["reportLiquidation"];
  /**
   * Reset All Data (v22). Optional so control doubles written before
   * v22 (older harnesses) still satisfy the interface; production
   * wiring (createControlRouter below) always provides both. A runner
   * peeks pendingReset() each tick and, on a new id, cancels its own
   * open orders, swaps in a fresh boot state, and notes application.
   */
  pendingReset?: ControlClient["pendingReset"];
  noteResetApplied?: ControlClient["noteResetApplied"];
}

interface TrackedEntry {
  qty: number;
  entryPrice: number;
  decisionId: string;
}

interface PendingEntry {
  orderId: string;
  symbol: string;
  qty: number;
  estCost: number;
  decisionId: string;
  reason: string;
}

interface PendingExit {
  orderId: string;
  symbol: string;
  qty: number;
  entryPrice: number;
  decisionId: string;
  trigger: string;
}

interface PaperState {
  /** Declared starting capital this book was seeded with (re-seed rule). */
  startCapital: number;
  realizedTotal: number;
  realizedByDay: Record<string, number>;
  entries: Record<string, TrackedEntry>;
  pendingEntries: PendingEntry[];
  pendingExits: PendingExit[];
  lastEvalDate: string | null;
  /** v50 duplicate-entry ledger: "<symbol>|<side>" → ET date placed. */
  orderLedger: OrderLedger;
  decisionCounter: number;
  /**
   * ET date of the last EXECUTED trade (entry or exit fill), or null
   * if she has never traded. Drives the v41 anti-stall timer:
   * sessions are counted off completed SPY bar dates, so weekends
   * and holidays never count. A null means stalled by definition.
   */
  lastTradeDate: string | null;
}

interface TrendiaParams {
  /** Per-bot dollar allocation (v49); schema default $10,000. */
  allocationUsd: number;
  breakoutDays: number;
  rsiPeriod: number;
  rsiMin: number;
  rsiMax: number;
  antiStallDays: number;
  antiStallTopN: number;
  maxPositionPct: number;
  /** Minimum purchase size per position (Keith, 2026-11-14); qty is sized up to reach it. */
  minNotional: number;
  maxPositions: number;
  /** v35 sole exit: sell on a daily close more than this % below the 50DMA. */
  exitBelow50dmaPct: number;
  maxDailyLossPct: number;
  universe: string[];
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const money = (n: number): string =>
  `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;


function etDate(d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
  }).format(d);
}

function etMinutes(d: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Bars whose session is complete: drop today's bar before 16:05 ET. */
function completedBars(bars: DailyBar[]): DailyBar[] {
  const today = etDate();
  const afterClose = etMinutes() >= 16 * 60 + 5;
  return bars.filter((b) => b.date < today || (b.date === today && afterClose));
}

export function startPaperTrader(
  bot: BotConfig,
  client: AlpacaClientLike,
  post: (event: FleetEvent) => Promise<void>,
  control: PaperControl,
): void {
  // v45: every adjustable param comes from the shared schema
  // (@fleet/shared params) — bot-file value when valid, else default.
  const p = readBotParams(bot);
  const params: TrendiaParams = {
    allocationUsd: Number(p.allocation_usd),
    breakoutDays: Number(p.breakout_days),
    rsiPeriod: Number(p.rsi_period),
    rsiMin: Number(p.rsi_min),
    rsiMax: Number(p.rsi_max),
    antiStallDays: Number(p.anti_stall_days),
    antiStallTopN: Number(p.anti_stall_top_n),
    maxPositionPct: Number(p.max_position_pct),
    minNotional: Number(p.min_notional),
    maxPositions: Number(p.max_positions),
    exitBelow50dmaPct: Number(p.exit_below_50dma_pct),
    maxDailyLossPct: Number(p.max_daily_loss_pct),
    universe: Array.isArray(bot.universe)
      ? bot.universe.filter((v): v is string => typeof v === "string")
      : [],
  };
  const statePath =
    process.env.PAPER_STATE_PATH ?? "data/paper-trendia-state.json";
  /**
   * v41 anti-stall: read once at boot, like PAPER_STATE_PATH — the
   * scan dir is runner config, not per-evaluation state, and reading
   * it here keeps concurrent runners (harness) from seeing each
   * other's value. In compose this is /data/scan-mcap200 on the
   * shared fleet-data volume; locally it defaults to data/scan-mcap200.
   */
  const scanDir = process.env.TRENDIA_SCAN_DIR ?? DEFAULT_SCAN_DIR;

  // v49 allocation: an explicit allocation_usd in the bot file is
  // authoritative for the book size; absent, the historical
  // $10,000 seed and legacy re-seed rule apply unchanged.
  const explicitAllocation = explicitAllocationUsd(bot);
  const seedCapital = explicitAllocation ?? STARTING_CAPITAL;

  const freshState = (): PaperState => ({
    startCapital: seedCapital,
    realizedTotal: 0,
    realizedByDay: {},
    entries: {},
    pendingEntries: [],
    pendingExits: [],
    lastEvalDate: null,
    orderLedger: {},
    decisionCounter: 0,
    lastTradeDate: null,
  });

  let state: PaperState = freshState();
  let persistedRaw: Partial<PaperState> | null = null;
  try {
    if (existsSync(statePath)) {
      persistedRaw = JSON.parse(readFileSync(statePath, "utf8")) as PaperState;
      state = { ...freshState(), ...persistedRaw };
      // State files written before the startCapital field existed were
      // seeded at the legacy $5,000 — say so explicitly, or the merge
      // above would silently dress an old book in the new capital.
      if (typeof persistedRaw.startCapital !== "number") {
        state.startCapital = LEGACY_STARTING_CAPITAL;
      }
      console.log(`[paper] ${bot.name}: restored state from ${statePath}`);
    }
  } catch (err) {
    console.warn(`[paper] ${bot.name}: state file unreadable, starting fresh:`, err instanceof Error ? err.message : err);
  }

  const save = (): void => {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2));
      renameSync(`${statePath}.tmp`, statePath);
    } catch (err) {
      console.warn(`[paper] ${bot.name}: state save failed:`, err instanceof Error ? err.message : err);
    }
  };

  // ---- Boot re-seed (Keith, 2026-11-03) --------------------------------
  // If the declared starting capital changed since this book was
  // seeded, an UNTOUCHED book (equity exactly at the old start — i.e.
  // zero realized PnL — with no filled positions tracked and no
  // pending exits) re-seeds to the new capital and logs it. A touched
  // book keeps its original start and logs the skip: resizing a book
  // with a track record would rewrite its percentages. Pending
  // unfilled entry orders do not block a re-seed and are left alone.
  if (
    explicitAllocation !== null &&
    persistedRaw !== null &&
    state.startCapital !== explicitAllocation
  ) {
    // Allocation change on an existing (possibly live) book: the
    // book base moves to the allocation, realized PnL / positions /
    // pending orders are preserved untouched. If deployed capital
    // now exceeds the allocation, the gate blocks new entries
    // until exits bring it back under — nothing is force-sold.
    const from = state.startCapital;
    state.startCapital = explicitAllocation;
    console.log(
      `[paper] ${bot.name}: allocation applied ${money(from)} → ${money(explicitAllocation)} (book base resized; realized ${money(state.realizedTotal)}, ${Object.keys(state.entries).length} open position(s) and pending orders preserved)`,
    );
    save();
  } else if (
    explicitAllocation === null &&
    persistedRaw !== null &&
    state.startCapital !== STARTING_CAPITAL
  ) {
    const untouched =
      state.realizedTotal === 0 &&
      Object.values(state.realizedByDay).every((v) => v === 0) &&
      Object.keys(state.entries).length === 0 &&
      state.pendingExits.length === 0;
    if (untouched) {
      const from = state.startCapital;
      state.startCapital = STARTING_CAPITAL;
      console.log(
        `[paper] ${bot.name}: book re-seeded ${money(from)} → ${money(STARTING_CAPITAL)} (starting capital changed; book was untouched)`,
      );
    } else {
      console.log(
        `[paper] ${bot.name}: starting capital changed ${money(state.startCapital)} → ${money(STARTING_CAPITAL)} but the book is not untouched (realized ${money(state.realizedTotal)}, ${Object.keys(state.entries).length} open position(s), ${state.pendingExits.length} pending exit(s)) — resize skipped, book keeps its ${money(state.startCapital)} start`,
      );
    }
    save();
  }

  const bookEquity = (): number => state.startCapital + state.realizedTotal;
  /** %-of-book sizing base: capped at an explicit allocation (v49). */
  const sizingEquity = (): number =>
    allocationSizingEquity(bookEquity(), explicitAllocation);
  const realizedToday = (): number => state.realizedByDay[etDate()] ?? 0;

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
      ts: partial.ts ?? new Date().toISOString(),
    };
    console.log(
      `[paper] ${event.bot} ${event.type} ${event.symbol ?? ""} ${event.side ?? ""} ` +
        `qty=${event.qty ?? "-"} @ ${event.price ?? "-"} ` +
        `${event.pnl !== null ? `pnl=${event.pnl.toFixed(2)} ` : ""}— ${event.reason}`,
    );
    void post(event);
    return id;
  };

  const paramsSnapshot = (): string =>
    `params snapshot: allocation ${money(params.allocationUsd)}, max_position_pct ${params.maxPositionPct}, min_notional ${money(params.minNotional)}, max_positions ${params.maxPositions}, ` +
    `exit_rule: sell only on a daily close more than ${params.exitBelow50dmaPct}% below the 50DMA (close < 50DMA × ${(1 - params.exitBelow50dmaPct / 100).toFixed(2)}), daily_loss_cap ${params.maxDailyLossPct}%, ` +
    `anti_stall: if no executed trade in ${params.antiStallDays} trading days, buy the top ${params.antiStallTopN} movers of the latest $${ANTI_STALL_MIN_MCAP_B}B four-category scan, each up to ${params.maxPositionPct}% of book — the stall-buy overrides the SPY-regime gate`;

  let haltCancelHandled = false;
  let booted = false;
  /** The last Reset All Data id this runner applied (v22 idempotency). */
  let lastResetId: string | null = null;

  /**
   * Cancel this bot's OWN open broker orders (kill switch: pending
   * orders die). Phase 4 (2026-11-04): scoped to the order IDs in her
   * own state — the account is shared with Snapback now, and the old
   * cancel-by-universe sweep could have cancelled Snapback's resting
   * orders on the overlapping symbols (SPY/QQQ/AAPL/MSFT/AMD).
   */
  async function cancelOpenOrders(): Promise<void> {
    const ids = [
      ...state.pendingEntries.map((p) => p.orderId),
      ...state.pendingExits.map((p) => p.orderId),
    ];
    const open = await client.getOpenOrders().catch(() => [] as AlpacaOrder[]);
    for (const id of ids) {
      const order = open.find((o) => o.id === id);
      if (!order) continue;
      try {
        await client.cancelOrder(id);
        console.log(`[paper] ${bot.name}: cancelled open order ${id} (${order.symbol})`);
      } catch (err) {
        console.warn(
          `[paper] ${bot.name}: cancel of order ${id} failed:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  /** Poll pending entry/exit orders; turn fills into stream events. */
  async function pollPending(): Promise<void> {
    for (const p of [...state.pendingEntries]) {
      const order = await client.getOrder(p.orderId);
      if (order.status === "filled" && order.filledAvgPrice !== null) {
        state.entries[p.symbol] = {
          qty: order.filledQty,
          entryPrice: order.filledAvgPrice,
          decisionId: p.decisionId,
        };
        state.pendingEntries = state.pendingEntries.filter((x) => x.orderId !== p.orderId);
        // v41 anti-stall timer: an executed entry is a trade.
        state.lastTradeDate = etDate();
        emit(
          {
            type: "open", symbol: p.symbol, side: "buy", qty: order.filledQty,
            price: round2(order.filledAvgPrice), pnl: null,
            ts: order.filledAt ?? undefined,
            reason: `PAPER · entry filled at market open @ ${money(order.filledAvgPrice)} — ${p.reason}`,
          },
          p.decisionId,
        );
        save();
      } else if (["canceled", "cancelled", "expired", "rejected"].includes(order.status)) {
        state.pendingEntries = state.pendingEntries.filter((x) => x.orderId !== p.orderId);
        emit(
          {
            type: "signal", symbol: p.symbol, side: "buy", qty: p.qty, price: null, pnl: null,
            reason: `PAPER · entry order ${order.status} before filling — no position taken (decision #${p.decisionId})`,
          },
          p.decisionId,
        );
        save();
      }
    }
    for (const p of [...state.pendingExits]) {
      const order = await client.getOrder(p.orderId);
      if (order.status === "filled" && order.filledAvgPrice !== null) {
        const pnl = round2((order.filledAvgPrice - p.entryPrice) * p.qty);
        state.realizedTotal = round2(state.realizedTotal + pnl);
        const day = etDate();
        state.realizedByDay[day] = round2((state.realizedByDay[day] ?? 0) + pnl);
        // v41 anti-stall timer: an executed exit is a trade too.
        state.lastTradeDate = day;
        delete state.entries[p.symbol];
        state.pendingExits = state.pendingExits.filter((x) => x.orderId !== p.orderId);
        emit(
          {
            type: "close", symbol: p.symbol, side: "sell", qty: p.qty,
            price: round2(order.filledAvgPrice), pnl,
            ts: order.filledAt ?? undefined,
            reason: `PAPER · exit filled @ ${money(order.filledAvgPrice)} — ${p.trigger}`,
          },
          p.decisionId,
        );
        save();
      } else if (["canceled", "cancelled", "expired", "rejected"].includes(order.status)) {
        state.pendingExits = state.pendingExits.filter((x) => x.orderId !== p.orderId);
        console.warn(`[paper] ${bot.name}: exit order for ${p.symbol} ended ${order.status}; position remains open and will re-trigger`);
        save();
      }
    }
  }

  /** Submit an exit for a held symbol and track it to its fill. */
  async function submitExit(
    symbol: string,
    trigger: string,
    decisionReason: string,
    currentPrice: number,
  ): Promise<string> {
    const entry = state.entries[symbol];
    if (!entry) return "";
    // v50: never stack a second exit order on a symbol whose exit is
    // already working (the 2026-12-30 re-fire sold the same names
    // every pass). A canceled/rejected exit leaves pendingExits via
    // pollPending, so a legitimate re-trigger is never blocked.
    if (state.pendingExits.some((p) => p.symbol === symbol)) {
      console.warn(
        `[paper] ${bot.name}: exit for ${symbol} skipped — an exit order is already pending (${trigger})`,
      );
      return "";
    }
    const decisionId = emit({
      type: "signal", symbol, side: "sell", qty: entry.qty,
      price: round2(currentPrice), pnl: null, reason: decisionReason,
    });
    const order = await client.closePosition(symbol);
    recordPlacedOrder(state.orderLedger, symbol, "sell", etDate());
    state.pendingExits.push({
      orderId: order.id, symbol, qty: entry.qty,
      entryPrice: entry.entryPrice, decisionId, trigger,
    });
    save();
    return decisionId;
  }

  /**
   * Size one entry at `lastClose`: max_position_pct of the book,
   * floored by the minimum purchase. Shared by normal entries and
   * the v41 anti-stall buys so the two paths can never drift apart.
   */
  function sizeEntry(lastClose: number): { qty: number; estCost: number } {
    const target = sizingEquity() * (params.maxPositionPct / 100);
    let qty = Math.floor(target / lastClose);
    let estCost = qty * lastClose;
    // Minimum purchase (Keith, 2026-11-14): no position smaller than
    // $95 notional. The 20% sizing already lands near $2,000 on a
    // $10,000 book, so this only ever binds for a very high-priced
    // name — but the floor is enforced, not assumed.
    if (qty >= 1 && estCost < params.minNotional) {
      qty = Math.ceil(params.minNotional / lastClose);
      estCost = qty * lastClose;
    }
    return { qty, estCost };
  }

  /**
   * The Risk Gate for a new buy, shared by normal entries and the
   * v41 anti-stall buys. `regimeVerdict` is the SPY-regime rejection
   * (or null when the regime is fine) — the stall-buy passes null:
   * it OVERRIDES the SPY gate (Keith, 2026-12-10). Every other
   * check — daily loss cap, max positions, one-share-affordability,
   * book fully committed — still applies to stall-buys.
   */
  function gateEntry(
    symbol: string,
    lastClose: number,
    regimeVerdict: string | null,
  ): { qty: number; estCost: number; verdict: string | null } {
    const { qty, estCost } = sizeEntry(lastClose);
    const openCount =
      Object.keys(state.entries).length + state.pendingEntries.length;
    const dailyCapHit =
      realizedToday() <= -((params.maxDailyLossPct / 100) * state.startCapital);
    const committed =
      Object.values(state.entries).reduce(
        (sum, e) => sum + e.entryPrice * e.qty,
        0,
      ) + state.pendingEntries.reduce((sum, p) => sum + p.estCost, 0);
    const target = sizingEquity() * (params.maxPositionPct / 100);
    const ceilingVerdict = allocationCeilingVerdict(
      committed,
      estCost,
      explicitAllocation,
      money,
    );
    let verdict: string | null = null;
    // v50 duplicate-entry guard: one buy order per symbol per ET
    // date, however many times an evaluation pass runs.
    const duplicateVerdict = duplicateEntryVerdict(
      state.orderLedger,
      symbol,
      "buy",
      etDate(),
    );
    if (duplicateVerdict !== null) {
      verdict = duplicateVerdict;
    } else if (regimeVerdict !== null) {
      verdict = regimeVerdict;
    } else if (dailyCapHit) {
      verdict = `daily loss cap hit — realized ${money(realizedToday())} today vs cap ${money(-((params.maxDailyLossPct / 100) * state.startCapital))}`;
    } else if (openCount >= params.maxPositions) {
      verdict = `max positions reached (${openCount}/${params.maxPositions})`;
    } else if (qty < 1) {
      verdict = `one share (${money(lastClose)}) exceeds the ${params.maxPositionPct}% position cap (${money(target)})`;
    } else if (ceilingVerdict !== null) {
      verdict = ceilingVerdict;
    } else if (committed + estCost > bookEquity()) {
      verdict = `the ${money(state.startCapital)} book is fully committed (${money(committed)} open + ${money(estCost)} new > ${money(bookEquity())})`;
    }
    return { qty, estCost, verdict };
  }

  /** The daily signal evaluation on completed bars. */
  async function evaluate(): Promise<void> {
    const startISO = new Date(Date.now() - BARS_LOOKBACK_DAYS * 86_400_000).toISOString();
    const barsBySymbol = new Map<string, DailyBar[]>();
    // v41: exits must be evaluated for tracked entries even when the
    // symbol is not in her .md universe — a stall-buy can put her in
    // a scan name (e.g. GE) her universe never listed, and it still
    // needs its 50DMA exit. Entries stay universe-only (guard below).
    const evalSymbols = [...new Set([...params.universe, ...Object.keys(state.entries)])];
    for (const symbol of [...evalSymbols, "SPY"]) {
      barsBySymbol.set(symbol, completedBars(await client.getDailyBars(symbol, startISO)));
    }
    const spyBars = barsBySymbol.get("SPY") ?? [];
    const spyCloses = spyBars.map((b) => b.close);
    const spyLast = spyCloses[spyCloses.length - 1] ?? 0;
    const spy50 = sma(spyCloses, 50);
    const spy200 = sma(spyCloses, 200);
    const regimeOk = spy50 !== null && spy200 !== null && spyLast > spy200 && spy50 > spy200;

    const positions = await client.getPositions();
    const held = new Set(positions.map((p) => p.symbol));
    let noSignal = 0;
    let entriesSubmitted = 0;
    let rejected = 0;

    for (const symbol of evalSymbols) {
      const bars = barsBySymbol.get(symbol) ?? [];
      const closes = bars.map((b) => b.close);
      const last = bars[bars.length - 1];
      if (!last || closes.length < 201) {
        noSignal += 1;
        continue;
      }
      const sma50 = sma(closes, 50);
      const sma200 = sma(closes, 200);

      // Held? The ONLY exit (v35): the daily close fell more than
      // exitBelow50dmaPct% below the 50DMA. Close-based, evaluated
      // here on completed bars like everything else in this pass —
      // intraday dips never trigger it.
      if (held.has(symbol) && state.entries[symbol]) {
        const exitLine =
          sma50 !== null ? sma50 * (1 - params.exitBelow50dmaPct / 100) : null;
        if (exitLine !== null && last.close < exitLine) {
          const pctBelow = (((sma50! - last.close) / sma50!) * 100).toFixed(1);
          await submitExit(
            symbol,
            `close more than ${params.exitBelow50dmaPct}% below the 50DMA (trend broken)`,
            `PAPER · EXIT — ${symbol} closed @ ${money(last.close)}, ${pctBelow}% below its 50DMA ${money(sma50!)} (exit line ${money(exitLine)} = 50DMA × ${(1 - params.exitBelow50dmaPct / 100).toFixed(2)}) — trend broken · entry ${money(state.entries[symbol]!.entryPrice)} · Risk Gate: APPROVED (exit) · ${paramsSnapshot()}`,
            last.close,
          );
        } else {
          noSignal += 1;
        }
        continue;
      }
      if (held.has(symbol) || state.pendingEntries.some((p) => p.symbol === symbol)) {
        continue; // held but untracked (adopted positions are tracked; safety net)
      }
      // v41: a tracked symbol outside her universe gets exits only —
      // never a normal entry. (A stall-buy can hold such a symbol.)
      if (!params.universe.includes(symbol)) {
        noSignal += 1;
        continue;
      }

      // Entry filters, exactly as trendia.md states them.
      const breakout = priorHigh(bars, params.breakoutDays);
      const rsi = rsiWilder(closes, params.rsiPeriod);
      const trendOk = sma50 !== null && sma200 !== null && last.close > sma200 && sma50 > sma200;
      const breakoutOk = breakout !== null && last.close > breakout;
      const rsiOk = rsi !== null && rsi >= params.rsiMin && rsi <= params.rsiMax;
      if (!trendOk || !breakoutOk || !rsiOk) {
        noSignal += 1;
        continue;
      }

      const indicators =
        `${params.breakoutDays}-day breakout: close ${money(last.close)} above prior ${params.breakoutDays}-day high ${money(breakout!)}; ` +
        `${`RSI(${params.rsiPeriod})`} ${rsi!.toFixed(1)} (band ${params.rsiMin}–${params.rsiMax}); close above 200DMA ${money(sma200!)}; 50DMA ${money(sma50!)} above 200DMA`;

      // ---- Risk Gate (shared with the v41 anti-stall buys) --------
      const { qty, estCost, verdict } = gateEntry(
        symbol,
        last.close,
        regimeOk
          ? null
          : `SPY is not in an uptrend (close ${money(spyLast)} vs 200DMA ${spy200 ? money(spy200) : "n/a"}) — cash is a position`,
      );

      if (verdict !== null) {
        rejected += 1;
        emit({
          type: "signal", symbol, side: "buy", qty, price: round2(last.close), pnl: null,
          reason: `PAPER · ENTRY signal — ${indicators} · Risk Gate: REJECTED — ${verdict} · ${paramsSnapshot()}`,
        });
        continue;
      }

      const decisionId = emit({
        type: "signal", symbol, side: "buy", qty, price: round2(last.close), pnl: null,
        reason:
          `PAPER · ENTRY signal — ${indicators} · Risk Gate: APPROVED — ${params.maxPositionPct}% of the ${money(sizingEquity())} book = ${money(sizingEquity() * (params.maxPositionPct / 100))} → ${qty} shares ≈ ${money(estCost)}; ` +
          `positions ${Object.keys(state.entries).length + state.pendingEntries.length}/${params.maxPositions}; SPY uptrend intact · ${paramsSnapshot()} · order: market-on-open, fills at the next session open`,
      });
      const order: AlpacaOrder = await client.createOrder({
        symbol, qty, side: "buy", type: "market", timeInForce: "opg",
      });
      recordPlacedOrder(state.orderLedger, symbol, "buy", etDate());
      state.pendingEntries.push({
        orderId: order.id, symbol, qty, estCost,
        decisionId, reason: `20-day breakout, RSI(14) ${rsi!.toFixed(1)}`,
      });
      entriesSubmitted += 1;
      save();
    }

    // v41 anti-stall: runs after the normal signals, so a stall-buy
    // can fire on a day her breakout screen is quiet.
    await maybeStallBuy(spyBars, held);

    save();
    console.log(
      `[paper] ${bot.name}: daily evaluation complete — ${entriesSubmitted} entries submitted, ` +
        `${rejected} gate rejections, ${noSignal} no-signal; SPY regime ${regimeOk ? "OK" : "OFF"}; book equity ${money(bookEquity())}`,
    );
  }

  /**
   * v41 anti-stall (Keith, 2026-12-10): if she has not EXECUTED a
   * trade (buy or sell) on any stock in
   * params.antiStallDays trading days, buy the top
   * params.antiStallTopN movers by Day % from the latest $200B
   * four-category scan. Sessions are counted off completed SPY bar
   * dates, so weekends and holidays never count; a book that has
   * never traded counts as stalled.
   *
   * The scan is the selection mechanism — no breakout/RSI/trend
   * gates are applied to the movers, and the stall-buy OVERRIDES
   * the SPY-regime gate (it fires even when SPY is below its
   * 200DMA). Every other Risk Gate check still applies (daily loss
   * cap, max positions, affordability, book committed), and a
   * rejection is logged as a decision with no trade, exactly like a
   * rejected normal entry. A mover that is already held or already
   * on its way in is skipped and the next mover down the list takes
   * its slot, so one stall-buy still aims for two fresh positions.
   * The scan must be fresh (as-of within
   * ANTI_STALL_MAX_SCAN_AGE_SESSIONS completed sessions of the
   * latest bar) and must be the $200B list — the reader rejects
   * anything else. No usable scan means no trade, logged as a
   * decision, and the written briefing is never held up by it.
   */
  async function maybeStallBuy(spyBars: DailyBar[], held: Set<string>): Promise<void> {
    const barDates = spyBars.map((b) => b.date);
    if (barDates.length === 0) return; // no trading calendar to count against
    const sessions = sessionsSinceTrade(state.lastTradeDate, barDates);
    if (sessions < params.antiStallDays) return;
    const stallText =
      state.lastTradeDate === null
        ? "never traded"
        : `${sessions} trading days with no executed trade (last trade ${state.lastTradeDate})`;
    const read = readLatestScan(scanDir);
    if ("error" in read) {
      emit({
        type: "signal", symbol: null, side: null, qty: null, price: null, pnl: null,
        reason: `PAPER · ANTI-STALL — ${stallText} but no usable scan: ${read.error} — no stall-buy · ${paramsSnapshot()}`,
      });
      return;
    }
    const scan = read.scan;
    const latestBarDate = barDates[barDates.length - 1]!;
    if (scan.asOf > latestBarDate) {
      emit({
        type: "signal", symbol: null, side: null, qty: null, price: null, pnl: null,
        reason: `PAPER · ANTI-STALL — ${stallText} but the latest scan is as-of ${scan.asOf}, after the latest completed bar ${latestBarDate} — no stall-buy · ${paramsSnapshot()}`,
      });
      return;
    }
    const scanAge = sessionsSinceTrade(scan.asOf, barDates);
    if (scanAge > ANTI_STALL_MAX_SCAN_AGE_SESSIONS) {
      emit({
        type: "signal", symbol: null, side: null, qty: null, price: null, pnl: null,
        reason: `PAPER · ANTI-STALL — ${stallText} but the latest scan (as-of ${scan.asOf}) is ${scanAge} sessions old (max ${ANTI_STALL_MAX_SCAN_AGE_SESSIONS}) — stale, no stall-buy · ${paramsSnapshot()}`,
      });
      return;
    }
    const startISO = new Date(Date.now() - BARS_LOOKBACK_DAYS * 86_400_000).toISOString();
    let bought = 0;
    for (const stock of scan.stocks) {
      if (bought >= params.antiStallTopN) break;
      if (
        held.has(stock.ticker) ||
        state.entries[stock.ticker] ||
        state.pendingEntries.some((p) => p.symbol === stock.ticker)
      ) {
        continue; // already held or on its way in — next mover takes the slot
      }
      const dayPct = `${stock.dayPct >= 0 ? "+" : ""}${stock.dayPct.toFixed(2)}%`;
      const bars = completedBars(await client.getDailyBars(stock.ticker, startISO));
      const last = bars[bars.length - 1];
      if (!last) {
        emit({
          type: "signal", symbol: stock.ticker, side: "buy", qty: null, price: null, pnl: null,
          reason: `PAPER · ANTI-STALL — ${stock.ticker} is a top-${params.antiStallTopN} scan mover (Day ${dayPct}, scan as-of ${scan.asOf}) but no completed bars came back — skipped · ${paramsSnapshot()}`,
        });
        continue;
      }
      // The stall-buy OVERRIDES the SPY-regime gate (Keith,
      // 2026-12-10): regimeVerdict null. Every other check applies.
      const { qty, estCost, verdict } = gateEntry(stock.ticker, last.close, null);
      if (verdict !== null) {
        emit({
          type: "signal", symbol: stock.ticker, side: "buy", qty, price: round2(last.close), pnl: null,
          reason: `PAPER · ANTI-STALL entry signal — ${stock.ticker} top-${params.antiStallTopN} scan mover (Day ${dayPct}, scan as-of ${scan.asOf}) @ ${money(last.close)} · Risk Gate: REJECTED — ${verdict} · SPY-regime gate overridden for stall-buys · ${paramsSnapshot()}`,
        });
        continue;
      }
      const decisionId = emit({
        type: "signal", symbol: stock.ticker, side: "buy", qty, price: round2(last.close), pnl: null,
        reason:
          `PAPER · ANTI-STALL ENTRY signal — ${stock.ticker} top-${params.antiStallTopN} mover of the $${ANTI_STALL_MIN_MCAP_B}B four-category scan (Day ${dayPct}, scan as-of ${scan.asOf}); ${stallText} · Risk Gate: APPROVED — ${params.maxPositionPct}% of the ${money(sizingEquity())} book = ${money(sizingEquity() * (params.maxPositionPct / 100))} → ${qty} shares ≈ ${money(estCost)}; ` +
          `SPY-regime gate overridden for stall-buys · ${paramsSnapshot()} · order: market-on-open, fills at the next session open`,
      });
      const order: AlpacaOrder = await client.createOrder({
        symbol: stock.ticker, qty, side: "buy", type: "market", timeInForce: "opg",
      });
      recordPlacedOrder(state.orderLedger, stock.ticker, "buy", etDate());
      state.pendingEntries.push({
        orderId: order.id, symbol: stock.ticker, qty, estCost,
        decisionId, reason: `anti-stall top-${params.antiStallTopN} scan mover (as-of ${scan.asOf}, Day ${dayPct})`,
      });
      bought += 1;
      save();
    }
    if (bought > 0) {
      console.log(
        `[paper] ${bot.name}: anti-stall buy submitted for ${bought} scan mover(s) (scan as-of ${scan.asOf})`,
      );
    }
  }

  /** Kill + liquidate for this bot: cancel orders, close positions, report. */
  async function handleLiquidations(): Promise<void> {
    for (const req of control.drainLiquidations()) {
      if (req.codename !== bot.codename) continue;
      const closed: { codename: string; symbol: string; qty: number | null; price: number | null; pnl: number | null }[] = [];
      const failed: { codename: string; symbol: string; reason: string }[] = [];
      try {
        await cancelOpenOrders();
        state.pendingEntries = [];
        const positions: AlpacaPosition[] = await client.getPositions();
        // Phase 4 (2026-11-04): close ONLY her tracked positions. The
        // old sweep closed every broker position in her universe —
        // with Snapback live on the same account, that would have
        // liquidated Snapback's shares in the overlapping symbols.
        for (const symbol of Object.keys(state.entries)) {
          const pos = positions.find((p) => p.symbol === symbol);
          if (!pos) {
            failed.push({
              codename: bot.codename, symbol,
              reason: "tracked in state but no broker position to close",
            });
            continue;
          }
          const entry = state.entries[pos.symbol];
          try {
            const order = await client.closePosition(pos.symbol);
            state.pendingExits.push({
              orderId: order.id, symbol: pos.symbol, qty: pos.qty,
              entryPrice: entry?.entryPrice ?? pos.avgEntryPrice,
              decisionId: entry?.decisionId ?? "liquidation",
              trigger: "KILL + LIQUIDATE",
            });
            closed.push({
              codename: bot.codename, symbol: pos.symbol, qty: pos.qty,
              price: round2(pos.currentPrice),
              pnl: entry ? round2((pos.currentPrice - entry.entryPrice) * pos.qty) : null,
            });
          } catch (err) {
            failed.push({
              codename: bot.codename, symbol: pos.symbol,
              reason: `close order failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
        save();
      } catch (err) {
        failed.push({
          codename: bot.codename, symbol: "(all)",
          reason: `liquidation failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      await control.reportLiquidation(req.id, bot.codename, closed, failed);
      console.log(
        `[paper] ${bot.name}: KILL + LIQUIDATE executed — ${closed.length} close orders submitted, ${failed.length} failures`,
      );
    }
  }

  /**
   * Boot reconcile — STATE-ONLY (tightened in Phase 4, 2026-11-04).
   * Until now this ADOPTED any untracked broker position in her
   * universe (a safety net for state loss). With Snapback live on the
   * same paper account and an overlapping universe (SPY/QQQ/AAPL/
   * MSFT/AMD), adoption would have Trendia claiming Snapback's shares
   * as her own on her next boot. Untracked positions are now logged
   * as foreign and ignored; only positions in her own state (or with
   * a pending exit) are managed.
   */
  async function reconcile(): Promise<void> {
    const positions = await client.getPositions();
    for (const pos of positions) {
      if (!params.universe.includes(pos.symbol)) continue;
      if (!state.entries[pos.symbol] && !state.pendingExits.some((p) => p.symbol === pos.symbol)) {
        console.log(
          `[paper] ${bot.name}: foreign position ignored at boot — ${pos.qty} × ${pos.symbol} @ avg ${money(pos.avgEntryPrice)} is held on the shared account but is not in Trendia's state (state-only reconcile; never adopted)`,
        );
      }
    }
    for (const symbol of Object.keys(state.entries)) {
      if (!positions.some((p) => p.symbol === symbol) && !state.pendingExits.some((p) => p.symbol === symbol)) {
        console.log(`[paper] ${bot.name}: ${symbol} in state but not at broker — dropping from tracking`);
        delete state.entries[symbol];
      }
    }
    save();
  }

  // v50: ticks must never overlap. An evaluation fetches bars for the
  // whole universe sequentially and routinely outlives the 30s tick;
  // without this guard the next tick started a second concurrent
  // evaluation and both placed orders (2026-12-30 incident). Every
  // other runner already had this guard; paper.ts was the exception.
  let tickBusy = false;
  async function tick(): Promise<void> {
    if (tickBusy) return;
    tickBusy = true;
    try {
      // Reset All Data (v22): checked first, before liquidations and
      // polls, so nothing from the old book can act or report into
      // the fresh history. Idempotent per reset id. Broker caveat:
      // this wipes the APP book only — positions open at the broker
      // are NOT closed; they become untracked ("foreign") and the
      // state-only reconcile ignores them from here on.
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
          `[paper] ${bot.name}: DATA RESET applied — book wiped back to the ${money(seedCapital)} allocation start; app positions erased (broker-side positions untouched, now untracked)`,
        );
        return;
      }

      await handleLiquidations();
      await pollPending();

      const haltedNow = control.isHalted(bot.codename);
      if (haltedNow) {
        if (!haltCancelHandled) {
          haltCancelHandled = true;
          await cancelOpenOrders();
          state.pendingEntries = [];
          save();
          console.log(`[paper] ${bot.name}: HALTED — open orders cancelled, no order flow until resumed`);
        }
        return;
      }
      haltCancelHandled = false;

      if (!booted) {
        booted = true;
        await reconcile();
      }

      // Daily evaluation: once per ET date — after the close, or as a
      // catch-up when the engine was down (older completed bars are
      // used; entries still fill at the next open, per the .md).
      const today = etDate();
      if (state.lastEvalDate !== today) {
        const yesterday = etDate(new Date(Date.now() - 86_400_000));
        const missedDays = state.lastEvalDate === null || state.lastEvalDate < yesterday;
        if (etMinutes() >= 16 * 60 + 5 || missedDays) {
          // v50 stamp-then-run latch: persist today's stamp BEFORE
          // evaluating, so a throw/crash mid-pass can never re-fire
          // the evaluation (and its orders) on the next tick. A
          // failed pass is logged loudly and waits for tomorrow —
          // entries are market-on-open by design, so a missed day
          // costs a day, never a duplicate order. Placement after
          // the close is the intentional design (opg on Alpaca; a
          // queued DAY order on Schwab) — exactly ONE placement,
          // guaranteed by this latch + the duplicate-entry ledger.
          state.lastEvalDate = today;
          save();
          console.log(
            `[paper] ${bot.name}: daily evaluation latch stamped for ${today} — evaluating once`,
          );
          await evaluate();
        }
      }
    } catch (err) {
      console.error(
        `[paper] ${bot.name}: tick failed (will retry next tick; a stamped evaluation latch will NOT re-fire today):`,
        err instanceof Error ? err.message : err,
      );
    } finally {
      tickBusy = false;
    }
  }

  console.log(
    `[paper] ${bot.name}: Phase 1 live-paper runner started — universe ${params.universe.join("/")}, ` +
      `book ${money(bookEquity())}, evaluating daily bars, entries at next open`,
  );
  void tick();
  setInterval(() => void tick(), TICK_MS);
}

/**
 * Split the engine's single control channel between the real paper
 * runners and the simulator: each consumer sees only its own bots'
 * liquidation requests. (The underlying client's drain marks requests
 * consumed, so exactly one router may drain it.)
 */
export function createControlRouter(control: ControlClient): {
  forBot: (codename: string) => PaperControl;
  /** Control view for a set of codenames (Phase 3 runner registry). */
  forBots: (codenames: readonly string[]) => PaperControl;
  forOthers: (excluded: string | readonly string[]) => PaperControl;
} {
  let queue: PendingLiquidation[] = [];
  const pump = (): void => {
    queue.push(...control.drainLiquidations());
  };
  const take = (pred: (p: PendingLiquidation) => boolean): PendingLiquidation[] => {
    pump();
    const mine = queue.filter(pred);
    queue = queue.filter((p) => !pred(p));
    return mine;
  };
  const view = (pred: (p: PendingLiquidation) => boolean): PaperControl => ({
    isHalted: control.isHalted,
    drainLiquidations: () => take(pred),
    reportLiquidation: control.reportLiquidation,
    // Reset is fleet-wide, not per-bot: every view sees the same
    // pending reset and notes application for its own codename(s).
    pendingReset: control.pendingReset,
    noteResetApplied: control.noteResetApplied,
  });
  return {
    forBot: (codename) => view((p) => p.codename === codename),
    forBots: (codenames) => view((p) => codenames.includes(p.codename)),
    forOthers: (excluded) => {
      const set = typeof excluded === "string" ? [excluded] : excluded;
      return view((p) => !set.includes(p.codename));
    },
  };
}
