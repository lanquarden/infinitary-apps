import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "@core/index";
import { seedTask } from "@core/tasks/seedTask";

/** A long Spanish name that wraps the record's More row and scrolls the tab strip. */
export const SAVED_NAMES_LONG_SPANISH = "María de los Ángeles Fernández de la Vega";

const ENGLISH = { crewmate: "Manolito" };
const RENAMED = { crewmate: "Renata" };
const CLEARED = { captain: null, firstMate: null, crewmate: null, crewTogether: null };
const SPANISH_LONG = { crewmate: SAVED_NAMES_LONG_SPANISH };

/**
 * docs/saved-names.md: one started task assigned `crewmate 21` and its crewmate card, with the home's saved names set
 * to the English example, so the phone can see the live save, rename and clear on the same record and then read the
 * long Spanish name after relaunching in Spanish.
 */
export async function raiseSavedNames(core: Core) {
  await core.dispatch("inf:settings:saved-names:set", [ENGLISH]);
  const task = seedTask(core.services.tasks, {
    id: "phone-saved-names",
    title: "Show the saved names on the record",
    status: "queued",
  });
  const worktree = join(core.paths.userData, "saved-names-worktree");
  mkdirSync(worktree, { recursive: true });
  core.services.tasks.starts.dispatch(task.id, {
    workspace: { repoDir: "", worktreeDir: worktree, branch: "saved-names" },
    accountId: null,
    assignee: "crewmate 21",
  });
  core.services.tasks.turns.setActivity(task.id, "idle");
  const title = "The saved names reach the record";
  const cards = core.services.supervisor.cards;
  cards.emitCrewmateCard(
    task.id,
    {
      id: "saved-names-phone-card",
      title,
      body: "<p>The record shows the crewmate name saved on the home.</p>",
      actions: [],
    },
    "crew",
  );
  cards.closeOut({ kind: "crewmate", taskId: task.id }, "idle");
  cards.flushBroadcast();
  return {
    title,
    taskId: task.id,
    key: core.services.tasks.get(task.id)?.key ?? task.key,
    name: ENGLISH.crewmate,
    renamed: RENAMED.crewmate,
    longName: SAVED_NAMES_LONG_SPANISH,
  };
}

/** Saves a new crewmate name on the home while the phone reads the record. */
export async function renameSavedNames(core: Core) {
  return await core.dispatch("inf:settings:saved-names:set", [RENAMED]);
}

/** Clears every saved name on the home while the phone reads the record. */
export async function clearSavedNames(core: Core) {
  return await core.dispatch("inf:settings:saved-names:set", [CLEARED]);
}

/** Saves a long Spanish crewmate name before the phone relaunches in Spanish. */
export async function longSpanishSavedNames(core: Core) {
  return await core.dispatch("inf:settings:saved-names:set", [SPANISH_LONG]);
}
