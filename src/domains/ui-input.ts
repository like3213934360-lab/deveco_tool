import { z } from "zod";
import { selectorSchema } from "./selectors.js";

export const assertSchema = z.object({
  visible: selectorSchema.optional(),
  hidden: selectorSchema.optional(),
  timeout_ms: z.number().int().min(100).max(120000).optional(),
}).strict().refine((input) => !!input.visible !== !!input.hidden, "Pass exactly one visible or hidden selector");

export const uiOpSchema = z.enum(["click", "double_click", "long_click", "input", "clear_text", "type", "swipe", "drag", "fling", "scroll", "scroll_start", "scroll_end", "scroll_find", "key",
  "mouse_click", "mouse_double_click", "mouse_long_click", "mouse_move", "mouse_scroll", "mouse_drag", "pinch", "rotate"]);
const touchSchema = z.object({ scale: z.number().optional(), degrees: z.number().optional(), radius: z.number().optional() }).strict().meta({ id: "Touch" });
export const batchStepSchema = z.object({
  op: z.enum([...uiOpSchema.options, "wait"]),
  selector: selectorSchema.optional(),
  to: selectorSchema.optional(),
  touch: touchSchema.optional(),
  scroll_offset: z.number().int().min(0).optional(),
  duration_ms: z.number().int().min(500).max(60000).optional(),
  x: z.number().int().optional(), y: z.number().int().optional(), x2: z.number().int().optional(), y2: z.number().int().optional(),
  text: z.string().optional(), append: z.boolean().optional(), key: z.string().optional(), keys: z.array(z.string()).min(1).max(3).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional(), speed: z.number().int().min(200).max(40000).optional(),
  button: z.enum(["left", "right", "middle"]).optional(), ticks: z.number().int().min(1).max(50).optional(),
  ms: z.number().int().min(0).max(10000).optional().describe("wait: fixed pause"),
  idle_ms: z.number().int().min(1).max(10000).optional().describe("wait: UITest idle threshold, excludes selector/ms. Deadline defaults to 5000"),
  timeout_ms: z.number().int().min(1).optional().describe("selector, idle or scroll deadline"),
}).strict();

export type BatchStep = z.infer<typeof batchStepSchema>;
