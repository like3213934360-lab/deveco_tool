import { z } from "zod";
import { selectorSchema } from "./selectors.js";

export const SYNC_HOLD_MS = 30000;
export const SYNC_SCROLL_MS = 38000;

export function scrollBudget(operation?: string) {
  if (operation === "scroll_find") return SYNC_SCROLL_MS;
  if (operation === "scroll_start" || operation === "scroll_end") return 22000;
  return undefined;
}

export function uiActionJob(input: { action?: string; op?: string; duration_ms?: number; timeout_ms?: number; wait?: number; request_key?: string }) {
  if (input.action !== "act") return undefined;
  const requested = input.wait !== undefined || input.request_key !== undefined;
  if (input.op === "long_click" && input.duration_ms !== undefined && (input.duration_ms > SYNC_HOLD_MS || requested)) return "ui_long_press";
  if (scrollBudget(input.op) !== undefined && ((input.timeout_ms ?? 0) > SYNC_SCROLL_MS || requested)) return "ui_scroll";
  return undefined;
}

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
  scroll_offset: z.number().int().min(0).optional().describe("scroll_find only. Edge offset in pixels."),
  duration_ms: z.number().int().min(500).max(SYNC_HOLD_MS).optional().describe("long_click only. For swipe use speed."),
  x: z.number().int().optional(), y: z.number().int().optional(), x2: z.number().int().optional(), y2: z.number().int().optional(),
  text: z.string().optional(), append: z.boolean().optional(), key: z.string().optional(), keys: z.array(z.string()).min(1).max(3).optional(),
  direction: z.enum(["up", "down", "left", "right"]).optional().describe("Container scroll: finger direction, up reveals later rows. scroll_find: search direction, down searches later rows."),
  speed: z.number().int().min(200).max(40000).optional(),
  button: z.enum(["left", "right", "middle"]).optional(), ticks: z.number().int().min(1).max(50).optional(),
  ms: z.number().int().min(0).max(10000).optional().describe("wait: fixed pause"),
  idle_ms: z.number().int().min(1, "Use idle_ms >= 1 only on op=wait. Omit on clicks.").max(10000).optional().describe("op=wait only. Excludes selector/ms. Default deadline 5000"),
  timeout_ms: z.number().int().min(1).optional().describe("selector, idle or scroll deadline"),
}).strict();

export type BatchStep = z.infer<typeof batchStepSchema>;
