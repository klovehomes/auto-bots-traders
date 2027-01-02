import {
  buildEquityOrderBody,
  buildOptionOrderBody,
  getPaperKeys,
  SchwabClient,
  schwabOptionSymbolToOcc,
  type SchwabOptionInstruction,
  type SchwabOrderBody,
  type SchwabOrderRaw,
} from "@fleet/shared";
import type {
  AlpacaClientLike,
  AlpacaOrder,
  AlpacaPosition,
} from "./alpaca.js";

/**
 * Engine-side Schwab adapter (v37; options mapping v53).
 *
 * Schwab is LIVE money. This adapter is only constructed after
 * `resolveBotVenue` (venue.ts) approves the bot — CONNECTED bot,
 * CONNECTED fleet — and the Risk Gate still sits in front of the
 * runners that use it.
 *
 * The adapter implements the narrow `AlpacaClientLike` surface the
 * runners already speak, split in two:
 * - EXECUTION (account, positions, orders) goes to Schwab.
 * - MARKET DATA stays on Alpaca and delegates to the Alpaca data
 *   client passed in `deps.data` — including option contract
 *   discovery and snapshots (Vega/Wesley chains); with no data
 *   client the data methods throw a clear "market data unavailable"
 *   error rather than fabricating prices.
 *
 * OPTIONS (v53, Vega/Wesley): runners speak compact OCC symbols and
 * plain buy/sell (Alpaca infers open vs close from the position).
 * Schwab needs the spaced OSI symbol and an explicit instruction
 * (BUY_TO_OPEN / SELL_TO_CLOSE / SELL_TO_OPEN / BUY_TO_CLOSE), so
 * this adapter translates the symbol and derives the instruction
 * from the account's current position in that contract, read fresh
 * before every option order:
 *   buy  + no/short-covering position → BUY_TO_OPEN / BUY_TO_CLOSE
 *   sell + long position              → SELL_TO_CLOSE
 *   sell + no position                → SELL_TO_OPEN
 * An order that would FLIP a position through zero (closing more
 * contracts than are held) is refused outright — the runners never
 * ask for that, and on a shared live account a flip would open a
 * naked position in the User's name. Option closes are always
 * quantity-sized to the runner's tracked contracts; a bare
 * closePosition on a contract (no qty) is refused, never expanded
 * to the whole account position.
 *
 * Credentials come from the shared keys loader (`getPaperKeys`);
 * OAuth tokens come from the shared token store (the SchwabClient's
 * token file). Neither is ever logged here.
 */

/** Build a SchwabClient from the keys file, or null when unconfigured. */
export function createSchwabClientFromKeys(): SchwabClient | null {
  const keys = getPaperKeys();
  if (!keys.schwabAppKey || !keys.schwabAppSecret) return null;
  const tokenFilePath = process.env.TRADERBOT_SCHWAB_TOKEN_FILE?.trim();
  return new SchwabClient({
    appKey: keys.schwabAppKey,
    appSecret: keys.schwabAppSecret,
    ...(tokenFilePath ? { tokenFilePath } : {}),
  });
}

const TERMINAL_SCHWAB_STATUSES: ReadonlySet<string> = new Set([
  "FILLED",
  "CANCELED",
  "EXPIRED",
  "REJECTED",
]);

function mapSchwabStatus(status: string): string {
  switch (status.trim().toUpperCase()) {
    case "FILLED":
      return "filled";
    case "CANCELED":
      return "canceled";
    case "EXPIRED":
      return "expired";
    case "REJECTED":
      return "rejected";
    default:
      return status.trim().toLowerCase();
  }
}

/** SchwabOrderRaw → the AlpacaOrder shape the runners track. */
function toOrder(raw: SchwabOrderRaw): AlpacaOrder {
  const leg = raw.legs?.[0];
  const instruction = (leg?.instruction ?? "").trim();
  const upper = instruction.toUpperCase();
  return {
    id: raw.orderId,
    // Option legs come back in Schwab's spaced OSI form; runners
    // track compact OCC, so translate back (equities pass through).
    symbol: schwabOptionSymbolToOcc(leg?.symbol ?? "") ?? leg?.symbol ?? "",
    side: upper.startsWith("BUY")
      ? "buy"
      : upper.startsWith("SELL")
        ? "sell"
        : instruction.toLowerCase(),
    qty: leg?.quantity ?? 0,
    filledQty: raw.filledQuantity,
    filledAvgPrice: raw.filledAvgPrice,
    status: mapSchwabStatus(raw.status),
    type: raw.orderType.trim().toLowerCase(),
    timeInForce: "day",
  };
}

