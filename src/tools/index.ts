import type { ToolDef } from "../registry.js";
import { authTool, codeTool, deviceTool, diagnoseTool, doctorTool, jobTool, knowledgeTool, projectTool, runTool, skillsTool, uiFlowTool, uiTool } from "./core.js";
import { emulatorTool, hotReloadTool, signTool } from "./extra.js";
import { publicSchema } from "./contracts.js";
import { discoverTool } from "./discover.js";

/** Stable tool names in both profiles. Domain modules load on demand. */
export const allTools: ToolDef[] = [
  doctorTool, projectTool, runTool, jobTool, codeTool, deviceTool, uiTool, uiFlowTool, diagnoseTool, knowledgeTool, skillsTool, authTool,
  signTool, emulatorTool, hotReloadTool, discoverTool,
] as ToolDef[];

// Materialized for both profiles by the builder from this generation's exact validator registry.
export function toolList(profile: "focused" | "full") {
  return allTools.map(tool => ({
    name: tool.name, title: tool.title, description: tool.description, inputSchema: publicSchema(tool, profile),
    annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: tool.openWorld ?? true },
  }));
}
