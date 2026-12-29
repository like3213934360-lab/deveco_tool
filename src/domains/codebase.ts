import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import JSON5 from "json5";
import { invariant } from "../core/errors.js";
import { fileSnapshot, inside, readJson5, walk } from "../core/files.js";
import { json5Locations } from "../core/json5-source.js";
import { maskNonCode } from "./code.js";
import { inspectProject, normalizeDeviceType, type Project, type Module } from "./project.js";

interface Options {
  product?: string; module?: string; file?: string; files?: string[];
  query?: string; text?: string; limit?: number; offset?: number; include_code?: boolean;
}
const skip = new Set(["node_modules", "oh_modules", "build", "dist", ".git", ".idea", ".hvigor", ".cxx", ".cache", ".scratch", ".arkpilot", ".preview", ".agents", ".codex"]);
const codeFile = /\.(?:ets|ts|js|mjs|c|cc|cpp|cxx|h|hpp|hh|hxx|inl|inc|tpp)$/i;
const native = /\.(?:c|cc|cpp|cxx|h|hpp|hh|hxx|inl|inc|tpp)$/i;
const tests = /(?:^|\/)src\/(?:test|ohosTest)\/|\.(?:spec|test)\.[a-z]+$/i;
const media = /[\\/]resources[\\/][^\\/]+[\\/]media[\\/]([^\\/]+)$/;
const elements = /[\\/]resources[\\/][^\\/]+[\\/]element[\\/][^\\/]+\.json5?$/;
const maxFile = 2 * 1024 * 1024, maxBytes = 64 * 1024 * 1024, maxFiles = 20000;
const within = (dir: string, file: string) => dir === file || file.startsWith(dir + path.sep);
const relative = (root: string, file: string) => path.relative(root, file).split(path.sep).join("/") || ".";

// This pass reads only manifests. Traversing the source tree is opt-in, even for a very large project.
function model(project: Project) {
  const skipped: string[] = [];
  const read = (file: string) => {
    if (!fs.existsSync(file)) return {};
    const stat = fs.lstatSync(file);
    if (fs.realpathSync(file) !== file || !stat.isFile() || stat.size > maxFile) {
      skipped.push(relative(project.root, file));
      return {};
    }
    return readJson5(file);
  };
  const modules = project.modules.filter(m => {
    if (within(project.root, m.root) && fs.existsSync(m.root) && fs.realpathSync(m.root) === m.root) return true;
    skipped.push(m.name);
    return false;
  }).sort((a, b) => b.root.length - a.root.length);
  const packages = new Map<Module, Map<string, Module>>();
  const main = new Map<Module, string>();
  const manifests = new Map<string, Record<string, unknown>>();
  const summary = modules.map(m => {
    const pkg = read(path.join(m.root, "oh-package.json5"));
    manifests.set(m.root, pkg);
    const aliases = new Map<string, Module>();
    packages.set(m, aliases);
    for (const dependencies of [pkg.dependencies, pkg.dynamicDependencies, pkg.devDependencies]) {
      for (const [name, spec] of Object.entries(dependencies ?? {})) {
        if (typeof spec !== "string" || !/^(?:file:|\.{1,2}\/)/.test(spec)) continue;
        const dependency = modules.find(d => d.root === path.resolve(m.root, spec.replace(/^file:/, "")));
        if (dependency) aliases.set(name, dependency);
      }
    }
    const manifest = read(path.join(m.root, "src/main/module.json5")).module as { mainElement?: string; pages?: string } | undefined;
    const profile = manifest?.pages?.match(/^\$profile:([\w.-]+)$/)?.[1];
    const pages = profile && read(path.join(m.root, "src/main/resources/base/profile", profile + ".json")).src;
    if (typeof pkg.main === "string" && pkg.main) main.set(m, pkg.main);
    return {
      name: m.name, path: relative(project.root, m.root), type: m.type, target: m.target, devices: m.deviceTypes,
      main: main.get(m), ability: manifest?.mainElement, package: pkg.name, local_dependencies: Object.fromEntries([...aliases].map(([a, d]) => [a, d.name])),
      ...(Array.isArray(pages) && { pages: pages.filter(p => typeof p === "string"), page_count: pages.length }),
      source_sets: ["main/ets", "main/cpp", "main/resources", "test", "ohosTest"].filter(f => fs.existsSync(path.join(m.root, "src", f))),
    };
  });
  return { project, modules, skipped, packages, main, summary, manifests, owner: (f: string) => modules.find(m => within(m.root, f)) };
}
type Model = ReturnType<typeof model>;

