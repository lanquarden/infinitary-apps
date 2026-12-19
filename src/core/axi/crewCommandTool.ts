import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { STOPS_COMMAND } from "@shared/leftoverPrograms";
import { LOAD_COMMAND } from "@shared/loadCommand";
import { Type } from "typebox";
import { BROWSER_COMMAND } from "../browser/commandWords";
import { SECRETS_COMMAND } from "../secrets/commandWords";
import type { SessionSpec, TaskShell } from "../session/session";
import { type BoundTool, boundTool, type ToolOutput } from "../session/tools";
import { CLAUDE_SEAT_TOOL_PREFIX } from "../storage/sessionReader";
import { quoteArgument } from "./cli";
import { NotPlainCommand, type PlainCommand, shellCommands } from "./commandLine";
import {
  APP_COMMAND_TOOL_NAME,
  AXI_ADDRESS_ENV,
  AXI_KEY_ENV,
  ownTaskCommand,
  TASK_COMMAND_NAME,
  taskCommandShown,
} from "./names";

/**
 * A Claude crewmate's command tool under a Claude Code policy that runs every
 * command in the client's sandbox with no way out (docs/axi-commands.md,
 * "Under a sandbox policy"). That sandbox refuses the launcher's call to the
 * task channel on 127.0.0.1, so the crewmate is served this tool, which
 * takes the same lines and sends each command to the same channel from the
 * app's own process, as the launcher would: the same command tables, help,
 * checks and answers, one set of commands. It starts no program, and takes
 * no command that would have the app start one outside the client's
 * sandbox: a stop, a protected secret run, a load run or a page's start.
 */

/** How the tool is named to a Claude crewmate's model. */
export const CREW_COMMAND_TOOL = `${CLAUDE_SEAT_TOOL_PREFIX}${APP_COMMAND_TOOL_NAME}`;

// i18n-exempt: served to a crewmate's model in English
const SANDBOXED = "A Claude Code policy on this computer runs every command in its sandbox";

// i18n-exempt: served to a crewmate's model in English
export const CREW_COMMAND_LINE = `${SANDBOXED}, which cannot reach Infinitary: run each line of the app's commands your instructions list through ${CREW_COMMAND_TOOL}, never your shell; it takes the same lines.`;

/** The launcher's own bound on one request (`--max-time 120`). */
const REQUEST_MS = 120_000;

/** The load command's run and the requests only its wrapper makes for the run's program. */
const LOAD_WRAPPER_VERBS = new Set(["run", "claim", "receipt", "peak"]);

/**
 * Why a command would have the app start a program outside the client's
 * sandbox, which this tool never does (docs/harness-policies.md: never run a
 * refused action another way); undefined for every other command. A command
 * is read by the name the channel runs it under, so Firstmate 3000's `fm-`
 * names are refused alike.
 */
function outsideSandbox(words: readonly string[]): string | undefined {
  const [typed = "", verb] = words;
  const command = ownTaskCommand(typed);
  // i18n-exempt: served to a crewmate's model in English
  if (command === STOPS_COMMAND)
    return `${SANDBOXED}, and a stop is a command Infinitary would run outside it, so ${STOPS_COMMAND} takes nothing here.`;
  // i18n-exempt: served to a crewmate's model in English
  if (command === LOAD_COMMAND && verb !== undefined && LOAD_WRAPPER_VERBS.has(verb))
    return `${SANDBOXED}, and ${LOAD_COMMAND} ${verb} belongs to a run, whose program would start outside it, so nothing started: run the program in your shell.`;
  // i18n-exempt: served to a crewmate's model in English
  if (command === SECRETS_COMMAND && verb === "inject")
    return `${SANDBOXED}, and ${SECRETS_COMMAND} inject would start its program outside it, so nothing was asked.`;
  // The command parser takes `--start`, `-start` and `--start=<command>` alike, and none after `--`.
  const flags = words.includes("--") ? words.slice(0, words.indexOf("--")) : words;
  if (command === BROWSER_COMMAND && flags.some((word) => /^-+start(?:=|$)/.test(word)))
    // i18n-exempt: served to a crewmate's model in English
    return `${SANDBOXED}, and Infinitary would run a page's --start command outside it, so nothing opened: open the page without --start.`;
  return undefined;
}

/** The line's commands, each checked before any runs; throws when one may not. */
function planLine(line: string): PlainCommand[] {
  let commands: PlainCommand[];
  try {
    commands = shellCommands(line);
  } catch (error) {
    if (!(error instanceof NotPlainCommand)) throw error;
    // i18n-exempt: served to a crewmate's model in English
    throw new Error(
      `This line has ${error.message}, so nothing ran. It takes only the app's commands, joined by ; or &&, with long text in single quotes or as "$(cat <<'EOF' ... EOF)"; run anything else in your shell.`,
    );
  }
  // i18n-exempt: served to a crewmate's model in English
  if (commands.length === 0) throw new Error("The line is empty, so nothing ran.");
  for (const { words } of commands) {
    const [program = ""] = words;
    const refused = TASK_COMMAND_NAME.test(program)
      ? outsideSandbox(words)
      : // i18n-exempt: served to a crewmate's model in English
        `${quoteArgument(program)} is not one of the app's commands, which this tool runs by name alone; run anything else in your shell.`;
    // i18n-exempt: served to a crewmate's model in English
    if (refused)
      throw new Error(commands.length > 1 ? `${refused} Nothing on this line ran.` : refused);
  }
  return commands;
}

type Answer = { exitCode: number; stdout: string };

/** The key file's one header line, as the launcher's curl sends it. */
async function keyHeader(file: string): Promise<[string, string]> {
  const line = (await readFile(file, "utf8")).trim();
  const colon = line.indexOf(":");
  return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
}

