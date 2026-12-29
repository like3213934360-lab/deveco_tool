import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { lookupArtifact, readArtifact, saveArtifact } from "../core/artifacts.js";
import { database, writeState } from "../core/db.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { fileSha256, sha256 } from "../core/files.js";
import { permissionDecision } from "./agreements.js";
import { installStamp, launch, launchDeepLink, hilog } from "./device.js";
import type { checkLayout } from "./layout.js";
import { screenshot } from "./ui-media.js";
import type { BatchStep } from "./ui-input.js";
import { matchesBundle } from "./ui-query.js";
import { task } from "./ui-task.js";
import { focusedWindow } from "./ui-visibility.js";
import { automaticResult, act, compact, compactTree, dumpTree, invalidate, treeSignature, visibleWindow, waitFor, type Action, type ActionObservation, type AutomaticResult, type Selector, type UiNode } from "./ui.js";

/*
 * Host-driven UI test sessions (parity with deveco-code verify_ui / get_ui_verification_log /
 * save_ui_screenshot, without an embedded model): the host executes the natural-language plan
 * step by step; this module captures evidence per step (selected screenshots, element
 * summary, app log window) and records control assertions and host visual reviews.
 * A failed control assertion can never be overridden by a visual review.
 */

type Layout = ReturnType<typeof checkLayout>;
interface StepRecord extends AutomaticResult {
  n: number;
  checklist_item?: number;
  asserted?: boolean;
  kind: "act" | "assert" | "deeplink" | "observe" | "review" | "batch" | "replay" | "layout";
  checkpoint?: number;
  assertion_step?: number;
  layout?: Layout;
  unconfirmed?: boolean;
  description?: string;
  action?: Action;
  selector?: Selector;
  passed?: boolean;
  detail?: unknown;
  before?: string; // screenshot artifact ids
  after?: string;
  after_sha256?: string;
  elements?: string;
  elements_artifact?: string;
  log?: string;
  at: number;
}
export interface Review { id?: number; checklist_item?: number; step: number; screenshot: string; image_sha256?: string; requirement: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string; unconfirmed?: boolean }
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
  invariant(selected && Number.isInteger(selected) && selected >= 1 && selected <= s.checklist.length, "INVALID_INPUT", "Pass checklist_item (1-based) from test_start for this assertion/review");
  return selected;
}
const failedControl = (st: StepRecord) => st.kind !== "review" && st.passed === false;
export function missingChecklist(s: Pick<TestSession, "checklist" | "steps" | "reviews">) {
  return s.checklist.map((requirement, index) => ({ checklist_item: index + 1, requirement })).filter(({ checklist_item }) =>
    s.steps.some(st => st.checklist_item === checklist_item && (failedControl(st) || st.unconfirmed)) ||
    (!s.steps.some(st => st.checklist_item === checklist_item && (st.kind === "assert" || st.asserted) && st.passed === true && !st.unconfirmed)
      && !s.reviews.some(r => r.checklist_item === checklist_item && r.outcome === "passed" && !r.unconfirmed)));
}

/** Split a natural-language plan into a checklist (numbered/bulleted lines, else sentences). */
export function checklist(plan: string): string[] {
  const lines = plan.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const marker = /^(\d+[.)、](?!\d)|[-*•])\s*/;
  // A period inside a version, decimal, filename or URL is not a sentence boundary.
  const items = lines.some(line => marker.test(line)) ? lines.map(l => l.replace(marker, ""))
    : lines.flatMap(line => line.split(/(?<=[。;；!?！？])\s*|(?<=\.)\s+/).map(s => s.trim()).filter(Boolean));
  invariant(items.length && items.length <= 50 && items.every(Boolean), "INVALID_INPUT", "Supply 1–50 non-empty checklist items. Split longer plans into separate tests.");
  return items;
}

async function imageDigest(id: string) {
  const { file, mime } = await lookupArtifact(id);
  invariant(mime === "image/jpeg" || mime === "image/png", "EVIDENCE_MISSING", "Expected a recorded screenshot");
  return fileSha256(file);
}

