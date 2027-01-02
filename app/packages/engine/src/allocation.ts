import {
  botParamSchema,
  parseParamValue,
  type BotConfig,
} from "@fleet/shared";

/**
 * Per-bot dollar allocation (v49) — shared runner semantics.
 *
 * `allocation_usd` is a Money-rules param (see @fleet/shared
 * params). Two states matter, and the distinction is deliberate:
 *
 * - ABSENT from the bot file: legacy behavior, byte for byte. The
 *   book seeds at the historical $10,000, the boot re-seed rule
 *   (untouched books follow a starting-capital change, touched
 *   books keep their start) applies, sizing scales off book equity
 *   (start + realized), and the only committed-capital check is the
 *   long-standing "book fully committed" gate against equity.
 *
 * - PRESENT (the User set it in the panel or the .md): the
 *   allocation is authoritative. At boot the book's startCapital is
 *   set to the allocation — even on a touched/live book — while
 *   realized PnL, open positions, and pending orders are preserved
 *   exactly as they were. Nothing is force-sold, wiped, or
 *   re-priced. Book equity becomes allocation + realizedTotal, so
 *   virtual cash (equity − deployed) can go negative when the
 *   allocation is cut below what is already deployed: that is the
 *   honest state, and it blocks new entries until exits bring
 *   deployed capital back under the allocation. Exits are never
 *   blocked by the allocation.
 *
 * While an allocation is explicit, position sizing scales off
 * min(bookEquity, allocation) — losses shrink sizing exactly as
 * before, profits do not grow it past the allocation — the daily
 * loss cap is a % of the allocation, and total deployed capital
 * (open positions at cost + pending buys) may never exceed the
 * allocation for a new entry.
 */

/**
 * The allocation the User explicitly set in the bot file, or null
 * when the key is absent, unparseable, or out of range (in which
 * case the schema default would apply for display, but the runner
 * keeps legacy book behavior — a garbage value must never resize a
 * live book).
 */
export function explicitAllocationUsd(bot: BotConfig): number | null {
  const spec = botParamSchema(bot.codename)?.find(
    (s) => s.key === "allocation_usd",
  );
  if (!spec) return null;
  const raw = bot.risk?.allocation_usd;
  if (raw === undefined) return null;
  const parsed = parseParamValue(spec, raw);
  return typeof parsed === "number" ? parsed : null;
}

/** Equity base for %-of-book sizing (see header). */
export function allocationSizingEquity(
  bookEquity: number,
  allocationUsd: number | null,
): number {
  return allocationUsd === null
    ? bookEquity
    : Math.min(bookEquity, allocationUsd);
}

/**
 * Hard allocation ceiling for a new entry: deployed capital (open
 * positions at cost + pending buys) plus the new commitment may
 * never exceed an explicit allocation. Returns the Risk Gate
 * verdict text, or null when the entry fits (or no allocation is
 * explicit). Callers apply this to entries only — exits never
 * consult it.
 */
export function allocationCeilingVerdict(
  deployed: number,
  newCommitment: number,
  allocationUsd: number | null,
  money: (n: number) => string,
): string | null {
  if (allocationUsd === null) return null;
  if (deployed + newCommitment <= allocationUsd + 1e-9) return null;
  return (
    `allocation ceiling: ${money(deployed)} already deployed + ` +
    `${money(newCommitment)} new would exceed the ${money(allocationUsd)} ` +
    `allocation — no new entries until deployed capital falls below it`
  );
}
