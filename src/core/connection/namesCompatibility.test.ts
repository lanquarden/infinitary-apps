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

// docs/saved-names.md: one home's names are
// optional device data shared with its connected desktop, iPhone, iPad and
// Android reads; two homes keep different names; an older client is sent no
// new field, cannot erase names by saving another setting, and a reconnect
// still reads them.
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

      // Desktop, iPhone and iPad (iOS system) and Android clients that list the
      // change each read the home's own names; the other home keeps its own.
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

      // An older desktop view and an older Android client save a setting they
      // know. The names record is a separate row, so neither write erases it.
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
      // A remote computer that runs work stays outside the names record: it
      // cannot read or change it, and its connection leaves the saved names whole.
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

      // Reconnecting reads the same names, and each home is still independent.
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

      // Two views set different roles on the same home; neither partial patch erases the other.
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

      // A refused save from one view leaves the same home's record untouched.
      await expect(
        mac.invoke("inf:settings:saved-names:set", [{ captain: "Captain" }]),
      ).rejects.toThrow(/reserved for a role or tool/);
      expect(store.getSavedNames()).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Leonor",
      });

      // One view clears a role while another edits a different role.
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
