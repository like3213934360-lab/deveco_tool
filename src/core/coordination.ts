import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { processIsGone } from "./pid.js";
import { invariant, ToolError } from "./errors.js";
import { jobWaitHint, resourceWaitHint } from "./limits.js";
import { waitForSqlite, writeTransaction } from "./sqlite.js";

interface Owner { token: string; keys: Set<string> }
const context = new AsyncLocalStorage<Owner>();
// Link only our own active reservation to a waitable job. A PID or the
// operation name alone cannot distinguish concurrent jobs or state directories.
const ownerJobs = new Map<string, string>();
// Explicit device-lock operations shared across MCP processes. Unmarked
// operations, including older versions' "ui" and "job:ui_frame", are writers.
export type DeviceAccess = "device.read" | "ui.smart";
let coordinator: Promise<DatabaseSync> | undefined;

export function currentOwner(): { readonly token: string; readonly keys: ReadonlySet<string> } | undefined {
  return context.getStore();
}

/** Shared by all state directories on this host. An explicit override selects a coordination domain. */
export function coordinationDirectory() {
  return path.resolve(process.env.DEVECO_COORDINATION_DIR ?? path.join(os.homedir(), ".deveco-mcp", "coordination"));
}

function coordination() {
  if (coordinator) return coordinator;
  const opening = (async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = coordinationDirectory();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path.join(dir, "resources.db"));
    try {
      await waitForSqlite(() => {
        db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        db.exec("CREATE TABLE IF NOT EXISTS locks(resource TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, operation TEXT NOT NULL, acquired INTEGER NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS ui_parts(token TEXT, part TEXT, name TEXT, local INTEGER, endpoint TEXT, PRIMARY KEY(token,part))");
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
  const rows = await waitForSqlite(() => db.prepare("SELECT resource,pid,operation,acquired FROM locks ORDER BY resource").all());
  return rows.map((r) => ({ ...r, owner_alive: !processIsGone(Number(r.pid)) }));
}

async function coordinatorWrite<T>(fn: (db: DatabaseSync) => T, signal?: AbortSignal): Promise<T> {
  return writeTransaction(await coordination(), fn, signal);
}

/** Snapshot active owners under the same gate used by old and new operation writers. */
export function withResourceSnapshot<T>(fn: (owners: Set<string>) => T): Promise<T> {
  return coordinatorWrite((db) => {
    const rows = db.prepare("SELECT DISTINCT token,pid FROM locks").all() as { token: string; pid: number }[];
    return fn(new Set(rows.filter((row) => !processIsGone(row.pid)).map((row) => row.token)));
  });
}

function assertAvailable(db: DatabaseSync, key: string, topLevel: boolean, waitMs: number) {
  const previous = db.prepare("SELECT pid,operation,acquired,token FROM locks WHERE resource=?").get(key);
  if (!previous) return;
  const { token, ...info } = previous;
  const blocking = previous.pid === process.pid ? ownerJobs.get(String(token)) : undefined;
  const ownerAlive = !processIsGone(Number(previous.pid));
  const device = key.startsWith("device:"), project = key.startsWith("project:");
  const next = blocking ? jobWaitHint(blocking) : ownerAlive && (device || project) ? resourceWaitHint(key) : undefined;
  const recheck = project ? " Recheck the project version and preview before writing."
    : device ? " Recheck the foreground and intent before input." : "";
  const hint = !ownerAlive ? "The owner exited. Inspect effects first, then use job release_resource with the exact resource and owner_pid."
    : (blocking ? "Wait on the blocking job." : `Wait for ${previous.operation} to finish. No operation started.`) + recheck;
  throw new ToolError("RESOURCE_BUSY", `Resource is reserved: ${key}`, { resource: key, ...info, owner_alive: ownerAlive,
    ...(topLevel && device && { action_sent: false }), ...(next && { next }) }, hint, waitMs > 0 && ownerAlive);
}

/** A project snapshot reads the exact reservation without competing for ownership. */
export async function checkReservation(resource: string, signal: AbortSignal) {
  // A cold coordinator may itself be waiting on SQLite. Stop this caller
  // without cancelling the shared initialization for other requests.
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const db = await Promise.race([coordination(), stopped.promise]);
    await waitForSqlite(() => assertAvailable(db, resource, true, 0), signal);
  } finally { signal.removeEventListener("abort", stop); }
}

/** Acquire all resources atomically; nested operations inherit ownership, other requests do not. */
export async function withResources<T>(keys: string[], operation: string, fn: () => Promise<T>, signal?: AbortSignal,
  { waitMs = 0, jobId, deviceAccess }: { waitMs?: number; jobId?: string; deviceAccess?: DeviceAccess } = {}): Promise<T> {
  if (!keys.length) return fn();
  const inherited = context.getStore();
  const owner = inherited ?? { token: crypto.randomUUID(), keys: new Set<string>() };
  const acquired = [...new Set(keys)].filter((k) => !owner.keys.has(k)).sort();
  if (!acquired.length) return fn();
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      await coordinatorWrite((db) => {
        for (const key of acquired) {
          assertAvailable(db, key, !inherited, waitMs);
          const label = !inherited && deviceAccess && key.startsWith("device:") ? deviceAccess : operation;
          db.prepare("INSERT INTO locks VALUES(?,?,?,?,?)").run(key, owner.token, process.pid, label, Date.now());
        }
      }, signal);
      break;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof ToolError && error.code === "RESOURCE_BUSY" && error.retryable) || remaining <= 0) throw error;
      await delay(Math.min(50, remaining), undefined, { signal });
    }
  }
  acquired.forEach((k) => owner.keys.add(k));
  if (!inherited && jobId) ownerJobs.set(owner.token, jobId);
  try { return await context.run(owner, fn); }
  finally {
    if (!inherited) ownerJobs.delete(owner.token);
    await coordinatorWrite((db) => {
      const release = db.prepare("DELETE FROM locks WHERE resource=? AND token=?");
      for (const key of acquired) release.run(key, owner.token);
    });
    acquired.forEach((key) => owner.keys.delete(key));
  }
}

