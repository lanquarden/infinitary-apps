import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { storedCrewmateContributorLabel } from "../../src/core/orchestrator/cardThreads";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { SettingsStore } from "../../src/core/storage/settingsStore";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import {
  GATE_HOME_TITLE,
  gateHomeTitle,
  gateIntro,
} from "../../src/renderer/src/app/firstRunGateWords";
import { contributorWords } from "../../src/renderer/src/cards/threadWords";
import {
  contributorLabel,
  crewFirstmateLabel,
  crewOrbitLabel,
  filingVerdictLabel,
} from "../../src/shared/displayNames";
import { inLanguage } from "../../src/shared/i18n/current";
import { formatNumber } from "../../src/shared/i18n/format";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { waitForFirstmateIdle } from "./crew";
import { chooseWhereFirstMateLives } from "./firstLaunch";
import { leaveSettings } from "./handoverCards";
import { type LaunchedApp, launchApp } from "./launch";
import { intersects, resizeWindow, within } from "./layout";
import { SPAWN_PROMPT_MARKER } from "./mockProvider";
import { promptInput } from "./prompt";
import {
  expandDock,
  feedLine,
  openRecord,
  openRecordMore,
  openRowSummary,
  recordCard,
  recordFrame,
  recordTab,
  reportLine,
  restOnTaskKey,
  startedLine,
  taskKey,
  taskKeyLinks,
  taskLine,
} from "./rails";
import { showCard, shownEntry } from "./stack";
import { runFromSearch } from "./windowKeys";

// Optional task evidence export lives outside the working copy, like the host's evidence folder.
const evidence = process.env.INFINITARY_TASK_EVIDENCE_DIR;

const namesIn = (names: {
  captain?: string;
  firstMate?: string;
  crewmate?: string;
  crewTogether?: string;
}) => names;

const spanish = <T>(read: () => T): T => inLanguage("es", read);

async function setSavedNames(page: Page, names: Record<string, string | null>): Promise<void> {
  await page.evaluate((next) => window.infinitary.settings.setSavedNames(next), names);
}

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
    await expect(recordTab(page, "crewmate")).toContainText("Manolito");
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
    await expect(recordTab(page, "crewmate")).toContainText("Manolito");
    await openRecordMore(page);
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).toContainText(
      "Manolito 21",
    );
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).not.toContainText(
      "Tripulante 21",
    );
    if (evidence) await page.screenshot({ path: join(evidence, "record-es-named.png") });

    await setSavedNames(page, { crewmate: null });
    await expect(recordTab(page, "crewmate")).toContainText("Tripulante");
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

