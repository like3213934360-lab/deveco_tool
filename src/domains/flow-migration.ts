import fs from "node:fs";
import { z } from "zod";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { proposeMigration, selectorSlots, validateFlow, type Flow } from "./flows.js";
import { commitFlow, flowSnapshot, safeFlowDir } from "./flow-storage.js";
import { unsafeTap } from "./flow-safety.js";

type Selection = { project: string; id?: string; ids?: string[]; review_sha256?: string };
type Item = {
  id: string; status: "ready" | "blocked" | "unchanged" | "written"; reasons?: string[];
  from?: number; fields?: Record<string, string>; review?: string[]; start?: string;
  steps?: number; actions?: string[]; has_assert?: boolean;
};

// JSON.parse keeps only the last occurrence. Never promote a file with ambiguous constraints.
function duplicateKeys(source: string) {
  const objects: Set<string>[] = [];
  for (const [token, colon] of source.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (colon) {
      const name: string = JSON.parse(token.slice(0, -colon.length));
      if (objects.at(-1)!.has(name)) return true;
      objects.at(-1)!.add(name);
    }
  }
  return false;
}

function barriers(flow: Flow) {
  const reasons = new Set<string>();
  if (Object.keys(flow.variables).length) reasons.add("INPUT_VARIABLES");
  if (!flow.assert?.visible) reasons.add("NO_POSITIVE_DESTINATION");
  for (const step of flow.steps) {
    if (!["tap", "waitVisible", "waitHidden", "assertVisible", "assertHidden"].includes(step.action))
      reasons.add("NOT_NAVIGATION");
    if (step.point || step.gesture || step.fragile) reasons.add("COORDINATE_OR_FRAGILE");
    if (step.action === "tap" && [step.selector, ...step.alternates ?? []].some(s => s && unsafeTap(s)))
      reasons.add("POSSIBLE_SIDE_EFFECT");
  }
  for (const { selectors } of selectorSlots(flow)) for (const s of selectors) if (s) {
    if (s.bundle && s.bundle !== flow.app.bundleName) reasons.add("CROSS_APP");
    if (s.xpath || s.regex || s.index !== undefined || ![s.text, s.description, s.id, s.key].some(v => v?.trim()) ||
        s.state === "covered" || s.state === "present") reasons.add("AMBIGUOUS_SELECTOR");
  }
  return [...reasons];
}

function inspect(dir: string, id: string): { item: Item; original?: ReturnType<typeof flowSnapshot>; content?: string } {
  let original: ReturnType<typeof flowSnapshot>;
  const blocked = (reason: string) => ({ item: { id, status: "blocked", reasons: [reason] } as Item, original });
  try {
    original = flowSnapshot(dir, id);
    if (!original) return blocked("MISSING_FILE");
    const raw: unknown = JSON.parse(original.source);
    if (duplicateKeys(original.source)) return blocked("DUPLICATE_FIELD");
    const change = proposeMigration(raw, id);
    if (!change) {
      validateFlow(raw, id);
      return { item: { id, status: "unchanged" } as Item, original };
    }
    const { candidate, proposal: { from, fields, review } } = change;
    const reasons = candidate && !review.length ? barriers(candidate) : ["UNSUPPORTED_CONSTRAINT"];
    const item: Item = { id, from, fields, review, status: reasons.length ? "blocked" : "ready", reasons,
      ...(candidate && { start: candidate.start.mode, steps: candidate.steps.length, has_assert: !!candidate.assert,
        actions: [...new Set(candidate.steps.map(step => step.action))] }) };
    return { item, original, ...(!reasons.length && { content: JSON.stringify(candidate, null, 2) + "\n" }) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) return blocked("INVALID_FLOW");
    if (error instanceof ToolError) return blocked(error.code);
    throw error;
  }
}

/** Read-only by default. Bind authorization to the exact project, selection, originals and replacements. */
export async function migrateFlows(input: Selection, signal: AbortSignal) {
  invariant(!input.id || !input.ids, "INVALID_INPUT", "Choose id or ids, not both");
  const dir = safeFlowDir(input.project);
  const ids = (input.id ? [input.id] : input.ids?.slice() ?? (fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)) : [])).sort();
  invariant(ids.length <= 100 && new Set(ids).size === ids.length, "INVALID_INPUT", "Select up to 100 distinct flow IDs with ids");
  const plans = ids.map(id => {
    signal.throwIfAborted();
    const { item, original, content } = inspect(dir, id);
    return { item, revision: original && { sha256: original.sha256, mode: original.mode }, replacement: content && sha256(content) };
  });
  const review_sha256 = sha256(JSON.stringify([dir, input.id ? "one" : input.ids ? "ids" : "all", plans]));
  const flows = plans.map(p => p.item), ready = plans.filter(p => p.item.status === "ready");
  const written: string[] = [];
  if (input.review_sha256) {
    invariant(input.review_sha256 === review_sha256, "CONFLICT", "Selection or contents changed. Preview again before applying.", { written });
    for (const { item, replacement, revision } of ready) {
      try {
        signal.throwIfAborted();
        const { content } = inspect(dir, item.id);
        invariant(content && revision && sha256(content) === replacement, "CONFLICT", "Migration changed since review");
        await commitFlow(dir, item.id, content, signal, revision);
        written.push(item.id);
        item.status = "written";
      } catch (error) {
        throw new ToolError(error instanceof ToolError ? error.code : signal.aborted ? "CANCELLED" : "FLOW_WRITE_FAILED",
          "Migration stopped. Review the written IDs and preview remaining files again.", { stopped_at: item.id, written });
      }
    }
  }
  const next = written.length
    ? "Offline write only. Run ui_flow check(project,id) without target, then show(project,id) to compare the original constraints. Review blocked files separately."
    : ready.length
      ? "No writes. Review all ready changes. If authorized, pass the same selection and review_sha256. Blocked files remain untouched."
      : "No writes or device action. Review blocked files manually. Check the start screen before replaying any saved flow.";
  return { mode: input.review_sha256 ? "apply" : "preview", review_sha256, total: plans.length, ready: ready.length,
    blocked: flows.filter(item => item.status === "blocked").length, written: written.length, next, flows };
}
