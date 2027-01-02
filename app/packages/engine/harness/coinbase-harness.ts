/**
 * v54 / PM16 + v55 / PM17 harness — Coinbase live adapter +
 * Snapback-style crypto mean reversion (timeframe + entry-mode
 * params, daily z-only paper preset), mocks only (no network,
 * no real keys):
 *
 *   1. ES256 JWT: header kid/nonce, claims sub/iss/uri, signature
 *      verifies against a generated EC keypair; query strings are
 *      stripped from the uri claim
 *   2. order bodies: buy = quote_size USD, sell = base_size tracked
 *      qty, decimal strings never use exponent notation
 *   3. adapter over mock fetch: balances, price, candles, buy/sell/
 *      get/cancel hit the right paths with Bearer auth; a rejected
 *      order throws with the venue message
 *   4. mean-reversion strategy: z-entry, RSI entry, entry modes
 *      (z_only ignores RSI, rsi_only, z_and_rsi), timeframe
 *      aggregation + bar latch, trend filter veto, homing pigeon,
 *      exits (stop/take-profit/max-hold-bars/mean overshoot +
 *      below-mean guard)
 *   5. live gate: every layer required (bot, CONNECTED ceiling,
 *      env opt-in, keys); paper defaults refuse
 *   6. params: crypto params in schema, daily z-only presets read
 *      back, schema defaults stay 1h/z-or-RSI, enum validation,
 *      unknown/kill/mode keys rejected by validation
 *
 * Run: npx tsx harness/coinbase-harness.ts (from packages/engine)
 */
import { generateKeyPairSync, verify } from "node:crypto";
import { readBotParams, validateParamValues } from "@fleet/shared";
import {
  buildCoinbaseJwt,
  coinbaseKeysConfigured,
  coinbaseMarketOrderBody,
  coinbaseProductId,
  createCoinbaseClient,
  decimalString,
} from "../src/coinbase.js";
import {
  aggregateBars,
  barZScore,
  cryptoBarKey,
  evaluateCryptoMeanReversionEntry,
  evaluateCryptoMeanReversionExit,
  type CryptoMeanReversionParams,
} from "../src/crypto-mean-reversion.js";
import type { TimedBar } from "../src/indicators.js";
import { resolveCoinbaseLive } from "../src/venue.js";
import type { BotConfig } from "@fleet/shared";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
}

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const keyName = "organizations/test-org/apiKeys/test-key";

