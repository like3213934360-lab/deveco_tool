import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { atomicWrite, clip, fileSha256, fileTransferCompleted, inside, readJson5, sha256, walk } from "../core/files.js";
import { run } from "../core/proc.js";
import { toolCommand } from "../core/toolchain.js";
import { hdc, install, installStamp, installedProcess, patchBase, processId, resolveTarget, shell, requireLaunch } from "./device.js";
import { cleanupDevice } from "./device-resources.js";
import { BuildOutputParser, hvigorFlags, localModuleDependencies, mainAbility, runnableDeviceTypes, selectRunModules, type Module, type Project } from "./project.js";
import { clearState, hotIdentity, matchesBuiltPackage, scanHotProject, validDigests } from "./hotpath.js";
import { scanInputs } from "./input-scan.js";
import { sourceIdentity } from "./preflight.js";

/*
 * Hot reload = HQF quick fix applied to the running app (no reinstall, no restart):
 *   baseline: run build_run hot_reload=true (records source digests + device/app)
 *   apply:    diff sources -> changedFileList.json -> `hvigor assembleDevHqf`
 *             (ColdReloadArkTS compiles only changed files against the baseline symbol map,
 *              use the same signing mode as the installed package) -> `bm quickfix -a -f`
 * State: <module>/build/<product>/intermediates/deveco-mcp-hot.json
 */

interface ModuleBaseline {
  module: string; moduleTarget: string; signed: boolean; files: Record<string, string>;
  resources: Record<string, string>;
  harRoots: string[];
  patchedFiles?: string[];
  symbolMap?: string;
}

interface Baseline extends ModuleBaseline {
  bundle: string; target: string; at: number;
  debugLine?: boolean;
  build_identity: string;
  click_shapes?: Record<string, string>;
  input_identity?: string;
  launch: { module: string; ability: string };
  others?: ModuleBaseline[];
  patchVersion: number;
  pending?: boolean;
  restore?: { directory: string; install: string; packages: { file: string; sha256: string }[] };
}

export function patchableModule(module: Module) {
  return module.type === "entry" || module.type === "feature" || module.type === "shared";
}

function statePath(project: Project, module: string) {
  const m = project.modules.find((x) => x.name === module)!;
  return path.join(m.root, "build", project.product, "intermediates", "deveco-mcp-hot.json");
}
function baselineArchive(file: string, directory: string) {
  invariant(/^deveco-mcp-baseline-[a-f0-9]{16}$/.test(directory), "CONFLICT", "Invalid baseline archive directory");
  return path.join(path.dirname(file), directory);
}

function symbolMapPath(project: Project, mod: Module) {
  return inside(path.dirname(statePath(project, mod.name)), path.join("loader_out", mod.target, "ets", "symbolMap.map"));
}

// SDK preview and full builds share loader_out. Restore only a missing map from this
// installation's archive. A different map belongs to another build and must survive.
async function ensureSymbolMap(project: Project, mod: Module, archive: string, digest: string) {
  const file = symbolMapPath(project, mod), saved = path.join(archive, digest + ".map");
  const mismatch = (what: string) => new ToolError("BASELINE_INCOMPATIBLE", what, { module: mod.name },
    "Build and deploy a fresh hot-reload baseline before applying this change");
  if (!/^[a-f0-9]{64}$/.test(digest)) throw mismatch("Invalid baseline symbol map digest");
  const current = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!current) {
    if (!fs.lstatSync(saved, { throwIfNoEntry: false })?.isFile() || await fileSha256(saved) !== digest)
      throw mismatch("The archived compiler symbol map is missing or changed");
    const parent = path.dirname(file);
    if (!fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory() ||
      fs.realpathSync(parent) !== path.resolve(fs.realpathSync(mod.root), path.relative(mod.root, parent)))
      throw mismatch("Missing or redirected compiler output directory");
    fs.copyFileSync(saved, file, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  }
  if (!fs.lstatSync(file).isFile() || await fileSha256(file) !== digest) throw mismatch("Compiler symbol map differs from the deployed baseline");
  return !current;
}

/** Modules that have a hot-reload baseline (installed with build_run hot_reload=true). */
function baselineModules(project: Project) {
  return project.modules.filter((m) => patchableModule(m) && fs.existsSync(statePath(project, m.name))).map((m) => m.name);
}

function findBaseline(project: Project, module: string) {
  for (const name of [module, ...baselineModules(project).filter((name) => name !== module)]) {
    const file = statePath(project, name);
    if (!fs.existsSync(file)) continue;
    const baseline = JSON.parse(fs.readFileSync(file, "utf8")) as Baseline;
    if (name === module || baseline.others?.some((m) => m.module === module)) return { file, baseline };
  }
  throw new ToolError("NOT_FOUND", "No hot-reload baseline for this module", undefined, "Start with run build_run hot_reload=true");
}

