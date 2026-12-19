import { setCurrentLanguage } from "@shared/i18n/current";
import * as m from "@shared/i18n/messages.generated";
import {
  applySavedNamesPatch,
  SAVED_NAME_ROLES,
  type SavedNames,
  savedNameLabel,
  savedNamesPatchRefusal,
} from "@shared/savedNames";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  type NamesEdits,
  NamesSectionView,
  namesDrafts,
  namesPatch,
  rebaseNameEdits,
  withNameDraft,
  withoutNameDraft,
} from "./NamesSection";
import { SettingSave, type SettingSaveState } from "./settingSave";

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
  error: string | null = null,
): string {
  setCurrentLanguage(language);
  return renderToStaticMarkup(
    <NamesSectionView
      saved={saved}
      drafts={drafts}
      error={error}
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
    expect(html.indexOf(m.settingsSavedNamesPrivacy())).toBeLessThan(html.indexOf(">Save<"));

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

  it("words invalid drafts and refusals in the viewing window's Spanish before sending them", () => {
    setCurrentLanguage("es");
    const refusal = savedNamesPatchRefusal({ captain: "Captain" });
    expect(refusal).toBe(m.settingsSavedNamesErrorReserved({ field: m.settingsSavedNamesYou() }));
    expect(refusal).not.toContain("is reserved for a role or tool");
    expect(savedNamesPatchRefusal({ captain: null })).toBeNull();
    const saved = { captain: "Manolo" };
    const html = render("es", saved, draftsFor(saved), false, refusal);
    expect(html).toContain(refusal);
    setCurrentLanguage("en");
    expect(savedNamesPatchRefusal({ captain: "Captain" })).toBe(
      "Your name is reserved for a role or tool.",
    );
  });

  it("keeps only genuine drafts across a second writer, Clear and failed-save recovery", async () => {
    let server: SavedNames = { captain: "Manolo", firstMate: "Manolito", crewmate: "Leonor" };
    let edits: NamesEdits = {};
    edits = withNameDraft(server, edits, "crewmate", "Lucía");
    expect(withNameDraft(server, edits, "crewmate", "Leonor")).toEqual({});

    // Another view saves while this form holds the old readback; a failed save
    // re-reads that newer record and must not turn the old readback into drafts.
    server = { ...server, captain: "Miguel" };
    const states: SettingSaveState<SavedNames>[] = [];
    const writer = new SettingSave(
      async () => server,
      (state) => states.push(state),
      "Reload Names.",
    );
    expect(
      await writer.save(async () => {
        throw new Error("Could not save Names. Try again.");
      }),
    ).toBe(false);
    expect(writer.state.error).toBe("Could not save Names. Try again.");
    const recovered = writer.state.value!;
    expect(recovered).toEqual({ captain: "Miguel", firstMate: "Manolito", crewmate: "Leonor" });
    expect(namesDrafts(recovered, edits)).toEqual({
      captain: "Miguel",
      firstMate: "Manolito",
      crewmate: "Lucía",
      crewTogether: "",
    });
    expect(namesPatch(recovered, namesDrafts(recovered, edits))).toEqual({ crewmate: "Lucía" });

    // Clear removes the saved role and only that role's draft; other edits stay.
    edits = withNameDraft(recovered, edits, "firstMate", "Leo");
    server = { captain: "Miguel", crewmate: "Leonor", crewTogether: "Manolitos" };
    edits = withoutNameDraft(edits, "firstMate");
    expect(namesDrafts(server, edits)).toEqual({
      captain: "Miguel",
      firstMate: "",
      crewmate: "Lucía",
      crewTogether: "Manolitos",
    });
    expect(namesPatch(server, namesDrafts(server, edits))).toEqual({ crewmate: "Lucía" });
  });

  it("keeps a trailing space while typing but drops it across a readback so a remote rename survives", () => {
    const prior: SavedNames = { captain: "Manolo", firstMate: "Manolito" };
    let edits: NamesEdits = withNameDraft(prior, {}, "captain", "Manolo ");
    edits = withNameDraft(prior, edits, "firstMate", "Leonor");
    expect(edits).toEqual({ captain: "Manolo ", firstMate: "Leonor" });
    expect(namesDrafts(prior, edits).captain).toBe("Manolo ");
    expect(namesPatch(prior, namesDrafts(prior, edits))).toEqual({ firstMate: "Leonor" });

    const remote: SavedNames = { captain: "Miguel", firstMate: "Manolito" };
    const rebased = rebaseNameEdits(prior, edits);
    expect(rebased).toEqual({ firstMate: "Leonor" });
    expect(namesDrafts(remote, rebased).captain).toBe("Miguel");
    const patch = namesPatch(remote, namesDrafts(remote, rebased));
    expect(patch).toEqual({ firstMate: "Leonor" });
    expect(applySavedNamesPatch(remote, patch).names).toEqual({
      captain: "Miguel",
      firstMate: "Leonor",
    });
  });
});
