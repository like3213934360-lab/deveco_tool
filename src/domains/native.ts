import fs from "node:fs";
import path from "node:path";
import { invariant, ToolError } from "../core/errors.js";
import { atomicWrite, isFile, walk } from "../core/files.js";
import type { Project } from "./project.js";

const name = "compile_commands.json";

export function hasNativeCode(project: Project) {
  return project.modules.some(m => fs.statSync(path.join(m.root, "src/main/cpp"), { throwIfNoEntry: false })?.isDirectory());
}

export function compileCommandsPath(root: string) {
  return path.join(root, ".idea", ".deveco", "cxx", name);
}

export function findCompileCommands(root: string) {
  const central = compileCommandsPath(root);
  if (isFile(central)) return central;
  const direct = path.join(root, name);
  if (isFile(direct)) return direct;
  let found;
  for (const file of walk(root, new Set(["node_modules", "oh_modules", ".git", ".hvigor"]))) {
    if (path.basename(file) !== name) continue;
    invariant(!found, "CONFLICT", "Multiple native compilation databases found", { files: [found, file] },
      "Run project build task=compileNative to merge the project index");
    found = file;
  }
  return found;
}

/** Publish only after every module database has been read and validated. */
export async function mergeCompileCommands(project: Project) {
  const merged: unknown[] = [];
  for (const module of project.modules) {
    for (const file of walk(path.join(module.root, ".cxx"), new Set())) {
      if (path.basename(file) !== name) continue;
      const text = fs.readFileSync(file, "utf8");
      let rows: unknown;
      try { rows = JSON.parse(text); }
      catch { throw new ToolError("PROJECT_INVALID", "Invalid compilation database JSON", { file }); }
      invariant(Array.isArray(rows) && rows.every(row => row && typeof row.file === "string" && row.file
        && typeof row.directory === "string" && row.directory
        && (typeof row.command === "string" && row.command || Array.isArray(row.arguments) && row.arguments.length
          && row.arguments.every((arg: unknown) => typeof arg === "string"))),
        "PROJECT_INVALID", "Invalid compilation database entry", { file });
      for (const row of rows) merged.push(row);
    }
  }
  if (merged.length) await atomicWrite(compileCommandsPath(project.root), JSON.stringify(merged));
  return merged.length;
}
