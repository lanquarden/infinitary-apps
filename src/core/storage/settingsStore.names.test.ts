import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AppDatabase, openDatabase, openInMemoryDatabase } from "./db";
import { SettingsStore } from "./settingsStore";

/** Reads the raw JSON row an older or later build also shares. */
function stored(db: AppDatabase, key: string): unknown {
  const found = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return found === undefined ? undefined : JSON.parse(found.value);
}

function writeRaw(db: AppDatabase, key: string, value: unknown): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
}

function withStore(run: (db: AppDatabase, store: SettingsStore) => void): void {
  const db = openInMemoryDatabase();
  try {
    run(db, new SettingsStore(db));
  } finally {
    db.close();
  }
}

// docs/saved-names.md: one optional typed record
// per home in SettingsStore, persisted across restarts, partial edits and
// clears, defaults when blank, invalid saves rejected without losing values,
// independent between homes, and never erased by an older build's own writes.
describe("saved names in the settings store", () => {
  it("starts empty with local defaults and persists all four names, a partial edit and a clear across a disk reopen", () => {
    const dir = scratchDir("saved-names-persist-");
    let db: AppDatabase | null = openDatabase(dir);
    try {
      const store = new SettingsStore(db);
      expect(store.getSavedNames()).toEqual({});
      expect(stored(db, "saved-names")).toBeUndefined();

      const saved = store.setSavedNames({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Manolito",
        crewTogether: "Manolitos",
      });
      expect(saved).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Manolito",
        crewTogether: "Manolitos",
      });
      expect(store.getSavedNames()).toEqual(saved);

      // One field edited alone leaves the other three as saved.
      expect(store.setSavedNames({ crewmate: "  Leonor  " })).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Leonor",
        crewTogether: "Manolitos",
      });
      // Clearing one field returns only that role to its default; no plural is guessed.
      expect(store.setSavedNames({ crewmate: null })).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewTogether: "Manolitos",
      });
      // Close the disposable database and reopen its folder, as an app restart does.
      db.close();
      db = openDatabase(dir);
      expect(new SettingsStore(db).getSavedNames()).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewTogether: "Manolitos",
      });
    } finally {
      db?.close();
    }
  });

  it("clears every field, removes the empty row and reads defaults after a disk reopen", () => {
    const dir = scratchDir("saved-names-reset-");
    let db: AppDatabase | null = openDatabase(dir);
    try {
      const store = new SettingsStore(db);
      store.setSavedNames({ captain: "Manolo", firstMate: "Manolito", crewTogether: "Manolitos" });
      db.close();
      db = openDatabase(dir);
      expect(new SettingsStore(db).getSavedNames()).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewTogether: "Manolitos",
      });
      const reopened = new SettingsStore(db);
      expect(
        reopened.setSavedNames({
          captain: null,
          firstMate: "   ",
          crewmate: null,
          crewTogether: null,
        }),
      ).toEqual({});
      expect(stored(db, "saved-names")).toBeUndefined();
      db.close();
      db = openDatabase(dir);
      expect(new SettingsStore(db).getSavedNames()).toEqual({});
    } finally {
      db?.close();
    }
  });

  it("rejects invalid saves without losing any prior value", () => {
    withStore((db, store) => {
      const prior = { captain: "Manolo", firstMate: "Manolito", crewTogether: "Manolitos" };
      store.setSavedNames(prior);
      const rawBefore = stored(db, "saved-names");
      const attempts: { patch: Parameters<SettingsStore["setSavedNames"]>[0]; message: RegExp }[] =
        [
          {
            patch: { captain: "Manolo", firstMate: "Captain" },
            message: /reserved for a role or tool/,
          },
          { patch: { crewTogether: "bad\nname" }, message: /control characters/ },
          { patch: { captain: "a".repeat(41) }, message: /at most 40 characters/ },
          { patch: {}, message: /at least one name/ },
        ];
      for (const { patch, message } of attempts) {
        expect(() => store.setSavedNames(patch)).toThrow(message);
        expect(store.getSavedNames()).toEqual(prior);
        expect(stored(db, "saved-names")).toEqual(rawBefore);
      }
    });
  });

  it("keeps two homes independent and preserves names through an older build's other writes", () => {
    const homeA = openInMemoryDatabase();
    const homeB = openInMemoryDatabase();
    try {
      const a = new SettingsStore(homeA);
      const b = new SettingsStore(homeB);
      a.setSavedNames({ captain: "Manolo", crewTogether: "Manolitos" });
      b.setSavedNames({ captain: "Ana", firstMate: "Leo" });
      expect(a.getSavedNames()).toEqual({ captain: "Manolo", crewTogether: "Manolitos" });
      expect(b.getSavedNames()).toEqual({ captain: "Ana", firstMate: "Leo" });

      // An older build saves the look it knows: its own `appearance` row, never `saved-names`.
      const olderLook = { theme: "light", size: 100, washStrength: 40, showCrewModelNames: true };
      writeRaw(homeA, "appearance", olderLook);
      writeRaw(homeA, "wash-opacity-v2", true);
      writeRaw(homeA, "wash-default-zero-v1", true);
      writeRaw(homeA, "wash-default-forty-v1", true);
      writeRaw(homeA, "crew-labels-short-v1", true);
      expect(new SettingsStore(homeA).getSavedNames()).toEqual({
        captain: "Manolo",
        crewTogether: "Manolitos",
      });
      expect(new SettingsStore(homeA).getAppearance().theme).toBe("light");
      expect(b.getSavedNames()).toEqual({ captain: "Ana", firstMate: "Leo" });
    } finally {
      homeA.close();
      homeB.close();
    }
  });

  it("preserves an unknown field a later build saved while applying this build's patch", () => {
    withStore((db, store) => {
      writeRaw(db, "saved-names", {
        captain: "Manolo",
        futureRole: "Later",
      });
      expect(store.setSavedNames({ firstMate: "Manolito" })).toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
      });
      expect(stored(db, "saved-names")).toEqual({
        futureRole: "Later",
        captain: "Manolo",
        firstMate: "Manolito",
      });
    });
  });
});
