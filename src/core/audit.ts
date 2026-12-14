import { database, writeState } from "./db.js";
import { transactionValue, tryTransaction, waitForSqlite } from "./sqlite.js";
import { sha256 } from "./files.js";
import { withResourceSnapshot } from "./coordination.js";

const DAY = 86400000;
let due = 0;
export const auditDeadline = () => due;

export async function appendAudit(row: Record<string, unknown>, signal?: AbortSignal) {
  const data = JSON.stringify(row), created = Date.parse(String(row.at));
  await writeState((db) => db.prepare("INSERT INTO audit_events VALUES(?,?,?,?)").run(sha256(data), String(row.owner_id ?? ""), created, data), signal);
  due = Math.min(due, created + DAY);
  (await import("./artifacts.js")).scheduleCleanup(1000);
}

export async function readAudit(owner: string) {
  return (await database()).prepare("SELECT data FROM audit_events WHERE owner=? ORDER BY created,rowid").all(owner)
    .map((row) => JSON.parse(String(row.data)) as Record<string, unknown>);
}

/** Keep an active operation's evidence until the owner releases its resource lock. */
export async function cleanupAudit(cutoff: number) {
  const db = await database();
  const result = await waitForSqlite(() => withResourceSnapshot((owners) => tryTransaction(db, () => {
    const active = [...owners];
    const eligible = active.length ? `owner NOT IN (${active.map(() => "?").join(",")})` : "1";
    db.prepare(`DELETE FROM audit_events WHERE created<=? AND ${eligible}`).run(cutoff, ...active);
    const next = db.prepare("SELECT MIN(created) AS created FROM audit_events WHERE created>?").get(cutoff) as { created: number | null };
    const held = db.prepare("SELECT 1 FROM audit_events WHERE created<=? LIMIT 1").get(cutoff);
    due = Math.min(Date.now() + (held ? 30000 : 3600000), (next.created ?? Infinity) + DAY);
  })));
  transactionValue(result);
}