// docs/saved-names.md: Activity lines and verdicts keep the words they were
// saved with; a later rename or clearing changes only new labels. The summary
// and the record's filing verdict use the current saved name.
test("saved names keep Activity and verdict history while current labels follow the saved name", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-saved-history-");
  const worktreeDir = scratchDir("infinitary-saved-history-worktree-");
  const db = openDatabase(userDataDir);
  const settings = new SettingsStore(db);
  settings.setSavedNames(
    namesIn({
      captain: "Manolo",
      firstMate: "Manolito",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    }),
  );
  const tasks = new TaskService({ db, strict: true, names: () => settings.getSavedNames() });
  const origin = seedTask(tasks, {
    id: "history-origin",
    title: "Plan the history run",
    status: "idle",
  });
  const filed = tasks.fileFollowup({
    id: "history-task",
    originId: origin.id,
    title: "Keep the words each verdict was saved with",
    goal: "Activity keeps the author saved with each verdict.",
    why: "The labels changed after the verdicts were written.",
    prompt: "",
  }).record;
  tasks.updateFields(filed.id, { verdict: "Listo" }, "firstmate");
  settings.setSavedNames({ firstMate: "Manolo" });
  tasks.updateFields(filed.id, { verdict: "Revisado" }, "firstmate");
  settings.setSavedNames({ captain: null, firstMate: null, crewmate: null, crewTogether: null });
  tasks.updateFields(filed.id, { verdict: "Final" }, "firstmate");
  const openFiled = tasks.fileFollowup({
    id: "history-open-filed",
    originId: origin.id,
    title: "An open filing keeps its summary verdict",
    goal: "The row summary shows the filing verdict under the saved first mate name.",
    why: "The open filing waits for the captain's Start.",
    prompt: "",
  }).record;
  tasks.updateFields(openFiled.id, { verdict: "Pendiente" }, "firstmate");
  settings.setSavedNames(
    namesIn({
      captain: "Manolo",
      firstMate: "Manolo",
      crewmate: "Manolito",
      crewTogether: "Manolitos",
    }),
  );
  tasks.starts.dispatch(filed.id, {
    workspace: { repoDir: "", worktreeDir, branch: "saved-history" },
    accountId: null,
    assignee: "crewmate 21",
  });
  tasks.turns.setActivity(filed.id, "idle");
  const key = tasks.get(filed.id)?.key ?? filed.key;
  const openKey = tasks.get(openFiled.id)?.key ?? openFiled.key;
  db.close();

  const launched = await launchApp({ userDataDir, withMockProvider: true, gpuBenchmarking: true });
  try {
    const { app, page } = launched;
    await resizeWindow(app, page, { width: 1280, height: 800 });
    await expandDock(page, "activity");
    for (const line of ["Manolito: Listo", "Manolo: Revisado", "First mate: Final"]) {
      await expect(feedLine(page, line)).toBeVisible();
    }
    if (evidence) await page.screenshot({ path: join(evidence, "activity-named-history.png") });
    // The open filing's row summary names the current first mate, Manolo.
    const openLine = taskLine(page, openKey, "note").last();
    await restOnTaskKey(page, taskKeyLinks(openLine).first());
    const summary = openRowSummary(page);
    await expect(summary.locator("[data-crew-summary]")).toBeVisible();
    await expect(summary.locator('[data-task-fact="filing-verdict"]')).toHaveText("Pendiente");
    await expect(
      summary.locator("[data-task-fact-label]").filter({ hasText: "Manolo" }),
    ).toBeVisible();
    await page.mouse.move(700, 400);

    await openRecord(page, key, filed.id);
    await expect(recordTab(page, "crewmate")).toContainText("Manolito");
    await openRecordMore(page);
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).toContainText(
      "Manolito 21",
    );
    const words = recordCard(page).locator('[data-record-section="words"] > summary');
    if ((await words.count()) > 0) await words.evaluate((el) => (el as HTMLElement).click());
    await expect(recordCard(page).locator("[data-record-filed-verdict]")).toHaveText(
      filingVerdictLabel({ firstMate: "Manolo" }, "Final"),
    );

    await page.evaluate(async () => {
      const appearance = await window.infinitary.settings.getAppearance();
      await window.infinitary.settings.setAppearance({ ...appearance, language: "es" });
    });
    await page.reload();
    await expandDock(page, "activity");
    for (const line of [
      "Manolito: Listo",
      "Manolo: Revisado",
      spanish(() => m.feedFirstMateSaid({ text: "Final" })),
    ]) {
      await expect(feedLine(page, line)).toBeVisible();
    }
    await openRecord(page, key, filed.id);
    await expect(recordTab(page, "crewmate")).toContainText("Manolito");
    const wordsEs = recordCard(page).locator('[data-record-section="words"] > summary');
    if ((await wordsEs.count()) > 0) await wordsEs.evaluate((el) => (el as HTMLElement).click());
    await expect(recordCard(page).locator("[data-record-filed-verdict]")).toHaveText(
      spanish(() => filingVerdictLabel({ firstMate: "Manolo" }, "Final")),
    );
    await setSavedNames(page, {
      captain: null,
      firstMate: null,
      crewmate: null,
      crewTogether: null,
    });
    await expect(recordTab(page, "crewmate")).toContainText("Tripulante");
    const wordsDefault = recordCard(page).locator('[data-record-section="words"] > summary');
    if ((await wordsDefault.count()) > 0)
      await wordsDefault.evaluate((el) => (el as HTMLElement).click());
    await expect(recordCard(page).locator("[data-record-filed-verdict]")).toHaveText(
      spanish(() => filingVerdictLabel(undefined, "Final")),
    );
  } finally {
    await launched.close();
  }
});

