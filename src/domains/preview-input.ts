import { z } from "zod";
import { invariant } from "../core/errors.js";

const side = z.number().int().min(100).max(3000);
const viewport = z.object({ width: side, height: side, dpi: z.number().int().min(120).max(640) }).strict();
const source = z.string().max(240).regex(/^[\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*$/u);
export const stepLimit = 10, variantLimit = 12;
const scenario = {
  page: source.optional(),
  device: z.enum(["phone", "tablet", "wearable", "2in1"]).optional(),
  theme: z.enum(["light", "dark"]).optional(),
  viewport: viewport.optional(),
  preview_steps: z.array(z.union([
    z.object({ op: z.literal("tap"), id: z.string().min(1).max(128) }).strict(),
    z.object({ op: z.literal("tap"), x: z.number().int().nonnegative(), y: z.number().int().nonnegative() }).strict(),
    viewport.extend({ op: z.literal("resize") }),
  ])).max(stepLimit).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
};
export const previewFields = {
  component: z.object({ source, name: z.string().max(128).regex(/^[A-Za-z_$][\w$]*$/) }).strict().optional(),
  ...scenario,
  variants: z.array(z.object({
    id: z.string().regex(/^[\w.-]{1,32}$/), product: z.string().min(1).optional(),
    module: z.string().min(1).optional(), ...scenario,
  }).strict()).min(1).max(variantLimit).optional(),
  isolate: z.boolean().optional().describe("Continue independent page variants after renderer errors. Inspect failures and complete."),
  screenshots: z.enum(["final_and_issues", "all"]).optional(),
  images: z.enum(["last", "overview", "originals"]).optional(),
  session: z.enum(["open", "continue", "refresh", "close"]).optional(),
  session_id: z.uuid().optional(),
};
export type PreviewInput = { project: string; product?: string; modules?: string[] } & z.infer<z.ZodObject<typeof previewFields>>;
export type Viewport = z.infer<typeof viewport>;
export type Steps = NonNullable<PreviewInput["preview_steps"]>;
export const initial: Viewport = { width: 540, height: 1080, dpi: 240 };

export function validateSteps(steps: Steps, size: Viewport) {
  for (const step of steps) {
    if (step.op === "tap") {
      if ("x" in step) invariant(step.x < size.width && step.y < size.height, "INVALID_INPUT", "Preview tap is outside the current viewport", { step, size });
    } else {
      invariant(step.width !== size.width || step.height !== size.height, "INVALID_INPUT", "Resize must change the viewport dimensions");
      size = step;
    }
  }
}

export function scenarios(input: PreviewInput) {
  const variants = input.variants ?? [{ id: "default" }];
  invariant(new Set(variants.map(v => v.id)).size === variants.length, "INVALID_INPUT", "Duplicate preview variant id");
  return variants.map(v => ({
    id: v.id, product: v.product ?? input.product, modules: v.module ? [v.module] : input.modules,
    device: v.device ?? input.device ?? "phone", theme: v.theme ?? input.theme ?? "light",
    viewport: v.viewport ?? input.viewport ?? initial, steps: v.preview_steps ?? input.preview_steps ?? [],
    page: v.page ?? input.page, data: v.data ?? input.data,
  }));
}

export function validatePreview(input: PreviewInput) {
  invariant(!input.isolate || input.variants && !input.component && !input.session,
    "INVALID_INPUT", "Isolation requires independent page variants without a session");
  const reuse = input.session !== undefined && input.session !== "open";
  invariant(reuse === !!input.session_id, "INVALID_INPUT", "Only continue, refresh and close require session_id");
  if (reuse) {
    const allowed = ["project", "session", "session_id"];
    if (input.session !== "close") allowed.push("product", "screenshots", "images");
    if (input.session === "continue") allowed.push("preview_steps");
    invariant(Object.entries(input).every(([k, v]) => v === undefined || allowed.includes(k)),
      "INVALID_INPUT", "Cannot change the configuration of a preview session");
    return;
  }
  invariant(!input.session || (!input.variants && !input.component), "INVALID_INPUT", "A session needs one page configuration");
  invariant(input.modules === undefined || input.modules.length === 1, "INVALID_INPUT", "Select one preview module");
  for (const item of scenarios(input)) {
    invariant(!!item.page !== !!input.component, "INVALID_INPUT", "Specify a page for every variant or one component", { variant: item.id });
    invariant(!item.modules || /^[\w-][\w.-]*(?:@[\w-][\w.-]*)?$/.test(item.modules[0]!),
      "INVALID_INPUT", "Use module or module@target for preview", { variant: item.id });
    invariant(!item.data || input.component, "INVALID_INPUT", "Preview data needs a component with an explicit previewData input");
    validateSteps(item.steps, item.viewport);
  }
}
