import { setCurrentLanguage } from "@shared/i18n/current";
import * as m from "@shared/i18n/messages.generated";
import { SAVED_NAME_ROLES, type SavedNames, savedNameLabel } from "@shared/savedNames";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { NamesSectionView, namesPatch } from "./NamesSection";

const draftsFor = (saved: SavedNames) => ({
  captain: saved.captain ?? "",
  firstMate: saved.firstMate ?? "",
  crewmate: saved.crewmate ?? "",
  crewTogether: saved.crewTogether ?? "",
});

afterEach(() => setCurrentLanguage("en"));

const esc = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

function render(
  language: string,
  saved: SavedNames | null,
  drafts: ReturnType<typeof draftsFor>,
  saving = false,
): string {
  setCurrentLanguage(language);
  return renderToStaticMarkup(
    <NamesSectionView
      saved={saved}
      drafts={drafts}
      error={null}
      saving={saving}
      onDraft={() => {}}
      onSave={() => {}}
      onClear={() => {}}
      onResetAll={() => {}}
    />,
  );
}

describe("Settings → General's Names controls", () => {
  it("renders labeled inputs, individual Clear buttons, Save and Reset all with privacy shown before saving", () => {
    const saved = { captain: "Manolo", firstMate: "Manolito" };
    const drafts = { captain: "Manolo", firstMate: "", crewmate: "Leonor", crewTogether: "" };
    const html = render("en", saved, drafts);

    expect(html).toContain('data-setting="names"');
    expect(html).toContain(m.settingsSavedNamesTitle());
    expect(html).toContain(m.settingsSavedNamesDescription());
    expect(html).toContain(m.settingsSavedNamesPrivacyTitle());
    expect(html).toContain(m.settingsSavedNamesPrivacy());
    // The disclosure sits before the first input and every save control.
    expect(html.indexOf("data-names-privacy")).toBeLessThan(
      html.indexOf('id="saved-name-captain"'),
    );
    expect(html.indexOf(m.settingsSavedNamesPrivacy())).toBeLessThan(
      html.indexOf(">Save<"),
    );

    const markers: number[] = [];
    for (const role of SAVED_NAME_ROLES) {
      const label = savedNameLabel(role);
      expect(html).toContain(`for="saved-name-${role}"`);
      expect(html).toContain(`id="saved-name-${role}"`);
      expect(html).toContain(
        `aria-label="${esc(m.settingsSavedNamesClearField({ field: label }))}"`,
      );
      expect(html).toContain(`placeholder="${esc(m.settingsSavedNamesPlaceholder())}"`);
      expect(html).toMatch(/maxlength="200"/i);
      const labelAt = html.indexOf(`for="saved-name-${role}"`);
      const inputAt = html.indexOf(`id="saved-name-${role}"`);
      const clearAt = html.indexOf(
        `aria-label="${esc(m.settingsSavedNamesClearField({ field: label }))}"`,
      );
      expect(labelAt, role).toBeGreaterThan(-1);
      expect(labelAt, role).toBeLessThan(inputAt);
      expect(inputAt, role).toBeLessThan(clearAt);
      markers.push(inputAt, clearAt);
    }
    for (let index = 1; index < markers.length; index += 1)
      expect(markers[index], "reading order").toBeGreaterThan(markers[index - 1]!);
    const saveAt = html.indexOf(">Save<");
    const resetAt = html.indexOf(`>${m.settingsSavedNamesResetAll()}<`);
    expect(saveAt).toBeGreaterThan(markers.at(-1)!);
    expect(resetAt).toBeGreaterThan(saveAt);
    // Dirty drafts enable Save; Clear and Reset all stay reachable.
    expect(html.match(/<button[^>]*>Save<\/button>/)?.[0]).not.toContain("disabled");
    expect(html.match(/<button[^>]*>Reset all<\/button>/)?.[0]).not.toContain("disabled");
    expect(html).toContain('value="Manolo"');
    expect(html).toContain('value="Leonor"');

    const clean = render("en", saved, draftsFor(saved));
    expect(clean.match(/<button[^>]*>Save<\/button>/)?.[0]).toContain("disabled");
  });

  it("renders the controls in Spanish while saved name values remain byte-identical", () => {
    const saved = {
      captain: "Manolo",
      firstMate: "Manolito",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    };
    const html = render("es", saved, draftsFor(saved));
    expect(html).toContain(m.settingsSavedNamesTitle());
    expect(html).not.toContain("Where names travel");
    expect(html).not.toContain("Save optional names");
    for (const role of SAVED_NAME_ROLES) {
      const label = savedNameLabel(role);
      expect(html).toContain(label);
      expect(html).toContain(m.settingsSavedNamesClearField({ field: label }));
      const marker = `data-names-role="${role}"`;
      const slice = html.slice(html.indexOf(marker), html.indexOf("</div>", html.indexOf(marker)));
      expect(slice).toContain(`value="${saved[role]}"`);
    }
    // The saved names are not translated when the language changes.
    const english = render("en", saved, draftsFor(saved));
    for (const value of ["Manolo", "Manolito", "Manolitos"]) {
      expect(html).toContain(`value="${value}"`);
      expect(english).toContain(`value="${value}"`);
    }
  });

  it("disables the controls when an older home cannot answer the names read", () => {
    const html = render("en", null, draftsFor({}));
    expect(html).toContain(m.settingsSavedNamesPrivacy());
    expect(html.match(/<input[^>]*id="saved-name-captain"[^>]*>/)?.[0]).toContain("disabled");
    expect(html.match(/<button[^>]*>Save<\/button>/)?.[0]).toContain("disabled");
    expect(html.match(/<button[^>]*>Reset all<\/button>/)?.[0]).toContain("disabled");
  });

  it("sends only the changed fields, clearing a blank field and leaving untouched fields out", () => {
    const saved = { captain: "Manolo", firstMate: "Manolito" };
    expect(
      namesPatch(saved, {
        captain: "Manolo",
        firstMate: "  Manolito  ",
        crewmate: "",
        crewTogether: "   ",
      }),
    ).toEqual({});
    expect(
      namesPatch(saved, {
        captain: "",
        firstMate: "Leonor",
        crewmate: "Manolo",
        crewTogether: "Manolitos",
      }),
    ).toEqual({
      captain: null,
      firstMate: "Leonor",
      crewmate: "Manolo",
      crewTogether: "Manolitos",
    });
  });
});
