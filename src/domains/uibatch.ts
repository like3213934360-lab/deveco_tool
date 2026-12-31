import { prepareDriver, shouldWarmDriver, waitForIdle, withAgentSession, type BatchStatus } from "./ui-agent.js";
import { setTimeout as delay } from "node:timers/promises";
import type { NavigationLearning } from "./flow-learning.js";
import { scrollBudget, SYNC_HOLD_MS, SYNC_SCROLL_MS, type BatchStep } from "./ui-input.js";
import { completedStep, nextStep, task } from "./ui-task.js";
import { focusedWindow, foregroundLayers, usable } from "./ui-visibility.js";
import { errorResult, ToolError } from "../core/errors.js";
import { chordCodes, singleKey, automaticActions, automaticResult, acceptAgreements, act, center, compactTree, describe, destinationObserved, dumpTree, findOnNodes, invalidate, validateScrollTarget, requireMatch, resolveActionTargets, select, stateful, treeSignature, waitFor, type Action, type ActionObservation, type AutomaticResult, type Selector, type UiNode } from "./ui.js";

/* ------------------------------ screen diff ------------------------------ */

const SYSTEM_BUNDLE = /^com\.(ohos|huawei\.hmos)\.(systemui|sceneboard|launcher|notificationdialog|permissionmanager)/;

/** The app's bundle: the non-system bundle owning most labelled nodes. Pure. */
function appBundle(nodes: UiNode[]) {
  const counts = new Map<string, number>();
  for (const n of nodes) if (n.bundle && (n.text || n.key) && !SYSTEM_BUNDLE.test(n.bundle)) counts.set(n.bundle, (counts.get(n.bundle) ?? 0) + 1);
  return [...counts].sort((x, y) => y[1] - x[1])[0]?.[0];
}

/** Only attribute an opening path to an app confirmed before and after the action. */
export function sameApp(before?: UiNode[], after?: UiNode[]) {
  const bundle = focusedWindow(before)?.bundle;
  return bundle && bundle === focusedWindow(after)?.bundle ? bundle : undefined;
}

/** Screen bounds: the largest root rectangle in the dump. */
function screenOf(nodes: UiNode[]) {
  let w = 0, h = 0;
  for (const n of nodes) if (n.rect && n.depth <= 1) { w = Math.max(w, n.rect.x2); h = Math.max(h, n.rect.y2); }
  return w && h ? { w, h } : undefined;
}

/**
 * Labelled / interactive nodes identify what a user sees; layout-only containers are noise.
 * With onScreen, nodes whose centre lies outside the screen (list items scrolled away, hidden tab
 * pages kept in the tree) are skipped.
 */
function labels(nodes: UiNode[], bundle?: string, onScreen = false) {
  const out = new Map<string, UiNode>();
  const screen = onScreen ? screenOf(nodes) : undefined;
  for (const n of nodes) {
    if (!n.rect || n.covered_by?.extent === "full" || n.visible === false || n.rect.x2 <= n.rect.x1 || n.rect.y2 <= n.rect.y1) continue;
    if (bundle && n.bundle !== bundle) continue;
    if (!n.text && !n.key) continue;
    if (screen) {
      const cx = (n.rect.x1 + n.rect.x2) / 2, cy = (n.rect.y1 + n.rect.y2) / 2;
      if (cx < 0 || cy < 0 || cx > screen.w || cy > screen.h) continue;
    }
    const id = `${n.type}|${n.text}|${n.key ?? ""}`;
    if (!out.has(id)) out.set(id, n);
  }
  return out;
}

/** Page and overlay containers: when one appears or disappears the user is on another page/layer. */
const PAGE = /^(NavDestination|Dialog|Popup|Sheet|Menu)$/;
const PAGE_KEY = /modal|dialog|sheet|popup|destination/i;
function pages(nodes: UiNode[], bundle?: string) {
  const out = new Set<string>();
  for (const n of nodes) {
    if (bundle && n.bundle !== bundle) continue;
    if (!n.rect || n.covered_by?.extent === "full" || n.visible === false || n.rect.x2 <= n.rect.x1 || n.rect.y2 <= n.rect.y1) continue;
    if (PAGE.test(n.type) || (n.key && PAGE_KEY.test(n.key))) out.add(`${n.type}|${n.key ?? ""}|${n.text}`);
  }
  return out;
}
/**
 * What the user can act on, app content first: system UI (status bar, launcher) is skipped when the
 * app's bundle is known or can be inferred as the bundle owning most labelled nodes.
 */
export function visibleLabels(nodes: UiNode[], bundle?: string, limit = 25) {
  const app = bundle ?? appBundle(nodes);
  const own = [...labels(nodes, app).values()].filter((n) => n.text || n.clickable);
  // A system dialog in front of the app (permission/notification) is what the user sees: list it first.
  const overlay = [...labels(nodes).values()].filter((n) => n.bundle && SYSTEM_BUNDLE.test(n.bundle) && /notificationdialog|permissionmanager/.test(n.bundle) && (n.text || n.clickable));
  const shown = [...overlay, ...own];
  return (shown.length ? shown : [...labels(nodes).values()]).slice(0, limit).map(label);
}

