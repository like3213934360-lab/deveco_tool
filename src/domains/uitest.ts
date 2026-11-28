import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { saveArtifact } from "../core/artifacts.js";
import { database } from "../core/db.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { forceStop, installStamp, launch, launchDeepLink, pidOf, shell } from "./device.js";
import { automaticResult, act, compact, dumpTree, invalidate, screenshot, waitFor, type Action, type AutomaticAction, type AutomaticResult, type Selector } from "./ui.js";

/*
 * Host-driven UI test sessions (parity with deveco-code verify_ui / get_ui_verification_log /
 * save_ui_screenshot, without an embedded model): the host executes the natural-language plan
 * step by step; this module captures evidence per step (before/after screenshots, element
 * summary, app log window) and records control assertions and host visual reviews.
 * A failed control assertion can never be overridden by a visual review.
 */

export interface StepRecord extends AutomaticResult {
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
  log?: string;
  at: number;
}
export interface Review { checklist_item?: number; step: number; screenshot: string; requirement: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string }
export interface TestSession {
  id: string;
  target: string;
  bundle?: string;
  installation?: string;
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

async function ensureTable() {
  const db = await database();
  db.exec("CREATE TABLE IF NOT EXISTS ui_tests (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)");
  return db;
}
async function load(id: string): Promise<TestSession> {
  const row = (await ensureTable()).prepare("SELECT data FROM ui_tests WHERE id=?").get(id) as { data: string } | undefined;
  invariant(row, "NOT_FOUND", `UI test ${id} not found`);
  return JSON.parse(row.data) as TestSession;
}
async function save(s: TestSession) {
  (await ensureTable()).prepare("INSERT OR REPLACE INTO ui_tests(id,data,updated) VALUES(?,?,?)").run(s.id, JSON.stringify(s), Date.now());
}

export async function testTarget(id: string) { return (await load(id)).target; }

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
  return (await screenshot(target, { width: 720, display }, signal)).artifact_id;
}

/** App log for [since, now]: hilog lines of the app process within the step window. */
async function logWindow(target: string, bundle: string | undefined, since: number, signal?: AbortSignal) {
  const pid = bundle ? await pidOf(target, bundle, signal) : undefined;
  const filter = pid ? `-P ${pid}` : "";
  const out = (await shell(target, [`hilog -x ${filter} | grep -v 'C02C02/PARAM' | tail -n 400`], signal, 20000)).stdout;
  const clock = (await shell(target, ["date", "+%s"], signal, 5000)).stdout.trim();
  const deviceNow = Number(clock) * 1000 || Date.now();
  const skew = deviceNow - Date.now();
  const year = new Date(deviceNow).getFullYear();
  const lines = out.split(/\r?\n/).filter((l) => {
    const m = /^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})/.exec(l);
    if (!m) return false;
    const t = new Date(year, +m[1]! - 1, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!).getTime() - skew;
    return t >= since - 500;
  });
  return lines.join("\n");
}

export async function startTest(target: string, input: { plan: string; bundle?: string; ability?: string; module?: string; fresh_start?: boolean; scope?: { window?: number; display?: number; bundle?: string } }, signal: AbortSignal) {
  const installation = input.bundle ? await installStamp(target, input.bundle, signal) : undefined;
  invariant(!input.bundle || installation, "EVIDENCE_MISSING", "Cannot identify the installed test app");
  if (input.fresh_start && input.bundle) {
    invariant(input.ability, "INVALID_INPUT", "fresh_start needs the app ability (pass project or ability)");
    await forceStop(target, input.bundle, signal);
    await launch(target, input.bundle, input.ability, input.module, signal);
    await waitFor(target, { bundle: input.bundle }, "visible", 10000, signal, true);
  }
  const s: TestSession = {
    id: `t_${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`,
    target, bundle: input.bundle, installation, plan: input.plan, checklist: checklist(input.plan),
    status: "running", started: Date.now(), steps: [], reviews: [], logs: [],
  };
  const baseline = await shot(target, signal, input.scope?.display);
  const nodes = await dumpTree(target, signal, 0, input.scope);
  invariant(!input.bundle || await installStamp(target, input.bundle, signal) === installation, "EVIDENCE_MISSING", "Installed app changed during the UI baseline");
  s.steps.push({ n: 0, kind: "observe", description: "baseline", after: baseline, elements: compact(nodes, { interactive: true, limit: 120, bundle: input.bundle }), at: Date.now() });
  await save(s);
  return {
    test_id: s.id, installation, checklist: s.checklist, baseline_screenshot: baseline, elements: s.steps[0]!.elements,
    next: "Execute each checklist item with ui action=test_step (op/selector or top-level visible/hidden), use action=review for visual checks, then action=test_finish",
  };
}

