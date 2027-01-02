import type { BotConfig, FleetMode } from "@fleet/shared";

/**
 * Venue resolution (v37 — Schwab integration).
 *
 * This is the single gate every Schwab order path goes through: no
 * Schwab execution client is constructed, and no Schwab runner is
 * started, unless `resolveBotVenue` returns `ok: true` for that bot.
 * The Risk Gate (kill switch via the control router) is untouched
 * and still sits in front of the runners — venue approval decides
 * WHERE a bot may trade, the Risk Gate still decides WHETHER any
 * given order flow runs at all.
 *
 * Per-bot go-live is the User's call, expressed through the bot
 * file's own fields: `broker` picks the venue and `mode` (capped by
 * the fleet MODE, which is the ceiling) decides whether a live venue
 * may serve the bot at all.
 *
 * v53: Vega/Wesley are no longer refused here — the Schwab options
 * order mapping exists (engine/src/schwab.ts), so they pass through
 * the same CONNECTED-effective-mode gate as Trendia/Snapback.
 * PolyCrypt9000 stays excluded (no crypto/prediction markets at
 * Schwab).
 */

export const MODE_RANK: Record<FleetMode, number> = {
  sim: 0,
  paper: 1,
  connected: 2,
};

const KNOWN_MODES: readonly FleetMode[] = ["sim", "paper", "connected"];

function parseBotMode(botMode: string): FleetMode {
  const normalized = botMode.trim().toLowerCase();
  return (KNOWN_MODES as readonly string[]).includes(normalized)
    ? (normalized as FleetMode)
    : "sim";
}

/**
 * The mode a bot actually runs at: the lower of the bot's own mode
 * and the fleet mode (the fleet MODE is the ceiling — a bot can sit
 * below it, never above it). An unrecognized bot mode string counts
 * as "sim", the safest mode.
 */
export function effectiveMode(botMode: string, fleetMode: FleetMode): FleetMode {
  const own = parseBotMode(botMode);
  return MODE_RANK[own] <= MODE_RANK[fleetMode] ? own : fleetMode;
}

export interface BotVenueResolution {
  venue: "alpaca" | "schwab";
  ok: boolean;
  reason: string | null;
}

export function resolveBotVenue(
  bot: BotConfig,
  fleetMode: FleetMode,
): BotVenueResolution {
  const rawBroker = typeof bot.broker === "string" ? bot.broker : "";
  const broker = rawBroker.trim().toLowerCase();

  // Missing/empty broker keeps the pre-v37 default: Alpaca.
  if (broker === "" || broker === "alpaca") {
    return { venue: "alpaca", ok: true, reason: null };
  }

  if (broker !== "schwab") {
    return {
      venue: "alpaca",
      ok: false,
      reason:
        `unknown broker venue "${rawBroker.trim()}" in ${bot.name}'s bot file — ` +
        `expected "alpaca" or "schwab".`,
    };
  }

  const codename = bot.codename.trim().toLowerCase();

  if (codename === "polycrypt9000") {
    return {
      venue: "schwab",
      ok: false,
      reason:
        "PolyCrypt9000 is excluded from Schwab entirely — Schwab offers " +
        "no crypto or prediction markets, so this bot cannot trade on Schwab.",
    };
  }

  const effective = effectiveMode(bot.mode, fleetMode);
  if (effective !== "connected") {
    return {
      venue: "schwab",
      ok: false,
      reason:
        "Schwab is a LIVE venue — it requires the bot in CONNECTED mode " +
        "with the fleet MODE at CONNECTED (the fleet MODE is the ceiling), " +
        `but this bot's mode is "${bot.mode}" (effective mode "${effective}") ` +
        `and the fleet MODE is "${fleetMode}".`,
    };
  }

  return { venue: "schwab", ok: true, reason: null };
}

export interface CoinbaseLiveResolution {
  ok: boolean;
  reason: string | null;
}

/**
 * Coinbase live gate (v54 fleet / PM16). Coinbase is a LIVE venue
 * for PolyCrypt9000's crypto sleeve only. Every layer must agree
 * before a Coinbase client may be constructed:
 *   1. the bot is PolyCrypt9000 (no other bot trades crypto here);
 *   2. effective mode is CONNECTED — the bot's own mode connected
 *      AND the fleet MODE ceiling at connected (the per-bot
 *      go-live call, made in the bot file, never the params panel);
 *   3. the explicit env opt-in COINBASE_LIVE_ENABLED=true;
 *   4. API credentials present in the environment.
 * Any miss leaves paper/sim behavior exactly as before.
 */
export function resolveCoinbaseLive(
  bot: BotConfig,
  fleetMode: FleetMode,
  env: NodeJS.ProcessEnv = process.env,
  keysConfigured: boolean,
): CoinbaseLiveResolution {
  if (bot.codename.trim().toLowerCase() !== "polycrypt9000") {
    return { ok: false, reason: "Coinbase live is PolyCrypt9000's crypto venue only." };
  }
  const effective = effectiveMode(bot.mode, fleetMode);
  if (effective !== "connected") {
    return {
      ok: false,
      reason:
        "Coinbase is a LIVE venue — it requires PolyCrypt9000 in CONNECTED mode " +
        "with the fleet MODE at CONNECTED (the fleet MODE is the ceiling), " +
        `but the bot's mode is "${bot.mode}" (effective mode "${effective}") ` +
        `and the fleet MODE is "${fleetMode}".`,
    };
  }
  if ((env.COINBASE_LIVE_ENABLED ?? "").trim().toLowerCase() !== "true") {
    return {
      ok: false,
      reason:
        "Coinbase live is not enabled — set COINBASE_LIVE_ENABLED=true in the " +
        "engine environment as the explicit opt-in before live crypto can run.",
    };
  }
  if (!keysConfigured) {
    return {
      ok: false,
      reason:
        "Coinbase API credentials are not configured — set COINBASE_API_KEY_NAME " +
        "and COINBASE_API_PRIVATE_KEY in the engine environment (trade permission only).",
    };
  }
  return { ok: true, reason: null };
}
