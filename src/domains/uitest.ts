import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { saveArtifact } from "../core/artifacts.js";
import { database, writeState } from "../core/db.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { installStamp, launch, launchDeepLink, hilog } from "./device.js";
import { screenshot } from "./ui-media.js";
import type { BatchStep } from "./ui-input.js";
import { acceptAgreements, automaticResult, act, compact, compactTree, dumpTree, invalidate, waitFor, type Action, type ActionObservation, type AutomaticResult, type Selector } from "./ui.js";

/*
 * Host-driven UI test sessions (parity with deveco-code verify_ui / get_ui_verification_log /
 * save_ui_screenshot, without an embedded model): the host executes the natural-language plan
 * step by step; this module captures evidence per step (selected screenshots, element
 * summary, app log window) and records control assertions and host visual reviews.
 * A failed control assertion can never be overridden by a visual review.
 */

interface StepRecord extends AutomaticResult {
  n: number;
  checklist_item?: number;
  asserted?: boolean;
  kind: "act" | "assert" | "deeplink" | "observe" | "review";
  description?: string;
  action?: Action;
  selector?: Selector;
  passed?: boolean;
  detail?: unknown;
  before?: string; // screenshot artifact ids
  after?: string;
  elements?: string;
  elements_artifact?: string;
  log?: string;
  at: number;
}
export interface Review { checklist_item?: number; step: number; screenshot: string; requirement: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string }
type TestScope = { window?: number; display?: number; bundle?: string };
export interface TestSession {
  id: string;
  target: string;
  bundle?: string;
  scope?: TestScope;
  installation?: string;
  screenshots?: "all" | "final_and_issues" | "issues";
  installation_changed?: boolean;
  plan: string;
  checklist: string[];
  status: "running" | "passed" | "failed" | "inconclusive";
  started: number;
  finished?: number;
  steps: StepRecord[];
  reviews: Review[];
  logs: string[]; // artifact ids of per-step log windows
  report?: string;
}

async function load(id: string): Promise<TestSession> {
  const row = (await database()).prepare("SELECT data FROM ui_tests WHERE id=?").get(id) as { data: string } | undefined;
  invariant(row, "NOT_FOUND", `UI test ${id} not found`);
  return JSON.parse(row.data) as TestSession;
}
async function save(s: TestSession) {
  await writeState((db) => db.prepare("INSERT OR REPLACE INTO ui_tests(id,data,updated) VALUES(?,?,?)").run(s.id, JSON.stringify(s), Date.now()));
}

export async function testTarget(id: string) { return (await load(id)).target; }
export async function testBinding(id: string, signal?: AbortSignal) {
  const session = await load(id);
  invariant(session.status === "running", "CONFLICT", `Test ${id} is ${session.status}`);
  if (signal) await checkInstallation(session, signal);
  return session;
}

async function checkInstallation(session: TestSession, signal: AbortSignal) {
  if (!session.bundle) return;
  const current = await installStamp(session.target, session.bundle, signal);
  signal.throwIfAborted();
  if (session.installation && current === session.installation && !session.installation_changed) return;
  session.installation_changed = true;
  await save(session);
  throw new ToolError("EVIDENCE_MISSING", "The UI test's installed app identity changed or cannot be verified; start a new test");
}
function checklistItem(s: TestSession, item?: number) {
  const selected = item ?? (s.checklist.length === 1 ? 1 : undefined);
  invariant(selected && selected >= 1 && selected <= s.checklist.length, "INVALID_INPUT", "Pass checklist_item (1-based) from test_start for this assertion/review");
  return selected;
}
export function missingChecklist(s: Pick<TestSession, "checklist" | "steps" | "reviews">) {
  return s.checklist.map((requirement, index) => ({ checklist_item: index + 1, requirement })).filter(({ checklist_item }) =>
    !s.steps.some((st) => st.checklist_item === checklist_item && (st.kind === "assert" || st.asserted) && st.passed === true)
    && !s.reviews.some((r) => r.checklist_item === checklist_item && r.outcome === "passed"));
}