export function nextControls(nodes: UiNode[], limit = 10) {
  const candidates = nodes.filter(n => usable(n) && (n.clickable || n.scrollable || n.checkable || n.long_clickable || /^Text(Input|Area)$/.test(n.type)));
  const overlay = new Set(foregroundLayers(nodes).filter(n => /permission|dialog|usb/i.test(n.bundle ?? "")).map(n => n.window));
  const front = nodes.find(n => n.focused && n.visible !== false && !n.covered_by && n.window)?.window;
  const app = !front && appBundle(nodes);
  const visible = candidates.filter(n => overlay.size ? overlay.has(n.window) :
    front ? n.window === front : !app || n.bundle === app);
  const unlabelled = (n: UiNode) => !n.key && !n.text && !n.description && (n.clickable || n.long_clickable || n.checkable);
  const sample = visible.slice(0, limit);
  // The return limit must not hide a visual target lower in the same window.
  if (sample.length && visible.length > limit && !sample.some(unlabelled)) {
    const icon = visible.find(unlabelled);
    if (icon) sample[sample.length - 1] = icon;
  }
  return sample.map(n => ({ type: n.type, ...(n.key && { key: n.key }),
    ...(n.text && !/Input|Area/.test(n.type) && { text: n.text.slice(0, 40) }), ...(n.window && { window: n.window }),
    ...(n.description && { description: n.description.slice(0, 40) }), ...(n.scrollable && { scrollable: true }),
    ...(unlabelled(n) && { needs_frame: true }) }));
}

const label = (n: UiNode) => {
  const text = n.text ? `"${n.text.slice(0, 40)}"` : `key=${n.key}`;
  return `${n.type} ${text}${n.clickable ? " clickable" : ""}`;
};

/**
 * Another page or layer, from three independent signals on the app's own on-screen elements:
 *  1. a page/overlay container (NavDestination, Dialog, a "modal"/"sheet" layer...) appeared or vanished;
 *  2. at least half of the labelled elements on screen were replaced (tab switch, full-screen page);
 *  3. the app's window changed.
 */
function navigated(before: UiNode[], after: UiNode[], bundle: string | undefined, a: Map<string, UiNode>, b: Map<string, UiNode>) {
  const pa = pages(before, bundle), pb = pages(after, bundle);
  if ([...pa].some((p) => !pb.has(p)) || [...pb].some((p) => !pa.has(p))) return true;
  const added = [...b.keys()].filter((k) => !a.has(k)).length, removed = [...a.keys()].filter((k) => !b.has(k)).length;
  // Tab switches keep the tab bar, so only one side reaches half (tools tab: +20 of 25 new, -5 of 10 old).
  if (added >= 3 && removed >= 3 && (removed / Math.max(1, a.size) >= 0.5 || added / Math.max(1, b.size) >= 0.5)) return true;
  const win = (nodes: UiNode[]) => nodes.find((n) => n.bundle === bundle && n.window)?.window;
  return !!bundle && !!win(before) && !!win(after) && win(before) !== win(after);
}

const attributes = ["enabled", "focused", "checked", "selected"] as const;
function stateChanges(before: UiNode[], after: UiNode[], limit: number) {
  const identity = (n: UiNode) => JSON.stringify([n.bundle, n.window, n.page, n.type,
    n.key ? ["key", n.key] : n.id ? ["id", n.id] : n.text ? ["text", n.text] : ["anonymous"]]);
  const group = (nodes: UiNode[]) => Map.groupBy(nodes.filter(n => n.visible !== false && n.rect && stateful(n)), identity);
  const a = group(before), b = group(after);
  const states = [], ambiguous = [];
  let count = 0;
  for (const [key, current] of b) {
    const previous = a.get(key);
    if (!previous) continue;
    const from = previous[0]!, to = current[0]!;
    const node = { type: to.type, ...(to.key ? { key: to.key } : to.id ? { id: to.id } : to.text ? { text: to.text.slice(0, 40) } : {}),
      ...(to.window && { window: to.window }) };
    if (previous.length !== 1 || current.length !== 1 ||
        !to.key && !to.id && !to.text && JSON.stringify(from.rect) !== JSON.stringify(to.rect)) {
      if (ambiguous.length < limit && (previous.length !== current.length || attributes.some(k => previous.some((n, i) => n[k] !== current[i]?.[k]))))
        ambiguous.push({ ...node, before: previous.length, after: current.length });
      continue;
    }
    for (const field of attributes) {
      if (from[field] === to[field]) continue;
      if (++count <= limit) states.push({ ...node, ...(!to.text && !to.id && !to.key && { bounds: to.rect }),
        attribute: field, from: from[field], to: to[field] });
    }
  }
  return { ...(states.length && { states }), ...(count > limit && { more_states: count - limit }),
    ...(ambiguous.length && { ambiguous }) };
}

