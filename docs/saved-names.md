# Saved names

Settings → General's **Names** row saves optional names for you, your first mate, one crewmate and the crew together.
The row has four labeled text inputs, each with its own Clear button, then Save and Reset all.
Tab reaches every input and button in reading order, and the row is registered in `src/shared/settingsPlaces.ts` as General's `names` row, so Settings search and the first mate's Settings actions can land on it.
The privacy note sits before the controls: names are shared by the first mate across your connected computers and phones; they reach models that write or speak for you, including supported crewmates and live voice; Antigravity receives screen labels only; use nicknames if you prefer privacy; and names change how people appear in the app, not the first mate's personality, permissions, role descriptions or past messages.
Leave a field blank to keep the local default; nothing guesses a plural from another name.

## Stored record

The names live in one optional typed row, `saved-names`, in `SettingsStore`'s `settings` table on the computer where the first mate lives: one record per home, never per device, account or project.
Its optional fields are `captain`, `firstMate`, `crewmate` and `crewTogether`.
Names do not go in the user-written `userData/settings.json`, which the app only reads for the first mate's effort (`docs/orchestrator-contract.md`).
`SettingsStore.getSavedNames` and `SettingsStore.setSavedNames` own the row (`src/core/storage/settingsStore.ts`).
The shared validation is `src/shared/savedNames.ts`: names trim and normalize to NFC, bound each name to 40 code points, reject control characters, and refuse exact reserved role or tool words after compatibility and case folding.
A patch names only the roles to set (a string) or clear (`null` or blank); an omitted role keeps its saved value, an empty patch is refused, and the whole patch is validated before any write, so a refusal keeps every prior value.
Clearing every saved name removes the row; unknown fields a later build saves are preserved when this build writes a known role.

## Controls, action and compatibility

Settings sends only the roles whose trimmed draft differs from the saved record, so a stale form does not overwrite another device's edit.
An individual Clear sends `null` for that role alone and leaves the unsaved drafts in the other fields; Reset all sends all four `null`s and asks nothing.
The first mate changes the same setting only through the catalogued `saved-names` action (`src/shared/savedNamesActions.ts`), at the `asked` tier: `current` is `inf:settings:saved-names:get`, `change` is `inf:settings:saved-names:set`, its readback is the saved record, and the action trail records which roles changed or were cleared. A panel granted `saved-names` changes it through that same catalog line; `settings.current` does not expose names to a panel.
The contract change `saved-names` (`src/shared/contract-changes/saved-names.md`) publishes those two optional requests to views; an older home does not answer them, so a new window shows the row unavailable.
An older view or phone calls neither request and receives no new field in any existing answer or push; because the names sit in their own row, an older build saving the look or another setting, or reconnecting, never erases them.
