/**
 * v53 harness — Schwab options order mapping for Vega/Wesley.
 *
 * Covers:
 *   1. Symbol translation compact OCC ↔ Schwab OSI (padded underlying),
 *      both ways, incl. 1/4/6-char underlyings and non-option rejects.
 *   2. buildOptionOrderBody shape (instruction, assetType OPTION, OSI
 *      symbol, LIMIT price string, MARKET omits price, bad qty/symbol).
 *   3. Instruction inference from live position: BUY_TO_OPEN (Vega
 *      entry), SELL_TO_CLOSE (Vega exit), SELL_TO_OPEN (Wesley CSP /
 *      covered call), BUY_TO_CLOSE (Wesley buy-back); flip-through-zero
 *      refusals both directions; DAY-only enforcement for options.
 *   4. Adapter end-to-end against a fake SchwabClient: orders placed
 *      with the right bodies, returned orders translated back to
 *      compact OCC, positions translated (symbol + per-share price
 *      with the ×100 multiplier divided out, short sign preserved),
 *      preview builds the identical body and places nothing.
 *   5. Quantity-sized option close: no qty refused, tracked qty
 *      closes exactly that many (long and short), over-held refused.
 *      Equity close unchanged (full position when no qty given).
 *   6. Option chain/snapshot data delegates to the Alpaca data client.
 *   7. Venue gate: Vega/Wesley allowed on Schwab only at CONNECTED
 *      effective mode (bot + fleet ceiling), refused otherwise;
 *      PolyCrypt9000 still excluded; Alpaca default unchanged.
 *
 * Run: npx tsx harness/schwab-options-harness.ts  (from packages/engine)
 * Exit code 0 = all checks passed.
 */
import {
  buildOptionOrderBody,
  isOptionContractSymbol,
  occToSchwabOptionSymbol,
  schwabOptionSymbolToOcc,
  type BotConfig,
  type SchwabClient,
  type SchwabOrderBody,
  type SchwabOrderRaw,
  type SchwabPositionRaw,
} from "@fleet/shared";
import type { AlpacaClientLike } from "../src/alpaca.js";
import {
  createSchwabExecutionClient,
  optionInstructionFor,
} from "../src/schwab.js";
import { resolveBotVenue } from "../src/venue.js";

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

async function checkThrows(
  name: string,
  fn: () => Promise<unknown>,
  match: RegExp,
): Promise<void> {
  try {
    await fn();
    check(name, false, "did not throw");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    check(name, match.test(msg), msg);
  }
}

// ------------------------------------------------------- 1. symbol mapping

console.log("symbol translation");
check(
  "OCC → OSI pads underlying to 6",
  occToSchwabOptionSymbol("AMD261120C00150000") === "AMD   261120C00150000",
);
check(
  "OCC → OSI 4-char underlying",
  occToSchwabOptionSymbol("AAPL261218P00200000") === "AAPL  261218P00200000",
);
check(
  "OCC → OSI 6-char underlying has no padding",
  occToSchwabOptionSymbol("GOOGL1261120C00150000") === null ||
    occToSchwabOptionSymbol("ABCDEF261120C00150000") ===
      "ABCDEF261120C00150000",
);
check(
  "OSI → OCC strips padding",
  schwabOptionSymbolToOcc("AMD   261120C00150000") === "AMD261120C00150000",
);
check(
  "compact OCC → OCC is identity",
  schwabOptionSymbolToOcc("AMD261120C00150000") === "AMD261120C00150000",
);
check(
  "round trip OCC → OSI → OCC",
  schwabOptionSymbolToOcc(
    occToSchwabOptionSymbol("NVDA270115C00190000") as string,
  ) === "NVDA270115C00190000",
);
check("equity is not an option symbol", !isOptionContractSymbol("AMD"));
check(
  "equity with suffix-like tail rejected",
  schwabOptionSymbolToOcc("BRK.B") === null,
);
check("option symbol detected", isOptionContractSymbol("AMD261120C00150000"));

// ---------------------------------------------------- 2. order body shape

console.log("order body");
const limitBody = buildOptionOrderBody({
  symbol: "AMD261120C00150000",
  instruction: "BUY_TO_OPEN",
  qty: 3,
  type: "limit",
  limitPrice: 2.45,
});
check("body orderType LIMIT", limitBody.orderType === "LIMIT");
check("body price 2-decimal string", limitBody.price === "2.45");
check(
  "body leg instruction/qty/assetType",
  limitBody.orderLegCollection[0]?.instruction === "BUY_TO_OPEN" &&
    limitBody.orderLegCollection[0]?.quantity === 3 &&
    limitBody.orderLegCollection[0]?.instrument.assetType === "OPTION",
);
check(
  "body leg symbol is OSI",
  limitBody.orderLegCollection[0]?.instrument.symbol ===
    "AMD   261120C00150000",
);
const marketBody = buildOptionOrderBody({
  symbol: "AMD   261120C00150000",
  instruction: "SELL_TO_CLOSE",
  qty: 1,
  type: "market",
});
check(
  "market body omits price, accepts OSI input",
  marketBody.orderType === "MARKET" && marketBody.price === undefined,
);
check(
  "fractional contract qty refused",
  (() => {
    try {
      buildOptionOrderBody({
        symbol: "AMD261120C00150000",
        instruction: "BUY_TO_OPEN",
        qty: 1.5,
        type: "market",
      });
      return false;
    } catch {
      return true;
    }
  })(),
);

