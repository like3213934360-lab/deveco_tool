import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { config, stateDir } from "./config.js";
import { database } from "./db.js";
import { invariant } from "./errors.js";
import { collectStorage, storageDeadline, storageTransaction, reportCleanup, type CleanupResult } from "./storage.js";
import { cleanupAudit, auditDeadline } from "./audit.js";

const extensions: Record<string, string> = {
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "application/zip": "zip",
  "image/png": "png",
  "image/jpeg": "jpg",
  "video/mp4": "mp4",
};

export function artifactDir() {
  const dir = path.join(stateDir(), "artifacts");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Reserve a file path for streaming output (e.g. process logs). Register with commitArtifact. */
export function artifactPath(mime = "text/plain") {
  const id = `a_${crypto.randomBytes(8).toString("hex")}`;
  return { id, file: path.join(artifactDir(), `${id}.${extensions[mime] ?? "bin"}`) };
}

export async function commitArtifact(id: string, file: string, mime: string, jobId?: string) {
  const bytes = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const db = await database();
  db
    .prepare("INSERT OR REPLACE INTO artifacts(id,job_id,file,mime,bytes,created) VALUES(?,?,?,?,?,?)")
    .run(id, jobId ?? null, file, mime, bytes, Date.now());
  db.prepare("DELETE FROM retention_failures WHERE path=?").run(file);
  scheduleCleanup(1000);
  return { artifact_id: id, bytes, mime };
}

export async function saveArtifact(data: string | Buffer, mime = "text/plain", jobId?: string) {
  const { id, file } = artifactPath(mime);
  fs.writeFileSync(file, data);
  return commitArtifact(id, file, mime, jobId);
}

async function lookup(id: string) {
  const row = (await database()).prepare("SELECT file,mime,bytes FROM artifacts WHERE id=? AND created>?").get(id, Date.now() - DAY) as
    | { file: string; mime: string; bytes: number }
    | undefined;
  invariant(row && fs.existsSync(row.file), "NOT_FOUND", `Artifact ${id} does not exist or was cleaned up`);
  return row;
}

/**
 * Text artifacts page by line: simple for models, never splits UTF-8, and the
 * response always says whether more remains (`next_line` null at the end).
 * `grep` filters lines first, which is usually what the model actually wants.
 */
export async function readArtifact(id: string, options: { line?: number; offset?: number; limit?: number; grep?: string } = {}, signal?: AbortSignal) {
  const row = await lookup(id);
  if (row.mime.startsWith("image/"))
    return { artifact_id: id, mime: row.mime, bytes: row.bytes, image: fs.readFileSync(row.file).toString("base64") };
  if (!row.mime.startsWith("text/") && row.mime !== "application/json")
    return { artifact_id: id, mime: row.mime, bytes: row.bytes, file: row.file, note: "Binary artifact: open the file path directly" };
  const { readTextPage } = await import("./artifact-text.js");
  return { artifact_id: id, mime: row.mime, ...await readTextPage(row.file, options, signal) };
}

const DAY = 86400000;
const BATCH = 64;
const RECHECK = 60000;
let cleaning: Promise<CleanupResult> | undefined;
let ticking = false;
let timer: NodeJS.Timeout | undefined;
let wakeAt = Infinity;
let maintenanceAt = 0;
let discoveryAt = 0;
let orphanAt = Infinity;
let stopped = false;

/** Age checks use indexed, bounded pages; directory discovery and quotas run only on maintenance. */
async function sweep(maintenance: boolean, discover: boolean) {
  const db = await database();
  const cfg = config();
  const cutoff = Date.now() - DAY;
  const result: CleanupResult = { removed: 0, failed: 0 };
  const pending: { path: string; code: string; current: () => boolean }[] = [];
  const blocked = db.prepare("SELECT 1 FROM retention_failures WHERE path=?");
  const mark = db.prepare("INSERT OR IGNORE INTO retention_failures(path,code,failed_at) VALUES(?,?,?)");
  const flushFailures = () => {
    if (!pending.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of pending) {
        if (!item.current()) continue;
        if (mark.run(item.path, item.code, Date.now()).changes) {
          result.failed++;
          result.first_failure ??= { path: item.path, code: item.code };
        }
      }
      db.exec("COMMIT");
      pending.length = 0;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  const remove = async (file: string, current: () => boolean) => {
    try { await fs.promises.unlink(file); result.removed++; return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      pending.push({ path: file, code: ((error as NodeJS.ErrnoException).code ?? "UNKNOWN").slice(0, 64), current });
      return false;
    }
  };
  const prune = async (where: string, params: number[] = [], bytesToFree = Infinity) => {
    const select = db.prepare(`SELECT id AS key,file,bytes,created FROM artifacts WHERE (${where}) AND NOT EXISTS (SELECT 1 FROM retention_failures WHERE path=artifacts.file) AND (created,id)>(?,?) ORDER BY created,id LIMIT ${BATCH}`);
    const forget = db.prepare("DELETE FROM artifacts WHERE id=? AND created=?");
    const unchanged = db.prepare("SELECT 1 FROM artifacts WHERE id=? AND created=?");
    let created = -1, last = "";
    while (bytesToFree > 0) {
      const rows = select.all(...params, created, last) as { key: string; file: string; bytes: number; created: number }[];
      if (!rows.length) break;
      const removed = [];
      for (const row of rows) {
        if (bytesToFree <= 0) break;
        if (!unchanged.get(row.key, row.created) || blocked.get(row.file)) continue;
        if (await remove(row.file, () => !!unchanged.get(row.key, row.created))) { removed.push(row); bytesToFree -= row.bytes; }
      }
      // One short transaction per page, never hold a SQLite lock across filesystem awaits.
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of removed) forget.run(row.key, row.created);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      flushFailures();
      const end = rows[rows.length - 1]!;
      created = end.created; last = end.key;
      await yieldTurn();
    }
  };
  // Active or paused jobs must not exempt their media from the 24-hour limit.
  await prune("created<=?", [cutoff]);
  // Publication and expiry share a short write transaction across MCP processes.
  const exportsDue = db.prepare(`SELECT path,identity,created FROM exported_files
    WHERE created<=? AND (created,path)>(?,?) AND NOT EXISTS
    (SELECT 1 FROM retention_failures WHERE path=exported_files.path) ORDER BY created,path LIMIT ${BATCH}`);
  const sameExport = db.prepare("SELECT 1 FROM exported_files WHERE path=? AND identity=? AND created=?");
  const forgetExport = db.prepare("DELETE FROM exported_files WHERE path=? AND identity=? AND created=?");
  let exportedAt = -1, exportedPath = "";
  for (;;) {
    const rows = exportsDue.all(cutoff, exportedAt, exportedPath) as { path: string; identity: string; created: number }[];
    if (!rows.length) break;
    storageTransaction(db, () => {
      for (const row of rows) {
        const fields = [row.path, row.identity, row.created] as const;
        if (!sameExport.get(...fields) || blocked.get(row.path)) continue;
        try {
          if (exportIdentity(row.path) === row.identity) { fs.unlinkSync(row.path); result.removed++; }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") {
            if (mark.run(row.path, (code ?? "UNKNOWN").slice(0, 64), Date.now()).changes) {
              result.failed++;
              result.first_failure ??= { path: row.path, code: (code ?? "UNKNOWN").slice(0, 64) };
            }
            continue;
          }
        }
        forgetExport.run(...fields);
      }
    });
    const end = rows[rows.length - 1]!;
    exportedAt = end.created;
    exportedPath = end.path;
    await yieldTurn();
  }
  if (maintenance || Date.now() >= auditDeadline()) await cleanupAudit(cutoff);
  if (maintenance) {
    db.prepare("DELETE FROM exports WHERE created<=?").run(cutoff);
    const active = "('queued','running','needs_input')";
    const old = db.prepare(`SELECT id FROM jobs WHERE status NOT IN ${active} AND (updated<=? OR id IN (SELECT id FROM jobs WHERE status NOT IN ${active} ORDER BY updated DESC LIMIT -1 OFFSET ?)) LIMIT ${BATCH}`);
    while (true) {
      const rows = old.all(cutoff, cfg.max_jobs) as { id: string }[];
      if (!rows.length) break;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { id } of rows) {
          db.prepare("DELETE FROM jobs WHERE id=?").run(id);
          db.prepare("DELETE FROM effects WHERE job_id=?").run(id);
          db.prepare("DELETE FROM events WHERE job_id=?").run(id);
        }
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      await yieldTurn();
    }
    await prune("job_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id=artifacts.job_id)");
    const budget = cfg.max_artifact_mb * 1024 * 1024;
    // Unreclaimable files cannot be made smaller by repeatedly evicting healthy new output.
    const { used } = db.prepare("SELECT COALESCE(SUM(bytes),0) AS used FROM artifacts WHERE NOT EXISTS (SELECT 1 FROM retention_failures WHERE path=artifacts.file)").get() as { used: number };
    if (used > budget) await prune("1", [], used - budget);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ui_tests'").get()) {
      db.prepare("DELETE FROM ui_tests WHERE updated<=?").run(cutoff);
    }
  }
  // Discover crash leftovers hourly, streaming directory entries instead of retaining a file list.
  // Once discovered, each earliest orphan deadline participates in the same timer as registered files.
  if (discover) {
    orphanAt = Infinity;
    const known = db.prepare("SELECT 1 FROM artifacts WHERE file=? LIMIT 1");
    const dir = artifactDir();
    let count = 0;
    for await (const entry of await fs.promises.opendir(dir)) {
      const file = path.join(dir, entry.name);
      if (entry.isFile() && !known.get(file) && !blocked.get(file)) {
        let stat;
        try { stat = await fs.promises.stat(file); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") pending.push({ path: file, code: ((error as NodeJS.ErrnoException).code ?? "UNKNOWN").slice(0, 64), current: () => !known.get(file) });
        }
        if (stat) {
          const expires = Math.min(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs, stat.mtimeMs) + DAY;
          if (expires <= Date.now() && !known.get(file)) await remove(file, () => !known.get(file));
          else orphanAt = Math.min(orphanAt, expires);
        }
      }
      if (++count % BATCH === 0) { flushFailures(); await yieldTurn(); }
    }
  }
  flushFailures();
  if (Date.now() >= storageDeadline()) {
    const stored = await collectStorage();
    result.removed += stored.removed; result.failed += stored.failed;
    result.first_failure ??= stored.first_failure;
  }
  return result;
}

