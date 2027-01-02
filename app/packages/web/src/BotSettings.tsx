import { useEffect, useMemo, useState } from "react";
import type { BotConfig } from "@fleet/shared/types";
import {
  isRiskIncreasing,
  validateParamValues,
  type BotParamSpec,
  type ParamValues,
} from "@fleet/shared/params";

/**
 * Bot settings panel (v45): money rules + strategy params for one
 * bot, edited against the shared schema served by
 * GET /bots/:codename/params and saved with PUT.
 *
 * Safety boundary: this panel exposes ONLY schema params. Kill
 * switch, arm toggle, fleet mode and Risk Gate behavior are not
 * here and cannot be reached from here — saving settings can never
 * re-enable a killed bot or weaken a halt. Risk-increasing changes
 * get an explicit confirm step listing old → new. Saved values
 * apply on engine restart (runners load configs at boot), with the
 * same "Restart now" affordance as Watch List symbol adds.
 */

interface ParamsResponse {
  codename: string;
  name: string;
  schema: BotParamSpec[];
  values: ParamValues;
  changes?: { key: string; label: string; old: number | boolean | string; new: number | boolean | string }[];
  restartNeeded?: boolean;
  note?: string;
  error?: string;
}

interface BotSettingsProps {
  bot: BotConfig;
  apiBase: string;
  onClose: () => void;
  /** Notified after a successful save/reset (e.g. allocation refresh). */
  onSaved?: () => void;
}

