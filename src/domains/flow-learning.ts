import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { listDrafts, validateFlow, type Flow } from "./flows.js";
import { unsafeTap } from "./flow-safety.js";
import { commitFlow, flowSnapshot, safeFlowDir } from "./flow-storage.js";
import { flowId, type Selector } from "./selectors.js";
import { select, type UiNode } from "./ui.js";
import type { BatchStep } from "./ui-input.js";
import { focusedWindow, usable } from "./ui-visibility.js";

type Request = { project: string; id: string; navigation_only: true; task_id?: string; candidate_id?: string };
type Candidate = { route: string; anchors: string[]; destination: string; expires: number };
// No chronology-based attribution. Each pair of receipts is process-local, expiring and single-use.
// Neither screen labels, user inputs, selectors, target nor project path are cached.
const candidates = new Map<string, Candidate>();
const digest = (value: unknown) => sha256(JSON.stringify(value));
const stableId = (s: string) => /^[a-z_][\w.:-]{0,79}$/i.test(s) && !/\d{5}|[a-f0-9]{16}|password|secret|token|credential/i.test(s);

function anchor(selector: Selector | undefined, bundle: string) {
  invariant(selector && !!selector.key !== !!selector.id && (!selector.bundle || selector.bundle === bundle) &&
    [selector.key, selector.id, selector.within, selector.type].every(s => s === undefined || stableId(s)) &&
    (!selector.state || ["visible", "actionable"].includes(selector.state)) &&
    Object.keys(selector).every(key => ["key", "id", "type", "within", "bundle", "enabled", "clickable", "state"].includes(key)),
    "INVALID_INPUT", "Learning needs unique stable ArkUI keys or symbolic IDs in the selected app. Omit text, private values and positions.", { action_sent: false });
  return selector;
}

function identity(selector: Selector, bundle: string): Selector {
  return selector.key ? { key: selector.key, bundle } : { id: selector.id, bundle };
}

function liveAnchor(nodes: UiNode[], selector: Selector, bundle: string, tap = false) {
  const window = focusedWindow(nodes);
  const matches = select(nodes, identity(selector, bundle));
  const node = matches[0];
  invariant(window?.bundle === bundle && matches.length === 1 && node && node.window === window.window && !node.covered_by &&
    select(nodes, selector).length === 1 && (!tap || usable(node)), "FLOW_PRECONDITION_FAILED",
    "Learning requires exactly one matching control in the focused app window", { matches: matches.length });
  if (tap) {
    // A labelled child may dispatch through a button, and a button may carry its label on a child.
    const veto = (n: UiNode) => unsafeTap({ type: n.type, key: n.key ?? undefined, id: n.id ?? undefined, text: n.text,
      description: n.description, checkable: !!n.checkable, checked: n.checked || undefined });
    let risky = veto(node);
    for (let n = node; !risky && !n.clickable && n.parent !== null;) {
      n = nodes[n.parent]!;
      risky = veto(n);
    }
    for (let i = node.i + 1; !risky && nodes[i] && nodes[i]!.depth > node.depth; i++) risky = veto(nodes[i]!);
    invariant(!risky, "FLOW_PRECONDITION_FAILED", "Possible state change. Do not learn this action.", { action_sent: false });
  }
  const ancestors = [];
  for (let n: UiNode | undefined = node; n; n = n.parent === null ? undefined : nodes[n.parent])
    ancestors.push([n.type, n.key, n.page]);
  return digest(ancestors);
}

function equivalent(dir: string, flow: Flow) {
  const route = (f: Flow) => digest([f.app, f.start, f.requires, f.variables, f.steps.map(({ id, ...step }) => step), f.assert]);
  const wanted = route(flow);
  const ids = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true })
    .filter(f => f.isFile() && f.name.endsWith(".json")).map(f => f.name.slice(0, -5)) : [];
  for (const id of [flow.id, ...ids.filter(id => id !== flow.id)]) {
    let match = false;
    try {
      const snapshot = flowSnapshot(dir, id);
      if (!snapshot) continue;
      match = route(validateFlow(JSON.parse(snapshot.source), id)) === wanted;
    } catch (e) {
      if (!(e instanceof ToolError || e instanceof SyntaxError || e instanceof z.ZodError)) throw e;
      // Invalid unrelated files are not candidates. A conflicting name still blocks creation.
    }
    if (match) return id;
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
    requires: [{ visible: start }, { hidden: identity(goal, bundle) }], steps: actions,
    assert: { visible: goal, timeoutMs: assertion.timeout_ms ?? 5000 } }, id);
  const route = digest([dir, target, flow]), key = digest([task_id, candidate_id]);
  for (const [k, entry] of candidates) if (entry.expires <= performance.now()) candidates.delete(k);
  const prior = candidates.get(key);
  invariant(!task_id || prior?.route === route, "CONFLICT",
    "Learning receipt expired, consumed or mismatched. Do not repeat input to save a flow.", { action_sent: false });
  if (prior) candidates.delete(key);
  invariant(!(await listDrafts(project)).some(d => d.id === id), "CONFLICT", "A recording already owns this flow ID", { action_sent: false });
  const existing = equivalent(dir, flow);
  const anchors: string[] = [];
  let destination: string | undefined;
  return {
    bundle,
    begin(nodes: UiNode[]) {
      if (select(nodes, identity(goal, bundle)).length) {
        liveAnchor(nodes, goal, bundle);
        return false;
      }
      invariant(focusedWindow(nodes)?.bundle === bundle, "FLOW_PRECONDITION_FAILED",
        "Learning must start in the selected app.", { action_sent: false });
      return true;
    },
    check(nodes: UiNode[], selector: Selector, click: boolean) {
      const evidence = liveAnchor(nodes, selector, bundle, click);
      invariant(!prior || prior.anchors[anchors.length] === evidence, "FLOW_PRECONDITION_FAILED",
        "Navigation screen changed since the first visit. Inspect it before continuing.", { action_sent: false });
      invariant(!click || !select(nodes, identity(goal, bundle)).length, "FLOW_PRECONDITION_FAILED",
        "The destination was reached before the next click. Do not resend.", { action_sent: false });
      anchors.push(evidence);
    },
    end(nodes: UiNode[]) {
      destination = liveAnchor(nodes, goal, bundle);
    },
    async finish(success: boolean, signal: AbortSignal) {
      if (!success || anchors.length !== actions.length || !destination || prior && (prior.destination !== destination || prior.expires <= performance.now()))
        return { status: "skipped", next: "No qualifying new destination. Check the action receipt; never repeat input to save." };
      const next = "On the next relevant task inspect ui_flow show and check the start before replay smart=auto.";
      try {
        signal.throwIfAborted();
        const found = existing ?? equivalent(dir, flow);
        if (found) return { status: "existing", id: found, next };
        if (!prior) {
          const task_id = randomUUID(), candidate_id = randomUUID();
          if (candidates.size >= 64) candidates.delete(candidates.keys().next().value!);
          candidates.set(digest([task_id, candidate_id]), { route, anchors, destination, expires: performance.now() + 600000 });
          return { status: "candidate", task_id, candidate_id, id, expires_in_s: 600,
            next: "No write. Only if this same task naturally needs the route again, add both IDs to the same learn_flow. Never repeat just to save." };
        }
        await commitFlow(dir, id, JSON.stringify(flow, null, 2) + "\n", signal);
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
