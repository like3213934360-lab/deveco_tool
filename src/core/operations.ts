import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { buildInfo } from "./config.js";
import { invariant } from "./errors.js";
import { appendAudit, readAudit } from "./audit.js";

interface Owner { token: string; keys: Set<string> }
const context = new AsyncLocalStorage<Owner>();
const deviceSelection = new AsyncLocalStorage<string>();
let coordinator: Promise<DatabaseSync> | undefined;
const session = crypto.randomUUID();

/** Shared by all state directories on this host. An explicit override selects a coordination domain. */
export function coordinationDirectory() {
  return path.resolve(process.env.DEVECO_COORDINATION_DIR ?? path.join(os.homedir(), ".deveco-mcp", "coordination"));
}

async function waitForCoordinator<T>(attempt: () => T, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + 5000;
  for (;;) {
    signal?.throwIfAborted();
    try { return attempt(); }
    catch (error) {
      const code = Number((error as { errcode?: number }).errcode) & 255;
      const remaining = deadline - performance.now();
      if ((code !== 5 && code !== 6) || remaining <= 0) throw error;
      await pause(Math.min(40, remaining), undefined, { signal });
    }
  }
}

function coordination() {
  if (coordinator) return coordinator;
  const opening = (async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = coordinationDirectory();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(dir, "resources.db"));
    try {
      await waitForCoordinator(() => {
        db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        db.exec("CREATE TABLE IF NOT EXISTS locks(resource TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, operation TEXT NOT NULL, acquired INTEGER NOT NULL)");
      });
      return db;
    } catch (error) { db.close(); throw error; }
  })();
  coordinator = opening;
  void opening.catch(() => { if (coordinator === opening) coordinator = undefined; });
  return opening;
}

/** Called after operations stop, so Windows can release the coordinator file as well. */
export async function closeCoordination() {
  const opening = coordinator;
  if (!opening) return;
  try { (await opening.catch(() => undefined))?.close(); }
  finally { if (coordinator === opening) coordinator = undefined; }
}

/** A dead process is evidence of interruption, never permission to repeat its effects. */
export async function resourceStatus() {
  const db = await coordination();
  const rows = await waitForCoordinator(() => db.prepare("SELECT resource,pid,operation,acquired FROM locks ORDER BY resource").all());
  return rows.map((r) => ({ ...r, owner_alive: alive(Number(r.pid)) }));
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function coordinatorWrite<T>(fn: (db: DatabaseSync) => T, signal?: AbortSignal): Promise<T> {
  const db = await coordination();
  const result = await waitForCoordinator(() => {
    // Only acquisition may retry. A callback can write another database or the filesystem.
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn(db);
      db.exec("COMMIT");
      return { value };
    } catch (error) { db.exec("ROLLBACK"); return { error }; }
  }, signal);
  if ("error" in result) throw result.error;
  return result.value;
}

/** Snapshot active owners under the same gate used by old and new operation writers. */
export function withResourceSnapshot<T>(fn: (owners: Set<string>) => T): Promise<T> {
  return coordinatorWrite((db) => {
    const rows = db.prepare("SELECT DISTINCT token,pid FROM locks").all() as { token: string; pid: number }[];
    return fn(new Set(rows.filter((row) => alive(row.pid)).map((row) => row.token)));
  });
}

/** Canonical paths prevent symlink aliases from bypassing project ownership. */
export function projectResource(project: string) {
  const full = path.resolve(project);
  let parent = full;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const canonical = path.join(fs.realpathSync.native(parent), path.relative(parent, full));
  return `project:${process.platform === "win32" ? canonical.toLowerCase() : canonical}`;
}

