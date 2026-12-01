import type { ChildProcess } from "node:child_process";
import { ToolError } from "./errors.js";
import { killTree } from "./proc.js";

type Pending = { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout; cleanup(): void };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Shared bounded framing for SDK responses and editor notifications. */
export class LspMessages {
  private readonly header = Buffer.allocUnsafe(8192 + 4);
  private length = 0;
  private used = 0; // Bytes of the current header or body.
  private body?: Buffer;
  clear() { this.used = 0; this.length = 0; this.body = undefined; }
  *receive(chunk: Buffer): Generator<any> {
    let at = 0;
    while (at < chunk.length) {
      if (!this.length) {
        const byte = chunk[at++]!;
        this.header[this.used++] = byte;
        if (byte === 10 && this.used >= 4 && this.header.readUInt32BE(this.used - 4) === 0x0d0a0d0a) {
          const header = this.header.toString("latin1", 0, this.used - 4);
          const fields = header.includes("\r\n") ? header.split("\r\n").filter(line => /^Content-Length:/i.test(line)) : [header];
          const size = fields.length === 1 ? Number(/^Content-Length:[ \t]*(\d+)[ \t]*$/i.exec(fields[0]!)?.[1]) : NaN;
          if (!Number.isSafeInteger(size) || size < 1 || size > 16 * 1024 * 1024)
            throw new ToolError("LSP_PROTOCOL_ERROR", "Invalid language-server Content-Length (maximum 16 MiB)");
          this.length = size;
          this.used = 0;
        } else if (this.used > 8192) {
          // Only an unfinished CRLFCRLF may extend past the header limit.
          const tail = this.header.toString("latin1", this.used - 3, this.used);
          if (!["\r", "\r\n", "\r\n\r"].some(prefix => this.used - prefix.length <= 8192 && tail.endsWith(prefix)))
            throw new ToolError("LSP_PROTOCOL_ERROR", "Language-server header exceeds 8 KiB");
        }
        continue;
      }
      const take = Math.min(chunk.length - at, this.length - this.used);
      let body = chunk.subarray(at, at + take);
      at += take;
      if (take < this.length) {
        this.body ??= Buffer.allocUnsafe(this.length);
        body.copy(this.body, this.used);
        this.used += take;
        if (this.used < this.length) return;
        body = this.body;
      }
      this.clear();
      let message: any;
      try {
        message = JSON.parse(utf8.decode(body));
        if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error("Expected an object");
      } catch { throw new ToolError("LSP_PROTOCOL_ERROR", "Invalid language-server JSON message"); }
      yield message;
    }
  }
}

/** Minimal LSP JSON-RPC over stdio (Content-Length framing). No external dependency. */
export class LspClient {
  private readonly messages = new LspMessages();
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, (params: any) => void>();
  private closed = false;
  private readonly exited: Promise<void>;
  private closing?: Promise<void>;

  constructor(readonly child: ChildProcess) {
    this.exited = new Promise((resolve) => child.once("close", () => resolve()));
    child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stderr?.resume();
    child.once("error", (error) => this.fail(new ToolError("LSP_EXITED", `Cannot start language server: ${error.message}`), true));
    child.once("exit", () => this.fail(new ToolError("LSP_EXITED", "Language server exited")));
    child.stdin!.on("error", () => this.fail(new ToolError("LSP_EXITED", "Language server pipe closed"), true));
  }

  onNotification(method: string, handler: (params: any) => void) {
    this.handlers.set(method, handler);
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 20000, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new ToolError("LSP_EXITED", "Language server is not running"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(new ToolError("CANCELLED", "Cancelled")); return; }
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      const abort = () => {
        cleanup(); this.pending.delete(id); this.notify("$/cancelRequest", { id });
        reject(new ToolError("CANCELLED", "Cancelled"));
      };
      const timer = setTimeout(() => {
        cleanup(); this.pending.delete(id); this.notify("$/cancelRequest", { id });
        reject(new ToolError("TIMEOUT", `${method} timed out after ${timeoutMs} ms`, undefined, "The language server may still be indexing; retry shortly", true));
      }, timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, cleanup });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  private send(message: unknown) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.child.stdin!.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  private receive(chunk: Buffer) {
    if (this.closed) return;
    try { for (const message of this.messages.receive(chunk)) {
      if (message.method && message.id !== undefined) {
        // Server->client request (workspace/configuration etc.): answer null.
        this.send({ jsonrpc: "2.0", id: message.id, result: message.method === "workspace/configuration" ? [] : null });
      } else if (message.method) {
        try { this.handlers.get(message.method)?.(message.params); }
        catch (error) { return this.fail(new ToolError("LSP_ERROR", `Language-server notification failed: ${(error as Error).message}`), true); }
      } else if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        pending.cleanup();
        if (message.error) pending.reject(new ToolError(message.error.code === -32601 ? "CAPABILITY_UNAVAILABLE" : "LSP_ERROR", message.error.message));
        else pending.resolve(message.result);
      }
    } } catch (error) { this.fail(error as Error, true); }
  }

  private fail(error: Error, terminate = false) {
    if (this.closed) return;
    this.closed = true;
    this.messages.clear();
    if (terminate) killTree(this.child, "SIGKILL");
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }

  close(): Promise<void> {
    return this.closing ??= this.stop();
  }

  private async stop() {
    if (!this.closed) {
      try {
        await this.request("shutdown", null, 3000);
        this.notify("exit", null);
      } catch { killTree(this.child, "SIGKILL"); }
    }
    this.fail(new ToolError("LSP_EXITED", "Closed"));
    const escalation = setTimeout(() => killTree(this.child, "SIGKILL"), 1000);
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.exited, new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => {
          this.child.stdin?.destroy(); this.child.stdout?.destroy(); this.child.stderr?.destroy();
          reject(new ToolError("LSP_CLEANUP_FAILED", "Language server did not close after termination", { pid: this.child.pid }));
        }, 3000);
      })]);
    } finally { clearTimeout(escalation); clearTimeout(deadline); }
  }
}