async function evidenceImage(id: string) {
  return { after: id, after_sha256: await imageDigest(id) };
}

function guardPrompt(nodes: UiNode[], effects?: Record<string, unknown>) {
  const decision = permissionDecision(nodes);
  if (decision && !decision.allowed) throw new ToolError("UI_PERMISSION_BLOCKED", "Resolve the prompt before continuing the test.",
    { reason: decision.reason, window: decision.window, ...effects }, "Inspect the prompt and prior action receipt. Do not repeat completed input.");
}

function guardScope(nodes: UiNode[], scope: TestScope) {
  guardPrompt(nodes);
  if (scope.window === undefined) return;
  const window = String(scope.window);
  invariant(nodes.some(n => n.window === window) && nodes.every(n => n.window === null || n.window === window),
    "EVIDENCE_MISSING", "The scoped layout does not identify the selected window");
}

// A screenshot covers a display. A non-focused split-screen window is valid only
// when its own layout is also exposed in that display's merged tree.
function windowLayout(nodes: UiNode[], scope: TestScope) {
  const owned = nodes.filter(n => n.window === String(scope.window) && (!scope.bundle || n.bundle === scope.bundle));
  invariant(owned.some(n => n.visible !== false && !n.covered_by && n.rect && n.rect.x2 > n.rect.x1 && n.rect.y2 > n.rect.y1) &&
    owned.every(n => n.attributes?.displayId == null || scope.display === undefined || String(n.attributes.displayId) === String(scope.display)),
    "EVIDENCE_MISSING", "The selected window is not visibly identified on this display");
  return treeSignature(owned, true);
}

async function captureWindow<T>(target: string, scope: TestScope, signal: AbortSignal, capture: () => Promise<T>,
  observed?: UiNode[], displayTree?: UiNode[]) {
  if (scope.window === undefined) return capture();
  const read = async (scoped?: UiNode[], display?: UiNode[]) => {
    scoped ??= await dumpTree(target, signal, scope);
    display ??= await dumpTree(target, signal, { display: scope.display });
    guardScope(scoped, scope);
    guardPrompt(display);
    const layout = windowLayout(scoped, scope);
    invariant(layout === windowLayout(display, scope),
      "EVIDENCE_MISSING", "The selected window layout does not match the display. Do not repeat input.");
    return layout;
  };
  const before = await read(observed, displayTree);
  const image = await capture();
  invariant(before === await read(), "EVIDENCE_MISSING", "The selected window changed during capture. Do not repeat input.");
  return image;
}

async function shot(target: string, signal: AbortSignal, scope: TestScope, observed?: UiNode[], displayTree?: UiNode[]) {
  const image = await captureWindow(target, scope, signal,
    () => screenshot(target, { width: 720, display: scope.display, artifactOnly: true }, signal), observed, displayTree);
  return image.artifact_id;
}

// A digest protects a stored file. Independently bracket the actual capture
// with the foreground app, window and screen state it is meant to document.
export async function verifyCapturedScreen(target: string, before: UiNode[], bundle: string, signal: AbortSignal, display?: number) {
  const after = await dumpTree(target, signal, { display });
  requireTestScreen(after, bundle);
  const signature = (nodes: UiNode[]) => treeSignature(nodes.filter(n => n.bundle === bundle));
  invariant(signature(before) === signature(after), "EVIDENCE_MISSING",
    "The test screen changed during capture. Do not reuse this image or repeat input.");
}