/**
 * Derive Schwab's explicit option instruction from the runner's
 * plain side plus the account's current signed position in the
 * contract (positive = long, negative = short, 0 = none). Throws on
 * a would-be flip through zero — see the header. Pure, for harness
 * testing.
 */
export function optionInstructionFor(
  side: "buy" | "sell",
  positionQty: number,
  orderQty: number,
): SchwabOptionInstruction {
  if (!Number.isInteger(orderQty) || orderQty <= 0) {
    throw new Error(
      `Schwab venue: option order qty must be a positive whole number of contracts (got ${orderQty}).`,
    );
  }
  if (side === "buy") {
    if (positionQty < 0) {
      if (orderQty > -positionQty) {
        throw new Error(
          `Schwab venue: refusing buy of ${orderQty} contract(s) against a short position of ${-positionQty} — that would flip through zero into a long the runner did not ask for.`,
        );
      }
      return "BUY_TO_CLOSE";
    }
    return "BUY_TO_OPEN";
  }
  if (positionQty > 0) {
    if (orderQty > positionQty) {
      throw new Error(
        `Schwab venue: refusing sell of ${orderQty} contract(s) against a long position of ${positionQty} — that would flip through zero into a naked short the runner did not ask for.`,
      );
    }
    return "SELL_TO_CLOSE";
  }
  if (positionQty < 0) {
    // Adding to an existing short (Wesley never stacks a second
    // short on one contract, but the mapping stays honest).
    return "SELL_TO_OPEN";
  }
  return "SELL_TO_OPEN";
}

/** The Schwab execution client: AlpacaClientLike plus order preview. */
export interface SchwabExecutionClient extends AlpacaClientLike {
  /**
   * Preview an order at Schwab without placing it (the verification
   * sequence's first step for a newly-live bot). Builds exactly the
   * body createOrder would send, instruction inference included.
   */
  previewOrder(order: {
    symbol: string;
    qty: number;
    side: "buy" | "sell";
    type: "market" | "limit";
    timeInForce: "day" | "opg" | "gtc" | "ioc";
    limitPrice?: number;
  }): Promise<unknown>;
}