function layers(nodes: UiNode[]) {
  return foregroundLayers(nodes).map(n => ({ window: n.window, bundle: n.bundle, type: n.type }));
}

/**
 * What changed on screen after an action, in a few hundred bytes: added/removed labelled elements
 * of the app (system UI such as the status bar is left out; so are elements scrolled off screen),
 * so the caller rarely needs a follow-up observe.
 */
export function screenDiff(before: UiNode[], after: UiNode[], limit = 10, bundle?: string) {
  const app = bundle ?? appBundle(after) ?? appBundle(before);
  const a = labels(before, app, true), b = labels(after, app, true);
  const added = [...b].filter(([k]) => !a.has(k)).map(([, n]) => n);
  const removed = [...a].filter(([k]) => !b.has(k)).map(([, n]) => n);
  // Stable order: top-to-bottom, left-to-right, the way a person reads the page.
  const order = (x: UiNode, y: UiNode) => x.rect!.y1 - y.rect!.y1 || x.rect!.x1 - y.rect!.x1;
  added.sort(order); removed.sort(order);
  const from = layers(before), to = layers(after);
  const windowsChanged = JSON.stringify(from) !== JSON.stringify(to);
  const own = (nodes: UiNode[]) => (app ? nodes.filter((n) => n.bundle === app) : nodes);
  const oldNodes = own(before), newNodes = own(after);
  const changed = windowsChanged || added.length > 0 || removed.length > 0 || treeSignature(oldNodes) !== treeSignature(newNodes);
  return {
    changed, ...(changed && stateChanges(oldNodes, newNodes, limit)),
    ...(windowsChanged && { foreground: { from: from.slice(0, limit), to: to.slice(0, limit) } }),
    added: added.slice(0, limit).map(label),
    removed: removed.slice(0, limit).map(label),
    ...(added.length > limit ? { more_added: added.length - limit } : {}),
    ...(removed.length > limit ? { more_removed: removed.length - limit } : {}),
    // Mostly replaced content = navigated to another page; otherwise an in-page update.
    kind: !changed ? "none" : navigated(before, after, app, a, b) ? "navigated" : added.length || removed.length ? "updated" : "state",
  } as const;
}

/* ------------------------------ batch steps ------------------------------ */

const needsPoint = new Set(["click", "double_click", "long_click", "input", "clear_text", "swipe", "drag", "mouse_click", "mouse_double_click", "mouse_long_click", "mouse_move", "mouse_scroll"]);