export function requireTestScreen(nodes: UiNode[], bundle: string) {
  guardPrompt(nodes);
  invariant(focusedWindow(nodes)?.bundle === bundle, "EVIDENCE_MISSING", "Cannot verify the test app in the foreground");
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
  const items = checklist(input.plan);
  const installation = input.bundle ? await installStamp(target, input.bundle, signal) : undefined;
  invariant(!input.bundle || installation, "EVIDENCE_MISSING", "Cannot identify the installed test app");
  if (input.fresh_start) {
    invariant(input.bundle && input.ability, "INVALID_INPUT", "fresh_start requires project with a bundle and launch ability");
    guardPrompt(await dumpTree(target, signal));
    await launch(target, input.bundle, input.ability, input.module, signal, { restart: true });
    const visible = await waitFor(target, { bundle: input.bundle }, "visible", 10000, signal, { observation: { guard: guardPrompt } });
    invariant(visible.passed, "UI_NOT_FOUND", "The restarted app did not become visible", { bundle: input.bundle, observation: visible });
  }
  const scope = input.scope ?? { bundle: input.bundle };
  const s: TestSession = {
    id: `t_${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
    target, bundle: input.bundle, scope, installation, plan: input.plan, checklist: items,
    screenshots: input.screenshots ?? "final_and_issues", status: "running", started: Date.now(), steps: [], reviews: [], logs: [],
  };
  // App/window filters can hide an overlaid permission window. Only the scoped
  // tree, never the display-wide prompt check, can prove the selected window.
  const displayTree = s.bundle || s.scope?.window !== undefined ? await dumpTree(target, signal, { display: s.scope?.display }) : undefined;
  if (displayTree) {
    guardPrompt(displayTree);
    const front = focusedWindow(displayTree)?.bundle;
    invariant(s.scope?.window !== undefined || s.screenshots !== "all" || !s.bundle || !front || front === s.bundle, "EVIDENCE_MISSING", "Cannot use another app's screenshot as the baseline");
  }
  const owned = displayTree && s.bundle && s.scope?.window === undefined ? (await import("./uibatch.js")).observedAppWindow(displayTree, s.bundle) : undefined;
  const nodes = owned ?? await dumpTree(target, signal, s.scope);
  guardScope(nodes, scope);
  const baseline = s.screenshots === "all" ? await evidenceImage(await shot(target, signal, scope, nodes, displayTree)) : undefined;
  if (baseline && s.bundle && s.scope?.window === undefined)
    await verifyCapturedScreen(target, displayTree!, s.bundle, signal, s.scope?.display);
  invariant(!input.bundle || await installStamp(target, input.bundle, signal) === installation, "EVIDENCE_MISSING", "Installed app changed during the UI baseline");
  const evidence = await elementEvidence(nodes, input.bundle, input.limit ?? 120);
  s.steps.push({ n: 0, kind: "observe", description: "baseline", ...baseline, ...evidence, at: Date.now() });
  await save(s);
  return {
    test_id: s.id, screenshots: s.screenshots, installation, checklist: s.checklist, baseline_screenshot: baseline?.after, ...evidence,
    next: (s.bundle && s.scope?.window === undefined && s.scope?.display === undefined
      ? "Use act smart=auto steps+assert or ui_flow replay smart=auto with test_id + checklist_item. Reuse test_frames[].test_step in layout/review step. " : "")
      + "Single checks: test_step visible/hidden. Check gaps with test_finish preview=true.",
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
  const item = step.assert || step.checklist_item !== undefined ? checklistItem(s, step.checklist_item) : undefined;
  const scope = step.uri ? { bundle: s.bundle } : step.scope ?? s.scope ?? { bundle: s.bundle };
  for (const selector of [step.command?.selector, step.command?.to, step.assert?.visible, step.assert?.hidden])
    invariant(!selector || !scope.bundle || matchesBundle(selector, scope.bundle), "CONFLICT", "Selector belongs to a different test app");
  const started = Date.now();
  const record: StepRecord = { n: s.steps.length, checklist_item: item, asserted: !!step.assert, kind: step.uri ? "deeplink" : step.command ? "act" : "assert", description: step.description, selector: step.command?.selector, at: started };
  const frame: ActionObservation = { window: scope.window, display: scope.display, manualSetup: true, guard: guardPrompt };
  let actionCompleted = false;
  let actionSent: boolean | null = false;
  let errors: string[] = [];
  try {
    if (s.screenshots === "all" && (step.uri || step.command)) {
      const displayTree = await dumpTree(s.target, signal, { display: scope.display });
      guardPrompt(displayTree);
      record.before = await shot(s.target, signal, scope, undefined, displayTree);
    }
    const prepared = step.command || step.uri || scope.bundle || scope.window !== undefined
      ? await dumpTree(s.target, signal, { display: scope.display }) : undefined;
    if (prepared) {
      guardPrompt(prepared);
      const front = focusedWindow(prepared)?.bundle;
      invariant(step.uri || scope.window !== undefined || !scope.bundle || !front || front === scope.bundle,
        "UI_OCCLUDED", "The test app is not in the foreground", { action_sent: false });
      if (!step.command && !step.uri && step.assert?.visible && scope.bundle && scope.window === undefined)
        frame.nodes = (await import("./uibatch.js")).observedAppWindow(prepared, scope.bundle, step.assert.visible);
    }
    if (step.uri) {
      actionSent = null;
      await launchDeepLink(s.target, s.bundle!, step.uri, signal);
      actionSent = actionCompleted = true;
      invalidate(s.target);
      const visible = await waitFor(s.target, { bundle: s.bundle }, "visible", step.assert?.timeout_ms ?? 5000, signal, { observation: frame });
      invariant(visible.passed, "EVIDENCE_MISSING", "The route was accepted but the session app did not become visible");
      delete frame.nodes;
    } else if (step.command) {
      const { buildAction, observedAppWindow, dispatched } = await import("./uibatch.js");
      const { action } = await buildAction({ ...step.command, ...scope }, s.target, signal, prepared);
      record.action = action;
      // Absence and multi-window checks always require the separately scoped tree.
      const actionFrame: ActionObservation = scope.bundle ? { ...frame } : frame;
      actionFrame.captureAfter = true;
      actionFrame.nodes = prepared;
      const goal = step.assert?.visible;
      actionSent = null;
      const performed = await act(s.target, action, signal, false, actionFrame, goal && { ...goal, bundle: scope.bundle ?? goal.bundle });
      actionCompleted = true;
      actionSent = dispatched(performed);
      const observed = actionFrame.nodes ?? await dumpTree(s.target, signal, { display: scope.display });
      guardPrompt(observed);
      const front = focusedWindow(observed)?.bundle;
      invariant(scope.window !== undefined || !scope.bundle || !front || front === scope.bundle, "UI_OCCLUDED", "Action left the test app");
      if (scope.bundle && goal && scope.window === undefined && scope.display === undefined)
        frame.nodes = observedAppWindow(observed, scope.bundle, goal);
      Object.assign(record, automaticResult(record, performed));
    }
    record.passed = true;
    if (step.assert) {
      const selector = (step.assert.visible ?? step.assert.hidden)!;
      const verdict = await waitFor(s.target, selector, step.assert.visible ? "visible" : "hidden", step.assert.timeout_ms ?? 5000, signal, { scope, observation: frame });
      record.passed = verdict.passed;
      record.detail = verdict;
      Object.assign(record, automaticResult(record, verdict));
    }
    const nodes = frame.nodes ?? await dumpTree(s.target, signal, scope);
    guardScope(nodes, scope);
    if (step.capture || !record.passed || s.screenshots === "all" || (actionCompleted && s.screenshots !== "issues")) {
      const id = await shot(s.target, signal, scope, nodes);
      if (s.bundle && scope.window === undefined) await verifyCapturedScreen(s.target, nodes, s.bundle, signal, scope.display);
      Object.assign(record, await evidenceImage(id));
    }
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
    if (actionSent === null) actionSent = (await import("./uibatch.js")).failedDispatch(cause.details);
    record.passed = false;
    let captureError;
    if (step.command && !record.action && !signal.aborted && ["UI_NOT_FOUND", "UI_AMBIGUOUS"].includes(cause.code)) {
      try { Object.assign(record, await evidenceImage(await shot(s.target, signal, scope))); }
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
    step: record.n, action_sent: actionSent, passed: record.passed, detail: record.detail, after_screenshot: record.after,
    elements: record.elements, elements_artifact: record.elements_artifact, ...automaticResult(record),
    ...(errors.length ? { app_errors: errors } : {}),
  };
}

export function linkedApp(s: TestSession, item?: number) {
  invariant(s.bundle && s.installation && !s.installation_changed && s.scope?.window === undefined && s.scope?.display === undefined,
    "INVALID_INPUT", "Start a test with bundle or project on the default display to link actions, replays or layouts");
  return { bundle: s.bundle, checklist_item: checklistItem(s, item) };
}

export function testSelector(selector: Selector, bundle: string) {
  invariant(matchesBundle(selector, bundle), "CONFLICT", "Selector must belong to the test app");
  return { ...selector, bundle };
}

type Checkpoint = Awaited<ReturnType<typeof import("./uibatch.js").inspectFrame>>;
type Execution = {
  passed: boolean; frames?: Checkpoint[]; assert?: unknown; assertion?: unknown;
  effect_verified?: boolean; error?: { code: string }; observation_error?: unknown; flow?: string;
};

/** Record only the real smart task's result under its device and test locks. A client
 * cannot supply a receipt, substitute an artifact, or ask us to reissue an input. */
export async function testExecution<T extends Execution>(s: TestSession, item: number | undefined, kind: "batch" | "replay",
  run: () => Promise<T>) {
  const { bundle, checklist_item } = linkedApp(s, item);
  const current = task();
  invariant(current && current.target === s.target, "CONFLICT", "A linked test needs the original smart task on its own device");
  current.flowBundle = bundle;
  const record: StepRecord = { n: s.steps.length, kind, checklist_item, at: Date.now() };
  const test_frames: { step?: number; test_step: number; artifact_id?: string }[] = [];
  let result: T;
  try {
    result = await run();
  } catch (error) {
    const cause = errorResult(error);
    record.detail = { error: cause.code, completed: current.progress, stage: current.stage, already_satisfied: cause.details?.already_satisfied };
    if (cause.code === "ASSERTION_FAILED" || cause.code === "FLOW_STEP_FAILED") record.passed = false;
    else if (!cause.details?.already_satisfied || current.dispatchTime !== undefined) record.unconfirmed = true;
    s.steps.push(record);
    await save(s);
    throw error;
  }
  const verdict = (kind === "batch" ? result.assert : result.assertion) as { passed?: boolean; already_satisfied?: boolean } | undefined;
  const detail = { flow: result.flow, flow_hash: current.flowHash, completed: current.progress, stage: current.stage, assertion: verdict?.passed,
    effect_verified: result.effect_verified, already_satisfied: verdict?.already_satisfied, error: result.error?.code };
  record.detail = detail;
  record.asserted = verdict?.passed !== undefined;
  const failed = verdict?.passed === false || !result.passed && !result.observation_error;
  if (failed) record.passed = false;
  let evidenceError;
  try {
    const last = current.progress - 1;
    const frames = result.frames ?? [];
    if (result.passed) {
      invariant(current.nodes, "EVIDENCE_MISSING", "Missing original end state");
      requireTestScreen(current.nodes, bundle);
      if (kind === "replay") frames.push(await (await import("./uibatch.js")).inspectFrame(
        s.target, last, current.nodes, s.screenshots !== "issues", current.signal, bundle));
    }
    for (const frame of frames) {
      invariant(frame.bundle === bundle, "EVIDENCE_MISSING", "Checkpoint belongs to another app");
      const final = frame.step === last && record.asserted;
      const source: StepRecord = final ? record : { n: s.steps.length, kind: "observe", at: record.at };
      source.n = s.steps.length;
      source.checkpoint = frame.step >= 0 ? frame.step : undefined;
      source.layout = frame.layout;
      if (frame.artifact_id) Object.assign(source, await evidenceImage(frame.artifact_id));
      if (!final) s.steps.push(source);
      test_frames.push({ step: source.checkpoint, test_step: source.n, artifact_id: frame.artifact_id });
    }
    await checkInstallation(s, current.signal);
    if (result.passed) {
      invariant(verdict?.passed && result.effect_verified && (!verdict.already_satisfied || current.dispatchTime === undefined) && !result.observation_error,
        "EVIDENCE_MISSING", "The final assertion did not verify a new outcome. Inspect the screen without repeating input.");
      record.passed = true;
    } else if (!failed) record.unconfirmed = true;
  } catch (error) {
    evidenceError = errorResult(error);
    record.unconfirmed = true;
    record.detail = { ...detail, evidence_error: evidenceError.code };
  }
  record.n = s.steps.length;
  s.steps.push(record);
  for (const frame of test_frames) s.steps[frame.test_step]!.assertion_step = record.n;
  await save(s);
  current.check();
  return { ...result, test_id: s.id, test_step: record.n, checklist_item, test_frames,
    test_status: failed ? "failed" : record.unconfirmed ? "inconclusive" : "passed",
    ...(evidenceError && { passed: false, test_error: evidenceError, hint: "Inspect the original action receipt. Never repeat input to recover evidence." }) };
}

export async function testLayout(s: TestSession, input: { checklist_item?: number; step?: number; strict_targets?: boolean }, signal: AbortSignal,
  live?: { nodes: UiNode[]; layout: Layout }) {
  const { bundle, checklist_item } = linkedApp(s, input.checklist_item);
  const source = input.step !== undefined ? s.steps[input.step] : undefined;
  const layout = live?.layout ?? source?.layout;
  invariant(layout, "EVIDENCE_MISSING", "No saved layout for that test step. Use a checkpoint from test_frames.");
  if (live) {
    requireTestScreen(live.nodes, bundle);
    await checkInstallation(s, signal);
  } else {
    invariant(source && source.n === input.step && (!source.after || await intact(source.after, source.after_sha256)),
      "EVIDENCE_MISSING", "Checkpoint or its original image is missing or changed");
  }
  const test_step = s.steps.length;
  const unconfirmed = !layout.checked || !!layout.bar_check?.reason || !!(input.strict_targets && "skipped_rule" in layout && layout.skipped_rule);
  s.steps.push({ n: test_step, kind: "layout", checklist_item, asserted: true, passed: unconfirmed ? undefined : layout.passed, unconfirmed,
    detail: { source_step: input.step, checked: layout.checked, counts: layout.counts, ...("error" in layout && { error: layout.error }) }, at: Date.now() });
  await save(s);
  return { ...layout, bundle, test_id: s.id, checklist_item, test_step, source_step: input.step,
    test_status: unconfirmed ? "inconclusive" : layout.passed ? "passed" : "failed" };
}

async function intact(id: string, digest?: string) {
  if (!digest) return false;
  try { return await imageDigest(id) === digest; }
  catch (e) {
    if (e instanceof ToolError && ["EVIDENCE_MISSING", "NOT_FOUND"].includes(e.code) || (e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

function boundImage(s: TestSession, review: Review) {
  const source = s.steps[review.step];
  return source && source.kind !== "review" && source.n === review.step && source.after === review.screenshot && source.after_sha256 === review.image_sha256;
}

export async function review(s: TestSession, input: { step?: number; checklist_item?: number; requirement?: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string; review_id?: number; display?: number }, signal: AbortSignal) {
  if (input.outcome !== undefined) {
    const reason = input.reason?.trim();
    invariant(input.review_id !== undefined && reason && reason.length <= 2000 && input.requirement === undefined, "INVALID_INPUT",
      "Return the review_id from the inspected image and a non-empty reason. Omit requirement on submission.");
    const pending = s.reviews.find((r, i) => (r.id ?? i) === input.review_id);
    invariant(pending && pending.outcome === undefined, "NOT_FOUND", "No pending review to complete");
    invariant((input.step === undefined || pending.step === input.step) && (input.checklist_item === undefined || pending.checklist_item === input.checklist_item),
      "CONFLICT", "The decision must refer to the same step and checklist item as the inspected image");
    invariant(boundImage(s, pending) && await intact(pending.screenshot, pending.image_sha256), "EVIDENCE_MISSING", "Review image or source step is missing, expired or changed");
    pending.outcome = input.outcome;
    pending.reason = reason;
    s.steps.push({ n: s.steps.length, kind: "review", checklist_item: pending.checklist_item, description: pending.requirement, passed: input.outcome === "passed",
      detail: { review_id: pending.id, step: pending.step, outcome: input.outcome, reason }, after: pending.screenshot, at: Date.now() });
    await save(s);
    return { review_id: input.review_id, step: pending.step, checklist_item: pending.checklist_item, recorded: input.outcome };
  }
  const requirement = input.requirement?.trim();
  invariant(requirement && input.review_id === undefined && input.reason === undefined, "INVALID_INPUT", "Supply requirement to start a review. Omit review_id and reason until you inspect the image.");
  const item = checklistItem(s, input.checklist_item);
  const step = input.step ?? s.steps.length;
  let id: string, data: string, mime: string, image_sha256: string;
  if (input.step !== undefined) {
    const record = s.steps[step];
    invariant(record && record.n === step && record.kind !== "review", "EVIDENCE_MISSING", "Select an original test step");
    if (!record.after || !record.after_sha256) {
      // A previously successful control check cannot stand in for an explicitly
      // requested visual check when this step retained no original image.
      record.unconfirmed = true;
      await save(s);
      throw new ToolError("EVIDENCE_MISSING", "No verified screenshot for this step. Historical reviews never recapture.");
    }
    const image = await readArtifact(record.after, {}, signal).catch(e => {
      if (e instanceof ToolError && e.code === "NOT_FOUND") throw new ToolError("EVIDENCE_MISSING", "Missing or expired step image");
      throw e;
    });
    invariant("image" in image && image.image, "EVIDENCE_MISSING", "Missing step image");
    image_sha256 = sha256(Buffer.from(image.image, "base64"));
    invariant(image_sha256 === record.after_sha256, "EVIDENCE_MISSING", "Changed step image");
    id = record.after; data = image.image; mime = image.mime;
  } else {
    const record: StepRecord = { n: step, kind: "observe", checklist_item: item, description: "live review", at: Date.now() };
    try {
      const scope = s.scope ?? { bundle: s.bundle };
      const display = scope.window === undefined ? input.display ?? scope.display
        : (await visibleWindow(s.target, scope.window, scope.display, signal)).display;
      const nodes = await dumpTree(s.target, signal, { display });
      if (s.bundle && scope.window === undefined) requireTestScreen(nodes, s.bundle);
      else guardPrompt(nodes);
      const shot = await captureWindow(s.target, { ...scope, display }, signal,
        () => screenshot(s.target, { width: 1080, display }, signal), undefined, nodes);
      if (s.bundle && scope.window === undefined) await verifyCapturedScreen(s.target, nodes, s.bundle, signal, display);
      await checkInstallation(s, signal);
      id = shot.artifact_id; data = shot.data; mime = shot.mime;
      image_sha256 = sha256(Buffer.from(data, "base64"));
    } catch (error) {
      s.steps.push({ ...record, unconfirmed: true, detail: { error: errorResult(error).code } });
      await save(s);
      throw error;
    }
    s.steps.push({ ...record, after: id, after_sha256: image_sha256 });
  }
  // A session-local array index can silently approve a different image from a parallel test.
  const review_id = crypto.randomInt(1, 2 ** 46);
  s.reviews.push({ id: review_id, checklist_item: item, step, screenshot: id, image_sha256, requirement });
  await save(s);
  return {
    review_id, checklist_item: item, requirement, image_sha256,
    instruction: "Judge the attached image against the requirement. Return test_id, review_id, outcome=passed|failed|insufficient and a concrete reason to ui action=review.",
    source: input.step === undefined ? "live" : "saved", step, artifact_id: id, _image: { data, mime },
  };
}

export async function finishTest(testId: string, preview = false, signal?: AbortSignal) {
  const s = await load(testId);
  if (s.status === "running") {
    for (const st of s.steps) {
      signal?.throwIfAborted();
      if (st.kind !== "review" && st.after && !await intact(st.after, st.after_sha256)) st.unconfirmed = true;
    }
    for (const review of s.reviews) {
      if (!boundImage(s, review) || s.steps[review.step]?.unconfirmed || review.outcome && !review.reason?.trim()) review.unconfirmed = true;
    }
  }
  const failedSteps = s.steps.filter(failedControl);
  const failedReview = s.reviews.filter((r) => r.outcome === "failed");
  const unresolved = s.reviews.filter((r) => r.outcome === undefined || r.outcome === "insufficient" || r.unconfirmed);
  const unconfirmed = s.steps.filter(st => st.unconfirmed).map(st => st.n);
  const assertions = s.steps.filter((st) => st.kind === "assert" || st.asserted).length;
  const missing = missingChecklist(s);
  const missingInstallation = s.installation_changed || s.status === "running" && s.bundle && !s.installation;
  const projected = failedSteps.length || failedReview.length ? "failed"
    : missingInstallation || missing.length || unresolved.length || unconfirmed.length || (assertions === 0 && s.reviews.length === 0) ? "inconclusive" : "passed";
  if (s.status === "running" && !preview) {
    s.status = projected;
    s.finished = Date.now();
    const md = [
    `# UI test ${s.id}: ${s.status.toUpperCase()}`, "", `Device: ${s.target}${s.bundle ? `  App: ${s.bundle}` : ""}`, `Duration: ${Math.round((s.finished - s.started) / 1000)}s`, "",
    ...(s.installation ? [`Installation: ${s.installation}`, ""] : []),
    "## Plan", s.plan, "", "## Steps",
    ...s.steps.map((st) => `- #${st.n} [${st.kind}] ${st.checklist_item ? "item " + st.checklist_item : ""} ${st.unconfirmed && st.passed !== false ? "UNCONFIRMED" : st.passed === undefined ? "" : st.passed ? "PASS" : "FAIL"} ${st.description ?? ""} ${st.action ? JSON.stringify(st.action) : ""} ${st.detail ? JSON.stringify(st.detail).slice(0, 300) : ""}`.trim()),
    "", "## Visual reviews",
    ...s.reviews.map((r, i) => `- R${i} · step ${r.step} · item ${r.checklist_item} · ${r.unconfirmed && r.outcome !== "failed" ? "UNCONFIRMED" : r.outcome ?? "PENDING"}: ${r.requirement}${r.reason ? ` — ${r.reason}` : ""}`),
    ].join("\n");
    s.report = (await saveArtifact(md, "text/markdown")).artifact_id;
    await save(s);
  }
  return {
    test_id: s.id, status: s.status, installation: s.installation, steps: s.steps.length, failed_steps: failedSteps.map((st) => st.n), failed_reviews: failedReview.length,
    ...(preview && { projected_status: s.status === "running" ? projected : s.status,
      test_frames: s.steps.flatMap(st => st.assertion_step === undefined ? [] : [{ step: st.checkpoint, test_step: st.n,
        assertion_step: st.assertion_step, checklist_item: s.steps[st.assertion_step]?.checklist_item, artifact_id: st.after }]),
      pending_reviews: unresolved.map(r => ({ review_id: r.id, step: r.step, checklist_item: r.checklist_item, outcome: r.outcome, unconfirmed: r.unconfirmed })) }),
    ...(unconfirmed.length && { unconfirmed_steps: unconfirmed }),
    checklist_coverage: { total: s.checklist.length, completed: s.checklist.length - missing.length, missing },
    unresolved_reviews: unresolved.length, report_artifact: s.report,
    ...(projected === "inconclusive" && { hint: s.status === "running" && !missingInstallation && !unconfirmed.length
      ? "Complete missing checks and pending reviews before test_finish. Reuse saved steps without repeating actions."
      : "Incomplete evidence. Start a new test against a verified installation. Inspect action receipts before issuing any new input." }),
  };
}

export async function testLog(testId: string, options: { grep?: string; max_chars?: number }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const s = await load(testId);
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
  const digests = new Map(s.steps.flatMap(st => st.after && st.after_sha256 ? [[st.after, st.after_sha256] as const] : []));
  const copy = async (id: string | undefined, name: string) => {
    if (!id || missing.has(id)) return;
    signal?.throwIfAborted();
    if (!images.has(id) && digests.has(id) && !await intact(id, digests.get(id))) { missing.add(id); return; }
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
