/**
 * v35 harness — Trendia's exit overhaul (Keith, 2026-11-19) against
 * an in-memory fake broker: the REAL paper runner (src/paper.ts)
 * with only the broker client, the state path and the tick cadence
 * substituted. (paper.ts has no clock injection — it reads the wall
 * clock; the fixtures use bars ending the day before the run date,
 * which are always "completed", and a null lastEvalDate makes the
 * first tick run the daily evaluation as a catch-up.)
 *
 * The v35 rule: her ONLY strategy exit is a daily close more than
 * 4% below the 50DMA (close < 50DMA × 0.96). The 8% trailing stop
 * and the 7% hard stop are gone. Cases:
 *
 *   1. close at 0.97×50DMA while 8.1% below the position's peak —
 *      NO exit (trailing stop gone). The seeded state carries the
 *      legacy `peak` field: it must load without crashing.
 *   2. close 10.0% below ENTRY but still above 0.96×50DMA —
 *      NO exit (hard stop gone).
 *   3. close at 0.95×50DMA — EXIT fires, with the close, the 50DMA
 *      and the % below in the decision record, and a params
 *      snapshot carrying the new rule (no stop_loss/trailing text).
 *   4. the bot config carries NO stop_loss_pct at all — the runner
 *      must not need it (the field was removed from trendia.md).
 *
 * v41 harness (Keith, 2026-12-10) — the anti-stall rule: if she has
 * not executed a trade in 5 trading days she buys the top 2 movers
 * of the latest $200B four-category scan, each up to 20% of book,
 * overriding the SPY-regime gate. Cases:
 *
 *   R1–R6. the scan reader, direct: latest file wins, Day % order,
 *      a $10B file is rejected, malformed JSON and a missing dir
 *      are errors, and the trading-day counter counts sessions
 *      since the last trade (null = never traded = stalled).
 *   T4. stalled 10 sessions, SPY regime OFF, scan as-of the latest
 *      bar — stall-buy fires for the top 2 (GE 5 shares, PLTR 10),
 *      and the decision names the scan run and the SPY override.
 *   T5. last trade 2 sessions ago — NOT stalled: no stall-buy even
 *      with a scan on disk.
 *   T6. stalled but no scan file — no orders, and a decision
 *      records the missing scan.
 *   T7. top mover already held — skipped, and the next movers down
 *      the list take the slots (PLTR + RTX); the held position is
 *      untouched.
 *   T8. stalled but the daily loss cap is hit — the stall-buy is
 *      Risk-Gate REJECTED as a decision with no trade (the SPY
 *      override does not waive the loss cap).
 *
 * Run: npx tsx harness/trendia-harness.ts   (from packages/engine)
 * Exit code 0 = all checks passed.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotConfig, FleetEvent } from "@fleet/shared";
import type {
  AlpacaClientLike,
  AlpacaOrder,
  AlpacaPosition,
} from "../src/alpaca.js";
import type { PaperControl } from "../src/paper.js";
import type { PendingLiquidation } from "../src/control.js";
import type { DailyBar } from "../src/indicators.js";
import { readLatestScan, sessionsSinceTrade } from "../src/scan.js";
import {
  allocationCeilingVerdict,
  explicitAllocationUsd,
} from "../src/allocation.js";

process.env.PAPER_TICK_MS = "20";
const { startPaperTrader } = await import("../src/paper.js");

// ---------------------------------------------------------------- setup

const trendiaBot: BotConfig = {
  name: "Trendia",
  codename: "trendia",
  enabled: true,
  mode: "paper",
  market: "us_stocks",
  broker: "alpaca",
  strategy: "momentum_trend",
  viz: { color: "#22d3ee", form: "avatar_disc", avatar_accessory: "visor" },
  universe: ["AAPL", "SPY"],
  rules: {},
  risk: {
    // Exactly as gray-matter reads the v35 bots/trendia.md — note
    // there is deliberately NO stop_loss_pct anymore.
    max_position_pct: 20,
    min_notional: 95,
    max_positions: 5,
    exit_below_50dma_pct: 4,
    max_daily_loss_pct: 1.5,
  },
  philosophy: "",
  sourcePath: "bots/trendia.md",
  raw: {},
};

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

async function until(
  what: string,
  cond: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for: ${what}`);
    }
    await sleep(20);
  }
}

// ------------------------------------------------------------- fixtures

function weekdayDatesEnding(endStr: string, n: number): string[] {
  const out: string[] = [];
  let cur = endStr;
  while (out.length < n) {
    const dow = new Date(`${cur}T12:00:00Z`).getUTCDay();
    if (dow >= 1 && dow <= 5) out.unshift(cur);
    const d = new Date(`${cur}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    cur = d.toISOString().slice(0, 10);
  }
  return out;
}

/**
 * 240 daily bars ending Wed 2026-11-18 (always "completed" relative
 * to any later run date): 239 flat closes at `base`, final close
 * `lastClose`. The 50DMA is then (49×base + lastClose) / 50.
 */
