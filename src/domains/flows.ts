import { completedStep, nextStep, sending, task } from "./ui-task.js";
import { prepareDriver, shouldWarmDriver, withAgentSession } from "./ui-agent.js";
import type { BatchStep } from "./ui-input.js";
import { stepAction, type ExecutedStep } from "./uibatch.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "../mcp.js";
import { matchesBundle, validateSelector } from "./ui-query.js";
import { focusedWindow, usable } from "./ui-visibility.js";
import { flowId, selectorSchema } from "./selectors.js";
import { flowDir } from "../core/config.js";
import { kvDelete, kvGet, kvSet } from "../core/db.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { validNavigation } from "./flow-safety.js";
import { flowProject, safeFlowDir, flowSnapshot, commitFlow } from "./flow-storage.js";
import { deviceScreen, launch } from "./device.js";
import { acceptAgreements, automaticActions, automaticResult, act, center, describe, destinationObserved, dumpTree, listWindows, select, selectorEvidence, resolveActionTargets, singleKey, waitFor, type Action, type ActionObservation, type Selector, type UiNode } from "./ui.js";

const percent = z.number().min(0).max(100);
const pct = z.strictObject({ xPercent: percent, yPercent: percent });
const timeoutMs = z.number().int().min(0).max(3600000).optional();
const velocity = z.number().int().min(200).max(40000).optional();
const directions = ["left", "right", "up", "down"] as const;
const variableRef = /^\$\{(\w+)\}$/;
const condition = z.strictObject({ visible: selectorSchema.optional(), hidden: selectorSchema.optional(), timeoutMs })
  .refine(v => !!v.visible !== !!v.hidden, "Specify one visible or hidden selector");
const stepSchema = z.strictObject({
  expect: condition.optional(),
  id: z.string().min(1),
  fragile: z.boolean().optional(),
  scope: z.strictObject({ display_id: z.literal(0), window_type: z.enum(["app", "root"]), ability_name: z.string().regex(/^[\w.$-]+$/).optional() }).optional(),
  action: z.enum(["tap", "doubleTap", "longTap", "input", "clearText", "focusInput", "key", "swipe", "drag", "fling", "dircFling",
    "waitVisible", "waitHidden", "assertVisible", "assertHidden"]),
  timeoutMs,
  durationMs: z.number().int().min(500).max(60000).optional(),
  selector: selectorSchema.optional(),
  endSelector: selectorSchema.optional(),
  alternates: z.array(selectorSchema).optional(),
  point: pct.optional(),
  value: z.string().optional(),
  append: z.boolean().optional(),
  velocity,
  key: z.string().refine(key => singleKey(key) !== undefined, "Unknown key").optional(),
  gesture: z.strictObject({ fromXPercent: percent, fromYPercent: percent, toXPercent: percent, toYPercent: percent, velocity }).optional(),
  direction: z.number().int().min(0).max(3).optional(),
});
const navigationHash = z.string().regex(/^[a-f0-9]{64}$/);
const flowSchema = z.strictObject({
  version: z.literal(2),
  navigation: z.strictObject({ anchors: z.array(navigationHash).min(1).max(30), destination: navigationHash }).optional(),
  id: z.string().regex(flowId),
  name: z.string(),
  app: z.strictObject({ bundleName: z.string().min(1), module: z.string().min(1), ability: z.string().min(1) }),
  start: z.strictObject({ mode: z.enum(["restart", "attach"]) }),
  variables: z.record(z.string(), z.strictObject({ required: z.boolean().default(true), secret: z.boolean().default(true) })).default({}),
  requires: z.array(condition).min(1).max(20).optional(),
  steps: z.array(stepSchema).max(200),
  assert: z.strictObject({ visible: selectorSchema.optional(), hidden: selectorSchema.optional(), timeoutMs, alternates: z.array(selectorSchema).optional() }).optional(),
}).superRefine((flow, ctx) => {
  if (new Set(flow.steps.map(step => step.id)).size !== flow.steps.length)
    ctx.addIssue({ code: "custom", path: ["steps"], message: "step IDs must be unique" });
  if (flow.assert?.hidden && flow.assert.alternates)
    ctx.addIssue({ code: "custom", path: ["assert"], message: "absence cannot be repaired with another selector" });
  for (const [i, step] of flow.steps.entries()) {
    const invalid = (message: string) => ctx.addIssue({ code: "custom", path: ["steps", i], message });
    if (step.scope?.window_type === "root" && (!step.selector || step.gesture))
      invalid("a root window requires a selector; screen coordinates are not window-relative");
    if (step.scope && [step.selector, step.endSelector, ...step.alternates ?? [], step.expect?.visible, step.expect?.hidden]
      .some(selector => selector?.bundle && selector.bundle !== flow.app.bundleName)) invalid("scoped steps cannot target another app");
    if (step.expect && /^(wait|assert)/.test(step.action)) invalid("expect is for actions only");
    if (step.action === "key" && !step.key) invalid("key is required");
    if (step.append !== undefined && step.action !== "input") invalid("append is for input only");
    const gesture = ["swipe", "drag", "fling"].includes(step.action);
    if (step.selector && step.point) invalid("choose either selector or point");
    if (step.alternates && (!step.selector || step.action.endsWith("Hidden"))) invalid("alternates require a positive selector");
    if (step.action !== "key" && step.key !== undefined) invalid("key is for key events only");
    if (step.action !== "longTap" && step.durationMs !== undefined) invalid("durationMs requires longTap");
    if (step.action !== "dircFling" && step.direction !== undefined) invalid("direction requires dircFling");
    if (step.gesture || step.endSelector) {
      if (!gesture || step.gesture && step.endSelector && step.selector) invalid("invalid or duplicate gesture endpoints");
    }
    if (step.velocity !== undefined && (step.gesture || !gesture && step.action !== "dircFling")) invalid("invalid gesture velocity");
    if (step.selector && ["key", "focusInput"].includes(step.action)) invalid("action does not use a selector");
    if (step.point && !["tap", "doubleTap", "longTap", "input", "clearText"].includes(step.action)) invalid("action does not use a point");
    if (step.value !== undefined && !["input", "focusInput"].includes(step.action)) invalid("value is for input only");
    if (step.action === "dircFling" && step.direction === undefined) invalid("direction is required");
    if (["tap", "doubleTap", "longTap", "input"].includes(step.action) && !step.selector && !step.point) invalid("selector or point is required");
    if (/^(wait|assert)/.test(step.action) && !step.selector) invalid("selector is required");
    if (gesture && !step.gesture && !(step.selector && step.endSelector)) invalid("both gesture endpoints are required");
    if (step.action === "input" || step.action === "focusInput") {
      if (step.value === undefined) invalid("value is required");
      const name = step.value?.match(variableRef)?.[1];
      if (name && !Object.hasOwn(flow.variables, name)) invalid("unknown input variable");
    }
  }
  if (flow.assert && !!flow.assert.visible === !!flow.assert.hidden)
    ctx.addIssue({ code: "custom", path: ["assert"], message: "specify visible or hidden" });
});
export type Flow = z.infer<typeof flowSchema>;
type Step = Flow["steps"][number];

