/**
 * v42 verification — symbol-search error mapping + poll-log quieting.
 *
 *     node_modules/.bin/tsx tools/test-symbol-search-v42.ts   (from app/)
 *
 * Background: 2026-12-12, adding AMZN to Vega failed with a bare 500
 * "Internal Server Error" / "fetch failed" because the api container
 * couldn't reach Alpaca (stale container network). Exercises the REAL
 * shipped code:
 *   1. searchAssets / fetchAsset with a mock fetchImpl that throws
 *      TypeError("fetch failed") with an ENOTFOUND cause -> both must
 *      throw CandidateError(502) with the plain unreachable message
 *      (cause code included, no key material).
 *   2. A timeout-shaped failure (TimeoutError) -> same 502 message.
 *   3. The 8s AbortSignal is actually passed to fetch.
 *   4. Existing behavior preserved: happy-path search/lookup, 404 ->
 *      null, HTTP 401 -> 502 with the HTTP message, missing keys ->
 *      503.
 *   5. PollQuietLogController against a real Fastify instance:
 *      successful GET /internal/control logs nothing; a failing poll
 *      still logs its error; other routes log incoming + completed
 *      as before.
 */
import Fastify from "fastify";
import {
  CandidateError,
  fetchAsset,
  searchAssets,
  type AlpacaKeys,
} from "../packages/api/src/candidates.ts";
import { PollQuietLogController } from "../packages/api/src/request-logging.ts";

let checks = 0;
let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  checks += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

const KEYS: AlpacaKeys = { keyId: "PKTESTKEYID1234", secretKey: "test-secret-value" };

type FetchImpl = typeof fetch;

function throwingFetch(err: unknown): FetchImpl {
  return (async () => {
    throw err;
  }) as FetchImpl;
}

function jsonFetch(status: number, body: unknown): FetchImpl {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })) as FetchImpl;
}

async function expectCandidateError(
  name: string,
  run: () => Promise<unknown>,
  status: number,
  messagePart: string,
): Promise<void> {
  try {
    await run();
    check(name, false, "did not throw");
  } catch (err) {
    const ok =
      err instanceof CandidateError &&
      err.status === status &&
      err.message.includes(messagePart) &&
      !err.message.includes(KEYS.secretKey!) &&
      !err.message.includes(KEYS.keyId!);
    check(
      name,
      ok,
      err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err),
    );
  }
}

