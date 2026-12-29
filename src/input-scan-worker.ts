import path from "node:path";
import { parentPort } from "node:worker_threads";
import { analysisInputs, sourceIdentity, comparePreflight, UncacheableInputs } from "./domains/preflight.js";
import { buildSnapshot, handlerDigests } from "./domains/hotpath.js";
import type { InputScan } from "./domains/input-scan.js";

if (!parentPort) throw new Error("Input scan requires a worker thread");
const port = parentPort;
port.on("message", ({ id, input, cancel }: { id: number; input: InputScan; cancel: Int32Array }) => {
  const check = () => { if (Atomics.load(cancel, 0)) throw new Error("Source scan cancelled"); };
  const scan = () => {
    check();
    if (input.kind === "hot") return buildSnapshot(input.project, input.externalModules, check);
    if (input.kind === "handlers") return handlerDigests(input.files, check);
    if (input.kind === "key") {
      // An incomplete or over-budget snapshot has no reusable result. The real SDK still checks it.
      try {
        const snapshot = analysisInputs(input.project, input.selection, input.sdk, true, check);
        if (input.files?.some((file) => !Object.hasOwn(snapshot, path.relative(input.project, file).replaceAll("\\", "/")))) return;
        return JSON.stringify([input.project, sourceIdentity(snapshot), input.files ?? null]);
      } catch (error) {
        if (error instanceof UncacheableInputs) return;
        throw error;
      }
    }
    const snapshot = analysisInputs(input.project, input.selection, input.sdk, false, check);
    return input.kind === "changed" ? comparePreflight(input.project, snapshot, input.previous, input.maxFiles, check, input.selection) : sourceIdentity(snapshot);
  };
  try {
    const value = scan();
    check();
    port.postMessage({ id, value });
  } catch (error) {
    port.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