function barsEnding(base: number, lastClose: number): DailyBar[] {
  const closes = [...Array.from({ length: 239 }, () => base), lastClose];
  const dates = weekdayDatesEnding("2026-11-18", closes.length);
  return closes.map((close, i) => ({
    date: dates[i]!, open: close, high: close, low: close, close,
  }));
}

// ---------------------------------------------------------- fake broker

class FakeBroker implements AlpacaClientLike {
  positions: AlpacaPosition[] = [];
  closedSymbols: string[] = [];
  createdOrders: { symbol: string; side: string }[] = [];
  dailyBars = new Map<string, DailyBar[]>();
  private orders = new Map<string, AlpacaOrder>();
  private seq = 0;

  async getAccount() {
    return { status: "ACTIVE", equity: 50000, cash: 50000 };
  }
  async getClock() {
    return { isOpen: true, timestamp: new Date().toISOString(), nextOpen: "", nextClose: "" };
  }
  async getPositions() {
    return this.positions.map((p) => ({ ...p }));
  }
  async getOpenOrders() {
    return [...this.orders.values()].filter((o) => o.status === "new").map((o) => ({ ...o }));
  }
  async getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new Error(`order ${id} not found`);
    return { ...o };
  }
  async createOrder(o: { symbol: string; qty: number; side: "buy" | "sell"; type: "market" | "limit"; timeInForce: "day" | "opg"; limitPrice?: number }) {
    this.createdOrders.push({ symbol: o.symbol, side: o.side });
    const id = `ord-${++this.seq}`;
    const ord: AlpacaOrder = {
      id, symbol: o.symbol, side: o.side, qty: o.qty,
      filledQty: o.qty, filledAvgPrice: 100, status: "filled",
      type: o.type, timeInForce: o.timeInForce,
    };
    this.orders.set(id, ord);
    return { ...ord };
  }
  async cancelOrder() {}
  async closePosition(symbol: string) {
    this.closedSymbols.push(symbol);
    const pos = this.positions.find((p) => p.symbol === symbol);
    const id = `ord-${++this.seq}`;
    const ord: AlpacaOrder = {
      id, symbol, side: "sell", qty: pos?.qty ?? 0,
      filledQty: pos?.qty ?? 0, filledAvgPrice: pos?.currentPrice ?? 0,
      status: "filled", type: "market", timeInForce: "day",
    };
    this.orders.set(id, ord);
    this.positions = this.positions.filter((p) => p.symbol !== symbol);
    return { ...ord };
  }
  async getDailyBars(symbol: string) {
    return this.dailyBars.get(symbol) ?? [];
  }
  async getHourlyBars() {
    return [];
  }
  async getLatestPrice() {
    return 100;
  }
  async getOptionContracts() {
    return [];
  }
  async getOptionSnapshots() {
    return new Map();
  }
}

class FakeControl implements PaperControl {
  isHalted = (): boolean => false;
  drainLiquidations = (): PendingLiquidation[] => [];
  reportLiquidation = async (): Promise<void> => {};
}

