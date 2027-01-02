import { createPrivateKey, randomBytes, sign } from "node:crypto";
import type { TimedBar } from "./indicators.js";

/**
 * Coinbase Advanced Trade adapter (v54 fleet / PM16) — LIVE spot only.
 *
 * This is a real-money venue. It is constructed only behind the
 * Coinbase live gate (venue.ts resolveCoinbaseLive: fleet MODE
 * CONNECTED ceiling + the bot's own mode connected + the explicit
 * COINBASE_LIVE_ENABLED=true env opt-in + keys present). Paper/sim
 * behavior never touches this module's client.
 *
 * Auth: per-request ES256 JWT (Coinbase CDP keys). Header
 * {alg: ES256, kid: key name, nonce}; claims sub=key name, iss=cdp,
 * nbf/exp (2 minutes), uri="{METHOD} api.coinbase.com{path}".
 * Credentials come from the environment only:
 *   COINBASE_API_KEY_NAME    organizations/{org}/apiKeys/{id}
 *   COINBASE_API_PRIVATE_KEY EC private key PEM (literal \n allowed)
 * The key must be created with Trade permission only — no Transfer /
 * withdraw permission. This adapter contains no transfer, withdrawal,
 * or convert calls anywhere.
 *
 * Order shape: market_market_ioc. Buys are sized by quote_size (USD
 * amount); sells by base_size equal to the bot's TRACKED quantity —
 * never the full account balance, so crypto the User holds
 * personally in the same account is never sold by the bot.
 */

export const COINBASE_HOST = "api.coinbase.com";
const BASE = `https://${COINBASE_HOST}`;

export interface CoinbaseBalance {
  currency: string;
  available: number;
  hold: number;
}

export interface CoinbaseOrder {
  id: string;
  productId: string;
  side: string;
  /** Raw venue status, e.g. OPEN / FILLED / CANCELLED / FAILED. */
  status: string;
  filledQty: number;
  filledAvgPrice: number | null;
  filledValueUsd: number | null;
}

export interface CoinbaseClientLike {
  /** Read-only account balances (the first-live-check surface). */
  getBalances(): Promise<CoinbaseBalance[]>;
  /** Latest trade price for a product like "BTC-USD". */
  getLatestPrice(productId: string): Promise<number>;
  /** Hourly candles from startISO, ascending. */
  getHourlyCandles(productId: string, startISO: string): Promise<TimedBar[]>;
  /**
   * Candles at a timeframe granularity (v55/PM17), ascending.
   * Optional so older mocks keep working — the runner falls back
   * to hourly candles + local aggregation when absent.
   */
  getCandles?(
    productId: string,
    startISO: string,
    granularity: CoinbaseGranularity,
  ): Promise<TimedBar[]>;
  /** Market buy sized by USD amount (quote_size). */
  marketBuyUsd(productId: string, usdAmount: number, clientOrderId: string): Promise<CoinbaseOrder>;
  /** Market sell sized by tracked base quantity (base_size). */
  marketSellQty(productId: string, qty: number, clientOrderId: string): Promise<CoinbaseOrder>;
  getOrder(orderId: string): Promise<CoinbaseOrder>;
  cancelOrder(orderId: string): Promise<void>;
}

export type CoinbaseGranularity = "ONE_HOUR" | "FOUR_HOUR" | "ONE_DAY";

const GRANULARITY_SECONDS: Record<CoinbaseGranularity, number> = {
  ONE_HOUR: 3600,
  FOUR_HOUR: 4 * 3600,
  ONE_DAY: 24 * 3600,
};

/** "BTC/USD" -> "BTC-USD" (Coinbase product id). */
export function coinbaseProductId(pair: string): string {
  return pair.replace("/", "-");
}

