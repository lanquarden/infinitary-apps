import { z } from "zod";
import { formatNumber } from "./i18n/format";
import * as m from "./i18n/messages.generated";

/**
 * The optional named roles of a home (docs/saved-names.md): what the person,
 * the first mate, one crewmate and the whole crew may be called. One home
 * keeps the record, never a device, account or project.
 */
export const SAVED_NAME_ROLES = ["captain", "firstMate", "crewmate", "crewTogether"] as const;
export type SavedNameRole = (typeof SAVED_NAME_ROLES)[number];

/** Longest saved name, counted in Unicode code points after trimming and normalizing. */
export const SAVED_NAME_MAX_LENGTH = 40;

/**
 * Longest raw input the request schema admits before trimming, so a request
 * with thousands of spaces is refused at the contract edge instead of being
 * normalized; the value itself is still bounded to SAVED_NAME_MAX_LENGTH.
 */
export const SAVED_NAME_INPUT_MAX = 200;

/**
 * A stored value has at most SAVED_NAME_MAX_LENGTH code points, which can be
 * two UTF-16 units each, so the response schema admits 80 units.
 */
export const SAVED_NAME_STORED_MAX = SAVED_NAME_MAX_LENGTH * 2;

/** A valid stored name: non-empty after normalization, at most 40 code points. */
const savedNameValueSchema = z.string().min(1).max(SAVED_NAME_STORED_MAX);

/** The saved record as the home stores and reads it; omitted roles use local defaults. */
export const savedNamesSchema = z.strictObject({
  captain: savedNameValueSchema.optional(),
  firstMate: savedNameValueSchema.optional(),
  crewmate: savedNameValueSchema.optional(),
  crewTogether: savedNameValueSchema.optional(),
});
export type SavedNames = z.infer<typeof savedNamesSchema>;

/**
 * A change to some or all names: a string sets that role's name, null clears
 * it back to the default, and an omitted field keeps what is saved. The UI
 * sends only the fields it changed, so another device's edit elsewhere is
 * never overwritten by a stale form.
 */
export const savedNamesPatchSchema = z.strictObject({
  captain: z.string().max(SAVED_NAME_INPUT_MAX).nullable().optional(),
  firstMate: z.string().max(SAVED_NAME_INPUT_MAX).nullable().optional(),
  crewmate: z.string().max(SAVED_NAME_INPUT_MAX).nullable().optional(),
  crewTogether: z.string().max(SAVED_NAME_INPUT_MAX).nullable().optional(),
});
export type SavedNamesPatch = z.infer<typeof savedNamesPatchSchema>;

/**
 * Words that may not be saved as a name: the app's role and tool names, so a
 * shown or served name never makes a person look like the system or a tool.
 * Compared after Unicode compatibility folding, case folding and whitespace
 * collapsing, so "First  Mate" and "Captain" collide too.
 */
// i18n-exempt: reserved role and tool words matched against input, never shown to a person.
const RESERVED_NAMES = new Set(
  [
    // Roles and model or app actors.
    "captain",
    "first mate",
    "firstmate",
    "crewmate",
    "crew mate",
    "one crewmate",
    "crew",
    "crew together",
    "orchestrator",
    "executor",
    "user",
    "assistant",
    "system",
    "developer",
    "model",
    "agent",
    "tool",
    "function",
    "worker",
    // Tools the first mate, crewmates and models can call.
    "app_change",
    "app_command",
    "app_state",
    "app_launch",
    "ask_secret",
    "bash",
    "browser_capture",
    "cancel_schedule",
    "capture_panel",
    "check_change",
    "close_card",
    "compact_context",
    "correction_case",
    "create_task",
    "crew_status",
    "download_artifact",
    "edit",
    "edit_file",
    "emit_card",
    "file_followup",
    "find",
    "finish_change",
    "firstmate_echo",
    "flag_duplicate",
    "flag_missed_escalation",
    "generate_image",
    "github_read",
    "github_write",
    "glob",
    "grep",
    "install_plugin",
    "integrations",
    "interrupt_crewmate",
    "knowledge",
    "link_tasks",
    "lint_panel",
    "list_tasks",
    "locate_project",
    "ls",
    "move_task",
    "note_progress",
    "open_change",
    "open_work",
    "personalize",
    "place_panel",
    "prepare_change",
    "read",
    "read_file",
    "read_more",
    "read_workflow",
    "record_knowledge",
    "reply",
    "report",
    "revise_required_action",
    "say_on_call",
    "schedule_prompt",
    "settle_task",
    "show_merge_card",
    "spawn_crewmate",
    "start_program",
    "steer_crewmate",
    "supervision_log",
    "tasks",
    "update_task",
    "use_integration",
    "web_read",
    "web_search",
    "write",
    "write_file",
  ].map(reservedKey),
);