interface Scenario {
  broker: FakeBroker;
  events: FleetEvent[];
  statePath: string;
}

function boot(opts: {
  entryPrice: number;
  peak: number;
  lastClose: number;
  /** v49: explicit allocation_usd in the bot file. */
  allocationUsd?: number;
}): Scenario {
  const dir = mkdtempSync(join(tmpdir(), "trendia-harness-"));
  const statePath = join(dir, "paper-trendia-state.json");
  // Legacy (pre-v35) state shape: the entry carries a `peak` field.
  // v41: seed a recent lastTradeDate so the anti-stall rule stays
  // out of these exit tests (a null lastTradeDate would count as
  // stalled and add scan-missing decisions to these scenarios).
  writeFileSync(statePath, JSON.stringify({
    startCapital: 10000,
    realizedTotal: 0,
    realizedByDay: {},
    entries: {
      AAPL: {
        qty: 10, entryPrice: opts.entryPrice, peak: opts.peak,
        decisionId: "seed-aapl",
      },
    },
    pendingEntries: [],
    pendingExits: [],
    lastEvalDate: null,
    decisionCounter: 1,
    lastTradeDate: "2026-11-17",
  }));
  const broker = new FakeBroker();
  broker.positions.push({
    symbol: "AAPL", qty: 10, avgEntryPrice: opts.entryPrice,
    currentPrice: opts.lastClose, marketValue: opts.lastClose * 10,
  });
  broker.dailyBars.set("AAPL", barsEnding(100, opts.lastClose));
  broker.dailyBars.set("SPY", barsEnding(100, 100));
  const events: FleetEvent[] = [];
  process.env.PAPER_STATE_PATH = statePath;
  const bot =
    opts.allocationUsd === undefined
      ? trendiaBot
      : {
          ...trendiaBot,
          risk: { ...trendiaBot.risk, allocation_usd: opts.allocationUsd },
        };
  startPaperTrader(bot, broker, async (e) => {
    events.push(e);
  }, new FakeControl());
  return { broker, events, statePath };
}

const entriesOf = (path: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(path, "utf8")) as { entries: Record<string, unknown> }).entries;

// ------------------------------------------------------- anti-stall (v41)

function etToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
  }).format(new Date());
}

/** Write a $200B scan JSON into `dir`, as the scan service would. */
function writeScan(
  dir: string,
  stocks: { ticker: string; day_pct: number }[],
  asOf = "2026-11-18",
  minMarketCapB = 200.0,
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `four_category_scan_${asOf}.json`),
    JSON.stringify({
      scan: "Four-Category Scan — BEARISH-TO-BULLISH MOVERS",
      as_of: asOf,
      generated_at: "2026-11-18T17:05:00",
      universe_size: 365,
      min_market_cap_b: minMarketCapB,
      universe_above_mincap: 47,
      qualified_count: stocks.length,
      skipped: [],
      stocks: stocks.map((s) => ({
        ...s, name: s.ticker, days: 5,
        triggers: ["A:MACD+"], market_cap_b: 300,
      })),
    }),
  );
}

interface StallHeld {
  symbol: string;
  qty: number;
  entryPrice: number;
  close: number;
}

/**
 * Boot the real runner for an anti-stall scenario. Bars end Wed
 * 2026-11-18; SPY is flat at 100, so its 50DMA == 200DMA == close
 * and the SPY regime is OFF — a stall-buy firing here proves the
 * override. AAPL/SPY are flat too, so the normal loop never signals.
 */
