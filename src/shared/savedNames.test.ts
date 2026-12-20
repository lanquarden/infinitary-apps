import { describe, expect, it } from "vitest";
import {
  applySavedNamesPatch,
  cleanSavedName,
  readSavedNames,
  SAVED_NAME_MAX_LENGTH,
  SavedNamesError,
  savedNameProblem,
  savedNamesPatchSchema,
  savedNamesRefusal,
  savedNamesSchema,
} from "./savedNames";

// docs/saved-names.md: optional names are trimmed,
// bounded Unicode text; control characters and exact reserved role or tool
// names are refused; blanks mean defaults; an invalid patch changes nothing.
describe("optional saved names validation", () => {
  it("trims and normalizes Unicode names, and bounds them by code points", () => {
    expect(cleanSavedName("  Manolo  ")).toBe("Manolo");
    expect(cleanSavedName("   ")).toBeUndefined();
    expect(cleanSavedName("Jose\u0301")).toBe("José");
    const astral = "😀".repeat(SAVED_NAME_MAX_LENGTH);
    expect([...astral].length).toBe(40);
    expect(astral.length).toBe(80);
    expect(savedNameProblem(astral)).toBeNull();
    expect(savedNameProblem("😀".repeat(SAVED_NAME_MAX_LENGTH + 1))).toBe("too-long");
    expect(savedNameProblem("a".repeat(SAVED_NAME_MAX_LENGTH))).toBeNull();
    expect(savedNameProblem("a".repeat(SAVED_NAME_MAX_LENGTH + 1))).toBe("too-long");
  });

  it("rejects control characters and exact reserved role or tool collisions, but not similar names", () => {
    for (const bad of ["Manolo\n", "A\tB", "A\u0000B", "A\u009fB", "A\u2028B", "A\u2029B"])
      expect(savedNameProblem(bad), JSON.stringify(bad)).toBe("control");
    for (const reserved of [
      "Captain",
      " FIRST  MATE ",
      "First Mate",
      "crewmate",
      "crew together",
      "orchestrator",
      "executor",
      "assistant",
      "app_state",
      "spawn_crewmate",
      "web_search",
      "bash",
      "Ｃａｐｔａｉｎ",
    ])
      expect(savedNameProblem(reserved), reserved).toBe("reserved");
    for (const fine of ["Manolo", "Manolito", "Manolitos", "Capitán", "Captains", "First mates"])
      expect(savedNameProblem(fine), fine).toBeNull();
  });

  it("admits partial nullable patches and refuses unknown keys, wrong types and empty stored values", () => {
    expect(savedNamesPatchSchema.parse({ captain: "Manolo", crewmate: null })).toEqual({
      captain: "Manolo",
      crewmate: null,
    });
    expect(savedNamesPatchSchema.safeParse({ unknown: "Manolo" }).success).toBe(false);
    expect(savedNamesPatchSchema.safeParse({ captain: 3 }).success).toBe(false);
    expect(savedNamesPatchSchema.safeParse({ captain: "x".repeat(201) }).success).toBe(false);
    expect(savedNamesSchema.safeParse({ captain: "" }).success).toBe(false);
    expect(savedNamesSchema.safeParse({ captain: "Manolo", future: "x" }).success).toBe(false);
  });
});

// The approved rule: a rejected save never loses a prior value, partial edits
// leave other fields alone, cleared or blank fields return to defaults, and a
// field a later build writes survives this build's save.
describe("optional saved names patches", () => {
  const stored = {
    captain: "Manolo",
    firstMate: "Manolito",
    crewmate: "Manolito",
    crewTogether: "Manolitos",
    futureField: { kept: true },
  };

  it("applies a partial edit, a blank clear and null clears while preserving a later build's field", () => {
    const partial = applySavedNamesPatch(stored, { firstMate: "  Leonor " });
    expect(partial.names).toEqual({
      captain: "Manolo",
      firstMate: "Leonor",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    });
    expect(partial.record).toEqual({ futureField: { kept: true }, ...partial.names });

    const cleared = applySavedNamesPatch(partial.record, { crewmate: null, captain: "   " });
    expect(cleared.names).toEqual({ firstMate: "Leonor", crewTogether: "Manolitos" });

    const reset = applySavedNamesPatch(cleared.record, {
      captain: null,
      firstMate: null,
      crewmate: null,
      crewTogether: null,
    });
    expect(reset.names).toEqual({});
    expect(reset.record).toEqual({ futureField: { kept: true } });
  });

  it("rejects every invalid or empty patch atomically, naming the field and reason", () => {
    const cases: { patch: Record<string, string | null>; expected: string }[] = [
      {
        patch: { captain: "Val", firstMate: "Captain" },
        expected: "First mate's name is reserved for a role or tool.",
      },
      { patch: { captain: "bad\u0000" }, expected: "Your name cannot contain control characters." },
      {
        patch: { crewTogether: "a".repeat(SAVED_NAME_MAX_LENGTH + 1) },
        expected: `Crew together's name can be at most ${SAVED_NAME_MAX_LENGTH} characters long.`,
      },
      { patch: {}, expected: "Change at least one name before saving." },
    ];
    for (const { patch, expected } of cases) {
      let caught: unknown;
      try {
        applySavedNamesPatch(stored, patch);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(patch)).toBeInstanceOf(SavedNamesError);
      expect(savedNamesRefusal((caught as SavedNamesError).rejection)).toBe(expected);
      expect(readSavedNames(stored).names).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Manolito",
        crewTogether: "Manolitos",
      });
    }
  });

  it("drops an invalid stored field on read and keeps unknown fields for a later build", () => {
    expect(
      readSavedNames({
        captain: "  Manolo  ",
        firstMate: "Captain",
        crewmate: "bad\n",
        futureField: 7,
      }),
    ).toEqual({
      names: { captain: "Manolo" },
      extra: { futureField: 7 },
    });
    expect(readSavedNames(null)).toEqual({ names: {}, extra: {} });
  });
});