/** Acquire all resources atomically; nested operations inherit ownership, other requests do not. */
export async function withResources<T>(keys: string[], operation: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!keys.length) return fn();
  const inherited = context.getStore();
  const owner = inherited ?? { token: crypto.randomUUID(), keys: new Set<string>() };
  const acquired = [...new Set(keys)].filter((k) => !owner.keys.has(k)).sort();
  if (!acquired.length) return fn();
  await coordinatorWrite((db) => {
    for (const key of acquired) {
      const previous = db.prepare("SELECT pid,operation,acquired FROM locks WHERE resource=?").get(key);
      invariant(!previous, "RESOURCE_BUSY", `Resource is reserved: ${key}`, previous ? { resource: key, ...previous, owner_alive: alive(Number(previous.pid)) } : undefined,
        "Wait for the owning operation. For a dead owner inspect effects, then job release_resource with the exact resource and owner_pid; resources are never stolen automatically");
      db.prepare("INSERT INTO locks VALUES(?,?,?,?,?)").run(key, owner.token, process.pid, operation, Date.now());
    }
  }, signal);
  acquired.forEach((k) => owner.keys.add(k));
  try { return await context.run(owner, fn); }
  finally {
    await coordinatorWrite((db) => {
      const release = db.prepare("DELETE FROM locks WHERE resource=? AND token=?");
      for (const key of acquired) release.run(key, owner.token);
    });
    acquired.forEach((key) => owner.keys.delete(key));
  }
}

/** Release only a verified dead owner after explicit reconciliation by the caller. */
export async function releaseResource(resource: string, ownerPid: number) {
  const db = await coordination();
  invariant(!alive(ownerPid), "RESOURCE_BUSY", "The owner is still alive; cancel its job instead");
  const result = await waitForCoordinator(() => db.prepare("DELETE FROM locks WHERE resource=? AND pid=?").run(resource, ownerPid));
  invariant(result.changes === 1, "CONFLICT", "Resource ownership changed or the resource was already released");
  return { released: resource, owner_pid: ownerPid, effects_replayed: false };
}

const asynchronous = new Set(["project.clean", "project.sync", "project.build", "project.test", "project.verify", "project.export_page", "run.build_run", "run.deploy", "ui_flow.replay", "sign.auto", "knowledge.update", "ui.form"]);