export function validateDeepLink(value: string) {
  const route = URL.canParse(value) ? new URL(value) : undefined;
  invariant(route && /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9.-]+\//.test(value) && !/[\x00-\x20\x7f\\]/.test(value) &&
    !/^(?:ohos|https?:|file:)/.test(route.protocol) && !route.username && !route.password && !route.port && !route.hash && route.pathname.length > 1,
  "INVALID_INPUT", "Use a custom-scheme URI with a host and path. Omit credentials, ports and fragments");
}

export async function testStep(testId: string, step: { checklist_item?: number; description?: string; action?: Action; selector?: Selector; uri?: string; automatic?: AutomaticAction[];
  assert?: { visible?: Selector; hidden?: Selector; timeout_ms?: number }; scope?: { window?: number; display?: number } }, signal: AbortSignal) {
  const s = await load(testId);
  invariant(s.status === "running", "CONFLICT", `Test ${testId} is ${s.status}`);
  invariant(step.action || step.assert || step.uri, "INVALID_INPUT", "Pass op, uri, visible or hidden");
  if (step.uri !== undefined) {
    invariant(!step.action && s.bundle, "INVALID_INPUT", "Deep links need a bundled test session. Omit op");
    validateDeepLink(step.uri);
  }
  const item = step.assert ? checklistItem(s, step.checklist_item) : step.checklist_item;
  await checkInstallation(s, signal);
  const started = Date.now();
  const record: StepRecord = { n: s.steps.length, checklist_item: item, asserted: !!step.assert, kind: step.uri ? "deeplink" : step.action ? "act" : "assert", description: step.description, action: step.action, selector: step.selector, at: started, ...automaticResult(step.automatic) };
  try {
    if (step.uri) {
      record.before = await shot(s.target, signal, step.scope?.display);
      await launchDeepLink(s.target, s.bundle!, step.uri, signal);
      invalidate(s.target);
      const visible = await waitFor(s.target, { bundle: s.bundle }, "visible", step.assert?.timeout_ms ?? 5000, signal, false, { bundle: s.bundle });
      invariant(visible.passed, "EVIDENCE_MISSING", "The route was accepted but the session app did not become visible");
      record.passed = true;
    }
    if (step.action) {
      record.before = await shot(s.target, signal, step.scope?.display);
      const performed = await act(s.target, step.action, signal);
      Object.assign(record, automaticResult(record, performed));
      await new Promise((r) => setTimeout(r, 600));
      record.passed = true;
    }
    if (step.assert) {
      const selector = (step.assert.visible ?? step.assert.hidden)!;
      const verdict = await waitFor(s.target, selector, step.assert.visible ? "visible" : "hidden", step.assert.timeout_ms ?? 5000, signal, step.scope?.window === undefined,
        step.uri ? { bundle: s.bundle } : step.scope);
      record.passed = verdict.passed;
      record.detail = verdict;
      Object.assign(record, automaticResult(record, verdict));
    }
  } catch (error) {
    record.passed = false;
    record.detail = step.uri ? { error: errorResult(error) } : { error: (error as Error).message };
  }
  record.after = await shot(s.target, signal, step.scope?.display).catch(() => undefined);
  const nodes = await dumpTree(s.target, signal, 0, step.scope).catch(() => []);
  record.elements = compact(nodes, { interactive: true, limit: 80, bundle: s.bundle });
  const log = await logWindow(s.target, s.bundle, started, signal).catch(() => "");
  if (log) {
    const artifact = await saveArtifact(log);
    record.log = artifact.artifact_id;
    s.logs.push(artifact.artifact_id);
  }
  await checkInstallation(s, signal);
  s.steps.push(record);
  await save(s);
  const errors = log.split("\n").filter((l) => /\s[EF]\s/.test(l)).slice(-5);
  return {
    step: record.n, passed: record.passed, detail: record.detail, after_screenshot: record.after, elements: record.elements,
    ...automaticResult(record),
    ...(errors.length ? { app_errors: errors } : {}),
  };
}