/** A referenced value must exist even when the declaration alone calls it optional. */
export function requireFlowVariables(flow: Flow, values: Record<string, string> = {}) {
  const missing = variableNames(flow).filter(name => !Object.hasOwn(values, name));
  const unknown = Object.keys(values).filter(key => !Object.hasOwn(flow.variables, key));
  invariant(!missing.length && !unknown.length, "INVALID_INPUT",
    `Flow ${flow.id} variables do not match its inputs`, { missing, unknown, variables: Object.keys(flow.variables) });
}

// A missing project can still own a draft. Never create directories during a lookup.
function existingFlowDir(project: string) {
  return fs.existsSync(project) ? safeFlowDir(project) : flowDir(project);
}
function flowFile(project: string, id: string) {
  invariant(flowId.test(id), "INVALID_INPUT", "Flow id must be lowercase letters, digits, - or _");
  return path.join(existingFlowDir(project), `${id}.json`);
}
export function selectorSlots(flow: Flow) {
  return [
    ...(flow.requires ?? []).map((g, i) => ({ step: "requires." + i, selectors: [g.visible, g.hidden] })),
    ...flow.steps.map(s => ({ step: s.id, selectors: [s.selector, s.endSelector, ...s.alternates ?? [], s.expect?.visible, s.expect?.hidden] })),
    { step: "assert", selectors: [flow.assert?.visible, flow.assert?.hidden, ...flow.assert?.alternates ?? []] },
  ];
}

function* rawSelectors(raw: Record<string, unknown>) {
  if (!Array.isArray(raw.steps)) return;
  const guards = Array.isArray(raw.requires) ? raw.requires : [];
  for (const slot of [...guards, ...raw.steps, ...raw.steps.filter(isRecord).map(step => step.expect), raw.assert]) {
    if (!isRecord(slot)) continue;
    for (const s of [slot.selector, slot.endSelector, slot.visible, slot.hidden, ...Array.isArray(slot.alternates) ? slot.alternates : []])
      if (isRecord(s)) yield s;
  }
}

// Only the historical v2 exact boolean is accepted during ordinary replay.
function normalizeTextSelectors(raw: unknown) {
  let converted = 0;
  if (!isRecord(raw) || raw.version !== 2) return converted;
  for (const s of rawSelectors(raw)) {
    if (typeof s.exact !== "boolean" || typeof s.text !== "string" || "text_match" in s) continue;
    s.text_match = s.exact ? "exact" : "contains";
    delete s.exact;
    converted++;
  }
  return converted;
}

export function validateFlow(raw: unknown, id: string) {
  const flow = flowSchema.parse(raw);
  invariant(flow.id === id, "FLOW_INVALID", "File name must match the flow id");
  invariant(!flow.navigation || validNavigation(flow), "FLOW_INVALID", "Invalid navigation constraints or control evidence");
  for (const { selectors } of selectorSlots(flow)) for (const s of selectors) if (s) validateSelector(s);
  return flow;
}

// Old recorder selectors included three defaults. clickableOnly=false applied no
// filter; limit=20 capped displayed examples, never the match count. Translate
// only the complete positive form with matching display and root window evidence.
function recordedSelectors(raw: Record<string, unknown>, steps: unknown[], fields: Map<string, string>) {
  if (!steps.length || !isRecord(raw.app) || !steps.every(step => isRecord(step) && step.action === "tap" &&
      isRecord(step.scope) && step.scope.window_type === "root" && step.scope.display_id === 0)) return;
  const bundle = raw.app.bundleName;
  function translate(s: unknown, scoped: boolean) {
    if (!isRecord(s) || s.bundle_name !== bundle || !s.text || !s.textMode || s.onScreenOnly !== true ||
        s.clickableOnly !== false || s.limit !== 20 || "state" in s || "clickable" in s ||
        (scoped ? s.displayId !== "0" && s.displayId !== 0 : "displayId" in s)) return;
    if (scoped) {
      delete s.displayId;
      fields.set("displayId", "scope.display_id");
    }
    delete s.limit;
    delete s.clickableOnly;
    delete s.onScreenOnly;
    s.state = "on_screen";
    fields.set("limit", "result_preview_only");
    fields.set("clickableOnly", "unrestricted");
    fields.set("onScreenOnly", "state:on_screen");
  }
  for (const step of steps) if (isRecord(step)) translate(step.selector, true);
  if (isRecord(raw.assert)) translate(raw.assert.visible, false);
}

// Keep the private candidate separate. Offline checks return only the value-free proposal.
export function proposeMigration(raw: unknown, id: string) {
  if (!isRecord(raw) || (raw.version !== 1 && raw.version !== 2) ||
      !Array.isArray(raw.steps) || raw.steps.length > 200) return;
  const from = raw.version;
  const fields = new Map<string, string>();
  const review = new Set<string>();
  if (from === 2) recordedSelectors(raw, raw.steps, fields);
  raw.version = 2;
  for (const s of rawSelectors(raw)) {
    for (const [old, key] of Object.entries({ textMode: "text_match", exact: "text_match", node_id: "id", bundle_name: "bundle", clickableOnly: "clickable" })) {
      if (!(old in s)) continue;
      if (key in s || key === "text_match" && typeof s.text !== "string" ||
          old === "textMode" && s[old] !== "contains" && s[old] !== "exact" ||
          old === "exact" && typeof s[old] !== "boolean" || old === "clickableOnly" && s[old] !== true) {
        review.add(old);
        continue;
      }
      s[key] = old === "exact" ? (s[old] ? "exact" : "contains") : s[old];
      delete s[old];
      fields.set(old, key);
    }
    for (const key of ["displayId", "onScreenOnly", "limit"]) if (key in s) review.add(key);
  }
  if (from === 2 && !fields.size && !review.size) return;
  let candidate: Flow | undefined;
  try { candidate = validateFlow(raw, id); }
  catch (e) {
    if (!(e instanceof z.ZodError || e instanceof ToolError)) throw e;
  }
  return { candidate, proposal: {
    from, to: 2, fields: Object.fromEntries(fields), review: [...review], schema_valid_after_changes: !!candidate,
    written: false, next: candidate ? "Use ui_flow migrate(project,id) for an offline safety review. No execution or write."
      : "Cannot safely translate all constraints. Review the flagged fields or re-record the flow from its intended start screen.",
  } };
}

