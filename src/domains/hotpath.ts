import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type ts from "typescript";
import { component } from "../core/toolchain.js";
import { stateDir } from "../core/config.js";
import { ToolError } from "../core/errors.js";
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
 * Choose the path before execution. A failed patch must not trigger another deployment.
 */

interface HotState {
  product: string;
  moduleTarget: string;
  modules: { name: string; target: string }[];
  module: string;
  moduleRoot: string;
  target: string;
  install: string;
  build_identity?: string;
  pending?: true;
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
    inputs = { ...inputs, "build-profile.json5": sha256(restoredProfile) };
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

/** One traversal captures both editable sources and inputs that require a rebuild, including external HARs. */
export function buildSnapshot(root: string, externalModules: string[] = [], check?: () => void) {
  const skip = new Set(["node_modules", "oh_modules", "build", ".hvigor", ".git", ".idea", ".cxx", ".preview", ".arkpilot", ".local", ".scratch", ".agents", ".codex"]);
  const base = path.resolve(root);
  const sources: SourceSnapshot = Object.create(null), inputs: SourceSnapshot = Object.create(null);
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
        inputs[rel] = `link:${sha256(JSON.stringify([link, real, value]))}`;
        if (source) sources[rel] = value;
        continue;
      }
      if (!e.isFile()) throw new Error(`Cannot prove build inputs for non-regular file: ${full}`);
      const value = snapshotFile(full, buffer, check);
      if (source) sources[rel] = value;
      if (!patchable) inputs[rel] = value;
    }
  }
  return { sources, inputs };
}

// Load the SDK parser on demand. Never execute the project's own parser dependencies.
export function parseArkSource(file: string, text: string) {
  const sdk = createRequire(component("etsLoader"));
  const ark = sdk("../node_modules/typescript") as typeof ts & {
    isEtsComponentExpression(node: ts.Node): boolean;
    isStructDeclaration(node: ts.Node): node is ts.ClassDeclaration;
    createSourceFile(file: string, text: string, target: ts.ScriptTarget, parents: boolean, kind: undefined,
      options: { ets: { components: string[] } }): ts.SourceFile & { parseDiagnostics: unknown[] };
  };
  const components = [...sdk("./component_map.js").INNER_COMPONENT_NAMES];
  const tree = ark.createSourceFile(file, text, ark.ScriptTarget.Latest, true, undefined, { ets: { components } });
  return { ark, tree };
}

// Only the values of literal state writes inside inline ArkUI click handlers may vary.
function clickShape(file: string, text: string) {
  const { ark, tree } = parseArkSource(file, text);
  if (tree.parseDiagnostics.length) return;
  const parts: (string | number)[] = [];
  let start = 0;
  function visit(node: ts.Node) {
    if (ark.isCallExpression(node) && ark.isPropertyAccessExpression(node.expression) && node.expression.name.text === "onClick") {
      let base = node.expression.expression;
      while (ark.isCallExpression(base) && ark.isPropertyAccessExpression(base.expression)) base = base.expression.expression;
      const handler = node.arguments[0];
      if (ark.isEtsComponentExpression(base) && handler && ark.isArrowFunction(handler) && ark.isBlock(handler.body)) {
        for (const statement of handler.body.statements) {
          if (!ark.isExpressionStatement(statement)) continue;
          const op = statement.expression;
          if (!ark.isBinaryExpression(op) || op.operatorToken.kind !== ark.SyntaxKind.EqualsToken ||
            !ark.isPropertyAccessExpression(op.left) || op.left.expression.kind !== ark.SyntaxKind.ThisKeyword ||
            !(ark.isStringLiteral(op.right) || ark.isNumericLiteral(op.right))) continue;
          parts.push(text.slice(start, op.right.getStart(tree)), op.right.kind);
          start = op.right.end;
        }
        return;
      }
    }
    ark.forEachChild(node, visit);
  }
  visit(tree);
  if (parts.length) return sha256(JSON.stringify([...parts, text.slice(start)]));
}

export function handlerDigests(files: SourceSnapshot, check: () => void) {
  const result: SourceSnapshot = {};
  for (const [file, digest] of Object.entries(files)) {
    check();
    const source = fs.readFileSync(file);
    if (sha256(source) !== digest) throw new Error(`Changed during handler scan: ${file}`);
    if (!source.includes("onClick")) continue;
    const shape = clickShape(file, source.toString("utf8"));
    if (shape) result[file] = shape;
  }
  return result;
}