async function main(): Promise<void> {
  // 1. Network-level failure -> clean 502, both lookups.
  const dnsFailure = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("getaddrinfo ENOTFOUND paper-api.alpaca.markets"), {
      code: "ENOTFOUND",
    }),
  });
  await expectCandidateError(
    "search: fetch failed (ENOTFOUND) -> 502 unreachable",
    () => searchAssets("amzn", KEYS, throwingFetch(dnsFailure)),
    502,
    "couldn't reach Alpaca from the API container (network/DNS) [ENOTFOUND] — try restarting the api container",
  );
  await expectCandidateError(
    "lookup: fetch failed (ENOTFOUND) -> 502 unreachable",
    () => fetchAsset("AMZN", KEYS, throwingFetch(dnsFailure)),
    502,
    "couldn't reach Alpaca from the API container (network/DNS) [ENOTFOUND] — try restarting the api container",
  );

  // 2. Timeout-shaped failure -> same 502 message.
  const timeoutFailure = Object.assign(new Error("The operation was aborted due to timeout"), {
    name: "TimeoutError",
  });
  await expectCandidateError(
    "search: timeout -> 502 unreachable [timeout]",
    () => searchAssets("amzn", KEYS, throwingFetch(timeoutFailure)),
    502,
    "couldn't reach Alpaca from the API container (network/DNS) [timeout]",
  );
  await expectCandidateError(
    "lookup: timeout -> 502 unreachable [timeout]",
    () => fetchAsset("AMZN", KEYS, throwingFetch(timeoutFailure)),
    502,
    "couldn't reach Alpaca from the API container (network/DNS) [timeout]",
  );

  // 3. The abort signal is passed through to fetch.
  let seenSignal: unknown = null;
  const capturingFetch = (async (_url: unknown, init?: { signal?: unknown }) => {
    seenSignal = init?.signal ?? null;
    return new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as FetchImpl;
  await searchAssets("amzn", KEYS, capturingFetch);
  check(
    "search passes an AbortSignal (8s timeout) to fetch",
    seenSignal instanceof AbortSignal,
  );

  // 4. Existing behavior preserved.
  const found = await searchAssets(
    "amzn",
    KEYS,
    jsonFetch(200, [
      { symbol: "AMZN", name: "Amazon.com Inc", exchange: "NASDAQ", tradable: true },
    ]),
  );
  check(
    "search happy path returns AMZN",
    found.length === 1 && found[0]!.symbol === "AMZN" && found[0]!.name === "Amazon.com Inc",
  );
  const asset = await fetchAsset(
    "AMZN",
    KEYS,
    jsonFetch(200, {
      symbol: "AMZN",
      name: "Amazon.com Inc",
      exchange: "NASDAQ",
      status: "active",
      tradable: true,
      asset_class: "us_equity",
    }),
  );
  check("lookup happy path returns AMZN", asset?.symbol === "AMZN");
  const missing = await fetchAsset("ZZZZ", KEYS, jsonFetch(404, { message: "not found" }));
  check("lookup 404 -> null", missing === null);
  await expectCandidateError(
    "search HTTP 401 -> 502 HTTP message (unchanged)",
    () => searchAssets("amzn", KEYS, jsonFetch(401, { message: "unauthorized" })),
    502,
    "Alpaca asset search failed: HTTP 401",
  );
  await expectCandidateError(
    "lookup HTTP 401 -> 502 HTTP message (unchanged)",
    () => fetchAsset("AMZN", KEYS, jsonFetch(401, { message: "unauthorized" })),
    502,
    "Alpaca asset lookup failed: HTTP 401",
  );
  await expectCandidateError(
    "missing keys -> 503 (unchanged)",
    () => searchAssets("amzn", { keyId: null, secretKey: null }, throwingFetch(dnsFailure)),
    503,
    "symbol search unavailable",
  );

  // 5. Poll-log quieting against a real Fastify instance.
  const lines: string[] = [];
  const app = Fastify({
    logger: {
      stream: {
        write(msg: string) {
          lines.push(msg);
        },
      },
    },
    logController: new PollQuietLogController(),
  });
  app.get("/internal/control", async (request) => {
    if ((request.query as { fail?: string }).fail) {
      throw new Error("control boom");
    }
    return { ok: true };
  });
  app.get("/other", async () => ({ ok: true }));
  await app.ready();

  lines.length = 0;
  const pollOk = await app.inject({ method: "GET", url: "/internal/control" });
  check("poll 200 still answers 200", pollOk.statusCode === 200);
  check(
    "successful poll logs nothing",
    lines.length === 0,
    lines.join(" | ").slice(0, 200),
  );

  lines.length = 0;
  const pollFail = await app.inject({
    method: "GET",
    url: "/internal/control?fail=1",
  });
  check("failing poll answers 500", pollFail.statusCode === 500);
  check(
    "failing poll still logs its error",
    lines.some((l) => l.includes("control boom") || l.includes('"level":50')),
    lines.join(" | ").slice(0, 200),
  );

  lines.length = 0;
  const other = await app.inject({ method: "GET", url: "/other" });
  check("other route answers 200", other.statusCode === 200);
  check(
    "other route logs incoming + completed as before",
    lines.some((l) => l.includes("incoming request")) &&
      lines.some((l) => l.includes("request completed")),
    lines.join(" | ").slice(0, 200),
  );
  await app.close();

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exit(1);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