function loadFlow(project: string, id: string, preview = false) {
  const file = flowFile(project, id);
  let raw: unknown;
  try {
    const snapshot = flowSnapshot(path.dirname(file), id);
    invariant(snapshot, "NOT_FOUND", "Flow " + id + " not found", { file });
    raw = JSON.parse(snapshot.source);
    const converted = normalizeTextSelectors(raw);
    const flow = validateFlow(raw, id);
    return { flow, converted, sha256: snapshot.sha256 };
  } catch (error) {
    if (error instanceof ToolError && error.code === "NOT_FOUND") throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ToolError("NOT_FOUND", `Flow ${id} not found`, { file });
    // A hand-edited or truncated file: say which one and what to do, not a raw parser message.
    const detail = error instanceof z.ZodError ? z.prettifyError(error) : error instanceof SyntaxError ? "Invalid JSON" : (error as Error).message;
    throw new ToolError("FLOW_INVALID", `Flow ${id} cannot be read: ${detail.slice(0, 300)}`, { file, ...(preview && { migration: proposeMigration(raw, id)?.proposal }) },
      "Fix the reported JSON or field. Flow selectors use the ui schema, including text_match, id, bundle and clickable. You can also record a new flow.");
  }
}
export function readFlow(project: string, id: string): Flow {
  return loadFlow(project, id).flow;
}

/** Pin the inspected flow to the job. Never silently replay a newer file after a long build. */
export function prepareReplay(project: string, id: string, variables: Record<string, string> | undefined,
  app?: Flow["app"], expected?: string, testBundle?: string) {
  const { flow, sha256 } = loadFlow(project, id);
  invariant(!expected || sha256 === expected, "CONFLICT", "Flow changed after submission. Inspect the current flow before continuing.");
  invariant(!app || flow.app.bundleName === app.bundleName && flow.app.module === app.module && flow.app.ability === app.ability,
    "CONFLICT", "Flow app does not match the selected deployment entry", { flow: flow.app, selected: app });
  if (testBundle) {
    invariant(flow.app.bundleName === testBundle, "CONFLICT", "Flow belongs to another test app");
    invariant(flow.assert, "INVALID_INPUT", "A test replay requires a saved final assertion");
  }
  if (app || testBundle) requireAppSelectors(flow);
  requireFlowVariables(flow, variables);
  return sha256;
}

function requireAppSelectors(flow: Flow) {
  for (const { selectors, step } of selectorSlots(flow)) for (const s of selectors)
    invariant(!s || matchesBundle(s, flow.app.bundleName), "CONFLICT", "Smart flow selector belongs to a different app", { step });
}

export function deleteFlow(project: string, id: string) {
  const dir = safeFlowDir(project);
  const original = loadFlow(project, id);
  invariant(safeFlowDir(project) === dir && flowSnapshot(dir, id)?.sha256 === original.sha256,
    "CONFLICT", "Flow changed before deletion", { id });
  fs.unlinkSync(path.join(dir, id + ".json"));
  return { deleted: id };
}

function variableNames(flow: Flow) {
  const used = new Set(flow.steps.map(step => step.value?.match(variableRef)?.[1]));
  return Object.entries(flow.variables).filter(([name, spec]) => spec.required || used.has(name)).map(([name]) => name);
}

async function scopeMatches(target: string, bundle: string, step: Step, nodes: UiNode[] | undefined, signal: AbortSignal) {
  if (!step.scope) return true;
  const scope = step.scope;
  const front = focusedWindow(nodes);
  if (!nodes || front?.bundle !== bundle || !front.window) return false;
  const attribute = (node: UiNode, key: string) => {
    for (let n: UiNode | undefined = node; n; n = n.parent === null ? undefined : nodes[n.parent]) {
      if (n.attributes?.[key] != null) return String(n.attributes[key]);
    }
  };
  const root = scope.window_type === "root";
  const sameDisplay = (node: UiNode) => attribute(node, "displayId") === String(scope.display_id);
  for (const selector of [step.selector, step.endSelector]) {
    if (selector && select(nodes, selector, true).some(n => n.window !== front.window || n.bundle !== bundle ||
        root && !sameDisplay(n) || !/^(wait|assert)/.test(step.action) && !usable(n))) return false;
  }
  if (root) {
    // A UITest root is a tree node, not the WindowManager application class.
    const roots = nodes.filter(n => n.type === "root" && n.depth <= 1 && n.bundle === bundle && n.rect &&
      n.visible !== false && n.focused !== false && sameDisplay(n) &&
      (!scope.ability_name || attribute(n, "abilityName") === scope.ability_name));
    return roots.length === 1 && roots[0]!.window === front.window;
  }
  const windows = (await listWindows(target, true, signal)).filter(w => w.focused && w.visible && w.display === scope.display_id);
  const win = windows[0];
  if (windows.length !== 1 || !win || String(win.id) !== front.window || win.type <= 0 || win.type >= 2000) return false;
  if (!scope.ability_name) return true;
  const { appControl } = await import("./device-controls.js");
  const foreground = await appControl(target, { operation: "foreground" }, signal);
  const active = "applications" in foreground && foreground.applications?.filter(a => a.bundle === bundle);
  return !!active && active.length === 1 && active[0]!.ability === scope.ability_name;
}