/** Concrete Action for a step once its selector (if any) resolved to a point. Pure. */
export function stepAction(s: BatchStep, point?: { x: number; y: number }, end?: { x: number; y: number }): Action {
  if (s.idle_ms !== undefined) throw new ToolError("INVALID_INPUT", "idle_ms is only for a wait step");
  const x = point?.x ?? s.x, y = point?.y ?? s.y;
  const x2 = end?.x ?? s.x2, y2 = end?.y ?? s.y2;
  const need = (ok: unknown, what: string) => { if (!ok) throw new ToolError("INVALID_INPUT", `${s.op} needs ${what}`); };
  if (s.to && s.op !== "swipe" && s.op !== "drag" && s.op !== "scroll_find") throw new ToolError("INVALID_INPUT", "to selects a swipe/drag endpoint or scroll_find target");
  if (s.touch && s.op !== "pinch" && s.op !== "rotate") throw new ToolError("INVALID_INPUT", "touch options require pinch or rotate");
  if (s.scroll_offset !== undefined) {
    if (s.op !== "scroll_find") throw new ToolError("INVALID_INPUT", "Only scroll_find uses scroll_offset. For scroll omit it and specify direction.");
    need(Number.isSafeInteger(s.scroll_offset) && s.scroll_offset >= 0, "a nonnegative pixel scroll_offset");
  }
  if (s.duration_ms !== undefined) need(s.op === "long_click" && Number.isInteger(s.duration_ms) && s.duration_ms >= 500 && s.duration_ms <= 60000, "long_click with duration_ms in 500–60000");
  switch (s.op) {
    case "click": case "double_click": need(x !== undefined && y !== undefined, "selector or x,y"); return { action: s.op, x: x!, y: y! };
    case "long_click": need(x !== undefined && y !== undefined, "selector or x,y"); return { action: s.op, x: x!, y: y!, durationMs: s.duration_ms };
    case "input":
      need(x !== undefined && y !== undefined && s.text !== undefined, "selector or x,y and text");
      return { action: "input", x: x!, y: y!, text: s.text!, append: s.append, ...(s.selector && { selector: s.selector }) };
    case "clear_text":
      need((x === undefined) === (y === undefined), "both x,y or neither");
      return { action: "clear_text", x, y, ...(s.selector && { selector: s.selector }) };
    case "pinch": case "rotate": {
      need((s.x === undefined) === (s.y === undefined) && (!s.selector || s.x === undefined), "selector, x,y, or neither for screen center");
      const { scale, degrees, radius } = s.touch ?? {};
      if (s.op === "pinch") need(scale !== undefined && scale >= 0.1 && scale <= 10 && scale !== 1 && degrees === undefined, "scale within 0.1–10, excluding 1");
      else need(degrees !== undefined && Math.abs(degrees) <= 360 && degrees !== 0 && scale === undefined, "signed degrees within ±360, excluding 0");
      need(radius === undefined || Number.isInteger(radius) && radius >= 10 && radius <= 2000, "radius of 10–2000 pixels");
      return { action: s.op, x: s.x, y: s.y, selector: s.selector, scale, degrees, radius, speed: s.speed };
    }
    case "type": need(s.text !== undefined, "text"); return { action: "type", text: s.text! };
    case "swipe": case "drag":
      need([x, y, x2, y2].every((v) => v !== undefined), "x,y,x2,y2 or selector/to for the corresponding endpoint");
      return { action: s.op, x: x!, y: y!, x2: x2!, y2: y2!, speed: s.speed, to: s.to };
    case "fling":
      need([s.x, s.y, s.x2, s.y2].every((v) => v !== undefined), "x,y,x2,y2");
      return { action: s.op, x: s.x!, y: s.y!, x2: s.x2!, y2: s.y2!, speed: s.speed };
    case "scroll": need(s.direction, "direction"); return { action: "scroll", direction: s.direction!, speed: s.speed, ...(s.selector ? { selector: s.selector } : {}) };
    case "scroll_start": case "scroll_end": case "scroll_find":
      need(s.selector, "a scrollable container selector");
      need(s.timeout_ms === undefined || Number.isInteger(s.timeout_ms) && s.timeout_ms >= 1 && s.timeout_ms <= 3600000, "timeout_ms in 1–3600000 for the UITest operation");
      if (s.op === "scroll_find") { need(s.to, "a to matcher"); validateScrollTarget(s.to!); }
      return { action: s.op, selector: s.selector!, to: s.to, direction: s.direction, speed: s.speed, scrollOffset: s.scroll_offset, timeoutMs: s.timeout_ms };
    case "key":
      need((s.key === undefined) !== (s.keys === undefined), "exactly one of key or keys");
      if (s.keys) return { action: "keys", keys: s.keys };
      need(singleKey(s.key!), "a supported key name or numeric code");
      return { action: "key", key: s.key! };
    case "mouse_click": case "mouse_double_click": case "mouse_long_click":
      need(x !== undefined && y !== undefined, "selector or x,y"); return { action: s.op, x: x!, y: y!, button: s.button, keys: s.keys };
    case "mouse_move": need(x !== undefined && y !== undefined, "selector or x,y"); return { action: "mouse_move", x: x!, y: y! };
    case "mouse_scroll":
      need(x !== undefined && y !== undefined && (s.direction === "up" || s.direction === "down"), "selector or x,y and direction up/down");
      return { action: "mouse_scroll", x: x!, y: y!, direction: s.direction as "up" | "down", ticks: s.ticks, keys: s.keys };
    case "mouse_drag": need([s.x, s.y, s.x2, s.y2].every((v) => v !== undefined), "x,y,x2,y2"); return { action: "mouse_drag", x: s.x!, y: s.y!, x2: s.x2!, y2: s.y2!, speed: s.speed };
    default: throw new ToolError("INVALID_INPUT", `Unknown op ${s.op}`);
  }
}

// A display dump can contain the app plus independent system windows. Only reuse
// one complete, explicitly owned window. Structural selectors need the scoped root.
export function observedAppWindow(nodes: UiNode[] | undefined, bundle: string, ...selectors: (Selector | undefined)[]) {
  if (!nodes || selectors.some(s => s?.xpath || s?.within !== undefined)) return;
  const owned = nodes.filter(n => n.bundle === bundle);
  const root = owned[0];
  if (!root?.window || owned.some(n => n.window !== root.window) ||
      nodes.some(n => n.window === root.window && n.bundle !== bundle)) return;
  const ids = new Set(owned.map(n => n.i));
  if (owned.some(n => n !== root && (n.parent === null || !ids.has(n.parent))) ||
      nodes.some(n => n.parent !== null && ids.has(n.parent) && n.bundle !== bundle)) return;
  return owned;
}