/** Resolve the recorded target before acquiring locks; an explicit device never redirects a baseline. */
export async function hotReloadSelection(project: Project, module: string | undefined, requested: string | undefined, signal: AbortSignal) {
  const target = requested ? await resolveTarget(requested, signal, runnableDeviceTypes(project)) : undefined;
  if (!module) {
    const recorded = baselineModules(project);
    if (recorded.length === 1 && (!target || project.modules.filter(patchableModule).length === 1)) module = recorded[0];
    else {
      const type = target ? await shell(target, ["param", "get", "const.product.devicetype"], signal, 10000) : undefined;
      invariant(!type || type.code === 0, "DEVICE_OUTPUT_INVALID", "Cannot select a hot-reload module from the device type");
      module = selectRunModules(project, { deviceType: type?.stdout.trim() }).modules.find((m) => m.type === "entry")?.name;
    }
  }
  invariant(module && project.modules.some((m) => m.name === module), "INVALID_INPUT", "Choose a hot-reload module explicitly");
  const { baseline } = findBaseline(project, module);
  invariant(typeof baseline.target === "string" && baseline.target && baseline.bundle === project.bundleName && (!target || target === baseline.target),
    "CONFLICT", "Hot-reload device/bundle does not match the recorded baseline", { requested_target: target, baseline_target: baseline.target });
  return { module, target: baseline.target };
}

function sourceDigests(module: Module, harRoots: string[], clicks?: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const root of [module.root, ...harRoots]) {
    for (const file of walk(path.join(root, "src/main/ets"), new Set())) if (/\.(ets|ts)$/.test(file)) {
      const source = fs.readFileSync(file);
      out[file] = sha256(source);
      if (clicks && root === module.root && file.endsWith(".ets") && source.includes("onClick")) clicks[file] = out[file]!;
    }
  }
  for (const root of module.type === "shared" ? [module.root, ...harRoots] : harRoots) {
    const { main } = readJson5(path.join(root, "oh-package.json5")) as { main?: unknown };
    if (typeof main !== "string" || !/\.(ets|ts)$/.test(main)) continue;
    const file = inside(root, main);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      const actual = fs.realpathSync(file);
      const canonicalRoot = fs.realpathSync(root);
      inside(canonicalRoot, path.relative(canonicalRoot, actual));
      out[file] ??= sha256(fs.readFileSync(actual));
    }
  }
  return out;
}

function consumedHarRoots(project: Project, module: Module) {
  return localModuleDependencies(project, [module], ["har"]).map((m) => m.root).sort();
}

function resourceFiles(roots: string[]) {
  const assets = new Map<string, string>();
  for (const moduleRoot of roots) {
    const resourcePath = path.join(moduleRoot, "src/main/resources");
    for (const folder of ["rawfile", "resfile"]) {
      for (const file of walk(path.join(resourcePath, folder))) assets.set(file, resourcePath);
    }
  }
  return assets;
}

interface ResourceEdit { filePath: string; resourcePath: string }

async function verifyPatch(file: string, entries: Map<string, string>, bundle: string, module: string, signal: AbortSignal) {
  const { openPromise } = await import("yauzl");
  const zip = await openPromise(file, { lazyEntries: true });
  const verified = new Set<string>();
  let version: number | undefined;
  try {
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      if (entry.fileName === "patch.json") {
        invariant(version === undefined && entry.uncompressedSize <= 16384, "BUILD_FAILED", "Invalid HQF patch manifest");
        const chunks: Buffer[] = [];
        for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
        const manifest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          app?: { bundleName?: string; patchVersionCode?: number }; module?: { name?: string; type?: string };
        };
        version = manifest.app?.patchVersionCode;
        invariant(manifest.app?.bundleName === bundle && manifest.module?.name === module && manifest.module.type === "patch"
          && Number.isSafeInteger(version) && version! > 0, "BUILD_FAILED", "HQF identity does not match the installed app and module");
        continue;
      }
      const expected = entries.get(entry.fileName);
      if (!expected) continue;
      invariant(!verified.has(entry.fileName), "BUILD_FAILED", "Duplicate entry in HQF", { path: entry.fileName });
      const hash = crypto.createHash("sha256");
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        signal.throwIfAborted();
        hash.update(chunk as Buffer);
      }
      invariant(hash.digest("hex") === expected, "BUILD_FAILED", "HQF bytes differ from the requested edit", { path: entry.fileName });
      verified.add(entry.fileName);
    }
  } finally { zip.close(); }
  invariant(verified.size === entries.size, "BUILD_FAILED", "HQF omitted required files",
    { missing: [...entries.keys()].filter((entry) => !verified.has(entry)) });
  invariant(version !== undefined, "BUILD_FAILED", "HQF is missing patch.json");
  return version;
}

export async function installedPatchVersion(target: string, bundle: string, signal: AbortSignal) {
  const result = await shell(target, ["bm", "quickfix", "-q", "-b", bundle], signal, 15000);
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim(), "EFFECT_UNCERTAIN", "Cannot query installed HQF version", { bundle });
  return patchVersionFrom(bundle, result.stdout);
}

function patchVersionFrom(bundle: string, output: string) {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const bundles = lines.filter((line) => line.startsWith("bundle name:"));
  const versions = lines.filter((line) => line.startsWith("patch version code:"));
  const version = Number(/^patch version code:\s*(\d+)$/.exec(versions[0] ?? "")?.[1]);
  invariant(bundles.length === 1 && bundles[0] === `bundle name: ${bundle}`
    && versions.length === 1 && Number.isSafeInteger(version) && !lines.some((line) => /^(?:error|fail(?:ed)?)(?:\b|:)/i.test(line)),
  "EFFECT_UNCERTAIN", "The installed HQF version could not be read", { output: clip(output, 1300) });
  return version;
}

