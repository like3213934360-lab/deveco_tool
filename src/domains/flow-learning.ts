import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { listDrafts, validateFlow, type Flow } from "./flows.js";
import { anchorIdentity, stableId, stableSelector, unsafeTap } from "./flow-safety.js";
import { permissionDecision } from "./agreements.js";
import { commitFlow, flowSnapshot, safeFlowDir } from "./flow-storage.js";
import { flowId, type Selector } from "./selectors.js";
import { center, select, type UiNode } from "./ui.js";
import type { BatchStep } from "./ui-input.js";
import { focusedWindow, usable } from "./ui-visibility.js";

type Request = { project: string; id: string; navigation_only: true; task_id?: string; candidate_id?: string };
type Candidate = NonNullable<Flow["navigation"]> & { route: string; expires: number };
// No chronology-based attribution. Each pair of receipts is process-local, expiring and single-use.
// Neither screen labels, user inputs, selectors, target nor project path are cached.
const candidates = new Map<string, Candidate>();
const digest = (value: unknown) => sha256(JSON.stringify(value));
function anchor(selector: Selector | undefined, bundle: string) {
  invariant(stableSelector(selector, bundle), "INVALID_INPUT",
    "Learning needs unique stable ArkUI keys or symbolic IDs in the selected app. Omit text, private values and positions.", { action_sent: false });
  return selector;
}

function liveAnchor(nodes: UiNode[], selector: Selector, bundle: string, tap = false) {
  const window = focusedWindow(nodes);
  const matches = select(nodes, anchorIdentity(selector, bundle));
  const node = matches[0], selected = select(nodes, selector);
  const titles = new Set<string>();
  invariant(window?.bundle === bundle && matches.length === 1 && node && node.window === window.window && !node.covered_by &&
    selected.length === 1 && selected[0] === node && (!tap || usable(node)), "FLOW_PRECONDITION_FAILED",
    "Learning requires exactly one matching control in the focused app window", { matches: matches.length });
  if (tap) {
    invariant(!permissionDecision(nodes), "FLOW_PRECONDITION_FAILED", "Navigation cannot act on a consent prompt", { action_sent: false });
    // A labelled child may dispatch through a button, and a button may carry its label on a child.
    const veto = (n: UiNode) => unsafeTap({ type: n.type, key: n.key ?? undefined, id: n.id ?? undefined, text: n.text,
      description: n.description, checkable: !!n.checkable, checked: n.checked || undefined }) ||
      // UITest may supply a harmless short title and a different accessibility label.
      [n.attributes?.label, n.attributes?.content, n.attributes?.accessibilityText, n.attributes?.accessibilityDescription]
        .some(text => typeof text === "string" && unsafeTap({ text }));
    let receiver = node, risky = veto(node);
    for (let n = node; !risky && !n.clickable && n.parent !== null;) {
      n = nodes[n.parent]!;
      risky = veto(n);
      if (n.clickable) receiver = n;
    }
    // Bind short control titles to the structural digest. Avoid page text, counters
    // and input values, and never persist a label or an independent text hash.
    const title = (n: UiNode) => {
      for (const raw of [n.text, n.description, n.attributes?.label, n.attributes?.content,
        n.attributes?.accessibilityText, n.attributes?.accessibilityDescription]) {
        if (typeof raw !== "string") continue;
        const value = raw.normalize("NFKC").trim().replace(/\s+/g, " ");
        if (value && value.length <= 64 && !/[\p{N}@]/u.test(value)) titles.add(value);
      }
    };
    title(receiver);
    let end = receiver.i + 1;
    while (!risky && nodes[end] && nodes[end]!.depth > receiver.depth) {
      const child = nodes[end++]!;
      risky = veto(child);
      if (child === node || child.type === "Text") title(child);
    }
    invariant(!risky && receiver.clickable !== false && usable(receiver), "FLOW_PRECONDITION_FAILED",
      "This control is unavailable or may change state. Inspect it before continuing.", { action_sent: false });
    // A later branch of the same Stack can intercept a coordinate without being a modal.
    // Use the actual rounded tap point, including when the selector names a child icon.
    const { x, y } = center(node);
    const contains = (n: UiNode) => n.rect && x >= n.rect.x1 && x < n.rect.x2 && y >= n.rect.y1 && y < n.rect.y2;
    const touchable = (n: UiNode) => n.attributes?.hitTestBehavior !== "HitTestMode.None" &&
      n.attributes?.touchable !== false && n.attributes?.touchable !== "false";
    const overlap = nodes.some(n =>
      n.i >= end && n.window === node.window && (n.clickable || n.checkable || n.clickable == null && n.type === "Button") &&
      contains(n) && usable(n) && touchable(n));
    invariant(contains(node) && contains(receiver) && touchable(receiver) && !overlap, "FLOW_PRECONDITION_FAILED",
      "Another control may intercept this tap. Inspect the current screen.", { action_sent: false });
  }
  // Bind each step to its control and page without recording labels, coordinates or transient IDs.
  const identifier = (n: UiNode) => n.key && stableId(n.key) ? ["key", n.key] : n.id && stableId(n.id) ? ["id", n.id] : undefined;
  const ancestors = [], controls = [];
  for (let n: UiNode | undefined = node; n; n = n.parent === null ? undefined : nodes[n.parent])
    ancestors.push([n.type, identifier(n), n.clickable, n.page, n.attributes?.abilityName, String(n.attributes?.displayId ?? "")]);
  for (const n of nodes) if (n.bundle === bundle && n.window === node.window && n.visible !== false && !n.covered_by) {
    const id = identifier(n);
    if (id) controls.push(id);
  }
  return digest(titles.size ? [ancestors, controls, [...titles]] : [ancestors, controls]);
}