/** Split a natural-language plan into a checklist (numbered/bulleted lines, else sentences). */
export function checklist(plan: string): string[] {
  const lines = plan.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const marker = /^(\d+[.)、](?!\d)|[-*•])\s*/;
  const items = lines.filter((l) => marker.test(l)).map((l) => l.replace(marker, ""));
  if (items.length) return items.slice(0, 50);
  // A period inside a version, decimal, filename or URL is not a sentence boundary.
  return plan.split(/(?<=[。;；!?！？])\s*|(?<=\.)\s+/).map((s) => s.trim()).filter((s) => s.length > 1).slice(0, 50);
}

async function shot(target: string, signal?: AbortSignal, display?: number) {
  return (await screenshot(target, { width: 720, display, artifactOnly: true }, signal)).artifact_id;
}

// Retain the observed elements when shortening the reply. A new dump would be a different
// observation. Failure to save the additional evidence must not cause a gesture to be resent.
async function elementEvidence(nodes: Awaited<ReturnType<typeof dumpTree>>, bundle: string | undefined, limit: number) {
  const page = compactTree(nodes, { interactive: true, limit, bundle });
  if (!page.truncated) return { elements: page.tree };
  const full = await saveArtifact(compact(nodes, { interactive: true, limit: nodes.length, bundle }));
  return { elements: page.tree, elements_artifact: full.artifact_id };
}