/** Resolve both gesture endpoints on the same layout snapshot. */
export async function buildAction(input: BatchStep & { window?: number; display?: number; bundle?: string }, target: string, signal: AbortSignal, initial?: UiNode[]) {
  const start = needsPoint.has(input.op) ? input.selector : undefined;
  let node: UiNode | undefined, end: UiNode | undefined;
  const finish = input.op === "scroll_find" ? undefined : input.to;
  let nodes = input.window !== undefined ? undefined
    : input.bundle ? observedAppWindow(initial, input.bundle, start, finish) : initial;
  if (start || finish) {
    nodes ??= await dumpTree(target, signal, { window: input.window, display: input.display, bundle: input.bundle });
    if (start) node = requireMatch(select(nodes, start, true), start);
    if (finish) end = requireMatch(select(nodes, finish, true), finish);
  }
  const action = stepAction(input, node && center(node), end && center(end));
  if (input.window !== undefined) { action.window = input.window; action.display = input.display; }
  return { action, resolved: node && describe(node), nodes };
}

export function validateBatchSteps(steps: BatchStep[]) {
  for (const step of steps) {
    if (step.timeout_ms !== undefined && scrollBudget(step.op) === undefined && step.timeout_ms < 100)
      throw new ToolError("INVALID_INPUT", "Wait deadlines require at least 100 ms");
    if (step.op === "wait") {
      const fields = step.selector ? ["op", "selector", "timeout_ms"] : step.idle_ms !== undefined ? ["op", "idle_ms", "timeout_ms"] : ["op", "ms"];
      if (Object.keys(step).some(key => !fields.includes(key))) throw new ToolError("INVALID_INPUT", "Use wait with only one of selector, idle_ms, or ms");
      if (step.idle_ms !== undefined) {
        const timeout = step.timeout_ms ?? 5000;
        if (!Number.isSafeInteger(step.idle_ms) || step.idle_ms < 1 || step.idle_ms > 10000 || !Number.isSafeInteger(timeout) || timeout <= step.idle_ms || timeout > SYNC_HOLD_MS)
          throw new ToolError("INVALID_INPUT", "idle_ms must be 1–10000, below timeout_ms (100–30000, default 5000)");
      }
      continue;
    }
    if (step.ms !== undefined) throw new ToolError("INVALID_INPUT", "ms is only for fixed waits");
    if (step.keys) chordCodes(step.keys);
    if (step.selector && (step.x !== undefined || step.y !== undefined) || step.to && (step.x2 !== undefined || step.y2 !== undefined))
      throw new ToolError("INVALID_INPUT", "Choose coordinates or a selector for each endpoint");
    if (step.selector && !needsPoint.has(step.op) && !["pinch", "rotate", "scroll"].includes(step.op) && scrollBudget(step.op) === undefined)
      throw new ToolError("INVALID_INPUT", `${step.op} does not use a selector`);
    if ((step.x !== undefined || step.y !== undefined) && !needsPoint.has(step.op) &&
      !["pinch", "rotate", "fling", "mouse_drag"].includes(step.op))
      throw new ToolError("INVALID_INPUT", `${step.op} does not use x,y`);
    if ((step.x2 !== undefined || step.y2 !== undefined) && !["swipe", "drag", "fling", "mouse_drag"].includes(step.op))
      throw new ToolError("INVALID_INPUT", `${step.op} does not use x2,y2`);
    const point = { x: 0, y: 0 };
    stepAction(step, step.selector ? point : undefined, step.to ? point : undefined);
  }
}

export type ExecutedStep = { action: Action | { action: "wait"; window?: never }; selector?: Selector; timeoutMs?: number };

type Capture = "all" | "final_and_issues" | "issues";

export async function inspectFrame(target: string, step: number, nodes: UiNode[], capture: boolean, signal: AbortSignal, expectedBundle?: string) {
  if (expectedBundle) (await import("./uitest.js")).requireTestScreen(nodes, expectedBundle);
  const { deviceScreen } = await import("./device.js");
  const { checkLayout } = await import("./layout.js");
  const { screen, density } = await deviceScreen(target, signal);
  const bundle = expectedBundle ?? appBundle(nodes);
  const layout = checkLayout(nodes, { w: screen.width, h: screen.height }, { bundle, density, limit: 6 });
  const selected = capture || !layout.passed || layout.issues.length > 0;
  const shot = selected ? await (await import("./ui-media.js")).screenshot(target,
    { width: screen.width, artifactOnly: true, measuredScreen: screen }, signal) : undefined;
  if (expectedBundle && shot) await (await import("./uitest.js")).verifyCapturedScreen(target, nodes, expectedBundle, signal);
  return { step, bundle, screen, layout, ...shot };
}

/** A bounded view of the exact observation used for the diff or assertion. */
export function finalTree(nodes: UiNode[], limit: number, bundle?: string) {
  return { nodes: nodes.length, ...compactTree(nodes, { limit, interactive: true, bundle }) };
}