/**
 * One command, sent as the launcher sends it (resources/axi-bin/infinitary-axi):
 * each word its own form field in order, the working copy as its folder, and
 * no shell's limit, as Claude's shell has none.
 */
async function send(
  shell: TaskShell,
  cwd: string,
  words: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Answer> {
  const [tool = "", ...argv] = words;
  const address = shell.env[AXI_ADDRESS_ENV] ?? "";
  // A revoked grant deletes its key file: the launcher's words for a shell with no channel.
  const keyed = await keyHeader(shell.env[AXI_KEY_ENV] ?? "").catch(() => undefined);
  if (!keyed || !/^127\.0\.0\.1:\d+$/.test(address))
    return {
      exitCode: 1,
      // i18n-exempt: the launcher's own words, served to a model
      stdout: `error: this shell has no channel to an Infinitary task, so ${tool} cannot reach its task\ncode: NO_CHANNEL\nhelp[1]: Run ${tool} in the shell of a task that has it, while Infinitary is open\n`,
    };
  const [header, key] = keyed;
  try {
    const body = new URLSearchParams([
      ["tool", tool],
      ["bin", tool],
      ["cwd", cwd],
      ...argv.map((arg) => ["arg", arg]),
    ]).toString();
    const raw = await new Promise<string>((resolve, reject) => {
      const sent = request(
        `http://${address}/run`,
        {
          method: "POST",
          headers: {
            [header]: key,
            "content-type": "application/x-www-form-urlencoded",
            "content-length": Buffer.byteLength(body),
          },
          signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(signal ? [signal] : [])]),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          response.on("error", reject);
        },
      );
      sent.on("error", reject);
      sent.end(body);
    });
    // The launcher reads the answer through `$(...)`, which drops its last line breaks, then
    // prints all but the exit code's line with one line break: its words, to the character.
    const answer = raw.replace(/\n+$/, "");
    const end = answer.indexOf("\n");
    const code = end < 0 ? answer : answer.slice(0, end);
    if (!/^\d{1,2}$/.test(code)) throw new Error(code);
    return { exitCode: Number(code), stdout: end < 0 ? "" : `${answer.slice(end + 1)}\n` };
  } catch (error) {
    if (signal?.aborted) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    // i18n-exempt: the launcher's own words for a channel it could not reach, served to a model
    return {
      exitCode: 1,
      stdout: `error: ${tool} could not reach Infinitary: ${reason}\ncode: NO_CHANNEL\n`,
    };
  }
}

/**
 * The line run as a shell would run it: in order, one after `&&` only when
 * the one before it exited 0, each answer under its command and verb when
 * there are several. A line whose every command failed is an error, as a
 * shell's failed call is.
 */
async function runLine(
  shell: TaskShell,
  cwd: string,
  line: string,
  signal?: AbortSignal,
): Promise<ToolOutput> {
  const plan = planLine(line);
  const answers: { name: string; answer: Answer }[] = [];
  let failed = false;
  for (const { words, after } of plan) {
    if (after === "&&" && failed) continue;
    signal?.throwIfAborted();
    const answer = await send(shell, cwd, words, signal);
    failed = answer.exitCode !== 0;
    answers.push({ name: taskCommandShown(words.slice(0, 2).join(" ")), answer });
  }
  const text =
    plan.length === 1
      ? (answers[0]?.answer.stdout ?? "")
      : [
          ...answers.map(
            ({ name, answer }) =>
              // i18n-exempt: served to a crewmate's model in English
              `[${name}${answer.exitCode === 0 ? "" : `, exit ${answer.exitCode}`}]\n${answer.stdout}`,
          ),
          // i18n-exempt: served to a crewmate's model in English
          ...(answers.length < plan.length
            ? [`${plan.length - answers.length} did not run: && waits on the one before.`]
            : []),
        ].join("\n");
  if (answers.every(({ answer }) => answer.exitCode !== 0)) throw new Error(text);
  return { text };
}

/** The command tool over the task channel `shell` names; relative paths read from `cwd`. */
export function crewCommandTool(shell: TaskShell, cwd: string): BoundTool {
  return boundTool({
    name: APP_COMMAND_TOOL_NAME,
    // i18n-exempt: the client's label for its own transcript, never shown in the app
    label: "App command",
    // i18n-exempt: served to a crewmate's model in English
    description: `Run the app's commands your instructions list, infinitary-<tool>-axi lines: one, or several joined by ; or &&. ${SANDBOXED}, which cannot reach Infinitary, so run them here and never in your shell. It is no shell: it runs no other program and has no pipes, redirections or variables. Put text in single quotes, and text that holds them in "$(cat <<'EOF' ... EOF)". A relative file path is read from your working copy.`,
    parameters: Type.Object({ command: Type.String() }),
    run: ({ command }, signal) => runLine(shell, cwd, command, signal),
  }) as unknown as BoundTool;
}

/**
 * A crewmate's spec as a client whose policy sandboxes every command serves
 * it: its tools and the command tool, and its instructions with the line
 * saying to run its commands there. A spec whose shell has no task channel
 * has no commands to carry, and stays as it is.
 */
export function sandboxedCrewSpec(spec: SessionSpec): SessionSpec {
  const shell = spec.shell;
  if (!shell?.env[AXI_ADDRESS_ENV] || !shell.env[AXI_KEY_ENV]) return spec;
  return {
    ...spec,
    tools: [...spec.tools, crewCommandTool(shell, spec.cwd)],
    instructions: {
      ...spec.instructions,
      base: `${spec.instructions.base}\n\n${CREW_COMMAND_LINE}`,
    },
  };
}