// docs/saved-names.md: the first-run greeting uses the saved captain and
// first mate names live, and clearing them restores the localized defaults.
test("saved names greet the captain and introduce the first mate on the first screen", async () => {
  test.setTimeout(90_000);
  const launched = await launchApp({ userDataDir: scratchDir("infinitary-saved-gate-") });
  try {
    const { page } = launched;
    const gate = page.locator('[data-first-run-gate="open"]');
    await expect(gate).toBeVisible({ timeout: 20_000 });
    await expect(gate.locator("[data-gate-title]")).toHaveText(GATE_HOME_TITLE);
    await expect(gate.locator("[data-mac-choice]")).toHaveText(gateIntro());
    await setSavedNames(page, { captain: "Manolo", firstMate: "Manolito" });
    await expect(gate.locator("[data-gate-title]")).toHaveText(
      gateHomeTitle({ captain: "Manolo" }),
    );
    await expect(gate.locator("[data-mac-choice]")).toHaveText(
      gateIntro({ firstMate: "Manolito" }),
    );
    if (evidence) await page.screenshot({ path: join(evidence, "first-run-named.png") });
    await setSavedNames(page, { captain: null, firstMate: null });
    await expect(gate.locator("[data-gate-title]")).toHaveText(GATE_HOME_TITLE);
    await expect(gate.locator("[data-mac-choice]")).toHaveText(gateIntro());
  } finally {
    await launched.close();
  }
});

