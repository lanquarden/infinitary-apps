import { cardThreadSchema } from "@shared/cards";
import type { SavedNamesPatch } from "@shared/savedNames";
import { describe, expect, it } from "vitest";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home } from "../../../tests/helpers/connectionHome";
import type { CoreDispatch } from "../dispatcher";
import { openInMemoryDatabase } from "../storage/db";
import { SettingsStore } from "../storage/settingsStore";

/** A home whose connection answers from its own real SettingsStore. */
function dispatchFor(store: SettingsStore): CoreDispatch {
  return (async (channel: string, args: unknown[]) => {
    switch (channel) {
      case "inf:settings:saved-names:get":
        return store.getSavedNames();
      case "inf:settings:saved-names:set":
        return store.setSavedNames(args[0] as SavedNamesPatch);
      case "inf:settings:notifications:get":
        return store.getNotificationsEnabled();
      case "inf:settings:notifications:set":
        store.setNotificationsEnabled(args[0] as boolean);
        return store.getNotificationsEnabled();
      default:
        throw new Error(`Unexpected request ${channel}`);
    }
  }) as CoreDispatch;
}

// docs/saved-names.md: a home's optional names are shared with its connected
// desktop, iPhone, iPad and Android clients.
describe("saved names across connected devices and homes", () => {
  it("keeps two homes independent, serves current desktop and phone reads, and survives older writes and reconnect", async () => {
    const dbA = openInMemoryDatabase();
    const dbB = openInMemoryDatabase();
    try {
      const storeA = new SettingsStore(dbA);
      const storeB = new SettingsStore(dbB);
      const atA = await home({ dispatch: dispatchFor(storeA) });
      const atB = await home({ dispatch: dispatchFor(storeB) });
      const grantA = await atA.join();
      const grantB = await atB.join();

      const mac = await connectClient(grantA, {
        changes: ["saved-names"],
        system: { system: "macos" },
      });
      const savedA = { captain: "Manolo", crewTogether: "Manolitos" };
      expect(
        await mac.invoke("inf:settings:saved-names:set", [
          { captain: "Manolo", crewTogether: "Manolitos" },
        ]),
      ).toEqual(savedA);

      const macOther = await connectClient(grantB, {
        changes: ["saved-names"],
        system: { system: "macos" },
      });
      expect(
        await macOther.invoke("inf:settings:saved-names:set", [
          { captain: "Ana", firstMate: "Leo" },
        ]),
      ).toEqual({ captain: "Ana", firstMate: "Leo" });

      for (const system of ["macos", "ios", "ios", "android"]) {
        const client = await connectClient(grantA, {
          changes: ["saved-names"],
          system: { system },
        });
        expect(await client.invoke("inf:settings:saved-names:get", []), system).toEqual(savedA);
        await client.close();
      }
      expect(await macOther.invoke("inf:settings:saved-names:get", [])).toEqual({
        captain: "Ana",
        firstMate: "Leo",
      });

      // Names are their own settings row, so an older client saving another setting cannot erase them.
      for (const system of ["macos", "android"]) {
        const before = storeA.getNotificationsEnabled();
        const older = await connectClient(grantA, {
          changes: [],
          system: { system },
        });
        expect(await older.invoke("inf:settings:notifications:get", [])).toBe(before);
        expect(await older.invoke("inf:settings:notifications:set", [!before])).toBe(!before);
        expect(await older.invoke("inf:settings:notifications:get", [])).toBe(!before);
        await older.close();
      }
      // A work remote stays outside the home's names record.
      const remote = await atA.join("work", "Remote Mac");
      const worker = await connectClient(remote, { system: { system: "linux" } });
      await expect(worker.invoke("inf:settings:saved-names:get", [])).rejects.toThrow(
        /answered only on/,
      );
      await expect(
        worker.invoke("inf:settings:saved-names:set", [{ captain: "Not allowed" }]),
      ).rejects.toThrow(/answered only on/);
      await worker.close();
      expect(storeA.getSavedNames()).toEqual(savedA);

      await mac.close();
      await macOther.close();
      const back = await connectClient(grantA, {
        changes: ["saved-names"],
        system: { system: "macos" },
      });
      expect(await back.invoke("inf:settings:saved-names:get", [])).toEqual(savedA);
      expect(storeB.getSavedNames()).toEqual({ captain: "Ana", firstMate: "Leo" });
      await back.close();
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  it("keeps two connected views' partial edits and one view's clear on the same home", async () => {
    const db = openInMemoryDatabase();
    try {
      const store = new SettingsStore(db);
      const at = await home({ dispatch: dispatchFor(store) });
      const grant = await at.join();
      const mac = await connectClient(grant, {
        changes: ["saved-names"],
        system: { system: "macos" },
      });
      const phone = await connectClient(grant, {
        changes: ["saved-names"],
        system: { system: "ios" },
      });
      expect(await mac.invoke("inf:settings:saved-names:set", [{ captain: "Manolo" }])).toEqual({
        captain: "Manolo",
      });

      const [fromMac, fromPhone] = await Promise.all([
        mac.invoke("inf:settings:saved-names:set", [{ crewmate: "Leonor" }]),
        phone.invoke("inf:settings:saved-names:set", [{ firstMate: "Manolito" }]),
      ]);
      expect(fromMac).toMatchObject({ crewmate: "Leonor" });
      expect(fromPhone).toMatchObject({ firstMate: "Manolito" });
      expect(store.getSavedNames()).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Leonor",
      });

      await expect(
        mac.invoke("inf:settings:saved-names:set", [{ captain: "Captain" }]),
      ).rejects.toThrow(/reserved for a role or tool/);
      expect(store.getSavedNames()).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Leonor",
      });

      const [cleared] = await Promise.all([
        phone.invoke("inf:settings:saved-names:set", [{ firstMate: null }]),
        mac.invoke("inf:settings:saved-names:set", [{ crewmate: "Lucía" }]),
      ]);
      expect(cleared).not.toHaveProperty("firstMate");
      expect(cleared).toMatchObject({ captain: "Manolo" });
      expect(store.getSavedNames()).toEqual({ captain: "Manolo", crewmate: "Lucía" });

      await mac.close();
      await phone.close();
    } finally {
      db.close();
    }
  });
});