export async function startTest(target: string, input: { limit?: number; screenshots?: TestSession["screenshots"]; plan: string; bundle?: string; ability?: string; module?: string; fresh_start?: boolean; scope?: TestScope }, signal: AbortSignal) {
  const installation = input.bundle ? await installStamp(target, input.bundle, signal) : undefined;
  invariant(!input.bundle || installation, "EVIDENCE_MISSING", "Cannot identify the installed test app");
  if (input.fresh_start) {
    invariant(input.bundle && input.ability, "INVALID_INPUT", "fresh_start requires project with a bundle and launch ability");
    await launch(target, input.bundle, input.ability, input.module, signal, { restart: true });
    const visible = await waitFor(target, { bundle: input.bundle }, "visible", 10000, signal, { autoAccept: true });
    invariant(visible.passed, "UI_NOT_FOUND", "The restarted app did not become visible", { bundle: input.bundle, observation: visible });
  }
  const s: TestSession = {
    id: `t_${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
    target, bundle: input.bundle, scope: input.scope ?? { bundle: input.bundle }, installation, plan: input.plan, checklist: checklist(input.plan),
    screenshots: input.screenshots ?? "final_and_issues", status: "running", started: Date.now(), steps: [], reviews: [], logs: [],
  };
  const baseline = s.screenshots === "all" ? await shot(target, signal, s.scope?.display) : undefined;
  const nodes = await dumpTree(target, signal, s.scope);
  invariant(!input.bundle || await installStamp(target, input.bundle, signal) === installation, "EVIDENCE_MISSING", "Installed app changed during the UI baseline");
  const evidence = await elementEvidence(nodes, input.bundle, input.limit ?? 120);
  s.steps.push({ n: 0, kind: "observe", description: "baseline", after: baseline, ...evidence, at: Date.now() });
  await save(s);
  return {
    test_id: s.id, screenshots: s.screenshots, installation, checklist: s.checklist, baseline_screenshot: baseline, ...evidence,
    next: "Combine op + visible/hidden per test_step. Use review with step for saved images, then test_finish.",
  };
}

export function validateDeepLink(value: string) {
  const route = URL.canParse(value) ? new URL(value) : undefined;
  invariant(route && /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+\//.test(value) && !/[\x00-\x20\x7f\\]/.test(value) &&
    !/^(?:ohos|https?:|file:)/.test(route.protocol) && !route.username && !route.password && !route.port && !route.hash && route.pathname.length > 1,
  "INVALID_INPUT", "Use a custom-scheme URI with a host and path. Omit credentials, ports and fragments");
}

export async function testStep(s: TestSession, step: { capture?: boolean; limit?: number; checklist_item?: number; description?: string; command?: BatchStep; uri?: string;
  assert?: { visible?: Selector; hidden?: Selector; timeout_ms?: number }; scope?: TestScope }, signal: AbortSignal) {
  invariant(step.command || step.assert || step.uri, "INVALID_INPUT", "Pass op, uri, visible or hidden");
  if (step.uri !== undefined) {
    invariant(!step.command && s.bundle, "INVALID_INPUT", "Deep links need a bundled test session. Omit op");
    validateDeepLink(step.uri);
  }
  const item = step.assert ? checklistItem(s, step.checklist_item) : step.checklist_item;
  const scope = step.uri ? { bundle: s.bundle } : step.scope ?? s.scope ?? { bundle: s.bundle };
  const started = Date.now();
  const record: StepRecord = { n: s.steps.length, checklist_item: item, asserted: !!step.assert, kind: step.uri ? "deeplink" : step.command ? "act" : "assert", description: step.description, selector: step.command?.selector, at: started };
  const frame: ActionObservation = { window: scope.window, display: scope.display };
  let actionCompleted = false;
  let errors: string[] = [];
  try {
    const consent = step.command && scope.window === undefined ? await acceptAgreements(s.target, signal, undefined, 0, scope.display) : undefined;
    if (consent) Object.assign(record, automaticResult(consent.accepted));
    if (s.screenshots === "all" && (step.uri || step.command)) record.before = await shot(s.target, signal, scope.display);
    if (step.uri) {
      await launchDeepLink(s.target, s.bundle!, step.uri, signal);
      actionCompleted = true;
      invalidate(s.target);
      const visible = await waitFor(s.target, { bundle: s.bundle }, "visible", step.assert?.timeout_ms ?? 5000, signal, { scope, observation: frame });
      invariant(visible.passed, "EVIDENCE_MISSING", "The route was accepted but the session app did not become visible");
    } else if (step.command) {
      const { buildAction, observedAppWindow } = await import("./uibatch.js");
      const prepared = record.before ? undefined : consent?.nodes;
      const { action } = await buildAction({ ...step.command, ...scope }, s.target, signal, prepared);
      record.action = action;
      // Absence and multi-window checks always require the separately scoped tree.
      const actionFrame: ActionObservation = scope.bundle ? {} : frame;
      actionFrame.nodes = prepared;
      const goal = step.assert?.visible;
      const performed = await act(s.target, action, signal, false, actionFrame, goal && { ...goal, bundle: scope.bundle ?? goal.bundle });
      if (scope.bundle && goal && scope.window === undefined && scope.display === undefined)
        frame.nodes = observedAppWindow(actionFrame.nodes, scope.bundle, goal);
      actionCompleted = true;
      Object.assign(record, automaticResult(record, performed));
    }
    record.passed = true;
    if (step.assert) {
      const selector = (step.assert.visible ?? step.assert.hidden)!;
      const verdict = await waitFor(s.target, selector, step.assert.visible ? "visible" : "hidden", step.assert.timeout_ms ?? 5000, signal, { autoAccept: scope.window === undefined, scope, observation: frame });
      record.passed = verdict.passed;
      record.detail = verdict;
      Object.assign(record, automaticResult(record, verdict));
    }
    const nodes = frame.nodes ?? await dumpTree(s.target, signal, scope);
    if (step.capture || !record.passed || s.screenshots === "all" || (actionCompleted && s.screenshots !== "issues"))
      record.after = await shot(s.target, signal, scope.display);
    Object.assign(record, await elementEvidence(nodes, s.bundle, step.limit ?? 80));
    if (s.bundle) {
      const log = await hilog(s.target, { bundle: s.bundle, from: `${Date.now() - started + 500}ms`, lines: 400 }, signal);
      if (log.lines) {
        record.log = "artifact_id" in log ? log.artifact_id : (await saveArtifact(log.tail)).artifact_id;
        s.logs.push(record.log);
        errors = log.errors.slice(-5);
      }
    }
    await checkInstallation(s, signal);
  } catch (error) {
    const cause = errorResult(error);
    record.passed = false;
    let captureError;
    if (step.command && !record.action && !signal.aborted && ["UI_NOT_FOUND", "UI_AMBIGUOUS"].includes(cause.code)) {
      try { record.after = await shot(s.target, signal, scope.display); }
      catch (failure) { captureError = errorResult(failure); }
    }
    record.detail = {
      ...(captureError && { capture_error: captureError }),
      ...(step.command && !record.action && { action_completed: false }),
      error: cause,
      ...(record.detail ? { assertion: record.detail } : {}),
      ...(actionCompleted || cause.details?.action_completed ? { action_completed: true } : {}),
    };
  }
  s.steps.push(record);
  await save(s);
  signal.throwIfAborted();
  return {
    step: record.n, passed: record.passed, detail: record.detail, after_screenshot: record.after,
    elements: record.elements, elements_artifact: record.elements_artifact, ...automaticResult(record),
    ...(errors.length ? { app_errors: errors } : {}),
  };
}

export async function review(s: TestSession, input: { step?: number; checklist_item?: number; requirement?: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string; review_id?: number; display?: number }, signal: AbortSignal) {
  if (input.outcome !== undefined) {
    const index = input.review_id ?? s.reviews.findIndex((r) => r.outcome === undefined);
    const pending = s.reviews[index];
    invariant(pending && pending.outcome === undefined, "NOT_FOUND", "No pending review to complete");
    pending.outcome = input.outcome;
    pending.reason = input.reason?.slice(0, 2000);
    s.steps.push({ n: s.steps.length, kind: "review", description: pending.requirement, passed: input.outcome === "passed", detail: { outcome: input.outcome, reason: pending.reason }, after: pending.screenshot, at: Date.now() });
    await save(s);
    return { review_id: index, recorded: input.outcome };
  }
  invariant(input.requirement, "INVALID_INPUT", "requirement is required to start a review (what the screen must look like)");
  const item = checklistItem(s, input.checklist_item);
  let id: string, data: string, mime: string;
  if (input.step !== undefined) {
    const record = s.steps[input.step];
    invariant(record && record.kind !== "review" && record.after, "EVIDENCE_MISSING", "No screenshot for this step. Historical reviews never recapture.");
    const image = await (await import("../core/artifacts.js")).readArtifact(record.after, {}, signal);
    invariant("image" in image && image.image, "EVIDENCE_MISSING", "Missing step image");
    id = record.after; data = image.image; mime = image.mime;
  } else {
    const shot = await screenshot(s.target, { width: 1080, display: input.display ?? s.scope?.display }, signal);
    await checkInstallation(s, signal);
    id = shot.artifact_id; data = shot.data; mime = shot.mime;
  }
  s.reviews.push({ checklist_item: item, step: input.step ?? s.steps.length, screenshot: id, requirement: input.requirement });
  await save(s);
  return {
    review_id: s.reviews.length - 1, requirement: input.requirement,
    instruction: "Judge the attached screenshot against the requirement, then call ui action=review with outcome=passed|failed|insufficient and reason",
    source: input.step === undefined ? "live" : "saved", step: input.step, artifact_id: id, _image: { data, mime },
  };
}

export async function finishTest(testId: string) {
  const s = await load(testId);
  const failedControl = s.steps.filter((st) => (st.kind === "act" || st.kind === "assert" || st.kind === "deeplink") && st.passed === false);
  const failedReview = s.reviews.filter((r) => r.outcome === "failed");
  const unresolved = s.reviews.filter((r) => r.outcome === undefined || r.outcome === "insufficient");
  const assertions = s.steps.filter((st) => st.kind === "assert" || st.asserted).length;
  const missing = missingChecklist(s);
  const missingInstallation = s.installation_changed || s.status === "running" && s.bundle && !s.installation;
  if (s.status === "running") {
    s.status = failedControl.length || failedReview.length ? "failed" : missingInstallation || missing.length || unresolved.length || (assertions === 0 && s.reviews.length === 0) ? "inconclusive" : "passed";
    s.finished = Date.now();
    const md = [
    `# UI test ${s.id}: ${s.status.toUpperCase()}`, "", `Device: ${s.target}${s.bundle ? `  App: ${s.bundle}` : ""}`, `Duration: ${Math.round((s.finished - s.started) / 1000)}s`, "",
    ...(s.installation ? [`Installation: ${s.installation}`, ""] : []),
    "## Plan", s.plan, "", "## Steps",
    ...s.steps.map((st) => `- #${st.n} [${st.kind}] ${st.passed === undefined ? "" : st.passed ? "PASS" : "FAIL"} ${st.description ?? ""} ${st.action ? JSON.stringify(st.action) : ""} ${st.detail ? JSON.stringify(st.detail).slice(0, 300) : ""}`.trim()),
    "", "## Visual reviews",
    ...s.reviews.map((r, i) => `- R${i} ${r.outcome ?? "PENDING"}: ${r.requirement}${r.reason ? ` — ${r.reason}` : ""}`),
    ].join("\n");
    s.report = (await saveArtifact(md, "text/markdown")).artifact_id;
    await save(s);
  }
  return {
    test_id: s.id, status: s.status, installation: s.installation, steps: s.steps.length, failed_steps: failedControl.map((st) => st.n), failed_reviews: failedReview.length,
    checklist_coverage: { total: s.checklist.length, completed: s.checklist.length - missing.length, missing },
    unresolved_reviews: unresolved.length, report_artifact: s.report,
    ...(s.status === "inconclusive" ? { hint: missingInstallation ? "Start a new test against a verified installation" : assertions === 0 && !s.reviews.length ? "No assertion or review was recorded: a test needs evidence" : "Complete missing checklist assertions and pending/insufficient reviews" } : {}),
  };
}

