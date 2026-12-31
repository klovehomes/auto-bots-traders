/**
 * v50 order-flow guards (2026-12-30 incident): Trendia, newly live
 * on Schwab, fired trade rows every few seconds after the close.
 * Root cause: paper.ts had no tickBusy guard (every other runner
 * has one) and stamped lastEvalDate only AFTER evaluate()
 * completed — an evaluation slower than the 30s tick overlapped
 * the next tick, both passes saw a stale latch, and both placed
 * orders; a throw mid-evaluation re-ran the whole pass every tick
 * the same way. The fixes live in the runners (tickBusy,
 * stamp-then-run latch); this module holds the shared pieces:
 *
 *  - regular-market-hours test (ET, Mon–Fri 09:30–16:00; exchange
 *    holidays are the broker clock's job — runners that trade
 *    intraday already gate on it, this is the belt to that brace);
 *  - a persisted same-day duplicate-ENTRY ledger: bot state carries
 *    `orderLedger: { "<symbol>|<side>": "<ET date>" }`, an entry
 *    order for a symbol+side already placed today is refused and
 *    logged. Exits are recorded but never refused by the ledger —
 *    an exit whose order was canceled/rejected must be free to
 *    re-trigger during market hours; duplicate exits are prevented
 *    by each runner's pending-exit check instead.
 */

export type OrderLedger = Record<string, string>;

export function etDateKey(d: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
  }).format(d);
}

export function etMinutesOfDay(d: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Regular session: Mon–Fri, 09:30 ≤ ET < 16:00 (holidays excluded). */
export function isRegularMarketHoursET(d: Date = new Date()): boolean {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
  }).format(d);
  if (weekday === "Sat" || weekday === "Sun") return false;
  const mins = etMinutesOfDay(d);
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

const ledgerKey = (symbol: string, side: string): string =>
  `${symbol.toUpperCase()}|${side.toLowerCase()}`;

/**
 * Verdict string when an ENTRY order for symbol+side was already
 * placed on `dateKey` (ET), else null. Callers log/emit the verdict
 * and skip the order — never throw it into an evaluation pass.
 */
export function duplicateEntryVerdict(
  ledger: OrderLedger,
  symbol: string,
  side: string,
  dateKey: string,
): string | null {
  return ledger[ledgerKey(symbol, side)] === dateKey
    ? `duplicate-order guard: a ${side} order for ${symbol} was already placed today (${dateKey} ET) — refusing a second one`
    : null;
}

/** Record a placed order; entries from earlier ET dates are pruned. */
export function recordPlacedOrder(
  ledger: OrderLedger,
  symbol: string,
  side: string,
  dateKey: string,
): void {
  for (const key of Object.keys(ledger)) {
    if (ledger[key] !== dateKey) delete ledger[key];
  }
  ledger[ledgerKey(symbol, side)] = dateKey;
}
