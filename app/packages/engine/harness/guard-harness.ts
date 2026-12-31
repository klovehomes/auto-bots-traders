/**
 * v50 harness — order-flow guards (2026-12-30 incident: Trendia
 * live on Schwab fired trade rows every few seconds after the
 * close). Root cause: paper.ts had no tickBusy guard and stamped
 * lastEvalDate only after evaluate() completed, so a slow or
 * throwing evaluation overlapped/re-ran every 30s tick, placing
 * orders each pass.
 *
 * Cases:
 *   G1. guard.ts units: regular-hours test (incl. the incident
 *       hour 20:52 ET), duplicate-entry verdict, ledger pruning.
 *   G2. slow evaluation + fast ticks → evaluates ONCE, one order
 *       per symbol (tickBusy + stamp-then-run latch).
 *   G3. createOrder throws mid-evaluation → latch already stamped
 *       in the persisted state, no retry on later ticks.
 *   G4. duplicate-entry ledger seeded for today → entry refused
 *       with the guard named in the decision, no order placed.
 *   G5. lastEvalDate = yesterday (next-day) → evaluation fires.
 *
 * Run: npx tsx harness/guard-harness.ts   (from packages/engine)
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
import {
  duplicateEntryVerdict,
  etDateKey,
  isRegularMarketHoursET,
  recordPlacedOrder,
  type OrderLedger,
} from "../src/guard.js";

process.env.PAPER_TICK_MS = "20";
const { startPaperTrader } = await import("../src/paper.js");

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

const bot: BotConfig = {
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
function barsEnding(base: number): DailyBar[] {
  const closes = Array.from({ length: 240 }, () => base);
  const dates = weekdayDatesEnding("2026-11-18", closes.length);
  return closes.map((close, i) => ({
    date: dates[i]!, open: close, high: close, low: close, close,
  }));
}

class FakeBroker implements AlpacaClientLike {
  positions: AlpacaPosition[] = [];
  createdOrders: { symbol: string; side: string }[] = [];
  dailyBars = new Map<string, DailyBar[]>();
  barDelayMs = 0;
  failOrders = false;
  private orders = new Map<string, AlpacaOrder>();
  private seq = 0;
  async getAccount() { return { status: "ACTIVE", equity: 50000, cash: 50000 }; }
  async getClock() {
    return { isOpen: true, timestamp: new Date().toISOString(), nextOpen: "", nextClose: "" };
  }
  async getPositions() { return this.positions.map((p) => ({ ...p })); }
  async getOpenOrders() { return []; }
  async getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new Error(`order ${id} not found`);
    return { ...o };
  }
  async createOrder(o: { symbol: string; qty: number; side: "buy" | "sell"; type: "market" | "limit"; timeInForce: "day" | "opg"; limitPrice?: number }) {
    this.createdOrders.push({ symbol: o.symbol, side: o.side });
    if (this.failOrders) throw new Error("broker rejected the order (simulated)");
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
    const id = `ord-${++this.seq}`;
    const ord: AlpacaOrder = {
      id, symbol, side: "sell", qty: 0, filledQty: 0,
      filledAvgPrice: 0, status: "filled", type: "market", timeInForce: "day",
    };
    this.orders.set(id, ord);
    return { ...ord };
  }
  async getDailyBars(symbol: string) {
    if (this.barDelayMs > 0) await sleep(this.barDelayMs);
    return this.dailyBars.get(symbol) ?? [];
  }
  async getHourlyBars() { return []; }
  async getLatestPrice() { return 100; }
  async getOptionContracts() { return []; }
  async getOptionSnapshots() { return new Map(); }
}

class FakeControl implements PaperControl {
  isHalted = (): boolean => false;
  drainLiquidations = (): PendingLiquidation[] => [];
  reportLiquidation = async (): Promise<void> => {};
}

function boot(opts: {
  lastEvalDate: string | null;
  orderLedger?: OrderLedger;
  barDelayMs?: number;
  failOrders?: boolean;
}): { broker: FakeBroker; events: FleetEvent[]; statePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "guard-harness-"));
  const statePath = join(dir, "paper-trendia-state.json");
  const scanDir = join(dir, "scan");
  mkdirSync(scanDir, { recursive: true });
  // Anti-stall fixture: stalled book + fresh scan → entry orders.
  writeFileSync(
    join(scanDir, "four_category_scan_2026-11-18.json"),
    JSON.stringify({
      scan: "Four-Category Scan — BEARISH-TO-BULLISH MOVERS",
      as_of: "2026-11-18",
      generated_at: "2026-11-18T17:05:00",
      universe_size: 365,
      min_market_cap_b: 200.0,
      universe_above_mincap: 47,
      qualified_count: 2,
      skipped: [],
      stocks: [
        { ticker: "PLTR", day_pct: 2.16, name: "PLTR", days: 5, triggers: ["A:MACD+"], market_cap_b: 300 },
        { ticker: "RTX", day_pct: 1.0, name: "RTX", days: 5, triggers: ["A:MACD+"], market_cap_b: 300 },
      ],
    }),
  );
  writeFileSync(statePath, JSON.stringify({
    startCapital: 10000,
    realizedTotal: 0,
    realizedByDay: {},
    entries: {},
    pendingEntries: [],
    pendingExits: [],
    lastEvalDate: opts.lastEvalDate,
    orderLedger: opts.orderLedger ?? {},
    decisionCounter: 0,
    lastTradeDate: "2026-11-04",
  }));
  const broker = new FakeBroker();
  broker.barDelayMs = opts.barDelayMs ?? 0;
  broker.failOrders = opts.failOrders ?? false;
  broker.dailyBars.set("AAPL", barsEnding(100));
  broker.dailyBars.set("SPY", barsEnding(100));
  broker.dailyBars.set("PLTR", barsEnding(190));
  broker.dailyBars.set("RTX", barsEnding(200));
  const events: FleetEvent[] = [];
  process.env.PAPER_STATE_PATH = statePath;
  process.env.TRENDIA_SCAN_DIR = scanDir;
  startPaperTrader(bot, broker, async (e) => { events.push(e); }, new FakeControl());
  return { broker, events, statePath };
}

async function main(): Promise<void> {
  console.log("— G1: guard units —");
  {
    // Wed 2026-12-30 20:52 ET = 2026-12-31T01:52Z (the incident).
    check("20:52 ET Wed is NOT regular hours",
      !isRegularMarketHoursET(new Date("2026-12-31T01:52:00Z")));
    check("10:00 ET Wed IS regular hours",
      isRegularMarketHoursET(new Date("2026-12-30T15:00:00Z")));
    check("09:29 ET is not regular hours yet",
      !isRegularMarketHoursET(new Date("2026-12-30T14:29:00Z")));
    check("16:00 ET is no longer regular hours",
      !isRegularMarketHoursET(new Date("2026-12-30T21:00:00Z")));
    check("Saturday midday ET is not regular hours",
      !isRegularMarketHoursET(new Date("2027-01-02T17:00:00Z")));
    const ledger: OrderLedger = {};
    recordPlacedOrder(ledger, "PLTR", "buy", "2026-12-30");
    check("same symbol+side+date is a duplicate",
      duplicateEntryVerdict(ledger, "PLTR", "buy", "2026-12-30") !== null);
    check("next ET date is not a duplicate",
      duplicateEntryVerdict(ledger, "PLTR", "buy", "2026-12-31") === null);
    check("opposite side is not a duplicate",
      duplicateEntryVerdict(ledger, "PLTR", "sell", "2026-12-30") === null);
    recordPlacedOrder(ledger, "RTX", "buy", "2026-12-31");
    check("ledger prunes earlier dates",
      ledger["PLTR|buy"] === undefined && ledger["RTX|buy"] === "2026-12-31");
  }

  console.log("— G2: slow evaluation, fast ticks → once —");
  {
    // 120ms per symbol × several symbols ≫ 20ms tick: pre-v50 this
    // overlapped evaluations and duplicated orders.
    const s = boot({ lastEvalDate: null, barDelayMs: 120 });
    await sleep(2500);
    const buys = s.broker.createdOrders.filter((o) => o.side === "buy");
    check("exactly one buy per stall symbol across many ticks",
      buys.length === 2 &&
      buys.filter((o) => o.symbol === "PLTR").length === 1 &&
      buys.filter((o) => o.symbol === "RTX").length === 1,
      JSON.stringify(buys));
    const st = JSON.parse(readFileSync(s.statePath, "utf8")) as {
      lastEvalDate: string; orderLedger: OrderLedger;
    };
    check("latch stamped for today and ledger recorded",
      st.lastEvalDate === etDateKey() &&
      st.orderLedger["PLTR|buy"] === etDateKey(),
      JSON.stringify(st));
  }

  console.log("— G3: order placement throws → latch holds, no retry —");
  {
    const s = boot({ lastEvalDate: null, failOrders: true });
    await sleep(1500);
    check("exactly one placement attempt, never retried",
      s.broker.createdOrders.length === 1,
      JSON.stringify(s.broker.createdOrders));
    const st = JSON.parse(readFileSync(s.statePath, "utf8")) as {
      lastEvalDate: string;
    };
    check("latch was stamped before the throw",
      st.lastEvalDate === etDateKey(), st.lastEvalDate);
  }

  console.log("— G4: duplicate ledger refuses today's entry —");
  {
    const today = etDateKey();
    const s = boot({
      lastEvalDate: null,
      orderLedger: { "PLTR|buy": today, "RTX|buy": today },
    });
    await sleep(1200);
    check("no orders placed for ledgered symbols",
      s.broker.createdOrders.length === 0,
      JSON.stringify(s.broker.createdOrders));
    check("rejection decisions name the duplicate-order guard",
      s.events.filter((e) => e.reason.includes("duplicate-order guard")).length >= 2,
      s.events.map((e) => e.reason).join(" | "));
  }

  console.log("— G5: next-day latch → evaluation fires —");
  {
    const yesterday = etDateKey(new Date(Date.now() - 86_400_000));
    const s = boot({ lastEvalDate: yesterday });
    await sleep(1200);
    check("evaluation fired and placed the stall-buys",
      s.broker.createdOrders.filter((o) => o.side === "buy").length === 2,
      JSON.stringify(s.broker.createdOrders));
  }

  console.log(
    `\n${failed === 0 ? "ALL CHECKS PASSED" : "FAILURES PRESENT"} — ${passed} passed, ${failed} failed`,
  );
  process.exit(failed === 0 ? 0 : 1);
}

void main();
