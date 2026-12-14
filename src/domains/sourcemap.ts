import fs from "node:fs";
import path from "node:path";
import { invariant, ToolError } from "../core/errors.js";
import { isFile, sourceLines } from "../core/files.js";

/*
 * Point errors at the project's own source: crash stacks, hilog errors and compiler diagnostics
 * name files in several shapes, e.g.
 *   at onClick (entry/src/main/ets/pages/Index.ets:25:13)
 *   at anonymous (entry|entry|1.0.0|src/main/ets/pages/Index.ts:25:13)        (release bundle path)
 *   at f (@normalized:N&&&entry/src/main/ets/pages/Index&1.0.0:25:13)          (normalized OHM url)
 *   /abs/project/features/Toolbox/src/main/ets/x/Page.ets:12:5                   (compiler)
 * Each is reduced to (module, path inside the module, line, column) and resolved against the
 * project's modules. Stacks of compiled .ets report ".ts": both extensions are tried.
 */

interface SourceRef { raw: string; module?: string; mapKey?: string; source_map?: string; rel: string; line: number; column?: number }
export interface ResolvedRef { file: string; line: number; column?: number; snippet: string[]; mapped_from?: string; stale?: string; mapping_note?: string }

export interface SourceProject { root: string; product?: string; modules: { name: string; root: string; target?: string }[] }

export function sourceProject({ root, product, modules }: SourceProject): SourceProject {
  return { root, product, modules: modules.map(({ name, root, target }) => ({ name, root, target })) };
}

