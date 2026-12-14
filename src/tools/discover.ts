import { z } from "zod";
import { tool } from "../registry.js";

export const discoverTool = tool({
  name: "discover", title: "Find a HarmonyOS operation", readOnly: true, openWorld: false,
  description: "Search Chinese/English tasks for candidates and a top example. Exact tool.action returns its schema. detail=true inlines all matches' schemas. No commands run.",
  schema: z.object({
    query: z.string().trim().min(1).max(300),
    limit: z.number().int().min(1).max(8).optional(),
    detail: z.boolean().optional().describe("Inline full schemas for every match"),
  }),
  async handler(input) {
    const { discover } = await import("../domains/discovery.js");
    return discover(input.query, input.limit ?? 3, input.detail);
  },
});