/** Start a visual review: returns the screenshot for the host to judge; submit with outcome. */
export async function review(testId: string, input: { checklist_item?: number; requirement?: string; outcome?: "passed" | "failed" | "insufficient"; reason?: string; review_id?: number; display?: number }, signal: AbortSignal) {
  const s = await load(testId);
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
  await checkInstallation(s, signal);
  const shotResult = await screenshot(s.target, { width: 1080, display: input.display }, signal);
  await checkInstallation(s, signal);
  s.reviews.push({ checklist_item: item, step: s.steps.length, screenshot: shotResult.artifact_id, requirement: input.requirement });
  await save(s);
  return {
    review_id: s.reviews.length - 1, requirement: input.requirement,
    instruction: "Judge the attached screenshot against the requirement, then call ui action=review with outcome=passed|failed|insufficient and reason",
    _image: { data: shotResult.data, mime: shotResult.mime },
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
  const artifact = await saveArtifact(md, "text/markdown");
  s.report = artifact.artifact_id;
  await save(s);
  return {
    test_id: s.id, status: s.status, installation: s.installation, steps: s.steps.length, failed_steps: failedControl.map((st) => st.n), failed_reviews: failedReview.length,
    checklist_coverage: { total: s.checklist.length, completed: s.checklist.length - missing.length, missing },
    unresolved_reviews: unresolved.length, report_artifact: artifact.artifact_id,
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
export async function exportTest(testId: string, directory: string) {
  invariant(path.isAbsolute(directory), "INVALID_INPUT", "directory must be an absolute path");
  const s = await load(testId);
  const db = await database();
  fs.mkdirSync(directory, { recursive: true });
  const files: string[] = [];
  const copy = (id: string | undefined, name: string) => {
    if (!id) return;
    const row = db.prepare("SELECT file FROM artifacts WHERE id=?").get(id) as { file: string } | undefined;
    if (!row || !fs.existsSync(row.file)) return;
    const out = path.join(directory, `${name}${path.extname(row.file)}`);
    fs.copyFileSync(row.file, out);
    files.push(out);
  };
  for (const st of s.steps) { copy(st.before, `step${String(st.n).padStart(2, "0")}-before`); copy(st.after, `step${String(st.n).padStart(2, "0")}-after`); }
  s.reviews.forEach((r, i) => copy(r.screenshot, `review${i}`));
  if (!s.report) throw new ToolError("CONFLICT", "Finish the test first (ui action=test_finish)");
  copy(s.report, "report");
  fs.writeFileSync(path.join(directory, "test.json"), JSON.stringify(s, null, 2));
  files.push(path.join(directory, "test.json"));
  // Track the files we wrote (not the directory, which may hold the user's own files).
  const { trackExport } = await import("../core/artifacts.js");
  for (const f of files) await trackExport(f);
  return { exported: files.length, directory, files: files.map((f) => path.basename(f)) };
}