export async function checkFlows(project: string, options: { id?: string; target?: string; limit?: number; offset?: number; variables?: Record<string, string> }, signal: AbortSignal) {
  invariant(options.id || !options.target && !options.variables, "INVALID_INPUT", "Live checks and variable checks need a single saved flow id");
  const dir = existingFlowDir(project);
  const ids = options.id ? [options.id] : fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith(".json")).map(f => f.name.slice(0, -5)).sort() : [];
  const results = [];
  const limit = options.limit ?? 100, offset = options.offset ?? 0;
  invariant(!options.id || !offset, "INVALID_INPUT", "offset applies to a directory of flows, not a single id");
  for (const id of ids.slice(offset, offset + limit)) {
    signal.throwIfAborted();
    let loaded;
    try { loaded = loadFlow(project, id, true); }
    catch (error) {
      if (!(error instanceof ToolError && ["FLOW_INVALID", "INVALID_INPUT"].includes(error.code))) throw error;
      results.push({ id, valid: false, error: errorResult(error) });
      continue;
    }
    const { flow, converted } = loaded;
    const warnings = [];
    for (const { step, selectors } of selectorSlots(flow)) {
      if (selectors.some(s => s?.index !== undefined || s?.xpath && /\[\s*(?:\d+\s*\]|last\s*\(|position\s*\()/.test(s.xpath)))
        warnings.push({ step, code: "POSITIONAL_SELECTOR" });
    }
    for (const step of flow.steps) if (step.point || step.gesture || step.fragile) warnings.push({ step: step.id, code: "COORDINATE_OR_FRAGILE" });
    if (!flow.assert) warnings.push({ code: "NO_FINAL_ASSERTION" });
    const required = variableNames(flow);
    const missing = required.filter(name => !Object.hasOwn(options.variables ?? {}, name));
    const unknown = Object.keys(options.variables ?? {}).filter(name => !Object.hasOwn(flow.variables, name));
    let current;
    if (options.target) {
      const tree = await dumpTree(options.target, signal, flow.navigation ? {} : { bundle: flow.app.bundleName });
      const step = flow.steps[0], first = step?.selector;
      const front = focusedWindow(tree), bundle = flow.app.bundleName;
      const foreground = !!front && front.bundle === bundle;
      const matched = first && select(tree, { bundle, ...first });
      const requires = flow.requires?.map(g => {
        const selector = (g.visible ?? g.hidden)!;
        return foreground && matchesBundle(selector, bundle) && (select(tree, { ...selector, bundle }).length > 0) === !!g.visible;
      });
      const scopeVerified = !step || await scopeMatches(options.target, bundle, step, tree, signal);
      const destination = flow.assert && destinationObserved(tree, flow.assert, bundle);
      let navigationVerified;
      if (flow.navigation) {
        try {
          (await import("./flow-learning.js")).verifyNavigation(flow, tree, destination ? undefined : 0);
          navigationVerified = true;
        } catch (error) {
          if (!(error instanceof ToolError && error.code === "FLOW_PRECONDITION_FAILED")) throw error;
          navigationVerified = false;
        }
      }
      const ready = foreground && scopeVerified && navigationVerified !== false && !missing.length && !unknown.length && !requires?.includes(false) &&
        (!destination || flow.steps.every(s => /^(wait|assert)/.test(s.action))) &&
        (step ? !!first && matchesBundle(first, bundle) && !!matched && (step.action.endsWith("Hidden") ? matched.length === 0 :
          matched.length === 1 && matched[0]!.window === front.window && (/^(wait|assert)/.test(step.action) || usable(matched[0]!))) : !!destination);
      current = { scope: "current screen before any restart", matches: matched?.length,
        covered: first && select(tree, { ...first, state: "covered" }).length, evidence: first && selectorEvidence(tree, first),
        foreground, requires, ready, destination_satisfied: destination && navigationVerified !== false,
        navigation_verified: navigationVerified, ...(step?.scope && { scope_verified: scopeVerified }) };
    }
    results.push({ id, valid: true, start: flow.start.mode, steps: flow.steps.length, required, missing, unknown,
      converted_exact: converted, requires: flow.requires?.length ?? 0, warnings, current });
  }
  const next = offset + results.length;
  return { total: ids.length, checked: results.length, offset, truncated: next < ids.length,
    ...(next < ids.length && { next_offset: next }), invalid: results.filter(r => !r.valid).length,
    scope: "Syntax, selectors and declared inputs. No actions, restart or file writes. Check data prerequisites separately.", flows: results };
}

export async function writeFlow(project: string, flow: Flow, options: { createOnly?: boolean; signal?: AbortSignal } = {}) {
  const checked = validateFlow(flow, flow.id);
  if (!options.createOnly) fs.mkdirSync(project, { recursive: true });
  const dir = safeFlowDir(project);
  const original = options.createOnly ? undefined : flowSnapshot(dir, flow.id);
  await commitFlow(dir, flow.id, JSON.stringify(checked, null, 2) + "\n", options.signal, original);
}
interface FlowSummary {
  id: string; name?: string; bundle?: string; steps?: number; variables?: string[]; has_assert?: boolean;
  start?: Flow["start"]["mode"]; actions?: string[]; invalid?: string;
  match?: { score: number; fields: string[] };
}

/** Keep filenames, camelCase IDs and Chinese labels searchable without sending the UI tree to a model. */
function terms(value: string, query = false) {
  const parts = value.normalize("NFKC").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const out = new Set<string>();
  for (const [word] of parts.matchAll(/[\p{Script=Han}]+|[a-z0-9]+|[\p{L}\p{N}]+/gu)) {
    if (/^\p{Script=Han}/u.test(word) && word.length > 2) {
      for (let i = 1; i < word.length; i++) out.add(word.slice(i - 1, i + 1));
    } else out.add(word);
  }
  if (query && out.size > 1) {
    const specific = [...out].filter(t => !["我的", "页面", "进入", "打开", "导航", "流程"].includes(t));
    if (specific.length) return new Set(specific);
  }
  return out;
}

function rankFlow(flow: Flow, tokens: Set<string>, query: string) {
  const label = (s?: Selector) => [s?.key, s?.text, s?.description, s?.id, s?.within].filter(Boolean).join(" ");
  // Never index entered values, variable names or draft content.
  const groups = [
    ["id", flow.id, 5], ["name", flow.name, 4],
    ["assert", [label(flow.assert?.visible), label(flow.assert?.hidden), ...(flow.assert?.alternates ?? []).map(label)].join(" "), 3],
    ["steps", flow.steps.map(s => [s.id, s.action, label(s.selector), label(s.endSelector), ...(s.alternates ?? []).map(label)].join(" ")).join(" "), 1],
  ] as const;
  const fields: string[] = [];
  let score = 0;
  for (const [field, value, weight] of groups) {
    const found = terms(value);
    let hits = 0;
    for (const token of tokens) if (found.has(token)) hits++;
    if (hits || value.toLowerCase().includes(query)) {
      fields.push(field);
      score += hits * weight + (value.toLowerCase().includes(query) ? weight * 4 : 0);
    }
  }
  if (query === flow.id || query === flow.name.toLowerCase()) score += 100;
  return { score, fields };
}

export function matchFlows(project: string, query?: string, limit?: number, bundle?: string, offset = 0) {
  const dir = existingFlowDir(project);
  const flows: FlowSummary[] = [];
  const tokens = query ? terms(query, true) : undefined;
  const invalid: string[] = [];
  if (fs.existsSync(dir)) for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith(".json")) continue;
    const id = item.name.slice(0, -5);
    let flow: Flow;
    try {
      flow = readFlow(project, id);
    } catch (error) {
      invalid.push(id);
      if (!query) flows.push({ id, invalid: (error as Error).message.slice(0, 200) });
      continue;
    }
    if (bundle && flow.app.bundleName !== bundle) continue;
    const match = tokens && rankFlow(flow, tokens, query!.toLowerCase());
    if (match && !match.score) continue;
    flows.push({ id, name: flow.name, bundle: flow.app.bundleName, steps: flow.steps.length,
      variables: Object.keys(flow.variables), has_assert: !!(flow.assert?.visible || flow.assert?.hidden),
      start: flow.start.mode, actions: [...new Set(flow.steps.map(step => step.action))], match });
  }
  flows.sort((a, b) => (tokens ? b.match!.score - a.match!.score : 0) || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
  const next = offset + (limit ?? (query ? 5 : flows.length));
  return { flows: flows.slice(offset, next), total: flows.length, offset, truncated: next < flows.length,
    ...(next < flows.length && { next_offset: next }),
    ...(invalid.length && { invalid_count: invalid.length, invalid_ids: invalid.slice(0, 10) }),
    ...(tokens && { scope: "static candidates only" }),
    next: !flows.length && !invalid.length
      ? "No match. Inspect the current page. For repeated pure navigation use smart=auto with stable key steps, assert.visible and learn_flow. Explicit save_flow is for launch paths only."
      : [
        invalid.length && "Invalid files: use ui_flow check(project,id) offline. Omit target and repair. Preview ui_flow migrate offline. Never replay invalid files.",
        flows.some(flow => !flow.invalid) && "Valid candidates: ui_flow show(project,id) only. Review writes and restart/attach. Use check(project,id) before replay. Add target to check initial selectors. Omit smart, wait and repair on check.",
      ].filter(Boolean).join(" ") };
}

