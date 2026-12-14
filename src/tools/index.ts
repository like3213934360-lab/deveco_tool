import type { ToolDef } from "../registry.js";
import { authTool, codeTool, deviceTool, diagnoseTool, doctorTool, knowledgeTool, projectTool, runTool, skillsTool } from "./core.js";
import { jobTool } from "./jobs.js";
import { uiFlowTool, uiTool } from "./ui.js";
import { emulatorTool, signTool } from "./extra.js";
import { publicSchema } from "./contracts.js";
import { discoverTool } from "./discover.js";

/** Stable tool names in both profiles. Domain modules load on demand. */
export const allTools: ToolDef[] = [
  doctorTool, projectTool, runTool, jobTool, codeTool, deviceTool, uiTool, uiFlowTool, diagnoseTool, knowledgeTool, skillsTool, authTool,
  signTool, emulatorTool, discoverTool,
] as ToolDef[];

// Materialized for both profiles by the builder from this generation's exact validator registry.
export function toolList(profile: "focused" | "full") {
  return allTools.map(tool => ({
    name: tool.name, title: tool.title, description: profile === "focused" ? tool.focused ?? tool.description : tool.description, inputSchema: publicSchema(tool, profile),
    annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: tool.openWorld ?? true },
  }));
}
