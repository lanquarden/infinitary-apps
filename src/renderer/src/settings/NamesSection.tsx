import * as m from "@shared/i18n/messages.generated";
import {
  SAVED_NAME_INPUT_MAX,
  SAVED_NAME_ROLES,
  type SavedNameRole,
  type SavedNames,
  type SavedNamesPatch,
  savedNameLabel,
  savedNamesPatchRefusal,
} from "@shared/savedNames";
import { useEffect, useState } from "react";
import { Button, Input } from "../design";
import { ROW_GAP, SETTINGS_QUIET_TEXT, SettingRow } from "./settingRows";
import { useSettingSave } from "./useSettingSave";

type Drafts = Record<SavedNameRole, string>;
/** Only the fields the person actually edited; everything else follows the latest readback. */
export type NamesEdits = Partial<Drafts>;

/** The values shown in the four fields: real edits on top of the current saved record. */
export function namesDrafts(saved: SavedNames | null, edits: NamesEdits): Drafts {
  return {
    captain: edits.captain ?? saved?.captain ?? "",
    firstMate: edits.firstMate ?? saved?.firstMate ?? "",
    crewmate: edits.crewmate ?? saved?.crewmate ?? "",
    crewTogether: edits.crewTogether ?? saved?.crewTogether ?? "",
  };
}

/** Records one typed field, dropping the override when it matches the saved readback again. */
export function withNameDraft(
  saved: SavedNames | null,
  edits: NamesEdits,
  role: SavedNameRole,
  value: string,
): NamesEdits {
  if (value === (saved?.[role] ?? "")) return withoutNameDraft(edits, role);
  return { ...edits, [role]: value };
}

/** Drops one role's draft while keeping every other edited field. */
export function withoutNameDraft(edits: NamesEdits, role: SavedNameRole): NamesEdits {
  const next = { ...edits };
  delete next[role];
  return next;
}

/**
 * Drops drafts that the patch already treats as unchanged against `saved`.
 * Keeping a trailing space while typing is fine, but after a readback
 * replaces that saved record the draft must not turn into an edit back to it.
 */
export function rebaseNameEdits(saved: SavedNames | null, edits: NamesEdits): NamesEdits {
  const next: NamesEdits = {};
  for (const role of SAVED_NAME_ROLES) {
    const value = edits[role];
    if (value === undefined || value.trim() === (saved?.[role] ?? "")) continue;
    next[role] = value;
  }
  return next;
}

/** Only the fields whose trimmed draft differs from the saved name, so another device's edit elsewhere survives. */
export function namesPatch(saved: SavedNames | null, drafts: Drafts): SavedNamesPatch {
  const patch: SavedNamesPatch = {};
  for (const role of SAVED_NAME_ROLES) {
    const draft = drafts[role].trim();
    if (draft === (saved?.[role] ?? "")) continue;
    patch[role] = draft === "" ? null : drafts[role];
  }
  return patch;
}

export type NamesSectionViewProps = {
  saved: SavedNames | null;
  drafts: Drafts;
  error: string | null;
  saving: boolean;
  onDraft: (role: SavedNameRole, value: string) => void;
  onSave: () => void;
  onClear: (role: SavedNameRole) => void;
  onResetAll: () => void;
};

/**
 * The Names row's markup (Settings → General; docs/saved-names.md): four
 * labeled text inputs, each with its own Clear button, then Save and Reset
 * all, with the privacy note shown before any control can save. Every
 * control is a native input or button, so Tab reaches them in reading order.
 */