// docs/saved-names.md: a thread names its authors, its contributors (even a
// closed task's), keeps a long name within bounds, and card search keeps the
// role word as an alias while showing only the chosen label.
test("saved names label card threads, closed contributors and search aliases without crowding messages", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-saved-thread-");
  const worktreeDir = scratchDir("infinitary-saved-thread-worktree-");
  const db = openDatabase(userDataDir);
  const settings = new SettingsStore(db);
  settings.setSavedNames(
    namesIn({ captain: "Ana", firstMate: "Bruno", crewmate: "lucía", crewTogether: "Trío" }),
  );
  const tasks = new TaskService({ db, strict: true, names: () => settings.getSavedNames() });
  const threadTask = seedTask(tasks, {
    id: "saved-thread-task",
    title: "Review the chart thread",
    status: "queued",
  });
  tasks.starts.dispatch(threadTask.id, {
    workspace: { repoDir: "", worktreeDir, branch: "saved-thread" },
    accountId: null,
    assignee: "crewmate 21",
  });
  tasks.turns.setActivity(threadTask.id, "idle");
  const closed = seedTask(tasks, {
    id: "saved-closed-task",
    title: "Closed contributor task",
    status: "failed",
  });
  const cards = new CardStore(db);
  cards.upsert({
    id: "saved-thread-card",
    taskId: threadTask.id,
    title: "Show the chart on the thread",
    author: "crewmate",
    meta: "crewmate 21",
    body: "<p>The chart is ready to read.</p>",
    actions: [{ id: "ok", label: "Looks right", default: true }],
    status: "ready",
    priority: 50,
    createdAt: Date.now(),
  });
  cards.upsert({
    id: "saved-firstmate-card",
    title: "Review the saved names search",
    author: "firstmate",
    meta: "firstmate",
    body: "<p>The saved names follow the home.</p>",
    actions: [],
    status: "ready",
    priority: 40,
    createdAt: Date.now() + 1,
  });
  const threadAt = Date.now();
  cards.appendMessage({
    cardId: "saved-thread-card",
    who: "crewmate",
    text: "The chart is ready.",
    at: threadAt,
  });
  cards.appendMessage({
    cardId: "saved-thread-card",
    who: "firstmate",
    text: "Checks are clear.",
    at: threadAt + 1,
  });
  cards.appendMessage({
    cardId: "saved-thread-card",
    who: "captain",
    text: "Where is the chart?",
    at: threadAt + 2,
  });
  cards.appendMessage({
    cardId: "saved-thread-card",
    who: "crewmate",
    text: "The closed task left a note.",
    at: threadAt + 3,
    contributor: {
      actor: "crewmate",
      taskId: closed.id,
      taskKey: closed.key,
      label: storedCrewmateContributorLabel(closed.key),
    },
  });
  const closedKey = closed.key;
  db.close();

  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    await showCard(page, "Show the chart on the thread");
    const cue = shownEntry(page).locator("[data-thread-cue]");
    if ((await cue.count()) > 0) await cue.click();
    const thread = shownEntry(page).locator("[data-thread-messages]");
    await expect(thread.locator('[data-thread-message="captain"]')).toBeVisible();
    await expect(thread.locator('[data-thread-message="captain"] [data-thread-who]')).toHaveText(
      "Ana",
    );
    await expect(
      thread.locator('[data-thread-message="crewmate"] [data-thread-who]').first(),
    ).toHaveText("lucía");
    await expect(thread.locator('[data-thread-message="firstmate"] [data-thread-who]')).toHaveText(
      "Bruno",
    );
    const contributor = thread.locator("[data-thread-contributor]");
    await expect(contributor).toContainText("lucía");
    await expect(contributor).toContainText(closedKey);
    await expect(contributor).not.toContainText(storedCrewmateContributorLabel(closed.key));

    // Search keeps the localized role word as an alias, and shows the saved label.
    await runFromSearch(app, page, "cards.go-to");
    const picker = page.getByRole("dialog", { name: "Search open cards", exact: true });
    const field = picker.getByRole("combobox");
    await expect(picker).toBeVisible();
    await field.fill("first mate");
    const firstmateRow = picker.getByRole("option", { name: /Review the saved names search/ });
    await expect(firstmateRow).toBeVisible();
    await expect(firstmateRow).toContainText("Bruno");
    await expect(firstmateRow).not.toContainText("First mate");
    await field.fill("bruno");
    await expect(firstmateRow).toBeVisible();
    await field.fill("crewmate");
    await expect(
      picker.getByRole("option", { name: /Show the chart on the thread/ }),
    ).toBeVisible();
    await field.fill("lucía");
    await expect(
      picker.getByRole("option", { name: /Show the chart on the thread/ }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);

    // A 40-character wide-script name stays bounded in the author column and cue.
    const longName = "船员".repeat(20);
    await setSavedNames(page, { crewmate: longName });
    const crewRow = thread.locator('[data-thread-message="crewmate"]').first();
    await expect(crewRow.locator("[data-thread-who]")).toHaveText(longName);
    const who = crewRow.locator("[data-thread-who]");
    const message = crewRow.locator("span").filter({ hasText: "The chart is ready." }).first();
    await expect(who).toHaveAttribute("title", longName);
    const rowBox = await crewRow.boundingBox();
    const whoBox = await who.boundingBox();
    const messageBox = await message.boundingBox();
    if (!rowBox || !whoBox || !messageBox) throw new Error("The thread row is not drawn");
    expect(within(whoBox, rowBox)).toEqual([]);
    expect(within(messageBox, rowBox)).toEqual([]);
    expect(intersects(whoBox, messageBox)).toBe(false);
    if (evidence) await page.screenshot({ path: join(evidence, "thread-long-name.png") });

    const collapse = shownEntry(page).getByRole("button", { name: "Collapse thread" });
    if ((await collapse.count()) > 0) await collapse.click();
    const collapsed = shownEntry(page).locator("[data-thread-cue]");
    await expect(collapsed).toHaveAttribute("aria-label", new RegExp(longName));
    const cueWho = collapsed.locator("[data-thread-cue-who]");
    await expect(cueWho).toHaveText(longName);
    await expect(cueWho).toHaveAttribute("title", longName);
    const cueBox = await collapsed.boundingBox();
    const cueWhoBox = await cueWho.boundingBox();
    const cueSaidBox = await collapsed.locator("[data-thread-cue-said]").boundingBox();
    if (!cueBox || !cueWhoBox || !cueSaidBox) throw new Error("The collapsed cue is not drawn");
    expect(within(cueWhoBox, cueBox)).toEqual([]);
    expect(within(cueSaidBox, cueBox)).toEqual([]);
    expect(intersects(cueWhoBox, cueSaidBox)).toBe(false);

    // In Spanish the closed task's contributor keeps its saved name and key,
    // worded in Spanish rather than the stored English phrase.
    await page.evaluate(async () => {
      const appearance = await window.infinitary.settings.getAppearance();
      await window.infinitary.settings.setAppearance({ ...appearance, language: "es" });
    });
    await page.reload();
    await showCard(page, "Show the chart on the thread");
    const cueEs = shownEntry(page).locator("[data-thread-cue]");
    if ((await cueEs.count()) > 0) await cueEs.click();
    const threadEs = shownEntry(page).locator("[data-thread-messages]");
    const expectedContributor = spanish(() =>
      contributorWords({
        host: false,
        label: contributorLabel(
          { crewmate: longName },
          { actor: "crewmate", taskId: closed.id },
          closedKey,
        ),
      }),
    );
    await expect(threadEs.locator("[data-thread-contributor]")).toHaveText(expectedContributor);
    await expect(threadEs.locator("[data-thread-contributor]")).toContainText(longName);
    await expect(threadEs.locator("[data-thread-contributor]")).toContainText(closedKey);
    await expect(threadEs.locator("[data-thread-contributor]")).not.toContainText(
      storedCrewmateContributorLabel(closedKey),
    );
    await expect(
      threadEs.locator('[data-thread-message="crewmate"] [data-thread-who]').first(),
    ).toHaveText(longName);
  } finally {
    await launched.close();
  }
});

