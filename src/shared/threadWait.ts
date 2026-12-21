import { type Card, cardAnswerer } from "./cards";
import { crewmateDisplayLabel, crewmateLabel, type DisplayNames } from "./displayNames";
import { formatDate, formatTime } from "./i18n/format";
import * as m from "./i18n/messages.generated.ts";
import { wordSaid } from "./i18n/said";
import type { AccountHold, WorkPosture } from "./workPosture";

/**
 * What the captain's reply under a crewmate's card is waiting on, while no
 * line has answered it and no turn of its author's is running (FI3-592;
 * docs/card-threads.md, "The waiting line"). It is read from the task's
 * work posture - the same typed state the Tasks dot reads - never from
 * anyone's words, and it is never a thread message, so the card keeps
 * showing what it showed.
 */
export type ThreadWait =
  /** A typed cut-off stands on the task's account: the reply is kept, not sent. */
  | { on: "account"; hold?: AccountHold }
  /** The author waits for the checks on its change; their end wakes it. */
  | { on: "checks" }
  /** The author waits for its own background work. */
  | { on: "background" }
  /** The task is being merged or discarded. */
  | { on: "finishing" }
  /** Nothing else holds the author: the answer is its to give. */
  | { on: "author" }
  /**
   * The author answered and pushed a new version: the card comes back once
   * that version's checks end (`checks`), or once the author has updated it
   * (INF-6241; docs/card-threads.md, "A reworked merge card").
   */
  | { on: "rework"; checks: boolean };

/**
 * The wait, or none: on a crewmate's card the captain replied under last,
 * with a posture that says what holds it. A running turn has none - the
 * thread says `working` then - and neither does any card the Firstmate
 * answers.
 */
export function threadWait(
  card: Pick<Card, "author" | "awaiting" | "taskId" | "sentBackAt" | "replies" | "answeredBy">,
  posture: WorkPosture | undefined,
): ThreadWait | undefined {
  if (cardAnswerer(card) !== "crewmate" || !card.taskId || !posture) return undefined;
  // Answered but still in its close-out wait once its author's turn ended:
  // the core holds a reworked merge card for its new version (INF-6241).
  if (card.awaiting === "close-out" && card.sentBackAt !== undefined) {
    if (posture.reason === "checks" || posture.reason === "access")
      return { on: "rework", checks: true };
    return posture.reason === "guidance" || posture.reason === "job"
      ? { on: "rework", checks: false }
      : undefined;
  }
  if (card.awaiting !== "answer") return undefined;
  switch (posture.reason) {
    case "access":
      return posture.hold ? { on: "account", hold: posture.hold } : { on: "account" };
    case "checks":
      return { on: "checks" };
    case "job":
      return { on: "background" };
    case "settlement":
      return { on: "finishing" };
    case "guidance":
      return { on: "author" };
    default:
      return undefined;
  }
}

/** When a held allowance comes back, worded in the window's own language. */
function resetWords(resetsAtMs: number, now: number): string | undefined {
  if (!Number.isFinite(resetsAtMs)) return undefined;
  const reset = new Date(resetsAtMs);
  const nowDate = new Date(now);
  return reset.toDateString() === nowDate.toDateString()
    ? m.cardThreadWaitResetsAt({
        time: formatTime(resetsAtMs, { hour: "numeric", minute: "2-digit" }),
      })
    : m.cardThreadWaitResetsDay({ day: formatDate(resetsAtMs, { weekday: "short" }) });
}

/**
 * The one line the thread shows for a wait: that the reply is saved, what
 * holds it, who goes next and the way on - Put aside or, for a held
 * account, the way back that clears it. `crewmate` is the task's assignee ("crewmate 7").
 */
export function threadWaitWords(
  wait: ThreadWait,
  crewmate: string | undefined,
  now: number,
  names?: DisplayNames,
): string {
  // The stored assignee takes the localized role word even when no name is
  // saved; a saved name is inserted literally and never uppercased.
  const who =
    crewmate === undefined
      ? crewmateLabel(undefined)
      : (crewmateDisplayLabel(names, crewmate) ?? crewmate);
  const named =
    crewmate === "firstmate"
      ? Boolean(names?.firstMate)
      : crewmate?.startsWith("crewmate")
        ? Boolean(names?.crewmate)
        : false;
  const Who = named ? who : who.charAt(0).toUpperCase() + who.slice(1);
  const wayOn = m.cardThreadPutAsideWayOn();
  switch (wait.on) {
    case "checks":
      return m.cardThreadWaitChecks({ who: Who, wayOn });
    case "background":
      return m.cardThreadWaitBackground({ who: Who, wayOn });
    case "finishing":
      return m.cardThreadWaitFinishing({ who: Who, wayOn });
    case "author":
      return m.cardThreadWaitAuthor({ who: Who, wayOn });
    case "account":
      return heldWords(wait.hold, who, now);
    case "rework":
      return wait.checks
        ? m.cardThreadWaitReworkChecks()
        : m.cardThreadWaitReworkAuthor({ who: Who });
  }
}

function heldWords(hold: AccountHold | undefined, who: string, now: number): string {
  const sooner = m.cardThreadWaitSooner();
  if (!hold) return m.cardThreadWaitHeld({ who, sooner });
  const provider = hold.provider;
  // A task on another Mac waits on that Mac's own sign-in, which is where
  // the captain signs in again: typed place words word it in the viewer's
  // language, and an older home's English words stay as they are.
  const place = hold.whereSaid ? wordSaid(hold.whereSaid) : undefined;
  const whereWords = place ?? hold.where;
  const where = whereWords ? ` ${whereWords}` : "";
  switch (hold.class) {
    case "no_headroom": {
      if (hold.model) return `${m.cardThreadWaitModelCredits({ provider, who })} ${sooner}`;
      const reset = hold.resetsAt !== undefined ? resetWords(hold.resetsAt, now) : undefined;
      return reset
        ? m.cardThreadWaitHeadroomReset({ provider, where, reset, who, sooner })
        : m.cardThreadWaitHeadroomNoReset({ provider, where, who, sooner });
    }
    case "signed_out":
      return m.cardThreadWaitSignedOut({ provider, where, who });
    case "refused":
      return m.cardThreadWaitRefused({ provider, where, who, sooner });
  }
}