/* --------------------------------- recording --------------------------------- */

const identity = z.object({ project: z.string().min(1), target: z.string().min(1), flow: z.object({ id: z.string().regex(flowId) }) });
const draftSchema = identity.extend({ flow: flowSchema, started: z.number().int().nonnegative().max(8640000000000000) }).strict();
type Draft = z.infer<typeof draftSchema>;

function newFlow(id: string, name: string, app: Flow["app"]): Flow {
  return { version: 2, id, name, app, start: { mode: "restart" }, variables: {}, steps: [] };
}

/** Discard needs ownership only. Never use an unvalidated draft for recording or display. */
function parseDraft(raw: string, target: string) {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ToolError("FLOW_INVALID", "Cannot read the saved recording", { target }); }
  const owner = identity.safeParse(value);
  invariant(owner.success && owner.data.target === target, "FLOW_INVALID", "Invalid recording identity", { target });
  const { project, flow } = owner.data;
  return {
    project, flow,
    read() {
      const parsed = draftSchema.safeParse(value);
      invariant(parsed.success, "FLOW_INVALID", "Invalid or outdated recording", { target, project },
        "Check the recording project and target. Discard the draft explicitly before recording again.");
      return parsed.data;
    },
  };
}

async function draft(target: string) {
  const raw = await kvGet(`recording:${target}`);
  return raw === undefined ? undefined : parseDraft(raw, target).read();
}

async function projectDrafts(project: string) {
  const { kvEntries } = await import("../core/db.js");
  const prefix = "recording:", owner = flowProject(project);
  return (await kvEntries(prefix)).map(r => parseDraft(r.value, r.key.slice(prefix.length)))
    .filter(d => flowProject(d.project) === owner).map(d => d.read());
}
export async function listDrafts(project: string) {
  return (await projectDrafts(project)).map(d => ({ id: d.flow.id, name: d.flow.name, target: d.target,
    steps: d.flow.steps.length, started: new Date(d.started).toISOString(), status: "draft" as const }));
}
export async function showFlow(project: string, id: string) {
  if (fs.existsSync(flowFile(project, id))) return readFlow(project, id);
  const matches = (await projectDrafts(project)).filter(d => d.flow.id === id);
  invariant(matches.length, "NOT_FOUND", `Flow ${id} not found`, undefined, "Use ui_flow list for available flows and drafts");
  invariant(matches.length === 1, "CONFLICT", "More than one target has this flow draft", { targets: matches.map(d => d.target) });
  const { flow, target } = matches[0]!;
  return { ...flow, status: "draft", target, next: "ui_flow stop with final assert, or discard=true" };
}

export async function requireNewFlow(project: string, id: string, target?: string) {
  project = flowProject(project);
  const file = flowFile(project, id);
  invariant(!(await listDrafts(project)).some(d => d.id === id && d.target !== target) && !fs.lstatSync(file, { throwIfNoEntry: false }),
    "CONFLICT", "Flow ID already belongs to a file or recording. Inspect it or choose a different ID.", { id });
  return project;
}

export async function startRecording(project: string, target: string, id: string, name: string, app: Flow["app"]) {
  const open = await draft(target);
  // Drafts survive server restarts: say whose it is, so a forgotten one can be dealt with.
  invariant(!open, "CONFLICT", `A recording is already active on ${target}`,
    open ? { flow: open.flow.id, project: open.project, steps: open.flow.steps.length, started: new Date(open.started).toISOString() } : undefined,
    "Finish it with ui_flow action=stop (project of that recording, with an assert) or drop it with discard=true");
  project = await requireNewFlow(project, id);
  const flow = newFlow(id, name, app);
  await kvSet(`recording:${target}`, JSON.stringify({ project, target, flow, started: Date.now() } satisfies Draft));
  return { recording: id, target, note: "Perform steps with ui act (selector-based actions are recorded). Finish with ui_flow action=stop and an assert." };
}

const recordable = {
  click: "tap", double_click: "doubleTap", long_click: "longTap", clear_text: "clearText",
  input: "input", type: "focusInput", key: "key", swipe: "swipe", drag: "drag", fling: "fling",
  scroll: "dircFling", wait: "waitVisible",
} as const satisfies Partial<Record<BatchStep["op"], Step["action"]>>;

/** Check the whole request before the first gesture. A recorded flow must reproduce every step. */
export async function prepareRecording(target: string, steps: Pick<BatchStep, "op" | "keys" | "selector">[], save: boolean, scoped = false) {
  const current = await draft(target);
  if (!current && !save) return;
  invariant(!current || !save, "CONFLICT", "Finish the active recording before saving or learning another flow", { action_sent: false });
  invariant(!scoped, "INVALID_INPUT", "Window IDs and snapshot references cannot be recorded");
  invariant(!current || current.flow.steps.length + steps.length <= 200, "INVALID_INPUT", "Recording exceeds 200 steps");
  for (const [index, step] of steps.entries()) {
    invariant(Object.hasOwn(recordable, step.op) && !step.keys && (step.op !== "wait" || step.selector),
      "INVALID_INPUT", "This step cannot be replayed. Use a selector for a wait and a single key for a key event", { index, op: step.op });
  }
  return current;
}

/** Input text never goes to disk, including in a draft. */
export function makeStep(flow: Flow, action: ExecutedStep["action"], selector: Selector | undefined, screen: { w: number; h: number } | undefined, timeoutMs = 10000): Step | undefined {
  // Window IDs are assigned by the device and can change across launches.
  if (action.window !== undefined || !screen && !selector && recordsCoordinates(action)) return undefined;
  if (!Object.hasOwn(recordable, action.action)) return;
  const step: Step = { id: `s${flow.steps.length + 1}`, action: recordable[action.action as keyof typeof recordable], timeoutMs };
  const pctOf = (x: number, y: number) => screen ? { xPercent: +(x * 100 / screen.w).toFixed(2), yPercent: +(y * 100 / screen.h).toFixed(2) } : undefined;
  switch (action.action) {
    case "long_click":
      if (action.durationMs !== undefined) step.durationMs = action.durationMs;
      break;
    case "clear_text":
      if (!selector && action.x !== undefined && (!screen || action.y === undefined)) return undefined;
      break;
    case "input": case "type": {
      if (action.action === "input" && action.append) step.append = true;
      const variable = `input${Object.keys(flow.variables).length + 1}`;
      flow.variables[variable] = { required: true, secret: true };
      step.value = `\${${variable}}`;
      break;
    }
    case "key": step.key = action.key; break;
    case "swipe": case "drag": case "fling":
      if (action.to) step.endSelector = selectorSchema.parse(action.to);
      if (selector && action.to) step.velocity = action.speed;
      else if (screen) step.gesture = { fromXPercent: +(action.x * 100 / screen.w).toFixed(2), fromYPercent: +(action.y * 100 / screen.h).toFixed(2), toXPercent: +(action.x2 * 100 / screen.w).toFixed(2), toYPercent: +(action.y2 * 100 / screen.h).toFixed(2), velocity: action.speed };
      else return undefined;
      break;
    case "scroll":
      step.direction = directions.indexOf(action.direction);
      step.velocity = action.speed;
      break;
    case "wait": if (!selector) return undefined;
  }
  if (selector) step.selector = selectorSchema.parse(selector);
  else if ("x" in action && action.x !== undefined && action.y !== undefined && ["tap", "doubleTap", "longTap", "input", "clearText"].includes(step.action)) step.point = pctOf(action.x, action.y);
  return step;
}

