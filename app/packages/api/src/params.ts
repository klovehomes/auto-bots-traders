import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  botParamSchema,
  defaultBotParams,
  loadBotFile,
  readBotParams,
  validateParamValues,
  type BotParamSpec,
  type ParamValues,
} from "@fleet/shared";
// PM16 port: findBotFile inlined (this branch has no candidates
// module); same lookup as the fleet app.
function findBotFile(botsDir: string, codename: string): string | null {
  const files = readdirSync(botsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort();
  for (const name of files) {
    const path = join(botsDir, name);
    try {
      if (loadBotFile(path).codename === codename) return path;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * User-adjustable bot params (v45): read/write the numeric strategy
 * and money-rule fields in a bot's .md frontmatter.
 *
 * Safety boundary (explicit User direction): this module can ONLY
 * write keys declared in the shared param schema
 * (@fleet/shared params). It has no access to — and no effect on —
 * kill-switch state, the arm toggle, fleet mode, or Risk Gate
 * behavior. A param save can never re-enable a killed bot or weaken
 * a halt: halts live in the control store, which this code never
 * imports or touches. Keys like `enabled`, `mode`, or `halted` are
 * not in any schema, so they are rejected as unknown params.
 *
 * Like candidate symbol adds, edits are line-level: only the changed
 * `key: value` lines inside the `risk:`/`rules:` blocks are touched,
 * trailing prose on those lines is preserved, and the rest of the
 * file (philosophy included) stays byte-for-byte. The file is
 * re-parsed after writing to prove the new values stuck. Runners
 * capture params at boot, so changes apply on engine restart — the
 * route says so plainly.
 */

export class ParamError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface BotParamsView {
  codename: string;
  name: string;
  schema: BotParamSpec[];
  values: ParamValues;
  sourcePath: string;
}

export interface ParamChange {
  key: string;
  label: string;
  old: number | boolean | string;
  new: number | boolean | string;
}

export interface BotParamsWriteResult extends BotParamsView {
  changes: ParamChange[];
}

/** Read a bot's schema + effective values straight from disk. */
export function readParamsFromDisk(
  botsDir: string,
  codename: string,
): BotParamsView | null {
  const path = findBotFile(botsDir, codename);
  if (!path) return null;
  const bot = loadBotFile(path);
  const schema = botParamSchema(bot.codename);
  if (!schema) return null;
  return {
    codename: bot.codename,
    name: bot.name,
    schema,
    values: readBotParams(bot),
    sourcePath: path,
  };
}

function formatValue(value: number | boolean | string): string {
  return typeof value === "boolean" ? String(value) : String(value);
}

/**
 * Rewrite one param line inside its frontmatter section, inserting
 * the key at the end of the section when absent (creating the
 * section before the closing `---` when needed). Returns new lines.
 */
function setParamLine(
  lines: string[],
  spec: BotParamSpec,
  value: number | boolean | string,
): string[] {
  const out = [...lines];
  const fmEnd = out.indexOf("---", 1);
  if (fmEnd < 0) throw new ParamError(500, "bot file has no frontmatter");
  const sectionRe = new RegExp(`^${spec.section}:\\s*$`);
  let sectionStart = -1;
  for (let i = 1; i < fmEnd; i++) {
    if (sectionRe.test(out[i]!)) {
      sectionStart = i;
      break;
    }
  }
  if (sectionStart < 0) {
    // Create the section just before the closing fence.
    out.splice(fmEnd, 0, `${spec.section}:`, `  ${spec.key}: ${formatValue(value)}`);
    return out;
  }
  // Section block: indented lines until the next top-level key/fence.
  let blockEnd = sectionStart + 1;
  for (let i = sectionStart + 1; i < fmEnd; i++) {
    if (/^\s/.test(out[i]!) || out[i]!.trim() === "") {
      if (/^\s/.test(out[i]!)) blockEnd = i + 1;
    } else {
      break;
    }
  }
  const keyRe = new RegExp(`^(\\s+${spec.key}:\\s*)(\\S.*?)?$`);
  for (let i = sectionStart + 1; i < blockEnd; i++) {
    const m = keyRe.exec(out[i]!);
    if (!m) continue;
    // Preserve trailing prose after the old value
    // (e.g. "95 (minimum purchase size per position)").
    const rest = m[2] ?? "";
    const suffix = rest.replace(/^-?\d+(?:\.\d+)?|^true|^false|^[a-z0-9_]+/, "");
    out[i] = `${m[1]}${formatValue(value)}${suffix}`;
    return out;
  }
  out.splice(blockEnd, 0, `  ${spec.key}: ${formatValue(value)}`);
  return out;
}

/**
 * Validate and persist a param update (or a reset to defaults).
 * Only schema keys are writable; anything else is rejected before
 * the file is touched. Returns the effective values and the list of
 * actual changes (old → new) for the audit record.
 */
export function writeParamsToDisk(
  botsDir: string,
  codename: string,
  update: { values?: Record<string, unknown>; reset?: boolean },
): BotParamsWriteResult {
  const current = readParamsFromDisk(botsDir, codename);
  if (!current) {
    throw new ParamError(404, `unknown bot: ${codename}`);
  }
  const target: ParamValues = update.reset
    ? defaultBotParams(current.codename)
    : (() => {
        if (!update.values || typeof update.values !== "object") {
          throw new ParamError(400, "body must carry {values:{...}} or {reset:true}");
        }
        const result = validateParamValues(
          current.codename,
          update.values,
          current.values,
        );
        if (!result.ok) {
          throw new ParamError(400, result.errors.join("; "));
        }
        return result.merged;
      })();

  const changes: ParamChange[] = [];
  let lines = readFileSync(current.sourcePath, "utf8").split("\n");
  for (const spec of current.schema) {
    const oldValue = current.values[spec.key]!;
    const newValue = target[spec.key]!;
    if (oldValue === newValue) continue;
    changes.push({ key: spec.key, label: spec.label, old: oldValue, new: newValue });
    lines = setParamLine(lines, spec, newValue);
  }
  if (changes.length > 0) {
    writeFileSync(current.sourcePath, lines.join("\n"), "utf8");
    // Prove the edit parses back to exactly the intended values.
    const after = readParamsFromDisk(botsDir, codename);
    if (!after) {
      throw new ParamError(500, `failed to re-read ${current.name}'s file after writing`);
    }
    for (const change of changes) {
      if (after.values[change.key] !== change.new) {
        throw new ParamError(
          500,
          `failed to verify ${change.key} in ${current.name}'s file after writing`,
        );
      }
    }
    return { ...after, changes };
  }
  return { ...current, changes };
}
