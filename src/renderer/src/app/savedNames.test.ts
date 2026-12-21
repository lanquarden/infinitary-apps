import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The renderer follows the home's saved names from boot and reconnect
 * (docs/saved-names.md): a read that started before a newer push must not
 * put the older words back on screen.
 */
function fakeWindow(getSavedNames: () => Promise<Record<string, string>>) {
  (globalThis as unknown as { window: unknown }).window = {
    infinitary: { settings: { getSavedNames, onSavedNames: () => () => {} } },
  };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.resetModules();
});

describe("the renderer's saved names", () => {
  it("keeps a newer push when an older read answers after it", async () => {
    let resolve: (names: Record<string, string>) => void = () => {};
    const pending = new Promise<Record<string, string>>((done) => {
      resolve = done;
    });
    fakeWindow(() => pending);
    const store = await import("./savedNames");
    const refreshing = store.refreshSavedNames();
    store.applySavedNames({ crewmate: "Manolito" });
    resolve({ crewmate: "old" });
    await refreshing;
    expect(store.savedNamesNow().crewmate).toBe("Manolito");
  });

  it("applies a read that starts after the push and replaces the words", async () => {
    let answer = { crewmate: "Manolito" };
    fakeWindow(async () => answer);
    const store = await import("./savedNames");
    store.applySavedNames({ crewmate: "first" });
    await store.refreshSavedNames();
    expect(store.savedNamesNow().crewmate).toBe("Manolito");
    answer = { crewmate: "Manolitos" };
    await store.refreshSavedNames();
    expect(store.savedNamesNow().crewmate).toBe("Manolitos");
  });
});
