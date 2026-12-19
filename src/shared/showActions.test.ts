import { expect, it } from "vitest";
import * as m from "./i18n/messages.generated";
import { SETTINGS_PLACES, settingsPlaceOf, settingsPlaceRefusal } from "./settingsPlaces";

// docs/saved-names.md: the Names row is registered
// in Settings → General with searchable words, so a card's Open Settings or
// command search can land on it, and an unknown row still refuses with rows.
it("registers the Names row in General for settings show and command search", () => {
  const place = settingsPlaceOf("general", "names");
  expect(place).toBeDefined();
  expect(place?.title()).toBe(m.settingsSavedNamesTitle());
  expect(place?.words?.()).toBe(m.settingsPlaceWordsNames());
  expect(place?.drawnOn).toBeUndefined();
  expect(SETTINGS_PLACES).toContain(place);
  expect(settingsPlaceRefusal("general", "names")).toBeNull();
  expect(settingsPlaceRefusal("general", "no-such-row")).toContain("names");
});
