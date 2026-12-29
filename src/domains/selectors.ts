import { z } from "zod";

export const flowId = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

/** Shared selector contract for tool arguments and persisted UI flows. */
export const selectorSchema = z.object({
  xpath: z.string().min(1).max(2048).optional().describe("XPath 1.0"),
  regex: z.record(z.string().regex(/^(text|description|id|key|type|bundle|window|page)$/), z.string().min(1).max(512)).optional(),
  regex_flags: z.string().max(4).optional().describe("i/m/s/u; default iu"),
  text: z.string().optional().describe("Contains"),
  state: z.enum(["present", "visible", "actionable", "covered", "on_screen"]).optional().describe("Default visible excludes fully covered nodes. on_screen also intersects the window bounds. present includes hidden tree nodes. actionable checks bounds, modal coverage and enabled state only."),
  text_match: z.enum(["contains", "exact", "prefix", "suffix"]).optional(),
  description: z.string().optional(),
  focused: z.boolean().optional(),
  scrollable: z.boolean().optional(),
  long_clickable: z.boolean().optional(),
  checkable: z.boolean().optional(),
  within: z.string().optional().describe("Ancestor id/key"),
  key: z.string().optional().describe("ArkUI .id('...')"),
  type: z.string().optional(),
  id: z.string().optional(),
  bundle: z.string().optional(),
  clickable: z.boolean().optional(),
  checked: z.boolean().optional(),
  selected: z.boolean().optional(),
  enabled: z.boolean().optional(),
  index: z.number().int().optional().describe("Zero-based; -1=last"),
}).strict().meta({ id: "Selector" }); // emitted once per tool as $defs/Selector

export type Selector = Omit<z.infer<typeof selectorSchema>, "regex"> & {
  regex?: Partial<Record<"text" | "description" | "id" | "key" | "type" | "bundle" | "window" | "page", string>>;
};