// contributor-task-key.md: only a view that lists contributor-task-key gets a
// shared contributor's typed task key, which an older strict contributor
// schema refuses; a prior view that lists saved-names alone gets answers and
// pushes without it.
describe("contributor task key capability", () => {
  it("keeps the contributor task key for a view that lists contributor-task-key and strips it for one that lists saved-names alone", async () => {
    const thread = cardThreadSchema.parse({
      cardId: "card-saved-names",
      messages: [
        {
          id: 1,
          cardId: "card-saved-names",
          who: "crewmate",
          text: "Closed.",
          at: 1,
          contributor: {
            actor: "crewmate",
            taskId: "t-closed",
            taskKey: "APP-37",
            label: "the crewmate on APP-37",
          },
        },
      ],
    });
    const at = await home({
      dispatch: (async (channel: string) => {
        if (channel === "inf:cards:thread") return thread;
        throw new Error(`Unexpected request ${channel}`);
      }) as CoreDispatch,
    });
    const grant = await at.join();
    const older = await connectClient(grant, {
      changes: ["saved-names"],
      system: { system: "macos" },
    });
    const named = await connectClient(grant, {
      changes: ["contributor-task-key"],
      system: { system: "macos" },
    });
    const olderAnswer = (await older.invoke("inf:cards:thread", [thread.cardId])) as typeof thread;
    expect(olderAnswer.messages[0]?.contributor).toEqual({
      actor: "crewmate",
      taskId: "t-closed",
      label: "the crewmate on APP-37",
    });
    expect(await named.invoke("inf:cards:thread", [thread.cardId])).toEqual(thread);
    at.events.emit("inf:cards:thread", thread);
    const olderPush = await older.push((push) => push.channel === "inf:cards:thread");
    expect((olderPush.payload as typeof thread).messages[0]?.contributor).not.toHaveProperty(
      "taskKey",
    );
    const namedPush = await named.push((push) => push.channel === "inf:cards:thread");
    expect(namedPush.payload).toEqual(thread);
    await older.close();
    await named.close();
  });
});