interface BatchResult extends AutomaticResult, BatchStatus {
  final_tree?: ReturnType<typeof finalTree>;
  action_sent: boolean | null;
  foreground_bundle?: string;
  frames?: Awaited<ReturnType<typeof inspectFrame>>[];
  effect_verified?: boolean;
  hint?: string;
  steps: { i: number; op: string; ok: boolean; motion?: unknown; target?: string; ms: number; error?: string }[];
  visible?: string[];
  after?: ReturnType<typeof screenDiff>;
  assert?: unknown;
  results?: Awaited<ReturnType<typeof findOnNodes>>;
  executed: ExecutedStep[];
}

/** A container search may succeed on the initial viewport without sending a gesture. */
export function dispatched(result: Awaited<ReturnType<typeof act>>) {
  return !result.motion || !("gestures" in result.motion) || result.motion.gestures > 0;
}

/** A failed command without a receipt must never be described as safe to resend. */
export function failedDispatch(details?: Record<string, unknown>) {
  if (details?.outcome === "unknown") return null;
  if (details?.action_completed || details?.focus_clicked || typeof details?.gestures === "number" && details.gestures > 0) return true;
  if (details?.gesture_attempted === false || details?.outcome === "not_sent") return false;
  return typeof details?.action_sent === "boolean" ? details.action_sent : null;
}

/**
 * Run several UI steps in one call. Each selector step polls the (fresh) tree until its element
 * appears. Each new tree is evidence of the current UI, not proof of business correctness.
 * Stops at the first failing step or observation.
 */
