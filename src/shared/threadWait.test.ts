import { afterEach, describe, expect, it } from "vitest";
import { inLanguage, setCurrentLanguage } from "./i18n/current";
import { formatTime } from "./i18n/format";
import * as m from "./i18n/messages.generated";
import { type ThreadWait, threadWait, threadWaitWords } from "./threadWait";
import type { WorkPosture } from "./workPosture";

const replied = { author: "crewmate", awaiting: "answer", taskId: "t1" } as const;
const NOW = new Date(2026, 9, 3, 12, 0).getTime();
const AT_1_10 = new Date(2026, 9, 3, 13, 10).getTime();

afterEach(() => setCurrentLanguage("en"));

describe("what a captain reply under a crewmate's card waits on", () => {
  it.each([
    [{ state: "paused", reason: "access" }, { on: "account" }],
    [{ state: "active", reason: "checks" }, { on: "checks" }],
    [{ state: "active", reason: "job" }, { on: "background" }],
    [{ state: "active", reason: "settlement" }, { on: "finishing" }],
    [{ state: "active", reason: "guidance" }, { on: "author" }],
  ] as const)("reads %j as %j", (posture, wait) => {
    expect(threadWait(replied, posture)).toEqual(wait);
  });

  it("carries the account's typed hold", () => {
    const hold = { class: "no_headroom", provider: "Claude", resetsAt: AT_1_10 } as const;
    expect(threadWait(replied, { state: "paused", reason: "access", hold })).toEqual({
      on: "account",
      hold,
    });
  });

  it("has none while a turn runs, on a posture that holds nothing, or when no reply waits", () => {
    const checks: WorkPosture = { state: "active", reason: "checks" };
    expect(threadWait(replied, { state: "active", reason: "turn" })).toBeUndefined();
    expect(threadWait(replied, { state: "idle", reason: "inactive" })).toBeUndefined();
    expect(threadWait(replied, undefined)).toBeUndefined();
    // The author has written since: the card waits for its close-out, not him.
    expect(threadWait({ ...replied, awaiting: "close-out" }, checks)).toBeUndefined();
    expect(threadWait({ ...replied, awaiting: undefined }, checks)).toBeUndefined();
    // The Firstmate answers its own cards; the paused seat says so itself.
    expect(threadWait({ ...replied, author: "firstmate" }, checks)).toBeUndefined();
  });
});