export async function testLog(testId: string, options: { grep?: string; max_chars?: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const s = await load(testId);
  const { readArtifact } = await import("../core/artifacts.js");
  const parts: string[] = [];
  for (const id of s.logs) {
    const page = await readArtifact(id, { grep: options.grep, limit: 2000 }, signal);
    invariant("content" in page, "EVIDENCE_MISSING", "Test log artifact is not readable text", { artifact_id: id });
    parts.push(String(page.content));
  }
  const text = parts.join("\n");
  const max = options.max_chars === -1 ? Infinity : options.max_chars ?? 5000;
  return { test_id: s.id, chars: text.length, truncated: text.length > max, log: text.length > max ? text.slice(-max) : text };
}

/** Export step screenshots + report into a directory (absolute path). */
export async function exportTest(testId: string, directory: string, signal?: AbortSignal) {
  invariant(path.isAbsolute(directory), "INVALID_INPUT", "directory must be an absolute path");
  const s = await load(testId);
  if (!s.report) throw new ToolError("CONFLICT", "Finish the test first (ui action=test_finish)");
  const db = await database();
  const { writeExport } = await import("../core/artifacts.js");
  const files: string[] = [];
  const images = new Map<string, { file: string; mime: "image/jpeg" | "image/png" }>();
  const missing = new Set<string>();
  const copy = async (id: string | undefined, name: string) => {
    if (!id) return;
    signal?.throwIfAborted();
    const row = db.prepare("SELECT file,mime FROM artifacts WHERE id=?").get(id) as { file: string; mime: string } | undefined;
    if (!row || !fs.existsSync(row.file)) { missing.add(id); return; }
    if (row.mime === "image/jpeg" || row.mime === "image/png") images.set(id, { file: row.file, mime: row.mime });
    const out = path.join(directory, `${name}${path.extname(row.file)}`);
    files.push(await writeExport(out, (temporary) => fs.promises.copyFile(row.file, temporary, fs.constants.COPYFILE_EXCL)));
  };
  for (const st of s.steps) {
    const prefix = `step${String(st.n).padStart(2, "0")}`;
    await copy(st.before, `${prefix}-before`);
    await copy(st.after, `${prefix}-after`);
    await copy(st.elements_artifact, `${prefix}-elements`);
  }
  for (const [i, review] of s.reviews.entries()) await copy(review.screenshot, `review${i}`);
  await copy(s.report, "report");
  files.push(await writeExport(path.join(directory, "test.json"), (temporary) => fs.promises.writeFile(temporary, JSON.stringify(s, null, 2), { flag: "wx" })));
  const { writeUiReport } = await import("./ui-report.js");
  const uncovered = new Set(missingChecklist(s).map(item => item.checklist_item));
  files.push(await writeExport(path.join(directory, "report.html"), temporary => writeUiReport(temporary, s, uncovered, images, signal)));
  return { exported: files.length, directory, files: files.map((f) => path.basename(f)), html: "report.html",
    ...(missing.size ? { missing_artifacts: [...missing] } : {}) };
}
