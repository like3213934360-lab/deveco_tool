import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { appendAudit, readAudit } from "./audit.js";
import { buildInfo, flowDir } from "./config.js";
import { activeControls, checkReservation, currentOwner, withResources } from "./coordination.js";
import { invariant, ToolError } from "./errors.js";

const deviceSelection = new AsyncLocalStorage<string>();
const session = crypto.randomUUID();

/** Canonical paths prevent symlink aliases from bypassing ownership. */
function resourcePath(project: string) {
  const full = path.resolve(project);
  let parent = full;
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent);
    invariant(next !== parent, "INVALID_INPUT", "Project root is unavailable");
    parent = next;
  }
  const canonical = path.join(fs.realpathSync.native(parent), path.relative(parent, full));
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function projectResource(project: string) {
  return `project:${resourcePath(project)}`;
}

/** Wait for a snapshot only. Project waits never reserve a lock or contact a device. */
export async function waitForResource(key: string, wait: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const target = /^device:([^\s\x00-\x1f]{1,256})$/.exec(key)?.[1];
  const project = key.startsWith("project:") ? key.slice("project:".length) : "";
  invariant(wait > 0 && (target || path.isAbsolute(project) && !project.includes("\0")), "INVALID_INPUT",
    "Use device:<exact connection> or project:<absolute path> with a positive wait in ms");
  const start = performance.now();
  const resource = target ? key : projectResource(project);
  // An outstanding foreground read can have no active handles. Keep its deadline
  // alive until a receipt is returned, then release the timer even on cancellation.
  const deadline = new AbortController();
  const budget = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new DOMException("Resource wait timed out", "TimeoutError")), wait);
  const receipt = (held?: Record<string, unknown>) => ({ resource: held?.resource === key ? key : resource,
    ...(target && { target }), elapsed_ms: Math.round(performance.now() - start), action_sent: false });
  let blocker: Record<string, unknown> | undefined;
  try {
    for (;;) {
      budget.throwIfAborted();
      try {
        if (!target) {
          // A copied lock key can itself become a symlink after a directory swap.
          if (key !== resource) await checkReservation(key, budget);
          await checkReservation(resource, budget);
          budget.throwIfAborted();
          invariant(projectResource(project) === resource, "CONFLICT", "Project path changed during the wait. Inspect job resources again.");
          return { ...receipt(), available: true, hint: "Snapshot only. Recheck the project version and preview before writing." };
        }
        const foreground = await withResources([resource], "job.resources", async () => {
          blocker = undefined;
          return (await import("../domains/ui-control.js")).deviceSnapshot(target, budget);
        }, budget, { deviceAccess: "device.read" });
        budget.throwIfAborted();
        return { ...foreground, ...receipt(), available: true, next: { tool: "ui", action: "observe", target },
          hint: "Snapshot only. Confirm the intended foreground and observe again before input. Do not reuse coordinates." };
      } catch (e) {
        if (!(e instanceof ToolError && e.code === "RESOURCE_BUSY")) throw e;
        blocker = e.details;
        if (blocker?.owner_alive === false) return { ...receipt(blocker), available: false, reason: "owner_exited", blocker,
          hint: "Inspect effects and job resources before reconciling the dead owner's exact reservation." };
        await delay(Math.min(600, 150 + performance.now() - start), undefined, { signal: budget });
      }
    }
  } catch (e) {
    signal.throwIfAborted();
    if (!budget.aborted) throw e;
    return { ...receipt(blocker), available: false, reason: "timeout", blocker,
      hint: target ? "Availability or foreground unconfirmed. Inspect job resources. No input was queued."
        : "Project availability unconfirmed. Inspect job resources. No write was queued." };
  } finally {
    clearTimeout(timer);
  }
}

function flowQuery(action: string, input: Record<string, any>) {
  return ["list", "show", "check"].includes(action) || action === "migrate" && !input.review_sha256;
}

// Flow queries read saved files and recording drafts, never build outputs.
// Writers reserve both scopes up front, before any input can reach a device.
function projectKeys(name: string, action: string, job: string | undefined, input: Record<string, any>) {
  const save = name === "ui" && action === "act" && (input.save_flow ?? input.learn_flow);
  const project = save ? save.project : input.project;
  if (!project || job === "form_matrix") return [];
  if (name === "ui_flow" || save || job === "flow_replay" && input.repair) {
    const flows = `flows:${resourcePath(flowDir(project))}`;
    if (name === "ui_flow" && flowQuery(action, input)) return [flows];
    return [projectResource(project), flows];
  }
  if (job || ["project", "run", "code", "sign"].includes(name) ||
      name === "ui" && ["visual", "test_start", "test_export"].includes(action)) return [projectResource(project)];
  return [];
}