// 1. JWT
const jwt = buildCoinbaseJwt({
  keyName, privateKeyPem: pem, method: "GET",
  path: "/api/v3/brokerage/accounts?limit=250", nowSeconds: 1_700_000_000, nonce: "abc123",
});
const [h, p, sig] = jwt.split(".");
const header = JSON.parse(Buffer.from(h!, "base64url").toString());
const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
check("jwt header alg/kid/nonce", header.alg === "ES256" && header.kid === keyName && header.nonce === "abc123");
check("jwt claims sub/iss/exp", payload.sub === keyName && payload.iss === "cdp" && payload.exp - payload.nbf === 120);
check("jwt uri strips query", payload.uri === "GET api.coinbase.com/api/v3/brokerage/accounts", payload.uri);
check("jwt signature verifies (ieee-p1363)",
  verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url")));

// 2. Order bodies
const buy = coinbaseMarketOrderBody({ productId: "BTC-USD", side: "BUY", clientOrderId: "x-1", quoteSizeUsd: 1500 });
check("buy body quote_size", JSON.stringify(buy).includes('"quote_size":"1500"') && !JSON.stringify(buy).includes("base_size"));
const sell = coinbaseMarketOrderBody({ productId: "BTC-USD", side: "SELL", clientOrderId: "x-2", baseSizeQty: 0.00000001 });
check("sell body base_size no exponent", JSON.stringify(sell).includes('"base_size":"0.00000001"'), JSON.stringify(sell));
check("decimalString trims", decimalString(1.50000000) === "1.5" && decimalString(95, 2) === "95");
check("product id", coinbaseProductId("BTC/USD") === "BTC-USD");
let threw = false;
try { coinbaseMarketOrderBody({ productId: "BTC-USD", side: "SELL", clientOrderId: "x", quoteSizeUsd: 10 }); } catch { threw = true; }
check("sell without base_size throws", threw);

// 3. Adapter over mock fetch
const calls: { url: string; method: string; auth: string; body: string }[] = [];
const mockFetch = (async (url: string, init: RequestInit) => {
  calls.push({
    url: String(url), method: init.method ?? "GET",
    auth: String((init.headers as Record<string, string>).Authorization ?? ""),
    body: String(init.body ?? ""),
  });
  const u = String(url);
  const json = (obj: unknown) => new Response(JSON.stringify(obj), { status: 200 });
  if (u.includes("/accounts")) return json({ accounts: [
    { currency: "USD", available_balance: { value: "5000.00" }, hold: { value: "0" } },
    { currency: "BTC", available_balance: { value: "0.5" }, hold: { value: "0.1" } },
  ]});
  if (u.includes("/candles")) return json({ candles: [
    { start: "1700003600", open: "101", high: "102", low: "100", close: "101.5", volume: "12" },
    { start: "1700000000", open: "100", high: "101", low: "99", close: "100.5", volume: "10" },
  ]});
  if (u.endsWith("/orders") && init.method === "POST") {
    const body = JSON.parse(String(init.body));
    if (body.client_order_id === "reject-me") {
      return json({ success: false, error_response: { error: "INSUFFICIENT_FUND", message: "not enough USD" } });
    }
    return json({ success: true, order_id: "ord-1" });
  }
  if (u.includes("/orders/historical/")) return json({ order: {
    order_id: "ord-1", product_id: "BTC-USD", side: "BUY", status: "FILLED",
    filled_size: "0.015", average_filled_price: "100000", filled_value: "1500",
  }});
  if (u.includes("/batch_cancel")) return json({ results: [{ success: true }] });
  if (u.includes("/products/BTC-USD")) return json({ product_id: "BTC-USD", price: "100250.50" });
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const client = createCoinbaseClient({ keyName, privateKeyPem: pem, fetchFn: mockFetch })!;
const balances = await client.getBalances();
check("balances parsed", balances.find((b) => b.currency === "USD")?.available === 5000 && balances.find((b) => b.currency === "BTC")?.hold === 0.1);
check("bearer auth sent", calls.every((c) => c.auth.startsWith("Bearer eyJ")));
check("price parsed", (await client.getLatestPrice("BTC-USD")) === 100250.5);
const candles = await client.getHourlyCandles("BTC-USD", new Date(1_700_000_000_000).toISOString());
check("candles ascending + ONE_HOUR", candles.length === 2 && candles[0]!.close === 100.5 && calls.some((c) => c.url.includes("granularity=ONE_HOUR")));
const dailyCandles = await client.getCandles!("BTC-USD", new Date(1_700_000_000_000).toISOString(), "ONE_DAY");
check("daily candles ONE_DAY granularity", dailyCandles.length === 2 && calls.some((c) => c.url.includes("granularity=ONE_DAY")));
const fourHourCandles = await client.getCandles!("BTC-USD", new Date(1_700_000_000_000).toISOString(), "FOUR_HOUR");
check("4h candles FOUR_HOUR granularity", fourHourCandles.length === 2 && calls.some((c) => c.url.includes("granularity=FOUR_HOUR")));
const filled = await client.marketBuyUsd("BTC-USD", 1500, "buy-1");
check("buy reconciles via historical read", filled.status === "FILLED" && filled.filledQty === 0.015 && filled.filledAvgPrice === 100000);
check("buy request quote_size", calls.some((c) => c.body.includes('"quote_size":"1500"')));
await client.marketSellQty("BTC-USD", 0.015, "sell-1");
check("sell request base_size tracked qty", calls.some((c) => c.body.includes('"base_size":"0.015"')));
await client.cancelOrder("ord-1");
check("cancel hits batch_cancel", calls.some((c) => c.url.includes("/orders/batch_cancel")));
let rejectMsg = "";
try { await client.marketBuyUsd("BTC-USD", 10, "reject-me"); } catch (e) { rejectMsg = String(e); }
check("rejected order throws venue message", rejectMsg.includes("not enough USD"), rejectMsg);
check("no transfer/withdraw calls", !calls.some((c) => /transfer|withdraw|convert/i.test(c.url)));
check("keys configured check", coinbaseKeysConfigured({ COINBASE_API_KEY_NAME: "k", COINBASE_API_PRIVATE_KEY: "p" } as NodeJS.ProcessEnv)
  && !coinbaseKeysConfigured({} as NodeJS.ProcessEnv));
check("client null without keys", createCoinbaseClient({ keyName: "", privateKeyPem: "" }) === null);

// 4. Strategy
const mr: CryptoMeanReversionParams = {
  timeframe: "1h", entryMode: "z_or_rsi",
  zEntry: -2, rsiPeriod: 2, rsiEntry: 10, meanPeriod: 20, meanExitZ: 0.5,
  takeProfitPct: 8.1, stopLossPct: 5, maxHoldBars: 20,
  trendFilterEnabled: true, trendPeriod: 200, homingPigeonEnabled: true,
};
function hourlyBars(closes: number[]): TimedBar[] {
  return closes.map((close, i) => ({
    timestamp: new Date(1_700_000_000_000 + i * 3_600_000).toISOString(),
    open: close, high: close + 0.2, low: close - 0.2, close, volume: 100,
  }));
}
// 220 bars in an uptrend, then a sharp hourly dip below the mean.
const uptrend = Array.from({ length: 220 }, (_, i) => 100 + i * 0.1);
const dip = [...uptrend.slice(0, -1), uptrend[uptrend.length - 1]! - 6];
const dipSignal = evaluateCryptoMeanReversionEntry(hourlyBars(dip), mr);
check("z/rsi dip entry fires in uptrend", dipSignal !== null, JSON.stringify(dipSignal));
check("dip entry below mean", dipSignal?.belowMean === true);
// Same dip in a downtrend: trend filter vetoes.
const downtrend = Array.from({ length: 220 }, (_, i) => 160 - i * 0.2);
const downDip = [...downtrend.slice(0, -1), downtrend[downtrend.length - 1]! - 6];
check("trend filter vetoes downtrend dip", evaluateCryptoMeanReversionEntry(hourlyBars(downDip), mr) === null);
check("trend filter off allows it",
  evaluateCryptoMeanReversionEntry(hourlyBars(downDip), { ...mr, trendFilterEnabled: false }) !== null);
// Calm tape: no signal.
check("calm tape no entry", evaluateCryptoMeanReversionEntry(hourlyBars(uptrend), mr) === null);
const z = barZScore(dip, 20);
check("z-score negative on dip", z !== null && z.z < -2, String(z?.z));
// Entry modes (v55/PM17): small two-step dip — RSI(2) oversold
// but z above -2, so z_only must ignore it and rsi_only fire.
const rsiDip = [...uptrend.slice(0, -2), uptrend[uptrend.length - 2]! - 0.5, uptrend[uptrend.length - 1]! - 1.0];
const rsiZ = barZScore(rsiDip, 20);
check("rsi-dip fixture: z above entry", rsiZ !== null && rsiZ.z > -2, String(rsiZ?.z));
check("z_only ignores RSI dip",
  evaluateCryptoMeanReversionEntry(hourlyBars(rsiDip), { ...mr, entryMode: "z_only", homingPigeonEnabled: false }) === null);
check("rsi_only fires on RSI dip",
  evaluateCryptoMeanReversionEntry(hourlyBars(rsiDip), { ...mr, entryMode: "rsi_only", homingPigeonEnabled: false })?.trigger === "rsi");
check("z_and_rsi requires both (rsi-only dip refused)",
  evaluateCryptoMeanReversionEntry(hourlyBars(rsiDip), { ...mr, entryMode: "z_and_rsi", homingPigeonEnabled: false }) === null);
check("z_and_rsi fires when both hit",
  evaluateCryptoMeanReversionEntry(hourlyBars(dip), { ...mr, entryMode: "z_and_rsi" })?.trigger === "z-score+rsi");
check("z_only fires on z dip (daily preset shape)",
  evaluateCryptoMeanReversionEntry(hourlyBars(dip), { ...mr, timeframe: "1d", entryMode: "z_only" })?.trigger === "z-score");
// Timeframe aggregation: 48 hourly bars from UTC midnight -> 2 daily, 12 4h.
const aggBase = Date.UTC(2027, 0, 1);
const aggHourly: TimedBar[] = Array.from({ length: 48 }, (_, i) => ({
  timestamp: new Date(aggBase + i * 3_600_000).toISOString(),
  open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i, volume: 10,
}));
const aggDaily = aggregateBars(aggHourly, "1d");
check("aggregate 1d buckets", aggDaily.length === 2 && aggDaily[0]!.open === 100
  && aggDaily[0]!.close === 123.5 && aggDaily[0]!.high === 124 && aggDaily[0]!.volume === 240
  && aggDaily[1]!.timestamp === new Date(aggBase + 86_400_000).toISOString());
check("aggregate 4h buckets", aggregateBars(aggHourly, "4h").length === 12);
check("aggregate 1h passthrough", aggregateBars(aggHourly, "1h") === aggHourly);
// Bar latch: same key all day on 1d, rolls at UTC midnight; hourly rolls hourly.
check("bar latch daily stable + rolls",
  cryptoBarKey(aggBase + 3_600_000, "1d") === cryptoBarKey(aggBase + 23 * 3_600_000, "1d")
  && cryptoBarKey(aggBase + 25 * 3_600_000, "1d") !== cryptoBarKey(aggBase + 3_600_000, "1d"));
check("bar latch hourly rolls",
  cryptoBarKey(aggBase + 3_600_000, "1h") !== cryptoBarKey(aggBase + 2 * 3_600_000, "1h"));
// Exits
const t0 = 1_700_000_000_000;
const exitBase = { entryPrice: 100, entryTimeMs: t0, entryBelowMean: true, bars: [] as TimedBar[], nowMs: t0 + 3_600_000 };
check("stop exit", evaluateCryptoMeanReversionExit({ ...exitBase, price: 94 }, mr)?.includes("stop") === true);
check("take profit exit", evaluateCryptoMeanReversionExit({ ...exitBase, price: 109 }, mr)?.includes("take profit") === true);
check("max hold bars exit (1h)", evaluateCryptoMeanReversionExit({ ...exitBase, price: 101, nowMs: t0 + 21 * 3_600_000 }, mr)?.includes("max hold") === true);
check("max hold bars exit (1d: 20 bars = 20 days, not 20h)",
  evaluateCryptoMeanReversionExit({ ...exitBase, price: 101, nowMs: t0 + 21 * 3_600_000 }, { ...mr, timeframe: "1d" }) === null
  && evaluateCryptoMeanReversionExit({ ...exitBase, price: 101, nowMs: t0 + 21 * 86_400_000 }, { ...mr, timeframe: "1d" })?.includes("20 bars") === true);
check("no exit mid-range", evaluateCryptoMeanReversionExit({ ...exitBase, price: 101 }, mr) === null);
// Mean overshoot: bars recovering above mean + 0.5 SD.
const recover = [...Array.from({ length: 19 }, () => 100), 103];
check("mean overshoot exit", evaluateCryptoMeanReversionExit(
  { ...exitBase, price: 103, bars: hourlyBars(recover) }, mr)?.includes("mean overshoot") === true);
check("mean exit guard: not below-mean entry",
  evaluateCryptoMeanReversionExit({ ...exitBase, entryBelowMean: false, price: 103, bars: hourlyBars(recover) }, mr) === null);

// 5. Live gate
const bot = (mode: string, codename = "polycrypt9000"): BotConfig => ({
  name: "PolyCrypt9000", codename, enabled: true, mode, market: "", broker: "",
  strategy: "", viz: { color: "", form: "", avatar_accessory: "" },
  rules: {}, risk: {}, philosophy: "", sourcePath: "", raw: {},
});
const envOn = { COINBASE_LIVE_ENABLED: "true" } as NodeJS.ProcessEnv;
check("gate passes when all layers agree", resolveCoinbaseLive(bot("connected"), "connected", envOn, true).ok);
check("gate refuses paper ceiling", !resolveCoinbaseLive(bot("connected"), "paper", envOn, true).ok);
check("gate refuses bot not connected", !resolveCoinbaseLive(bot("paper + shadow"), "connected", envOn, true).ok);
check("gate refuses without env opt-in", !resolveCoinbaseLive(bot("connected"), "connected", {} as NodeJS.ProcessEnv, true).ok);
check("gate refuses without keys", !resolveCoinbaseLive(bot("connected"), "connected", envOn, false).ok);
check("gate refuses other bots", !resolveCoinbaseLive(bot("connected", "snapback"), "connected", envOn, true).ok);

// 6. Params
const presetBot = bot("paper + shadow");
presetBot.rules = {
  crypto_mean_reversion_enabled: true, crypto_timeframe: "1d", crypto_entry_mode: "z_only",
  crypto_z_entry: -2.0, crypto_rsi_period: 2, crypto_rsi_entry: 10,
  crypto_mean_period: 20, crypto_mean_exit_z: 0.5, crypto_take_profit_pct: 8.1,
  crypto_max_hold_hours: 20, crypto_trend_filter_enabled: true,
  crypto_trend_period: 200, crypto_homing_pigeon_enabled: true,
};
presetBot.risk = { crypto_stop_loss_pct: 5, crypto_min_notional: 95, crypto_max_position_pct: 15, crypto_max_positions: 3, allocation_usd: 1000 };
const values = readBotParams(presetBot);
check("presets read back (daily z-only)", values.crypto_timeframe === "1d" && values.crypto_entry_mode === "z_only"
  && values.crypto_mean_exit_z === 0.5 && values.crypto_take_profit_pct === 8.1
  && values.crypto_max_hold_hours === 20 && values.crypto_z_entry === -2 && values.allocation_usd === 1000);
const defaults = readBotParams(bot("paper + shadow"));
check("schema defaults backward-compatible (1h z-or-rsi)",
  defaults.crypto_timeframe === "1h" && defaults.crypto_entry_mode === "z_or_rsi");
const badEnum = validateParamValues("polycrypt9000",
  { crypto_timeframe: "15m", crypto_entry_mode: "sometimes" }, values);
check("enum values validated", !badEnum.ok && badEnum.errors.length === 2, badEnum.errors.join("; "));
const goodEnum = validateParamValues("polycrypt9000",
  { crypto_timeframe: "4h", crypto_entry_mode: "z_and_rsi" }, values);
check("enum update validates", goodEnum.ok && goodEnum.merged.crypto_timeframe === "4h"
  && goodEnum.merged.crypto_entry_mode === "z_and_rsi");
const bad = validateParamValues("polycrypt9000",
  { kill_switch: true, mode: "connected", crypto_z_entry: -9 }, values);
check("kill/mode keys rejected, range enforced", !bad.ok && bad.errors.length === 3, bad.errors.join("; "));
const good = validateParamValues("polycrypt9000", { crypto_max_hold_hours: 48 }, values);
check("panel param update validates", good.ok && good.merged.crypto_max_hold_hours === 48);


// 7. Runner level: live Coinbase client (fake) + hourly MR dip +
// allocation ceiling. Allocation $1,000 preset in the bot file:
// sizing = min(15% of $1,000, $500 sleeve) = $150 USD buy.
{
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { startPolyCryptTrader } = await import("../src/polycrypt.js");
  const buys: { productId: string; usd: number }[] = [];
  const sells: { productId: string; qty: number }[] = [];
  const NOW = new Date("2027-01-01T12:00:00Z");
  const dipBars: TimedBar[] = Array.from({ length: 240 }, (_, i) => {
    const close = i === 239 ? 100 + 239 * 0.1 - 6 : 100 + i * 0.1;
    return {
      timestamp: new Date(NOW.getTime() - (240 - i) * 3_600_000).toISOString(),
      open: close, high: close + 0.2, low: close - 0.2, close, volume: 100,
    };
  });
  let orderSeq = 0;
  const fakeCoinbase = {
    async getBalances() {
      return [
        { currency: "USD", available: 5000, hold: 0 },
        { currency: "BTC", available: 2, hold: 0 }, // User's own — foreign
      ];
    },
    async getLatestPrice() { return dipBars[dipBars.length - 1]!.close; },
    async getHourlyCandles(productId: string) {
      return productId === "BTC-USD" ? dipBars : dipBars.map((b) => ({ ...b, close: 50, open: 50, high: 50.1, low: 49.9 }));
    },
    async marketBuyUsd(productId: string, usd: number) {
      buys.push({ productId, usd });
      return { id: `cb-${++orderSeq}`, productId, side: "BUY", status: "OPEN", filledQty: 0, filledAvgPrice: null, filledValueUsd: null };
    },
    async marketSellQty(productId: string, qty: number) {
      sells.push({ productId, qty });
      return { id: `cb-${++orderSeq}`, productId, side: "SELL", status: "OPEN", filledQty: 0, filledAvgPrice: null, filledValueUsd: null };
    },
    async getOrder(id: string) {
      return { id, productId: "BTC-USD", side: "BUY", status: "FILLED", filledQty: 1.25, filledAvgPrice: 120, filledValueUsd: 150 };
    },
    async cancelOrder() { return undefined; },
  };
  const liveBot = bot("connected");
  liveBot.rules = { ...presetBot.rules, crypto_timeframe: "1h", crypto_entry_mode: "z_or_rsi" };
  liveBot.risk = { ...presetBot.risk };
  const events: { reason: string }[] = [];
  const statePath = join(mkdtempSync(join(tmpdir(), "coinbase-harness-")), "state.json");
  startPolyCryptTrader(
    liveBot,
    { alpaca: null, kalshi: null, coinbase: fakeCoinbase },
    async (e) => { events.push(e as { reason: string }); },
    {
      isHalted: () => false,
      drainLiquidations: () => [],
      reportLiquidation: async () => undefined,
    } as never,
    { now: () => NOW, statePath, tickMs: 60_000 },
  );
  await new Promise((r) => setTimeout(r, 300));
  check("runner: one live USD buy on the dip", buys.length === 1 && buys[0]!.productId === "BTC-USD", JSON.stringify(buys));
  check("runner: allocation-capped sizing $150", buys[0]?.usd === 150, JSON.stringify(buys));
  check("runner: LIVE (Coinbase) decision record", events.some((e) => e.reason.includes("LIVE (Coinbase)") && e.reason.includes("mean reversion")));
  check("runner: no sell of foreign balance", sells.length === 0);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  check("runner: pending coinbase entry tracked", state.pendingCrypto?.[0]?.venue === "coinbase" && state.pendingCrypto?.[0]?.usdAmount === 150);
  check("runner: bar latch stamped", String(state.lastCryptoHour).startsWith("1h:"), String(state.lastCryptoHour));
}

console.log(`\ncoinbase-harness: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
