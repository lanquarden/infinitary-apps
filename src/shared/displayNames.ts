import type { CardMessageWho } from "./cards";
import { formatNumber } from "./i18n/format";
import * as m from "./i18n/messages.generated";
import type { SavedNames } from "./savedNames";

/**
 * How a saved name record appears in labels (docs/saved-names.md): the
 * person's, first mate's, crewmate's and crew-together names replace the
 * role word in the places that label or address them, and an unnamed role
 * keeps the viewer's own language's default word. Roles, prose about a role
 * and stored facts never change: names are display labels only.
 */
export type DisplayNames = SavedNames | null | undefined;

export function firstMateLabel(names: DisplayNames): string {
  return names?.firstMate ?? m.namesFirstMate();
}

export function crewmateLabel(names: DisplayNames): string {
  return names?.crewmate ?? m.namesCrewmate();
}

/** The crewmate number in a stored assignee ("crewmate 7"), or null for any other value. */
const CREWMATE_NUMBER = /^crewmate ([1-9]\d*)$/;

export function crewmateNumber(assignee: string | undefined): number | null {
  const match = assignee?.match(CREWMATE_NUMBER);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : null;
}

/**
 * A saved name in a first-strong isolate, so a mixed-direction name stays
 * one piece beside a following number or suffix instead of splitting around it.
 */
export function directionIsolated(text: string): string {
  return `\u2068${text}\u2069`;
}

/**
 * A numbered crewmate from the role and the number `crewSessions.ts` stored
 * ("crewmate 7"), so saving a name or viewing in another language changes the
 * label and never the number or the stored assignee.
 */
export function numberedCrewmateLabel(names: DisplayNames, number: number): string {
  const name = names?.crewmate ? directionIsolated(names.crewmate) : crewmateLabel(names);
  return m.namesCrewmateNumbered({ name, number: formatNumber(number) });
}

/**
 * A task's stored assignee as a display label: a numbered crewmate and the
 * first mate role take their saved name and localized role word, while a
 * value from before that shape is shown as stored.
 */
export function crewmateDisplayLabel(
  names: DisplayNames,
  assignee: string | undefined,
): string | undefined {
  if (!assignee) return undefined;
  if (assignee === "firstmate") return firstMateLabel(names);
  if (assignee === "crewmate") return crewmateLabel(names);
  const number = crewmateNumber(assignee);
  return number === null ? assignee : numberedCrewmateLabel(names, number);
}

/** A card's thread author label: the saved name when set, else the localized short role word. */
export function threadWhoLabel(names: DisplayNames, who: CardMessageWho): string {
  if (who === "host") return m.cardThreadWhoHost();
  if (who === "captain") {
    return names?.captain ?? m.cardThreadWhoCaptain();
  }
  if (who === "crewmate") {
    return names?.crewmate ?? m.cardThreadWhoCrewmate();
  }
  return names?.firstMate ?? m.cardThreadWhoFirstmate();
}

/** The crew orbit's accessible label for the working and idle counts. */
export function crewOrbitLabel(
  names: DisplayNames,
  counts: { working: string; idle: string },
): string {
  return names?.crewTogether
    ? m.crewOrbitLabelNamed({ ...counts, name: names.crewTogether })
    : m.crewOrbitLabel(counts);
}

/** The first mate's ring's accessible label for its state. */
export function crewFirstmateLabel(names: DisplayNames, state: string): string {
  return names?.firstMate
    ? m.crewFirstmateLabelNamed({ name: names.firstMate, state })
    : m.crewFirstmateLabel({ state });
}

/**
 * The words for a card thread's contributor: the saved name when set, else
 * the localized role phrase, naming the task a crewmate wrote on when its
 * key is known. Undefined falls back to the label an older record stored.
 */
export function contributorLabel(
  names: DisplayNames,
  contributor: { actor: "crewmate" | "firstmate"; taskId?: string },
  taskKey?: string,
): string | undefined {
  if (contributor.actor === "firstmate") {
    return names?.firstMate ?? m.cardContributorFirstMate();
  }
  if (!taskKey) return undefined;
  return names?.crewmate
    ? m.cardContributorCrewmateNamedOn({ name: names.crewmate, key: taskKey })
    : m.cardContributorCrewmateOn({ key: taskKey });
}

/** The crewmate surface's label for a task's stored assignee, else the default role word. */
export function crewmateSurfaceLabel(names: DisplayNames, assignee?: string | null): string {
  return crewmateDisplayLabel(names, assignee ?? undefined) ?? crewmateLabel(names);
}

/** The record's filing verdict label: the saved first mate name, else the localized role lead. */
export function filingVerdictLabel(names: DisplayNames, verdict: string): string {
  return names?.firstMate
    ? m.cardRecordVerdictNamed({ name: names.firstMate, verdict })
    : m.cardRecordVerdict({ verdict });
}