const asynchronous = new Set(["project.clean", "project.preview", "project.sync", "project.build", "project.test", "project.verify", "project.export_page", "run.build_run", "run.deploy", "ui_flow.replay", "sign.auto", "knowledge.update", "ui.form", "device.profile"]);

/** Resolve aliases before locking and before executing; the caller then uses this exact device. */
export async function operationResources(name: string, input: Record<string, any>, signal: AbortSignal): Promise<{ keys: string[]; target?: string }> {
  const action = String(input.action ?? "");
  if (name === "ui" && (action === "session" || action === "observe" && input.smart && !input.session_id)) return { keys: [] };
  if (name === "device" && ["app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback"].includes(action)) {
    (await import("../domains/device-controls.js")).validateControl(input);
    if (action === "app" && input.operation === "install") return { keys: [] };
  }
  if (name === "device" && action === "sqlite" && input.db && !input.db.startsWith("/") && input.db !== ":memory:") {
    const { appDatabasePath } = await import("../domains/device.js");
    appDatabasePath(input.bundle ?? "", input.db, input.module);
  }
  if (name === "device" && action === "profile" && input.local !== undefined) return { keys: [] };
  if (!name.startsWith("job:") && (asynchronous.has(`${name}.${action}`) || (name === "ui" && action === "layout" && input.forms) || (name === "code" && action === "lsp_restart" && input.resync))) return { keys: [] };
  if (name === "ui" && action === "act" && (input.duration_ms !== undefined || input.timeout_ms !== undefined || input.wait !== undefined || input.request_key !== undefined)
    && (await import("../domains/ui-input.js")).uiActionJob(input)) return { keys: [] };
  if (name === "ui" && action === "visual" && input.candidate_image !== undefined) return { keys: [] };
  const hot = name === "run" && (action === "patch" || action === "reset_patch")
    ? await (await import("../domains/hotreload.js")).hotReloadSelection((await import("../domains/project.js")).inspectProject(input.project, input.product), input.module, input.target, signal)
    : undefined;
  // An explicit patch target has already been resolved. Recheck baseline identity under the lock.
  let target: string | undefined = hot && input.target ? hot.target : undefined;
  if (hot) { input.module = hot.module; input.target = hot.target; }
  const job = name.startsWith("job:") ? name.slice(4) : undefined;
  const device = job ? ["device_install", "device_profile", "testing_run", "build_run", "deploy", "flow_replay", "form_check", "form_inventory", "ui_frame", "ui_long_press", "ui_scroll", "ark_debug_start"].includes(job) || (job === "project_test" && input.kind === "instrument") || (job === "verify" && !!input.target)
    : name === "browser" || (name === "run" && !hot) || (name === "code" && action === "debug" && input.op === "attach") || (name === "device" && ["app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback", "sqlite", "send", "recv", "scenario", "databases", "fixture", "trace", "capabilities"].includes(action))
      || (name === "ui" && !(action === "review" && (input.step !== undefined || input.outcome !== undefined)) && !(action === "layout" && input.step !== undefined)
        && !["test_finish", "test_export", "test_log", "record_receipts", "record_archive", "record_restore"].includes(action))
      || (name === "ui_flow" && (["record", "stop"].includes(action) || action === "check" && !!input.target));
  const keys = projectKeys(name, action, job, input);
  if (job === "testing_service" || job === "testing_run") keys.push("testing:services");
  if (input.project && (job === "preview" && input.session !== "close"
    || ["sync", "build", "build_run", "deploy", "project_clean", "project_test", "verify", "lsp_resync", "ark_debug_start"].includes(job ?? "")
    || hot || name === "project" && action === "stop_daemon" || name === "code" && action === "check" && input.fix)) {
    const { externalModuleRoots, projectFor } = await import("../domains/project.js");
    const profile = path.resolve(input.project, "build-profile.json5");
    if (fs.existsSync(profile)) {
      // Product-specific modules can point outside the project. Reserve their union atomically.
      const selections = job === "preview" && input.variants
        ? [...new Set<string | undefined>(input.variants.map((v: { product?: string }) => v.product ?? input.product))]
          .map(product => ({ project: input.project, product }))
        : [input as { project: string; product?: string; modules?: string[] }];
      const roots = selections.flatMap(selection => externalModuleRoots(projectFor(selection).project));
      keys.push(...new Set(roots.map(projectResource)));
    }
  }
  if (hot) keys.push(`device:${hot.target}`);
  if (name === "code" && action === "debug" && input.session_id) {
    const recorded = (await import("../domains/ark-debug.js")).debugTarget(input.session_id);
    invariant(!input.target || input.target === recorded, "CONFLICT", "Debug session belongs to another target", { target: recorded });
    if (input.op !== "events") keys.push(`device:${recorded}`);
  }
  const testId = (name === "ui" || job === "flow_replay") && input.test_id;
  if (testId) keys.push(`ui-test:${testId}`);
  if (device) {
    const { resolveTarget } = await import("../domains/device.js");
    const sessionTarget = testId ? await (await import("../domains/uitest.js")).testTarget(testId) : undefined;
    // Verification already pinned the serial at submission. Never reinterpret it as a name.
    const controlled = input.session_id && (name === "browser" || job === "ui_frame" || name === "ui" && ["tree", "find", "assert"].includes(action) ||
      input.smart && (name === "ui" || job === "flow_replay"));
    target = controlled ? (await import("../domains/ui-control.js")).controlTarget(input.session_id, input.target)
      : job === "verify" ? input.target : await resolveTarget(input.target ?? sessionTarget, signal);
    invariant(!sessionTarget || target === sessionTarget, "CONFLICT", "UI test belongs to a different target", { target: sessionTarget });
    input.target = target;
    keys.push(`device:${target}`);
  }
  if (job === "layout_check" || name === "emulator" && !["list", "images", "license_view"].includes(action)) keys.push("emulator:manager");
  return { keys, target };
}

