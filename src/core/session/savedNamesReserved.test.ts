import { savedNameProblem } from "@shared/savedNames";
import { describe, expect, it } from "vitest";
import { APP_TOOL_COMMANDS } from "../axi/appToolRegistry";
import { SEAT_COMMAND_TOOL_NAME } from "../axi/seatCommands";
import { CREWMATE_TOOLS } from "../pi/crewmateTaskTools";
import { OPEN_CHANGE_TOOL_NAME, SHOW_MERGE_CARD_TOOL_NAME } from "../pi/forgeTools";
import { GENERATE_IMAGE_TOOL_NAME } from "../pi/generateImageTool";
import { LINT_PANEL_TOOL_NAME, PLACE_PANEL_TOOL_NAME } from "../pi/panelTools";
import { FIRSTMATE_TOOLS } from "./tools";

// docs/saved-names.md: a saved name never collides with a role or a tool
// the app serves, so every registered tool name must be refused as a name.
describe("saved names reserve every served tool name", () => {
  it("refuses every first mate, crewmate, bridged and host tool name", () => {
    const toolNames = new Set<string>([
      ...FIRSTMATE_TOOLS.map((tool) => tool.name),
      ...CREWMATE_TOOLS.map((tool) => tool.name),
      ...APP_TOOL_COMMANDS.flatMap((command) => command.verbs.map((verb) => verb.tool)),
      GENERATE_IMAGE_TOOL_NAME,
      LINT_PANEL_TOOL_NAME,
      PLACE_PANEL_TOOL_NAME,
      OPEN_CHANGE_TOOL_NAME,
      SHOW_MERGE_CARD_TOOL_NAME,
      SEAT_COMMAND_TOOL_NAME,
    ]);
    expect(toolNames.size).toBeGreaterThan(30);
    expect([...toolNames].filter((name) => savedNameProblem(name) !== "reserved").sort()).toEqual(
      [],
    );
  });
});