/** Decimal string without exponent notation (venue rejects "1e-8"). */
export function decimalString(n: number, maxDecimals = 8): string {
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  const fixed = n.toFixed(maxDecimals);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

const b64url = (buf: Buffer): string =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/**
 * Build one ES256 JWT for one request. Pure apart from the nonce /
 * clock inputs, so the harness can verify header, claims, and the
 * signature against a generated EC keypair.
 */
export function buildCoinbaseJwt(opts: {
  keyName: string;
  privateKeyPem: string;
  method: string;
  path: string;
  nowSeconds?: number;
  nonce?: string;
}): string {
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = {
    alg: "ES256",
    kid: opts.keyName,
    nonce: opts.nonce ?? randomBytes(16).toString("hex"),
  };
  const payload = {
    sub: opts.keyName,
    iss: "cdp",
    nbf: now,
    exp: now + 120,
    uri: `${opts.method.toUpperCase()} ${COINBASE_HOST}${opts.path.split("?")[0]}`,
  };
  const signingInput =
    `${b64url(Buffer.from(JSON.stringify(header)))}.` +
    b64url(Buffer.from(JSON.stringify(payload)));
  const key = createPrivateKey(opts.privateKeyPem.replace(/\\n/g, "\n"));
  // JWS ES256 signature is raw r||s (ieee-p1363), not DER.
  const signature = sign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${b64url(signature)}`;
}

/** Pure order-body construction (harness-verified). */
export function coinbaseMarketOrderBody(opts: {
  productId: string;
  side: "BUY" | "SELL";
  clientOrderId: string;
  quoteSizeUsd?: number;
  baseSizeQty?: number;
}): Record<string, unknown> {
  const config: Record<string, string> = {};
  if (opts.side === "BUY") {
    if (!(opts.quoteSizeUsd !== undefined && opts.quoteSizeUsd > 0)) {
      throw new Error("Coinbase market buy requires a positive quote_size (USD)");
    }
    config.quote_size = decimalString(opts.quoteSizeUsd, 2);
  } else {
    if (!(opts.baseSizeQty !== undefined && opts.baseSizeQty > 0)) {
      throw new Error("Coinbase market sell requires a positive base_size (tracked qty)");
    }
    config.base_size = decimalString(opts.baseSizeQty, 8);
  }
  return {
    client_order_id: opts.clientOrderId,
    product_id: opts.productId,
    side: opts.side,
    order_configuration: { market_market_ioc: config },
  };
}

interface RawOrder {
  order_id?: string;
  product_id?: string;
  side?: string;
  status?: string;
  filled_size?: string;
  average_filled_price?: string;
  filled_value?: string;
}

export function parseCoinbaseOrder(raw: RawOrder): CoinbaseOrder {
  const filledQty = Number(raw.filled_size ?? 0) || 0;
  const avg = Number(raw.average_filled_price ?? 0);
  const value = Number(raw.filled_value ?? 0);
  return {
    id: raw.order_id ?? "",
    productId: raw.product_id ?? "",
    side: raw.side ?? "",
    status: raw.status ?? "",
    filledQty,
    filledAvgPrice: avg > 0 ? avg : null,
    filledValueUsd: value > 0 ? value : null,
  };
}

/** True when both env credentials are present (values never logged). */
export function coinbaseKeysConfigured(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(
    env.COINBASE_API_KEY_NAME?.trim() && env.COINBASE_API_PRIVATE_KEY?.trim(),
  );
}

export interface CoinbaseClientOptions {
  keyName?: string;
  privateKeyPem?: string;
  fetchFn?: typeof fetch;
}

/**
 * Build the live client, or null when credentials are absent.
 * Constructing the client makes no network call; the live gate in
 * venue.ts decides whether it may be constructed at all.
 */
export function createCoinbaseClient(
  opts: CoinbaseClientOptions = {},
): CoinbaseClientLike | null {
  const keyName = opts.keyName ?? process.env.COINBASE_API_KEY_NAME?.trim();
  const privateKeyPem =
    opts.privateKeyPem ?? process.env.COINBASE_API_PRIVATE_KEY?.trim();
  if (!keyName || !privateKeyPem) return null;
  const fetchFn = opts.fetchFn ?? fetch;

  async function request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const jwt = buildCoinbaseJwt({ keyName: keyName!, privateKeyPem: privateKeyPem!, method, path });
    const res = await fetchFn(`${BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body handled below */
    }
    if (!res.ok) {
      const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 300);
      throw new Error(
        `Coinbase ${method} ${path}: HTTP ${res.status}${excerpt ? ` — ${excerpt}` : ""}`,
      );
    }
    return json as T;
  }

  async function placeOrder(body: Record<string, unknown>): Promise<CoinbaseOrder> {
    const data = await request<{
      success?: boolean;
      order_id?: string;
      error_response?: { error?: string; message?: string };
      order_configuration?: unknown;
    }>("POST", "/api/v3/brokerage/orders", body);
    if (data.success === false || !data.order_id) {
      const why =
        data.error_response?.message ?? data.error_response?.error ?? "unknown error";
      throw new Error(`Coinbase order rejected: ${why}`);
    }
    // The create response carries no fill detail; read the order back
    // so callers reconcile on venue truth, not on the request.
    return getOrder(data.order_id);
  }

  async function getOrder(orderId: string): Promise<CoinbaseOrder> {
    const data = await request<{ order?: RawOrder }>(
      "GET",
      `/api/v3/brokerage/orders/historical/${encodeURIComponent(orderId)}`,
    );
    if (!data.order) throw new Error(`Coinbase order ${orderId}: empty response`);
    return parseCoinbaseOrder(data.order);
  }

  async function getCandles(
    productId: string,
    startISO: string,
    granularity: CoinbaseGranularity,
  ): Promise<TimedBar[]> {
    // The candles endpoint caps one response at 350 candles, so
    // long lookbacks (200 daily bars for the trend filter, 45+
    // days hourly) are fetched in 300-candle chunks.
    const stepSeconds = GRANULARITY_SECONDS[granularity];
    const chunkSeconds = 300 * stepSeconds;
    const end = Math.floor(Date.now() / 1000);
    let cursor = Math.floor(Date.parse(startISO) / 1000);
    const byStart = new Map<number, TimedBar>();
    for (let chunk = 0; chunk < 40 && cursor < end; chunk++) {
      const chunkEnd = Math.min(end, cursor + chunkSeconds);
      const path =
        `/api/v3/brokerage/products/${encodeURIComponent(productId)}/candles` +
        `?start=${cursor}&end=${chunkEnd}&granularity=${granularity}`;
      const data = await request<{
        candles?: {
          start?: string;
          open?: string;
          high?: string;
          low?: string;
          close?: string;
          volume?: string;
        }[];
      }>("GET", path);
      for (const c of data.candles ?? []) {
        const startSec = Number(c.start ?? 0);
        const bar: TimedBar = {
          timestamp: new Date(startSec * 1000).toISOString(),
          open: Number(c.open ?? 0),
          high: Number(c.high ?? 0),
          low: Number(c.low ?? 0),
          close: Number(c.close ?? 0),
          volume: Number(c.volume ?? 0),
        };
        if (bar.close > 0) byStart.set(startSec, bar);
      }
      cursor = chunkEnd;
    }
    return [...byStart.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, bar]) => bar);
  }

  return {
    async getBalances(): Promise<CoinbaseBalance[]> {
      const data = await request<{
        accounts?: {
          currency?: string;
          available_balance?: { value?: string };
          hold?: { value?: string };
        }[];
      }>("GET", "/api/v3/brokerage/accounts?limit=250");
      return (data.accounts ?? []).map((a) => ({
        currency: a.currency ?? "",
        available: Number(a.available_balance?.value ?? 0) || 0,
        hold: Number(a.hold?.value ?? 0) || 0,
      }));
    },
    async getLatestPrice(productId: string): Promise<number> {
      const data = await request<{ price?: string }>(
        "GET",
        `/api/v3/brokerage/products/${encodeURIComponent(productId)}`,
      );
      const price = Number(data.price ?? 0);
      if (!(price > 0)) throw new Error(`Coinbase product ${productId}: no price`);
      return price;
    },
    getCandles,
    async getHourlyCandles(productId: string, startISO: string): Promise<TimedBar[]> {
      return getCandles(productId, startISO, "ONE_HOUR");
    },
    marketBuyUsd(productId, usdAmount, clientOrderId) {
      return placeOrder(
        coinbaseMarketOrderBody({
          productId,
          side: "BUY",
          clientOrderId,
          quoteSizeUsd: usdAmount,
        }),
      );
    },
    marketSellQty(productId, qty, clientOrderId) {
      return placeOrder(
        coinbaseMarketOrderBody({
          productId,
          side: "SELL",
          clientOrderId,
          baseSizeQty: qty,
        }),
      );
    },
    getOrder,
    async cancelOrder(orderId: string): Promise<void> {
      await request("POST", "/api/v3/brokerage/orders/batch_cancel", {
        order_ids: [orderId],
      });
    },
  };
}