export function isOperationTarget(target: string) {
  return deviceSelection.getStore() === target && currentOwner()?.keys.has(`device:${target}`) === true;
}

/** Durable operation metadata, without argument values, credentials, SQL, or application contents. */
export async function withOperation<T>(name: string, input: Record<string, any>, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const { keys, target } = await operationResources(name, input, signal);
  if (!keys.length) return fn();
  const id = crypto.randomUUID();
  const base = { id, session, pid: process.pid, operation: name, action: input.action, resources: keys, bundle: typeof input.bundle === "string" ? input.bundle : null,
    caller_claim: process.env.DEVECO_CALLER ?? null, caller_authenticated: false, build_id: buildInfo.input_hash };
  const record = async (phase: string, code?: string) => {
    const owner_id = currentOwner()?.token;
    await appendAudit({ ...base, owner_id, job_id: input._job_id, at: new Date().toISOString(), phase, code }, phase === "intent" ? signal : undefined);
  };
  const invoke = async () => {
    signal.throwIfAborted();
    const device = target ?? keys.find(key => key.startsWith("device:"))?.slice(7);
    if (device) {
      const controls = await activeControls(signal);
      if (controls.length) await (await import("../domains/ui-control.js")).guardControl(device, name, input, signal, controls, deviceAccess);
    }
    await record("intent");
    try { signal.throwIfAborted(); const result = await fn(); await record("returned"); return result; }
    catch (error) { await record("error", (error as { code?: string }).code ?? "INTERNAL"); throw error; }
  };
  // A bound read must not queue across a handoff. Only independent reads may wait.
  const uiRead = name === "ui" && (["windows", "displays", "tree", "find", "assert", "screenshot", "diagnose"].includes(input.action) ||
    input.action === "observe" && !input.smart);
  const read = uiRead && !input.session_id && input.action !== "diagnose" ||
    name === "device" && input.action === "app" && ["foreground", "list", "info"].includes(input.operation) ||
    name === "ui_flow" && flowQuery(input.action, input);
  // Only paths whose device input is entirely inside DeviceClaim. A deploy
  // with a smart postcondition still installs and launches before its claim.
  const smart = name === "job:ui_frame" || name === "browser" || (input.smart === "auto" || input.smart === "frame") &&
    (name === "job:flow_replay" || name === "ui" && ["act", "observe"].includes(input.action) && !input.cpu_session);
  const deviceAccess = read || uiRead ? "device.read" : smart ? "ui.smart" : undefined;
  return withResources(keys, name, () => target ? deviceSelection.run(target, invoke) : invoke(), signal,
    { deviceAccess, waitMs: read ? 3000 : 0, jobId: name.startsWith("job:") ? input._job_id : undefined });
}

/** Current composite operation only; unrelated caller/device audit history is never exported. */
export async function currentAudit() {
  const owner = currentOwner()?.token;
  return owner ? readAudit(owner) : [];
}