function bootStall(opts: {
  lastTradeDate: string | null;
  /** null = empty scan dir (no scan file at all). */
  scanStocks: { ticker: string; day_pct: number }[] | null;
  scanAsOf?: string;
  held?: StallHeld[];
  /** Realized PnL booked today (ET) — a negative value trips the cap. */
  realizedToday?: number;
  /** v49: explicit allocation_usd in the bot file. */
  allocationUsd?: number;
  /** Persisted book base before boot (allocation-change tests). */
  startCapital?: number;
  realizedTotal?: number;
}): Scenario & { scanDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "trendia-stall-"));
  const statePath = join(dir, "paper-trendia-state.json");
  const scanDir = join(dir, "scan");
  if (opts.scanStocks !== null) {
    writeScan(scanDir, opts.scanStocks, opts.scanAsOf ?? "2026-11-18");
  } else {
    mkdirSync(scanDir, { recursive: true });
  }
  const entries: Record<string, unknown> = {};
  for (const h of opts.held ?? []) {
    entries[h.symbol] = {
      qty: h.qty, entryPrice: h.entryPrice,
      decisionId: `seed-${h.symbol.toLowerCase()}`,
    };
  }
  const realizedByDay: Record<string, number> = {};
  if (opts.realizedToday !== undefined) {
    realizedByDay[etToday()] = opts.realizedToday;
  }
  writeFileSync(statePath, JSON.stringify({
    startCapital: opts.startCapital ?? 10000,
    realizedTotal: opts.realizedTotal ?? 0,
    realizedByDay,
    entries,
    pendingEntries: [],
    pendingExits: [],
    lastEvalDate: null,
    decisionCounter: 0,
    lastTradeDate: opts.lastTradeDate,
  }));
  const broker = new FakeBroker();
  for (const h of opts.held ?? []) {
    broker.positions.push({
      symbol: h.symbol, qty: h.qty, avgEntryPrice: h.entryPrice,
      currentPrice: h.close, marketValue: h.close * h.qty,
    });
  }
  broker.dailyBars.set("AAPL", barsEnding(100, 100));
  broker.dailyBars.set("SPY", barsEnding(100, 100));
  broker.dailyBars.set("GE", barsEnding(350, 350));
  broker.dailyBars.set("PLTR", barsEnding(190, 190));
  broker.dailyBars.set("RTX", barsEnding(200, 200));
  const events: FleetEvent[] = [];
  process.env.PAPER_STATE_PATH = statePath;
  process.env.TRENDIA_SCAN_DIR = scanDir;
  const bot =
    opts.allocationUsd === undefined
      ? trendiaBot
      : {
          ...trendiaBot,
          risk: { ...trendiaBot.risk, allocation_usd: opts.allocationUsd },
        };
  startPaperTrader(bot, broker, async (e) => {
    events.push(e);
  }, new FakeControl());
  return { broker, events, statePath, scanDir };
}

// ---------------------------------------------------------------- tests

