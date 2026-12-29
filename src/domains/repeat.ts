import { sha256 } from "../core/files.js";
import { unsafeTap } from "./flow-safety.js";
import type { ExecutedStep } from "./uibatch.js";
import type { BatchStep } from "./ui-input.js";

/** Small, in-memory suggestions only. A reusable prefix must start at a known launch.
 * Never learn input values, skip intervening actions or join taps across apps. */
interface History { bundle: string; runs: string[][]; current?: string[]; suggestions: Set<string>; singles: number; suggestedFrame?: boolean }
const histories = new Map<string, History>();
const MAX_RUNS = 5, MAX_STEPS = 30;

function history(target: string, bundle: string) {
  let h = histories.get(target);
  if (!h || h.bundle !== bundle) {
    if (!h && histories.size >= 32) histories.delete(histories.keys().next().value!);
    h = { bundle, runs: [], suggestions: new Set(), singles: 0 };
    histories.set(target, h);
  }
  return h;
}

/** Coach legacy callers once, even on a warm screen where a replay path is unknown.
 * Count successful calls only. Never store their parameters or suggest replaying them. */
export function batchAdvice(target: string, bundle: string | undefined, steps: Pick<BatchStep, "op" | "selector" | "idle_ms" | "x">[]) {
  if (!bundle) return;
  const timed = steps.some(s => s.op === "wait" && !s.selector && s.idle_ms === undefined);
  if (timed && steps.some(s => (s.op === "click" || s.op === "swipe") && !s.selector && s.x !== undefined)) {
    const h = history(target, bundle);
    if (h.suggestedFrame) return;
    h.suggestedFrame = true;
    return "If the next target needs an image, use ui observe smart=frame, then ui act smart=frame with its session_id and frame_id for ONE gesture in image pixels. Keep manual_setup on act only if set. Never reuse old coordinates. Stop the session when done.";
  }
  if (!steps.some(s => s.op === "click" && s.selector)) return;
  if (!timed && steps.length !== 1) return;
  const h = history(target, bundle);
  if (h.singles >= 2) return;
  h.singles = timed ? 2 : h.singles + 1;
  if (h.singles === 2) return "For the next known steps use one ui act smart=auto steps + assert on a distinct destination. Use selector waits instead of sleeps. For intermediate pictures add checkpoints (0-based) and screenshots=all. Keep manual_setup if set. Do not repeat completed steps.";
}

export function noteLaunch(target: string, bundle: string) {
  const h = history(target, bundle);
  if (h.current?.length) h.runs = [...h.runs, h.current.map(sha256)].slice(-MAX_RUNS);
  h.current = [];
}

export function breakPath(target: string) {
  const h = histories.get(target);
  if (h) h.current = undefined;
}

export function repeatHint(target: string, bundle: string | undefined, executed: ExecutedStep[]) {
  const h = histories.get(target);
  if (!h?.current) return;
  if (bundle !== h.bundle || !executed.length || h.current.length + executed.length > MAX_STEPS) return breakPath(target);
  for (const { action, selector, timeoutMs } of executed) {
    if (!selector || selector.bundle && selector.bundle !== bundle || !["click", "wait"].includes(action.action)) return breakPath(target);
    if (action.action === "click" && unsafeTap(selector) || selector.index !== undefined || selector.regex || selector.xpath ||
      [selector.text, selector.description, selector.id, selector.key].some(v => v && /@|\d{5}|token|secret|password/i.test(v))) return breakPath(target);
    const ordered = Object.fromEntries(Object.entries(selector).sort(([a], [b]) => a.localeCompare(b)));
    const key = JSON.stringify({ op: action.action, selector: ordered, timeout_ms: timeoutMs });
    if (key.length > 1500) return breakPath(target);
    h.current.push(key);
  }
  const now = h.current;
  if (now.length < 2 || !h.runs.length) return;
  const keys = now.map(sha256);
  if (!h.runs.some(run => keys.every((k, i) => run[i] === k))) return;
  const steps = now.map(k => JSON.parse(k) as BatchStep);
  if (steps.filter(s => s.op === "click").length < 2) return;
  const id = sha256(keys.join(""));
  if (h.suggestions.has(id)) return;
  if (h.suggestions.size >= MAX_STEPS) h.suggestions.delete(h.suggestions.values().next().value!);
  h.suggestions.add(id);
  return {
    note: "Repeated path. Never repeat to save. Next time check ui_flow list/show first. For two natural, pure navigation visits in one task use smart=auto stable keys + assert.visible + learn_flow. Explicit save_flow starts at launch. Review before then_flow.",
    steps,
  };
}
