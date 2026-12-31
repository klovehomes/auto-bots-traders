/**
 * v48 restart-artifact harness: idempotent ingest in EventHistoryStore.
 * Proves: identical re-emission deduped (incl. across a simulated API
 * restart over the persisted file), boot re-emission batch does not
 * duplicate, original ts preserved with ingested_at separate, boot
 * markers (decision_id null) never deduped, distinct signals under
 * one decision kept.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FleetEvent } from "@fleet/shared";
import { EventHistoryStore } from "../../api/src/history.js";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean): void {
  if (ok) passed += 1;
  else {
    failed += 1;
    console.log(`FAIL: ${name}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), "fleet-history-harness-"));
const path = join(dir, "event-history.json");

const fill: FleetEvent = {
  bot: "Snapback",
  type: "close",
  decision_id: "snapback-42",
  symbol: "AVGO",
  side: "sell",
  qty: 10,
  price: 350.12,
  pnl: 4.74,
  reason: "PAPER · exit filled @ $350.12 — mean reversion",
  ts: "2026-12-24T20:15:00.000Z", // real fill time, before the restart
};
// Same event re-emitted after an engine restart: fresh ts stamp only.
const reemitted: FleetEvent = { ...fill, ts: "2026-12-24T21:56:00.000Z" };

const bootMarker: FleetEvent = {
  bot: "Engine",
  type: "signal",
  decision_id: null,
  symbol: null,
  side: null,
  qty: null,
  price: null,
  pnl: null,
  reason: "ENGINE · restarted — state restored, MODE=paper",
  ts: "2026-12-24T21:56:00.000Z",
};

let store = new EventHistoryStore(path);
const first = store.append(fill);
check("first ingest stored", first !== null);
check("original ts preserved", first?.ts === fill.ts);
check(
  "ingested_at stamped separately",
  typeof first?.ingested_at === "string" && first.ingested_at !== fill.ts,
);
check("identical re-emission deduped", store.append(reemitted) === null);
check("one record after re-emission", store.counts.protectedDecisions === 1);

// Distinct signal under the same decision is a real second event.
const signal: FleetEvent = {
  ...fill,
  type: "signal",
  price: null,
  pnl: null,
  reason: "PAPER · exit decision — mean reached",
  ts: "2026-12-24T20:14:00.000Z",
};
check("distinct signal same decision kept", store.append(signal) !== null);

// Boot markers repeat legitimately and never dedupe.
check("boot marker stored", store.append(bootMarker) !== null);
check(
  "second boot marker stored",
  store.append({ ...bootMarker, ts: "2026-12-25T14:00:00.000Z" }) !== null,
);
check("boot markers not in decision counts", store.counts.other === 2);
store.close();

// Simulated API restart over the persisted file: dedupe index rebuilt.
store = new EventHistoryStore(path);
check("re-emission deduped across API restart", store.append(reemitted) === null);
check(
  "counts unchanged across restart",
  store.counts.protectedDecisions === 2 && store.counts.other === 2,
);
const snap = store.snapshot();
const closes = snap.events.filter((e) => e.type === "close");
check("exactly one close in history (no report double-count)", closes.length === 1);
check("stored close keeps real fill ts", closes[0]?.ts === fill.ts);
store.close();

rmSync(dir, { recursive: true, force: true });
console.log(
  `\n${failed === 0 ? "ALL CHECKS PASSED" : "FAILURES PRESENT"} — ${passed} passed, ${failed} failed`,
);
process.exit(failed === 0 ? 0 : 1);
