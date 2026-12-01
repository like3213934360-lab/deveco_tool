import fs from "node:fs";
import path from "node:path";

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

export interface SourceRef { raw: string; module?: string; source_map?: string; rel: string; line: number; column?: number }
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
    const key = `${p}:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ raw: m[0], ...(module ? { module } : {}), rel: p, line, ...(column !== undefined ? { column } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Resolve a reference to a file of the project. Tries, in order: an absolute path inside the project,
 * a path relative to the project root, then "<module>/<rest>" against each module's root (the stack
 * names the module, not its folder: features/Toolbox is module "Toolbox"), and finally a suffix match
 * on "src/main/ets/...". Returns undefined for system/SDK frames.
 */
export function resolveRef(ref: SourceRef, project: SourceProject): string | undefined {
  const exts = (p: string) => (p.endsWith(".ts") ? [p.replace(/\.ts$/, ".ets"), p] : [p, p.replace(/\.ets$/, ".ts")]);
  const exists = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  const root = path.resolve(project.root);
  const inside = (p: string) => !path.relative(root, p).startsWith("..") && !path.isAbsolute(path.relative(root, p));
  const candidates: string[] = [];
  if (path.isAbsolute(ref.rel)) candidates.push(...exts(ref.rel));
  candidates.push(...exts(path.join(root, ref.rel)));
  const [first, ...rest] = ref.rel.split("/");
  for (const m of project.modules) {
    if (m.name === (ref.module ?? first)) candidates.push(...exts(path.join(m.root, (ref.module ? ref.rel.slice(ref.module.length + 1) : rest.join("/")))));
  }
  const tail = /src\/main\/ets\/.+$/.exec(ref.rel)?.[0] ?? /(?:^|\/)ets\/(.+)$/.exec(ref.rel)?.[1];
  if (tail) for (const m of project.modules) candidates.push(...exts(path.join(m.root, tail.startsWith("src/") ? tail : `src/main/ets/${tail}`)));
  return candidates.find((c) => inside(c) && exists(c));
}

/** Lines around `line` (1-based), each prefixed with its number; the error line is marked with ">". */
export function snippet(file: string, line: number, context = 3): string[] {
  let lines: string[];
  try { lines = fs.readFileSync(file, "utf8").split(/\r?\n/); } catch { return []; }
  const from = Math.max(1, line - context), to = Math.min(lines.length, line + context);
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n === line ? ">" : " "}${String(n).padStart(5)} | ${lines[n - 1]!.slice(0, 200)}`);
  return out;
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
    if (digit === undefined) return out;
    value += (digit & 31) << shift;
    if (digit & 32) { shift += 5; continue; }
    out.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0; shift = 0;
  }
  return out;
}

/**
 * Original position for a 1-based generated line/column using a v3 `mappings` string. Picks the last
 * segment at or before the column on that line (the standard lookup). Pure.
 */
export function mapPosition(map: { sources: string[]; mappings: string }, line: number, column = 1) {
  // Source index, original line and column are deltas across the whole mapping; the generated column
  // resets on every line.
  let source = 0, origLine = 0, origCol = 0;
  const lines = map.mappings.split(";");
  let first: { source: number; line: number; column: number } | undefined;
  let best: typeof first | null;
  for (let l = 0; l < lines.length && l < line; l++) {
    let genCol = 0;
    for (const seg of lines[l]!.split(",")) {
      if (!seg) continue;
      const v = vlq(seg);
      genCol += v[0] ?? 0;
      if (v.length < 4) {
        if (v.length === 1 && l === line - 1 && genCol <= column - 1) best = null;
        continue;
      }
      source += v[1]!; origLine += v[2]!; origCol += v[3]!;
      if (l !== line - 1) continue;
      const here = { source, line: origLine + 1, column: origCol + 1 };
      first ??= here;
      if (genCol <= column - 1) best = here;
    }
  }
  // No segment at/before the column: the line's first mapped segment is the closest statement.
  const hit = best === undefined ? first : best;
  return hit && map.sources[hit.source] !== undefined ? { source: map.sources[hit.source]!, line: hit.line, column: hit.column } : undefined;
}

