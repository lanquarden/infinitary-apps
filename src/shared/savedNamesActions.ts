import type { ActionLine } from "./actions";
import {
  SAVED_NAME_ROLES,
  type SavedNameRole,
  type SavedNames,
  type SavedNamesPatch,
  savedNamesPatchSchema,
} from "./savedNames";

// i18n-exempt: role words for English operation titles, like every catalog line's done.
const ROLE_WORDS: Record<SavedNameRole, string> = {
  captain: "captain",
  firstMate: "first mate",
  crewmate: "one crewmate",
  crewTogether: "crew together",
};

function listedNames(names: SavedNames): string {
  return SAVED_NAME_ROLES.flatMap((role) =>
    names[role] === undefined ? [] : [`${ROLE_WORDS[role]} ${names[role]}`],
  ).join(", ");
}

function changedNames(from: SavedNames, to: SavedNames): string {
  const parts = SAVED_NAME_ROLES.flatMap((role) => {
    const was = from[role] ?? "";
    const now = to[role] ?? "";
    return was === now ? [] : [`${ROLE_WORDS[role]} ${now === "" ? "cleared" : now}`];
  });
  return `names: ${parts.length > 0 ? parts.join(", ") : "unchanged"}`;
}

/**
 * The catalog line for the optional saved names (docs/saved-names.md): the
 * same validated request Settings → General sends, on the captain's ask.
 * Fields left out keep what is saved; null or blank clears one to its local
 * default, and passing all four as null is Reset all. The first mate's tool
 * `app_change` checks the shared schema and the core refuses an invalid
 * record, so a rejected ask never changes a saved name.
 */
export const savedNamesLines = {
  "saved-names": {
    area: "general",
    tier: "asked",
    change: "inf:settings:saved-names:set",
    current: "inf:settings:saved-names:get",
    value: savedNamesPatchSchema,
    // i18n-exempt: served to the first mate, a model, never shown
    line: "Optional names for the person, first mate and crew when asked: captain (you), firstMate, crewmate (one crewmate) and crewTogether (the whole crew). Give a string to set a name, null or a blank string to restore that field's default, or leave a field out to keep its saved value; at least one field must be given. Set only the fields the captain asked to change; passing all four as null is Reset all. Names are trimmed, normalized and bounded Unicode text of at most 40 characters; control characters and exact reserved role or tool words are refused, and blanks mean the app's local defaults with no guessed plural. The record is shared by the whole home across its computers, phones and views, never per device, account or project. Names reach the models that write or speak for the person where supported, including supported crewmates and live voice; Antigravity gets screen labels only. The captain may prefer nicknames for privacy. Names change how people appear, not personality, permissions, role descriptions or past messages.",
    toRequest: (v) => [v],
    readValue: (c) => c as SavedNames,
    done: (v) => {
      const names = listedNames(v as SavedNames);
      // i18n-exempt: an operation's saved title, written in English like every catalog line's done
      return names === "" ? "names cleared" : `names: ${names}`;
    },
    settled: (from, to) => changedNames(from as SavedNames, to as SavedNames),
  },
} as const satisfies Record<string, ActionLine>;