export interface ControlPart {
  part: "agent" | "screen" | "press";
  name: string | null;
  local: number | null;
  endpoint: string | null;
}
function controlParts(db: DatabaseSync, token: string) {
  return db.prepare("SELECT part,name,local,endpoint FROM ui_parts WHERE token=?").all(token) as unknown as ControlPart[];
}

const custody = new AsyncLocalStorage<string>();
const markerId = (token: string) => crypto.hash("sha256", token).slice(0, 32);

/** Only private resource names and confirmed forwards survive a crash. No
 * controller ID, URL, driver handle or action can be restored from these. */
export async function recordPart(part: ControlPart["part"], name?: string, port?: { local: number; endpoint: string }) {
  const token = custody.getStore();
  if (!token) return;
  await coordinatorWrite(db => {
    if (!name && !port) db.prepare("DELETE FROM ui_parts WHERE token=? AND part=?").run(token, part);
    else db.prepare("INSERT OR REPLACE INTO ui_parts VALUES(?,?,?,?,?)")
      .run(token, part, name ?? null, port?.local ?? null, port?.endpoint ?? null);
  });
}

function liveOwner(pid: unknown) {
  // Permission denied proves neither liveness nor death. Never grant
  // concurrency when the peer cannot be checked.
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { return process.kill(pid, 0); }
  catch (e) {
    if (["ESRCH", "EPERM", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) return false;
    throw e;
  }
}

// Keep ui.claim visible to older hosts. Only the matching live device lock
// can vouch for its in-flight link creation. A lost receipt is not a session.
function controls(db: DatabaseSync) {
  const rows = db.prepare(`SELECT c.resource,c.pid,c.operation,c.token,d.operation AS phase FROM locks c
    LEFT JOIN locks d ON d.resource='device:' || substr(c.resource,length('ui-control:')+1) AND d.pid=c.pid
    WHERE c.resource LIKE 'ui-control:%'`).all();
  return rows.map(({ resource, pid, operation, token, phase }) => ({ resource, pid, operation, token,
    opening: operation === "ui.claim" && phase === "ui.opening" && liveOwner(pid) }));
}

export async function activeControls(signal?: AbortSignal) {
  const db = await coordination();
  return waitForSqlite(() => controls(db), signal);
}

/** A plain writer may already have passed its guard on an alias. Only known
 * readers and smart operations that must win the same atomic link can overlap. */
export async function reserveControl(target: string) {
  const key = "ui-control:" + target, device = "device:" + target, token = crypto.randomUUID(), owner = currentOwner();
  invariant(owner && owner.keys.has(device), "CONFLICT", "Control requires the device reservation");
  const opening = await coordinatorWrite(db => {
    const live = controls(db);
    const busy = live.find(row => row.resource === key || row.operation !== "ui.session" && !row.opening)
      ?? db.prepare("SELECT resource,operation,pid FROM locks WHERE resource LIKE 'device:%' AND token<>?").all(owner.token).find(row => {
        if (row.operation === "ui.opening") return !live.some(c => c.opening && c.resource === "ui-control:" + String(row.resource).slice(7));
        return row.operation !== "device.read" && row.operation !== "ui.smart" || !liveOwner(row.pid);
      });
    invariant(!busy, "RESOURCE_BUSY", "Cannot establish exclusive device control during another operation",
      { resource: busy?.resource, action_sent: false });
    db.prepare("INSERT INTO locks VALUES(?,?,?,?,?)").run(key, token, process.pid, "ui.claim", Date.now());
    return db.prepare("UPDATE locks SET operation='ui.opening' WHERE resource=? AND token=? AND operation='ui.smart'")
      .run(device, owner.token).changes === 1;
  });
  const settle = (claimed: boolean) => coordinatorWrite(db => {
    if (opening) {
      const ended = db.prepare("UPDATE locks SET operation='ui.smart' WHERE resource=? AND token=? AND operation='ui.opening'").run(device, owner.token);
      invariant(ended.changes === 1, "CONFLICT", "Device reservation changed");
    }
    if (claimed) {
      const result = db.prepare("UPDATE locks SET operation='ui.session' WHERE resource=? AND token=?").run(key, token);
      invariant(result.changes === 1, "CONFLICT", "Device control reservation changed");
    }
  });
  const release = () => coordinatorWrite(db => {
    db.prepare("DELETE FROM ui_parts WHERE token=?").run(token);
    const result = db.prepare("DELETE FROM locks WHERE resource=? AND token=?").run(key, token);
    invariant(result.changes === 1, "CONFLICT", "Device control reservation changed");
  });
  const parts = async () => {
    const db = await coordination();
    return waitForSqlite(() => controlParts(db, token));
  };
  return { settle, release, parts, marker: markerId(token), run: <T>(work: () => Promise<T>) => custody.run(token, work) };
}

/** Release only a verified dead owner after explicit reconciliation by the caller. */
export async function releaseResource(resource: string, ownerPid: number) {
  const db = await coordination();
  invariant(processIsGone(ownerPid), "RESOURCE_BUSY", "The owner is still alive; cancel its job instead");
  if (resource.startsWith("ui-control:")) {
    // Keep the reservation throughout cleanup. Claiming the exact dead row
    // also serializes two hosts trying to reconcile it at the same time.
    const target = resource.slice("ui-control:".length);
    const { token, parts } = await coordinatorWrite(db => {
      const row = db.prepare("UPDATE locks SET pid=? WHERE resource=? AND pid=? RETURNING token").get(process.pid, resource, ownerPid);
      invariant(row && typeof row.token === "string", "CONFLICT", "Control ownership changed");
      return { token: row.token, parts: controlParts(db, row.token) };
    });
    try {
      await (await import("../domains/ui-control.js")).reconcileControl(target, markerId(token), parts);
      await coordinatorWrite(db => {
        db.prepare("DELETE FROM ui_parts WHERE token=?").run(token);
        const result = db.prepare("DELETE FROM locks WHERE resource=? AND token=? AND pid=?").run(resource, token, process.pid);
        invariant(result.changes === 1, "CONFLICT", "Control ownership changed");
      });
      return { released: resource, owner_pid: ownerPid, effects_replayed: false, reconciled: parts.map(p => p.part) };
    } catch (e) {
      await coordinatorWrite(db => db.prepare("UPDATE locks SET pid=? WHERE resource=? AND token=? AND pid=?")
        .run(ownerPid, resource, token, process.pid));
      throw e;
    }
  }
  const result = await waitForSqlite(() => db.prepare("DELETE FROM locks WHERE resource=? AND pid=?").run(resource, ownerPid));
  invariant(result.changes === 1, "CONFLICT", "Resource ownership changed or the resource was already released");
  return { released: resource, owner_pid: ownerPid, effects_replayed: false };
}