/** Only generated routes carry structural evidence. Explicit business flows keep their original policy. */
export function verifyNavigation(flow: Flow, nodes: UiNode[], position?: number) {
  const proof = flow.navigation!;
  const step = position === undefined ? undefined : flow.steps[position];
  const goal = flow.assert!.visible!, bundle = flow.app.bundleName;
  const observed = liveAnchor(nodes, step?.selector ?? goal, bundle, step?.action === "tap");
  invariant(observed === (position === undefined ? proof.destination : proof.anchors[position]), "FLOW_PRECONDITION_FAILED",
    "The learned screen or control changed. Inspect the current page before continuing.", { step: position ?? "destination" });
  invariant(step?.action !== "tap" || !select(nodes, anchorIdentity(goal, bundle)).length, "FLOW_PRECONDITION_FAILED",
    "The destination was already reached. No further navigation is allowed.", { already_satisfied: true });
}

function equivalent(dir: string, flow: Flow) {
  // Ignore labels and wait budgets. Eligibility already fixes the start, guards and action types.
  const route = (f: Flow) => digest([f.app, f.steps.map(s => [s.action, { ...s.selector, bundle: undefined }]),
    { ...f.assert!.visible, bundle: undefined }]);
  const wanted = route(flow);
  const ids = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith(".json")).map(f => f.name.slice(0, -5)) : [];
  for (const id of [flow.id, ...ids.filter(id => id !== flow.id)]) {
    let match: Flow | undefined;
    try {
      const snapshot = flowSnapshot(dir, id);
      if (!snapshot) continue;
      const saved = validateFlow(JSON.parse(snapshot.source), id);
      if (saved.navigation && route(saved) === wanted &&
          (!flow.navigation || digest(saved.navigation) === digest(flow.navigation))) match = saved;
    } catch (e) {
      if (!(e instanceof ToolError || e instanceof SyntaxError || e instanceof z.ZodError)) throw e;
      // Invalid unrelated files are not candidates. A conflicting name still blocks creation.
    }
    if (match) return match;
    invariant(id !== flow.id, "CONFLICT", "Flow ID already exists. Inspect it before navigating; learning never overwrites.", { id });
  }
}

