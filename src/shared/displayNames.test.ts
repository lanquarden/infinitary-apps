import { afterEach, describe, expect, it } from "vitest";
import { gateHomeTitle, gateIntro } from "../renderer/src/app/firstRunGateWords";
import {
  contributorLabel,
  crewFirstmateLabel,
  crewmateDisplayLabel,
  crewmateLabel,
  crewmateNumber,
  crewmateSurfaceLabel,
  crewOrbitLabel,
  filingVerdictLabel,
  firstMateLabel,
  numberedCrewmateLabel,
  threadWhoLabel,
} from "./displayNames";
import { feedLineFrom } from "./feed";
import { inLanguage, setCurrentLanguage } from "./i18n/current";
import { wordedLine } from "./i18n/said";
import { FIRSTMATE_SESSION_ID } from "./observe";

// INF-2-7 part 3 (docs/saved-names.md): saved names replace short role labels,
// greetings, crew animation labels, activity lines and card authors in every
// language; roles, ordinary prose and stored numbers keep their words.
afterEach(() => setCurrentLanguage("en"));

describe("saved display names in labels", () => {
  it("falls back to the localized role words when no name is saved", () => {
    expect(crewmateLabel(undefined)).toBe("Crewmate");
    expect(firstMateLabel(null)).toBe("First mate");
    expect(threadWhoLabel(undefined, "captain")).toBe("you");
    expect(threadWhoLabel({}, "host")).toBe("app");
    expect(crewOrbitLabel(undefined, { working: "3", idle: "1" })).toBe("Crew - 3 working, 1 idle");
    expect(crewFirstmateLabel({}, "idle")).toBe("First mate - idle");
    expect(contributorLabel(undefined, { actor: "firstmate" })).toBe("your first mate");
    expect(contributorLabel({}, { actor: "crewmate" }, "INF-12")).toBe("the crewmate on INF-12");
  });

  it("uses saved names in English labels, greetings and Spanish templates", () => {
    const names = {
      captain: "Manolo",
      firstMate: "Manolito",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    };
    expect(threadWhoLabel(names, "captain")).toBe("Manolo");
    expect(threadWhoLabel(names, "firstmate")).toBe("Manolito");
    expect(gateHomeTitle(names)).toBe("Welcome aboard Infinitary, Manolo");
    expect(gateIntro(names)).toBe("I'm Manolito. I'll help you manage the rest of the crew.");
    expect(crewOrbitLabel(names, { working: "3", idle: "1" })).toBe(
      "Manolitos - 3 working, 1 idle",
    );
    expect(crewFirstmateLabel(names, "idle")).toBe("Manolito - idle");
    expect(contributorLabel(names, { actor: "firstmate" })).toBe("Manolito");
    expect(contributorLabel(names, { actor: "crewmate" }, "INF-12")).toBe("Manolito on INF-12");

    inLanguage("es", () => {
      expect(crewmateLabel(names)).toBe("Manolito");
      expect(firstMateLabel(names)).toBe("Manolito");
      expect(gateHomeTitle(names)).toBe("Te damos la bienvenida a bordo de Infinitary, Manolo");
      expect(gateIntro(names)).toBe(
        "Soy Manolito. Te ayudaré a dirigir al resto de la tripulación.",
      );
      expect(crewOrbitLabel(names, { working: "3", idle: "1" })).toBe(
        "Manolitos - 3 trabajando, 1 en reposo",
      );
      expect(contributorLabel(names, { actor: "crewmate" }, "INF-12")).toBe("Manolito en INF-12");
      expect(filingVerdictLabel(names, "listo")).toBe("Manolito: listo");
      expect(filingVerdictLabel(undefined, "listo")).toMatch(/: listo$/);
      expect(crewOrbitLabel(undefined, { working: "3", idle: "1" })).toBe(
        "Tripulación - 3 trabajando, 1 en reposo",
      );
    });
  });

  it("keeps crewmate numbers and stored assignees unchanged while rendering named labels", () => {
    expect(crewmateNumber("crewmate 21")).toBe(21);
    expect(crewmateNumber("crewmate 0")).toBeNull();
    expect(crewmateNumber("crewmate 01")).toBeNull();
    expect(crewmateNumber("crewmate 99999999999999999999")).toBeNull();
    expect(crewmateNumber("crewmate")).toBeNull();
    expect(numberedCrewmateLabel({ crewmate: "Manolito" }, 21)).toBe("\u2068Manolito\u2069 21");
    expect(numberedCrewmateLabel({ crewmate: "ليلى Manolo" }, 21)).toBe(
      "\u2068ليلى Manolo\u2069 21",
    );
    expect(numberedCrewmateLabel(undefined, 21)).toBe("Crewmate 21");
    expect(crewmateDisplayLabel({ crewmate: "Manolito" }, "crewmate 21")).toBe(
      "\u2068Manolito\u2069 21",
    );
    expect(crewmateDisplayLabel(undefined, "crewmate 21")).toBe("Crewmate 21");
    expect(crewmateDisplayLabel(undefined, "firstmate")).toBe("First mate");
    expect(crewmateDisplayLabel({ firstMate: "Manolito" }, "firstmate")).toBe("Manolito");
    expect(crewmateDisplayLabel(undefined, "custom stored value")).toBe("custom stored value");
    expect(crewmateSurfaceLabel({ crewmate: "Manolito" }, "crewmate 7")).toBe(
      "\u2068Manolito\u2069 7",
    );
    expect(crewmateSurfaceLabel(undefined, null)).toBe("Crewmate");
  });

  it("authors named feed lines only from the names at save time and leaves role prose alone", () => {
    const names = {
      captain: "Manolo",
      firstMate: "Manolito",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    };
    inLanguage("es", () => {
      const said = feedLineFrom({ type: "user_turn", text: "arregla el error" }, names);
      expect(said?.kind).toBe("you");
      expect(said && wordedLine(said)).toBe("Manolo: arregla el error");
      expect(said?.said).toMatchObject({ m: "feedCaptainSaidNamed", a: { name: "Manolo" } });
      const remembered = feedLineFrom({ type: "memory_noted", text: "usa ramas cortas" }, names);
      expect(remembered && wordedLine(remembered)).toBe("Manolito · recordó: usa ramas cortas");
      const problem = feedLineFrom(
        { type: "turn_failed", taskId: FIRSTMATE_SESSION_ID, error: "timeout" },
        names,
      );
      expect(problem && wordedLine(problem).startsWith("Manolito · problema: ")).toBe(true);
      expect(problem?.said).toMatchObject({
        m: "feedFirstMateProblemNamed",
        a: { name: "Manolito" },
      });
    });
    // Ordinary explanations and role prose do not take the saved name.
    expect(
      feedLineFrom({ type: "firstmate_note", text: "Your first mate is ready." }, names)?.text,
    ).toBe("Your first mate is ready.");
  });
});
