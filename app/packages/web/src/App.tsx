import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BotConfig,
  FleetEvent,
  FleetMode,
  MarketWeather,
} from "@fleet/shared/types";
import {
  Landscape,
  type EffectEvent,
  type InspectAnchor,
  type InspectControl,
} from "./Landscape.js";
import { Leaderboard } from "./Leaderboard.js";
import { BotAvatar } from "./avatars.js";
import { BUILD_VERSION } from "./version.js";
import { SchwabWizard } from "./SchwabWizard.js";
import {
  computeStats,
  computeTotals,
  fmtMoney,
  fmtTime,
  fmtTimeFull,
  type BotStats,
} from "./fleetState.js";

type WsStatus = "connecting" | "connected" | "disconnected";
type MainTab = "landscape" | "leaderboard";
type FeedTab = "trades" | "decisions";

// --- Kill switch (Risk Gate control state, owned by the API) -----------
export interface LiquidationReport {
  status: "pending" | "complete";
  closed: {
    codename: string;
    symbol: string;
    qty: number | null;
    price: number | null;
    pnl: number | null;
  }[];
  failed: { codename: string; symbol: string; reason: string }[];
}

export interface AuditEntry {
  id: string;
  ts: string;
  scope: "bot" | "fleet";
  /** Bot codename for scope="bot"; null for fleet actions. */
  target: string | null;
  action: "kill" | "kill-liquidate" | "resume" | "reset" | "restart";
  source: string;
  changed: string[];
  liquidation?: LiquidationReport;
  /** Present on fleet reset entries (v22): pending until the engine
   *  reports the wipe complete. */
  reset?: { status: "pending" | "complete" };
}

export interface ControlState {
  bots: Record<
    string,
    { halted: boolean; haltedAt: string | null; pendingLiquidate: boolean }
  >;
  anyHalted: boolean;
  allHalted: boolean;
  audit: AuditEntry[];
  /** True while a Reset All Data (v22) is still being executed. */
  pendingReset: boolean;
  /** True while an engine restart (v30) has been requested but the
   *  fresh engine process has not booted yet to consume it. */
  pendingRestart: boolean;
}

interface ControlMessage {
  kind: "control";
  ts: string;
  state: ControlState;
  entry: AuditEntry | null;
}

// --- Dashboard mode switch (Phase 5, owned by the API — GET /mode) ----
export interface ModeState {
  /** The mode the fleet should be running (stored switch choice, else env). */
  desired: FleetMode;
  desiredSource: "dashboard" | "env";
  /** The mode the engine last reported actually running; null until it reports. */
  running: { mode: FleetMode; source: string; reportedAt: string } | null;
  /** True while a switch (engine restart) is in flight. */
  switching: boolean;
  switchable: FleetMode[];
}

interface ModeMessage {
  kind: "mode";
  ts: string;
  state: ModeState;
}

// --- Market weather (v24, owned by the API — GET /weather) -----------
interface WeatherMessage {
  kind: "weather";
  ts: string;
  state: MarketWeather | null;
}

// --- Paper keys status (Phase 12 — GET /keys/status, presence only) --
export interface ProviderKeyStatus {
  loaded: boolean;
  source: "file" | "env" | "none";
  keyIdTail: string | null;
  detail: string | null;
}

export interface SchwabKeyStatus {
  configured: boolean;
  last4: string | null;
  state: "no-key" | "not-authorized" | "authorized" | "expired";
  refreshDaysLeft: number | null;
  live: true;
}

export interface KeysStatus {
  keysFile: { path: string; exists: boolean };
  alpaca: ProviderKeyStatus;
  kalshi: ProviderKeyStatus & { env: string; refused: boolean };
  schwab: SchwabKeyStatus;
}

const MODE_LABELS: Record<FleetMode, string> = {
  sim: "Simulator",
  paper: "Paper trading",
  connected: "Live cash account",
};

/** Human one-liner for a control action, used by the trade-stream
 *  system rows and the feed-bar preview. */
export function describeControl(
  entry: AuditEntry,
  nameFor: (codename: string) => string,
): string {
  const liq = entry.liquidation;
  const liqText =
    entry.action !== "kill-liquidate"
      ? ""
      : !liq || liq.status === "pending"
        ? " — liquidating…"
        : ` — ${liq.closed.length} position${liq.closed.length === 1 ? "" : "s"} closed` +
          (liq.failed.length > 0
            ? ` · ${liq.failed.length} could not be closed`
            : "");
  if (entry.scope === "fleet") {
    if (entry.action === "reset")
      return entry.reset?.status === "complete"
        ? "🧹 TEAM DATA RESET — history wiped, books back to their allocations, team halted"
        : "🧹 TEAM DATA RESET — wiping history and books…";
    if (entry.action === "restart")
      return "🔄 ENGINE RESTART — reloading bot configs, positions kept";
    if (entry.action === "kill") return "⛔⛔ TEAM KILL — all bots halted";
    if (entry.action === "resume") return "▶▶ TEAM RESUMED — all bots trading";
    return `⛔⛔ TEAM KILL + LIQUIDATE${liqText}`;
  }
  const name = entry.target ? nameFor(entry.target) : "Bot";
  if (entry.action === "kill") return `⛔ ${name} KILLED — trading halted`;
  if (entry.action === "resume") return `▶ ${name} resumed`;
  return `⛔ ${name} KILL + LIQUIDATE${liqText}`;
}

/**
 * Dashboard → API addressing.
 *
 * v39: with no configured API base, the dashboard uses a RELATIVE
 * base ("") — fetches and the WebSocket go to the same origin, and
 * vite preview proxies them to the API (see vite.config.ts). The
 * previous fallback built an absolute `${protocol}//${host}:8080`
 * URL, which on an HTTPS page is a TLS handshake against a
 * plain-HTTP server and dies ("Could not load bots: Failed to
 * fetch", totals $0.00, kill switch "state unavailable").
 *
 * Production (VPS): set API_URL in app/.env. Docker Compose passes it
 * into the web image build as Vite's VITE_API_URL, so the value is
 * baked into the static bundle at build time — changing API_URL means
 * rebuilding the web image, not just restarting it. UI_URL in the same
 * .env is the matching public dashboard origin; the API reads it as
 * its CORS allowlist (see packages/api). When VITE_API_URL IS set,
 * it wins exactly as before.
 */
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

const configuredApiBase = trimTrailingSlash(
  (import.meta.env.VITE_API_URL ?? "").trim(),
);
const API_BASE = configuredApiBase;