export function NamesSectionView({
  saved,
  drafts,
  error,
  saving,
  onDraft,
  onSave,
  onClear,
  onResetAll,
}: NamesSectionViewProps) {
  const available = saved !== null;
  const dirty = SAVED_NAME_ROLES.some((role) => drafts[role].trim() !== (saved?.[role] ?? ""));
  return (
    <SettingRow
      id="names"
      error={error}
      title={m.settingsSavedNamesTitle()}
      description={m.settingsSavedNamesDescription()}
      control={null}
      below={
        <div
          data-names-form=""
          style={{
            flexBasis: "100%",
            display: "flex",
            flexDirection: "column",
            gap: ROW_GAP,
          }}
        >
          <div
            data-names-privacy=""
            style={{
              border: "1px solid var(--line-1)",
              borderRadius: "var(--radius-m)",
              background: "var(--bg-2)",
              padding: "var(--space-3)",
              fontSize: "var(--text-sm)",
              color: SETTINGS_QUIET_TEXT,
            }}
          >
            <div
              style={{
                fontWeight: 500,
                color: "var(--fg-2)",
                marginBottom: "var(--space-1)",
              }}
            >
              {m.settingsSavedNamesPrivacyTitle()}
            </div>
            <div style={{ lineHeight: 1.5 }}>{m.settingsSavedNamesPrivacy()}</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
            {SAVED_NAME_ROLES.map((role) => {
              const label = savedNameLabel(role);
              return (
                <div
                  key={role}
                  data-names-role={role}
                  style={{
                    display: "flex",
                    alignItems: "flex-end",
                    gap: "var(--space-2)",
                    flexWrap: "wrap",
                  }}
                >
                  <label
                    htmlFor={`saved-name-${role}`}
                    style={{
                      flex: "1 1 calc(var(--space-9) * 2)",
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: "var(--space-1)",
                      fontSize: "var(--text-sm)",
                      color: "var(--fg-2)",
                    }}
                  >
                    <span>{label}</span>
                    <Input
                      id={`saved-name-${role}`}
                      name={role}
                      value={drafts[role]}
                      placeholder={m.settingsSavedNamesPlaceholder()}
                      maxLength={SAVED_NAME_INPUT_MAX}
                      autoComplete="off"
                      spellCheck={false}
                      disabled={!available || saving}
                      onChange={(event) => onDraft(role, event.target.value)}
                    />
                  </label>
                  <Button
                    variant="secondary"
                    size="md"
                    aria-label={m.settingsSavedNamesClearField({ field: label })}
                    disabled={!available || saving}
                    onClick={() => onClear(role)}
                  >
                    {m.settingsSavedNamesClear()}
                  </Button>
                </div>
              );
            })}
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--space-2)",
              flexWrap: "wrap",
            }}
          >
            <Button
              variant="primary"
              size="md"
              disabled={!available || saving || !dirty}
              onClick={onSave}
            >
              {m.settingsSavedNamesSave()}
            </Button>
            <Button
              variant="secondary"
              size="md"
              disabled={!available || saving}
              onClick={onResetAll}
            >
              {m.settingsSavedNamesResetAll()}
            </Button>
          </div>
        </div>
      }
    />
  );
}

type DraftState = { base: SavedNames | null; edits: NamesEdits };

/**
 * Settings → General's Names row: reads the home's one optional names record
 * and writes every change through the same validated set channel the
 * catalogued `saved-names` action uses. Individual Clear saves one field's
 * null at once while keeping any unsaved edits in the other fields.
 */
export function NamesSection() {
  const save = useSettingSave(() => window.infinitary.settings.getSavedNames());
  const [draft, setDraft] = useState<DraftState>({ base: null, edits: {} });
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    void save.refresh();
  }, [save.refresh]);
  const view = save.value;
  const settledEdits = (current: DraftState) =>
    current.base === view ? current.edits : rebaseNameEdits(current.base, current.edits);
  const edits = settledEdits(draft);
  const shown = namesDrafts(view, edits);
  const meaningfulEdits = (current: DraftState) => rebaseNameEdits(view, settledEdits(current));

  const onDraft = (role: SavedNameRole, value: string) => {
    setRefusal(null);
    setDraft((current) => ({
      base: view,
      edits: withNameDraft(view, settledEdits(current), role, value),
    }));
  };
  const onSave = () => {
    if (!view) return;
    const patch = namesPatch(view, shown);
    const problem = savedNamesPatchRefusal(patch);
    if (problem) {
      setRefusal(problem);
      return;
    }
    setRefusal(null);
    void save.save(async () => {
      const next = await window.infinitary.settings.setSavedNames(patch);
      setDraft({ base: next, edits: {} });
      return next;
    });
  };
  const onClear = (role: SavedNameRole) => {
    if (!view) return;
    setRefusal(null);
    if (view[role] === undefined) {
      setDraft((current) => ({
        base: view,
        edits: withoutNameDraft(meaningfulEdits(current), role),
      }));
      return;
    }
    void save.save(async () => {
      const next = await window.infinitary.settings.setSavedNames({ [role]: null });
      setDraft((current) => ({
        base: next,
        edits: withoutNameDraft(meaningfulEdits(current), role),
      }));
      return next;
    });
  };
  const onResetAll = () => {
    if (!view) return;
    setRefusal(null);
    const hadSaved = SAVED_NAME_ROLES.some((role) => view[role] !== undefined);
    if (!hadSaved) {
      setDraft({ base: view, edits: {} });
      return;
    }
    void save.save(async () => {
      const next = await window.infinitary.settings.setSavedNames({
        captain: null,
        firstMate: null,
        crewmate: null,
        crewTogether: null,
      });
      setDraft({ base: next, edits: {} });
      return next;
    });
  };
  return (
    <NamesSectionView
      saved={view}
      drafts={shown}
      error={refusal ?? save.error}
      saving={save.saving}
      onDraft={onDraft}
      onSave={onSave}
      onClear={onClear}
      onResetAll={onResetAll}
    />
  );
}