type HotDecision = { hot: true; files: string[] } | { hot: false; reason: string; unchanged?: boolean };

/** Decide whether a quick fix is equivalent to a redeploy. Pure (given the snapshots). */
export function decideHot(state: HotState | undefined, now: { product: string; module: string; moduleTarget: string; modules: HotState["modules"]; target: string; install?: string; running: boolean; sources: SourceSnapshot; inputs: SourceSnapshot; moduleRel: string }): HotDecision {
  if (!state || !state.install || !state.build_identity || typeof state.inputs !== "object" || !Array.isArray(state.modules) || !state.modules.length)
    return { hot: false, reason: "no quick-fix baseline yet (recorded from the second deploy on)" };
  if (state.product !== now.product || state.module !== now.module || state.moduleTarget !== now.moduleTarget)
    return { hot: false, reason: "build product, module or module target changed" };
  const selection = (modules: HotState["modules"]) => JSON.stringify(modules.map((m) => [m.name, m.target] as const).sort(([a, at], [b, bt]) => a.localeCompare(b) || at.localeCompare(bt)));
  if (selection(state.modules) !== selection(now.modules)) return { hot: false, reason: "build module selection or module target changed" };
  const inputs = diffSources(state.inputs, now.inputs);
  const changed = diffSources(state.sources, now.sources);
  // Nothing changed and the same copy is running: relaunching it is all a deploy would achieve.
  if (state.target === now.target && now.install === state.install && !inputs.length && !changed.length) return { hot: false, reason: "unchanged", unchanged: true };
  if (state.target !== now.target) return { hot: false, reason: "baseline belongs to another device" };
  if (!now.install || state.install !== now.install) return { hot: false, reason: "the app was reinstalled since the baseline" };
  if (!now.running) return { hot: false, reason: "the app is not running" };
  if (inputs.length) return { hot: false, reason: `resources, manifests or dependencies changed (${inputs.slice(0, 2).join(", ")})` };
  const added = changed.filter(f => !Object.hasOwn(state.sources, f));
  const removed = changed.filter(f => !Object.hasOwn(now.sources, f));
  if (added.length || removed.length) return { hot: false, reason: `files were ${added.length ? "added" : "deleted"}: ${[...added, ...removed].slice(0, 3).join(", ")}` };
  const prefix = `${now.moduleRel.replace(/\/$/, "")}/src/main/ets/`;
  const outside = changed.filter((f) => !f.startsWith(prefix));
  if (outside.length) return { hot: false, reason: `changes outside module ${state.module} (e.g. ${outside[0]}) cannot be quick-fixed` };
  return { hot: true, files: changed };
}

export function stateFile(stateDir: string, project: string, target: string) {
  const id = sha256(`${path.resolve(project)}|${target}`).slice(0, 16);
  return path.join(stateDir, "hotpath", `${id}.json`);
}

/** A successful explicit reinstall or reset replaces the installation tracked by auto mode. */
export function clearState(project: string, target: string) {
  fs.rmSync(stateFile(stateDir(), project, target), { force: true });
}

export function validDigests(value: unknown, links = false): value is SourceSnapshot {
  const pattern = links ? /^(?:link:)?[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/;
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(hash => typeof hash === "string" && pattern.test(hash));
}
export function readState(file: string): HotState | undefined {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const name = (value: unknown) => typeof value === "string" && value.length > 0;
    if (typeof state?.install !== "string" || ![state.product, state.moduleTarget, state.module, state.moduleRoot, state.target].every(name) ||
      !Number.isSafeInteger(state.last_full) || !validDigests(state.sources) || !validDigests(state.inputs, true) ||
      !Array.isArray(state.modules) || !state.modules.length || !state.modules.every((m: { name?: unknown; target?: unknown }) => name(m?.name) && name(m.target)) ||
      (state.pending !== undefined && state.pending !== true) ||
      (state.install ? !/^[a-f0-9]{64}$/.test(state.build_identity) : state.build_identity !== undefined || state.pending))
      throw new Error("Invalid quick-fix state");
    return state as HotState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ToolError("BASELINE_INVALID", (error as Error).message, { file }, "Use run build_run run_mode=full to replace this deployment explicitly");
  }
}
export async function writeState(file: string, state: HotState) {
  const release = await storageGuard((db) => pinStorage(db, file));
  try { await atomicWrite(file, JSON.stringify(state)); } finally { await release(); }
}
