import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { leaveSettings } from "./handoverCards";
import { launchApp } from "./launch";
import { openRecord, openRecordMore, recordFrame } from "./rails";

// Optional task evidence export lives outside the working copy, like the host's evidence folder.
const evidence = process.env.INFINITARY_TASK_EVIDENCE_DIR;

// docs/saved-names.md: saved names appear in labels and Spanish templates
// while the stored assignee and crewmate number stay unchanged.
test("saved names label a numbered crewmate in English and Spanish", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-saved-words-");
  const worktreeDir = scratchDir("infinitary-saved-words-worktree-");
  const db = openDatabase(userDataDir);
  const tasks = new TaskService({ db, strict: true });
  const task = seedTask(tasks, {
    id: "saved-names-words-task",
    title: "Show saved names in the record",
    status: "queued",
  });
  tasks.starts.dispatch(task.id, {
    workspace: { repoDir: "", worktreeDir, branch: "saved-names-words" },
    accountId: null,
    assignee: "crewmate 21",
  });
  tasks.turns.setActivity(task.id, "idle");
  const key = tasks.get(task.id)?.key ?? task.key;
  db.close();

  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { page } = launched;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const row = page.locator('[data-setting="names"]');
    await expect(row).toBeVisible();
    const captain = row.getByRole("textbox", { name: m.settingsSavedNamesYou(), exact: true });
    const firstMate = row.getByRole("textbox", {
      name: m.settingsSavedNamesFirstMate(),
      exact: true,
    });
    const crewmate = row.getByRole("textbox", {
      name: m.settingsSavedNamesCrewmate(),
      exact: true,
    });
    const crewTogether = row.getByRole("textbox", {
      name: m.settingsSavedNamesCrewTogether(),
      exact: true,
    });
    await captain.fill("Manolo");
    await firstMate.fill("Manolito");
    await crewmate.fill("Manolito");
    await crewTogether.fill("Manolitos");
    await row.getByRole("button", { name: m.settingsSavedNamesSave(), exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.infinitary.settings.getSavedNames()))
      .toEqual({
        captain: "Manolo",
        firstMate: "Manolito",
        crewmate: "Manolito",
        crewTogether: "Manolitos",
      });
    await leaveSettings(page);

    await openRecord(page, key, task.id);
    await openRecordMore(page);
    const fact = recordFrame(page).locator('[data-record-fact="crewmate"]');
    await expect(fact).toContainText("Manolito 21");
    await expect(fact).not.toContainText("crewmate 21");
    if (evidence) await page.screenshot({ path: join(evidence, "record-en-named.png") });

    await page.evaluate(async () => {
      const appearance = await window.infinitary.settings.getAppearance();
      await window.infinitary.settings.setAppearance({ ...appearance, language: "es" });
    });
    await page.reload();
    await openRecord(page, key, task.id);
    await openRecordMore(page);
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).toContainText(
      "Manolito 21",
    );
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).not.toContainText(
      "Tripulante 21",
    );
    if (evidence) await page.screenshot({ path: join(evidence, "record-es-named.png") });

    await page.evaluate(() => window.infinitary.settings.setSavedNames({ crewmate: null }));
    await expect
      .poll(
        async () =>
          (await recordFrame(page).locator('[data-record-fact="crewmate"]').textContent()) ?? "",
      )
      .toContain("Tripulante 21");
    if (evidence) await page.screenshot({ path: join(evidence, "record-es-default.png") });
    const assignee = await page.evaluate(async (id) => {
      const board = await window.infinitary.tasks.board();
      return board.tasks.find((row) => row.id === id)?.assignee;
    }, task.id);
    expect(assignee).toBe("crewmate 21");
  } finally {
    await launched.close();
  }
});