/**
 * ColdReloadArkCompile only runs when <module>/build/config/buildConfig.json exists. An empty
 * compileConfig lets hvigor derive the real settings (explicit paths break module resolution).
 */
/** buildConfig.json also alters regular CompileArkTS; it must only exist during hot-reload compiles. */
function clearBuildConfig(project: Project) {
  for (const m of project.modules) fs.rmSync(path.join(m.root, "build", "config", "buildConfig.json"), { force: true });
}

function writeBuildConfig(project: Project, module: string, patch: boolean) {
  const m = project.modules.find((x) => x.name === module)!;
  fs.mkdirSync(path.join(m.root, "build", "config"), { recursive: true });
  // Without patchConfig hvigor treats the compile as a first build: full compile + symbol table dump.
  // With patchConfig.mode=coldReload it marks the compile as a reload: only changed files -> patch ABC.
  const config = patch ? { compileConfig: {}, patchConfig: { mode: "coldReload" } } : { compileConfig: {} };
  fs.writeFileSync(path.join(m.root, "build", "config", "buildConfig.json"), JSON.stringify(config));
}

function writeChangeList(project: Project, module: string, files: string[], sources: Record<string, string>, resources: { resFile: ResourceEdit[]; rawFile: ResourceEdit[] } = { resFile: [], rawFile: [] }) {
  const m = project.modules.find((x) => x.name === module)!;
  const patchDir = path.join(m.root, "build", project.product, "intermediates", "patch", m.target);
  fs.mkdirSync(patchDir, { recursive: true });
  const etsBase = path.join(m.root, "src/main/ets");
  fs.writeFileSync(path.join(patchDir, "changedFileList.json"),
    JSON.stringify({ resources, modifiedFiles: files.map((f) => path.relative(etsBase, f).replaceAll("\\", "/")) }));
  // hvigor keeps only changed files listed in ets.json#compiledFileList (the baseline's module graph).
  // Seed it with every current source so a patch compile never silently drops the edit.
  const etsJson = path.join(patchDir, "ets.json");
  const existing = fs.existsSync(etsJson) ? (JSON.parse(fs.readFileSync(etsJson, "utf8")) as { compiledFileList?: string[] }) : {};
  // hvigor compares resolved real paths (e.g. /private/var on macOS).
  const compiled = new Set([...(existing.compiledFileList ?? []), ...Object.keys(sources).flatMap((f) => [f, fs.realpathSync(f)])]);
  fs.writeFileSync(etsJson, JSON.stringify({ ...existing, compiledFileList: [...compiled] }));
  return patchDir;
}

async function devHqf(project: Project, modules: Module[], signal: AbortSignal, debugLine?: boolean) {
  const parser = new BuildOutputParser(project.root);
  const result = await run(toolCommand("hvigor", ["assembleDevHqf", "--mode", "module", "-p", `module=${modules.map((m) => `${m.name}@${m.target}`).join(",")}`, "-p", `product=${project.product}`,
    "-p", "debuggable=true", ...(debugLine ? ["-p", "debugLine=true"] : []), ...hvigorFlags("patch")], project.root),
    { signal, timeoutMs: 600000, allowFailure: true, onLine: (l) => parser.line(l) });
  return { result, diagnostics: parser.finish() };
}

/**
 * Baseline: compile the unchanged module once through the cold-reload pipeline so hvigor
 * writes the symbol map (loader_out/ets/symbolMap.map) that later patch compiles diff against.
 */