export function BotSettings({ bot, apiBase, onClose, onSaved }: BotSettingsProps) {
  const [schema, setSchema] = useState<BotParamSpec[] | null>(null);
  const [original, setOriginal] = useState<ParamValues>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [bools, setBools] = useState<Record<string, boolean>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<
    { spec: BotParamSpec; old: number | boolean | string; next: number | boolean | string }[] | null
  >(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [restartNeeded, setRestartNeeded] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartNote, setRestartNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`${apiBase}/bots/${bot.codename}/params`)
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as ParamsResponse | null;
        if (!res.ok || !data) throw new Error(data?.error ?? `HTTP ${res.status}`);
        return data;
      })
      .then((data) => {
        if (cancelled) return;
        setSchema(data.schema);
        setOriginal(data.values);
        const d: Record<string, string> = {};
        const b: Record<string, boolean> = {};
        for (const spec of data.schema) {
          const v = data.values[spec.key];
          if (spec.type === "boolean") b[spec.key] = v === true;
          else d[spec.key] = String(v ?? spec.default);
        }
        setDraft(d);
        setBools(b);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : "Could not load settings.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiBase, bot.codename]);

  const parsed = useMemo((): { values: ParamValues; errors: string[] } => {
    if (!schema) return { values: {}, errors: [] };
    const values: ParamValues = {};
    const errors: string[] = [];
    for (const spec of schema) {
      if (spec.type === "boolean") {
        values[spec.key] = bools[spec.key] ?? false;
      } else if (spec.type === "enum") {
        values[spec.key] = draft[spec.key] ?? String(spec.default);
      } else {
        const n = Number(draft[spec.key]);
        if (draft[spec.key]?.trim() === "" || !Number.isFinite(n)) {
          errors.push(`${spec.label} must be a number`);
        } else {
          values[spec.key] = n;
        }
      }
    }
    if (errors.length === 0) {
      const result = validateParamValues(bot.codename, values, original);
      errors.push(...result.errors);
    }
    return { values, errors };
  }, [schema, draft, bools, original, bot.codename]);

  const changed = useMemo(() => {
    if (!schema) return [];
    return schema
      .filter((spec) => parsed.values[spec.key] !== original[spec.key])
      .map((spec) => ({
        spec,
        old: original[spec.key]!,
        next: parsed.values[spec.key]!,
      }));
  }, [schema, parsed, original]);

  const applyResponse = (data: ParamsResponse): void => {
    setOriginal(data.values);
    const d: Record<string, string> = {};
    const b: Record<string, boolean> = {};
    for (const spec of data.schema) {
      const v = data.values[spec.key];
      if (spec.type === "boolean") b[spec.key] = v === true;
      else d[spec.key] = String(v ?? spec.default);
    }
    setDraft(d);
    setBools(b);
    setSavedNote(data.note ?? "Settings saved.");
    setRestartNeeded(data.restartNeeded === true);
    setRestartNote(null);
  };

  const save = async (body: { values?: ParamValues; reset?: boolean }): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(`${apiBase}/bots/${bot.codename}/params`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as ParamsResponse | null;
      if (!res.ok || !data) throw new Error(data?.error ?? `HTTP ${res.status}`);
      applyResponse(data);
      onSaved?.();
      setConfirmRisk(null);
      setConfirmReset(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const onSaveClick = (): void => {
    if (parsed.errors.length > 0 || changed.length === 0) return;
    const risky = changed.filter((c) => isRiskIncreasing(c.spec, c.old, c.next));
    if (risky.length > 0) {
      setConfirmRisk(risky);
      return;
    }
    void save({ values: parsed.values });
  };

  const requestRestart = async (): Promise<void> => {
    if (restarting) return;
    setRestarting(true);
    try {
      const res = await fetch(`${apiBase}/engine/restart`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ detail: `${bot.name} settings updated` }),
      });
      const data = (await res.json().catch(() => null)) as {
        alreadyPending?: boolean;
        restarted?: boolean;
        error?: string;
      } | null;
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      setRestartNeeded(false);
      setRestartNote(
        data?.alreadyPending
          ? "A restart is already requested — the engine will restart shortly."
          : data?.restarted
            ? `Engine restarted — ${bot.name} is running the new settings. Positions and halts kept.`
            : "Restart requested — new settings apply once the engine is back.",
      );
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestarting(false);
    }
  };

  const groups = ["Money rules", "Strategy"] as const;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Settings for ${bot.name}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h3>⚙ {bot.name} settings</h3>
          <button className="modal-close" onClick={onClose}>
            ✕
          </button>
        </div>
        {loadError && <p className="hint">Could not load settings: {loadError}</p>}
        {!schema && !loadError && <p className="hint">Loading settings…</p>}
        {schema &&
          groups.map((group) => (
            <div key={group}>
              <h4 className="picker-group">{group}</h4>
              {schema
                .filter((spec) => spec.group === group)
                .map((spec) => (
                  <div key={spec.key} className="settings-row">
                    <div className="settings-label">
                      <span>{spec.label}</span>
                      <span className="settings-help">{spec.help}</span>
                    </div>
                    {spec.type === "enum" ? (
                      <select
                        className="settings-input"
                        value={draft[spec.key] ?? String(spec.default)}
                        onChange={(e) =>
                          setDraft((d) => ({ ...d, [spec.key]: e.target.value }))
                        }
                        aria-label={spec.label}
                      >
                        {(spec.options ?? []).map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : spec.type === "boolean" ? (
                      <button
                        type="button"
                        className={`tab small${bools[spec.key] ? " active" : ""}`}
                        onClick={() =>
                          setBools((b) => ({ ...b, [spec.key]: !b[spec.key] }))
                        }
                        aria-pressed={bools[spec.key] === true}
                      >
                        {bools[spec.key] ? "On" : "Off"}
                      </button>
                    ) : (
                      <span className="settings-input-wrap">
                        <input
                          className="settings-input"
                          type="number"
                          value={draft[spec.key] ?? ""}
                          min={spec.min}
                          max={spec.max}
                          step={spec.step}
                          onChange={(e) =>
                            setDraft((d) => ({ ...d, [spec.key]: e.target.value }))
                          }
                          aria-label={spec.label}
                        />
                        {spec.unit && (
                          <span className="settings-unit">{spec.unit}</span>
                        )}
                      </span>
                    )}
                  </div>
                ))}
            </div>
          ))}
        {parsed.errors.length > 0 && (
          <p className="hint settings-error">{parsed.errors.join("; ")}</p>
        )}
        {saveError && <p className="hint settings-error">{saveError}</p>}
        {confirmRisk && (
          <div className="settings-confirm">
            <p>
              These changes <strong>increase risk</strong> for {bot.name}:
            </p>
            <ul>
              {confirmRisk.map((c) => (
                <li key={c.spec.key}>
                  {c.spec.label}: {String(c.old)} → {String(c.next)}
                  {c.spec.unit ? ` ${c.spec.unit}` : ""}
                </li>
              ))}
            </ul>
            <div className="settings-actions">
              <button
                type="button"
                className="tab small"
                onClick={() => setConfirmRisk(null)}
              >
                Back
              </button>
              <button
                type="button"
                className="tab small active"
                disabled={saving}
                onClick={() => void save({ values: parsed.values })}
              >
                {saving ? "Saving…" : "Save anyway"}
              </button>
            </div>
          </div>
        )}
        {confirmReset && (
          <div className="settings-confirm">
            <p>Reset all {bot.name} settings to defaults?</p>
            <div className="settings-actions">
              <button
                type="button"
                className="tab small"
                onClick={() => setConfirmReset(false)}
              >
                Back
              </button>
              <button
                type="button"
                className="tab small active"
                disabled={saving}
                onClick={() => void save({ reset: true })}
              >
                {saving ? "Resetting…" : "Reset to defaults"}
              </button>
            </div>
          </div>
        )}
        {savedNote && <p className="hint">{savedNote}</p>}
        {restartNote && <p className="hint">{restartNote}</p>}
        <div className="settings-actions">
          <button
            type="button"
            className="tab small"
            disabled={!schema || saving}
            onClick={() => setConfirmReset(true)}
          >
            Reset to defaults
          </button>
          {restartNeeded && (
            <button
              type="button"
              className="tab small active"
              disabled={restarting}
              onClick={() => void requestRestart()}
            >
              {restarting ? "Restarting…" : "Restart engine to apply"}
            </button>
          )}
          <button
            type="button"
            className="tab small active"
            disabled={!schema || saving || changed.length === 0 || parsed.errors.length > 0}
            onClick={onSaveClick}
          >
            {saving
              ? "Saving…"
              : changed.length > 0
                ? `Save ${changed.length} change${changed.length === 1 ? "" : "s"}`
                : "Save"}
          </button>
        </div>
        <p className="hint">
          Saved to {bot.name}&apos;s bot file and audit-logged. Applies on
          engine restart. Kill switch, mode and Risk Gate are not part of
          these settings and are never changed by saving.
        </p>
      </div>
    </div>
  );
}