// docs/saved-names.md: the crew orbit and the first mate's ring follow saved
// names live, keeping the counts and state they had.
test("saved names refresh the crew orbit and first mate labels live with their counts", async () => {
  test.setTimeout(120_000);
  const launched = await launchApp({
    userDataDir: scratchDir("infinitary-saved-orbit-"),
    withMockProvider: true,
  });
  try {
    const { page } = launched;
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await waitForFirstmateIdle(page);
    const input = promptInput(page);
    await input.click();
    await input.fill(`${SPAWN_PROMPT_MARKER} keep the saved names on the orbit`);
    await input.press("Enter");
    const key = await taskKey(page, "keep the saved names on the orbit");
    await expect(startedLine(page, key)).toBeVisible({ timeout: 30_000 });
    await expect(reportLine(page, key)).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => page.evaluate(() => window.infinitary.crew.counts()))
      .toMatchObject({ working: 0, idle: 1 });

    const near = page.locator('canvas[data-crew-layer="near"]');
    const firstmate = page.locator(
      '[data-character-frame] canvas[role="img"]:not([data-crew-layer])',
    );
    await expect(near).toHaveAttribute("aria-label", "Crew - 0 working, 1 idle");
    await expect(firstmate).toHaveAttribute("aria-label", /^First mate - /);

    await setSavedNames(page, { crewTogether: "Manolitos", firstMate: "Timonel" });
    await expect(near).toHaveAttribute(
      "aria-label",
      crewOrbitLabel(
        { crewTogether: "Manolitos" },
        { working: formatNumber(0), idle: formatNumber(1) },
      ),
    );
    await expect(firstmate).toHaveAttribute(
      "aria-label",
      crewFirstmateLabel({ firstMate: "Timonel" }, "idle"),
    );
    if (evidence) await page.screenshot({ path: join(evidence, "crew-orbit-named.png") });

    // A second change with no new task or activity still redraws both labels.
    await setSavedNames(page, { crewTogether: "Los Manolitos", firstMate: "Patrón" });
    await expect(near).toHaveAttribute(
      "aria-label",
      crewOrbitLabel(
        { crewTogether: "Los Manolitos" },
        { working: formatNumber(0), idle: formatNumber(1) },
      ),
    );
    await expect(firstmate).toHaveAttribute(
      "aria-label",
      crewFirstmateLabel({ firstMate: "Patrón" }, "idle"),
    );

    await setSavedNames(page, { crewTogether: null, firstMate: null });
    await expect(near).toHaveAttribute("aria-label", "Crew - 0 working, 1 idle");
    await expect(firstmate).toHaveAttribute("aria-label", /^First mate - /);
  } finally {
    await launched.close();
  }
});

