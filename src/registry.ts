import { z } from "zod";
import { MAX_WAIT_MS, SYNC_WAIT_MS } from "./core/limits.js";

export { MAX_WAIT_MS, SYNC_WAIT_MS };

export interface ToolContext {
  signal: AbortSignal;
  fromJob?: true;
}
/** Handlers may attach one image; the server emits it as MCP image content. */
export interface ImageResult {
  _image?: { data: string; mime: string };
}
export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  title: string;
  description: string;
  schema: S;
  /** Annotations describe every action in this tool, including optional write modes. */
  readOnly?: boolean;
  /** Defaults to true; set false only when every action stays within a closed domain. */
  openWorld?: boolean;
  /**
   * Parameters each action uses (besides `action`). A call passing a parameter its action does not
   * use is rejected instead of silently ignored (a misplaced argument must never run with defaults).
   */
  params?: Record<string, string[]>;
  handler(input: z.output<S>, ctx: ToolContext): Promise<unknown>;
}

export function tool<S extends z.ZodType>(def: ToolDef<S>): ToolDef<S> {
  return def.params ? { ...def, description: `Required: action=<operation>. ${def.description}` } : def;
}

/** Shared field helpers keep descriptions consistent across tools. */
export const fields = {
  project: z.string().min(1).describe("Absolute root"),
  product: z.string().min(1).optional(),
  modules: z.array(z.string().min(1)).max(64).optional().describe("Module or name@target"),
  target: z.string().min(1).optional().describe("Device serial/name; multiple devices: ask user"),
  requestKey: z.string().min(1).max(200).optional().describe("Dedup key"),
  wait: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("ms; then job wait"),
};