/** File failures are itemized in SQLite and counted; infrastructure failures reject the sweep. */
export async function cleanup(maintenance = true, discover = true): Promise<CleanupResult> {
  // An explicit request must inspect state created after an older sweep took its snapshot.
  // Concurrent requests arriving together still share the next sweep; failed paths stay blocked.
  await cleaning;
  if (!cleaning) {
    if (maintenance) maintenanceAt = Date.now() + 3600000;
    if (discover) discoveryAt = Date.now() + 3600000;
    cleaning = sweep(maintenance, discover).finally(() => { cleaning = undefined; });
  }
  return cleaning;
}

export function exportIdentity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(":");
}

export async function trackExport(file: string, publish?: () => void) {
  const resolved = path.resolve(file);
  const existing = publish ? undefined : exportIdentity(resolved);
  const db = await database();
  storageTransaction(db, () => {
    publish?.();
    const identity = publish ? exportIdentity(resolved) : existing;
    invariant(identity, "EVIDENCE_MISSING", "Exported file is missing", { file: resolved });
    db.prepare("INSERT OR REPLACE INTO exported_files(path,created,identity) VALUES(?,?,?)").run(resolved, Date.now(), identity);
    db.prepare("DELETE FROM exports WHERE path=?").run(resolved);
    db.prepare("DELETE FROM retention_failures WHERE path=?").run(resolved);
  });
  scheduleCleanup(1000);
}

