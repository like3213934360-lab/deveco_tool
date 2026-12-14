import { randomUUID } from "node:crypto";
import { invariant } from "../core/errors.js";
import { projectResource } from "../core/operations.js";
import { pool } from "../core/sessions.js";

interface Renderer {
  failure?: AbortSignal;
  close(): Promise<void> | void;
}
interface Entry<T> {
  owner: string;
  renderer: T;
  busy: boolean;
  invalid: boolean;
  close(): Promise<void> | void;
}

/** A renderer owns mutable UI state. Only one request may drive it at a time. */
export class PreviewSessions<T extends Renderer> {
  private readonly entries = pool<Entry<T>>(2, () => this.idleMs);
  constructor(readonly idleMs = 120_000) {}

  open<R>(project: string, create: () => Promise<T>, run: (renderer: T, id: string) => Promise<R>) {
    return this.use(randomUUID(), project, run, create);
  }

  continue<R>(id: string, project: string, run: (renderer: T) => Promise<R>) {
    return this.use(id, project, run);
  }

  close(id: string, project: string) {
    return this.exclusive(id, project, undefined, () => this.entries.close(id));
  }

  private use<R>(id: string, project: string, run: (renderer: T, id: string) => Promise<R>, create?: () => Promise<T>) {
    return this.exclusive(id, project, create, async entry => {
      invariant(!entry.invalid, "NOT_FOUND", "Preview session is no longer usable");
      try {
        entry.renderer.failure?.throwIfAborted();
        const result = await run(entry.renderer, id);
        entry.renderer.failure?.throwIfAborted();
        return result;
      } catch (error) {
        await this.entries.close(id);
        throw error;
      }
    });
  }

  private exclusive<R>(id: string, project: string, create: (() => Promise<T>) | undefined, fn: (entry: Entry<T>) => Promise<R>) {
    const owner = projectResource(project);
    const start = create && (async () => {
      const renderer = await create();
      const exit = () => {
        if (!entry.busy) void this.entries.closeIf(id, entry);
      };
      const entry: Entry<T> = {
        renderer, owner, busy: false, invalid: false,
        close() {
          entry.invalid = true; // A failed cleanup still occupies capacity, but must never serve work.
          renderer.failure?.removeEventListener("abort", exit);
          return renderer.close();
        },
      };
      renderer.failure?.addEventListener("abort", exit, { once: true });
      return entry;
    });
    return this.entries.use(id, start, async entry => {
      invariant(entry.owner === owner, "CONFLICT", "Preview session belongs to another project");
      invariant(!entry.busy, "RESOURCE_BUSY", "Preview session is in use");
      entry.busy = true;
      try { return await fn(entry); }
      finally { entry.busy = false; }
    });
  }
}