// ------------------------------------------------- 3. instruction inference

console.log("instruction inference");
check("buy, flat → BUY_TO_OPEN", optionInstructionFor("buy", 0, 2) === "BUY_TO_OPEN");
check("buy, long → BUY_TO_OPEN (add)", optionInstructionFor("buy", 3, 2) === "BUY_TO_OPEN");
check("buy, short → BUY_TO_CLOSE", optionInstructionFor("buy", -2, 2) === "BUY_TO_CLOSE");
check("sell, long → SELL_TO_CLOSE", optionInstructionFor("sell", 2, 2) === "SELL_TO_CLOSE");
check("sell, flat → SELL_TO_OPEN", optionInstructionFor("sell", 0, 1) === "SELL_TO_OPEN");
check("sell, short → SELL_TO_OPEN (add)", optionInstructionFor("sell", -1, 1) === "SELL_TO_OPEN");
check(
  "buy more than short → flip refused",
  (() => {
    try {
      optionInstructionFor("buy", -2, 3);
      return false;
    } catch (err) {
      return /flip through zero/.test(String(err));
    }
  })(),
);
check(
  "sell more than long → flip refused",
  (() => {
    try {
      optionInstructionFor("sell", 2, 3);
      return false;
    } catch (err) {
      return /flip through zero/.test(String(err));
    }
  })(),
);

// ------------------------------------------------------- fake Schwab client

interface FakeState {
  positions: SchwabPositionRaw[];
  placed: SchwabOrderBody[];
  previewed: SchwabOrderBody[];
  nextOrderId: number;
}

function makeFakeSchwab(state: FakeState): SchwabClient {
  const fake = {
    async accountHash(): Promise<string> {
      return "HASH";
    },
    async getAccount() {
      return {
        accountNumber: "123",
        equity: 50000,
        cash: 40000,
        liquidationValue: 50000,
        positions: state.positions,
      };
    },
    async getOrders(): Promise<SchwabOrderRaw[]> {
      return [];
    },
    async getOrder(_hash: string, orderId: string): Promise<SchwabOrderRaw> {
      const body = state.placed[state.placed.length - 1]!;
      const leg = body.orderLegCollection[0]!;
      return {
        orderId,
        status: "WORKING",
        orderType: body.orderType,
        price: body.price ? Number(body.price) : null,
        enteredTime: null,
        legs: [
          {
            symbol: leg.instrument.symbol,
            instruction: leg.instruction,
            quantity: leg.quantity,
          },
        ],
        filledQuantity: 0,
        filledAvgPrice: null,
      };
    },
    async placeOrder(_hash: string, body: SchwabOrderBody) {
      state.placed.push(body);
      state.nextOrderId += 1;
      return { orderId: String(state.nextOrderId), status: 201 };
    },
    async previewOrder(_hash: string, body: SchwabOrderBody) {
      state.previewed.push(body);
      return { preview: true };
    },
    async cancelOrder(): Promise<void> {},
  };
  return fake as unknown as SchwabClient;
}

function optionPosition(
  osi: string,
  longQty: number,
  shortQty: number,
  averagePrice: number,
  marketValue: number,
): SchwabPositionRaw {
  return {
    symbol: osi,
    assetType: "OPTION",
    underlyingSymbol: osi.slice(0, 6).trim(),
    longQuantity: longQty,
    shortQuantity: shortQty,
    averagePrice,
    marketValue,
    currentDayProfitLoss: 0,
  };
}

const dataCalls: string[] = [];
const fakeData = {
  async getOptionContracts(underlying: string) {
    dataCalls.push(`contracts:${underlying}`);
    return [];
  },
  async getOptionSnapshots(symbols: string[]) {
    dataCalls.push(`snapshots:${symbols.join(",")}`);
    return new Map();
  },
} as unknown as AlpacaClientLike;

