import type { SavedNames } from "@shared/savedNames";
import { useSyncExternalStore } from "react";

/**
 * The home's saved names as the window labels with them (docs/saved-names.md):
 * read once at boot and followed on every push, so every surface words its
 * role labels in the current names without a reload. Names are display
 * labels; the saved record and history keep what they stored.
 */
let current: SavedNames = {};
const listeners = new Set<() => void>();

function sameNames(a: SavedNames, b: SavedNames): boolean {
  return (
    a.captain === b.captain &&
    a.firstMate === b.firstMate &&
    a.crewmate === b.crewmate &&
    a.crewTogether === b.crewTogether
  );
}

export function applySavedNames(next: SavedNames): void {
  if (sameNames(current, next)) return;
  current = next;
  for (const listener of listeners) listener();
}

export function savedNamesNow(): SavedNames {
  return current;
}

export function subscribeSavedNames(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSavedNames(): SavedNames {
  return useSyncExternalStore(subscribeSavedNames, savedNamesNow, savedNamesNow);
}

let started = false;

/** Follow the home's names from the window's boot; calling twice is harmless. */
export function startSavedNames(): void {
  if (started) return;
  started = true;
  window.infinitary.settings.onSavedNames(applySavedNames);
  void window.infinitary.settings
    .getSavedNames()
    .then(applySavedNames)
    .catch(() => {});
}
