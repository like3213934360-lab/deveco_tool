import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { processIsGone } from "./pid.js";
import { invariant, ToolError } from "./errors.js";
import { waitForSqlite, writeTransaction } from "./sqlite.js";

interface Owner { token: string; keys: Set<string> }
const context = new AsyncLocalStorage<Owner>();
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

/** Acquire all resources atomically; nested operations inherit ownership, other requests do not. */
export async function withResources<T>(keys: string[], operation: string, fn: () => Promise<T>, signal?: AbortSignal, waitMs = 0): Promise<T> {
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
          const previous = db.prepare("SELECT pid,operation,acquired FROM locks WHERE resource=?").get(key);
          if (previous) {
            const ownerAlive = !processIsGone(Number(previous.pid));
            throw new ToolError("RESOURCE_BUSY", `Resource is reserved: ${key}`, { resource: key, ...previous, owner_alive: ownerAlive },
              "Wait for the owning operation. For a dead owner inspect effects, then job release_resource with the exact resource and owner_pid; resources are never stolen automatically",
              waitMs > 0 && ownerAlive);
          }
          db.prepare("INSERT INTO locks VALUES(?,?,?,?,?)").run(key, owner.token, process.pid, operation, Date.now());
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
  invariant(processIsGone(ownerPid), "RESOURCE_BUSY", "The owner is still alive; cancel its job instead");
  const result = await waitForSqlite(() => db.prepare("DELETE FROM locks WHERE resource=? AND pid=?").run(resource, ownerPid));
  invariant(result.changes === 1, "CONFLICT", "Resource ownership changed or the resource was already released");
  return { released: resource, owner_pid: ownerPid, effects_replayed: false };
}
