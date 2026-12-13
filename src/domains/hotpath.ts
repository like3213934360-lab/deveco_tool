import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite, sha256 } from "../core/files.js";
import { diffSources, snapshotFile, sourceIdentity, trackedSource, type SourceSnapshot } from "./preflight.js";
import { pinStorage, storageGuard } from "../core/storage.js";
import type { Project } from "./project.js";

/*
 * run build_run mode=auto: patch the running app (HQF quick fix, ~5 s) instead of build + install +
 * launch (25-90 s) when that is provably equivalent. Measured facts that shape the rules:
 *   - auto mode quick-fixes existing .ets/.ts files in the launched module's src/main/ets;
 *   - resource and dependency changes follow the full path; explicit hot_reload can patch supported resources and HAR inputs;
 *   - the patch is only valid against the exact install the baseline was recorded for
 *     (bm dump installTime/updateTime).
 * Every rule that cannot be proven falls back to the full path; the reason is reported.
 */

export interface HotState {
  product: string;
  moduleTarget: string;
  modules: { name: string; target: string }[];
  module: string;
  moduleRoot: string;
  target: string;
  install: string;
  build_identity?: string;
  sources: SourceSnapshot;
  inputs: SourceSnapshot;
  /** time of the last full deploy (the baseline compile is paid only from the second deploy on) */
  last_full?: number;
}

export async function scanHotProject(project: Project, signal: AbortSignal) {
  const [{ externalModuleRoots }, { scanInputs }] = await Promise.all([import("./project.js"), import("./input-scan.js")]);
  return scanInputs({ kind: "hot", project: project.root, externalModules: externalModuleRoots(project) }, signal);
}

export function hotIdentity(snapshot: { sources: SourceSnapshot; inputs: SourceSnapshot }, restoredProfile?: string) {
  let inputs = snapshot.inputs;
  // The signing wrapper separately verifies and restores its one temporary configuration edit.
  if (restoredProfile !== undefined) {
    const digest = crypto.createHash("sha1").update(restoredProfile).digest("hex").slice(0, 16);
    inputs = { ...inputs, "build-profile.json5": `content:${Buffer.byteLength(restoredProfile)}:${digest}` };
  }
  return sha256(sourceIdentity(snapshot.sources) + sourceIdentity(inputs));
}

export function packageBuildReceipt(directory: string) {
  return path.join(directory, ".deveco-build-inputs.json");
}

export function matchesBuiltPackage(pkg: { path: string; sha256: string }, identity: string) {
  const file = packageBuildReceipt(path.dirname(pkg.path));
  if (!fs.existsSync(file)) return false;
  const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
  return receipt.package === path.basename(pkg.path) && receipt.sha256 === pkg.sha256 && receipt.inputs === identity;
}

/**
 * Everything except .ets/.ts that changes what the app is: resources, manifests, dependencies, native
 * code. Content-based like the source snapshot (an edit that is reverted is no change); each capture
 * reads the selected inputs, including external HAR files with unchanged timestamps.
 */
export function inputsSnapshot(root: string, externalModules: string[] = [], check?: () => void, sources?: SourceSnapshot): SourceSnapshot {
  const skip = new Set(["node_modules", "oh_modules", "build", ".hvigor", ".git", ".idea", ".cxx", ".preview", ".arkpilot", ".local", ".scratch", ".agents", ".codex"]);
  const base = path.resolve(root);
  const out: SourceSnapshot = Object.create(null);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const stack = [base, ...new Set(externalModules)];
  while (stack.length) {
    check?.();
    const dir = stack.pop()!;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { stack.push(full); continue; }
      const rel = path.relative(base, full).replaceAll("\\", "/");
      if (e.name === "BuildProfile.ets") continue;
      const source = !rel.startsWith("../") && !path.isAbsolute(rel) && trackedSource(rel);
      const patchable = source && /\/src\/main\/ets\//.test(rel);
      if (e.isSymbolicLink()) {
        // Native SDKs often contain library aliases. A link is a build input even under
        // src/main/ets: changing the target must invalidate any existing patch baseline.
        const link = fs.readlinkSync(full);
        const real = fs.realpathSync(full);
        if (!fs.statSync(real).isFile()) throw new Error(`Cannot prove build inputs for non-file link: ${full}`);
        const value = snapshotFile(real, buffer, check);
        if (fs.readlinkSync(full) !== link || fs.realpathSync(full) !== real)
          throw new Error(`Build input link changed while scanning: ${full}`);
        out[rel] = `link:${value.split(":")[1]}:${sha256(JSON.stringify([link, real, value]))}`;
        if (source && sources) sources[rel] = value;
        continue;
      }
      if (!e.isFile()) throw new Error(`Cannot prove build inputs for non-regular file: ${full}`);
      if (patchable && !sources) continue;
      const value = snapshotFile(full, buffer, check);
      if (source && sources) sources[rel] = value;
      if (!patchable) out[rel] = value;
    }
  }
  return out;
}