export function recordsCoordinates(action: ExecutedStep["action"], selector?: Selector) {
  if (action.window !== undefined || !("x" in action) || action.x === undefined) return false;
  return (action.action === "swipe" || action.action === "drag" || action.action === "fling") && !(selector && action.to) ||
    !selector && ["click", "double_click", "long_click", "input", "clear_text"].includes(action.action);
}

function appendActions(flow: Flow, executed: ExecutedStep[], screen?: { w: number; h: number }) {
  for (const { action, selector, timeoutMs } of executed) {
    const step = makeStep(flow, action, selector, screen, timeoutMs);
    invariant(step, "FLOW_INVALID", "Action cannot be represented in the flow", { action: action.action });
    flow.steps.push(step);
  }
}

export async function recordActions(current: Draft | undefined, executed: ExecutedStep[], readScreen: () => Promise<{ w: number; h: number } | undefined>) {
  if (!current || !executed.length) return;
  const { project, target, flow, started } = current;
  const screen = executed.some(e => recordsCoordinates(e.action, e.selector)) ? await readScreen() : undefined;
  appendActions(flow, executed, screen);
  await kvSet("recording:" + target, JSON.stringify({ project, target, flow, started } satisfies Draft));
  return { recorded_step: flow.steps.at(-1)!.id };
}

type FinalAssertion = { visible?: Selector; hidden?: Selector; timeout_ms?: number };
async function finishFlow(project: string, flow: Flow, assertion: FinalAssertion, signal?: AbortSignal) {
  flow.assert = { visible: assertion.visible, hidden: assertion.hidden, timeoutMs: assertion.timeout_ms ?? 5000 };
  await writeFlow(project, flow, { createOnly: true, signal });
  return { saved: flow.id, steps: flow.steps.length, variables: Object.keys(flow.variables), file: flowFile(project, flow.id) };
}

export async function saveExecutedFlow(project: string, id: string, name: string, app: Flow["app"], executed: ExecutedStep[],
  assertion: FinalAssertion, screen: { w: number; h: number } | undefined, signal?: AbortSignal) {
  flowFile(project, id);
  invariant(executed.length, "INVALID_INPUT", "Recording has no steps");
  const flow = newFlow(id, name, app);
  appendActions(flow, executed, screen);
  const owner = await requireNewFlow(project, id);
  return finishFlow(owner, flow, assertion, signal);
}

export async function stopRecording(target: string, options: { project: string; assert?: FinalAssertion; discard?: boolean }, signal?: AbortSignal) {
  const raw = await kvGet(`recording:${target}`);
  invariant(raw !== undefined, "NOT_FOUND", `No active recording on ${target}`);
  const current = parseDraft(raw, target);
  invariant(options.project && flowProject(options.project) === flowProject(current.project), "INVALID_INPUT",
    `The recording on ${target} belongs to ${current.project}`,
    { flow: current.flow.id, project: current.project }, "Pass the project of the recording to save or discard it");
  if (options.discard) {
    await kvDelete(`recording:${target}`);
    return { discarded: current.flow.id };
  }
  invariant(options.assert && (options.assert.visible || options.assert.hidden), "INVALID_INPUT", "A final assert (visible or hidden selector) is required to save a flow",
    undefined, "The assert proves the flow reached its goal, e.g. {visible:{text:'订单已提交'}}");
  const { flow } = current.read();
  invariant(flow.steps.length > 0, "INVALID_INPUT", "Recording has no steps");
  const owner = await requireNewFlow(current.project, flow.id, target);
  const selector = (options.assert.visible ?? options.assert.hidden)!;
  const verdict = await waitFor(target, selector, options.assert.visible ? "visible" : "hidden", options.assert.timeout_ms ?? 5000, signal);
  invariant(verdict.passed, "ASSERTION_FAILED", "Final assert failed on the current screen; the flow was not saved", { matches: verdict.matches, evidence: verdict.evidence },
    "Reach the goal state first, or fix the assert selector");
  invariant(flowProject(current.project) === owner, "CONFLICT", "Recording project changed before saving");
  const saved = await finishFlow(owner, flow, options.assert, signal);
  await kvDelete(`recording:${target}`);
  return saved;
}

/* ---------------------------------- replay ---------------------------------- */

/** Promote only the match selected from the original observation, after an explicit repair. */
function promote(selector: Selector, alternates: Selector[], index: number) {
  const [selected] = alternates.splice(index - 1, 1);
  alternates.unshift(selector);
  return selected!;
}