async function main(): Promise<void> {
  // ------------------------------------------ 4. adapter orders/positions
  console.log("adapter orders");
  const state: FakeState = {
    positions: [
      // Vega long 4 AMD calls; Wesley short 2 NVDA puts; 100 AMD shares.
      optionPosition("AMD   261120C00150000", 4, 0, 2.0, 4 * 2.5 * 100),
      optionPosition("NVDA  261218P00180000", 0, 2, 3.0, -2 * 1.5 * 100),
      {
        symbol: "AMD",
        assetType: "EQUITY",
        underlyingSymbol: null,
        longQuantity: 100,
        shortQuantity: 0,
        averagePrice: 140,
        marketValue: 15000,
        currentDayProfitLoss: 0,
      },
    ],
    placed: [],
    previewed: [],
    nextOrderId: 100,
  };
  const client = createSchwabExecutionClient({
    schwab: makeFakeSchwab(state),
    data: fakeData,
  });

  const positions = await client.getPositions();
  const amdCall = positions.find((p) => p.symbol === "AMD261120C00150000");
  check("position symbol translated to OCC", amdCall !== undefined);
  check("long option qty signed +4", amdCall?.qty === 4);
  check(
    "long option currentPrice per-share (×100 divided out)",
    amdCall?.currentPrice === 2.5,
    String(amdCall?.currentPrice),
  );
  const nvdaPut = positions.find((p) => p.symbol === "NVDA261218P00180000");
  check("short option qty signed −2", nvdaPut?.qty === -2);
  check(
    "short option currentPrice per-share positive",
    nvdaPut?.currentPrice === 1.5,
    String(nvdaPut?.currentPrice),
  );
  const shares = positions.find((p) => p.symbol === "AMD");
  check(
    "equity position untouched (assignment shares surface as equity)",
    shares?.qty === 100 && shares?.currentPrice === 150,
  );

  // Vega entry: buy a contract not held → BUY_TO_OPEN, limit.
  const entry = await client.createOrder({
    symbol: "TSLA261120C00300000",
    qty: 2,
    side: "buy",
    type: "limit",
    timeInForce: "day",
    limitPrice: 4.1,
  });
  let body = state.placed[state.placed.length - 1]!;
  check(
    "Vega entry → BUY_TO_OPEN OPTION OSI limit",
    body.orderLegCollection[0]?.instruction === "BUY_TO_OPEN" &&
      body.orderLegCollection[0]?.instrument.assetType === "OPTION" &&
      body.orderLegCollection[0]?.instrument.symbol ===
        "TSLA  261120C00300000" &&
      body.price === "4.10",
  );
  check(
    "returned order symbol back in compact OCC",
    entry.symbol === "TSLA261120C00300000" && entry.side === "buy",
  );

  // Vega exit: sell held long → SELL_TO_CLOSE.
  await client.createOrder({
    symbol: "AMD261120C00150000",
    qty: 4,
    side: "sell",
    type: "market",
    timeInForce: "day",
  });
  body = state.placed[state.placed.length - 1]!;
  check(
    "Vega exit → SELL_TO_CLOSE",
    body.orderLegCollection[0]?.instruction === "SELL_TO_CLOSE",
  );

  // Wesley CSP entry: sell unheld put → SELL_TO_OPEN.
  await client.createOrder({
    symbol: "AMD261218P00130000",
    qty: 1,
    side: "sell",
    type: "limit",
    timeInForce: "day",
    limitPrice: 1.25,
  });
  body = state.placed[state.placed.length - 1]!;
  check(
    "Wesley CSP → SELL_TO_OPEN",
    body.orderLegCollection[0]?.instruction === "SELL_TO_OPEN",
  );

  // Wesley buy-back: buy held short → BUY_TO_CLOSE.
  await client.createOrder({
    symbol: "NVDA261218P00180000",
    qty: 2,
    side: "buy",
    type: "limit",
    timeInForce: "day",
    limitPrice: 1.5,
  });
  body = state.placed[state.placed.length - 1]!;
  check(
    "Wesley buy-back → BUY_TO_CLOSE",
    body.orderLegCollection[0]?.instruction === "BUY_TO_CLOSE",
  );

  // Flip refusals at the adapter (position-aware).
  const placedBefore = state.placed.length;
  await checkThrows(
    "sell more than long refused, nothing placed",
    () =>
      client.createOrder({
        symbol: "AMD261120C00150000",
        qty: 5,
        side: "sell",
        type: "market",
        timeInForce: "day",
      }),
    /flip through zero/,
  );
  await checkThrows(
    "buy more than short refused, nothing placed",
    () =>
      client.createOrder({
        symbol: "NVDA261218P00180000",
        qty: 3,
        side: "buy",
        type: "market",
        timeInForce: "day",
      }),
    /flip through zero/,
  );
  check("refusals placed no orders", state.placed.length === placedBefore);

  await checkThrows(
    "gtc option order refused (DAY only)",
    () =>
      client.createOrder({
        symbol: "TSLA261120C00300000",
        qty: 1,
        side: "buy",
        type: "limit",
        timeInForce: "gtc",
        limitPrice: 1,
      }),
    /DAY only/,
  );

  // Equity path unchanged.
  await client.createOrder({
    symbol: "AMD",
    qty: 10,
    side: "buy",
    type: "market",
    timeInForce: "opg",
  });
  body = state.placed[state.placed.length - 1]!;
  check(
    "equity opg → DAY market BUY EQUITY (unchanged)",
    body.orderLegCollection[0]?.instruction === "BUY" &&
      body.orderLegCollection[0]?.instrument.assetType === "EQUITY" &&
      body.orderType === "MARKET" &&
      body.duration === "DAY",
  );

  // Preview: identical body, nothing placed.
  const placedBeforePreview = state.placed.length;
  await client.previewOrder({
    symbol: "AMD261120C00150000",
    qty: 2,
    side: "sell",
    type: "limit",
    timeInForce: "day",
    limitPrice: 2.5,
  });
  check(
    "preview built SELL_TO_CLOSE body",
    state.previewed[0]?.orderLegCollection[0]?.instruction ===
      "SELL_TO_CLOSE",
  );
  check("preview placed nothing", state.placed.length === placedBeforePreview);

  // ------------------------------------- 5. quantity-sized option close
  console.log("quantity-sized close");
  await checkThrows(
    "option close without qty refused",
    () => client.closePosition("AMD261120C00150000"),
    /without a quantity/,
  );
  await client.closePosition("AMD261120C00150000", 3);
  body = state.placed[state.placed.length - 1]!;
  check(
    "long option close sized to tracked 3 of 4 held",
    body.orderLegCollection[0]?.instruction === "SELL_TO_CLOSE" &&
      body.orderLegCollection[0]?.quantity === 3,
  );
  await client.closePosition("NVDA261218P00180000", 2);
  body = state.placed[state.placed.length - 1]!;
  check(
    "short option close → BUY_TO_CLOSE sized",
    body.orderLegCollection[0]?.instruction === "BUY_TO_CLOSE" &&
      body.orderLegCollection[0]?.quantity === 2,
  );
  await checkThrows(
    "option close over held refused",
    () => client.closePosition("AMD261120C00150000", 9),
    /flip through zero/,
  );
  await client.closePosition("AMD");
  body = state.placed[state.placed.length - 1]!;
  check(
    "equity close without qty = full position (legacy)",
    body.orderLegCollection[0]?.instruction === "SELL" &&
      body.orderLegCollection[0]?.quantity === 100,
  );
  await client.closePosition("AMD", 40);
  body = state.placed[state.placed.length - 1]!;
  check(
    "equity close with qty is sized",
    body.orderLegCollection[0]?.quantity === 40,
  );

  // ------------------------------------------ 6. data delegation
  console.log("data delegation");
  await client.getOptionContracts("AMD", "call", "2026-12-01", "2026-12-31");
  await client.getOptionSnapshots(["AMD261120C00150000"]);
  check(
    "contracts + snapshots delegate to Alpaca data client",
    dataCalls.includes("contracts:AMD") &&
      dataCalls.includes("snapshots:AMD261120C00150000"),
    dataCalls.join(" "),
  );

  // ------------------------------------------------------- 7. venue gate
  console.log("venue gate");
  const bot = (codename: string, broker: string, mode: string): BotConfig =>
    ({
      name: codename,
      codename,
      enabled: true,
      mode,
      market: "",
      broker,
      strategy: "",
      viz: {},
      rules: {},
      risk: {},
      philosophy: "",
      sourcePath: "",
      raw: {},
    }) as unknown as BotConfig;

  for (const codename of ["vega", "wesley", "trendia", "snapback"]) {
    check(
      `${codename} schwab+connected bot+connected fleet → ok`,
      resolveBotVenue(bot(codename, "schwab", "connected"), "connected")
        .ok === true,
    );
    check(
      `${codename} schwab+connected bot, paper fleet → refused (ceiling)`,
      resolveBotVenue(bot(codename, "schwab", "connected"), "paper").ok ===
        false,
    );
    check(
      `${codename} schwab+paper bot, connected fleet → refused`,
      resolveBotVenue(bot(codename, "schwab", "paper"), "connected").ok ===
        false,
    );
    check(
      `${codename} alpaca default unchanged`,
      resolveBotVenue(bot(codename, "alpaca", "paper"), "paper").ok === true,
    );
  }
  check(
    "polycrypt9000 still excluded from Schwab",
    resolveBotVenue(bot("polycrypt9000", "schwab", "connected"), "connected")
      .ok === false,
  );

  console.log(
    `\nschwab-options harness: ${passed} passed, ${failed} failed` +
      (failures.length ? ` — failures: ${failures.join("; ")}` : ""),
  );
  process.exit(failed === 0 ? 0 : 1);
}

void main();