/** Inputs whose content changed, appeared or disappeared. Pure. */
export function changedInputs(previous: SourceSnapshot, current: SourceSnapshot) {
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...keys].filter((k) => previous[k]?.split(":")[2] !== current[k]?.split(":")[2]).sort();
}

export type HotDecision = { hot: true; files: string[] } | { hot: false; reason: string; unchanged?: boolean };

/** Decide whether a quick fix is equivalent to a redeploy. Pure (given the snapshots). */
export function decideHot(state: HotState | undefined, now: { product: string; module: string; moduleTarget: string; modules: HotState["modules"]; target: string; install?: string; running: boolean; sources: SourceSnapshot; inputs: SourceSnapshot; moduleRel: string }): HotDecision {
  if (!state || !state.install || !state.build_identity || typeof state.inputs !== "object" || !Array.isArray(state.modules) || !state.modules.length)
    return { hot: false, reason: "no quick-fix baseline yet (recorded from the second deploy on)" };
  if (state.product !== now.product || state.module !== now.module || state.moduleTarget !== now.moduleTarget)
    return { hot: false, reason: "build product, module or module target changed" };
  const selection = (modules: HotState["modules"]) => JSON.stringify(modules.map((m) => [m.name, m.target] as const).sort(([a, at], [b, bt]) => a.localeCompare(b) || at.localeCompare(bt)));
  if (selection(state.modules) !== selection(now.modules)) return { hot: false, reason: "build module selection or module target changed" };
  const inputs = changedInputs(state.inputs, now.inputs);
  // Nothing changed and the same copy is running: relaunching it is all a deploy would achieve.
  if (state.target === now.target && now.install === state.install && !inputs.length && !diffSources(state.sources, now.sources).length
    && Object.keys(state.sources).length === Object.keys(now.sources).length) return { hot: false, reason: "unchanged", unchanged: true };
  if (state.target !== now.target) return { hot: false, reason: "baseline belongs to another device" };
  if (!now.install || state.install !== now.install) return { hot: false, reason: "the app was reinstalled since the baseline" };
  if (!now.running) return { hot: false, reason: "the app is not running" };
  if (inputs.length) return { hot: false, reason: `resources, manifests or dependencies changed (${inputs.slice(0, 2).join(", ")})` };
  const added = Object.keys(now.sources).filter((f) => !state.sources[f]);
  const removed = Object.keys(state.sources).filter((f) => !now.sources[f]);
  if (added.length || removed.length) return { hot: false, reason: `files were ${added.length ? "added" : "deleted"}: ${[...added, ...removed].slice(0, 3).join(", ")}` };
  const changed = diffSources(state.sources, now.sources);
  if (!changed.length) return { hot: false, reason: "no source changes since the baseline" };
  const prefix = `${now.moduleRel.replace(/\/$/, "")}/src/main/ets/`;
  const outside = changed.filter((f) => !f.startsWith(prefix));
  if (outside.length) return { hot: false, reason: `changes outside module ${state.module} (e.g. ${outside[0]}) cannot be quick-fixed` };
  return { hot: true, files: changed };
}

export function stateFile(stateDir: string, project: string, target: string) {
  const id = crypto.createHash("sha256").update(`${path.resolve(project)}|${target}`).digest("hex").slice(0, 16);
  return path.join(stateDir, "hotpath", `${id}.json`);
}
export function readState(file: string): HotState | undefined {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as HotState; } catch { return undefined; }
}
export async function writeState(file: string, state: HotState) {
  const release = await storageGuard((db) => pinStorage(db, file));
  try { atomicWrite(file, JSON.stringify(state)); } finally { await release(); }
}