/** Resolve aliases before locking and before executing; the caller then uses this exact device. */
export async function operationResources(name: string, input: Record<string, any>, signal: AbortSignal): Promise<{ keys: string[]; target?: string }> {
  const action = String(input.action ?? "");
  if (name === "device" && ["app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback"].includes(action)) {
    (await import("../domains/device-controls.js")).validateControl(input);
    if (action === "app" && input.operation === "install") return { keys: [] };
  }
  if (name === "device" && action === "sqlite" && input.db && !input.db.startsWith("/") && input.db !== ":memory:") {
    const { appDatabasePath } = await import("../domains/device.js");
    appDatabasePath(input.bundle ?? "", input.db, input.module);
  }
  if (!name.startsWith("job:") && (asynchronous.has(`${name}.${action}`) || (name === "ui" && action === "layout" && input.forms) || (name === "code" && action === "lsp_restart" && input.resync))) return { keys: [] };
  if (name === "ui" && action === "act" && (input.duration_ms !== undefined || input.timeout_ms !== undefined || input.wait !== undefined || input.request_key !== undefined)
    && (await import("../domains/uibatch.js")).uiActionJob(input)) return { keys: [] };
  if (name === "ui" && action === "visual" && input.candidate_image !== undefined) return { keys: [] };
  const hot = name === "hot_reload" && action !== "stop_daemon"
    ? await (await import("../domains/hotreload.js")).hotReloadSelection((await import("../domains/project.js")).inspectProject(input.project, input.product), input.module, input.target, signal)
    : undefined;
  if (hot) { input.module = hot.module; input.target = hot.target; }
  const job = name.startsWith("job:") ? name.slice(4) : undefined;
  const device = job ? ["device_install", "testing_run", "build_run", "deploy", "flow_replay", "hot_reload", "hot_reset", "form_check", "form_inventory", "ui_long_press", "ui_scroll", "ark_debug_start"].includes(job) || (job === "project_test" && input.kind === "instrument") || (job === "verify" && !!input.target)
    : name === "run" || (name === "code" && action === "debug" && input.op === "attach") || (name === "device" && ["app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback", "sqlite", "send", "recv", "scenario", "databases", "fixture", "trace"].includes(action))
      || (name === "ui" && !["test_finish", "test_export", "test_log", "record_receipts", "record_archive", "record_restore"].includes(action))
      || (name === "ui_flow" && ["record", "stop"].includes(action));
  const keys: string[] = [];
  if (job === "testing_service" || job === "testing_run") keys.push("testing:services");
  if (input.project && job !== "form_matrix" && (job || (["project", "run", "code", "hot_reload", "ui_flow", "sign"].includes(name) || name === "ui" && ["visual", "test_start", "test_export"].includes(action)))) keys.push(projectResource(input.project));
  if (input.project && (["sync", "build", "build_run", "deploy", "project_clean", "project_test", "verify", "lsp_resync", "ark_debug_start"].includes(job ?? "")
    || name === "hot_reload" || name === "code" && action === "check" && input.fix)) {
    const { externalModuleRoots, projectFor } = await import("../domains/project.js");
    const profile = path.resolve(input.project, "build-profile.json5");
    if (fs.existsSync(profile)) keys.push(...externalModuleRoots(projectFor(input as { project: string; product?: string; modules?: string[] }).project).map(projectResource));
  }
  if (hot) keys.push(`device:${hot.target}`);
  if (name === "code" && action === "debug" && input.session_id) {
    const recorded = (await import("../domains/ark-debug.js")).debugTarget(input.session_id);
    invariant(!input.target || input.target === recorded, "CONFLICT", "Debug session belongs to another target", { target: recorded });
    if (input.op !== "events") keys.push(`device:${recorded}`);
  }
  if (name === "ui" && input.test_id) keys.push(`ui-test:${input.test_id}`);
  let target: string | undefined;
  if (device) {
    const { resolveTarget } = await import("../domains/device.js");
    const sessionTarget = name === "ui" && input.test_id ? await (await import("../domains/uitest.js")).testTarget(input.test_id) : undefined;
    target = await resolveTarget(input.target ?? sessionTarget, signal);
    invariant(!sessionTarget || target === sessionTarget, "CONFLICT", "UI test belongs to a different target", { target: sessionTarget });
    input.target = target;
    keys.push(`device:${target}`);
  }
  if (job === "layout_check" || name === "emulator" && !["list", "images", "license_view"].includes(action)) keys.push("emulator:manager");
  return { keys, target };
}

export function isOperationTarget(target: string) {
  return deviceSelection.getStore() === target && context.getStore()?.keys.has(`device:${target}`) === true;
}

/** Durable operation metadata, without argument values, credentials, SQL, or application contents. */
export async function withOperation<T>(name: string, input: Record<string, any>, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const { keys, target } = await operationResources(name, input, signal);
  if (!keys.length) return fn();
  const id = crypto.randomUUID();
  const base = { id, session, pid: process.pid, operation: name, action: input.action, resources: keys, bundle: typeof input.bundle === "string" ? input.bundle : null,
    caller_claim: process.env.DEVECO_CALLER ?? null, caller_authenticated: false, build_id: buildInfo.input_hash };
  const record = async (phase: string, code?: string) => {
    const owner_id = context.getStore()?.token;
    await appendAudit({ ...base, owner_id, job_id: input._job_id, at: new Date().toISOString(), phase, code });
  };
  const invoke = async () => {
    signal.throwIfAborted(); await record("intent");
    try { const result = await fn(); await record("returned"); return result; }
    catch (error) { await record("error", (error as { code?: string }).code ?? "INTERNAL"); throw error; }
  };
  return withResources(keys, name, () => target ? deviceSelection.run(target, invoke) : invoke(), signal);
}

/** Current composite operation only; unrelated caller/device audit history is never exported. */
export async function currentAudit() {
  const owner = context.getStore()?.token;
  return owner ? readAudit(owner) : [];
}
