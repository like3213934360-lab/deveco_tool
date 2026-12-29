import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { flowDir } from "../core/config.js";
import { invariant } from "../core/errors.js";
import { atomicWrite, fileSnapshot, sha256 } from "../core/files.js";
import { flowId } from "./selectors.js";

const maxFlowBytes = 1024 * 1024;

// Resolve an intentional alias to the project root, never redirects below it.
// Missing projects may still own old drafts that users need to inspect or discard.
export function flowProject(project: string) {
  const resolved = path.resolve(project);
  return fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved;
}

export function safeFlowDir(project: string) {
  invariant(fs.statSync(project, { throwIfNoEntry: false })?.isDirectory(), "NOT_FOUND", "Select an existing project directory");
  const root = fs.realpathSync(project), dir = flowDir(root);
  for (const entry of [root, path.dirname(dir), dir]) {
    const stat = fs.lstatSync(entry, { throwIfNoEntry: false });
    invariant(!stat || stat.isDirectory() && fs.realpathSync(entry) === entry,
      "CONFLICT", "The flow directory must be inside the selected project without symbolic links");
  }
  return dir;
}

export function flowSnapshot(dir: string, id: string) {
  invariant(flowId.test(id), "INVALID_INPUT", "Invalid flow id");
  const file = path.join(dir, id + ".json");
  const source = fileSnapshot(file, maxFlowBytes);
  if (!source) return;
  invariant(isUtf8(source.bytes), "FLOW_INVALID", "Expected UTF-8 flow contents");
  invariant(fs.lstatSync(file).nlink === 1, "CONFLICT", "Linked flows must be reviewed manually");
  return { source: source.bytes.toString("utf8"), sha256: sha256(source.bytes), mode: source.mode };
}

/** Commit reviewed content only if the original still matches. No blind replacement on create. */
export async function commitFlow(dir: string, id: string, content: string, signal?: AbortSignal,
  original?: { sha256: string; mode: number }) {
  const checkPath = () => invariant(flowId.test(id) && safeFlowDir(path.dirname(path.dirname(dir))) === dir, "CONFLICT", "Invalid flow path");
  checkPath();
  invariant(Buffer.byteLength(content) <= maxFlowBytes, "FLOW_INVALID", "Flow exceeds the supported file size");
  await atomicWrite(path.join(dir, id + ".json"), content, {
    mode: original?.mode ?? 0o600, signal, createOnly: !original,
    guard: async promote => {
      checkPath();
      const before = flowSnapshot(dir, id);
      invariant(before?.sha256 === original?.sha256 && before?.mode === original?.mode, "CONFLICT",
        "Flow changed during review. Inspect the existing file before continuing.", { id });
      promote();
    },
  });
}