describe("the waiting line's words", () => {
  const words = (wait: ThreadWait) => threadWaitWords(wait, "crewmate 7", NOW);

  // INF-770: the line ends with the way on, since a reply never moves the card.
  it("says the reply is saved, names who goes next and ends with the way on", () => {
    const wayOn = m.cardThreadPutAsideWayOn();
    expect(words({ on: "checks" })).toBe(
      `Saved. Crewmate 7 is waiting for the checks to finish, then answers. ${wayOn}`,
    );
    expect(words({ on: "author" })).toBe(`Saved. Crewmate 7 has not answered yet. ${wayOn}`);
    expect(threadWaitWords({ on: "author" }, undefined, NOW)).toBe(
      `Saved. Crewmate has not answered yet. ${wayOn}`,
    );
  });

  it("names a held account's way back for its class, and never a retry", () => {
    const spent = words({
      on: "account",
      hold: { class: "no_headroom", provider: "Claude", resetsAt: AT_1_10 },
    });
    expect(spent).toBe(
      "Saved, not sent yet: your Claude plan's allowance is used up and resets 1:10 PM. It goes to Crewmate 7 then, on its own. To go on sooner, ask your first mate to move the work to another model.",
    );
    expect(words({ on: "account", hold: { class: "signed_out", provider: "Claude" } })).toContain(
      "Claude needs you to sign in again. Sign in from Settings, under Intelligence, and it goes to Crewmate 7.",
    );
    const refused = words({ on: "account", hold: { class: "refused", provider: "Claude" } });
    expect(refused).toContain("once you sign in to another Claude account or update Claude");
    // Signing in again to the same account does not clear a refusal.
    expect(refused).not.toContain("sign in again");
    for (const line of [spent, refused]) expect(line).not.toMatch(/retry|try again/i);
  });

  it("names the Mac a held account is on, for a task that runs on another Mac", () => {
    const where = "on Mac mini";
    expect(words({ on: "account", hold: { class: "signed_out", provider: "Claude", where } })).toBe(
      "Saved, not sent yet: Claude needs you to sign in again on Mac mini. Sign in from Settings, under Intelligence, and it goes to Crewmate 7.",
    );
    expect(
      words({
        on: "account",
        hold: { class: "no_headroom", provider: "Claude", resetsAt: AT_1_10, where },
      }),
    ).toContain("your Claude plan's allowance on Mac mini is used up and resets 1:10 PM.");
    expect(
      words({ on: "account", hold: { class: "refused", provider: "Claude", where: "as Builder" } }),
    ).toContain(
      "Claude is refusing this sign-in as Builder. It goes to Crewmate 7 once you sign in to another Claude account as Builder or update Claude.",
    );
  });

  // A refusal for usage credits while the plan has room holds only the
  // refused model (docs/quota.md, "A hold on one model").
  it("says a model held for usage credits needs extra usage, never that the plan's allowance is used up", () => {
    const line = words({
      on: "account",
      hold: {
        class: "no_headroom",
        provider: "Claude",
        resetsAt: AT_1_10,
        model: "claude-fable-5-2",
      },
    });
    expect(line).toBe(
      "Saved, not sent yet: this task's model needs extra usage on your Claude plan, and it is used up. It goes to Crewmate 7 on its own once extra usage has room again or the plan resets. To go on sooner, ask your first mate to move the work to another model.",
    );
  });

  it("says when an allowance with no known reset comes back without inventing a time", () => {
    const line = words({ on: "account", hold: { class: "no_headroom", provider: "Claude" } });
    expect(line).toContain("It goes to Crewmate 7 once it resets, on its own.");
    expect(line).not.toMatch(/resets \w/);
  });

  it("keeps the localized assignee default and saved spelling in Spanish waits", () => {
    inLanguage("es", () => {
      expect(threadWaitWords({ on: "author" }, "crewmate 7", NOW, {})).toBe(
        m.cardThreadWaitAuthor({ who: "Tripulante 7", wayOn: m.cardThreadPutAsideWayOn() }),
      );
      const literal = threadWaitWords({ on: "checks" }, "crewmate 7", NOW, { crewmate: "iManolo" });
      expect(literal).toContain("Guardado. \u2068iManolo\u2069 7 está esperando");
      expect(literal).not.toContain("IManolo");
      const held = threadWaitWords(
        { on: "account", hold: { class: "no_headroom", provider: "Claude", resetsAt: AT_1_10 } },
        "crewmate 7",
        NOW,
      );
      expect(held).toContain(
        m.cardThreadWaitResetsAt({
          time: formatTime(AT_1_10, { hour: "numeric", minute: "2-digit" }),
        }),
      );
      expect(held).not.toContain("resets ");
    });
  });

  it("words a remote hold's place in Spanish and keeps an older home's English words as fallback", () => {
    inLanguage("es", () => {
      const mini = { m: "placeOn", a: { computer: "Mac mini" } } as const;
      const signedOut = threadWaitWords(
        {
          on: "account",
          hold: { class: "signed_out", provider: "Claude", where: "on Mac mini", whereSaid: mini },
        },
        "crewmate 7",
        NOW,
      );
      expect(signedOut).toContain(m.placeOn({ computer: "Mac mini" }));
      expect(signedOut).not.toContain("on Mac mini");

      const refused = threadWaitWords(
        {
          on: "account",
          hold: {
            class: "refused",
            provider: "Claude",
            where: "as Builder",
            whereSaid: { m: "placeAs", a: { user: "Builder" } },
          },
        },
        "crewmate 7",
        NOW,
      );
      expect(refused).toContain(m.placeAs({ user: "Builder" }));
      expect(refused).not.toContain("as Builder");

      const legacy = threadWaitWords(
        {
          on: "account",
          hold: { class: "signed_out", provider: "Claude", where: "on Mac mini" },
        },
        "crewmate 7",
        NOW,
      );
      expect(legacy).toContain(" on Mac mini");
    });
  });
});