/** Control characters, line and paragraph separators, which a name must never carry. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export type SavedNameProblem = "control" | "too-long" | "reserved";
export type SavedNamesRejection = {
  role: SavedNameRole | null;
  problem: SavedNameProblem | "nothing";
};

/** A refused name patch, carrying enough to word the refusal in the person's language. */
export class SavedNamesError extends Error {
  constructor(readonly rejection: SavedNamesRejection) {
    super(rejection.problem);
    this.name = "SavedNamesError";
  }
}

/** The role's field label in the current language, for a refusal that names which input failed. */
export function savedNameLabel(role: SavedNameRole): string {
  switch (role) {
    case "captain":
      return m.settingsSavedNamesYou();
    case "firstMate":
      return m.settingsSavedNamesFirstMate();
    case "crewmate":
      return m.settingsSavedNamesCrewmate();
    case "crewTogether":
      return m.settingsSavedNamesCrewTogether();
  }
}

/** Why `raw` cannot be saved, or null when it is blank (a default) or valid. */
export function savedNameProblem(raw: string): SavedNameProblem | null {
  if (CONTROL.test(raw)) return "control";
  const trimmed = raw.normalize("NFC").trim();
  if (trimmed === "") return null;
  if ([...trimmed].length > SAVED_NAME_MAX_LENGTH) return "too-long";
  if (RESERVED_NAMES.has(reservedKey(trimmed))) return "reserved";
  return null;
}

/** The stored form of a valid name, or undefined for a blank that restores the local default. */
export function cleanSavedName(raw: string): string | undefined {
  const cleaned = raw.normalize("NFC").trim();
  return cleaned === "" ? undefined : cleaned;
}

function reservedKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Reads the stored record, dropping an invalid known field and preserving any
 * unknown fields a later build saved, so an older build never erases them.
 */
export function readSavedNames(stored: unknown): {
  names: SavedNames;
  extra: Record<string, unknown>;
} {
  if (!stored || typeof stored !== "object" || Array.isArray(stored))
    return { names: {}, extra: {} };
  const names: Partial<Record<SavedNameRole, string>> = {};
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stored as Record<string, unknown>)) {
    const role = SAVED_NAME_ROLES.find((role) => role === key);
    if (!role) {
      extra[key] = value;
      continue;
    }
    if (typeof value !== "string" || savedNameProblem(value)) continue;
    const cleaned = cleanSavedName(value);
    if (cleaned !== undefined) names[role] = cleaned;
  }
  return { names: names as SavedNames, extra };
}

/**
 * Applies a validated patch to the stored record and returns the whole record
 * to persist. The whole patch is checked before anything is written, so a
 * refusal never loses a prior value; an empty patch is refused because a
 * change must name a role to set or clear.
 */
export function applySavedNamesPatch(
  stored: unknown,
  patch: SavedNamesPatch,
): { record: Record<string, unknown>; names: SavedNames } {
  const { names: current, extra } = readSavedNames(stored);
  const next: Partial<Record<SavedNameRole, string>> = { ...current };
  let touched = false;
  for (const role of SAVED_NAME_ROLES) {
    const value = patch[role];
    if (value === undefined) continue;
    touched = true;
    if (value === null) {
      delete next[role];
      continue;
    }
    const problem = savedNameProblem(value);
    if (problem) throw new SavedNamesError({ role, problem });
    const cleaned = cleanSavedName(value);
    if (cleaned === undefined) delete next[role];
    else next[role] = cleaned;
  }
  if (!touched) throw new SavedNamesError({ role: null, problem: "nothing" });
  const names = next as SavedNames;
  return { record: { ...extra, ...names }, names };
}

/** The refusal in the current language, naming the field whose value failed. */
export function savedNamesRefusal(rejection: SavedNamesRejection): string {
  if (rejection.problem === "nothing") return m.settingsSavedNamesErrorNothing();
  const field = savedNameLabel(rejection.role as SavedNameRole);
  switch (rejection.problem) {
    case "control":
      return m.settingsSavedNamesErrorControl({ field });
    case "too-long":
      return m.settingsSavedNamesErrorTooLong({
        field,
        max: formatNumber(SAVED_NAME_MAX_LENGTH),
      });
    case "reserved":
      return m.settingsSavedNamesErrorReserved({ field });
  }
}

/**
 * The refusal for a patch the controls are about to send, worded in the
 * calling view's language, or null when it is valid. The core still checks
 * every write; the renderer asks this first so a remote view shows its own
 * language rather than the home's.
 */
export function savedNamesPatchRefusal(patch: SavedNamesPatch): string | null {
  try {
    applySavedNamesPatch({}, patch);
    return null;
  } catch (error) {
    if (error instanceof SavedNamesError) return savedNamesRefusal(error.rejection);
    throw error;
  }
}