export async function prepareLearning(request: Request, target: string, app: Flow["app"], steps: BatchStep[],
  assertion: { visible?: Selector; timeout_ms?: number }) {
  const { project, id, task_id, candidate_id } = request;
  invariant(request.navigation_only && flowId.test(id) && stableId(id) && !!task_id === !!candidate_id,
    "INVALID_INPUT", "Use a non-personal flow ID. Only on the second natural visit provide both task_id and candidate_id.", { action_sent: false });
  const bundle = app.bundleName;
  const goal = anchor(assertion.visible, bundle);
  const actions = steps.map((step, i) => {
    const selector = anchor(step.selector, bundle);
    invariant((step.op === "click" && !unsafeTap(selector) || step.op === "wait") &&
      Object.keys(step).every(k => ["op", "selector", "timeout_ms"].includes(k)), "INVALID_INPUT",
      "Learning is for navigation clicks and selector waits only", { step: i, action_sent: false });
    return { id: "s" + (i + 1), action: step.op === "click" ? "tap" : "waitVisible", selector, timeoutMs: step.timeout_ms ?? 10000 };
  });
  invariant(actions.some(step => step.action === "tap"), "INVALID_INPUT", "Read-only checks do not count as navigation", { action_sent: false });
  const start = actions[0]!.selector, dir = safeFlowDir(project);
  const flow = validateFlow({ version: 2, id, name: id, app, start: { mode: "attach" },
    requires: [{ visible: start }, { hidden: anchorIdentity(goal, bundle) }], steps: actions,
    assert: { visible: goal, timeoutMs: assertion.timeout_ms ?? 5000 } }, id);
  const route = digest([dir, target, flow]), key = digest([task_id, candidate_id]);
  for (const [k, entry] of candidates) if (entry.expires <= performance.now()) candidates.delete(k);
  const prior = candidates.get(key);
  invariant(!task_id || prior?.route === route, "CONFLICT",
    "Learning receipt expired, consumed or mismatched. Do not repeat input to save a flow.", { action_sent: false });
  if (prior) candidates.delete(key);
  const available = async () => invariant(!(await listDrafts(project)).some(d => d.id === id) && safeFlowDir(project) === dir,
    "CONFLICT", "Project changed or a recording owns this flow ID", { id });
  await available();
  const existing = equivalent(dir, flow);
  const anchors: string[] = [];
  let destination: string | undefined;
  const checkDestination = (nodes: UiNode[]) => {
    const evidence = liveAnchor(nodes, goal, bundle);
    invariant((!prior || prior.destination === evidence) && (!existing || existing.navigation!.destination === evidence),
      "FLOW_PRECONDITION_FAILED", "The destination control belongs to a different page. Inspect the current screen.");
    return evidence;
  };
  return {
    bundle,
    begin(nodes: UiNode[]) {
      if (select(nodes, anchorIdentity(goal, bundle)).length) {
        checkDestination(nodes);
        return false;
      }
      invariant(focusedWindow(nodes)?.bundle === bundle, "FLOW_PRECONDITION_FAILED",
        "Learning must start in the selected app.", { action_sent: false });
      return true;
    },
    check(nodes: UiNode[], selector: Selector, click: boolean) {
      const evidence = liveAnchor(nodes, selector, bundle, click);
      invariant(!existing || existing.navigation!.anchors[anchors.length] === evidence, "FLOW_PRECONDITION_FAILED",
        "The existing navigation no longer matches this screen. Inspect the saved route.", { action_sent: false });
      invariant(!prior || prior.anchors[anchors.length] === evidence, "FLOW_PRECONDITION_FAILED",
        "Navigation screen changed since the first visit. Inspect it before continuing.", { action_sent: false });
      invariant(!click || !select(nodes, anchorIdentity(goal, bundle)).length, "FLOW_PRECONDITION_FAILED",
        "The destination was reached before the next click. Do not resend.", { action_sent: false });
      anchors.push(evidence);
    },
    end(nodes: UiNode[]) {
      destination = checkDestination(nodes);
    },
    async finish(success: boolean, signal: AbortSignal) {
      if (!success || anchors.length !== actions.length || !destination || prior && prior.expires <= performance.now())
        return { status: "skipped", next: "No qualifying new destination. Check the action receipt; never repeat input to save." };
      const next = "On the next relevant task inspect ui_flow show and check the start before replay smart=auto.";
      try {
        signal.throwIfAborted();
        await available();
        signal.throwIfAborted();
        const guarded = validateFlow({ ...flow, navigation: { anchors, destination } }, id);
        const found = equivalent(dir, guarded);
        if (found) return { status: "existing", id: found.id, next };
        if (existing) return { status: "conflict", next: "The saved route changed. Inspect it without repeating input." };
        if (!prior) {
          const task_id = randomUUID(), candidate_id = randomUUID();
          if (candidates.size >= 64) candidates.delete(candidates.keys().next().value!);
          candidates.set(digest([task_id, candidate_id]), { route, anchors, destination, expires: performance.now() + 600000 });
          return { status: "candidate", task_id, candidate_id, id, expires_in_s: 600,
            next: "No write. Only if this same task naturally needs the route again, add both IDs to the same learn_flow. Never repeat just to save." };
        }
        await commitFlow(dir, id, JSON.stringify(guarded, null, 2) + "\n", signal);
        return { status: "saved", id, next };
      } catch (error) {
        signal.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        return { status: code === "CONFLICT" || code === "EEXIST" ? "conflict" : "error", code: code ?? "FLOW_WRITE_FAILED",
          next: "Navigation already completed. Inspect the project flow separately; do not repeat the actions." };
      }
    },
  };
}
export type NavigationLearning = Awaited<ReturnType<typeof prepareLearning>>;
