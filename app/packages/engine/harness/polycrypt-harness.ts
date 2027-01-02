/**
 * Phase 12 harness — PolyCrypt9000's paper runner with a mocked
 * Alpaca client (crypto sleeve) and a fake Kalshi client (prediction
 * sleeve):
 *
 *   1. crypto: Donchian breakout + volume + ATR confirmation places a
 *      market buy (gtc) sized at 15% of the book; the 2× ATR trailing
 *      stop exits it; fills/pnl book to the crypto sub-ledger
 *   2. kalshi: an 10pt edge vs the last-traded anchor is sized by
 *      quarter-Kelly halved (252 contracts on a $5,000 sleeve at
 *      55¢ — the arithmetic is asserted), enters, and exits when the
 *      bid returns to within 1pt of the anchor; <24h-to-close and
 *      low-volume markets are skipped even with bigger edges
 *   3. the Polymarket SHADOW bookkeeping note is emitted and — by
 *      construction — no Polymarket order exists anywhere in the run
 *   4. gate veto: combined realized losses past the 2.5% cap reject
 *      BOTH sleeves (one cap, two sleeves) with no orders placed
 *   5. missing Kalshi keys: a sleeve-level NO-TRADE decision lands
 *      while the crypto sleeve trades on unaffected
 *   6. reconcile: an untracked broker crypto position is foreign —
 *      never adopted, never sold
 *   7. scanKalshiEdges / kalshiOrderSize pure-rule checks
 *   8. carry trigger (Keith, 2026-11-22): the 82–89¢ band, 7-day
 *      window, tight-spread and high-volume rules as pure checks; the
 *      mispricing boundary at the new 3pt threshold; flat-cap carry
 *      sizing; and at runner level — a carry entry marked
 *      entryKind=carry, no edge-closed exit on a carry position, and
 *      a market already held is never re-entered
 *   9. PM14 (Keith, 2026-12-05): Kalshi fetch widened to 1,000
 *      markets, carry volume floor lowered to 500 (499 rejected, 500
 *      accepted), and one SCAN summary decision record per scan
 *      (fetched / candidates / entries / vetoes by reason)
 *  10. fetch fix + carry widening (Keith, 2026-12-19): non-combo
 *      paginated fetch (10,000 cap), carry band 75–90¢ on BOTH sides,
 *      window 6h–14d, demo gates spread ≤10pts / volume ≥100,
 *      CARRY YES/NO decision records, one position per market across
 *      sides/triggers, caps still binding
 *
 * Run: npx tsx harness/polycrypt-harness.ts   (from packages/engine)
 * Exit code 0 = all checks passed.
 */
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotConfig, FleetEvent } from "@fleet/shared";
import type {
  AlpacaClientLike,
  AlpacaOrder,
  AlpacaPosition,
  OptionContract,
  OptionSnapshot,
} from "../src/alpaca.js";
import type { KalshiClientLike, KalshiMarket, KalshiMarketsFetch, KalshiOrder } from "../src/kalshi.js";
import type { PaperControl } from "../src/paper.js";
import type { PendingLiquidation } from "../src/control.js";
import type { DailyBar, TimedBar } from "../src/indicators.js";
import {
  kalshiCarryOrderSize,
  kalshiOrderSize,
  rankKalshiMarkets,
  scanKalshiCarry,
  scanKalshiEdges,
  startPolyCryptTrader,
} from "../src/polycrypt.js";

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
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean, timeoutMs = 6000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for: ${what}`);
    await sleep(20);
  }
}

const polyBot: BotConfig = {
  name: "PolyCrypt9000",
  codename: "polycrypt9000",
  enabled: true,
  mode: "paper + shadow",
  market: "polymarket + crypto",
  broker: "polymarket (shadow first) + alpaca (crypto paper)",
  strategy: "prediction_mispricing + crypto_breakout",
  viz: { color: "#fbbf24", form: "avatar_disc", avatar_accessory: "robot antenna" },
  // v54: breakout scenarios opt out of the new mean-reversion default.
  rules: { crypto_mean_reversion_enabled: false },
  risk: { max_daily_loss_pct: "2.5 (the whole bot — both sleeves combined under one Risk Gate cap)" },
  philosophy: "",
  sourcePath: "bots/polycrypt9000.md",
  raw: {},
};

const NOW = new Date("2026-11-06T12:00:00Z");

/** Hourly bars ending one hour before NOW; optional breakout final bar. */
function bars(now: Date, breakout: boolean, base = 100): TimedBar[] {
  const out: TimedBar[] = [];
  const n = 80;
  for (let i = 0; i < n; i++) {
    const start = new Date(now.getTime() - (n - i) * 3_600_000);
    const isLast = i === n - 1;
    if (isLast && breakout) {
      out.push({ timestamp: start.toISOString(), open: base, high: base + 7, low: base + 2, close: base + 5, volume: 250 });
    } else {
      out.push({ timestamp: start.toISOString(), open: base, high: base + 0.3, low: base - 0.3, close: base, volume: 100 });
    }
  }
  return out;
}

interface CreatedOrder {
  symbol: string;
  qty: number;
  side: string;
  type: string;
  timeInForce: string;
  limitPrice?: number;
}

class FakeAlpaca implements AlpacaClientLike {
  positions: AlpacaPosition[] = [];
  createdOrders: CreatedOrder[] = [];
  latestPrices = new Map<string, number>();
  cryptoBars = new Map<string, TimedBar[]>();
  private orders = new Map<string, AlpacaOrder>();
  private seq = 0;

  async getAccount() { return { status: "ACTIVE", equity: 50000, cash: 50000 }; }
  async getClock() { return { isOpen: true, timestamp: NOW.toISOString(), nextOpen: "", nextClose: "" }; }
  async getPositions() { return this.positions.map((p) => ({ ...p })); }
  async getOpenOrders() { return [...this.orders.values()].filter((o) => o.status === "new").map((o) => ({ ...o })); }
  async getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new Error(`order ${id} not found`);
    return { ...o };
  }
  async createOrder(o: { symbol: string; qty: number; side: "buy" | "sell"; type: "market" | "limit"; timeInForce: "day" | "opg" | "gtc" | "ioc"; limitPrice?: number }) {
    this.createdOrders.push({ ...o });
    const id = `ord-${++this.seq}`;
    const fillPrice = o.limitPrice ?? this.latestPrices.get(o.symbol) ?? 0;
    const ord: AlpacaOrder = {
      id, symbol: o.symbol, side: o.side, qty: o.qty,
      filledQty: o.qty, filledAvgPrice: fillPrice, status: "filled",
      type: o.type, timeInForce: o.timeInForce,
    };
    this.orders.set(id, ord);
    return { ...ord };
  }
  async cancelOrder(id: string) {
    const o = this.orders.get(id);
    if (o && o.status !== "filled") o.status = "canceled";
  }
  async closePosition(symbol: string) { throw new Error(`closePosition(${symbol}) must never be used by polycrypt`); }
  async getDailyBars(): Promise<DailyBar[]> { return []; }
  async getHourlyBars(): Promise<TimedBar[]> { return []; }
  async getLatestPrice(symbol: string) { return this.latestPrices.get(symbol) ?? 0; }
  async getOptionContracts(): Promise<OptionContract[]> { return []; }
  async getOptionSnapshots(): Promise<Map<string, OptionSnapshot>> { return new Map(); }
  async getCryptoBars(symbol: string) { return this.cryptoBars.get(symbol) ?? []; }
  async getCryptoLatestPrice(symbol: string) { return this.latestPrices.get(symbol) ?? 0; }
}

class FakeKalshi implements KalshiClientLike {
  markets: KalshiMarket[] = [];
  lastGetMarketsLimit: number | null = null;
  createdOrders: { ticker: string; side: string; action: string; count: number; price: number }[] = [];
  private orders = new Map<string, KalshiOrder>();
  private seq = 0;

  async getBalance() { return { balanceCents: 500000, portfolioValueCents: 500000 }; }
  async getOpenMarkets(limit: number): Promise<KalshiMarketsFetch> {
    this.lastGetMarketsLimit = limit;
    return { markets: this.markets.map((m) => ({ ...m })), pages: 1, rateLimited: false };
  }
  async getMarket(ticker: string) {
    const m = this.markets.find((x) => x.ticker === ticker);
    return m ? { ...m } : null;
  }
  async createOrder(o: { ticker: string; side: "yes" | "no"; action: "buy" | "sell"; count: number; price: number }) {
    this.createdOrders.push({ ...o });
    const ord: KalshiOrder = {
      id: `kord-${++this.seq}`, ticker: o.ticker, side: o.side, action: o.action,
      count: o.count, filledCount: o.count, status: "executed", price: o.price,
    };
    this.orders.set(ord.id, ord);
    return { ...ord };
  }
  async getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new Error(`kalshi order ${id} not found`);
    return { ...o };
  }
  async cancelOrder(id: string) {
    const o = this.orders.get(id);
    if (o) o.status = "canceled";
  }
}

class FakeControl implements PaperControl {
  haltedSet = new Set<string>();
  liquidations: PendingLiquidation[] = [];
  isHalted = (codename: string): boolean => this.haltedSet.has(codename);
  drainLiquidations = (): PendingLiquidation[] => {
    const q = this.liquidations;
    this.liquidations = [];
    return q;
  };
  reportLiquidation = async (): Promise<void> => undefined;
}

function edgeMarket(overrides: Partial<KalshiMarket> = {}): KalshiMarket {
  return {
    ticker: "KXEDGE",
    title: "Edge market",
    yesBid: 0.53, yesAsk: 0.55, noBid: 0.45, noAsk: 0.47,
    lastPrice: 0.65, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
    ...overrides,
  };
}

const dir = mkdtempSync(join(tmpdir(), "polycrypt-harness-"));
function readState(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

// ------------------------------------------------------------ 7: pure rules
{
  const markets = [
    edgeMarket(),
    edgeMarket({ ticker: "KXSOON", lastPrice: 0.9, yesAsk: 0.7, yesBid: 0.68, closeTime: new Date(NOW.getTime() + 12 * 3_600_000).toISOString() }),
    edgeMarket({ ticker: "KXTHIN", volume: 50 }),
    edgeMarket({ ticker: "KXWIDE", yesBid: 0.3, yesAsk: 0.55 }),
    edgeMarket({ ticker: "KXNOEDGE", lastPrice: 0.56 }),
  ];
  const found = scanKalshiEdges(markets, NOW);
  check("scan: only the clean edge survives", found.length === 1 && found[0]!.market.ticker === "KXEDGE", `got ${found.map((f) => f.market.ticker).join(",")}`);
  check("scan: edge arithmetic", found[0]!.edge === 0.65 - 0.55 && found[0]!.side === "yes");
  check(
    "sizing: quarter-Kelly halved = 252 contracts",
    kalshiOrderSize(0.1, 0.55, 5000, 10000) === 252,
    `got ${kalshiOrderSize(0.1, 0.55, 5000, 10000)}`,
  );
  check("sizing: 3%-of-book cap binds on a huge edge", kalshiOrderSize(0.5, 0.5, 5000, 10000) === 600);
  check("sizing: zero/negative edge → 0", kalshiOrderSize(0, 0.5, 5000, 10000) === 0);
}

// -------------------------------------------- 1+2+3: both sleeves trade
{
  const alpaca = new FakeAlpaca();
  alpaca.cryptoBars.set("BTC/USD", bars(NOW, true));
  alpaca.cryptoBars.set("ETH/USD", bars(NOW, false, 50));
  alpaca.cryptoBars.set("SOL/USD", bars(NOW, false, 20));
  alpaca.latestPrices.set("BTC/USD", 105);
  alpaca.latestPrices.set("ETH/USD", 50);
  alpaca.latestPrices.set("SOL/USD", 20);
  const kalshi = new FakeKalshi();
  kalshi.markets = [edgeMarket()];
  const events: FleetEvent[] = [];
  const statePath = join(dir, "main.json");
  startPolyCryptTrader(polyBot, { alpaca, kalshi }, async (e) => { events.push(e); }, new FakeControl(), {
    now: () => NOW, statePath, tickMs: 15,
  });

  await until("crypto buy order", () => alpaca.createdOrders.some((o) => o.symbol === "BTC/USD" && o.side === "buy"));
  const buy = alpaca.createdOrders.find((o) => o.symbol === "BTC/USD")!;
  check("crypto: market buy, gtc (crypto TIF)", buy.type === "market" && buy.timeInForce === "gtc");
  check("crypto: sized at 15% of the $10k book", Math.abs(buy.qty - 1500 / 105) < 0.01, `qty=${buy.qty}`);
  await until("crypto position tracked", () => existsSync(statePath) && readState(statePath).crypto?.["BTC/USD"] !== undefined);
  check("crypto: no ETH/SOL orders (no breakout)", !alpaca.createdOrders.some((o) => o.symbol !== "BTC/USD"));

  await until("kalshi entry order", () => kalshi.createdOrders.some((o) => o.ticker === "KXEDGE" && o.action === "buy"));
  const kBuy = kalshi.createdOrders.find((o) => o.ticker === "KXEDGE")!;
  check("kalshi: 252 contracts at the 55¢ offer", kBuy.count === 252 && kBuy.price === 0.55 && kBuy.side === "yes", `count=${kBuy.count}`);
  await until("kalshi position tracked", () => readState(statePath).kalshi?.KXEDGE !== undefined);
  check("shadow: Polymarket bookkeeping note emitted", events.some((e) => e.reason.includes("SHADOW") && e.reason.includes("Polymarket")));
  check("shadow: zero Polymarket orders exist in the run", !alpaca.createdOrders.some((o) => o.symbol.includes("PM")) && kalshi.createdOrders.every((o) => o.ticker === "KXEDGE"));

  // Crypto trailing stop: peak 105, ATR entry ≈ 1.34 → stop ≈ 102.3.
  alpaca.latestPrices.set("BTC/USD", 101);
  await until("crypto exit order", () => alpaca.createdOrders.some((o) => o.symbol === "BTC/USD" && o.side === "sell"));
  await until("crypto close booked", () => events.some((e) => e.type === "close" && e.symbol === "BTC/USD"));
  const cClose = events.find((e) => e.type === "close" && e.symbol === "BTC/USD")!;
  check("crypto: trailing-stop loss booked to the sleeve", cClose.pnl !== null && cClose.pnl < -50 && cClose.pnl > -60, `pnl=${cClose.pnl}`);

  // Kalshi exit: bid returns to within 1pt of the 0.65 anchor.
  kalshi.markets[0]!.yesBid = 0.645;
  await until("kalshi exit order", () => kalshi.createdOrders.some((o) => o.ticker === "KXEDGE" && o.action === "sell"));
  await until("kalshi close booked", () => events.some((e) => e.type === "close" && e.symbol === "KXEDGE"));
  const kClose = events.find((e) => e.type === "close" && e.symbol === "KXEDGE")!;
  check("kalshi: edge-closed exit books the capture", kClose.pnl === 23.94, `pnl=${kClose.pnl}`);
  const st = readState(statePath);
  check("ledgers: sleeves kept separate", st.cryptoRealized < 0 && st.kalshiRealized === 23.94, `crypto=${st.cryptoRealized} kalshi=${st.kalshiRealized}`);
}

// ------------------------------------------------------- 4: gate veto, both
{
  const alpaca = new FakeAlpaca();
  alpaca.cryptoBars.set("BTC/USD", bars(NOW, true));
  alpaca.latestPrices.set("BTC/USD", 105);
  const kalshi = new FakeKalshi();
  kalshi.markets = [edgeMarket()];
  const events: FleetEvent[] = [];
  const statePath = join(dir, "veto.json");
  writeFileSync(statePath, JSON.stringify({
    startCapital: 10000, cryptoRealized: -300, kalshiRealized: 0,
    realizedByDay: { "2026-11-06": -300 },
    crypto: {}, kalshi: {}, pendingCrypto: [], pendingKalshi: [],
    lastCryptoHour: null, lastKalshiScanKey: null, shadowNoteDate: null,
    kalshiMissingNoted: false, decisionCounter: 0,
  }));
  startPolyCryptTrader(polyBot, { alpaca, kalshi }, async (e) => { events.push(e); }, new FakeControl(), {
    now: () => NOW, statePath, tickMs: 15,
  });
  await until("both sleeves rejected", () =>
    events.filter((e) => e.reason.includes("Risk Gate: REJECTED")).length >= 2);
  check("veto: combined cap named for crypto", events.some((e) => e.symbol === "BTC/USD" && e.reason.includes("combined daily loss cap")));
  check("veto: combined cap named for kalshi", events.some((e) => e.symbol === "KXEDGE" && e.reason.includes("combined daily loss cap")));
  check("veto: zero orders on either venue", alpaca.createdOrders.length === 0 && kalshi.createdOrders.length === 0);
}

// ------------------------------------------- 5: kalshi keys missing, crypto ok
{
  const alpaca = new FakeAlpaca();
  alpaca.cryptoBars.set("BTC/USD", bars(NOW, true));
  alpaca.latestPrices.set("BTC/USD", 105);
  const events: FleetEvent[] = [];
  startPolyCryptTrader(polyBot, { alpaca, kalshi: null }, async (e) => { events.push(e); }, new FakeControl(), {
    now: () => NOW, statePath: join(dir, "nokey.json"), tickMs: 15,
  });
  await until("kalshi NO-TRADE decision", () => events.some((e) => e.reason.includes("Kalshi demo keys not loaded")));
  check("missing keys: NO-TRADE is explicit", events.some((e) => e.reason.includes("NO TRADE") && e.reason.includes("Kalshi")));
  await until("crypto still trades", () => alpaca.createdOrders.some((o) => o.symbol === "BTC/USD"));
  check("missing keys: crypto sleeve unaffected", alpaca.createdOrders.length >= 1);
}

// ------------------------------------------------------------- 6: foreign
{
  const alpaca = new FakeAlpaca();
  alpaca.positions.push({ symbol: "SOLUSD", qty: 3, avgEntryPrice: 20, currentPrice: 20, marketValue: 60 });
  alpaca.cryptoBars.set("BTC/USD", bars(NOW, false));
  alpaca.cryptoBars.set("ETH/USD", bars(NOW, false, 50));
  alpaca.cryptoBars.set("SOL/USD", bars(NOW, false, 20));
  alpaca.latestPrices.set("SOL/USD", 20);
  const statePath = join(dir, "foreign.json");
  startPolyCryptTrader(polyBot, { alpaca, kalshi: new FakeKalshi() }, async () => undefined, new FakeControl(), {
    now: () => NOW, statePath, tickMs: 15,
  });
  await sleep(300);
  check("foreign: untracked SOLUSD never adopted", readState(statePath).crypto?.["SOL/USD"] === undefined);
  check("foreign: no orders placed against it", alpaca.createdOrders.length === 0);
}

// ------------------------------------------- 8: XRP fourth pair trades
{
  const alpaca = new FakeAlpaca();
  alpaca.cryptoBars.set("BTC/USD", bars(NOW, false));
  alpaca.cryptoBars.set("ETH/USD", bars(NOW, false, 50));
  alpaca.cryptoBars.set("SOL/USD", bars(NOW, false, 20));
  alpaca.cryptoBars.set("XRP/USD", bars(NOW, true, 2.5));
  alpaca.latestPrices.set("XRP/USD", 7.5); // = last breakout-bar close, as BTC's 105 is
  const events: FleetEvent[] = [];
  const statePath = join(dir, "xrp.json");
  startPolyCryptTrader(polyBot, { alpaca, kalshi: new FakeKalshi() }, async (e) => { events.push(e); }, new FakeControl(), {
    now: () => NOW, statePath, tickMs: 15,
  });
  await until("XRP buy order", () => alpaca.createdOrders.some((o) => o.symbol === "XRP/USD" && o.side === "buy"));
  const buy = alpaca.createdOrders.find((o) => o.symbol === "XRP/USD")!;
  check("xrp: market buy, gtc (crypto TIF)", buy.type === "market" && buy.timeInForce === "gtc");
  check("xrp: sized at 15% of the $10k book", Math.abs(buy.qty - 1500 / 7.5) < 0.01, `qty=${buy.qty}`);
  await until("XRP position tracked", () => existsSync(statePath) && readState(statePath).crypto?.["XRP/USD"] !== undefined);
  check("xrp: only XRP ordered (no BTC/ETH/SOL breakout)", !alpaca.createdOrders.some((o) => o.symbol !== "XRP/USD"));
}

// ------------------------------------------- 9: carry pure rules + 3pt edge
{
  const carryMarket = (overrides: Partial<KalshiMarket> = {}): KalshiMarket => ({
    ticker: "KXCARRY",
    title: "Carry market",
    yesBid: 0.84, yesAsk: 0.85, noBid: 0.15, noAsk: 0.16,
    lastPrice: 0.85, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
    ...overrides,
  });
  // (a) in-band, tight book, high volume, closes in 3 days → carry fires (YES)
  const foundCarry = scanKalshiCarry([carryMarket()], NOW);
  check("carry: 85¢ YES / closes in 3d / tight / high-volume triggers", foundCarry.length === 1 && foundCarry[0]!.side === "yes" && foundCarry[0]!.price === 0.85, `got ${foundCarry.length}`);
  // (b) band boundaries 75–90¢ inclusive, both sides
  const yesAt = (ask: number) => carryMarket({ yesBid: ask - 0.01, yesAsk: ask, noBid: 1 - ask - 0.01, noAsk: 1 - ask, lastPrice: ask });
  check("carry: YES 75¢ (band low) triggers", scanKalshiCarry([yesAt(0.75)], NOW).some((c) => c.side === "yes"));
  check("carry: YES 90¢ (band high) triggers", scanKalshiCarry([yesAt(0.9)], NOW).some((c) => c.side === "yes"));
  check("carry: YES 74¢ is below the band — no trigger", scanKalshiCarry([yesAt(0.74)], NOW).length === 0);
  check("carry: YES 91¢ is above the band — no trigger", scanKalshiCarry([yesAt(0.91)], NOW).length === 0);
  const noAt = (ask: number) => carryMarket({ yesBid: 1 - ask - 0.01, yesAsk: 1 - ask, noBid: ask - 0.01, noAsk: ask, lastPrice: 1 - ask });
  check("carry: NO 85¢ triggers on the NO side", scanKalshiCarry([noAt(0.85)], NOW).some((c) => c.side === "no" && c.price === 0.85));
  check("carry: NO 75¢ and 90¢ trigger; 74¢/91¢ do not",
    scanKalshiCarry([noAt(0.75)], NOW).length === 1 &&
    scanKalshiCarry([noAt(0.9)], NOW).length === 1 &&
    scanKalshiCarry([noAt(0.74)], NOW).length === 0 &&
    scanKalshiCarry([noAt(0.91)], NOW).length === 0);
  // (c) window 6h–14d
  const closesInH = (h: number) => carryMarket({ closeTime: new Date(NOW.getTime() + h * 3_600_000).toISOString() });
  check("carry: closing in 5h does not trigger", scanKalshiCarry([closesInH(5)], NOW).length === 0);
  check("carry: closing in 7h triggers", scanKalshiCarry([closesInH(7)], NOW).length === 1);
  check("carry: closing in 13d triggers", scanKalshiCarry([closesInH(13 * 24)], NOW).length === 1);
  check("carry: closing in 15d does not trigger", scanKalshiCarry([closesInH(15 * 24)], NOW).length === 0);
  // (d) demo gates: spread ≤10pts, volume ≥100
  check("carry: 10pt spread triggers", scanKalshiCarry([carryMarket({ yesBid: 0.75 })], NOW).length === 1);
  check("carry: 11pt spread does not trigger", scanKalshiCarry([carryMarket({ yesBid: 0.74 })], NOW).length === 0);
  check("carry: volume 99 (below the 100 floor) does not trigger", scanKalshiCarry([carryMarket({ volume: 99 })], NOW).length === 0);
  check("carry: volume 100 (at the 100 floor) triggers", scanKalshiCarry([carryMarket({ volume: 100 })], NOW).length === 1);
  // ranking: two-sided + volume first
  const ranked = rankKalshiMarkets([
    carryMarket({ ticker: "KXLOWVOL", volume: 10 }),
    carryMarket({ ticker: "KXNOQUOTE", volume: 99999, yesBid: 0, yesAsk: 0, noBid: 0, noAsk: 0 }),
    carryMarket({ ticker: "KXHIGHVOL", volume: 5000 }),
  ]);
  check("rank: two-sided high-volume first, unquoted last", ranked[0]!.ticker === "KXHIGHVOL" && ranked[2]!.ticker === "KXNOQUOTE", ranked.map((m) => m.ticker).join(","));
  // (e) mispricing boundary at the new 3pt threshold
  const edge35 = edgeMarket({ ticker: "KXE35", lastPrice: 0.6, yesBid: 0.555, yesAsk: 0.565, noBid: 0.435, noAsk: 0.445 });
  const edge25 = edgeMarket({ ticker: "KXE25", lastPrice: 0.6, yesBid: 0.565, yesAsk: 0.575, noBid: 0.425, noAsk: 0.435 });
  const foundEdges = scanKalshiEdges([edge35, edge25], NOW);
  check("edge: 3.5pt edge triggers at the 3pt threshold", foundEdges.some((f) => f.market.ticker === "KXE35"), `got ${foundEdges.map((f) => f.market.ticker).join(",")}`);
  check("edge: 2.5pt edge does not trigger", !foundEdges.some((f) => f.market.ticker === "KXE25"));
  // (f) flat-cap sizing: 3% of a $10k book at 85¢ = 352 contracts, spend inside both caps
  check("carry sizing: flat 3%-of-book cap → 352 @ 85¢", kalshiCarryOrderSize(0.85, 10000) === 352, `got ${kalshiCarryOrderSize(0.85, 10000)}`);
  check("carry sizing: spend ≤ 3% per-position cap (and ≤ 5% per-market)", kalshiCarryOrderSize(0.85, 10000) * 0.85 <= 300);
}

// ------------------------------------------- 10: carry at runner level
{
  const carryKalshiMarket: KalshiMarket = {
    ticker: "KXCARRY",
    title: "Carry market",
    yesBid: 0.84, yesAsk: 0.85, noBid: 0.15, noAsk: 0.16,
    lastPrice: 0.85, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
  };
  const kalshi = new FakeKalshi();
  kalshi.markets = [carryKalshiMarket];
  const events: FleetEvent[] = [];
  const statePath = join(dir, "carry.json");
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi }, async (e) => { events.push(e); }, new FakeControl(), {
    now: () => NOW, statePath, tickMs: 15,
  });
  await until("carry entry order", () => kalshi.createdOrders.some((o) => o.ticker === "KXCARRY" && o.action === "buy"));
  const cBuy = kalshi.createdOrders.find((o) => o.ticker === "KXCARRY")!;
  check("carry runner: YES buy at the 85¢ offer", cBuy.side === "yes" && cBuy.price === 0.85, `side=${cBuy.side} price=${cBuy.price}`);
  check("carry runner: flat-cap count 352 (3% of the $10k book)", cBuy.count === 352, `count=${cBuy.count}`);
  check(
    "carry runner: decision record names the CARRY trigger + band",
    events.some((e) => e.symbol === "KXCARRY" && e.reason.includes("CARRY YES signal") && e.reason.includes("75%") && e.reason.includes("90%")),
  );
  await until("carry position tracked", () => readState(statePath).kalshi?.KXCARRY !== undefined);
  check("carry runner: position marked entryKind=carry", readState(statePath).kalshi.KXCARRY.entryKind === "carry", `got ${readState(statePath).kalshi.KXCARRY.entryKind}`);
  // The bid (84¢) sits within 1pt of the anchor (85¢): a mispricing
  // position would edge-close here; a carry position must NOT.
  await sleep(300);
  check("carry runner: no edge-closed exit fires on a carry position", !kalshi.createdOrders.some((o) => o.ticker === "KXCARRY" && o.action === "sell"));

  // (g) a market already held is never re-entered: seed the position,
  // boot a fresh runner (fresh scan key), the scan must place nothing.
  const kalshiHeld = new FakeKalshi();
  kalshiHeld.markets = [carryKalshiMarket];
  const heldPath = join(dir, "carry-held.json");
  writeFileSync(heldPath, JSON.stringify({
    startCapital: 10000, cryptoRealized: 0, kalshiRealized: 0,
    realizedByDay: {},
    crypto: {},
    kalshi: {
      KXCARRY: {
        ticker: "KXCARRY", title: "Carry market", side: "yes", count: 352,
        entryPrice: 0.85, anchor: 0.85, entryKind: "carry",
        entryDate: "2026-11-06",
        closeTime: carryKalshiMarket.closeTime,
        decisionId: "polycrypt9000-1",
      },
    },
    pendingCrypto: [], pendingKalshi: [],
    lastCryptoHour: null, lastKalshiScanKey: null, shadowNoteDate: null,
    kalshiMissingNoted: false, decisionCounter: 1,
  }));
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshiHeld }, async () => undefined, new FakeControl(), {
    now: () => NOW, statePath: heldPath, tickMs: 15,
  });
  await sleep(400);
  check("carry: held market is not re-entered (no duplicate)", kalshiHeld.createdOrders.length === 0, `got ${kalshiHeld.createdOrders.length} orders`);
}

// ------------------------------------------- 11: scan summary + fetch cap
{
  // (a) an empty scan still lands exactly one summary record, and the
  // fetch asks for the 10,000-market paginated cap.
  const kalshiEmpty = new FakeKalshi();
  kalshiEmpty.markets = [];
  const eventsEmpty: FleetEvent[] = [];
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshiEmpty }, async (e) => { eventsEmpty.push(e); }, new FakeControl(), {
    now: () => NOW, statePath: join(dir, "summary-empty.json"), tickMs: 15,
  });
  await until("empty-scan summary", () => eventsEmpty.some((e) => e.reason.includes("SCAN summary")));
  const summariesEmpty = eventsEmpty.filter((e) => e.reason.includes("SCAN summary"));
  check("summary: exactly one SCAN summary per scan (empty book)", summariesEmpty.length === 1, `got ${summariesEmpty.length}`);
  const sEmpty = summariesEmpty[0]!;
  check("summary: empty scan counts read 0/0/0", sEmpty.reason.includes("fetched 0 non-combo markets across 1 page(s)") && sEmpty.reason.includes("edge candidates 0") && sEmpty.reason.includes("carry candidates 0") && sEmpty.reason.includes("entries: 0 mispricing + 0 carry") && sEmpty.reason.includes("vetoes: daily-cap 0, max-positions 0, sizing 0"), sEmpty.reason);
  check("fetch: getOpenMarkets asked for the 10,000-market paginated cap", kalshiEmpty.lastGetMarketsLimit === 10000, `got ${kalshiEmpty.lastGetMarketsLimit}`);

  // (b) a carry market triggers an entry, and the
  // summary counts it — one entry, one summary, counts matching.
  const carry500: KalshiMarket = {
    ticker: "KXC500",
    title: "Carry at the floor",
    yesBid: 0.84, yesAsk: 0.85, noBid: 0.15, noAsk: 0.16,
    lastPrice: 0.85, volume: 500,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
  };
  const kalshi500 = new FakeKalshi();
  kalshi500.markets = [carry500];
  const events500: FleetEvent[] = [];
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshi500 }, async (e) => { events500.push(e); }, new FakeControl(), {
    now: () => NOW, statePath: join(dir, "summary-500.json"), tickMs: 15,
  });
  await until("carry-500 entry order", () => kalshi500.createdOrders.some((o) => o.ticker === "KXC500" && o.action === "buy"));
  await until("carry-500 summary", () => events500.some((e) => e.reason.includes("SCAN summary")));
  const summaries500 = events500.filter((e) => e.reason.includes("SCAN summary"));
  check("summary: exactly one SCAN summary per scan (carry entry)", summaries500.length === 1, `got ${summaries500.length}`);
  const s500 = summaries500[0]!;
  check("summary: carry-500 counts match (1 fetched, 1 carry, 1 entry)", s500.reason.includes("fetched 1 non-combo markets across 1 page(s)") && s500.reason.includes("edge candidates 0") && s500.reason.includes("carry candidates 1") && s500.reason.includes("entries: 0 mispricing + 1 carry"), s500.reason);
}

// ------------------------------------------- 12: NO-side carry + caps at runner level
{
  // (a) NO-side carry entry: NO offered at 85¢, YES far below band.
  const noCarryMarket: KalshiMarket = {
    ticker: "KXNOCARRY", title: "NO carry market",
    yesBid: 0.14, yesAsk: 0.15, noBid: 0.84, noAsk: 0.85,
    lastPrice: 0.15, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
  };
  const kalshiNo = new FakeKalshi();
  kalshiNo.markets = [noCarryMarket];
  const eventsNo: FleetEvent[] = [];
  const noPath = join(dir, "carry-no.json");
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshiNo }, async (e) => { eventsNo.push(e); }, new FakeControl(), {
    now: () => NOW, statePath: noPath, tickMs: 15,
  });
  await until("NO carry entry order", () => kalshiNo.createdOrders.some((o) => o.ticker === "KXNOCARRY" && o.action === "buy"));
  const noBuy = kalshiNo.createdOrders.find((o) => o.ticker === "KXNOCARRY")!;
  check("carry NO runner: NO buy at the 85¢ offer, flat-cap count", noBuy.side === "no" && noBuy.price === 0.85 && noBuy.count === 352, `side=${noBuy.side} price=${noBuy.price} count=${noBuy.count}`);
  check("carry NO runner: decision record says CARRY NO", eventsNo.some((e) => e.symbol === "KXNOCARRY" && e.reason.includes("CARRY NO signal")));
  await until("NO carry position tracked", () => readState(noPath).kalshi?.KXNOCARRY !== undefined);
  const noPos = readState(noPath).kalshi.KXNOCARRY;
  check("carry NO runner: position side=no, entryKind=carry", noPos.side === "no" && noPos.entryKind === "carry", `side=${noPos.side} kind=${noPos.entryKind}`);
  await sleep(300);
  check("carry NO runner: no edge-closed exit on a NO carry position", !kalshiNo.createdOrders.some((o) => o.ticker === "KXNOCARRY" && o.action === "sell"));

  // (b) held on one side blocks the other side (and mispricing-held
  // blocks carry): seed a held NO position, offer YES in-band.
  const kalshiHeldNo = new FakeKalshi();
  kalshiHeldNo.markets = [{
    ticker: "KXHELDNO", title: "Held NO market",
    yesBid: 0.84, yesAsk: 0.85, noBid: 0.15, noAsk: 0.16,
    lastPrice: 0.85, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
  }];
  const heldNoPath = join(dir, "carry-held-no.json");
  writeFileSync(heldNoPath, JSON.stringify({
    startCapital: 10000, cryptoRealized: 0, kalshiRealized: 0,
    realizedByDay: {}, crypto: {},
    kalshi: {
      KXHELDNO: {
        ticker: "KXHELDNO", title: "Held NO market", side: "no", count: 100,
        entryPrice: 0.85, anchor: 0.15, entryKind: "carry",
        entryDate: "2026-12-18",
        closeTime: kalshiHeldNo.markets[0]!.closeTime,
        decisionId: "polycrypt9000-1",
      },
    },
    pendingCrypto: [], pendingKalshi: [],
    lastCryptoHour: null, lastKalshiScanKey: null, shadowNoteDate: null,
    kalshiMissingNoted: false, decisionCounter: 1,
  }));
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshiHeldNo }, async () => undefined, new FakeControl(), {
    now: () => NOW, statePath: heldNoPath, tickMs: 15,
  });
  await sleep(400);
  check("carry: market held on NO side is not re-entered on YES", kalshiHeldNo.createdOrders.length === 0, `got ${kalshiHeldNo.createdOrders.length} orders`);

  // (c) 10-position cap binds carry: seed 10 held positions, offer a
  // fresh in-band market — veto, no order.
  const kalshiFull = new FakeKalshi();
  kalshiFull.markets = [{
    ticker: "KXFRESH", title: "Fresh carry market",
    yesBid: 0.84, yesAsk: 0.85, noBid: 0.15, noAsk: 0.16,
    lastPrice: 0.85, volume: 5000,
    closeTime: new Date(NOW.getTime() + 72 * 3_600_000).toISOString(),
    status: "active", result: null,
  }];
  const fullPath = join(dir, "carry-full.json");
  const seeded: Record<string, unknown> = {};
  for (let i = 0; i < 10; i++) {
    seeded[`KXSEED${i}`] = {
      ticker: `KXSEED${i}`, title: `Seed ${i}`, side: "yes", count: 10,
      entryPrice: 0.5, anchor: 0.5, entryKind: "mispricing",
      entryDate: "2026-12-18",
      closeTime: new Date(NOW.getTime() + 240 * 3_600_000).toISOString(),
      decisionId: `polycrypt9000-${i + 1}`,
    };
  }
  writeFileSync(fullPath, JSON.stringify({
    startCapital: 10000, cryptoRealized: 0, kalshiRealized: 0,
    realizedByDay: {}, crypto: {}, kalshi: seeded,
    pendingCrypto: [], pendingKalshi: [],
    lastCryptoHour: null, lastKalshiScanKey: null, shadowNoteDate: null,
    kalshiMissingNoted: false, decisionCounter: 10,
  }));
  const eventsFull: FleetEvent[] = [];
  startPolyCryptTrader(polyBot, { alpaca: new FakeAlpaca(), kalshi: kalshiFull }, async (e) => { eventsFull.push(e); }, new FakeControl(), {
    now: () => NOW, statePath: fullPath, tickMs: 15,
  });
  await until("max-positions veto summary", () => eventsFull.some((e) => e.reason.includes("SCAN summary")));
  check("carry: 10-position cap vetoes carry entry (no order)", kalshiFull.createdOrders.length === 0 && eventsFull.some((e) => e.reason.includes("vetoes: daily-cap 0, max-positions 1")), `orders=${kalshiFull.createdOrders.length}`);
}

await sleep(50);
console.log(`\n${passed}/${passed + failed} checks passed`);
if (failures.length) console.log(`failures: ${failures.join("; ")}`);
process.exit(failed === 0 ? 0 : 1);