const mapCache = new Map<string, { mtime: number; maps: Record<string, { sources: string[]; mappings: string }> }>();
function loadMaps(file: string) {
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const hit = mapCache.get(file);
    if (hit && hit.mtime === mtime) return hit.maps;
    const maps = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { sources: string[]; mappings: string }>;
    mapCache.set(file, { mtime, maps });
    if (mapCache.size > 8) mapCache.delete(mapCache.keys().next().value!);
    return maps;
  } catch { return undefined; }
}

function mapOf(ref: SourceRef, project: SourceProject) {
  if (!ref.module || !/\.ts$/.test(ref.rel) || !project.product) return undefined;
  const module = project.modules.find((m) => m.name === ref.module);
  if (!module?.target) return undefined;
  const file = path.join(module.root, "build", project.product, "intermediates/loader_out", module.target, "ets/sourceMaps.map");
  const maps = loadMaps(file);
  if (!maps) return undefined;
  const inner = ref.rel.slice(ref.module.length + 1);
  const keys = Object.keys(maps).filter((k) => k.startsWith(`${ref.module}|`) && k.endsWith(`|${inner}`));
  if (keys.length !== 1) return undefined;
  return { file, map: maps[keys[0]!]! };
}

/** Only the selected module/product/target can supply a map; directory order is not build identity. */
export function mapFrame(ref: SourceRef, project: SourceProject): SourceRef | undefined {
  const selected = mapOf(ref, project);
  if (!selected) return undefined;
  const { file, map } = selected;
  const pos = mapPosition(map, ref.line, ref.column ?? 1);
  return pos ? { raw: ref.raw, rel: pos.source.replaceAll("\\", "/"), line: pos.line, column: pos.column, source_map: file } : undefined;
}

function sourceNewerThanMap(file: string, map: string) {
  try { return fs.statSync(file).mtimeMs > fs.statSync(map).mtimeMs; }
  catch { return true; }
}

/** Reverse lookup for a loaded VM script and an original project file. Coordinates returned are zero-based. */
export function mapBreakpoint(url: string, project: SourceProject, file: string, line: number, column?: number) {
  const ref = parseSourceRefs(`${url}:1:1`, 1)[0];
  const selected = ref && mapOf(ref, project);
  if (!selected || sourceNewerThanMap(file, selected.file)) return undefined;
  const indices = new Set(selected.map.sources.map((source, i) => ({ source, i })).filter(({ source }) =>
    resolveRef({ raw: source, rel: source.replaceAll("\\", "/"), line: 1 }, project) === file).map(({ i }) => i));
  if (!indices.size) return undefined;
  let source = 0, originalLine = 0, originalColumn = 0;
  let best: { lineNumber: number; columnNumber: number; distance: number } | undefined;
  for (const [lineNumber, row] of selected.map.mappings.split(";").entries()) {
    let columnNumber = 0;
    for (const part of row.split(",")) {
      if (!part) continue;
      const segment = vlq(part);
      columnNumber += segment[0] ?? 0;
      if (segment.length < 4) continue;
      source += segment[1]!; originalLine += segment[2]!; originalColumn += segment[3]!;
      if (!indices.has(source) || originalLine + 1 !== line) continue;
      const distance = column === undefined ? 0 : Math.abs(column - 1 - originalColumn);
      if (!best || distance < best.distance) best = { lineNumber, columnNumber, distance };
    }
  }
  return best && { lineNumber: best.lineNumber, columnNumber: best.columnNumber };
}

/** Parse + resolve + snippet: the project's own frames only, at most `limit`. Never throws. */
export function locate(text: string, project: SourceProject | undefined, limit = 3): ResolvedRef[] {
  if (!project || !text) return [];
  try {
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
        ...(parsed.module ? { mapping_note: mapped ? "Mapped using the selected local build; deployed artifact identity is not verified" : "Source mapping is unverified: selected build identity or one unambiguous map is unavailable; line is from the compiled frame" } : {}),
        ...(mapped && sourceNewerThanMap(file, mapped.source_map!) ? { stale: "the source changed after the build that produced this stack: the line may have moved" } : {}) });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}