/** Stage large writes off the state database lock, then publish a complete file and its identity. */
export async function writeExport(file: string, write: (temporary: string) => Promise<void>) {
  const parent = path.dirname(file);
  await fs.promises.mkdir(parent, { recursive: true });
  const resolved = fs.existsSync(file) ? fs.realpathSync.native(file) : path.join(fs.realpathSync.native(parent), path.basename(file));
  const temporary = path.join(path.dirname(resolved), `.deveco-export-${crypto.randomUUID()}.tmp`);
  try {
    await write(temporary);
    await trackExport(resolved, () => fs.renameSync(temporary, resolved));
  } finally { await fs.promises.rm(temporary, { force: true }); }
  return file;
}

function arm(at: number) {
  if (stopped || at >= wakeAt) return;
  clearTimeout(timer);
  wakeAt = at;
  timer = setTimeout(() => {
    wakeAt = Infinity;
    void tick();
  }, Math.max(0, at - Date.now())).unref();
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const result = await (cleaning ?? cleanup(Date.now() >= maintenanceAt, Date.now() >= Math.min(discoveryAt, orphanAt)));
    reportCleanup(result);
    if (stopped) return;
    const db = await database();
    const artifact = db.prepare("SELECT created FROM artifacts WHERE NOT EXISTS (SELECT 1 FROM retention_failures WHERE path=artifacts.file) ORDER BY created LIMIT 1").get() as { created: number } | undefined;
    const exported = db.prepare("SELECT created FROM exported_files WHERE NOT EXISTS (SELECT 1 FROM retention_failures WHERE path=exported_files.path) ORDER BY created LIMIT 1").get() as { created: number } | undefined;
    // Cheap reconciliation catches another writer, wall-clock changes and wake from sleep.
    arm(Math.min(Date.now() + RECHECK, maintenanceAt, discoveryAt, orphanAt, storageDeadline(), auditDeadline(), (artifact?.created ?? Infinity) + DAY, (exported?.created ?? Infinity) + DAY));
  } catch (error) {
    stopped = true;
    clearTimeout(timer);
    wakeAt = Infinity;
    process.stderr.write(`[retention] Cleanup stopped: ${JSON.stringify((error as Error).message.slice(0, 500))}. No automatic retry; fix the error and restart MCP.\n`);
  } finally {
    ticking = false;
  }
}

/** One unref timer for deadlines and coalesced quota checks, off the handshake path. */
export function scheduleCleanup(delayMs = 0) {
  if (stopped) return;
  maintenanceAt = Math.min(maintenanceAt, Date.now() + delayMs);
  arm(Date.now() + delayMs);
}

/** Stop before closing SQLite; pending filesystem operations must finish first. */
export async function stopCleanup() {
  stopped = true;
  clearTimeout(timer);
  wakeAt = Infinity;
  await cleaning;
}
