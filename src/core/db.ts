import { ToolError } from "./errors.js";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stateDir } from "./config.js";
import { waitForSqlite, writeTransaction } from "./sqlite.js";

let db: DatabaseSync | undefined;
let opening: { promise: Promise<DatabaseSync>; controller: AbortController } | undefined;

const schema = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  key TEXT UNIQUE,
  status TEXT NOT NULL,
  input TEXT NOT NULL,
  step TEXT,
  outputs TEXT NOT NULL DEFAULT '{}',
  result TEXT,
  error TEXT,
  owner INTEGER,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_updated ON jobs(updated);
CREATE TABLE IF NOT EXISTS job_timing (
  job_id TEXT PRIMARY KEY,
  attempt INTEGER,
  started INTEGER NOT NULL,
  finished INTEGER,
  prior_ms INTEGER
);
CREATE TRIGGER IF NOT EXISTS job_timing_cleanup AFTER DELETE ON jobs
BEGIN DELETE FROM job_timing WHERE job_id=old.id; END;
CREATE TABLE IF NOT EXISTS effects (
  job_id TEXT NOT NULL,
  step TEXT NOT NULL,
  state TEXT NOT NULL,
  receipt TEXT,
  updated INTEGER NOT NULL,
  PRIMARY KEY (job_id, step)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events(job_id, id);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  job_id TEXT,
  file TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_created ON artifacts(created,id);
CREATE INDEX IF NOT EXISTS artifacts_file ON artifacts(file);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  created INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_created ON audit_events(created);
CREATE INDEX IF NOT EXISTS audit_owner ON audit_events(owner,created);
CREATE TABLE IF NOT EXISTS credentials (
  provider TEXT PRIMARY KEY,
  data BLOB
);
CREATE TABLE IF NOT EXISTS exported_files (
  path TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  identity TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS exported_files_created ON exported_files(created,path);
CREATE TABLE IF NOT EXISTS retention_failures (
  path TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  failed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS retention_pins (
  path TEXT NOT NULL,
  owner TEXT NOT NULL,
  pid INTEGER NOT NULL,
  kind TEXT NOT NULL,
  PRIMARY KEY(path,owner)
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ui_tests (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated INTEGER NOT NULL
);
`;

/** One shared open per process. Failure leaves the database in place. */
export async function database(): Promise<DatabaseSync> {
  if (db) return db;
  if (opening) return opening.promise;
  const controller = new AbortController();
  const promise = openState(controller.signal).then((handle) => {
    if (controller.signal.aborted) { handle.close(); controller.signal.throwIfAborted(); }
    db = handle;
    return handle;
  }).finally(() => { if (opening?.promise === promise) opening = undefined; });
  opening = { promise, controller };
  return promise;
}

async function openState(signal: AbortSignal) {
  const { DatabaseSync } = await import("node:sqlite");
  signal.throwIfAborted();
  const file = path.join(stateDir(), "state.db");
  const handle = new DatabaseSync(file);
  try {
    await waitForSqlite(() => handle.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=OFF;"), signal);
    await writeTransaction(handle, () => handle.exec(schema), signal);
    // An existing table can be unreadable even when CREATE IF NOT EXISTS succeeds.
    for (const t of ["jobs", "job_timing", "effects", "events", "artifacts", "audit_events", "credentials", "exported_files", "retention_failures", "retention_pins", "kv", "ui_tests"])
      handle.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get();
    return handle;
  } catch (error) {
    handle.close();
    const code = Number((error as { errcode?: number }).errcode) & 255;
    if (code === 11 || code === 26) // SQLITE_CORRUPT or SQLITE_NOTADB
      throw new ToolError("STATE_CORRUPT", "Cannot read the MCP state database", { file, reason: (error as Error).message },
        "Preserve state.db and its WAL/SHM files. Check DEVECO_STATE_DIR or restore a verified backup before continuing");
    throw error;
  }
}

export async function writeState<T>(fn: (db: DatabaseSync) => T, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return writeTransaction(await database(), fn, signal);
}

export function closeDatabase() {
  opening?.controller.abort();
  opening = undefined;
  db?.close();
  db = undefined;
}

export async function kvGet(key: string): Promise<string | undefined> {
  const row = (await database()).prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  return row?.value;
}
export async function kvEntries(prefix: string): Promise<{ key: string; value: string }[]> {
  return (await database()).prepare("SELECT key,value FROM kv WHERE substr(key,1,?)=? ORDER BY key").all(prefix.length, prefix) as { key: string; value: string }[];
}
export async function kvDelete(key: string) {
  await writeState((db) => db.prepare("DELETE FROM kv WHERE key=?").run(key));
}
export async function kvSet(key: string, value: string) {
  await writeState((db) => db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value));
}