export async function replayFlow(project: string, id: string, target: string, variables: Record<string, string>, options: { manualSetup?: boolean; repair?: boolean; snapshot?: boolean; screen?: { w: number; h: number }; attach?: boolean; expectedHash?: string }, signal: AbortSignal, log: (m: string) => void) {
  const { flow, sha256: original, converted } = loadFlow(project, id);
  invariant(!options.expectedHash || options.expectedHash === original, "CONFLICT", "Flow changed after submission. No flow input sent.");
  return withAgentSession(target, async session => {
    const accepted: { text: string; kind: string }[] = [];
    const current = task();
    if (current) {
      invariant(!current.resumeHash || current.resumeHash === original, "CONFLICT", "Flow changed since interruption");
      if (options.attach) requireAppSelectors(flow);
      current.flowBundle = flow.app.bundleName;
      current.flowHash = original;
      current.recordedPoints = flow.steps.some(s => !s.selector && !!s.point || !!s.gesture && (!s.selector || !s.endSelector));
    }
    const navigation = flow.navigation ? (await import("./flow-learning.js")).verifyNavigation : undefined;
    invariant(!navigation || !current?.input.grant, "CONFLICT", "Learned navigation cannot grant permissions", { action_sent: false });
    const frame: ActionObservation = { manualSetup: navigation ? true : options.manualSetup, captureAfter: !!current };
    // Standalone flows can intentionally cross apps. Unqualified selectors and
    // recorded coordinates always belong to the original app.
    const scoped = (s: Selector): Selector => (current || navigation) && !s.bundle ? { ...s, bundle: flow.app.bundleName } : s;
    const wait = async (selector: Selector, state: "visible" | "hidden", timeout: number, alternates?: Selector[]) => {
      if (current) current.flowBundle = scoped(selector).bundle;
      const verdict = await waitFor(target, selector, state, timeout, signal,
        { autoAccept: true, foregroundBundle: current?.flowBundle ?? (navigation ? flow.app.bundleName : undefined), observation: frame, alternates: options.repair ? alternates : undefined });
      accepted.push(...automaticActions(verdict));
      return verdict;
    };
    requireFlowVariables(flow, variables);
    const restart = flow.start.mode === "restart" && !options.attach && !current?.resumeHash;
    if (current) current.readOnly = !restart && flow.steps.slice(current.resumeAt)
      .every(step => ["waitVisible", "assertVisible", "waitHidden", "assertHidden"].includes(step.action));
    const checklist = current && "test_id" in current.input && current.input.test_id;
    const checkStart = (already: boolean) => {
      if (checklist && already) throw new ToolError("EVIDENCE_MISSING", "The destination already held before the checklist action",
        { already_satisfied: true, action_sent: current?.dispatchTime !== undefined },
        "Use an independent ui test_step to check the current page. Do not repeat input to obtain evidence.");
    };
    // A restart also checks the outgoing window and waits for the new app.
    if (current && shouldWarmDriver(target, flow.steps.length - current.resumeAt + Number(restart))) {
      // A completed destination must not require starting a control driver. After
      // potentially slow setup recheck in the normal preflight immediately before launch.
      if (checklist && restart && flow.assert)
        checkStart(destinationObserved(await dumpTree(target, signal), flow.assert, flow.app.bundleName));
      await prepareDriver(session, current.signal);
    }
    let screen = options.screen;
    if (!screen && flow.steps.some(s => (!s.selector && s.point) || (s.gesture && (!s.selector || !s.endSelector)))) {
      const { screen: size } = await deviceScreen(target, signal);
      screen = { w: size.width, h: size.height };
    }
    let captureAfter = 0;
    // attach: the app was just (re)launched by the caller (run then_flow), so do not restart it again.
    if (restart) {
      if (current) {
        nextStep(-1);
        const preflight = await acceptAgreements(target, signal);
        current.before = preflight.nodes;
        if (checklist && flow.assert) checkStart(destinationObserved(preflight.nodes, flow.assert, flow.app.bundleName));
        accepted.push(...preflight.accepted);
      }
      await sending(target);
      await launch(target, flow.app.bundleName, flow.app.ability, flow.app.module, current?.signal ?? signal, { restart: true });
      if (current) current.stage = "acknowledged";
      // Startup indicators can still fade after the UI tree is idle. Credit time spent replaying.
      if (options.snapshot) captureAfter = performance.now() + 2500;
    }
    (await import("./repeat.js")).breakPath(target);
    if (restart || options.attach && (current || flow.start.mode === "restart")) {
      const visible = await wait({ bundle: flow.app.bundleName }, "visible", 10000);
      invariant(visible.passed, "UI_NOT_FOUND", "Flow app did not appear", { bundle: flow.app.bundleName });
    }
    if (navigation && !current?.resumeAt) {
      const first = frame.nodes ??= await dumpTree(target, signal);
      if (select(first, flow.requires![1]!.hidden!).length) {
        navigation(flow, first);
        throw new ToolError("FLOW_PRECONDITION_FAILED", "Learned destination already visible. Do not repeat input.",
          { already_satisfied: true, action_sent: false });
      }
    }
    const check = async (g: z.infer<typeof condition>) => wait((g.visible ?? g.hidden)!, g.visible ? "visible" : "hidden", g.timeoutMs ?? 5000);
    for (const [index, guard] of (current?.resumeAt ? [] : flow.requires ?? []).entries()) {
      const verdict = await check(guard);
      invariant(verdict.passed, "FLOW_PRECONDITION_FAILED", "Flow prerequisite not satisfied before the first step",
        { index, steps_sent: 0, matches: verdict.matches, evidence: verdict.evidence }, "Check the current screen and data prerequisites before replaying");
    }
    let repaired = false;
    let origin = current?.flowOrigin;
    const hasActions = flow.steps.some(step => !/^(wait|assert)/.test(step.action));
    if (checklist && hasActions && flow.assert && !origin) {
      frame.nodes ??= await dumpTree(target, signal);
      checkStart(destinationObserved(frame.nodes, flow.assert, flow.app.bundleName));
    }
    const checkScope = async (step: Step) => {
      if (!step.scope) return;
      frame.nodes ??= await dumpTree(target, signal);
      invariant(await scopeMatches(target, flow.app.bundleName, step, frame.nodes, signal), "FLOW_PRECONDITION_FAILED",
        "The focused app window, display or ability does not match the saved scope", { step: step.id, action_sent: false });
    };
    const results: { step: string; ok: boolean; detail?: unknown }[] = [];
    const point = (p: { xPercent: number; yPercent: number }) => {
      invariant(screen, "UI_SCREEN_UNKNOWN", "Screen size unknown for percentage point");
      return { x: Math.round((p.xPercent * screen.w) / 100), y: Math.round((p.yPercent * screen.h) / 100) };
    };
    for (const [position, step] of flow.steps.entries()) {
      if (position < (current?.resumeAt ?? 0)) continue;
      nextStep(position);
      signal.throwIfAborted();
      const timeout = step.timeoutMs ?? 10000;
      let dispatched = false;
      try {
        if (["waitVisible", "assertVisible", "waitHidden", "assertHidden"].includes(step.action)) {
          invariant(step.selector, "FLOW_INVALID", `${step.id} needs a selector`);
          const verdict = await wait(step.selector, /Visible/.test(step.action) ? "visible" : "hidden", timeout, step.alternates);
          if (verdict.alternate) {
            step.selector = promote(step.selector, step.alternates!, verdict.alternate);
            repaired = true;
          }
          invariant(verdict.passed, "ASSERTION_FAILED", `${step.id} ${step.action} failed`, { matches: verdict.matches, evidence: verdict.evidence });
          await checkScope(step);
          navigation?.(flow, frame.nodes!, position);
          completedStep(frame.nodes, true);
          results.push({ step: step.id, ok: true });
          continue;
        }
        let xy: { x: number; y: number } | undefined, end: { x: number; y: number } | undefined;
        const endSelector = step.endSelector;
        if (step.selector || endSelector) {
          // Previous assertions and waits may have observed a different screen using the same key.
          if (navigation) delete frame.nodes;
          const candidates = step.selector ? [step.selector, ...(options.repair ? step.alternates ?? [] : [])].map(scoped) : [];
          const { hit, index, end: destination } = await resolveActionTargets(target, frame, accepted, candidates, endSelector && scoped(endSelector), timeout, signal);
          if (hit) xy = center(hit);
          if (destination) end = center(destination);
          if (step.selector && index > 0) {
            step.selector = promote(step.selector, step.alternates!, index);
            repaired = true;
          }
        } else if (step.point) xy = point(step.point);
        const selector = step.selector && scoped(step.selector);
        const value = step.value?.replace(variableRef, (_, name: string) => variables[name]!);
        const g = step.gesture;
        const gesture = (action: "swipe" | "drag" | "fling"): Action => {
          const from = xy ?? (g ? point({ xPercent: g.fromXPercent, yPercent: g.fromYPercent }) : undefined);
          const to = end ?? (g ? point({ xPercent: g.toXPercent, yPercent: g.toYPercent }) : undefined);
          invariant(from && to, "FLOW_INVALID", `${step.id} needs both gesture endpoints`);
          return { action, ...from, x2: to.x, y2: to.y, speed: g ? g.velocity : step.velocity };
        };
        const map: Record<string, () => Action> = {
          tap: () => ({ action: "click", ...xy! }),
          doubleTap: () => ({ action: "double_click", ...xy! }),
          longTap: () => ({ action: "long_click", ...xy!, durationMs: step.durationMs }),
          input: () => stepAction({ op: "input", text: value, append: step.append, selector }, xy),
          clearText: () => stepAction({ op: "clear_text", selector }, xy),
          focusInput: () => stepAction({ op: "type", text: value }),
          key: () => ({ action: "key", key: step.key! }),
          swipe: () => gesture("swipe"),
          drag: () => gesture("drag"),
          fling: () => gesture("fling"),
          dircFling: () => ({ action: "scroll", direction: directions[step.direction!]!, speed: step.velocity, ...(selector && { selector }) }),
        };
        const build = map[step.action];
        invariant(build, "FLOW_UNSUPPORTED", `${step.id}: action ${step.action} is not supported by this version`);
        if (current) {
          current.flowBundle = selector?.bundle ?? flow.app.bundleName;
          const expect = step.expect ?? (position === flow.steps.length - 1 ? flow.assert : undefined);
          if (expect) current.expect = expect.visible ? { visible: scoped(expect.visible) } : { hidden: scoped(expect.hidden!) };
          if (!step.selector || step.gesture && !step.endSelector) {
            current.recordedBundle = flow.app.bundleName;
            const preflight = await acceptAgreements(target, signal, frame.nodes);
            frame.nodes = preflight.nodes;
            accepted.push(...preflight.accepted);
          }
        }
        await checkScope(step);
        if (!origin && flow.assert) {
          const before = frame.nodes ??= await dumpTree(target, signal);
          // Keep only booleans across handoffs; check the alternate actually selected on repair.
          origin = [flow.assert.visible ?? flow.assert.hidden!, ...flow.assert.alternates ?? []]
            .map(selector => !!select(before, scoped(selector)).length === !!flow.assert!.visible);
          checkStart(!!origin[0]);
          if (current) current.flowOrigin = origin;
        }
        navigation?.(flow, frame.nodes!, position);
        const performed = await act(target, build(), signal, false, frame);
        dispatched = true;
        accepted.push(...automaticActions(performed));
        if (step.expect) {
          const verdict = await check(step.expect);
          invariant(verdict.passed, "ASSERTION_FAILED", "The action completed but its expected UI state was not observed",
            { action_completed: true, matches: verdict.matches, evidence: verdict.evidence, step: step.id });
        }
        completedStep(frame.nodes, !!step.expect);
        log(`${step.id} ${step.action} ok`);
        results.push({ step: step.id, ok: true });
        if (!frame.nodes) await delay(300, undefined, { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ToolError && error.code === "EVIDENCE_MISSING" && error.details?.already_satisfied) throw error;
        const cause = errorResult(error);
        const completed = dispatched || cause.details?.action_completed === true;
        results.push({ step: step.id, ok: completed, detail: cause.message });
        // Use the observation that failed selection, never issue another device read on error.
        const observation = completed ? { observation_error: cause.details?.observation_error ?? (cause.code === "ASSERTION_FAILED" ? undefined : cause) }
          : frame.nodes && !navigation ? { visible: frame.nodes.filter(n => n.text && !n.covered_by && n.bundle === flow.app.bundleName).slice(0, 20).map(describe) } : {};
        throw new ToolError("FLOW_STEP_FAILED", `Flow ${id} failed at ${step.id}`, {
          results, cause, failed_step: step.id, action_completed: completed,
          ...(current && { stopped_at: position + Number(completed), completed_steps: current.progress }), ...automaticResult(accepted), ...observation,
        }, completed ? "The action was sent. Inspect its outcome before replaying the flow."
          : "Check selector evidence and prerequisites. Only use repair=true for declared alternates.");
      }
    }
    let assertion: (Awaited<ReturnType<typeof wait>> & { already_satisfied?: boolean }) | null = null;
    let effect_verified = false;
    if (flow.assert) {
      const selector = flow.assert.visible ?? flow.assert.hidden;
      const verdict = await wait(selector!, flow.assert.visible ? "visible" : "hidden", flow.assert.timeoutMs ?? 5000, flow.assert.alternates);
      if (verdict.alternate) {
        flow.assert.visible = promote(selector!, flow.assert.alternates!, verdict.alternate);
        repaired = true;
      }
      if (navigation && verdict.passed) {
        try { navigation(flow, frame.nodes!); }
        catch (error) {
          if (!(error instanceof ToolError)) throw error;
          const sent = flow.steps.slice(current?.resumeAt ?? 0).some(step => step.action === "tap");
          throw new ToolError(error.code, error.message, { ...error.details, step: "destination", action_sent: sent,
            completed_steps: results.length, effect_verified: false }, "Inspect the destination without repeating the completed actions.");
        }
      }
      const already = origin?.[verdict.alternate ?? 0] === true;
      assertion = already ? { ...verdict, already_satisfied: true } : verdict;
      effect_verified = verdict.passed && (!hasActions || !!origin && !already) &&
        destinationObserved(frame.nodes, flow.assert, flow.app.bundleName);
      invariant(verdict.passed, "ASSERTION_FAILED", `Flow ${id} final assert failed`,
        { results, completed_steps: results.length, matches: verdict.matches, evidence: verdict.evidence },
        "All steps completed. Inspect the expected UI and data before replaying any actions.");
    }
    if (current) {
      if (effect_verified) current.stage = "verified";
      if (!flow.assert) {
        const checked = await acceptAgreements(target, signal, frame.nodes);
        accepted.push(...checked.accepted);
        frame.nodes = checked.nodes;
        invariant(focusedWindow(frame.nodes)?.bundle === current.flowBundle,
          "UI_OCCLUDED", "Flow ended outside the expected app", { completed_steps: results.length });
      }
      current.nodes = frame.nodes;
    }
    if (repaired) {
      const dir = safeFlowDir(project);
      const prior = flowSnapshot(dir, id);
      invariant(prior?.sha256 === original, "CONFLICT",
        "Flow changed during replay. Completed actions were not repeated and the edited file was preserved", { results });
      await commitFlow(dir, id, JSON.stringify(validateFlow(flow, id), null, 2) + "\n", signal, prior);
    }
    const remaining = captureAfter - performance.now();
    if (remaining > 0) await delay(remaining, undefined, { signal });
    return { flow: id, passed: true, effect_verified, ...(converted && { converted_exact: converted }), steps: results.length, repaired, assertion, ...automaticResult(accepted) };
  });
}