async function main(): Promise<void> {
  console.log("— T1: down 8.1% from peak, close at 0.97×50DMA → NO exit —");
  {
    // 50DMA = (49×100 + 97)/50 = 99.94; exit line = 95.94.
    // Close 97 = 0.9706×50DMA and 8.1% below the seeded peak 105.6 —
    // the removed trailing stop would have sold; v35 must hold.
    const s = boot({ entryPrice: 100, peak: 105.6, lastClose: 97 });
    await sleep(900);
    check("legacy state with a `peak` field loads and the position stays tracked",
      entriesOf(s.statePath).AAPL !== undefined);
    check("no exit order and no close event (trailing stop is gone)",
      s.broker.closedSymbols.length === 0 &&
      !s.events.some((e) => e.type === "close"),
      `closed=${JSON.stringify(s.broker.closedSymbols)} events=${s.events.length}`);
  }

  console.log("— T2: down 10.0% from entry, close above 0.96×50DMA → NO exit —");
  {
    // 50DMA = (49×100 + 97.2)/50 = 99.944; exit line = 95.95.
    // Close 97.2 is exactly −10.0% vs the $108 entry — the removed
    // 7% hard stop would have sold; v35 must hold.
    const s = boot({ entryPrice: 108, peak: 108, lastClose: 97.2 });
    await sleep(900);
    check("no exit order and no close event (hard stop is gone)",
      s.broker.closedSymbols.length === 0 &&
      !s.events.some((e) => e.type === "close") &&
      entriesOf(s.statePath).AAPL !== undefined,
      `closed=${JSON.stringify(s.broker.closedSymbols)}`);
  }

  console.log("— T3: close at 0.95×50DMA → EXIT —");
  {
    // 50DMA = (49×100 + 95)/50 = 99.90; exit line = 95.90.
    // Close 95 = 0.9510×50DMA — more than 4% below → sell.
    const s = boot({ entryPrice: 100, peak: 100, lastClose: 95 });
    await until("exit close booked", () =>
      s.events.some((e) => e.type === "close" && e.symbol === "AAPL"));
    const close = s.events.find((e) => e.type === "close")!;
    check("exit fired via closePosition for AAPL",
      s.broker.closedSymbols.includes("AAPL"));
    check("close books pnl −$50.00 (10 × ($95 − $100))",
      close.pnl === -50, `pnl=${close.pnl}`);
    const signal = s.events.find(
      (e) => e.type === "signal" && e.reason.includes("EXIT"));
    check("decision record names the close ($95.00), the 50DMA ($99.90) and the % below (4.9%)",
      !!signal && signal.reason.includes("$95.00") &&
      signal.reason.includes("50DMA $99.90") &&
      signal.reason.includes("4.9% below"),
      signal?.reason);
    check("params snapshot carries the new rule and NO stop_loss / trailing_stop text",
      !!signal && signal.reason.includes("exit_rule") &&
      signal.reason.includes("more than 4% below the 50DMA") &&
      !signal.reason.includes("stop_loss") &&
      !signal.reason.includes("trailing_stop"),
      signal?.reason);
    check("position removed from state after the fill",
      entriesOf(s.statePath).AAPL === undefined);
  }

  console.log("— R1–R6: scan reader + trading-day counter (direct) —");
  {
    const dir = mkdtempSync(join(tmpdir(), "trendia-scan-"));
    writeScan(dir, [
      { ticker: "PLTR", day_pct: 2.16 },
      { ticker: "GE", day_pct: 3.41 },
    ], "2026-11-17");
    writeScan(dir, [
      { ticker: "PLTR", day_pct: 2.16 },
      { ticker: "GE", day_pct: 3.41 },
    ], "2026-11-18");
    const r = readLatestScan(dir);
    check("R1: reader picks the latest scan file by date",
      "scan" in r && r.scan.asOf === "2026-11-18",
      "scan" in r ? r.scan.asOf : JSON.stringify(r));
    check("R2: reader sorts stocks by Day % descending (GE first)",
      "scan" in r && r.scan.stocks[0]?.ticker === "GE" && r.scan.stocks[1]?.ticker === "PLTR",
      "scan" in r ? JSON.stringify(r.scan.stocks.map((s) => s.ticker)) : "?");
    const dir10 = mkdtempSync(join(tmpdir(), "trendia-scan10-"));
    writeScan(dir10, [{ ticker: "GE", day_pct: 3.41 }], "2026-11-18", 10.0);
    const r10 = readLatestScan(dir10);
    check("R3: a $10B scan file is rejected (rule buys $200B only)",
      "error" in r10 && r10.error.includes("$200B"),
      JSON.stringify(r10));
    const dirBad = mkdtempSync(join(tmpdir(), "trendia-scanbad-"));
    mkdirSync(dirBad, { recursive: true });
    writeFileSync(join(dirBad, "four_category_scan_2026-11-18.json"), "{not json");
    const rBad = readLatestScan(dirBad);
    check("R4: malformed JSON is an error, not a crash",
      "error" in rBad && rBad.error.includes("not valid JSON"),
      JSON.stringify(rBad));
    const rMissing = readLatestScan(join(tmpdir(), "trendia-scan-nope-404"));
    check("R5: a missing scan directory is an error",
      "error" in rMissing && rMissing.error.includes("does not exist"),
      JSON.stringify(rMissing));
    check("R6: sessions since a trade count completed bar dates (2) and null counts as stalled",
      sessionsSinceTrade("2026-11-16", ["2026-11-16", "2026-11-17", "2026-11-18"]) === 2 &&
      sessionsSinceTrade(null, ["2026-11-16", "2026-11-17", "2026-11-18"]) === Number.POSITIVE_INFINITY);
  }

  console.log("— T4: stalled 10 sessions, SPY regime OFF — stall-buy fires for top 2 —");
  {
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [
        { ticker: "GE", day_pct: 3.41 },
        { ticker: "PLTR", day_pct: 2.16 },
        { ticker: "RTX", day_pct: 1.0 },
      ],
    });
    await sleep(900);
    const buys = s.broker.createdOrders.filter((o) => o.side === "buy");
    check("buy orders created for exactly GE and PLTR (top 2 by Day %)",
      buys.length === 2 &&
      buys.some((o) => o.symbol === "GE") &&
      buys.some((o) => o.symbol === "PLTR") &&
      !buys.some((o) => o.symbol === "RTX"),
      JSON.stringify(buys));
    const ge = s.events.find((e) => e.type === "signal" && e.symbol === "GE" && e.reason.includes("ANTI-STALL"));
    const pltr = s.events.find((e) => e.type === "signal" && e.symbol === "PLTR" && e.reason.includes("ANTI-STALL"));
    check("GE sized at 20% of the $10k book: 5 shares @ $350",
      !!ge && ge.qty === 5 && ge.reason.includes("5 shares"),
      ge?.reason);
    check("PLTR sized at 20% of the $10k book: 10 shares @ $190",
      !!pltr && pltr.qty === 10 && pltr.reason.includes("10 shares"),
      pltr?.reason);
    check("decision names the scan run (as-of 2026-11-18), the 10-session stall and the SPY override",
      !!ge && ge.reason.includes("scan as-of 2026-11-18") &&
      ge.reason.includes("10 trading days") &&
      ge.reason.includes("SPY-regime gate overridden"),
      ge?.reason);
  }

  console.log("— T5: last trade 2 sessions ago — NOT stalled, no stall-buy —");
  {
    const s = bootStall({
      lastTradeDate: "2026-11-16",
      scanStocks: [
        { ticker: "GE", day_pct: 3.41 },
        { ticker: "PLTR", day_pct: 2.16 },
      ],
    });
    await sleep(900);
    check("no orders and no ANTI-STALL decision when she traded recently",
      s.broker.createdOrders.length === 0 &&
      !s.events.some((e) => e.reason.includes("ANTI-STALL")),
      `orders=${JSON.stringify(s.broker.createdOrders)} events=${s.events.length}`);
  }

  console.log("— T6: stalled but no scan file — no trade, decision logged —");
  {
    const s = bootStall({ lastTradeDate: "2026-11-04", scanStocks: null });
    await sleep(900);
    check("no orders without a scan file",
      s.broker.createdOrders.length === 0,
      JSON.stringify(s.broker.createdOrders));
    check("a decision records the stall and the missing scan",
      s.events.some((e) => e.type === "signal" && e.reason.includes("ANTI-STALL") && e.reason.includes("no usable scan")),
      s.events.map((e) => e.reason).join(" | "));
  }

  console.log("— T7: top mover already held — next movers take the slots —");
  {
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [
        { ticker: "GE", day_pct: 3.41 },
        { ticker: "PLTR", day_pct: 2.16 },
        { ticker: "RTX", day_pct: 1.0 },
      ],
      held: [{ symbol: "GE", qty: 5, entryPrice: 350, close: 350 }],
    });
    await sleep(900);
    const buys = s.broker.createdOrders.filter((o) => o.side === "buy");
    check("no duplicate buy for the held GE; PLTR and RTX bought instead",
      buys.length === 2 &&
      buys.some((o) => o.symbol === "PLTR") &&
      buys.some((o) => o.symbol === "RTX") &&
      !buys.some((o) => o.symbol === "GE"),
      JSON.stringify(buys));
    check("held GE stays tracked with no exit (flat at its 50DMA)",
      entriesOf(s.statePath).GE !== undefined &&
      !s.broker.closedSymbols.includes("GE"),
      `closed=${JSON.stringify(s.broker.closedSymbols)}`);
  }

  console.log("— T8: stalled but daily loss cap hit — stall-buy REJECTED, no trade —");
  {
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [
        { ticker: "GE", day_pct: 3.41 },
        { ticker: "PLTR", day_pct: 2.16 },
      ],
      realizedToday: -200,
    });
    await sleep(900);
    check("no orders when the daily loss cap is hit (override covers SPY only)",
      s.broker.createdOrders.length === 0,
      JSON.stringify(s.broker.createdOrders));
    check("a decision records the ANTI-STALL rejection and the loss cap",
      s.events.some((e) => e.type === "signal" && e.reason.includes("ANTI-STALL") &&
        e.reason.includes("REJECTED") && e.reason.includes("daily loss cap hit")),
      s.events.map((e) => e.reason).join(" | "));
  }

  console.log("— A1: allocation helpers (explicit vs absent vs garbage) —");
  {
    check("absent allocation_usd → null (legacy book behavior)",
      explicitAllocationUsd(trendiaBot) === null);
    check("explicit allocation_usd 1000 → 1000",
      explicitAllocationUsd({
        ...trendiaBot,
        risk: { ...trendiaBot.risk, allocation_usd: 1000 },
      }) === 1000);
    check("garbage allocation_usd → null (never resizes a live book)",
      explicitAllocationUsd({
        ...trendiaBot,
        risk: { ...trendiaBot.risk, allocation_usd: "banana" },
      }) === null);
    const fmt = (n: number): string => `$${n.toFixed(2)}`;
    check("ceiling: 900 deployed + 190 new > 1000 allocation → verdict",
      allocationCeilingVerdict(900, 190, 1000, fmt) !== null);
    check("ceiling: 800 deployed + 190 new ≤ 1000 allocation → fits",
      allocationCeilingVerdict(800, 190, 1000, fmt) === null);
    check("ceiling: no explicit allocation → never blocks (legacy)",
      allocationCeilingVerdict(99999, 99999, null, fmt) === null);
  }

  console.log("— A2: allocation $1,000 scales anti-stall sizing (20% = $200) —");
  {
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [
        { ticker: "GE", day_pct: 3.41 },
        { ticker: "PLTR", day_pct: 2.16 },
        { ticker: "RTX", day_pct: 1.0 },
      ],
      allocationUsd: 1000,
    });
    await sleep(900);
    const ge = s.events.find((e) => e.type === "signal" && e.symbol === "GE");
    check("GE ($350) rejected: one share exceeds the $200 position cap",
      !!ge && ge.reason.includes("REJECTED") && ge.reason.includes("$200.00"),
      ge?.reason);
    const buys = s.events.filter(
      (e) => e.type === "signal" && e.reason.includes("ANTI-STALL ENTRY"),
    );
    check("stall-buys sized ≤ $200 each (PLTR 1 @ $190, RTX 1 @ $200)",
      buys.length === 2 &&
      buys.every((e) => (e.qty ?? 0) === 1) &&
      buys.some((e) => e.symbol === "PLTR") &&
      buys.some((e) => e.symbol === "RTX"),
      JSON.stringify(buys.map((e) => [e.symbol, e.qty])));
    const st = JSON.parse(readFileSync(s.statePath, "utf8")) as {
      startCapital: number;
    };
    check("book base resized to the $1,000 allocation at boot",
      st.startCapital === 1000, `startCapital=${st.startCapital}`);
  }

  console.log("— A3: daily loss cap scales off the $1,000 allocation —");
  {
    // Cap = 1.5% of $1,000 = $15; realized -$20 today trips it.
    // On the legacy $10,000 book the cap would be $150 and pass.
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [{ ticker: "PLTR", day_pct: 2.16 }],
      realizedToday: -20,
      allocationUsd: 1000,
    });
    await sleep(900);
    check("no orders: -$20 realized trips the $15 allocation-scaled cap",
      s.broker.createdOrders.length === 0 &&
      s.events.some((e) => e.reason.includes("daily loss cap hit") &&
        e.reason.includes("cap $15.00")),
      s.events.map((e) => e.reason).join(" | "));
  }

  console.log("— A4: deployed ceiling blocks entries beyond $1,000 —");
  {
    // $900 already deployed in AAPL; PLTR ($190) and RTX ($200)
    // would both push deployed capital past the $1,000 allocation.
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [
        { ticker: "PLTR", day_pct: 2.16 },
        { ticker: "RTX", day_pct: 1.0 },
      ],
      held: [{ symbol: "AAPL", qty: 9, entryPrice: 100, close: 100 }],
      allocationUsd: 1000,
    });
    await sleep(900);
    check("no buy orders past the allocation ceiling",
      s.broker.createdOrders.filter((o) => o.side === "buy").length === 0,
      JSON.stringify(s.broker.createdOrders));
    check("rejections name the allocation ceiling",
      s.events.filter((e) => e.reason.includes("allocation ceiling")).length >= 2,
      s.events.map((e) => e.reason).join(" | "));
    check("held AAPL untouched (no force-sell)",
      entriesOf(s.statePath).AAPL !== undefined &&
      !s.broker.closedSymbols.includes("AAPL"));
  }

  console.log("— A5: allocation cut below deployed preserves the book —");
  {
    // Live book seeded at $10,000 with $1,750 deployed and +$123
    // realized; allocation now $1,000. Boot must resize the base
    // only: position, realized PnL and pending state survive, no
    // force-sell, and new entries are ceiling-blocked.
    const s = bootStall({
      lastTradeDate: "2026-11-04",
      scanStocks: [{ ticker: "PLTR", day_pct: 2.16 }],
      held: [{ symbol: "GE", qty: 5, entryPrice: 350, close: 350 }],
      allocationUsd: 1000,
      startCapital: 10000,
      realizedTotal: 123,
    });
    await sleep(900);
    const st = JSON.parse(readFileSync(s.statePath, "utf8")) as {
      startCapital: number;
      realizedTotal: number;
      entries: Record<string, unknown>;
    };
    check("startCapital resized 10000 → 1000, realized +$123 preserved",
      st.startCapital === 1000 && st.realizedTotal === 123,
      JSON.stringify({ startCapital: st.startCapital, realizedTotal: st.realizedTotal }));
    check("open GE position preserved, nothing force-sold",
      st.entries.GE !== undefined && s.broker.closedSymbols.length === 0,
      `closed=${JSON.stringify(s.broker.closedSymbols)}`);
    check("new entry ceiling-blocked while over-allocated",
      s.broker.createdOrders.filter((o) => o.side === "buy").length === 0 &&
      s.events.some((e) => e.reason.includes("allocation ceiling")),
      s.events.map((e) => e.reason).join(" | "));
  }

  console.log("— A6: exits are never blocked by the allocation —");
  {
    // $1,000 deployed (10 × $100) against a $1,000 allocation and
    // the 50DMA exit triggers: the sell must still fire.
    const s = boot({
      entryPrice: 100, peak: 100, lastClose: 95, allocationUsd: 1000,
    });
    await until("exit close booked", () =>
      s.events.some((e) => e.type === "close" && e.symbol === "AAPL"));
    check("exit fired at full allocation deployment",
      s.broker.closedSymbols.includes("AAPL"));
  }

  console.log(
    `\n${failed === 0 ? "ALL CHECKS PASSED" : "FAILURES PRESENT"} — ${passed} passed, ${failed} failed`,
  );
  if (failures.length > 0) {
    console.log(`failed checks:\n - ${failures.join("\n - ")}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err: unknown) => {
  console.error("harness crashed:", err);
  process.exit(2);
});
