/**
 * v45 harness — user-adjustable bot params.
 *
 * Covers the shared schema (@fleet/shared params), the API write path
 * (api/src/params.ts), and the hard safety boundary: a param save
 * must never clear or alter kill-switch state.
 *
 *   1. schema shape: every bot, money + strategy groups, Snapback
 *      take-profit default is 12%
 *   2. readBotParams: defaults when absent, prose values parsed,
 *      out-of-range / garbage falls back, cross-field violations
 *      fall back to defaults
 *   3. validateParamValues: unknown keys rejected (including
 *      enabled / mode / halted — kill & mode are NOT params),
 *      out-of-range, non-integer counts, cross-field ordering
 *   4. writeParamsToDisk: line-level frontmatter edit, prose and
 *      philosophy preserved, reset restores defaults
 *   5. KILL SWITCH: with a bot killed (and fleet killed), param
 *      saves + reset leave halted state, haltedAt, pending
 *      liquidations and the control audit log byte-identical
 *   6. risk-increasing direction flags
 *
 * Run: npx tsx harness/params-harness.ts   (from packages/engine)
 * Exit code 0 = all checks passed.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  botParamSchema,
  defaultBotParams,
  isRiskIncreasing,
  loadBots,
  readBotParams,
  validateParamValues,
} from "@fleet/shared";
import { readParamsFromDisk, writeParamsToDisk } from "../../api/src/params.js";
import { ControlStore } from "../../api/src/control.js";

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

const here = dirname(fileURLToPath(import.meta.url));
const realBotsDir = resolve(here, "../../../../bots");
const CODENAMES = ["trendia", "snapback", "vega", "wesley", "polycrypt9000"];

function main(): void {
  console.log("— schema shape —");
  for (const codename of CODENAMES) {
    const schema = botParamSchema(codename);
    check(`${codename}: schema exists`, schema !== null && schema.length > 0);
    check(
      `${codename}: has Money rules and Strategy groups`,
      !!schema &&
        schema.some((s) => s.group === "Money rules") &&
        schema.some((s) => s.group === "Strategy"),
    );
    const keys = schema?.map((s) => s.key) ?? [];
    check(
      `${codename}: keys unique, no kill/mode keys`,
      new Set(keys).size === keys.length &&
        !keys.some((k) =>
          ["enabled", "mode", "halted", "kill", "arm"].includes(k),
        ),
    );
  }
  const snapTp = botParamSchema("snapback")?.find(
    (s) => s.key === "take_profit_pct",
  );
  check("snapback: take profit default is 12%", snapTp?.default === 12);
  const snapMeanExitZ = botParamSchema("snapback")?.find(
    (s) => s.key === "mean_exit_z",
  );
  check(
    "snapback: mean_exit_z default 0 (sell at the mean), rules/Strategy",
    snapMeanExitZ?.default === 0 &&
      snapMeanExitZ?.section === "rules" &&
      snapMeanExitZ?.group === "Strategy",
  );

  console.log("— readBotParams fallbacks —");
  const empty = readBotParams({ codename: "snapback", risk: {}, rules: {} });
  check("absent values → defaults (TP 12)", empty.take_profit_pct === 12 && empty.max_position_pct === 20);
  const prose = readBotParams({
    codename: "snapback",
    risk: { min_notional: "95 (minimum purchase size per position)" },
    rules: { take_profit_pct: "15 (user raised it)" },
  });
  check("prose values parse leading number", prose.min_notional === 95 && prose.take_profit_pct === 15);
  const garbage = readBotParams({
    codename: "vega",
    risk: { max_position_pct: 9999, max_positions: "banana" },
    rules: { oi_min: -5 },
  });
  check(
    "out-of-range/garbage → defaults",
    garbage.max_position_pct === 6 && garbage.max_positions === 6 && garbage.oi_min === 1000,
  );
  const crossed = readBotParams({
    codename: "trendia",
    risk: {},
    rules: { rsi_min: 90, rsi_max: 55 },
  });
  check(
    "cross-field violation in file → both defaults",
    crossed.rsi_min === 55 && crossed.rsi_max === 80,
  );
  const boolOff = readBotParams({
    codename: "snapback",
    risk: {},
    rules: { homing_pigeon_enabled: false },
  });
  check("boolean false honored", boolOff.homing_pigeon_enabled === false);

  console.log("— real bot files read at defaults —");
  const bots = loadBots(realBotsDir);
  for (const bot of bots) {
    const values = readBotParams(bot);
    const defaults = defaultBotParams(bot.codename);
    const drift = Object.keys(defaults).filter(
      (k) => values[k] !== defaults[k],
    );
    check(
      `${bot.codename}: file values match schema defaults`,
      drift.length === 0,
      drift.map((k) => `${k}=${values[k]}≠${defaults[k]}`).join(", "),
    );
  }

  console.log("— validation —");
  const current = defaultBotParams("snapback");
  check(
    "unknown key rejected",
    !validateParamValues("snapback", { nope: 1 }, current).ok,
  );
  for (const key of ["enabled", "mode", "halted"]) {
    check(
      `${key} is not a writable param`,
      !validateParamValues("snapback", { [key]: true }, current).ok,
    );
  }
  check(
    "out-of-range rejected",
    !validateParamValues("snapback", { max_position_pct: 101 }, current).ok,
  );
  check(
    "non-integer count rejected",
    !validateParamValues("snapback", { max_positions: 2.5 }, current).ok,
  );
  check(
    "wrong boolean type rejected",
    !validateParamValues("snapback", { homing_pigeon_enabled: "yes" }, current).ok,
  );
  check(
    "cross-field ordering enforced on merged values",
    !validateParamValues(
      "wesley",
      { delta_min: 0.5 },
      defaultBotParams("wesley"),
    ).ok,
  );
  check(
    "valid update accepted",
    validateParamValues("snapback", { take_profit_pct: 15 }, current).ok,
  );
  check(
    "mean_exit_z 0.5 accepted, out-of-range rejected",
    validateParamValues("snapback", { mean_exit_z: 0.5 }, current).ok &&
      !validateParamValues("snapback", { mean_exit_z: 3.5 }, current).ok &&
      !validateParamValues("snapback", { mean_exit_z: -1.5 }, current).ok,
  );

  console.log("— risk direction —");
  const schema = botParamSchema("snapback")!;
  const spec = (k: string) => schema.find((s) => s.key === k)!;
  check("bigger position = risk up", isRiskIncreasing(spec("max_position_pct"), 20, 30));
  check("smaller position = not risk up", !isRiskIncreasing(spec("max_position_pct"), 20, 10));
  check("z closer to zero = risk up", isRiskIncreasing(spec("z_entry"), -2, -1));
  check("deeper z = not risk up", !isRiskIncreasing(spec("z_entry"), -2, -3));

  console.log("— write path + kill-switch preservation —");
  const tmp = mkdtempSync(join(tmpdir(), "fleet-params-harness-"));
  const botsDir = join(tmp, "bots");
  mkdirSync(botsDir, { recursive: true });
  for (const codename of CODENAMES) {
    copyFileSync(join(realBotsDir, `${codename}.md`), join(botsDir, `${codename}.md`));
  }
  const before = readFileSync(join(botsDir, "snapback.md"), "utf8");

  const controlPath = join(tmp, "control-state.json");
  const control = new ControlStore(controlPath, CODENAMES);
  control.applyBotAction("snapback", "kill", "harness");
  control.applyFleetAction("kill", "harness");
  const controlBefore = readFileSync(controlPath, "utf8");
  const stateBefore = JSON.stringify(control.publicState());
  check(
    "setup: snapback + fleet halted",
    control.publicState().bots.snapback?.halted === true &&
      control.publicState().allHalted,
  );

  const view = readParamsFromDisk(botsDir, "snapback");
  check("readParamsFromDisk returns schema + values", !!view && view.values.take_profit_pct === 12);

  const written = writeParamsToDisk(botsDir, "snapback", {
    values: { take_profit_pct: 15, max_position_pct: 25, homing_pigeon_enabled: false },
  });
  check(
    "write reports old → new changes",
    written.changes.length === 3 &&
      written.changes.some(
        (c) => c.key === "take_profit_pct" && c.old === 12 && c.new === 15,
      ),
  );
  check("written values read back", written.values.take_profit_pct === 15 && written.values.homing_pigeon_enabled === false);
  const after = readFileSync(join(botsDir, "snapback.md"), "utf8");
  check(
    "philosophy + prose preserved",
    after.includes("min_notional: 95 (minimum purchase size per position)") &&
      after.split("---")[2] === before.split("---")[2],
  );

  let rejected = false;
  try {
    writeParamsToDisk(botsDir, "snapback", { values: { halted: false } });
  } catch {
    rejected = true;
  }
  check("write of halted key rejected", rejected);

  // mean_exit_z round-trips through the write path into rules:.
  const meanExitWritten = writeParamsToDisk(botsDir, "snapback", {
    values: { mean_exit_z: 0.5 },
  });
  check(
    "mean_exit_z writes to rules: and reads back 0.5",
    meanExitWritten.values.mean_exit_z === 0.5 &&
      readFileSync(join(botsDir, "snapback.md"), "utf8").includes(
        "mean_exit_z: 0.5",
      ) &&
      readParamsFromDisk(botsDir, "snapback")?.values.mean_exit_z === 0.5,
  );

  const reset = writeParamsToDisk(botsDir, "snapback", { reset: true });
  check(
    "reset restores defaults",
    reset.values.take_profit_pct === 12 &&
      reset.values.max_position_pct === 20 &&
      reset.values.mean_exit_z === 0 &&
      reset.values.homing_pigeon_enabled === true,
  );

  // The hard boundary: none of the saves above may have touched
  // kill state in any way.
  const controlAfter = readFileSync(controlPath, "utf8");
  check(
    "KILL SWITCH: control state file byte-identical after param saves + reset",
    controlAfter === controlBefore,
  );
  check(
    "KILL SWITCH: halted state + audit unchanged in memory",
    JSON.stringify(control.publicState()) === stateBefore &&
      control.publicState().bots.snapback?.halted === true,
  );
  const reloaded = new ControlStore(controlPath, CODENAMES);
  check(
    "KILL SWITCH: halt survives reload after param saves",
    reloaded.publicState().allHalted &&
      reloaded.publicState().bots.snapback?.halted === true,
  );

  console.log(
    `\n${failed === 0 ? "ALL CHECKS PASSED" : "FAILURES PRESENT"} — ${passed} passed, ${failed} failed`,
  );
  if (failures.length > 0) {
    console.log(`failed checks:\n - ${failures.join("\n - ")}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main();