function scope(m: Model, file?: string) {
  if (file === undefined) return m.project.root;
  invariant(file.trim(), "INVALID_INPUT", "Pass a directory, file or module name");
  const target = m.modules.find(x => x.name === file)?.root ?? inside(m.project.root, file);
  invariant(fs.existsSync(target), "NOT_FOUND", "Path does not exist", { file });
  invariant(fs.realpathSync(target) === target, "INVALID_INPUT", "Symbolic paths are outside the static scan", { file });
  return target;
}

function queryModule(m: Model, name: string) {
  const matches = m.project.modules.filter(mod => mod.name === name);
  const selected = matches[0];
  invariant(name.trim() && matches.length === 1 && selected && m.modules.includes(selected) && fs.lstatSync(selected.root).isDirectory(),
    "INVALID_INPUT", "Use an exact module name from code.map with a unique in-project directory", { module: name, product: m.project.product });
  const physical = fs.realpathSync.native(selected.root);
  invariant(!m.modules.some(mod => mod !== selected && fs.realpathSync.native(mod.root) === physical),
    "INVALID_INPUT", "Multiple modules share this directory", { module: name, product: m.project.product });
  // inspectProject omits inactive products. Their nested modules still delimit this search.
  const declared = readJson5(path.join(m.project.root, "build-profile.json5")).modules as { srcPath: string }[];
  const excluded = new Set<string>();
  for (const mod of [...declared, { srcPath: "AppScope" }]) {
    if (typeof mod.srcPath !== "string" || !mod.srcPath.trim()) continue;
    const root = path.resolve(m.project.root, mod.srcPath);
    if (!within(m.project.root, root) || !fs.existsSync(root)) continue;
    const actual = fs.realpathSync.native(root);
    // Keep the selected prefix, but use the child names readdir will actually emit.
    if (actual !== physical && within(physical, actual)) excluded.add(path.join(selected.root, path.relative(physical, actual)));
  }
  return { root: selected.root, excluded };
}

async function inventory(m: Model, base: string, signal: AbortSignal, paths?: string[], excludedDirs?: ReadonlySet<string>) {
  const app = path.join(m.project.root, "AppScope");
  const roots = [...m.modules.map(mod => mod.root), app].filter((dir, _, all) => !all.some(parent => dir !== parent && within(parent, dir)));
  const projectFiles = ["build-profile.json5", "oh-package.json5", "hvigorfile.ts"].map(name => path.join(m.project.root, name));
  const excluded = (dir: string, file: string) => relative(dir, file).split("/").some(part => skip.has(part));
  const supported = (f: string) => codeFile.test(f) || media.test(f) || /[\\/](?:resources[\\/].*\.json5?|module\.json5|app\.json5|oh-package\.json5|build-profile\.json5)$/.test(f);
  if (paths) return new Set(paths.map(file => {
    const target = inside(m.project.root, file);
    const allowed = projectFiles.includes(target) || supported(target) && roots.some(dir => within(dir, target) && !excluded(dir, target));
    invariant(allowed && !file.includes("\0") && fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() && fs.realpathSync(target) === target,
      "INVALID_INPUT", "Expected a regular file from code.map for this product, without symbolic links", { file });
    return target;
  }));
  const files = new Set<string>();
  for (const file of projectFiles) {
    if (within(base, file) && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) files.add(file);
  }
  let visited = 0;
  for (const dir of roots) {
    if (!fs.existsSync(dir)) continue;
    if (fs.realpathSync(dir) !== dir) { m.skipped.push(relative(m.project.root, dir)); continue; }
    if (!within(base, dir) && !within(dir, base)) continue;
    const start = within(dir, base) ? base : dir;
    if (excluded(dir, start)) continue;
    for (const f of fs.statSync(start).isFile() ? [start] : walk(start, skip, excludedDirs)) {
      if (++visited % 128 === 0) await setImmediate(undefined, { signal });
      if (visited > maxFiles) { m.skipped.push("inventory limit 20000"); return files; }
      if (supported(f)) files.add(f);
    }
  }
  return files;
}

