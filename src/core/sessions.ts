import { config } from "./config.js";
import { ToolError } from "./errors.js";

/**
 * Keyed pool of long-lived resources (language servers, log streams, watchers).
 * Each entry has a single unref'd idle timer that is re-armed on use, so an
 * idle server costs nothing and never keeps the process alive.
 */
interface Closable {
  close(): Promise<void> | void;
}
interface Entry<T extends Closable> {
  value: Promise<T>;
  timer?: NodeJS.Timeout;
  active: number;
  idleUntil?: number;
}

export class SessionPool<T extends Closable> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly retiring = new Map<string, Promise<void>>();
  constructor(
    private readonly limit = 4,
    private readonly idleMs = () => config().session_idle_minutes * 60000,
  ) {}

  /** Omit create to require an existing session in this MCP process. */
  async use<R>(key: string, create: (() => Promise<T>) | undefined, fn: (value: T) => Promise<R>): Promise<R> {
    let entry = this.entries.get(key);
    if (!entry) {
      if (!create) throw new ToolError("NOT_FOUND", "Session expired, closed or owned by another MCP process");
      // Reserve synchronously, before awaiting an eviction or starting the process.
      const retired = this.evict();
      entry = { value: retired.then(create), active: 0 };
      this.entries.set(key, entry);
      const created = entry;
      entry.value.catch(() => { if (this.entries.get(key) === created) this.entries.delete(key); });
    }
    clearTimeout(entry.timer);
    entry.idleUntil = undefined;
    entry.active++;
    try {
      return await fn(await entry.value);
    } finally {
      entry.active--;
      if (entry.active === 0 && this.entries.get(key) === entry) {
        const ttl = this.idleMs();
        entry.idleUntil = Date.now() + ttl;
        entry.timer = setTimeout(() => void this.close(key).catch(reportCleanup), ttl);
        entry.timer.unref();
      }
    }
  }

  has(key: string) {
    return this.entries.has(key);
  }
  keys() {
    return [...this.entries.keys()];
  }

  async close(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return this.retiring.get(key);
    this.entries.delete(key);
    clearTimeout(entry.timer);
    // A failed startup was reported to its caller; a failed cleanup must remain visible.
    const closed = entry.value.catch(() => undefined).then(value => value?.close());
    this.retiring.set(key, closed);
    try { await closed; }
    catch (error) { this.entries.set(key, entry); throw error; }
    finally { if (this.retiring.get(key) === closed) this.retiring.delete(key); }
  }

  /** Close `key` only if it still holds `value` (a stale instance must not close its replacement). */
  async closeIf(key: string, value: T) {
    const entry = this.entries.get(key);
    if (entry && (await entry.value.catch(() => undefined)) === value && this.entries.get(key) === entry) await this.close(key).catch(reportCleanup);
  }

  snapshot() {
    const active = [...this.entries.values()].filter(e => e.active).length;
    return { limit: this.limit, active, idle: this.entries.size - active, closing: this.retiring.size,
      idle_remaining_ms: [...this.entries.values()].flatMap(e => e.idleUntil ? [Math.max(0, e.idleUntil - Date.now())] : []).sort((a, b) => a - b) };
  }

  async releaseIdle() {
    const eligible = [...this.entries].filter(([, entry]) => !entry.active);
    await finishClosing(eligible.map(([key]) => this.close(key)));
    return eligible.length;
  }

  async closeAll() {
    await finishClosing([...this.retiring.values(), ...this.keys().map(key => this.close(key))]);
  }

  private evict(): Promise<void> {
    const closing = [...this.retiring.values()];
    if (this.entries.size >= this.limit) {
      const idle = [...this.entries].find(([, e]) => e.active === 0);
      if (!idle) throw new ToolError("RESOURCE_BUSY", "All sessions are in use", { limit: this.limit }, "Wait for an active request to finish before opening another session", true);
      closing.push(this.close(idle[0]));
    }
    return closing.length ? finishClosing(closing) : Promise.resolve();
  }
}

async function finishClosing(work: Iterable<Promise<void>>) {
  const errors = (await Promise.allSettled(work)).filter(r => r.status === "rejected").map(r => r.reason);
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Multiple session cleanups failed");
}

function reportCleanup(error: unknown) {
  process.stderr.write(`[sessions] Cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
}

const pools = new Set<SessionPool<any>>();
type Cache = "arkts_checker" | "language_server" | "design_browser" | "input_scanner";
const caches = new Map<Cache, SessionPool<Closable>>();
export function cacheStatus() {
  return Object.fromEntries([...caches].map(([name, pool]) => [name, pool.snapshot()]));
}

/** Only disposable worker caches opt in. A paused debugger or a live preview belongs to its caller. */
export async function releaseIdle() {
  const released: Partial<Record<Cache, number>> = {};
  await finishClosing([...caches].map(async ([name, pool]) => { released[name] = await pool.releaseIdle(); }));
  return { scope: "current MCP process", released, remaining: cacheStatus() };
}

export function pool<T extends Closable>(limit?: number, idleMs?: () => number, cache?: Cache) {
  const created = new SessionPool<T>(limit, idleMs);
  pools.add(created);
  if (cache) caches.set(cache, created);
  return created;
}
export async function closeAllSessions() {
  await finishClosing([...pools].map(p => p.closeAll()));
}
