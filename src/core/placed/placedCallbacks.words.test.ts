import { type CardMutation, cardContributorSchema } from "@shared/cards";
import { expect, it } from "vitest";
import { type AppToolWordsMode, appTool } from "../axi/appToolWords";
import { CardRefusedError } from "../session/tools";
import { answerCall, type CallbackReach, type CallingTask } from "./placedCallbacks";
import type { PlacedSession } from "./placedSession";

// Intent: INF-9584's approved plan, part 6 (`switch`), and its review: the
// home answers a call from a crewmate on a computer that runs work in the
// words its task's conversation names the app's tools in.

async function refusalIn(words: AppToolWordsMode): Promise<unknown> {
  const reach = {
    host: () => ({ appToolWordsOf: (task: string) => (task === "t1" ? words : "tools") }),
    takesSharedCards: () => true,
  } as unknown as CallbackReach;
  const session = {
    callbacks: {
      onCard: async () => {
        // As the home's card checks word a refusal: when it is made.
        const why = `Call ${appTool("emit_card")} again with the same id.`;
        throw new CardRefusedError(why, "other", why);
      },
    },
  } as unknown as PlacedSession;
  const placed: CallingTask = {
    task: "t1",
    deviceId: "studio",
    ledger: { begin: () => {} } as unknown as CallingTask["ledger"],
    live: async () => session,
  };
  return answerCall(reach, placed, "inf:work:card", { card: { title: "Footer" } });
}

it("words a card refusal for a crewmate there in its task's words", async () => {
  expect(await refusalIn("tools")).toMatchObject({
    refused: { message: "Call emit_card again with the same id." },
  });
  expect(await refusalIn("commands")).toMatchObject({
    refused: { message: "Call infinitary-card-axi emit again with the same id." },
  });
});

it("keeps a work card receipt's contributor to the fields an older strict reader holds", async () => {
  const reach = {
    host: () => ({ appToolWordsOf: () => "tools" }),
    takesSharedCards: () => true,
  } as unknown as CallbackReach;
  const write: CardMutation = {
    effect: "revised",
    cardId: "card-other-task",
    contributor: {
      actor: "crewmate",
      taskId: "t-other",
      taskKey: "APP-37",
      label: "the crewmate on APP-37",
    },
    display: "available",
  };
  const session = {
    callbacks: { onCard: async () => write },
  } as unknown as PlacedSession;
  const placed: CallingTask = {
    task: "t1",
    deviceId: "studio",
    ledger: { begin: () => {} } as unknown as CallingTask["ledger"],
    live: async () => session,
  };
  const answer = (await answerCall(reach, placed, "inf:work:card", {
    card: { title: "Footer" },
  })) as { mutation: CardMutation };
  const strict = cardContributorSchema.omit({ taskKey: true }).strict();
  expect(() => strict.parse(write.contributor)).toThrow();
  expect(answer.mutation.cardId).toBe("card-other-task");
  expect(answer.mutation.contributor).not.toHaveProperty("taskKey");
  expect(strict.parse(answer.mutation.contributor)).toEqual({
    actor: "crewmate",
    taskId: "t-other",
    label: "the crewmate on APP-37",
  });
});
