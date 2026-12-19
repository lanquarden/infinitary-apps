import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { launchApp } from "./launch";
import { settingRow } from "./settings";
import { focusOn, pressKey, typeInto } from "./windowKeys";

// docs/saved-names.md: Settings → General's Names
// row is reachable from the keyboard, explains where names travel before
// saving, saves all four optional names, keeps them across a reload, sends a
// partial edit without clearing the others, clears one role and resets all,
// and refuses a reserved word without losing the saved names.
test("saves, edits, clears and resets optional names from Settings with the keyboard", async () => {
  test.setTimeout(120_000);
  const launched = await launchApp({ withMockProvider: true });
  try {
    const { page } = launched;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const row = settingRow(page, "names");
    await expect(row).toBeVisible();
    const privacy = row.locator("[data-names-privacy]");
    await expect(privacy).toContainText(m.settingsSavedNamesPrivacyTitle());
    await expect(privacy).toContainText(m.settingsSavedNamesPrivacy());
    const labelCaptain = m.settingsSavedNamesYou();
    const labelFirstMate = m.settingsSavedNamesFirstMate();
    const labelCrewmate = m.settingsSavedNamesCrewmate();
    const labelCrewTogether = m.settingsSavedNamesCrewTogether();
    const captain = row.getByRole("textbox", { name: labelCaptain, exact: true });
    const firstMate = row.getByRole("textbox", { name: labelFirstMate, exact: true });
    const crewmate = row.getByRole("textbox", { name: labelCrewmate, exact: true });
    const crewTogether = row.getByRole("textbox", { name: labelCrewTogether, exact: true });
    // The disclosure sits before every names control in reading order.
    expect(
      await page.evaluate(() => {
        const note = document.querySelector('[data-setting="names"] [data-names-privacy]');
        const input = document.querySelector("#saved-name-captain");
        return Boolean(
          note && input && note.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }),
    ).toBe(true);

    // Tab reaches each field through its own Clear button, then Save and Reset all.
    const clearCaptain = row.getByRole("button", {
      name: m.settingsSavedNamesClearField({ field: labelCaptain }),
    });
    const clearFirstMate = row.getByRole("button", {
      name: m.settingsSavedNamesClearField({ field: labelFirstMate }),
    });
    const clearCrewmate = row.getByRole("button", {
      name: m.settingsSavedNamesClearField({ field: labelCrewmate }),
    });
    const clearCrewTogether = row.getByRole("button", {
      name: m.settingsSavedNamesClearField({ field: labelCrewTogether }),
    });
    const save = row.getByRole("button", { name: m.settingsSavedNamesSave(), exact: true });
    const resetAll = row.getByRole("button", { name: m.settingsSavedNamesResetAll(), exact: true });
    await focusOn(captain);
    await typeInto(captain, "Manolo");
    await pressKey(captain, "Tab");
    await expect(clearCaptain).toBeFocused();
    await pressKey(clearCaptain, "Tab");
    await expect(firstMate).toBeFocused();
    await typeInto(firstMate, "Manolito");
    await pressKey(firstMate, "Tab");
    await expect(clearFirstMate).toBeFocused();
    await pressKey(clearFirstMate, "Tab");
    await expect(crewmate).toBeFocused();
    await typeInto(crewmate, "Leonor");
    await pressKey(crewmate, "Tab");
    await expect(clearCrewmate).toBeFocused();
    await pressKey(clearCrewmate, "Tab");
    await expect(crewTogether).toBeFocused();
    await typeInto(crewTogether, "Manolitos");
    await pressKey(crewTogether, "Tab");
    await expect(clearCrewTogether).toBeFocused();
    await pressKey(clearCrewTogether, "Tab");
    await expect(save).toBeFocused();
    await pressKey(save, "Tab");
    await expect(resetAll).toBeFocused();
    await pressKey(resetAll, "Enter");
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({});
    await captain.fill("Manolo");
    await firstMate.fill("Manolito");
    await crewmate.fill("Leonor");
    await crewTogether.fill("Manolitos");
    await pressKey(save, "Enter");
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Leonor",
        crewTogether: "Manolitos",
      });

    // A reload comes back to the saved names.
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(captain).toHaveValue("Manolo");
    await expect(firstMate).toHaveValue("Manolito");
    await expect(crewmate).toHaveValue("Leonor");
    await expect(crewTogether).toHaveValue("Manolitos");

    // A partial edit changes one field and leaves the other three.
    await firstMate.fill("");
    await firstMate.type("Manolito II");
    await save.click();
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({
        captain: "Manolo",
        firstMate: "Manolito II",
        crewmate: "Leonor",
        crewTogether: "Manolitos",
      });

    // Individual Clear returns one field to the default.
    await clearCrewmate.click();
    await expect(crewmate).toHaveValue("");
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({ captain: "Manolo", firstMate: "Manolito II", crewTogether: "Manolitos" });

    // A reserved word is refused with the local error and keeps the saved names.
    await captain.fill("Captain");
    await save.click();
    await expect(
      row.getByText(m.settingsSavedNamesErrorReserved({ field: labelCaptain })),
    ).toBeVisible();
    expect(await page.evaluate(() => window.infinitary.settings.getSavedNames())).toEqual({
      captain: "Manolo",
      firstMate: "Manolito II",
      crewTogether: "Manolitos",
    });

    // Reset all clears every field and returns the defaults.
    await resetAll.click();
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({});
    for (const input of [captain, firstMate, crewmate, crewTogether])
      await expect(input).toHaveValue("");
  } finally {
    await launched.close();
  }
});