export async function recordBaseline(project: Project, selection: string | string[], bundle: string, target: string, signal: AbortSignal, packages: { path: string; module?: string; signed: boolean; sha256: string }[], options: Pick<Baseline, "debugLine" | "launch"> & { installed: string | undefined; automatic?: boolean }) {
  invariant(options.launch?.module && options.launch.ability, "BASELINE_INCOMPATIBLE", "Missing deployment launch identity");
  const names = Array.isArray(selection) ? selection : [selection];
  invariant(names.length && new Set(names).size === names.length, "INVALID_INPUT", "Choose distinct hot-reload modules");
  const modules = names.map((name) => {
    const m = project.modules.find((x) => x.name === name);
    invariant(m && patchableModule(m), "INVALID_INPUT", `Hot reload needs an entry, feature or shared module, got ${name}`);
    return m;
  });
  invariant(packages?.length, "NOT_FOUND", "Installed package receipt is missing; deploy again with hot_reload=true");
  const { installed, automatic, ...patchOptions } = options;
  const stamp = await installStamp(target, bundle, signal);
  invariant(stamp && stamp === installed, "EFFECT_UNCERTAIN", "Cannot identify the same installation recorded by the deploy step");
  const snapshot = await scanHotProject(project, signal);
  const identity = hotIdentity(snapshot);
  const file = statePath(project, names[0]!);
  const superseded = baselineModules(project).map((name) => {
    const file = statePath(project, name);
    return { file, baseline: JSON.parse(fs.readFileSync(file, "utf8")) as Baseline };
  }).filter(({ baseline }) => baseline.target === target && baseline.bundle === bundle
    || [baseline, ...(baseline.others ?? [])].some((member) => names.includes(member.module)));
  const directory = `deveco-mcp-baseline-${crypto.randomBytes(8).toString("hex")}`;
  const archive = baselineArchive(file, directory);
  const saved: { file: string; sha256: string }[] = [];
  const states: ModuleBaseline[] = [];
  // Automatic build_run must launch. Only explicit single-entry patch sessions need handler analysis.
  const candidates = !automatic && modules.length === 1 && modules[0]!.type === "entry" ? {} : undefined;
  for (const m of modules) {
    const harRoots = consumedHarRoots(project, m);
    const files = sourceDigests(m, harRoots, candidates);
    const resources: Record<string, string> = {};
    for (const resource of resourceFiles([m.root, ...harRoots]).keys()) {
      signal.throwIfAborted();
      resources[resource] = await fileSha256(resource);
    }
    const pkg = packages.filter(p => p.module === m.name);
    invariant(pkg.length === 1 && typeof pkg[0]?.signed === "boolean", "BASELINE_INCOMPATIBLE", "Expected one installed signing receipt per module", { module: m.name });
    states.push({ module: m.name, moduleTarget: m.target, signed: pkg[0].signed, files, resources, harRoots });
  }
  fs.mkdirSync(archive, { recursive: true });
  try {
    for (const pkg of packages) {
      const name = path.basename(pkg.path);
      invariant(!saved.some((p) => p.file === name), "CONFLICT", `Duplicate baseline package name: ${name}`);
      fs.copyFileSync(pkg.path, path.join(archive, name), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      invariant(await fileSha256(path.join(archive, name)) === pkg.sha256, "CONFLICT", `Package changed after deployment: ${name}`);
      saved.push({ file: name, sha256: pkg.sha256 });
    }
    invariant(packages.every((pkg) => matchesBuiltPackage(pkg, identity)), "BASELINE_INCOMPATIBLE",
      "Current sources do not match the compiler receipt for every installed package", undefined, "Build and deploy the current sources to record a new hot-reload baseline");
    try {
      for (const state of states) {
        writeBuildConfig(project, state.module, false);
        writeChangeList(project, state.module, [], state.files);
      }
      const { result, diagnostics } = await devHqf(project, modules, signal, options.debugLine);
      invariant(result.code === 0, "BUILD_FAILED", "Hot reload baseline compile failed", { ...diagnostics, tail: clip(result.stderr || result.stdout, 1500) });
    } finally { clearBuildConfig(project); }
    for (const [index, mod] of modules.entries()) {
      const file = symbolMapPath(project, mod);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      invariant(stat.isFile() && stat.size, "BASELINE_INCOMPATIBLE", "Expected a nonempty compiler symbol map", { module: mod.name });
      const digest = await fileSha256(file), archived = path.join(archive, digest + ".map");
      if (!fs.existsSync(archived)) fs.copyFileSync(file, archived, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      invariant(await fileSha256(archived) === digest, "CONFLICT", "Compiler symbol map changed during baseline capture");
      states[index]!.symbolMap = digest;
    }
    invariant(saved.every((p) => fs.existsSync(path.join(archive, p.file))), "CONFLICT", "Baseline packages were removed during compilation");
    invariant(hotIdentity(await scanHotProject(project, signal)) === identity, "BASELINE_INCOMPATIBLE", "Build inputs changed while recording the hot-reload baseline");
    const current = await patchBase(target, bundle, signal);
    invariant(current.install === stamp && patchVersionFrom(bundle, current.status) === 0, "CONFLICT", "Installed app or patch changed while recording the baseline");
    const [first, ...others] = states;
    const clicks = candidates && await scanInputs({ kind: "handlers", files: candidates }, signal);
    const baseline: Baseline = { ...first!, ...(others.length ? { others } : {}), bundle, target, at: Date.now(), ...patchOptions, patchVersion: 0,
      build_identity: identity, click_shapes: clicks, input_identity: clicks && sourceIdentity(snapshot.inputs), restore: { directory, install: stamp, packages: saved } };
    await atomicWrite(file, JSON.stringify(baseline));
  } catch (error) {
    fs.rmSync(archive, { recursive: true, force: true });
    throw error;
  }
  for (const prior of superseded) {
    if (prior.file !== file) fs.rmSync(prior.file, { force: true });
    if (prior.baseline.restore) fs.rmSync(baselineArchive(prior.file, prior.baseline.restore.directory), { recursive: true, force: true });
  }
  return { snapshot, identity, install: stamp };
}

/** bm quickfix -r only deletes inactive patches. Restore the exact installed packages instead. */
export async function resetHotReload(project: Project, module: string, target: string | undefined, signal: AbortSignal) {
  invariant(project.modules.some((m) => m.name === module), "INVALID_INPUT", "Unknown hot-reload module");
  const { file, baseline } = findBaseline(project, module);
  const device = target ?? baseline.target;
  invariant(baseline?.restore?.packages.length, "NOT_FOUND", "No saved installation packages for this baseline", undefined,
    "Create a new baseline with run build_run hot_reload=true; older baselines cannot be reconstructed from current sources");
  invariant(device === baseline.target && project.bundleName === baseline.bundle, "CONFLICT", "Reset device/bundle does not match the baseline");
  const archive = baselineArchive(file, baseline.restore.directory);
  const packages = [];
  for (const pkg of baseline.restore.packages) {
    const saved = inside(archive, pkg.file);
    invariant(fs.existsSync(saved) && await fileSha256(saved) === pkg.sha256, "CONFLICT", `Baseline package missing or changed: ${pkg.file}`);
    packages.push(saved);
  }
  invariant(await installStamp(device, baseline.bundle, signal) === baseline.restore.install, "CONFLICT", "Installed app changed since this baseline; reset refused");
  await install(device, packages, signal, true);
  invariant(await installedPatchVersion(device, baseline.bundle, signal) === 0,
    "EFFECT_UNCERTAIN", "Baseline packages installed, but cleared patch state could not be verified; baseline retained");
  // Replacement clears bundle-wide patches, including baselines recorded for other modules.
  for (const name of baselineModules(project)) {
    const state = statePath(project, name);
    const other = JSON.parse(fs.readFileSync(state, "utf8")) as Baseline;
    if (other.bundle !== baseline.bundle || other.target !== device) continue;
    if (other.restore) fs.rmSync(baselineArchive(state, other.restore.directory), { recursive: true, force: true });
    fs.rmSync(state, { force: true });
    for (const member of [other, ...(other.others ?? [])]) {
      const root = project.modules.find((m) => m.name === member.module)?.root;
      if (root) fs.rmSync(path.join(root, "patch.json"), { force: true });
    }
  }
  clearState(project.root, device);
  return { reset: true, method: "restore_baseline_packages", patch_version: 0, packages: baseline.restore.packages.map((p) => p.file), note: "Original packages restored without rebuilding; app data preserved. Launch the app to run the baseline code" };
}

/** `devecocli run --hotreload stop`: shut down the project's hvigor daemon. */
export async function stopDaemon(project: Project, signal: AbortSignal) {
  const result = await run(toolCommand("hvigor", ["--stop-daemon"], project.root), { signal, timeoutMs: 60000, allowFailure: true });
  return { stopped: result.code === 0, output: clip((result.stdout + result.stderr).trim(), 300) };
}


async function planPatch(project: Project, baseline: ModuleBaseline, explicit: string[] | undefined, accepted: Set<string>, signal: AbortSignal) {
  const module = baseline.module;
  const m = project.modules.find((x) => x.name === module);
  invariant(m && patchableModule(m) && m.target === baseline.moduleTarget, "CONFLICT", "Hot-reload module target changed since deployment", { module });
  const { harRoots } = baseline;
  invariant(JSON.stringify(harRoots) === JSON.stringify(consumedHarRoots(project, m)),
    "CONFLICT", "Declared HAR dependencies changed since the baseline; redeploy before applying a patch");
  const current = sourceDigests(m, harRoots);
  // Explicit file list (like devecocli's --apply <fileName> list) or the automatic source diff.
  const resources: Record<string, string> = {};
  const available = resourceFiles([m.root, ...harRoots]);
  for (const f of explicit ?? []) {
    if (current[f] === undefined && !available.has(f)) continue;
    accepted.add(f);
  }
  for (const resource of explicit ? explicit.filter((f) => available.has(f)) : available.keys()) {
    signal.throwIfAborted();
    resources[resource] = await fileSha256(resource);
  }
  const changed = (explicit ?? Object.keys(current)).filter((f) => current[f] !== undefined && (explicit || baseline.files[f] !== current[f]));
  const assetEdits = Object.keys(resources).filter((f) => explicit || baseline.resources[f] !== resources[f]);
  const added = changed.filter((f) => !baseline.files[f]).length + assetEdits.filter((f) => !baseline.resources[f]).length;
  const removed = Object.keys(baseline.files).filter((f) => !current[f]);
  removed.push(...Object.keys(baseline.resources).filter((f) => !available.has(f)));
  invariant(!removed.length, "INVALID_INPUT", "Files were deleted; redeploy to remove them", { removed: removed.map((f) => path.relative(project.root, f)) });
  const requested = [...changed, ...assetEdits];
  const patched = new Set([...requested, ...(baseline.patchedFiles ?? [])]);
  const requestedSet = new Set(requested);
  // The bundle manager replaces the prior HQF. Re-include applied files and reject unsent edits.
  for (const f of patched) {
    if (requestedSet.has(f)) continue;
    const resource = available.has(f);
    const digest = resource ? await fileSha256(f) : current[f];
    invariant(digest !== undefined && digest === (resource ? baseline.resources[f] : baseline.files[f]),
      "CONFLICT", "A previously patched file has unsent changes", { file: path.relative(project.root, f) },
      "Include the file in this apply or restore its last applied contents");
    if (resource) resources[f] = digest;
  }
  const patchSources = [...patched].filter((f) => current[f] !== undefined);
  const patchResources = [...patched].filter((f) => available.has(f));
  const assets = { resFile: [] as ResourceEdit[], rawFile: [] as ResourceEdit[] };
  const expectedResources = new Map<string, string>();
  for (const filePath of patchResources) {
    const resourcePath = available.get(filePath)!;
    const relative = path.relative(resourcePath, filePath).replaceAll("\\", "/");
    const duplicates = [...available].filter(([asset, root]) => asset !== filePath && path.relative(root, asset).replaceAll("\\", "/") === relative);
    invariant(!duplicates.length, "CONFLICT", "Several modules provide the same patch resource path", { path: relative, files: [filePath, ...duplicates.map(([file]) => file)] });
    (relative.startsWith("rawfile/") ? assets.rawFile : assets.resFile).push({ filePath, resourcePath });
    expectedResources.set(`resources/${relative}`, resources[filePath]!);
  }
  const next: ModuleBaseline = { ...baseline, files: { ...baseline.files, ...Object.fromEntries(changed.map((f) => [f, current[f]!])) },
    resources: { ...baseline.resources, ...Object.fromEntries(assetEdits.map((f) => [f, resources[f]!])) }, patchedFiles: [...patched] };
  return { m, harRoots, current, resources, requested, added, patchSources, patchResources, assets, expectedResources, next };
}

function preparePatch(project: Project, plan: Awaited<ReturnType<typeof planPatch>>) {
  const { m, patchSources, current, assets } = plan;
  const module = m.name;
  writeBuildConfig(project, module, true);
  const patchDir = writeChangeList(project, module, patchSources, current, assets);
  const outDir = path.join(m.root, "build", project.product, "outputs", m.target);
  const unsigned = path.join(outDir, `${module}-${m.target}-unsigned.hqf`);
  const signed = path.join(outDir, `${module}-${m.target}-signed.hqf`);
  fs.rmSync(unsigned, { force: true });
  fs.rmSync(signed, { force: true });
  fs.rmSync(path.join(patchDir, "ets"), { recursive: true, force: true });
  return { ...plan, patchDir, hqf: plan.next.signed ? signed : unsigned };
}

export async function applyHotReload(project: Project, module: string, signal: AbortSignal, log: (m: string) => void, options: {
  files?: string[]; restart?: boolean | "auto"; ability?: string; target?: string;
  process?: Awaited<ReturnType<typeof installedProcess>>;
} = {}) {
  const started = Date.now();
  invariant(project.modules.some((m) => m.name === module && patchableModule(m)), "INVALID_INPUT", "Unknown hot-reload module", { module });
  const { file, baseline } = findBaseline(project, module);
  const { others, bundle, target, debugLine, restore } = baseline;
  invariant(bundle === project.bundleName && (!options.target || options.target === target), "CONFLICT", "Hot-reload device/bundle does not match the recorded baseline");
  const members = [baseline, ...(others ?? [])];
  invariant(/^[a-f0-9]{64}$/.test(baseline.build_identity) && Number.isSafeInteger(baseline.patchVersion) && baseline.patchVersion >= 0
    && members.every(member => typeof member.signed === "boolean" && Array.isArray(member.harRoots) && validDigests(member.files) && validDigests(member.resources)),
    "BASELINE_INCOMPATIBLE", "Missing or invalid build identity, patch version, signing mode or input digests", undefined,
    "Build and deploy with hot_reload=true again");
  invariant(!baseline.pending, "EFFECT_UNCERTAIN", "A previous apply could not be verified. Reset the baseline before applying again");
  invariant(baseline.launch?.module && baseline.launch.ability, "BASELINE_INCOMPATIBLE",
    "This baseline has no launch identity", undefined, "Build and deploy with hot_reload=true again");
  invariant(restore?.install, "CONFLICT", "Missing baseline installation identity. Redeploy before applying a patch");
  // Auto selection already checked this target under the same job lock. Recheck the install after compilation.
  const { install: stamp, pid } = options.process ?? await installedProcess(target, bundle, signal);
  invariant(stamp === restore.install, "CONFLICT", "Installed app changed. Redeploy before applying a patch");
  invariant(pid, "NOT_FOUND", "The baseline application is not running", { target, bundle }, "Launch the app, then apply again");
  const explicit = options.files && [...new Set(options.files.map((f) => path.resolve(project.root, f)))];
  const accepted = new Set<string>();
  const anchor: ModuleBaseline = { module: baseline.module, moduleTarget: baseline.moduleTarget, signed: baseline.signed, files: baseline.files, resources: baseline.resources,
    harRoots: baseline.harRoots, patchedFiles: baseline.patchedFiles, symbolMap: baseline.symbolMap };
  const plans = [];
  for (const state of [anchor, ...(others ?? [])]) plans.push(await planPatch(project, state, explicit, accepted, signal));
  for (const f of explicit ?? []) invariant(accepted.has(f), "INVALID_INPUT", "File is outside the patchable sources/resources of the baseline", { file: path.relative(project.root, f) });
  const requested = [...new Set(plans.flatMap((p) => p.requested))];
  invariant(requested.length, "INVALID_INPUT", "No patchable code or resource changes since the last hot reload");

  const active = plans.filter((p) => p.next.patchedFiles?.length);
  const overwrite = !!others?.length || active.some(p => p.expectedResources.size > 0);
  const auto = options.restart === "auto";
  const entry = active[0]!;
  const shapes = { ...baseline.click_shapes };
  // Never reuse handler evidence for a file sent with a manual restart policy.
  for (const f of requested) delete shapes[f];
  let live = false;
  if (auto && !overwrite && entry.m.type === "entry" && entry.m.name === baseline.launch.module) {
    invariant(validDigests(baseline.click_shapes) && /^[a-f0-9]{64}$/.test(baseline.input_identity ?? ""), "BASELINE_INCOMPATIBLE",
      "Automatic restart selection needs a new hot_reload=true deployment");
    const prefix = path.join(entry.m.root, "src/main/ets") + path.sep;
    const files = Object.fromEntries(requested.filter(f => f.startsWith(prefix) && f.endsWith(".ets")).map(f => [f, entry.current[f]!]));
    const current = await scanInputs({ kind: "handlers", files }, signal);
    live = requested.every(f => current[f] && baseline.click_shapes![f] === current[f] && baseline.files[f] !== files[f]);
    if (live) invariant(sourceIdentity((await scanHotProject(project, signal)).inputs) === baseline.input_identity,
      "CONFLICT", "Build inputs changed. Redeploy before updating a live handler");
    Object.assign(shapes, current);
  }
  const launchTarget = options.restart && !live ? mainAbility(project, baseline.launch.module, options.ability ?? baseline.launch.ability) : undefined;
  log(`Compiling ${requested.length} file(s) for ${active.length} module(s)`);
  const restored_maps: string[] = [];
  for (const { m, next } of active) {
    signal.throwIfAborted();
    if (next.symbolMap && await ensureSymbolMap(project, m, baselineArchive(file, restore.directory), next.symbolMap))
      restored_maps.push(m.name);
  }
  const prepared: ReturnType<typeof preparePatch>[] = [];
  const { result, diagnostics } = await (async () => {
    for (const plan of active) prepared.push(preparePatch(project, plan));
    return devHqf(project, active.map((p) => p.m), signal, debugLine);
  })().finally(() => clearBuildConfig(project));
  invariant(result.code === 0, "BUILD_FAILED", "Hot reload compile failed", { ...diagnostics, tail: clip(result.stderr || result.stdout, 2000) });
  const signingStarted = Date.now();
  const patches = [];
  for (const plan of prepared) {
    const { hqf, patchDir, next, m } = plan;
    invariant(fs.existsSync(hqf), next.signed ? "SIGN_FAILED" : "BUILD_FAILED", "Hvigor did not produce the HQF matching the installed package", { module: m.name, signed: next.signed });
    const entries = new Map(plan.expectedResources);
    const abc = [...walk(path.join(patchDir, "ets"), new Set())].filter(f => f.endsWith(".abc"));
    invariant(!plan.patchSources.length || abc.length, "BUILD_FAILED", "Compiler omitted requested patch ABC", { module: m.name });
    for (const file of abc) {
      invariant(fs.statSync(file).size > 0, "BUILD_FAILED", "Compiler produced empty patch ABC", { module: m.name });
      entries.set(path.relative(patchDir, file).replaceAll("\\", "/"), await fileSha256(file));
    }
    const version = await verifyPatch(hqf, entries, bundle, m.name, signal);
    patches.push({ module: plan.m.name, hqf, version, hash: await fileSha256(hqf) });
  }
  const patchVersion = patches[0]!.version;
  invariant(patches.every((p) => p.version === patchVersion), "BUILD_FAILED", "Hvigor produced conflicting HQF versions for one installation");
  const signingMs = Date.now() - signingStarted;

  const verifyInputs = async (restarting: boolean) => {
    for (const plan of active) {
      const compiledSources = sourceDigests(plan.m, plan.harRoots);
      invariant(plan.patchSources.every((f) => compiledSources[f] === plan.current[f]), "CONFLICT", "Sources changed during patch compilation; patch was not applied");
      for (const asset of plan.patchResources) invariant(await fileSha256(asset) === plan.resources[asset],
        "CONFLICT", "Resources changed during patch compilation; patch was not applied", { file: asset });
    }
    const current = await patchBase(target, bundle, signal, restarting);
    invariant(current.install === restore.install, "CONFLICT", "Installed app changed during patch compilation");
    const observed = patchVersionFrom(bundle, current.status);
    invariant(observed === baseline.patchVersion && observed !== patchVersion, "CONFLICT",
      "The current patch differs from the saved baseline or the new HQF reuses its version", { observed, expected: baseline.patchVersion, patchVersion });
    invariant(!restarting || current.before, "EVIDENCE_MISSING", "Missing pre-patch crash inventory");
    return current.before;
  };
  let before = await verifyInputs(!!launchTarget && !others?.length);
  log("Applying quick fix on device");
  let transferMs = 0, applyMs = 0, after: number | undefined;
  const remoteFiles: string[] = [];
  let failure: unknown, cleanup: string | undefined;
  try {
    for (const patch of patches) {
      const remoteFile = "/data/local/tmp/deveco-hqf-" + crypto.randomUUID() + ".hqf";
      remoteFiles.push(remoteFile);
      const sent = await hdc(["-t", target, "file", "send", patch.hqf, remoteFile], signal, 60000, true);
      transferMs += sent.elapsedMs;
      invariant(fileTransferCompleted(sent), "PROCESS_FAILED", "HQF transfer failed", { module: patch.module, output: clip(sent.stdout, 200) });
      invariant(await fileSha256(patch.hqf) === patch.hash, "CONFLICT", "HQF changed during transfer; patch was not applied");
    }
    if (others?.length) before = await verifyInputs(!!launchTarget);
    // A lost response may mean the patch was installed. Require reset before another apply.
    await atomicWrite(file, JSON.stringify({ ...baseline, pending: true }));
    if (!options.process) clearState(project.root, target);
    // Query the installed version only on an exact success receipt. Never resubmit on a lost response.
    const apply = ["bm", "quickfix", "-a", "-f", ...remoteFiles, "-d", ...(overwrite ? ["-o"] : [])].join(" ");
    const applied = await shell(target, [
      `reply=$(${apply} 2>&1) && [ "$reply" = "apply quickfix succeed." ] || { printf 'REJECTED\\n%s\\n' "$reply"; exit 1; }; ` +
      `echo APPLIED; bm quickfix -q -b ${bundle} && echo VERIFIED` +
      (launchTarget ? "" : ` && { p=$(pidof ${bundle}); echo "PID $? $p"; }`) +
      ` && { r=$(rm -f ${remoteFiles.join(" ")} 2>&1) && [ -z "$r" ] && echo CLEANED || echo CLEANUP_FAILED; }`,
    ], signal, 120000);
    applyMs = applied.elapsedMs;
    const output = applied.stdout.trim();
    if (/^REJECTED\b/.test(output)) throw new ToolError("HOT_APPLY_FAILED", "bm quickfix failed", { output: clip(output.replace(/^REJECTED\s*/, ""), 600) });
    const receipt = /^APPLIED\r?\n([\s\S]+?)\r?\nVERIFIED(?:\r?\nPID (\d+)(?: ([^\r\n]*))?)?\r?\n(CLEANED|CLEANUP_FAILED)$/.exec(output);
    cleanup = receipt?.[4];
    invariant(receipt && (receipt[2] !== undefined) === !launchTarget && applied.code === 0 && !applied.truncated && !applied.stderr.trim(), "EFFECT_UNCERTAIN",
      "Incomplete HQF installation receipt", { output: clip(output + applied.stderr, 600) });
    const observed = patchVersionFrom(bundle, receipt[1]!);
    invariant(observed === patchVersion, "EFFECT_UNCERTAIN", "The installed HQF version could not be verified", { expected: patchVersion, observed });
    if (!launchTarget) after = processId(bundle, { ...applied, code: Number(receipt[2]), stdout: receipt[3] ?? "" });
    const [next, ...nextOthers] = plans.map((p) => p.next);
    await atomicWrite(file, JSON.stringify({ ...baseline, ...next, ...(others ? { others: nextOthers } : {}), click_shapes: shapes, at: Date.now(), pending: undefined, patchVersion }));
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Transfer errors and lost replies can leave our files behind. Never repeat a confirmed cleanup attempt.
    if (!cleanup) await cleanupDevice(target, { files: remoteFiles }, failure);
    if (cleanup === "CLEANUP_FAILED") throw new ToolError("DEVICE_CLEANUP_FAILED", "Could not remove patch staging files",
      { remoteFiles, ...(failure ? { original: errorResult(failure) } : { applied: true, patch_version: patchVersion }) });
  }
  const restartStarted = Date.now();
  let launch: Awaited<ReturnType<typeof import("./device.js").launchAndCheck>> | undefined;
  if (launchTarget) {
    const { launchAndCheck } = await import("./device.js");
    launch = await launchAndCheck(target, bundle, launchTarget.ability, launchTarget.module, signal, 1500, undefined, before);
    await requireLaunch(launch, target, bundle, project.root, signal, { path: "hot_reload", applied: true, files: requested.map(f => path.relative(project.root, f)) });
    after = launch.pid;
  }
  invariant(after, "EFFECT_UNCERTAIN", "Patch installed but no running application was observed", { applied: true, patch_version: patchVersion });
  invariant(!live || after === pid, "EFFECT_UNCERTAIN", "Live patch installed but the application process changed",
    { applied: true, patch_version: patchVersion, previous_pid: pid, pid: after });
  return {
    applied: true, ...(restored_maps.length && { restored_maps }), files: requested.map((f) => path.relative(project.root, f)), added: plans.reduce((sum, p) => sum + p.added, 0),
    ...(others?.length ? { patches: patches.map(({ module, hash }) => ({ module, sha256: hash })) } : {}),
    resource_files: active.reduce((sum, p) => sum + p.patchResources.length, 0), patch_version: patchVersion,
    ...(patches.length === 1 ? { patch_sha256: patches[0]!.hash } : {}),
    ...(overwrite ? { requires_restart: !launch?.started } : {}),
    timings_ms: { compile: result.elapsedMs, signing: signingMs, transfer: transferMs, apply: applyMs, restart: Date.now() - restartStarted, total: Date.now() - started },
    restarted: after !== pid, pid: after, ...(launch ? { launch } : {}),
    ...(auto ? { restart_reason: live ? "inline_click_literal" : "requires_relaunch" } : {}),
    note: "Verify the change with ui observe/assert",
  };
}
