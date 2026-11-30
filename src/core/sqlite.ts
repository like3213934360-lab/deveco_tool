import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

/** Yield between attempts to acquire a SQLite lock on either shared database. */
export async function waitForSqlite<T>(attempt: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + 5000;
  for (;;) {
    signal?.throwIfAborted();
    try { return await attempt(); }
    catch (error) {
      const code = Number((error as { errcode?: number }).errcode) & 255;
      const remaining = deadline - performance.now();
      if ((code !== 5 && code !== 6) || remaining <= 0) throw error;
      await delay(Math.min(40, remaining), undefined, { signal });
    }
  }
}

type TransactionResult<T> = { value: T } | { error: unknown };

/** Only BEGIN may be retried. A callback may also publish files or record a device effect. */
export function tryTransaction<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T): TransactionResult<T> {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn(db);
    db.exec("COMMIT");
    return { value };
  } catch (error) {
    try { db.exec("ROLLBACK"); }
    catch (rollback) { return { error: new AggregateError([error, rollback], "SQLite transaction and rollback failed") }; }
    return { error };
  }
}

export function transactionValue<T>(result: TransactionResult<T>): T {
  if ("error" in result) throw result.error;
  return result.value;
}

export async function writeTransaction<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T, signal?: AbortSignal) {
  return transactionValue(await waitForSqlite(() => tryTransaction(db, fn), signal));
}
