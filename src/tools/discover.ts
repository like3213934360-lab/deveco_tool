import { z } from "zod";
import { tool } from "../registry.js";

export const discoverTool = tool({
  name: "discover", title: "Find a HarmonyOS operation", readOnly: true, openWorld: false,
  description: "Search Chinese/English goals or exact tool.action (e.g. ui.perf). Top match includes valid fields, options, Skill and examples. No commands run.",
  schema: z.object({
    query: z.string().trim().min(1).max(300),
    limit: z.number().int().min(1).max(8).optional(),
    detail: z.boolean().optional().describe("Include schemas for every match"),
  }),
  async handler(input) {
    const { discover } = await import("../domains/discovery.js");
    return discover(input.query, input.limit ?? 3, input.detail);
  },
});
