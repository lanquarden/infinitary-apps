import { expect, test } from "@playwright/test";
import { launchApp } from "./launch";
import { settingRow } from "./settings";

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
    await expect(privacy).toContainText("Where names travel");
    await expect(privacy).toContainText("Antigravity gets screen labels only");
    await expect(privacy).toContainText("Use nicknames if you prefer privacy");
    const captain = row.getByRole("textbox", { name: "Your name", exact: true });
    const firstMate = row.getByRole("textbox", { name: "First mate's name", exact: true });
    const crewmate = row.getByRole("textbox", { name: "One crewmate's name", exact: true });
    const crewTogether = row.getByRole("textbox", { name: "Crew together's name", exact: true });
    // The disclosure sits before every names control in reading order.
    expect(
      await page.evaluate(() => {
        const note = document.querySelector('[data-setting="names"] [data-names-privacy]');
        const input = document.querySelector("#saved-name-captain");
        return Boolean(
          note &&
            input &&
            note.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }),
    ).toBe(true);

    // Tab reaches each field through its own Clear button; typing fills all four.
    await captain.focus();
    await page.keyboard.type("Manolo");
    await page.keyboard.press("Tab");
    await expect(row.getByRole("button", { name: "Clear: Your name" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(firstMate).toBeFocused();
    await page.keyboard.type("Manolito");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(crewmate).toBeFocused();
    await page.keyboard.type("Leonor");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(crewTogether).toBeFocused();
    await page.keyboard.type("Manolitos");
    const save = row.getByRole("button", { name: "Save", exact: true });
    await save.click();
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
    await row.getByRole("button", { name: "Clear: One crewmate's name" }).click();
    await expect(crewmate).toHaveValue("");
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({ captain: "Manolo", firstMate: "Manolito II", crewTogether: "Manolitos" });

    // A reserved word is refused with the local error and keeps the saved names.
    await captain.fill("Captain");
    await save.click();
    await expect(row.getByText("Your name is reserved for a role or tool.")).toBeVisible();
    expect(await page.evaluate(() => window.infinitary.settings.getSavedNames())).toEqual({
      captain: "Manolo",
      firstMate: "Manolito II",
      crewTogether: "Manolitos",
    });

    // Reset all clears every field and returns the defaults.
    await row.getByRole("button", { name: "Reset all", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({});
    for (const input of [captain, firstMate, crewmate, crewTogether])
      await expect(input).toHaveValue("");
  } finally {
    await launched.close();
  }
});
