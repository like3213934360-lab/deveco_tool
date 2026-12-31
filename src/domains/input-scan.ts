import path from "node:path";
import { Worker } from "node:worker_threads";
import { buildInfo, packageRoot } from "../core/config.js";
import { ToolError } from "../core/errors.js";
import { pool } from "../core/sessions.js";
import type { Toolchain } from "../core/toolchain.js";
import type { AnalysisSelection, comparePreflight, SourceSnapshot } from "./preflight.js";

type ProjectScan = { project: string; selection?: AnalysisSelection; sdk?: Toolchain };
export type InputScan =
  | (ProjectScan & { kind: "key"; files?: string[] })
  | (ProjectScan & { kind: "identity" })
  | (ProjectScan & { kind: "changed"; previous?: string; maxFiles: number })
  | (ProjectScan & { kind: "refresh"; previous?: string; maxFiles: number; expected: string })
  | { kind: "handlers"; files: SourceSnapshot }
  | { kind: "hot_identity"; project: string; externalModules: string[]; restoredProfile?: string }
  | { kind: "hot"; project: string; externalModules: string[] };
type Result = {
  key: string | undefined;
  identity: string;
  changed: ReturnType<typeof comparePreflight>;
  refresh: ReturnType<typeof comparePreflight> | undefined;
  hot: { sources: SourceSnapshot; inputs: SourceSnapshot };
  hot_identity: string;
  handlers: SourceSnapshot;
};

type ScanReply = { id: number; value?: unknown; error?: string };
type Pending = { resolve(value: unknown): void; reject(error: unknown): void };
const poolByWorker = pool<ReturnType<typeof startScanWorker>>(1, () => 15000, "input_scanner");

function startScanWorker() {
  const entry = buildInfo.generation ? path.join(packageRoot, "dist", buildInfo.generation, "input-scan-worker.js") : new URL("./input-scan-worker.js", import.meta.url);
  const worker = new Worker(entry);
  const pending = new Map<number, Pending>();
  let next = 0;
  const session = {
    close: async () => { await worker.terminate(); },
    run(input: InputScan, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const id = ++next;
      const cancel = new Int32Array(new SharedArrayBuffer(4));
      worker.ref();
      return new Promise<unknown>((resolve, reject) => {
        const settle = () => {
          pending.delete(id);
          signal?.removeEventListener("abort", abort);
          if (!pending.size) worker.unref();
        };
        const abort = () => {
          Atomics.store(cancel, 0, 1);
          settle();
          reject(signal?.reason);
        };
        pending.set(id, { resolve(value) { settle(); resolve(value); }, reject(error) { settle(); reject(error); } });
        signal?.addEventListener("abort", abort, { once: true });
        try { worker.postMessage({ id, input, cancel }); }
        catch (error) { settle(); reject(error); }
      });
    },
  };
  const failed = (message: string) => {
    for (const task of pending.values()) task.reject(new ToolError("SOURCE_SCAN_FAILED", message));
    void poolByWorker.closeIf("input-scan", session);
  };
  worker.on("message", ({ id, value, error }: ScanReply) => {
    const task = pending.get(id);
    if (error !== undefined) task?.reject(new ToolError("SOURCE_SCAN_FAILED", error));
    else task?.resolve(value);
  });
  worker.on("error", (error) => failed(error.message));
  worker.on("exit", (code) => failed(`Source scan worker exited (${code})`));
  worker.unref();
  return session;
}

/** Keep large file walks, reads and hashes outside the request loop. */
export async function scanInputs<T extends InputScan>(input: T, signal?: AbortSignal): Promise<Result[T["kind"]]> {
  signal?.throwIfAborted();
  const value = await poolByWorker.use("input-scan", async () => startScanWorker(), (session) => session.run(input, signal));
  return value as Result[T["kind"]];
}