// docs/saved-names.md: a connected window refreshes its saved names on reconnect,
// so a rename saved while it was out of reach reaches its labels without a reload.
test("a connected window catches up saved names after the home missed a rename", async () => {
  test.setTimeout(180_000);
  const homeDir = scratchDir("infinitary-saved-reconnect-home-");
  const worktreeDir = scratchDir("infinitary-saved-reconnect-worktree-");
  {
    const db = openDatabase(homeDir);
    const settings = new SettingsStore(db);
    settings.setSavedNames({ crewmate: "Manolito" });
    const tasks = new TaskService({ db, strict: true, names: () => settings.getSavedNames() });
    const task = seedTask(tasks, {
      id: "saved-reconnect-task",
      title: "Catch up saved names after reconnect",
      status: "queued",
    });
    tasks.starts.dispatch(task.id, {
      workspace: { repoDir: "", worktreeDir, branch: "saved-reconnect" },
      accountId: null,
      assignee: "crewmate 21",
    });
    tasks.turns.setActivity(task.id, "idle");
    db.close();
  }
  const homeEnv = { INFINITARY_DEVICE_NAME: "MacBook Pro" };
  const viewEnv = { INFINITARY_DEVICE_NAME: "MacBook Air" };
  let home: LaunchedApp = await launchApp({ userDataDir: homeDir, env: homeEnv });
  let view: LaunchedApp | undefined;
  try {
    const key = await home.page.evaluate(async () => {
      const board = await window.infinitary.tasks.board();
      return board.tasks.find((row) => row.id === "saved-reconnect-task")?.key ?? "";
    });
    if (!key) throw new Error("The seeded task is missing from the home board");
    const invite = await home.page.evaluate(() =>
      window.infinitary.devices.invite({ kind: "mac" }),
    );
    view = await launchApp({ env: viewEnv });
    const page = view.page;
    await expect(page.locator('[data-first-run-gate="open"]')).toBeVisible({ timeout: 20_000 });
    await chooseWhereFirstMateLives(page, "running");
    await page.locator("[data-join-chip]").click();
    await page.getByLabel("The link from your other computer").fill(invite.link);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Control it from here" }).click();
    const top = page.locator("[data-remote-control]");
    await expect(top).toHaveAttribute("data-remote-control", "in-reach", { timeout: 30_000 });
    await expect(top).toHaveAttribute("data-freshness", "live", { timeout: 30_000 });

    await openRecord(page, key, "saved-reconnect-task");
    await expect(recordTab(page, "crewmate")).toContainText("Manolito");
    await openRecordMore(page);
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).toContainText(
      "Manolito 21",
    );

    // The home goes away; the rename is saved there while this window cannot hear it.
    await home.close();
    await expect(top).toHaveAttribute("data-remote-control", "closed", { timeout: 30_000 });
    const db = openDatabase(homeDir);
    try {
      new SettingsStore(db).setSavedNames({ crewmate: "Renata" });
    } finally {
      db.close();
    }
    home = await launchApp({ userDataDir: homeDir, env: homeEnv });
    await expect(top).toHaveAttribute("data-remote-control", "in-reach", { timeout: 30_000 });
    await expect(top).toHaveAttribute("data-freshness", "live", { timeout: 30_000 });
    await expect(recordTab(page, "crewmate")).toContainText("Renata");
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).toContainText(
      "Renata 21",
    );
    await expect(recordFrame(page).locator('[data-record-fact="crewmate"]')).not.toContainText(
      "Manolito",
    );
    if (evidence) await page.screenshot({ path: join(evidence, "reconnect-renata.png") });
  } finally {
    await view?.close();
    await home.close();
  }
});