function eventsUrlFor(apiBase: string): string {
  const url = new URL(apiBase, window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/events`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

const EVENTS_URL = eventsUrlFor(API_BASE);

/**
 * Client-side stream retention (Phase 6) — mirrors the API's event
 * history policy: decision records (decision_id non-null) are kept
 * up to the most recent 5,000 and everything else (simulator
 * chatter) up to the most recent 1,000, so a busy simulator hour can
 * never push the day's sparse paper decisions out of the tab.
 * The list is newest-first, so the caps keep the head of each class.
 */
const MAX_DECISION_EVENTS = 5000;
const MAX_OTHER_EVENTS = 1000;

function trimEvents(list: FleetEvent[]): FleetEvent[] {
  let decisions = 0;
  let others = 0;
  const out: FleetEvent[] = [];
  for (const e of list) {
    if (e.decision_id !== null) {
      if (decisions >= MAX_DECISION_EVENTS) continue;
      decisions += 1;
    } else {
      if (others >= MAX_OTHER_EVENTS) continue;
      others += 1;
    }
    out.push(e);
  }
  return out;
}

/** Shape of GET /events/history (Phase 6): stamped events, newest first. */
interface EventHistoryResponse {
  latestSeq: number;
  events: FleetEvent[];
}

const params = new URLSearchParams(window.location.search);

export function App() {
  const [bots, setBots] = useState<BotConfig[]>([]);
  // Per-bot allocation (v49/v51): effective allocation_usd per
  // codename from GET /bots/:codename/params, used as each bot's
  // display book base (equity = allocation + realized). Absent
  // entries fall back to the $10,000 default in computeStats.
  const [allocations, setAllocations] = useState<Map<string, number>>(
    new Map(),
  );
  const [botsError, setBotsError] = useState<string | null>(null);
  // Mode switch (Phase 5): the API-owned mode state (desired + the
  // engine's reported running mode). The header badge shows the
  // running mode when known, else the desired one.
  const [modeState, setModeState] = useState<ModeState | null>(null);
  // Paper keys readout (Phase 12): presence only, from GET /keys/status.
  const [keysStatus, setKeysStatus] = useState<KeysStatus | null>(null);
  // Schwab setup wizard (v37): open state lives here so the header
  // chip/button can launch it (including as the re-login home when the
  // refresh token has expired).
  const [schwabWizardOpen, setSchwabWizardOpen] = useState(false);
  // Market weather (v24): the engine's SPY verdict via the API. Drives
  // the dome's particle weather (through weatherRef, read per frame)
  // and the overlay chip on the landscape.
  const [weather, setWeather] = useState<MarketWeather | null>(null);
  // A mode the user picked in the dropdown but hasn't confirmed yet.
  const [modeChoice, setModeChoice] = useState<FleetMode | null>(null);
  const [modeBusy, setModeBusy] = useState(false);
  const [status, setStatus] = useState<WsStatus>("connecting");
  // Totals-bar sync indicator (v36): true while this tab is (re)seeding
  // its event stream from the API's persisted history. Starts true on
  // mount (the Phase 6 seed has not landed yet), is set again at the
  // start of every reseed (reseedAfterReset), and clears only when that
  // seed/reseed data has actually been applied to `events` — or when
  // the seed fetch settles as failed, since history is best-effort and
  // the live stream continues (see the seed/reseed comments below).
  // No timer drives this state.
  const [syncing, setSyncing] = useState(true);
  const [events, setEvents] = useState<FleetEvent[]>([]);
  const [tab, setTab] = useState<MainTab>(
    params.get("tab") === "leaderboard" ? "leaderboard" : "landscape",
  );
  const [feedOpen, setFeedOpen] = useState(params.get("feed") === "open");
  const [feedTab, setFeedTab] = useState<FeedTab>("trades");
  const [botFilter, setBotFilter] = useState<string>("all");
  const [textFilter, setTextFilter] = useState<string>("");
  const [selected, setSelected] = useState<FleetEvent | null>(null);
  const [highlightDecision, setHighlightDecision] = useState<string | null>(null);
  const [webglFailed, setWebglFailed] = useState(false);
  // Building inspect dialog (hover/tap a building in the landscape):
  // which bot is open and whether it was pinned open by a tap/click.
  const [inspect, setInspect] = useState<{ name: string; pinned: boolean } | null>(
    null,
  );
  // Kill switch: the API-owned control state (halts + audit tail) and
  // the audit entries rendered as system rows in the trade stream.
  const [control, setControl] = useState<ControlState | null>(null);
  const [controlLog, setControlLog] = useState<AuditEntry[]>([]);
  const [controlBusy, setControlBusy] = useState(false);
  // Arm switch (Keith, 2026-11-01): a client-side safety interlock in
  // the kill bar. While DISARMED (the default, and never persisted),
  // every Kill / Kill + liquidate button — kill bar and per-bot
  // dialog — is inactive. Arming is deliberate, and the switch drops
  // back to disarmed after any kill action fires. Resume is never
  // gated: restarting a halted bot is a recovery action, not a hazard.
  const [killArmed, setKillArmed] = useState(false);
  // Liquidate confirmation (any scope) — set when a liquidate is
  // requested, cleared on cancel/confirm.
  const [confirmLiquidate, setConfirmLiquidate] = useState<{
    scope: "bot" | "fleet";
    codename?: string;
    label: string;
    positions: number;
  } | null>(null);
  // Reset All Data confirmation (v22): the modal stays open until
  // cancelled or confirmed, and its confirm button is disabled until
  // the user types RESET — a wipe gets a stronger gate than a
  // liquidate's single click.
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetText, setResetText] = useState("");

  const effectsRef = useRef<EffectEvent[]>([]);
  /** Sequence numbers already in state (Phase 6): live frames and
   *  history rows merge by seq — a frame whose seq is already here
   *  is a duplicate and is dropped. */
  const seenSeqRef = useRef<Set<number>>(new Set());
  const statsRef = useRef(computeStats([], []));
  const inspectAnchorRef = useRef<InspectAnchor | null>(null);
  const inspectControlRef = useRef<InspectControl | null>(null);
  /** Bot NAMES currently halted — the landscape reads this every frame. */
  const haltedRef = useRef<Set<string>>(new Set());
  /** Latest market weather — the landscape reads this every frame. */
  const weatherRef = useRef<MarketWeather | null>(null);

  function dismissInspect(): void {
    inspectControlRef.current?.dismiss();
    setInspect(null);
  }

  // Escape closes the inspect dialog.
  useEffect(() => {
    if (!inspect) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") dismissInspect();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspect]);

  const botByName = useMemo(() => new Map(bots.map((b) => [b.name, b])), [bots]);
  const botByCodename = useMemo(
    () => new Map(bots.map((b) => [b.codename, b])),
    [bots],
  );
  // Sim books seed at $10,000 in the engine regardless of
  // allocation_usd, so sim-mode display keeps the $10,000 base to
  // match the book being traded; paper/connected use each bot's
  // allocation.
  const simMode =
    (modeState?.running?.mode ?? modeState?.desired) === "sim";
  const stats = useMemo(
    () => computeStats(bots, events, simMode ? undefined : allocations),
    [bots, events, allocations, simMode],
  );
  const totals = useMemo(() => computeTotals(events), [events]);
  const nameForCodename = (codename: string): string =>
    botByCodename.get(codename)?.name ?? codename;
  /** Names of bots whose kill switch is engaged right now. */
  const haltedNames = useMemo(() => {
    const set = new Set<string>();
    if (control) {
      for (const [codename, b] of Object.entries(control.bots)) {
        if (b.halted) {
          const bot = botByCodename.get(codename);
          if (bot) set.add(bot.name);
        }
      }
    }
    return set;
  }, [control, botByCodename]);

  useEffect(() => {
    haltedRef.current = haltedNames;
  }, [haltedNames]);

  useEffect(() => {
    weatherRef.current = weather;
  }, [weather]);

  /**
   * After a Reset All Data (v22) the API's history restarts its
   * sequence at 1, so every seq this tab has seen is stale: drop the
   * local stream and reseed from the fresh history (which holds just
   * the DATA_RESET audit record until trading resumes). The merge is
   * the same seq-based dedupe as the load-time seed, so a live frame
   * that beats the fetch back is kept exactly once.
   */
  function reseedAfterReset(): void {
    // v36: a reseed is a resync — the totals bar shows its progress
    // animation from here until the fresh seed below has been applied.
    setSyncing(true);
    seenSeqRef.current.clear();
    setEvents([]);
    fetch(`${API_BASE}/events/history`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<EventHistoryResponse>;
      })
      .then((data) => {
        const fresh = data.events.filter((e) => {
          if (typeof e.seq !== "number") return true;
          if (seenSeqRef.current.has(e.seq)) return false;
          seenSeqRef.current.add(e.seq);
          return true;
        });
        if (fresh.length === 0) {
          // The fresh seed landed and it is empty (e.g. just the
          // reset record has no trade events yet) — that IS the seed
          // applied, so the resync is over.
          setSyncing(false);
          return;
        }
        setEvents((prev) =>
          trimEvents(
            [...prev, ...fresh].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)),
          ),
        );
        // v36: clear only after the fresh seed has been applied above.
        setSyncing(false);
      })
      .catch(() => {
        // Best-effort: the live stream still delivers the DATA_RESET
        // record and everything after it. The reseed attempt has
        // settled, so end the resync indicator rather than leaving
        // the totals bar animating over live data forever.
        setSyncing(false);
      });
  }

  /** Merge an audit entry into the stream's control log (insert new,
   *  or replace in place when a liquidation report completes it). */
  function mergeAuditEntry(entry: AuditEntry): void {
    setControlLog((prev) => {
      const idx = prev.findIndex((e) => e.id === entry.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = entry;
        return next;
      }
      return [entry, ...prev].slice(0, 100);
    });
  }

  /** Fire one control action at the API; the response carries the fresh
   *  state (and, for liquidations, the report), and the same change is
   *  broadcast over the WebSocket to every other open dashboard. */
  async function postControl(path: string): Promise<void> {
    setControlBusy(true);
    try {
      const res = await fetch(`${API_BASE}${path}`, { method: "POST" });
      const data = (await res.json()) as {
        state?: ControlState;
        entry?: AuditEntry | null;
      };
      if (data.state) setControl(data.state);
      if (data.entry) mergeAuditEntry(data.entry);
      if (data.entry?.action === "reset") reseedAfterReset();
    } catch {
      // The WebSocket broadcast / next /control fetch reconciles state;
      // a failed POST simply leaves the previous state on screen.
    } finally {
      setControlBusy(false);
    }
  }

  // Kill actions are gated by the arm switch (defense in depth: the
  // buttons are disabled while disarmed, and the handlers refuse too).
  // Each fired kill action consumes the arm — the switch must be
  // flipped again for the next one.
  const killBot = (codename: string): void => {
    if (!killArmed) return;
    setKillArmed(false);
    void postControl(`/control/bots/${codename}/kill`);
  };
  const resumeBot = (codename: string): void =>
    void postControl(`/control/bots/${codename}/resume`);
  const killFleet = (): void => {
    if (!killArmed) return;
    setKillArmed(false);
    void postControl(`/control/fleet/kill`);
  };
  const resumeFleet = (): void => void postControl(`/control/fleet/resume`);

  /** Liquidate always goes through the confirmation modal first. */
  function askLiquidateBot(bot: BotConfig): void {
    if (!killArmed) return;
    const s = stats.get(bot.name);
    setConfirmLiquidate({
      scope: "bot",
      codename: bot.codename,
      label: bot.name,
      positions: s ? s.openPositions.length : 0,
    });
  }
  function askLiquidateFleet(): void {
    if (!killArmed) return;
    let positions = 0;
    for (const s of stats.values()) positions += s.openPositions.length;
    setConfirmLiquidate({
      scope: "fleet",
      label: "ALL BOTS",
      positions,
    });
  }
  function confirmLiquidateNow(): void {
    const c = confirmLiquidate;
    if (!c || !killArmed) return;
    setConfirmLiquidate(null);
    setKillArmed(false);
    void postControl(
      c.scope === "fleet"
        ? `/control/fleet/kill-liquidate`
        : `/control/bots/${c.codename}/kill-liquidate`,
    );
  }

  // Reset All Data (v22) is arm-gated exactly like the kill actions —
  // the button is disabled while disarmed and this handler refuses
  // too — and firing it consumes the arm like any kill action.
  function askResetAll(): void {
    if (!killArmed) return;
    setResetText("");
    setConfirmReset(true);
  }
  function confirmResetNow(): void {
    if (!confirmReset || !killArmed) return;
    // The modal's confirm button enforces this too; defense in depth.
    if (resetText.trim() !== "RESET") return;
    setConfirmReset(false);
    setKillArmed(false);
    void postControl(`/control/fleet/reset`);
  }

  // --- Mode switch (Phase 5) ------------------------------------------
  // Picking a different mode in the header dropdown only stages it
  // (modeChoice); the inline Switch button fires POST /mode. The API
  // stores the choice, the running engine notices on its control poll
  // and restarts into it — modeState.switching stays true (and this
  // control disabled) until the engine reports the new running mode.
  async function postModeSwitch(target: FleetMode): Promise<void> {
    setModeBusy(true);
    try {
      const res = await fetch(`${API_BASE}/mode`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: target }),
      });
      const data = (await res.json()) as {
        state?: ModeState;
        error?: string;
      };
      if (data.state) setModeState(data.state);
    } catch {
      // The WS broadcast / next /mode fetch reconciles state; a failed
      // POST simply leaves the previous state on screen.
    } finally {
      setModeBusy(false);
      setModeChoice(null);
    }
  }
  function confirmModeSwitch(): void {
    if (!modeChoice || modeBusy) return;
    void postModeSwitch(modeChoice);
  }
  useEffect(() => {
    statsRef.current = stats;
  }, [stats]);

  // Mode state (Phase 5): fetched once from GET /mode, then kept live
  // by the WebSocket "mode" broadcasts (switch requested / engine
  // reported). The header badge derives from this, not from /health —
  // after a dashboard switch the API's own env no longer describes
  // what the engine is running.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/mode`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ModeState>;
      })
      .then((data) => {
        if (!cancelled) setModeState(data);
      })
      .catch(() => {
        // Mode badge/switch are best-effort on load; the WS broadcast
        // delivers state live as soon as anything changes.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Market weather (v24): fetched once from GET /weather so a fresh
  // dashboard shows the right sky immediately, then kept live by the
  // WebSocket "weather" broadcasts (the engine re-judges hourly).
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/weather`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<MarketWeather | null>;
      })
      .then((data) => {
        if (!cancelled) setWeather(data);
      })
      .catch(() => {
        // Best-effort: the dome keeps its calm default until a
        // broadcast or a later load delivers the weather.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Paper keys status (Phase 12): fetched once on load, refreshed on
  // an interval — flipping keys means editing a file on the host, and
  // the readout should notice without a dashboard reload. Presence
  // only; the API never serves a secret value. Factored into a
  // callable (v37) so the Schwab wizard can trigger an immediate
  // chip refresh via its onChanged callback after a mutation.
  const refetchKeysStatus = useCallback((): void => {
    fetch(`${API_BASE}/keys/status`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<KeysStatus>;
      })
      .then((data) => {
        setKeysStatus(data);
      })
      .catch(() => {
        // Best-effort readout; absence renders as "unknown".
      });
  }, []);

  useEffect(() => {
    refetchKeysStatus();
    const timer = setInterval(refetchKeysStatus, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, [refetchKeysStatus]);

  // Per-bot allocations (v51): fetched per bot from the params API
  // once the bot list lands, refreshed on the same 60s cadence as
  // the keys readout (a panel save also triggers an immediate
  // refetch via Leaderboard's onParamsSaved). Best-effort: a failed
  // fetch keeps the previous value, else the $10,000 fallback.
  const refetchAllocations = useCallback((): void => {
    for (const bot of bots) {
      fetch(`${API_BASE}/bots/${bot.codename}/params`)
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json() as Promise<{
            values?: Record<string, unknown>;
          }>;
        })
        .then((data) => {
          const value = data.values?.allocation_usd;
          if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
            return;
          }
          setAllocations((prev) =>
            prev.get(bot.codename) === value
              ? prev
              : new Map(prev).set(bot.codename, value),
          );
        })
        .catch(() => {
          // Best-effort display base; fallback covers absence.
        });
    }
  }, [bots]);

  useEffect(() => {
    refetchAllocations();
    const timer = setInterval(refetchAllocations, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, [refetchAllocations]);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/bots`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<BotConfig[]>;
      })
      .then((data) => {
        if (!cancelled) setBots(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setBotsError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/control`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ControlState>;
      })
      .then((data) => {
        if (cancelled) return;
        setControl(data);
        // The audit tail seeds the trade stream's system rows.
        setControlLog([...data.audit].slice(0, 100));
      })
      .catch(() => {
        // Kill-switch state is best-effort on load; the WS broadcast
        // delivers it live as soon as any action happens.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Event history (Phase 6): seed the stream from the API's stored
  // history BEFORE relying on the live socket, so the Decisions tab
  // shows the full day even if this tab was closed while the bots
  // were deciding. The merge is by API sequence number: history rows
  // already seen live (a frame can beat the fetch back) are skipped,
  // and everything is unioned newest-first by seq.
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE}/events/history`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<EventHistoryResponse>;
      })
      .then((data) => {
        if (cancelled) return;
        const fresh = data.events.filter((e) => {
          if (typeof e.seq !== "number") return true;
          if (seenSeqRef.current.has(e.seq)) return false;
          seenSeqRef.current.add(e.seq);
          return true;
        });
        if (fresh.length === 0) {
          // v36: the initial seed landed and it is empty — the seed
          // has been applied, so the initial sync is over.
          setSyncing(false);
          return;
        }
        setEvents((prev) => {
          const seen = new Set<number>();
          const merged: FleetEvent[] = [];
          // Live frames already in state are the newest — they keep
          // the head. History follows, ordered by seq descending.
          for (const e of prev) {
            if (typeof e.seq === "number") {
              if (seen.has(e.seq)) continue;
              seen.add(e.seq);
            }
            merged.push(e);
          }
          const historyDesc = [...fresh].sort(
            (a, b) => (b.seq ?? 0) - (a.seq ?? 0),
          );
          for (const e of historyDesc) {
            if (typeof e.seq === "number") {
              if (seen.has(e.seq)) continue;
              seen.add(e.seq);
            }
            merged.push(e);
          }
          return trimEvents(merged);
        });
        // v36: clear only after the initial seed has been applied
        // to `events` above.
        setSyncing(false);
      })
      .catch(() => {
        // History is best-effort on load; the live stream still runs
        // and any gap is limited to events from before this load.
        // The seed attempt has settled, so end the initial sync
        // indicator rather than animating over live data forever.
        if (!cancelled) setSyncing(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const ws = new WebSocket(EVENTS_URL);
    ws.onopen = () => setStatus("connected");
    ws.onclose = () => setStatus("disconnected");
    ws.onerror = () => setStatus("disconnected");
    ws.onmessage = (message) => {
      try {
        const parsed = JSON.parse(String(message.data)) as
          | FleetEvent
          | ControlMessage
          | ModeMessage
          | WeatherMessage;
        if ((parsed as WeatherMessage).kind === "weather") {
          setWeather((parsed as WeatherMessage).state);
          return;
        }
        if ((parsed as ControlMessage).kind === "control") {
          const msg = parsed as ControlMessage;
          setControl(msg.state);
          if (msg.entry) mergeAuditEntry(msg.entry);
          // A reset broadcast (from any open dashboard) restarts the
          // history sequence — reseed this tab's stream too.
          if (msg.entry?.action === "reset") reseedAfterReset();
          return;
        }
        if ((parsed as ModeMessage).kind === "mode") {
          setModeState((parsed as ModeMessage).state);
          return;
        }
        const event = parsed as FleetEvent;
        // Phase 6: drop frames the history seed already delivered.
        if (typeof event.seq === "number") {
          if (seenSeqRef.current.has(event.seq)) return;
          seenSeqRef.current.add(event.seq);
        }
        if (event.type === "close" && event.pnl !== null && event.pnl !== 0) {
          effectsRef.current.push({
            bot: event.bot,
            kind: event.pnl > 0 ? "win" : "loss",
            ts: Date.now(),
          });
        } else if (event.type === "open") {
          effectsRef.current.push({ bot: event.bot, kind: "open", ts: Date.now() });
        }
        setEvents((prev) => trimEvents([event, ...prev]));
      } catch {
        // Ignore malformed frames; the stream is internal and typed.
      }
    };
    return () => ws.close();
  }, []);

  const filteredEvents =
    botFilter === "all" ? events : events.filter((e) => e.bot === botFilter);
  // Free-text filter (Keith, 2026-11-03): type-as-you-go match against
  // bot, symbol (incl. Vega's OCC contract symbols), type and reason
  // text — e.g. typing QQQ narrows the stream to QQQ rows only.
  const textQuery = textFilter.trim().toLowerCase();
  const matchesText = (e: FleetEvent): boolean =>
    textQuery === "" ||
    [e.bot, e.symbol ?? "", e.type, e.reason ?? ""]
      .join(" ")
      .toLowerCase()
      .includes(textQuery);
  const textFilteredEvents = filteredEvents.filter(matchesText);
  const tradeEvents = textFilteredEvents.filter(
    (e) => e.type === "open" || e.type === "close",
  );
  const latest = events[0];

  // Kill-switch actions render as system rows interleaved into the
  // trade list by timestamp. They live in their own state array and are
  // merged only at render time — they never enter the PnL math in
  // fleetState (computeStats/computeTotals see trade events only).
  // While a text query is active the control (kill-switch) rows step
  // aside — the user is hunting trades, not system rows.
  const visibleControl =
    textQuery === ""
      ? controlLog.filter(
          (e) =>
            botFilter === "all" ||
            e.scope === "fleet" ||
            nameForCodename(e.target ?? "") === botFilter,
        )
      : [];
  type FeedRow =
    | { kind: "trade"; ts: string; event: FleetEvent }
    | { kind: "control"; ts: string; entry: AuditEntry };
  const feedRows: FeedRow[] = [
    ...tradeEvents.map(
      (event): FeedRow => ({ kind: "trade", ts: event.ts, event }),
    ),
    ...visibleControl.map(
      (entry): FeedRow => ({ kind: "control", ts: entry.ts, entry }),
    ),
  ].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));

  const latestControl = controlLog[0];
  const latestIsControl =
    latestControl && (!latest || latestControl.ts >= latest.ts);

  function openDecision(event: FleetEvent): void {
    setSelected(event);
    setHighlightDecision(event.decision_id);
  }

  // Mode switch derivations (Phase 5): the badge shows what the engine
  // is actually running when it has reported, else the desired mode.
  const mode: FleetMode | null =
    modeState?.running?.mode ?? modeState?.desired ?? null;
  const desiredMode: FleetMode | null = modeState?.desired ?? null;
  const modeSwitching = modeState?.switching ?? false;
  /** A staged dropdown pick that still needs its inline confirmation. */
  const pendingMode: FleetMode | null =
    modeChoice !== null && modeChoice !== desiredMode ? modeChoice : null;
  /** Leaving Paper for another mode: open paper positions go unmanaged. */
  const leavingPaper =
    pendingMode !== null &&
    pendingMode !== "paper" &&
    (modeState?.running?.mode ?? desiredMode) === "paper";

  // Schwab chip (v37): presence + OAuth state only, from the same
  // GET /keys/status payload. Schwab is the LIVE-money venue, hence
  // the red-outlined chip — Alpaca/Kalshi above are paper keys.
  const schwabStateText =
    keysStatus === null || !keysStatus.schwab
      ? "…"
      : keysStatus.schwab.state === "no-key"
        ? "no key"
        : keysStatus.schwab.state === "not-authorized"
          ? "not authorized"
          : keysStatus.schwab.state === "authorized"
            ? keysStatus.schwab.refreshDaysLeft !== null
              ? `✓ · refresh ${keysStatus.schwab.refreshDaysLeft}d left`
              : "✓ authorized"
            : "expired — re-login needed";
  const schwabButtonLabel =
    keysStatus?.schwab?.state === "expired"
      ? "Schwab re-login"
      : keysStatus?.schwab?.state === "not-authorized"
        ? "Finish Schwab setup"
        : "Schwab setup";

  return (
    <main className="page">
      <header className="header">
        <div>
          <h1>Trader Bot Landscape</h1>
          <p className="build-version">Build {BUILD_VERSION}</p>
          <p className="subtitle">
            Five bots, one valley — live paper-trading visualization.
          </p>
        </div>
        <div className="header-badges">
          <div className="header-badges-row">
            <span className={`ws-status ws-${status}`}>
              <span className="dot" /> WebSocket: {status}
            </span>
            {mode && (
              <span className={`mode-badge mode-${mode}`} role="status">
                {mode === "sim"
                  ? "SIMULATED DATA"
                  : mode === "paper"
                    ? "PAPER TRADING"
                    : "LIVE — CONNECTED ACCOUNTS"}
              </span>
            )}
          </div>
          <div className="mode-switch">
            <div className="mode-switch-row">
              <label className="mode-switch-label" htmlFor="fleet-mode-select">
                Fleet mode
              </label>
              <select
                id="fleet-mode-select"
                className="mode-select"
                aria-label="Fleet run mode"
                value={modeChoice ?? desiredMode ?? "sim"}
                disabled={modeBusy || modeSwitching || modeState === null}
                onChange={(e) => {
                  const next = e.target.value as FleetMode;
                  setModeChoice(next === desiredMode ? null : next);
                }}
              >
                <option value="sim">Simulator</option>
                <option value="paper">Paper trading</option>
                {/* Live is listed because the fleet has three modes, but
                    LOCKED: going live is a per-bot, deliberate step and
                    must never be one dropdown flip away from real money.
                    When live trading is built, this option gets an
                    arm-and-confirm step like the kill switch's (and the
                    API stops refusing "connected" in ModeStore). */}
                <option value="connected" disabled>
                  Live cash account — not enabled yet
                </option>
              </select>
            </div>
            {modeSwitching && desiredMode && (
              <p className="mode-note" role="status">
                ⟳ Restarting the engine into {MODE_LABELS[desiredMode]}…
              </p>
            )}
            <p className="keys-status" role="status">
              Paper keys: Alpaca{" "}
              {keysStatus === null
                ? "…"
                : keysStatus.alpaca.loaded
                  ? `✓${keysStatus.alpaca.source !== "none" ? ` (${keysStatus.alpaca.source})` : ""}`
                  : "✗"}{" "}
              · Kalshi{" "}
              {keysStatus === null
                ? "…"
                : keysStatus.kalshi.loaded
                  ? `✓${keysStatus.kalshi.source !== "none" ? ` (${keysStatus.kalshi.source})` : ""}`
                  : "✗"}
            </p>
            <div className="schwab-row">
              <span
                className="key-chip key-chip-schwab"
                title="Schwab is the live-money venue: bots assigned to Schwab trade real funds in a real brokerage account, unlike the Alpaca and Kalshi paper keys above. The red outline is a live-money warning."
              >
                Schwab <span className="live-tag">LIVE</span> {schwabStateText}
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() => setSchwabWizardOpen(true)}
              >
                {schwabButtonLabel}
              </button>
            </div>
            {pendingMode && (
              <div
                className="mode-confirm"
                role="alertdialog"
                aria-label="Confirm mode switch"
              >
                <p className="mode-confirm-text">
                  Switch the whole fleet to{" "}
                  <strong>{MODE_LABELS[pendingMode]}</strong>? The engine
                  will restart — the dashboard reconnects in a few seconds.
                  {leavingPaper && (
                    <>
                      {" "}
                      Open <strong>paper positions will sit unmanaged</strong>{" "}
                      while the fleet is in {MODE_LABELS[pendingMode]} mode.
                    </>
                  )}
                </p>
                <div className="confirm-actions">
                  <button
                    className="btn"
                    onClick={() => setModeChoice(null)}
                    disabled={modeBusy}
                  >
                    Cancel
                  </button>
                  <button
                    className="btn mode-switch-btn"
                    onClick={confirmModeSwitch}
                    disabled={modeBusy}
                  >
                    {modeBusy
                      ? "Switching…"
                      : `Switch to ${MODE_LABELS[pendingMode]}`}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {botsError && <p className="error">Could not load bots: {botsError}</p>}

      <section
        className="totals-bar"
        aria-label="Trader bot realized totals"
        aria-busy={syncing}
      >
        <div className="total">
          <span className="total-label">Realized profits</span>
          {syncing ? (
            <span className="total-value total-syncing" role="status" aria-label="Syncing" />
          ) : (
            <span className="total-value pnl-pos">{fmtMoney(totals.profits)}</span>
          )}
        </div>
        <div className="total">
          <span className="total-label">Realized losses</span>
          {syncing ? (
            <span className="total-value total-syncing" role="status" aria-label="Syncing" />
          ) : (
            <span className="total-value pnl-neg">{fmtMoney(-totals.losses)}</span>
          )}
        </div>
        <div className="total">
          <span className="total-label">Net realized</span>
          {syncing ? (
            <span className="total-value total-syncing" role="status" aria-label="Syncing" />
          ) : (
            <span className={`total-value ${totals.net >= 0 ? "pnl-pos" : "pnl-neg"}`}>
              {fmtMoney(totals.net, true)}
            </span>
          )}
        </div>
        <div className="total total-meta">
          <span className="total-label">Closed trades seen</span>
          {syncing ? (
            <span className="total-value total-syncing" role="status" aria-label="Syncing" />
          ) : (
            <span className="total-value">{totals.closes}</span>
          )}
        </div>
      </section>

      <section
        className={`control-bar${killArmed ? " armed" : ""}`}
        aria-label="Kill switch controls"
      >
        <div className="control-status">
          <span className="control-title">⛔ Kill switch</span>
          <span className="control-state">
            {control === null
              ? "state unavailable"
              : control.allHalted
                ? "ALL BOTS HALTED"
                : control.anyHalted
                  ? `${haltedNames.size} of ${bots.length} bots halted`
                  : "all bots active"}
            {control?.pendingReset ? " · 🧹 DATA RESET IN PROGRESS" : ""}
          </span>
        </div>
        <div className="control-arm">
          <button
            type="button"
            role="switch"
            aria-checked={killArmed}
            aria-label="Arm the kill buttons"
            className={`arm-switch${killArmed ? " on" : ""}`}
            onClick={() => setKillArmed((v) => !v)}
          >
            <span className="arm-knob" />
          </button>
          <span className="arm-label">
            {killArmed
              ? "Kill buttons ARMED — one action, then they lock again"
              : "Kill buttons locked — flip the switch to arm"}
          </span>
        </div>
        <div className="control-actions">
          {control?.anyHalted && (
            <button
              className="btn resume"
              onClick={resumeFleet}
              disabled={controlBusy}
            >
              ▶ Resume all
            </button>
          )}
          <button
            className="btn kill"
            onClick={killFleet}
            disabled={controlBusy || !control || control.allHalted || !killArmed}
          >
            ⛔ Kill all
          </button>
          <button
            className="btn kill-liq"
            onClick={askLiquidateFleet}
            disabled={controlBusy || !control || !killArmed}
          >
            ⛔ Kill + liquidate all
          </button>
          <button
            className="btn reset-all"
            onClick={askResetAll}
            disabled={controlBusy || !control || !killArmed}
          >
            🧹 Reset all data
          </button>
        </div>
      </section>

      {control?.anyHalted && (
        <div className="halt-banner" role="alert">
          ⛔{" "}
          {control.allHalted
            ? "ALL BOTS HALTED — no bot is trading."
            : `Halted: ${[...haltedNames].join(", ")}.`}{" "}
          Halts persist across restarts until deliberately resumed.
        </div>
      )}

      <nav className="tabs" aria-label="Views">
        <button
          className={tab === "landscape" ? "tab active" : "tab"}
          onClick={() => setTab("landscape")}
        >
          Landscape
        </button>
        <button
          className={tab === "leaderboard" ? "tab active" : "tab"}
          onClick={() => setTab("leaderboard")}
        >
          Leaderboard
        </button>
      </nav>

      {tab === "landscape" ? (
        <section className="landscape-wrap" aria-label="Landscape">
          {webglFailed ? (
            <div className="landscape-fallback">
              <p>
                The 3D landscape needs WebGL, which this browser/device could
                not provide. The totals, leaderboard, and trade stream below
                are fully live without it.
              </p>
            </div>
          ) : bots.length === 0 ? (
            <div className="landscape-fallback">
              <p>Loading bots…</p>
            </div>
          ) : (
            <Landscape
              bots={bots}
              statsRef={statsRef}
              effectsRef={effectsRef}
              haltedRef={haltedRef}
              weatherRef={weatherRef}
              onUnavailable={() => setWebglFailed(true)}
              onInspect={(name, pinned) =>
                setInspect(name ? { name, pinned } : null)
              }
              inspectAnchorRef={inspectAnchorRef}
              inspectControlRef={inspectControlRef}
            />
          )}
          {weather && (
            <div
              className={`weather-chip ${weather.kind}`}
              title={`SPY weather as of ${fmtTimeFull(weather.asOf)} (${weather.source === "alpaca" ? "Alpaca paper feed" : "simulator"})`}
            >
              {weather.kind === "breakout"
                ? "✦ Breakout weather"
                : "☄ Downturn weather"}
              {" · SPY "}
              {weather.spyChangePct >= 0 ? "+" : "-"}
              {Math.abs(weather.spyChangePct).toFixed(2)}%
            </div>
          )}
        </section>
      ) : (
        <Leaderboard bots={bots} stats={stats} haltedNames={haltedNames} apiBase={API_BASE} onParamsSaved={refetchAllocations} />
      )}

      <section className="feed" aria-label="Trade stream">
        <button
          className="feed-bar"
          onClick={() => setFeedOpen((v) => !v)}
          aria-expanded={feedOpen}
        >
          <span className="feed-bar-title">
            Trade Stream <span className="feed-count">{tradeEvents.length}</span>
          </span>
          <span className="feed-latest">
            {latestIsControl
              ? `${describeControl(latestControl, nameForCodename)} · ${fmtTime(latestControl.ts)}`
              : latest
                ? `${latest.bot} ${latest.type === "close" ? "closed" : latest.type} ${latest.symbol ? `“${latest.symbol}”` : ""} · ${fmtTime(latest.ts)}`
                : "Waiting for events…"}
          </span>
          <span className="feed-chevron">{feedOpen ? "▾" : "▸"}</span>
        </button>

        {feedOpen && (
          <div className="feed-body">
            <div className="feed-controls">
              <div className="feed-tabs">
                <button
                  className={feedTab === "trades" ? "tab small active" : "tab small"}
                  onClick={() => setFeedTab("trades")}
                >
                  Trades
                </button>
                <button
                  className={feedTab === "decisions" ? "tab small active" : "tab small"}
                  onClick={() => setFeedTab("decisions")}
                >
                  Decisions
                </button>
              </div>
              <div className="feed-filter-group">
                <input
                  className="feed-search"
                  type="text"
                  placeholder="Filter… e.g. QQQ"
                  value={textFilter}
                  onChange={(e) => setTextFilter(e.target.value)}
                  aria-label="Filter the stream by text"
                />
                <label className="feed-filter">
                  Bot{" "}
                  <select
                    value={botFilter}
                    onChange={(e) => setBotFilter(e.target.value)}
                  >
                    <option value="all">All bots</option>
                    {bots.map((b) => (
                      <option key={b.codename} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>

            {feedTab === "trades" ? (
              <>
                {feedRows.length === 0 && (
                  <p className="empty">
                    {textQuery
                      ? `No trades match “${textFilter.trim()}”.`
                      : "No trades yet — the stream is live."}
                  </p>
                )}
                <ul className="feed-list">
                  {feedRows.map((row, i) => {
                    if (row.kind === "control") {
                      const entry = row.entry;
                      const entryBot = entry.target
                        ? botByCodename.get(entry.target)
                        : undefined;
                      return (
                        <li
                          key={`ctl-${entry.id}`}
                          className={`event system-row${entry.action === "resume" ? " resumed" : ""}`}
                        >
                          {entryBot ? (
                            <BotAvatar bot={entryBot} name={entryBot.name} />
                          ) : (
                            <span className="system-icon" aria-hidden="true">
                              {entry.action === "resume"
                                ? "▶"
                                : entry.action === "reset"
                                  ? "🧹"
                                  : entry.action === "restart"
                                    ? "🔄"
                                    : "⛔"}
                            </span>
                          )}
                          <span className="event-main">
                            {describeControl(entry, nameForCodename)} ·{" "}
                            {fmtTime(entry.ts)}
                          </span>
                          {entry.liquidation &&
                            entry.liquidation.failed.length > 0 && (
                              <span className="pnl-neg">
                                {entry.liquidation.failed.length} unclosable
                              </span>
                            )}
                        </li>
                      );
                    }
                    const event = row.event;
                    const bot = botByName.get(event.bot);
                    const verb =
                      event.side === "sell"
                        ? "sold"
                        : event.side === "buy"
                          ? "bought"
                          : event.type;
                    const highlighted =
                      highlightDecision !== null &&
                      event.decision_id === highlightDecision;
                    return (
                      <li
                        key={`${event.ts}-${event.decision_id ?? ""}-${i}`}
                        className={`event${highlighted ? " highlighted" : ""}`}
                      >
                        <BotAvatar bot={bot} name={event.bot} />
                        <span className="event-main">
                          <strong>{event.bot}</strong> {verb}{" "}
                          {event.symbol && <>“{event.symbol}”</>} ·{" "}
                          {fmtTime(event.ts)}
                        </span>
                        {event.type === "close" && event.pnl !== null && (
                          <span className={event.pnl >= 0 ? "pnl-pos" : "pnl-neg"}>
                            {fmtMoney(event.pnl, true)}
                          </span>
                        )}
                        <button
                          className="info-btn"
                          onClick={() => openDecision(event)}
                          title="Decision detail"
                          aria-label={`Decision detail for ${event.bot} ${event.symbol ?? ""}`}
                        >
                          ⓘ
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <>
                {textFilteredEvents.length === 0 && (
                  <p className="empty">
                    {textQuery
                      ? `No decisions match “${textFilter.trim()}”.`
                      : "No decisions recorded yet."}
                  </p>
                )}
                <ul className="feed-list">
                  {textFilteredEvents.map((event, i) => {
                    const executed = event.type === "open" || event.type === "close";
                    return (
                      <li
                        key={`d-${event.ts}-${event.decision_id ?? ""}-${i}`}
                        className={`event decision-row${executed ? "" : " vetoed"}`}
                        onClick={() => openDecision(event)}
                        title="Open decision detail"
                      >
                        <span className="decision-id">
                          #{event.decision_id ?? "—"}
                        </span>
                        <span className="event-main">
                          <strong>{event.bot}</strong> — {event.reason}
                        </span>
                        {!executed && (
                          <span className="veto-tag">{event.type}</span>
                        )}
                        <time className="event-ts">{fmtTime(event.ts)}</time>
                      </li>
                    );
                  })}
                </ul>
                <p className="hint">
                  Every signal becomes a decision row; trades link back by
                  decision id. Risk-Gate vetoes appear here greyed out —
                  Trendia's Phase 1 paper decisions emit them live.
                </p>
              </>
            )}
          </div>
        )}
      </section>

      {tab === "landscape" &&
        inspect &&
        botByName.get(inspect.name) &&
        stats.get(inspect.name) && (
          <BuildingInspect
            key={botByName.get(inspect.name)!.codename}
            bot={botByName.get(inspect.name)!}
            stats={stats.get(inspect.name)!}
            trades={events
              .filter(
                (e) =>
                  e.bot === inspect.name &&
                  (e.type === "open" || e.type === "close"),
              )
              .slice(0, 40)}
            anchorRef={inspectAnchorRef}
            controlRef={inspectControlRef}
            onClose={dismissInspect}
            halted={haltedNames.has(inspect.name)}
            controlBusy={controlBusy}
            killArmed={killArmed}
            onKill={() => killBot(botByName.get(inspect.name)!.codename)}
            onResume={() => resumeBot(botByName.get(inspect.name)!.codename)}
            onKillLiquidate={() =>
              askLiquidateBot(botByName.get(inspect.name)!)
            }
          />
        )}

      {confirmLiquidate && (
        <div
          className="modal-backdrop"
          onClick={() => setConfirmLiquidate(null)}
        >
          <div
            className="modal confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label="Confirm kill and liquidate"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h3>⛔ Kill + liquidate {confirmLiquidate.label}?</h3>
              <button
                className="modal-close"
                onClick={() => setConfirmLiquidate(null)}
              >
                ✕
              </button>
            </div>
            <p className="confirm-text">
              This halts{" "}
              {confirmLiquidate.scope === "fleet"
                ? "every bot on the team"
                : confirmLiquidate.label}{" "}
              and immediately closes{" "}
              <strong>
                {confirmLiquidate.positions} open position
                {confirmLiquidate.positions === 1 ? "" : "s"}
              </strong>{" "}
              at market prices. Closed positions cannot be reopened, and the
              halt persists across restarts until deliberately resumed. Any
              position that cannot be closed will be reported, not dropped.
            </p>
            <div className="confirm-actions">
              <button
                className="btn"
                onClick={() => setConfirmLiquidate(null)}
              >
                Cancel
              </button>
              <button
                className="btn kill-liq"
                onClick={confirmLiquidateNow}
                disabled={controlBusy}
              >
                {controlBusy
                  ? "Liquidating…"
                  : "Yes — kill + liquidate"}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmReset && (
        <div
          className="modal-backdrop"
          onClick={() => setConfirmReset(false)}
        >
          <div
            className="modal confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label="Confirm reset all data"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h3>🧹 Reset ALL data?</h3>
              <button
                className="modal-close"
                onClick={() => setConfirmReset(false)}
              >
                ✕
              </button>
            </div>
            <p className="confirm-text">
              This <strong>halts the whole team</strong>, wipes the trade
              history back to blank, and returns every bot's book to its{" "}
              <strong>allocation starting amount</strong> ($10,000 unless
              changed in its settings) — positions in the
              app's books and realized P&amp;L counters are erased, and
              the per-bot state files are reinitialized. The team stays{" "}
              <strong>halted</strong> afterwards; nothing trades until you
              Resume. The run mode (Simulator / Paper) and your keys file
              are not touched.
            </p>
            <p className="confirm-text">
              ⚠️ This resets <strong>app data only</strong> — it does NOT
              close positions at Alpaca or Kalshi. Any paper positions
              still open at the broker become untracked and are ignored
              by the app from then on.
            </p>
            <p className="confirm-text">
              Type <strong>RESET</strong> to confirm:
            </p>
            <input
              className="reset-type-input"
              type="text"
              value={resetText}
              onChange={(e) => setResetText(e.target.value)}
              placeholder="RESET"
              aria-label="Type RESET to confirm"
              autoFocus
            />
            <div className="confirm-actions">
              <button
                className="btn"
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </button>
              <button
                className="btn reset-all"
                onClick={confirmResetNow}
                disabled={controlBusy || resetText.trim() !== "RESET"}
              >
                {controlBusy ? "Resetting…" : "Yes — reset all data"}
              </button>
            </div>
          </div>
        </div>
      )}

      {selected && (
        <div className="modal-backdrop" onClick={() => setSelected(null)}>
          <div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="Decision detail"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div className="modal-title">
                <BotAvatar
                  bot={botByName.get(selected.bot)}
                  name={selected.bot}
                />
                <h3>
                  Decision #{selected.decision_id ?? "—"} — {selected.bot}
                </h3>
              </div>
              <button className="modal-close" onClick={() => setSelected(null)}>
                ✕
              </button>
            </div>
            <dl className="decision-grid">
              <dt>Trigger / reason</dt>
              <dd>{selected.reason}</dd>
              <dt>Action</dt>
              <dd>
                {selected.type}
                {selected.side ? ` · ${selected.side}` : ""}
              </dd>
              <dt>Instrument</dt>
              <dd>{selected.symbol ?? "—"}</dd>
              <dt>Quantity</dt>
              <dd>{selected.qty ?? "—"}</dd>
              <dt>Price</dt>
              <dd>{selected.price !== null ? fmtMoney(selected.price) : "—"}</dd>
              <dt>Realized PnL</dt>
              <dd
                className={
                  selected.pnl === null
                    ? ""
                    : selected.pnl >= 0
                      ? "pnl-pos"
                      : "pnl-neg"
                }
              >
                {selected.pnl !== null ? fmtMoney(selected.pnl, true) : "— (open)"}
              </dd>
              <dt>Timestamp</dt>
              <dd>{fmtTimeFull(selected.ts)}</dd>
              <dt>Bot equity after</dt>
              <dd>
                {stats.get(selected.bot)
                  ? fmtMoney(stats.get(selected.bot)!.equity)
                  : "—"}
              </dd>
            </dl>
            <p className="hint">
              Phases 1 + 3 + 4: Trendia's, Vega's and Snapback's decisions
              carry the full record — trigger, indicator values, params
              snapshot and the Risk-Gate verdict — in the reason text
              above (Vega's are labelled SHADOW · while his soak runs).
              The other bots still run the simulator (SIM ·) until their
              strategy plugins land.
            </p>
          </div>
        </div>
      )}

      {schwabWizardOpen && (
        <SchwabWizard
          apiBase={API_BASE}
          onClose={() => setSchwabWizardOpen(false)}
          onChanged={refetchKeysStatus}
        />
      )}
    </main>
  );
}

/** One row of GET /symbols/search (v30): a real Alpaca asset. */
interface SymbolResult {
  symbol: string;
  name: string;
  exchange: string;
}

/** Shape of GET /bots/:codename/candidates (v30). */
interface CandidatesResponse {
  codename: string;
  name: string;
  field: string;
  symbols: string[];
  editable: boolean;
}

/**
 * A bot's candidate list from the already-loaded GET /bots config —
 * the dialog's first paint, before the server refresh on expand.
 * Mirrors the API's rule (api/src/candidates.ts): Trendia/Snapback
 * read `universe`, Vega/Wesley read `candidate_pool` (falling back to
 * `watchlist_examples`), PolyCrypt9000 shows her four crypto pairs
 * and is not editable — she trades no stocks.
 */
function candidateListFromBot(bot: BotConfig): {
  symbols: string[];
  editable: boolean;
} {
  if (bot.codename === "polycrypt9000") {
    return { symbols: ["BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD"], editable: false };
  }
  if (Array.isArray(bot.universe)) {
    return {
      symbols: bot.universe.filter((v): v is string => typeof v === "string"),
      editable: true,
    };
  }
  if (Array.isArray(bot.candidate_pool) && bot.candidate_pool.length > 0) {
    return { symbols: [...bot.candidate_pool], editable: true };
  }
  if (
    Array.isArray(bot.watchlist_examples) &&
    bot.watchlist_examples.length > 0
  ) {
    return { symbols: [...bot.watchlist_examples], editable: true };
  }
  return { symbols: [], editable: true };
}

interface BuildingInspectProps {
  bot: BotConfig;
  stats: BotStats;
  /** This bot's trade events (opens + closes), newest first. */
  trades: FleetEvent[];
  anchorRef: { current: InspectAnchor | null };
  controlRef: { current: InspectControl | null };
  onClose: () => void;
  /** Kill-switch state for this bot + its control actions. The buttons
   *  are deliberate clicks inside the dialog — hover only opens it. */
  halted: boolean;
  controlBusy: boolean;
  /** Arm-switch state from the kill bar: kill buttons in this dialog
   *  are inactive while the switch is disarmed. */
  killArmed: boolean;
  onKill: () => void;
  onResume: () => void;
  onKillLiquidate: () => void;
}

/**
 * Building inspect dialog: opened by hovering (desktop) or tapping
 * (phone) a building in the landscape. Shows the bot's picker-resolved
 * avatar, equity and realized PnL, its CURRENT HOLDINGS (open positions
 * from the client team state) — always visible — and, below the Watch
 * List buttons, the v30 sections, collapsed by default: the bot's
 * WATCH LIST (candidate list), ADD SYMBOLS (live Alpaca search +
 * Submit, persisted server-side) and TODAY'S TRADES. All live: the App
 * re-renders on every event, so an open dialog updates in place.
 * (Data note: since Phase 6 the App seeds from the API's persisted
 * event history — GET /events/history — and merges the live stream by
 * sequence number, so "today" is the stored history plus this session's
 * live events, not just what streamed past this tab.)
 *
 * Position: the scene publishes the building's name-plate anchor every
 * frame; this dialog re-reads it on its own rAF and pins itself under
 * the plate (flipping above it near the viewport bottom), clamped to
 * the viewport. No React state is involved in the tracking, so the
 * camera drift costs no re-renders.
 */
function BuildingInspect({
  bot,
  stats,
  trades,
  anchorRef,
  controlRef,
  onClose,
  halted,
  controlBusy,
  killArmed,
  onKill,
  onResume,
  onKillLiquidate,
}: BuildingInspectProps) {
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const startedAt = performance.now();
    let raf = 0;
    const tick = (): void => {
      raf = requestAnimationFrame(tick);
      const el = rootRef.current;
      if (!el) return;
      const a = anchorRef.current;
      if (!a || a.name !== bot.name || !a.visible) {
        // Fallback if the scene stops publishing anchors: reveal the
        // dialog centered near the top instead of leaving it hidden.
        if (performance.now() - startedAt > 600 && el.style.opacity !== "1") {
          el.style.transform = `translate(${Math.round(window.innerWidth / 2 - el.offsetWidth / 2)}px, 84px)`;
          el.style.opacity = "1";
        }
        return;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let x = a.x - w / 2;
      let y = a.y + 42; // under the name plate
      if (y + h > window.innerHeight - 8) y = a.y - 42 - h; // flip above
      x = Math.max(8, Math.min(x, window.innerWidth - w - 8));
      y = Math.max(8, Math.min(y, Math.max(8, window.innerHeight - h - 8)));
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
      el.style.opacity = "1";
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [anchorRef, bot.name]);

  // --- Watch List + Add Symbols (v30) ---------------------------------
  // Collapsed by default: everything below the two buttons (watch
  // list, add symbols, today's trades) stays hidden until Watch List
  // is tapped. Current holdings sits above the buttons and is always
  // visible. The candidate list starts from the already-loaded bot
  // config and refreshes from the server on expand, so an add made in
  // another tab (or by the API) shows up here.
  const initialCandidates = useMemo(() => candidateListFromBot(bot), [bot]);
  const [expanded, setExpanded] = useState(false);
  const [candidates, setCandidates] = useState<string[]>(
    initialCandidates.symbols,
  );
  const [candidatesEditable, setCandidatesEditable] = useState(
    initialCandidates.editable,
  );
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SymbolResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedSym, setSelectedSym] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNote, setSubmitNote] = useState<string | null>(null);
  // Engine restart (v30): the "Restart now" button lives at the end
  // of the add-success notification above — it appears only after a
  // successful add, and restarts the whole engine (all five bots) so
  // the new symbol becomes tradable.
  const [restarting, setRestarting] = useState(false);
  const [restartDone, setRestartDone] = useState(false);
  const [restartNote, setRestartNote] = useState<string | null>(null);
  const [restartError, setRestartError] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    fetch(`${API_BASE}/bots/${bot.codename}/candidates`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<CandidatesResponse>;
      })
      .then((data) => {
        if (cancelled) return;
        setCandidates(data.symbols);
        setCandidatesEditable(data.editable);
        setCandidatesError(null);
      })
      .catch(() => {
        if (!cancelled) {
          setCandidatesError(
            "Could not refresh the watch list from the server — showing the list from page load.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, bot.codename]);

  // Live typeahead: debounced 300 ms; a stale (superseded) response
  // is dropped by sequence number so fast typing never shows an old
  // query's matches under the new one.
  useEffect(() => {
    const q = query.trim();
    if (q.length === 0) {
      setResults([]);
      setSearchError(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const seq = ++searchSeqRef.current;
    const timer = window.setTimeout(() => {
      fetch(`${API_BASE}/symbols/search?q=${encodeURIComponent(q)}`)
        .then(async (res) => {
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as {
              error?: string;
            } | null;
            throw new Error(body?.error ?? `HTTP ${res.status}`);
          }
          return res.json() as Promise<{ results: SymbolResult[] }>;
        })
        .then((data) => {
          if (searchSeqRef.current !== seq) return;
          setResults(data.results);
          setSearchError(null);
        })
        .catch((err: unknown) => {
          if (searchSeqRef.current !== seq) return;
          setResults([]);
          setSearchError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearching(false);
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const openAddSymbols = (): void => {
    setExpanded(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 50);
  };

  const submitAdd = async (): Promise<void> => {
    if (!selectedSym || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitNote(null);
    setRestarting(false);
    setRestartDone(false);
    setRestartNote(null);
    setRestartError(null);
    try {
      const res = await fetch(
        `${API_BASE}/bots/${bot.codename}/candidates`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ symbol: selectedSym }),
        },
      );
      const data = (await res.json().catch(() => null)) as {
        symbols?: string[];
        added?: string;
        note?: string;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setCandidates(
        data?.symbols ?? [...candidates, selectedSym],
      );
      setJustAdded(data?.added ?? selectedSym);
      setSubmitNote(
        data?.note ?? "Tradable after the next engine restart.",
      );
      setQuery("");
      setResults([]);
      setSelectedSym(null);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  // Engine restart (v30): POST /engine/restart records the request;
  // the engine picks it up on its next control poll (≤1 s), exits,
  // and Docker relaunches it with the new symbol tradable. The POST
  // waits (bounded) for the fresh boot to confirm the restart, so the
  // confirmation below says what actually happened. A failed request
  // leaves the button in place to retry — nothing was restarted.
  const requestRestart = async (): Promise<void> => {
    if (restarting || restartDone || !justAdded) return;
    setRestarting(true);
    setRestartError(null);
    try {
      const res = await fetch(`${API_BASE}/engine/restart`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ symbol: justAdded }),
      });
      const data = (await res.json().catch(() => null)) as {
        alreadyPending?: boolean;
        restarted?: boolean;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setRestartDone(true);
      setRestartNote(
        data?.alreadyPending
          ? "A restart is already requested — the engine will restart shortly."
          : data?.restarted
            ? `Engine restarted — all five bots reloaded, positions kept. ${justAdded} is now tradable.`
            : "Restart requested — the engine is restarting; the new symbol becomes tradable once it is back.",
      );
    } catch (err) {
      setRestartError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className="inspect-dialog"
      role="dialog"
      aria-label={`${bot.name} — holdings, watch list and today's trades`}
      onMouseEnter={() => controlRef.current?.holdOpen()}
      onMouseLeave={() => controlRef.current?.releaseHold()}
    >
      <div className="modal-head">
        <div className="modal-title">
          <BotAvatar bot={bot} name={bot.name} />
          <h3>{bot.name}</h3>
          {halted && <span className="halted-badge">⛔ HALTED</span>}
        </div>
        <button
          className="modal-close"
          onClick={onClose}
          aria-label={`Close ${bot.name} details`}
        >
          ✕
        </button>
      </div>

      <div className="inspect-stats">
        <span>
          Equity{" "}
          <strong>
            {fmtMoney(stats.equity)} of {fmtMoney(stats.allocation)}
          </strong>
        </span>
        <span>
          Realized{" "}
          <strong className={stats.realized >= 0 ? "pnl-pos" : "pnl-neg"}>
            {fmtMoney(stats.realized, true)}
          </strong>
        </span>
        <span>
          Open <strong>{stats.openPositions.length}</strong>
        </span>
      </div>

      <div className="inspect-controls">
        {halted ? (
          <>
            <span className="inspect-halted-note">
              Kill switch engaged — this bot is not trading.
            </span>
            <div className="control-actions">
              <button
                className="btn resume small"
                onClick={onResume}
                disabled={controlBusy}
              >
                ▶ Resume
              </button>
              <button
                className="btn kill-liq small"
                onClick={onKillLiquidate}
                disabled={controlBusy || !killArmed}
              >
                ⛔ Kill + liquidate
              </button>
            </div>
            {!killArmed && (
              <span className="inspect-lock-note">
                🔒 Liquidate is locked — arm the kill switch in the bar
                above to enable it.
              </span>
            )}
          </>
        ) : (
          <>
            <div className="control-actions">
              <button
                className="btn kill small"
                onClick={onKill}
                disabled={controlBusy || !killArmed}
              >
                ⛔ Kill
              </button>
              <button
                className="btn kill-liq small"
                onClick={onKillLiquidate}
                disabled={controlBusy || !killArmed}
              >
                ⛔ Kill + liquidate
              </button>
            </div>
            {!killArmed && (
              <span className="inspect-lock-note">
                🔒 Kill buttons are locked — arm the kill switch in the
                bar above to enable them.
              </span>
            )}
          </>
        )}
      </div>

      <h4 className="picker-group">Current holdings</h4>
      {stats.openPositions.length === 0 ? (
        <p className="empty">No open positions right now.</p>
      ) : (
        <ul className="inspect-list">
          {stats.openPositions.map((p) => (
            <li key={p.key}>
              <span className="inspect-item">
                <strong>“{p.symbol}”</strong>
                {(p.qty !== null || p.price !== null) && (
                  <>
                    {" "}
                    — {p.side ?? ""} {p.qty ?? ""}
                    {p.price !== null ? ` @ ${fmtMoney(p.price)}` : ""}
                  </>
                )}
              </span>
              <span className="event-ts">opened {fmtTime(p.ts)}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="watch-actions">
        <button
          type="button"
          className={`btn small${expanded ? " active" : ""}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          Watch List
        </button>
        <button
          type="button"
          className="btn small"
          disabled={!candidatesEditable}
          title={
            candidatesEditable
              ? undefined
              : `${bot.name} trades crypto pairs, not stocks — nothing to add`
          }
          onClick={openAddSymbols}
        >
          + Add Symbols
        </button>
      </div>

      {expanded && (
        <>
          <div className="watch-panel">
            <p className="watch-count">
              Watch List — {candidates.length} symbols in {bot.name}&apos;s
              candidate list
            </p>
            {candidatesError && (
              <p className="watch-error">{candidatesError}</p>
            )}
            <div className="watch-chips">
              {[...candidates]
                .sort((a, b) => a.localeCompare(b))
                .map((sym) => (
                <span
                  key={sym}
                  className={`chip${sym === justAdded ? " new" : ""}`}
                >
                  {sym}
                  {sym === justAdded && <span className="tag">NEW</span>}
                </span>
              ))}
            </div>
            {candidates.length > 20 && (
              <p className="watch-more">
                {candidates.length} symbols — scroll for more
              </p>
            )}
          </div>

          {candidatesEditable && (
            <div className="add-panel">
              <input
                ref={searchInputRef}
                className="symbol-search"
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedSym(null);
                }}
                placeholder="Search symbol or company name…"
                aria-label="Search symbol or company name"
                autoComplete="off"
              />
              {searching && <p className="watch-note">Searching…</p>}
              {searchError && (
                <p className="search-error">{searchError}</p>
              )}
              {results.length > 0 && (
                <ul className="search-results">
                  {results.map((r) => {
                    const inList = candidates.includes(r.symbol);
                    return (
                      <li
                        key={r.symbol}
                        className={`search-result${
                          selectedSym === r.symbol ? " sel" : ""
                        }${inList ? " in-list" : ""}`}
                        aria-disabled={inList}
                        onClick={() => {
                          if (!inList) setSelectedSym(r.symbol);
                        }}
                      >
                        <span>
                          <strong>{r.symbol}</strong>{" "}
                          <span className="result-name">— {r.name}</span>
                        </span>
                        <span className="result-meta">
                          {inList ? "Already in list" : r.exchange}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="submit-row">
                <button
                  type="button"
                  className="btn primary small"
                  disabled={!selectedSym || submitting}
                  onClick={() => void submitAdd()}
                >
                  {submitting ? "Adding…" : "Submit"}
                </button>
                {justAdded && (
                  <span className="added-note">
                    ✓ {justAdded} added to {bot.name}&apos;s watch list
                  </span>
                )}
                {submitError && (
                  <span className="search-error">{submitError}</span>
                )}
              </div>
              {submitNote && (
                <p className="watch-note">
                  {submitNote}{" "}
                  {!restartDone && (
                    <button
                      type="button"
                      className="btn small restart-btn"
                      disabled={restarting}
                      onClick={() => void requestRestart()}
                    >
                      {restarting ? "Restarting…" : "Restart now"}
                    </button>
                  )}
                </p>
              )}
              {restartNote && (
                <p className="watch-note restart-note">{restartNote}</p>
              )}
              {restartError && (
                <p className="search-error">{restartError}</p>
              )}
            </div>
          )}

          <h4 className="picker-group">Today&apos;s trades</h4>
          {trades.length === 0 ? (
            <p className="empty">No trades yet today.</p>
          ) : (
            <ul className="inspect-list">
              {trades.map((event, i) => {
                const verb =
                  event.side === "sell"
                    ? "sold"
                    : event.side === "buy"
                      ? "bought"
                      : event.type;
                return (
                  <li key={`${event.ts}-${event.decision_id ?? ""}-${i}`}>
                    <span className="inspect-item">
                      {verb} {event.symbol && <>“{event.symbol}”</>} ·{" "}
                      {fmtTime(event.ts)}
                    </span>
                    {event.type === "close" && event.pnl !== null && (
                      <span
                        className={event.pnl >= 0 ? "pnl-pos" : "pnl-neg"}
                      >
                        {fmtMoney(event.pnl, true)}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