/** A path-ish token followed by :line[:col]. Tokens stop at whitespace, parentheses, quotes and commas. */
const LOC = /([^\s()"'`,]+?):(\d+)(?::(\d+))?(?=[\s)"'`,]|$)/gm;

/** All source locations mentioned in a text (deduplicated, in order). Pure. */
export function parseSourceRefs(text: string, limit = 20): SourceRef[] {
  const out: SourceRef[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(LOC)) {
    let p = m[1]!.replaceAll("\\", "/").replace(/^(File|at|in):/i, "");
    // OHM url: @normalized:N&<bundle>&<module>/src/main/ets/pages/Index&1.0.0  or  @bundle:<bundle>/<module>/ets/...
    // N&<module-or-empty>&<bundle-or-empty>&<path>&<version>: keep only the path.
    p = p.replace(/^.*@normalized:[^&]*&[^&]*&[^&]*&/, "").replace(/^.*@bundle:[^/]+\//, "").replace(/&[\d.]+$/, "");
    if (!/(\.(ets|ts)$)|(\/ets\/)|(^[^|]+\|[^|]*\|[^|]*\|)/.test(p)) continue;
    // Release bundle path: entry|entry|1.0.0|src/main/ets/pages/Index.ts
    let module: string | undefined;
    const bar = /^([^|]+)\|[^|]*\|[^|]*\|(.+)$/.exec(p);
    if (bar) { module = bar[1]; p = `${bar[1]}/${bar[2]}`; }
    if (!/\.(ets|ts)$/.test(p)) p += ".ets";
    if (/(^|\/)(node_modules|oh_modules)\//.test(p) || /^(\/system|@ohos|ohos\.)/.test(p)) continue;
    const line = Number(m[2]), column = m[3] ? Number(m[3]) : undefined;
    if (!line) continue;
    const key = `${bar?.[0] ?? p}:${line}:${column ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw: m[0], ...(bar ? { module, mapKey: bar[0] } : {}), rel: p, line, ...(column !== undefined ? { column } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Named frames stay in their module. A module-free path must identify one project file. */
export function resolveRef(ref: SourceRef, project: SourceProject): string | undefined {
  const root = path.resolve(project.root);
  const inside = (base: string, file: string) => {
    const rel = path.relative(base, file);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };
  const [name, ...rest] = ref.rel.split("/");
  const owner = project.modules.find(m => m.name === (ref.module ?? name));
  if (ref.module && !owner) return;
  const candidates = owner ? [path.join(owner.root, ...rest)] : [path.resolve(root, ref.rel)];
  if (/^(?:src\/main\/)?ets\//.test(ref.rel)) {
    const source = ref.rel.replace(/^ets\//, "src/main/ets/");
    for (const mod of project.modules) candidates.push(path.join(mod.root, source));
  }
  const files = new Set<string>();
  for (const file of candidates) {
    const paths = ref.module && file.endsWith(".ts") ? [file, file.slice(0, -3) + ".ets"] : [file];
    for (const candidate of paths) {
      if (inside(root, candidate) && isFile(candidate) && inside(fs.realpathSync(root), fs.realpathSync(candidate))) files.add(candidate);
    }
  }
  if (files.size === 1) return files.values().next().value;
}

/** Lines around `line` (1-based), each prefixed with its number; the error line is marked with ">". */
export function snippet(file: string, line: number, context = 3): string[] {
  return sourceLines(file, line, context).map(({ number, text }) =>
    `${number === line ? ">" : " "}${String(number).padStart(5)} | ${text.slice(0, 200)}`);
}

/* ------------------------- compiled -> .ets (source maps) ------------------------- */

/*
 * Runtime stacks name the COMPILED file (".../Index.ts:72:41", verified: an exception thrown on .ets
 * line 61 was reported at Index.ts:72:41). hvigor writes a standard v3 source map per compiled file
 * into <module>/build/<product>/intermediates/loader_out/<target>/ets/sourceMaps.map, keyed exactly
 * like the frame ("phone|phone|1.0.0|src/main/ets/pages/Index.ts"). Decoding it gives the .ets line.
 */

const B64 = Object.fromEntries([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].map((c, i) => [c, i]));
function vlq(segment: string): number[] {
  const out: number[] = [];
  let value = 0, shift = 0;
  for (const ch of segment) {
    const digit = B64[ch];
    invariant(digit !== undefined && shift <= 30 && (shift < 30 || digit < 4), "SOURCE_MAP_INVALID", "Invalid source map VLQ digit");
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) { shift += 5; continue; }
    out.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0; shift = 0;
  }
  invariant(shift === 0 && [1, 4, 5].includes(out.length), "SOURCE_MAP_INVALID", "Malformed source map segment");
  return out;
}

interface SourceMap { version?: number; sources: string[]; mappings: string }

/** Both directions use the same delta decoder. An unmapped segment ends the preceding interval. */
function* positions(map: SourceMap, until = Infinity) {
  let source = 0, line = 0, column = 0;
  for (const [lineNumber, row] of map.mappings.split(";").entries()) {
    if (lineNumber >= until) break;
    if (!row) continue;
    let columnNumber = 0;
    for (const part of row.split(",")) {
      const fields = vlq(part);
      columnNumber += fields[0]!;
      invariant(columnNumber >= 0, "SOURCE_MAP_INVALID", "Negative generated column");
      if (fields.length === 1) { yield { lineNumber, columnNumber }; continue; }
      source += fields[1]!; line += fields[2]!; column += fields[3]!;
      invariant(source >= 0 && source < map.sources.length && line >= 0 && column >= 0, "SOURCE_MAP_INVALID", "Invalid source map position");
      yield { lineNumber, columnNumber, original: { source: map.sources[source]!, line: line + 1, column: column + 1 } };
    }
  }
}

export function mapPosition(map: SourceMap, line: number, column?: number) {
  let hit;
  for (const point of positions(map, line)) {
    if (point.lineNumber !== line - 1) continue;
    if (column === undefined && point.original) return point.original;
    if (column !== undefined && point.columnNumber < column) hit = point.original;
  }
  return hit;
}

const mapCache = new Map<string, { key: string; maps: Record<string, SourceMap> }>();
function loadMaps(file: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) { mapCache.delete(file); return; }
  invariant(stat.isFile(), "SOURCE_MAP_INVALID", "Expected a source map file", { file });
  const key = `${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
  const hit = mapCache.get(file);
  if (hit?.key === key) return hit.maps;
  const text = fs.readFileSync(file, "utf8");
  let maps: Record<string, SourceMap>;
  try { maps = JSON.parse(text); }
  catch { throw new ToolError("SOURCE_MAP_INVALID", "Malformed source map JSON", { file }); }
  invariant(maps && typeof maps === "object" && !Array.isArray(maps), "SOURCE_MAP_INVALID", "Invalid source map index", { file });
  mapCache.set(file, { key, maps });
  if (mapCache.size > 8) mapCache.delete(mapCache.keys().next().value!);
  return maps;
}

function mapOf(ref: SourceRef, project: SourceProject) {
  if (!ref.mapKey || !/\.ts$/.test(ref.rel) || !project.product) return undefined;
  const module = project.modules.find((m) => m.name === ref.module);
  if (!module?.target) return undefined;
  const file = path.join(module.root, "build", project.product, "intermediates/loader_out", module.target, "ets/sourceMaps.map");
  const maps = loadMaps(file);
  if (!maps || !Object.hasOwn(maps, ref.mapKey)) return undefined;
  const map = maps[ref.mapKey];
  invariant(map && map.version === 3 && Array.isArray(map.sources) &&
    map.sources.every(s => typeof s === "string" && s.length) && typeof map.mappings === "string",
    "SOURCE_MAP_INVALID", "Invalid source map record", { file, entry: ref.mapKey });
  return { file, map };
}

/** Only the selected module/product/target can supply a map; directory order is not build identity. */
function mapFrame(ref: SourceRef, project: SourceProject): SourceRef | undefined {
  const selected = mapOf(ref, project);
  if (!selected) return undefined;
  const { file, map } = selected;
  const pos = mapPosition(map, ref.line, ref.column);
  return pos ? { raw: ref.raw, rel: pos.source.replaceAll("\\", "/"), line: pos.line, column: pos.column, source_map: file } : undefined;
}

function sourceNewerThanMap(file: string, map: string) {
  return fs.statSync(file).mtimeMs > fs.statSync(map).mtimeMs;
}

/** Reverse lookup for a loaded VM script and an original project file. Coordinates returned are zero-based. */
export function mapBreakpoint(url: string, project: SourceProject, file: string, line: number, column?: number) {
  const ref = parseSourceRefs(`${url}:1:1`, 1)[0];
  const selected = ref && mapOf(ref, project);
  if (!selected || sourceNewerThanMap(file, selected.file)) return undefined;
  const sources = new Set(selected.map.sources.filter(source =>
    resolveRef({ raw: source, rel: source.replaceAll("\\", "/"), line: 1 }, project) === file));
  if (!sources.size) return undefined;
  let best: { lineNumber: number; columnNumber: number; distance: number } | undefined;
  for (const { lineNumber, columnNumber, original } of positions(selected.map)) {
    if (!original || original.line !== line || !sources.has(original.source)) continue;
    const distance = column === undefined ? 0 : Math.abs(column - original.column);
    if (!best || distance < best.distance) best = { lineNumber, columnNumber, distance };
  }
  return best && { lineNumber: best.lineNumber, columnNumber: best.columnNumber };
}

/** Parse + resolve + snippet: the project's own frames only, at most `limit`. */
export function locate(text: string, project: SourceProject | undefined, limit = 3): ResolvedRef[] {
  if (!project || !text) return [];
  const out: ResolvedRef[] = [];
  const seen = new Set<string>();
  for (const parsed of parseSourceRefs(text, 40)) {
    // Release-bundle frames point into compiled .ts: translate through the build's source map.
    const mapped = mapFrame(parsed, project);
    const ref = mapped ?? parsed;
    const file = resolveRef(ref, project);
    if (!file) continue;
    const rel = path.relative(project.root, file).replaceAll("\\", "/");
    if (seen.has(`${rel}:${ref.line}`)) continue;
    seen.add(`${rel}:${ref.line}`);
    out.push({ file: rel, line: ref.line, ...(ref.column !== undefined ? { column: ref.column } : {}), snippet: parsed.module && !mapped ? [] : snippet(file, ref.line), ...(mapped ? { mapped_from: `${parsed.rel}:${parsed.line}:${parsed.column ?? 0}` } : {}),
      ...(parsed.module ? { mapping_note: mapped ? "Mapped using the selected local build; deployed artifact identity is not verified" : "Source mapping is unverified: no exact map for the selected build and frame; line is from the compiled frame" } : {}),
      ...(mapped && sourceNewerThanMap(file, mapped.source_map!) ? { stale: "the source changed after the build that produced this stack: the line may have moved" } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}