export function createSchwabExecutionClient(deps: {
  schwab: SchwabClient;
  data: AlpacaClientLike | null;
}): SchwabExecutionClient {
  const { schwab, data } = deps;

  const requireData = (): AlpacaClientLike => {
    if (!data) {
      throw new Error(
        "Schwab venue: market data unavailable — no Alpaca data client " +
          "is configured (market data stays on Alpaca).",
      );
    }
    return data;
  };

  const getPositionsImpl = async (): Promise<AlpacaPosition[]> => {
    const hashValue = await schwab.accountHash();
    const summary = await schwab.getAccount(hashValue);
    const out: AlpacaPosition[] = [];
    for (const p of summary.positions ?? []) {
      const qty = p.longQuantity - p.shortQuantity;
      if (qty === 0) continue;
      const occ = schwabOptionSymbolToOcc(p.symbol);
      const isOption = occ !== null || p.assetType.trim().toUpperCase() === "OPTION";
      out.push({
        // Contracts surface in compact OCC (the runners' form);
        // assigned shares surface as the plain equity symbol, which
        // is how Wesley's settlement detects assignment.
        symbol: occ ?? p.symbol,
        qty,
        avgEntryPrice: p.averagePrice,
        // Option marketValue is contracts × price × 100 (signed with
        // the position); per-share price divides the multiplier out.
        currentPrice:
          qty !== 0
            ? p.marketValue / qty / (isOption ? 100 : 1)
            : p.averagePrice,
        marketValue: p.marketValue,
      });
    }
    return out;
  };

  /**
   * Place one order body at Schwab and resolve it back to the
   * runner's order shape: the broker's own record when Schwab returns
   * an order id, otherwise a synthesized "accepted" order (Schwab
   * accepted the request but gave us nothing to poll yet).
   */
  const submitOrderBody = async (
    body: SchwabOrderBody,
    fallback: {
      symbol: string;
      side: "buy" | "sell";
      qty: number;
      type: "market" | "limit";
    },
  ): Promise<AlpacaOrder> => {
    const hashValue = await schwab.accountHash();
    const placed = await schwab.placeOrder(hashValue, body);
    if (placed.orderId) {
      const raw = await schwab.getOrder(hashValue, placed.orderId);
      return toOrder(raw);
    }
    return {
      id: "",
      symbol: fallback.symbol,
      side: fallback.side,
      qty: fallback.qty,
      filledQty: 0,
      filledAvgPrice: null,
      status: "accepted",
      type: fallback.type,
      timeInForce: "day",
    };
  };

  const submitEquityOrder = async (args: {
    symbol: string;
    side: "buy" | "sell";
    qty: number;
    type: "market" | "limit";
    limitPrice?: number;
  }): Promise<AlpacaOrder> =>
    submitOrderBody(
      buildEquityOrderBody({
        symbol: args.symbol,
        side: args.side,
        qty: args.qty,
        type: args.type,
        ...(args.limitPrice !== undefined
          ? { limitPrice: args.limitPrice }
          : {}),
      }),
      args,
    );

  /**
   * Build the Schwab body for a runner order (equity or option),
   * deriving the option instruction from the live position. Shared
   * by createOrder and previewOrder so a preview is byte-identical
   * to what placing would send.
   */
  const buildRunnerOrderBody = async (order: {
    symbol: string;
    qty: number;
    side: "buy" | "sell";
    type: "market" | "limit";
    timeInForce: "day" | "opg" | "gtc" | "ioc";
    limitPrice?: number;
  }): Promise<SchwabOrderBody> => {
    const symbol = order.symbol.trim();
    const occ = schwabOptionSymbolToOcc(symbol);
    if (occ !== null) {
      // Option orders are DAY only; opg/gtc/ioc have no Schwab
      // equivalent here and are refused rather than approximated.
      if (order.timeInForce !== "day") {
        throw new Error(
          `Schwab venue: refusing ${order.timeInForce.toUpperCase()} option order for ${occ} — ` +
            "Schwab option orders are DAY only.",
        );
      }
      const positions = await getPositionsImpl();
      const positionQty =
        positions.find((p) => p.symbol === occ)?.qty ?? 0;
      return buildOptionOrderBody({
        symbol: occ,
        instruction: optionInstructionFor(order.side, positionQty, order.qty),
        qty: order.qty,
        type: order.type,
        ...(order.limitPrice !== undefined
          ? { limitPrice: order.limitPrice }
          : {}),
      });
    }
    if (symbol.includes(" ")) {
      throw new Error(
        `Schwab venue: refusing order for "${order.symbol}" — not a recognizable equity or option contract symbol.`,
      );
    }
    // Schwab equity orders are DAY only.
    if (order.timeInForce === "gtc" || order.timeInForce === "ioc") {
      throw new Error(
        `Schwab venue: refusing ${order.timeInForce.toUpperCase()} order for ${symbol} — ` +
          "Schwab equity orders are DAY only.",
      );
    }
    // "opg" is accepted and mapped to a Schwab DAY market order:
    // Trendia submits market-on-open orders after the close, and a
    // Schwab DAY market order placed after hours queues for the
    // next session's open — the same economic fill she gets from
    // Alpaca's opg handling.
    return buildEquityOrderBody({
      symbol,
      side: order.side,
      qty: order.qty,
      type: order.type,
      ...(order.limitPrice !== undefined
        ? { limitPrice: order.limitPrice }
        : {}),
    });
  };

  return {
    async getAccount() {
      const hashValue = await schwab.accountHash();
      const summary = await schwab.getAccount(hashValue);
      return {
        status: "ACTIVE",
        equity: summary.equity ?? 0,
        cash: summary.cash ?? 0,
      };
    },

    async getClock() {
      return requireData().getClock();
    },

    async getPositions() {
      return getPositionsImpl();
    },

    async getOpenOrders() {
      const hashValue = await schwab.accountHash();
      const raw = await schwab.getOrders(hashValue);
      return raw
        .filter(
          (o: SchwabOrderRaw) =>
            !TERMINAL_SCHWAB_STATUSES.has(o.status.trim().toUpperCase()),
        )
        .map(toOrder);
    },

    async getOrder(id: string) {
      const hashValue = await schwab.accountHash();
      const raw = await schwab.getOrder(hashValue, id);
      return toOrder(raw);
    },

    async createOrder(order) {
      const body = await buildRunnerOrderBody(order);
      return submitOrderBody(body, {
        symbol: schwabOptionSymbolToOcc(order.symbol.trim()) ?? order.symbol,
        side: order.side,
        qty: order.qty,
        type: order.type,
      });
    },

    async previewOrder(order) {
      const body = await buildRunnerOrderBody(order);
      const hashValue = await schwab.accountHash();
      return schwab.previewOrder(hashValue, body);
    },

    async cancelOrder(id: string) {
      const hashValue = await schwab.accountHash();
      await schwab.cancelOrder(hashValue, id);
    },

    async closePosition(symbol: string, qty?: number) {
      const occ = schwabOptionSymbolToOcc(symbol.trim());
      const positions = await getPositionsImpl();
      const position = positions.find(
        (p) => p.symbol === (occ ?? symbol),
      );
      if (!position || position.qty === 0) {
        throw new Error(
          `Schwab venue: cannot close ${symbol} — no Schwab position in that symbol.`,
        );
      }
      if (occ !== null) {
        // Options: quantity-sized to the runner's tracked contracts,
        // always. No qty → refuse; more than held → refuse (flip).
        // The whole account position is never assumed to be the
        // bot's — the User may hold the same contract personally.
        if (qty === undefined) {
          throw new Error(
            `Schwab venue: refusing to close option ${occ} without a quantity — ` +
              "option closes must be sized to the bot's tracked contracts, never the full account position.",
          );
        }
        const side = position.qty > 0 ? "sell" : "buy";
        const body = buildOptionOrderBody({
          symbol: occ,
          instruction: optionInstructionFor(side, position.qty, qty),
          qty,
          type: "market",
        });
        return submitOrderBody(body, {
          symbol: occ,
          side,
          qty,
          type: "market",
        });
      }
      // Equities: qty-sized when the caller passes its tracked
      // quantity; legacy full-position close only when it does not
      // (Trendia/Snapback behavior unchanged).
      const closeQty = qty ?? Math.abs(position.qty);
      if (closeQty <= 0 || closeQty > Math.abs(position.qty)) {
        throw new Error(
          `Schwab venue: refusing to close ${closeQty} share(s) of ${symbol} against a position of ${position.qty}.`,
        );
      }
      return submitEquityOrder({
        symbol,
        side: position.qty > 0 ? "sell" : "buy",
        qty: closeQty,
        type: "market",
      });
    },

    async getDailyBars(symbol: string, startISO: string) {
      return requireData().getDailyBars(symbol, startISO);
    },

    async getLatestPrice(symbol: string) {
      return requireData().getLatestPrice(symbol);
    },

    async getHourlyBars(symbol: string, startISO: string) {
      return requireData().getHourlyBars(symbol, startISO);
    },

    // Chain discovery + quotes stay on the Alpaca data client (v53):
    // Vega/Wesley pick contracts off Alpaca data and execute at
    // Schwab, exactly like equity bars/prices already do.
    async getOptionContracts(underlying, type, expiryGte, expiryLte) {
      return requireData().getOptionContracts(
        underlying,
        type,
        expiryGte,
        expiryLte,
      );
    },

    async getOptionSnapshots(symbols: string[]) {
      return requireData().getOptionSnapshots(symbols);
    },

    async getCryptoBars(symbol: string, startISO: string, timeframe?: string) {
      return requireData().getCryptoBars(symbol, startISO, timeframe);
    },

    async getCryptoLatestPrice(symbol: string) {
      return requireData().getCryptoLatestPrice(symbol);
    },
  };
}