export async function runBatch(target: string, steps: BatchStep[], options: { navigation?: NavigationLearning; manualSetup?: boolean; checkpoints?: number[]; screenshots?: Capture; treeLimit?: number; selectors?: Selector[]; assert?: { visible?: Selector; hidden?: Selector; timeout_ms?: number }; bundle?: string; budgetMs?: number }, signal: AbortSignal): Promise<BatchResult> {
  validateBatchSteps(steps);
  if (steps.some((step) => (step.duration_ms ?? 0) > SYNC_HOLD_MS))
    throw new ToolError("INVALID_INPUT", "Use a single ui act for a long press exceeding 30000 ms");
  if (steps.some((step) => scrollBudget(step.op) !== undefined && (step.timeout_ms ?? 0) > SYNC_SCROLL_MS))
    throw new ToolError("INVALID_INPUT", "Use a single ui act for scroll deadlines exceeding 38000 ms");
  return withAgentSession<BatchResult>(target, async session => {
    const results: BatchResult["steps"] = [];
    const executed: BatchResult["executed"] = [];
    const accepted: { text: string; kind: string }[] = [];
    const frames: NonNullable<BatchResult["frames"]> = [];
    let sent: boolean | null = false;
    const agreements = () => ({ action_sent: sent === null ? null : sent || accepted.length > 0,
      ...automaticResult(accepted), ...(frames.length ? { frames } : {}) });
    // One call must answer before the host's request timeout: every wait is bounded by what is left.
    const callDeadline = Date.now() + (options.budgetMs ?? 52000);
    const left = () => callDeadline - Date.now();
    const current = task();
    const actions = current && !current.referenced ? steps.slice(current.resumeAt).filter(s => s.op !== "wait") : [];
    if (current && (shouldWarmDriver(target, actions.length) || actions.some(s => s.op === "input"))) {
      await prepareDriver(session, current.signal);
    }
    const nodes = current?.referenced ?? await dumpTree(target, signal);
    const consent = options.manualSetup && !current ? { nodes, accepted: [] } : await acceptAgreements(target, signal, nodes);
    accepted.push(...consent.accepted);
    const first = consent.nodes ?? nodes;
    const learning = options.navigation;
    if (learning) {
      if (current) current.flowBundle = learning.bundle;
      if (!learning.begin(first)) {
        if (current) current.nodes = first;
        return { passed: true, steps: results, executed, ...agreements(), effect_verified: false,
          ...(options.treeLimit && { final_tree: finalTree(first, options.treeLimit, options.bundle) }),
          assert: { passed: true, already_satisfied: true }, hint: "Already at the destination. No input or learning." };
      }
    }
    const frame: ActionObservation = { nodes: first, manualSetup: options.manualSetup, onSetupClick: receipt => { sent = receipt; } };
    const goal = options.assert?.visible ?? options.assert?.hidden;
    // Recheck after a selector wait as well. The page can settle on the target
    // before the first actual input, including after a read-only wait step.
    const guardStart = (snapshot?: UiNode[]) => {
      if (options.bundle && actions.length && goal && !sent && current?.dispatchTime === undefined &&
          focusedWindow(snapshot)?.bundle === options.bundle &&
          (select(snapshot!, { bundle: options.bundle, ...goal }).length > 0) === !!options.assert?.visible)
        throw new ToolError("EVIDENCE_MISSING", "The test goal already holds. No batch steps sent.",
          { already_satisfied: true, action_sent: accepted.length > 0 }, "Check the current state with test_step visible/hidden. Do not replay the path.");
    };
    guardStart(first);
    const wait = async (selector: Selector, state: "visible" | "hidden", timeout: number) => {
      const verdict = await waitFor(target, selector, state, timeout, signal, {
        autoAccept: true, observation: frame, foregroundBundle: current ? selector.bundle ?? learning?.bundle ?? options.bundle : undefined,
      });
      accepted.push(...automaticActions(verdict));
      return verdict;
    };
    const checkpoint = async (i: number, failed = false) => {
      const points = options.checkpoints;
      if (!points || !failed && !points.includes(i)) return;
      if (left() <= 0) throw new ToolError("TIMEOUT", "No time remains for the checkpoint");
      const scope = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(left()))]);
      const capture = failed || options.screenshots === "all" || (options.screenshots !== "issues" && i === Math.max(...points));
      frame.nodes ??= await dumpTree(target, scope);
      frames.push(await inspectFrame(target, i, frame.nodes, capture, scope, options.bundle));
      // Device state may move while transferring an image. Never use its old coordinates.
      if (i < steps.length - 1) delete frame.nodes;
    };
    for (let i = current?.resumeAt ?? 0; i < steps.length; i++) {
      signal.throwIfAborted();
      const s = steps[i]!;
      const started = Date.now();
      let action: Action | undefined;
      const scroll = scrollBudget(s.op);
      const fixedWait = s.op === "wait" && !s.selector && s.idle_ms === undefined ? s.ms ?? 500 : 0;
      const budget = s.duration_ms !== undefined ? s.duration_ms + 7000 : scroll !== undefined ? (s.timeout_ms ?? scroll) + 4000
        : ["pinch", "rotate"].includes(s.op) ? 26000 : 1500 + (s.idle_ms ?? fixedWait);
      if (left() < budget) {
        // Out of time: report what was done and where to resume, instead of letting the host time out.
        return {
          passed: false, steps: results, failed_step: i, stopped_at: i, executed, ...agreements(),
          error: { code: "TIMEOUT", message: `Stopped before step ${i}: one call may take at most ${Math.round((options.budgetMs ?? 52000) / 1000)} s` },
          observation_error: errorResult(new ToolError("TIMEOUT", "No time remains for a fresh UI observation")),
        };
      }
      try {
        nextStep(i);
        if (s.op === "wait") {
          if (s.selector) {
            const verdict = await wait(s.selector, "visible", Math.min(s.timeout_ms ?? 10000, left() - 1000));
            if (!verdict.passed) throw new ToolError("UI_NOT_FOUND", "Element did not appear", { selector: s.selector });
            learning?.check(frame.nodes!, s.selector, false);
            executed.push({ action: { action: "wait" }, selector: s.selector, timeoutMs: s.timeout_ms });
          } else {
            invalidate(target);
            delete frame.nodes;
            if (s.idle_ms !== undefined) await waitForIdle(target, s.idle_ms, Math.min(s.timeout_ms ?? 5000, left() - 1000), current?.signal ?? signal);
            else await delay(fixedWait, undefined, { signal: current?.signal ?? signal });
          }
          completedStep(frame.nodes, !!s.selector);
          results.push({ i, op: "wait", ok: true, ms: Date.now() - started });
          if (options.checkpoints && i < steps.length - 1) await checkpoint(i);
          continue;
        }
        const start = needsPoint.has(s.op) ? s.selector : undefined;
        let hit: UiNode | undefined, end: UiNode | undefined;
        const finish = s.op === "scroll_find" ? undefined : s.to;
        if (start || finish) {
          const remaining = left() - (s.duration_ms === undefined ? 1000 : budget);
          if (remaining <= 0) throw new ToolError("TIMEOUT", "No time remains to resolve action targets");
          ({ hit, end } = await resolveActionTargets(target, frame, accepted, start ? [start] : [], finish,
            Math.min(s.timeout_ms ?? 10000, remaining), signal));
        }
        if (current && !start && !finish) {
          const consent = await acceptAgreements(target, signal, frame.nodes);
          frame.nodes = consent.nodes;
          accepted.push(...consent.accepted);
        }
        if (frame.nodes !== first) guardStart(frame.nodes);
        learning?.check(frame.nodes!, s.selector!, true);
        action = stepAction(s, hit && center(hit), end && center(end));
        const next = steps[i + 1];
        const untilVisible = !next ? options.assert?.visible : next.op === "wait" ? next.selector : undefined;
        frame.captureAfter = !!current || !next || !!next.selector || !!next.to || !!options.checkpoints?.includes(i);
        const performed = await act(target, action, signal, false, frame, untilVisible);
        sent ||= dispatched(performed);
        completedStep(frame.nodes);
        accepted.push(...automaticActions(performed));
        executed.push({ action, selector: s.selector, timeoutMs: s.timeout_ms });
        results.push({ i, op: s.op, ok: true, ...(hit ? { target: label(hit) } : {}),
          ...(performed.motion && { motion: performed.motion }), ms: Date.now() - started });
        if (options.checkpoints && i < steps.length - 1) await checkpoint(i);
      } catch (error) {
        const e = error as ToolError;
        if (results.at(-1)?.i === i) {
          signal.throwIfAborted();
          return { passed: false, steps: results, stopped_at: i + 1, executed, ...agreements(), observation_error: errorResult(error),
            error: { code: "UI_OBSERVATION_FAILED", message: "Checkpoint failed after a completed step. Do not repeat it." } };
        }
        const completed = action !== undefined && e.details?.action_completed === true;
        if (action || e.details?.outcome === "unknown") {
          const receipt = failedDispatch(e.details);
          if (receipt !== false) sent = receipt;
        }
        accepted.push(...automaticActions(e.details));
        if (completed) {
          executed.push({ action: action!, selector: s.selector, timeoutMs: s.timeout_ms });
          results.push({ i, op: s.op, ok: true, ms: Date.now() - started });
        }
        if (!completed) results.push({ i, op: s.op, ok: false, ms: Date.now() - started, error: e.message });
        // A failed selector already has an authoritative frame. Never query again after a failed read.
        const last = frame.nodes;
        if (options.checkpoints && !action && last && (e.code === "UI_NOT_FOUND" || e.code === "UI_AMBIGUOUS")) {
          try { await checkpoint(i, true); }
          catch (failure) {
            signal.throwIfAborted();
            return { passed: false, steps: results, failed_step: i, executed, ...agreements(), observation_error: errorResult(failure), error: errorResult(error) };
          }
        }
        const observation = !action && last && (e.code === "UI_NOT_FOUND" || e.code === "UI_AMBIGUOUS")
          ? { visible: visibleLabels(last, options.bundle), after: screenDiff(first, last, 10, options.bundle) }
          : { observation_error: completed ? e.details?.observation_error as ReturnType<typeof errorResult> : !action ? errorResult(error) : undefined };
        return {
          passed: false, steps: results, ...(completed ? { stopped_at: i + 1 } : { failed_step: i }), executed, ...agreements(),
          error: { code: completed ? "UI_OBSERVATION_FAILED" : e.code ?? "UI_ACTION_FAILED", message: e.message, ...(e.details && !completed ? { details: e.details } : {}) },
          ...observation,
        };
      }
    }
    let assertion: Awaited<ReturnType<typeof waitFor>> | undefined;
    try {
      if (options.assert && (options.assert.visible || options.assert.hidden)) {
        const selector = (options.assert.visible ?? options.assert.hidden)!;
        const remaining = Math.min(options.assert.timeout_ms ?? 5000, left() - 1000);
        if (remaining <= 0) throw new ToolError("TIMEOUT", "No time remains to check the final assertion");
        assertion = await wait(selector, options.assert.visible ? "visible" : "hidden", remaining);
      }
      if (current && !assertion) {
        const checked = await acceptAgreements(target, signal, frame.nodes);
        accepted.push(...checked.accepted);
        frame.nodes = checked.nodes;
      }
      const last = frame.nodes ??= await dumpTree(target, signal);
      if (assertion?.passed && options.bundle && options.assert && !destinationObserved(last, options.assert, options.bundle))
        throw new ToolError("EVIDENCE_MISSING", "The checklist destination must be unambiguous in the foreground window.");
      if (assertion?.passed) learning?.end(last);
      if (current) {
        current.nodes = last;
        if (assertion?.passed) current.stage = "verified";
      }
      if (options.checkpoints) await checkpoint(steps.length - 1, assertion?.passed === false);
      const already = assertion?.passed && goal && (select(first, goal).length > 0) === !!options.assert?.visible;
      return {
        passed: !assertion || assertion.passed, effect_verified: assertion?.passed === true, steps: results, executed,
        foreground_bundle: sameApp(first, last), ...agreements(), after: screenDiff(first, last, 10, options.bundle),
        ...(assertion && { assert: already ? { ...assertion, already_satisfied: true } : assertion }),
        ...(already && { hint: "The final condition also held before these steps. It does not prove a transition. Check a distinct destination control without repeating input." }),
        ...(options.treeLimit && { final_tree: finalTree(last, options.treeLimit, options.bundle) }),
        ...(options.selectors ? { results: await findOnNodes(last, options.selectors, signal) } : {}),
      };
    } catch (error) {
      return { passed: false, steps: results, executed, ...agreements(), ...(assertion && { assert: assertion }), observation_error: errorResult(error),
        error: { code: "UI_OBSERVATION_FAILED", message: "Final observation failed. Inspect the UI and action receipt before continuing." } };
    }
  });
}