type Decl = { name: string; kind: string; line: number; column: number };
function declarations(line: string, number: number) {
  const out: Decl[] = [];
  for (const hit of line.matchAll(/\b(class|struct|enum|interface|type|function|const|let|var|namespace)\s+([\p{L}_$][\p{L}\p{N}_$]*)/gu)) {
    out.push({ name: hit[2]!, kind: hit[1]!, line: number, column: hit.index + hit[0].length - hit[2]!.length + 1 });
  }
  const method = line.match(/^\s*(?:(?:public|private|protected|static|async|override)\s+)+([\p{L}_$][\p{L}\p{N}_$]*)\s*\(\s*$/u)
    ?? line.match(/^\s*(?:[\w:]+[*&]?\s+){0,8}([\p{L}_$][\p{L}\p{N}_$]*)\s*\([^;{}]*\)\s*(?::[^;{}=]+|const\s*)?\{/u);
  if (method && !/^(if|for|switch|while|catch|else|do|try|return)$/.test(method[1]!) && !out.some(d => d.name === method[1])) {
    out.push({ name: method[1]!, kind: "method", line: number, column: line.lastIndexOf(method[1]!, line.indexOf("(")) + 1 });
  }
  return out;
}

function outline(source: string) {
  const masked = maskNonCode(source.split("\n"));
  const imports = new Set<string>();
  for (const { spec } of dependencies(source, masked.join("\n"))) if (spec.length <= 512) imports.add(spec);
  const symbols: Decl[] = [];
  let count = 0;
  for (const [i, line] of masked.entries()) {
    for (const decl of declarations(line, i + 1)) {
      if (count++ < 24) symbols.push(decl);
    }
  }
  return { symbols, symbol_count: count, imports: [...imports].slice(0, 24), import_count: imports.size };
}

type Hit = { kind: "definition" | "call" | "reference" | "resource" | "resource_use" | "text"; file: string; line?: number; column?: number; caller?: string; resource?: string; code?: string; value?: string };

function resources(file: string, source: string, name?: string, type?: string) {
  const found: { key: string; line: number; value?: string }[] = [];
  if (media.test(file)) {
    const stem = path.parse(file).name;
    if ((!name || name === stem) && (!type || type === "media")) found.push({ key: "app.media." + stem, line: 1 });
  } else if (elements.test(file)) {
    const object = JSON5.parse(source);
    let spans: ReturnType<typeof json5Locations> | undefined;
    for (const [kind, rows] of Object.entries(object)) {
      if (type && kind !== type || !Array.isArray(rows)) continue;
      for (const [i, row] of rows.entries()) {
        if (typeof row?.name !== "string" || name && row.name !== name) continue;
        if (name) spans ??= json5Locations(source);
        found.push({ key: "app." + kind + "." + row.name, line: spans?.get(JSON.stringify([kind, i]))?.line ?? 1,
          ...(name && typeof row.value === "string" && { value: row.value.slice(0, 240) }) });
      }
    }
  }
  return found;
}

function* resourceUses(line: string, masked?: string) {
  for (const hit of line.matchAll(/\$r\s*\(\s*['"]((?:app|sys)\.[\w]+\.[\w.-]+)['"]|\$(\w+):([\w.-]+)/g)) {
    if (masked !== undefined && (!hit[1] || masked[hit.index] !== "$")) continue;
    yield { key: hit[1] ?? "app." + hit[2] + "." + hit[3], column: hit.index + 1 };
  }
}

function resourceKey(term: string) {
  const ref = term.trim().replace(/^\$(\w+):([\w.-]+)$/, "app.$1.$2");
  return (ref.match(/^\$r\(\s*['"]([^'"]+)['"]\s*\)$/)?.[1] ?? ref).match(/^((?:app|sys)\.(\w+)\.([\w.-]+))$/);
}

// Treat the installed SDK table as data. Never import or evaluate its JavaScript.
async function systemResource(key: RegExpMatchArray) {
  const { toolchain } = await import("../core/toolchain.js");
  const { sdk } = toolchain();
  const file = ["default", ""].map(p => path.join(sdk, p, "openharmony/ets/build-tools/ets-loader/sysResource.js")).find(f => fs.existsSync(f));
  invariant(file && fs.statSync(file).size <= maxFile, "CAPABILITY_UNAVAILABLE", "Expected a readable SDK sysResource.js up to 2 MiB");
  const data = fs.readFileSync(file, "utf8");
  invariant(/^\s*module\.exports\.sys\s*=/.test(data), "CAPABILITY_UNAVAILABLE", "Unknown SDK resource format", { file });
  const table = JSON5.parse(data.replace(/^\s*module\.exports\.sys\s*=\s*/, "").replace(/;\s*$/, ""));
  const group = table[key[2]!];
  const value = group?.[key[3]!];
  return { key: key[1], file, found: typeof value === "number", ...(typeof value === "number" && { id: value }) };
}

function search(input: Options, add: (hit: Hit, sourceLine?: string) => void) {
  invariant((input.query === undefined) !== (input.text === undefined), "INVALID_INPUT", "Pass query for one symbol or resource, or text for a literal");
  const term = input.text ?? input.query!.trim();
  invariant(term.trim() && term.length <= 256 && !/[\r\n]/.test(term), "INVALID_INPUT",
    "Use a nonblank single-line query or text up to 256 characters. For whole files use the host's read-only file viewer.");
  const key = input.query === undefined ? undefined : resourceKey(term);
  const name = key?.[3] ?? term;
  invariant(input.text !== undefined || key || /^[\p{L}_$][\p{L}\p{N}_$-]*$/u.test(name), "INVALID_INPUT", "Use a symbol, app.type.name or text for literal searches");
  const literal = input.text !== undefined;
  const identifier = /[\p{L}\p{N}_$]/u;
  return (file: string, source: string) => {
    if (!literal && !key?.[1]?.startsWith("sys.") && (media.test(file) || source.includes(name))) {
      for (const def of resources(file, source, name, key?.[2])) add({ file, kind: "resource", line: def.line, resource: def.key, ...(input.include_code && { value: def.value }) });
    }
    if (!source.includes(name)) return;
    const lines = source.split("\n");
    const masked = !literal && codeFile.test(file) ? maskNonCode(lines) : undefined;
    // Never include text excerpts from manifests, signing profiles or resource files.
    const excerpts = literal && input.include_code && codeFile.test(file);
    let depth = 0;
    // A function header may span several lines. Do not assign its body to
    // an enclosing caller, or carry a declaration past a prototype semicolon.
    let pending: string | undefined;
    const functions: { name: string; depth: number }[] = [];
    for (const [i, raw] of lines.entries()) {
      const code = masked?.[i];
      if (!literal && raw.includes(name)) {
        for (const use of resourceUses(raw, code)) {
          if (key ? key[1] === use.key : use.key.endsWith("." + name))
            add({ file, kind: "resource_use", line: i + 1, column: use.column, resource: use.key });
        }
      }
      if (!literal && (key || code === undefined)) continue;
      const line = code ?? raw;
      const decls = code ? declarations(line, i + 1) : [];
      const caller = decls.find(d => d.kind === "function" || d.kind === "method");
      if (caller) pending = caller.name;
      const arrow = code?.match(/^\s*(?:const|let)\s+(\w+)\s*=\s*(?:async\s+)?\([^;{}]*\)\s*(?::[^;{}=]+)?=>\s*\{/);
      if (arrow) pending = arrow[1];
      const open = pending ? line.indexOf("{", caller?.column ?? 0) : -1;
      let cursor = 0;
      const advance = (until: number) => {
        if (!code) return;
        for (; cursor < until; cursor++) {
          if (line[cursor] === "{") {
            depth++;
            if (pending && cursor === open) {
              functions.push({ name: pending, depth });
              pending = undefined;
            }
          }
          if (line[cursor] === ";" || line[cursor] === "}") pending = undefined;
          if (line[cursor] === "}") {
            if (functions.at(-1)?.depth === depth) functions.pop();
            depth--;
          }
        }
      };
      for (let pos = line.indexOf(name); pos >= 0; pos = line.indexOf(name, pos + name.length)) {
        if (!literal && (identifier.test(line[pos - 1] ?? "") || identifier.test(line[pos + name.length] ?? ""))) continue;
        advance(pos);
        const kind = literal ? "text" : decls.some(d => d.column === pos + 1) ? "definition" : /^\s*\(/.test(line.slice(pos + name.length)) ? "call" : "reference";
        add({ file, kind, line: i + 1, column: pos + 1, ...(kind === "call" && { caller: functions.at(-1)?.name }),
          ...(kind === "definition" && input.include_code && { code: raw.trim().slice(0, 240) }) }, excerpts ? raw : undefined);
      }
      advance(line.length);
    }
  };
}

function* dependencies(source: string, masked: string) {
  for (const hit of masked.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|#\s*include\s*)(["'])[^\r\n'"]+\1/g)) {
    const spec = source.slice(hit.index + hit[0].indexOf(hit[1]!) + 1, hit.index + hit[0].length - 1);
    yield { spec, include: hit[0].startsWith("#") };
  }
}

function importTarget(m: Model, files: Set<string>, from: string, spec: string, include: boolean) {
  let target: string;
  if (include || spec.startsWith(".")) target = path.resolve(path.dirname(from), spec);
  else {
    const owner = m.owner(from);
    const pkg = owner && m.packages.get(owner)?.get(spec);
    if (!pkg) return;
    target = path.resolve(pkg.root, m.main.get(pkg) ?? ".");
  }
  for (const base of [target, path.join(target, "Index"), path.join(target, "index")]) {
    for (const ext of ["", ".ets", ".ts", ".js", ".mjs"]) if (files.has(base + ext)) return base + ext;
  }
}

// A reverse graph keeps one shortest evidence path per importer. Module-level exposure is kept separate.
async function traceImports(m: Model, files: Set<string>, changed: Set<string>, read: (file: string) => string, signal: AbortSignal) {
  const reverse = new Map<string, Set<string>>();
  const affected = new Set<Module>();
  const resourceKeys = new Map<string, string[]>();
  const keywords = new Set<string>();
  const connect = (target: string, importer: string) => {
    if (!reverse.has(target)) reverse.set(target, new Set());
    reverse.get(target)!.add(importer);
  };
  for (const file of changed) {
    const mod = m.owner(file);
    if (mod) affected.add(mod);
    else for (const other of m.modules) affected.add(other); // AppScope
    const base = path.parse(file).name;
    if (!/^(?:index|module|app|oh-package)$/i.test(base)) keywords.add(base);
    if (media.test(file) || elements.test(file)) {
      const source = read(file);
      if (!source && !media.test(file)) continue;
      for (const { key } of resources(file, source)) {
        if (!resourceKeys.has(key)) resourceKeys.set(key, []);
        resourceKeys.get(key)!.push(file);
      }
    }
  }
  let count = 0;
  for (const file of files) {
    if (++count % 32 === 0) await setImmediate(undefined, { signal });
    const code = codeFile.test(file);
    if (!code && (!resourceKeys.size || media.test(file) || changed.has(file))) continue;
    const source = read(file);
    const masked = code ? maskNonCode(source.split("\n")).join("\n") : undefined;
    if (masked) {
      for (const { spec, include } of dependencies(source, masked)) {
        const target = importTarget(m, files, file, spec, include);
        if (target) connect(target, file);
      }
      if (changed.has(file)) {
        for (const id of source.matchAll(/\.id\(\s*["']([\w.-]{2,128})["']/g)) {
          if (masked[id.index] === "." && keywords.size < 40) keywords.add(id[1]!);
        }
      }
    }
    if (resourceKeys.size) for (const use of resourceUses(source, masked)) {
      for (const target of resourceKeys.get(use.key) ?? []) connect(target, file);
    }
  }
  const rel = (file: string) => relative(m.project.root, file);
  const seen = new Map([...changed].map(f => [f, 0]));
  const importers = [];
  for (const [via, distance] of seen) for (const file of reverse.get(via) ?? []) {
    if (seen.has(file)) continue;
    seen.set(file, distance + 1);
    const mod = m.owner(file);
    if (mod) affected.add(mod);
    importers.push({ file: rel(file), via: rel(via), distance: distance + 1 });
  }
  return { importers, affected, seen, keywords, reverse };
}

function sourceReader(m: Model, explicit = false) {
  let bytes = 0;
  return (file: string) => {
    if (media.test(file)) return "";
    const size = fs.statSync(file).size;
    if (size > maxFile || bytes + size > maxBytes) {
      m.skipped.push(relative(m.project.root, file));
      return "";
    }
    bytes += size;
    if (!explicit) return fs.readFileSync(file, "utf8");
    // An explicit path may have been redirected while the scan yielded.
    const snapshot = fileSnapshot(file, size);
    invariant(snapshot, "CONFLICT", "Selected file disappeared during query", { file });
    return snapshot.bytes.toString("utf8");
  };
}

/** Verification needs all static importers, without pagination, flow suggestions or executing any flow. */
export async function changedImporters(root: string, product: string | undefined, paths: string[], signal: AbortSignal) {
  const m = model(inspectProject(fs.realpathSync(root), product));
  return (await importersFor(m, paths, signal)).importers;
}

async function importersFor(m: Model, paths: string[], signal: AbortSignal) {
  const files = await inventory(m, m.project.root, signal);
  const changed = new Set(paths.map(file => path.resolve(m.project.root, file)).filter(file => files.has(file)));
  const graph = changed.size ? await traceImports(m, files, changed, sourceReader(m), signal) : { importers: [], reverse: new Map<string, Set<string>>() };
  invariant(!m.skipped.length, "EVIDENCE_MISSING", "Preview impact scan incomplete; run the full plan", { skipped: m.skipped.slice(0, 10) });
  return graph;
}

/** Select only registered, statically attributable pages. No device or build work here. */
export async function localPages(project: Project, paths: string[] | undefined, signal: AbortSignal) {
  const m = model(project);
  invariant(!m.skipped.length, "EVIDENCE_MISSING", "Local verification needs in-project modules and readable manifests", { skipped: m.skipped });
  // Only production packages participate in page previews. A fresh template can declare
  // dev-only test packages without asking the developer to install them to see the first page.
  const missing: string[] = [];
  for (const root of [project.root, ...m.modules.map(mod => mod.root)]) {
    const manifest = path.join(root, "oh-package.json5");
    if (!fs.existsSync(manifest)) continue;
    const pkg = m.manifests.get(root) ?? readJson5(manifest);
    for (const deps of [pkg.dependencies, pkg.dynamicDependencies]) {
      for (const [name, spec] of Object.entries(deps ?? {})) {
        if (typeof spec === "string" && /^(?:file:|\.{1,2}\/)/.test(spec)) {
          if (fs.existsSync(path.resolve(root, spec.replace(/^file:/, "")))) continue;
        } else if ([root, project.root].some(dir => fs.existsSync(path.join(dir, "oh_modules", name)))) continue;
        missing.push(relative(project.root, manifest) + ": " + name);
      }
    }
  }
  invariant(!missing.length, "DEPENDENCIES_MISSING", "Install the missing project dependencies before verifying",
    { missing }, "Review dependencies and explicitly run project sync");
  const changed = paths?.map(file => {
    const absolute = inside(project.root, file);
    invariant(fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile() && fs.realpathSync(absolute) === absolute,
      "EVIDENCE_MISSING", "Removed, missing or redirected input cannot be checked locally", { file });
    return relative(project.root, absolute);
  });
  const graph = changed && await importersFor(m, changed, signal);
  const impact = graph?.importers ?? [];
  const affected = changed && new Set([...changed, ...impact.map(i => i.file)]);
  const variants: { id: string; page: string; module: string; device: string }[] = [];
  const unmeasured: string[] = [];
  const covered = new Set<string>();
  let registered = 0;
  for (const [index, mod] of m.summary.entries()) {
    if (mod.type !== "entry" && mod.type !== "feature") continue;
    if (!mod.pages?.length || mod.pages.length !== mod.page_count) {
      unmeasured.push(mod.name + ": missing or incomplete registered pages");
      continue;
    }
    const targets = m.modules[index]!.applicableTargets;
    invariant(!targets, "INVALID_INPUT", "Local verification needs an unambiguous target. Specify module@target in a preview plan",
      { module: mod.name, targets });
    const device = mod.devices.map(normalizeDeviceType).find(d => ["phone", "tablet", "wearable", "2in1"].includes(d));
    for (const page of mod.pages) {
      registered++;
      const file = path.posix.join(mod.path, "src/main/ets", page + ".ets");
      if (affected && !affected.has(file)) continue;
      if (!device) { unmeasured.push(file + ": no supported preview device"); continue; }
      covered.add(path.resolve(project.root, file));
      variants.push({ id: "p" + registered, module: mod.name + "@" + mod.target, page, device });
    }
  }
  if (graph) {
    // A shortest path explains a selection, but a page can depend on several edited files.
    const dependencies = new Map<string, string[]>();
    for (const [dep, users] of graph.reverse) for (const user of users) {
      if (!dependencies.has(user)) dependencies.set(user, []);
      dependencies.get(user)!.push(dep);
    }
    for (const file of covered) for (const dep of dependencies.get(file) ?? []) covered.add(dep);
    for (const file of changed!) if (!covered.has(path.resolve(project.root, file))) unmeasured.push(file + ": no proven path to a measured page");
  }
  return { registered, variants, unmeasured, impact };
}

async function impact(m: Model, files: Set<string>, changed: Set<string>, read: (file: string) => string, signal: AbortSignal) {
  const { importers, affected, seen, keywords } = await traceImports(m, files, changed, read, signal);
  const rel = (file: string) => relative(m.project.root, file);
  for (const target of affected) for (const [owner, deps] of m.packages) {
    if ([...deps.values()].includes(target)) affected.add(owner);
  }
  const relatedTests = [...seen.keys()].map(rel).filter(file => tests.test(file));
  const query = [...keywords].join(" ").slice(0, 512);
  const candidates = query ? (await import("./flows.js")).matchFlows(m.project.root, query, 5, m.project.bundleName) : undefined;
  return {
    importers, changed: [...changed].map(rel), exposed_modules: [...affected].map(mod => mod.name),
    tests: relatedTests.slice(0, 20), test_count: relatedTests.length, flow_candidates: candidates,
    suggested_checks: [
      ...([...changed].some(file => codeFile.test(file)) ? ["code check on changed source files and direct importers"] : []),
      ...([...changed].some(file => native.test(file)) ? ["project build task=compileNative"] : []),
      "project build for the selected product", "project test on affected modules",
      ...(candidates?.flows.length ? ["ui_flow show, inspect launch mode and assertions before replay"] : []),
    ],
    scope: "Static candidates only. Relative imports, re-exports, local package mains, quoted relative includes and resource names. Dynamic dispatch, aliases, deleted definitions and variant selection can change coverage. No tests or flows executed.",
  };
}

/** Current on-disk files, bounded output and cancellation. Only explicit sys resources read the SDK. */
export async function inspectCode(action: "map" | "query" | "impact", root: string, input: Options, signal: AbortSignal) {
  signal.throwIfAborted();
  const paths = action === "query" ? input.files : undefined;
  const name = action === "query" ? input.module : undefined;
  if (name !== undefined) invariant(input.file === undefined && paths === undefined,
    "INVALID_INPUT", "Scope query with only one of module, file or files");
  if (paths !== undefined) invariant(input.file === undefined && paths.length > 0 && paths.length <= 200,
    "INVALID_INPUT", "For query, pass file or 1-200 explicit files");
  invariant(fs.statSync(root, { throwIfNoEntry: false })?.isDirectory(), "NOT_FOUND", "Project directory not found");
  const project = inspectProject(fs.realpathSync(root), input.product);
  const m = model(project);
  const selectedModule = name === undefined ? undefined : queryModule(m, name);
  const base = selectedModule?.root ?? scope(m, input.file);
  const offset = input.offset ?? 0, limit = input.limit ?? 30;
  const page = (total: number) => ({ total, offset, truncated: offset + limit < total, ...(offset + limit < total && { next_offset: offset + limit }) });
  const report = () => ({ product: project.product, partial: m.skipped.length > 0, ...(m.skipped.length && { skipped: m.skipped.slice(0, 10), skipped_count: m.skipped.length }) });
  if (action === "map" && input.file === undefined && input.query === undefined) {
    return { ...report(), bundle: project.bundleName, products: project.products, compile_sdk: project.compileSdk, target_sdk: project.targetSdk,
      compatible_sdk: project.compatibleSdk, modules: m.summary.slice(offset, offset + limit).map(mod => ({ ...mod, pages: mod.pages?.slice(0, 12) })), ...page(m.summary.length),
      next: "Use file=<module or path> or query=<path substring or glob> for files. Pass one source file for a symbol outline." };
  }
  const hits: Hit[] = [];
  const counts: Partial<Record<Hit["kind"], number>> = {};
  let total = 0, scanned = 0;
  const collect = action === "query" ? search(input, (hit, sourceLine) => {
    counts[hit.kind] = (counts[hit.kind] ?? 0) + 1;
    if (total++ < offset || hits.length >= limit) return;
    if (sourceLine !== undefined && input.text && hit.column) {
      const start = Math.max(0, hit.column - 1 - Math.floor((256 - input.text.length) / 2));
      hit.code = sourceLine.slice(start, start + 256).trimEnd();
    }
    hits.push(hit);
  }) : undefined;
  const files = await inventory(m, base, signal, paths, selectedModule?.excluded);
  const resource = action === "query" && input.query ? resourceKey(input.query) : undefined;
  const sdk_resource = resource?.[1]?.startsWith("sys.") ? await systemResource(resource) : undefined;
  const read = sourceReader(m, paths !== undefined || selectedModule !== undefined);
  if (action === "map") {
    const needle = input.query?.trim().toLowerCase();
    invariant(input.query === undefined || needle && needle.length <= 256, "INVALID_INPUT", "Use a path substring or glob up to 256 characters");
    if (needle && /[*?]/.test(needle)) invariant(!/[{}()]/.test(needle), "INVALID_INPUT", "Use * or ? in path globs");
    const selected = [...files].filter(f => {
      if (!needle) return true;
      const name = relative(project.root, f).toLowerCase();
      if (!/[*?]/.test(needle)) return name.includes(needle);
      return path.posix.matchesGlob(needle.includes("/") ? name : path.posix.basename(name), needle);
    });
    const rows = selected.slice(offset, offset + limit).map(f => ({
      file: relative(project.root, f), module: m.owner(f)?.name, ...(f === base && codeFile.test(f) && outline(read(f))),
    }));
    return { ...report(), ...page(selected.length), files: rows, scope: "Static source and resource paths in selected modules and AppScope. Outlines use single-line declarations." };
  }
  if (action === "impact") {
    invariant(input.files?.length, "INVALID_INPUT", "Pass changed files");
    const changed = new Set(input.files.map(file => {
      const target = inside(project.root, file);
      invariant(files.has(target), "INVALID_INPUT", "Expected an existing source, manifest or resource in the selected modules or AppScope", { file });
      return target;
    }));
    const { importers, ...rest } = await impact(m, files, changed, read, signal);
    return { ...report(), ...rest, ...page(importers.length), importers: importers.slice(offset, offset + limit) };
  }
  for (const file of files) {
    if (++scanned % 32 === 0) await setImmediate(undefined, { signal });
    collect!(relative(project.root, file), read(file));
  }
  return { ...report(), ...page(total), counts, hits, sdk_resource, candidate_files: files.size,
    scope: input.text !== undefined ? "Case-sensitive single-line matches including comments. Optional excerpts cover source code only, up to 256 characters per hit. Media contents excluded." :
      "Static names only. Calls, enclosing functions and declarations are lexical candidates. Same names, aliases, templates and overloads require code lsp op=references or call_hierarchy." };
}
