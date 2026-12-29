import fs from "node:fs";
import { hash } from "node:crypto";
import path from "node:path";
import { assetRoot } from "../core/config.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { lookupArtifact, saveArtifact } from "../core/artifacts.js";
import { faultlogNames, readFaultlog } from "./device.js";
import { locate, sourceProject, type ResolvedRef } from "./sourcemap.js";

/* ------------------------------ crash parsing ------------------------------ */

interface CrashSignature {
  source?: string;
  type: "jscrash" | "cppcrash" | "appfreeze" | "unknown";
  bundle?: string;
  kind?: string; // Error name: TypeError, ReferenceError, BusinessError, SIGSEGV, THREAD_BLOCK_6S ...
  message?: string;
  code?: string;
  reason?: string;
  failed_dependency?: { kind: "hsp"; bundle: string; module: string; stage: "lookup" | "load" };
  frames: string[];
  app_frames: string[];
  source_map_missing: boolean;
}

/** Parse HarmonyOS faultlogger reports (jscrash / cppcrash / appfreeze) and hilog crash output. */
export function parseCrash(text: string, source?: string): CrashSignature {
  // Faultlogger appends historical HiLog after the current report.
  const primary = text.split(/^HiLog:\s*$/m, 1)[0]!;
  const type: CrashSignature["type"] = source?.startsWith("jscrash") || /Error name:|Error message:/i.test(primary)
    ? "jscrash"
    : source?.startsWith("cppcrash") || /Signal:SIG|Reason:Signal/i.test(primary)
      ? "cppcrash"
      : source?.startsWith("appfreeze") || /THREAD_BLOCK|APP_INPUT_BLOCK|LIFECYCLE_TIMEOUT/i.test(primary)
        ? "appfreeze"
        : "unknown";
  const field = (name: string) => new RegExp(`^\\s*${name}\\s*:\\s*(.+)$`, "mi").exec(primary)?.[1]?.trim();
  const bundle = field("Bundle name") ?? field("Module name") ?? field("Process name") ?? (source ? /-([A-Za-z][\w]*(?:\.[\w]+)+)-/.exec(source)?.[1] : undefined);
  let kind = field("Error name");
  let message = field("Error message");
  const code = field("Error code") ?? /code[:\s]+(\d{6,9})/i.exec(message ?? "")?.[1];
  const reason = field("Reason");
  const fatal = type === "cppcrash" ? field("LastFatalMessage") : undefined;
  const hsp = fatal && /\bload hsp failed,\s*hsp name:\s*([\w.]{1,255})\/([\w.-]{1,128})(?=,|$)/i.exec(fatal);
  const failed_dependency: CrashSignature["failed_dependency"] = hsp ? { kind: "hsp", bundle: hsp[1]!, module: hsp[2]!,
    stage: /Get shared HspPath failed/i.test(fatal!) ? "lookup" : "load" } : undefined;
  if (type === "cppcrash") kind = /Signal:\s*(SIG\w+)/.exec(primary)?.[1] ?? kind;
  if (type === "appfreeze") kind = /(THREAD_BLOCK_\d+S|APP_INPUT_BLOCK|LIFECYCLE_TIMEOUT|BUSSINESS_THREAD_BLOCK_\d+S)/.exec(primary)?.[1] ?? kind;
  if (!kind) {
    const hilog = /\b(TypeError|ReferenceError|RangeError|SyntaxError|URIError|BusinessError|OutOfMemoryError|Error):\s*(.+)/.exec(primary);
    if (hilog) { kind = hilog[1]; message ??= hilog[2]; }
  }
  const stackStart = primary.search(/^\s*(Stacktrace|Stack|Fault thread info:|Tid:\s*\d+)/m);
  // Only the crashing thread: from the stack start up to the next thread header. A stack that starts
  // with its own "Tid:" line (or "Fault thread info:" + "Tid:") must not swallow the next thread.
  const stackText = stackStart >= 0 ? primary.slice(stackStart) : primary;
  const head = /^\s*(?:(?:Stacktrace|Stack):?\s*\n\s*)?(?:Fault thread info:\s*\n\s*)?Tid:\s*\d+[^\n]*\n?/.exec(stackText)?.[0] ?? "";
  const firstThread = stackText.slice(head.length).split(/\n\s*(?:Tid:\s*\d+|Other thread info:|Thread name:)/)[0]!;
  const frames = firstThread
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^at\s|^#\d+\s/.test(l))
    .slice(0, 40);
  const appFrames = frames.filter((f) => /entry|feature|\.ets|src\/main/.test(f) && !/\/system\/|ohos\.|@ohos|libace|libark/.test(f)).slice(0, 8);
  return {
    source, type, bundle, kind, message, code, reason, failed_dependency, frames: frames.slice(0, 15), app_frames: appFrames,
    source_map_missing: /Cannot get SourceMap|sourcemap.*(not|missing)/i.test(primary),
  };
}

/* ------------------------------ pattern library ------------------------------ */

interface Pattern { kind: string; pattern: string; literals: string[][]; conclusion: string; fix: string; source: string }
let patterns: Pattern[] | undefined;
const typeFiles: Record<string, string> = {
  businesserror_patterns: "BusinessError", error_patterns: "Error", outofmemoryerror_patterns: "OutOfMemoryError",
  rangeerror_patterns: "RangeError", referenceerror_patterns: "ReferenceError", syntaxerror_patterns: "SyntaxError",
  typeerror_patterns: "TypeError", urierror_patterns: "URIError",
};

const RUNTIME_REFS = "knowledge/skills/hmos-runtime-fix-skill/references";

/** Load the reviewed markdown tables (hmos-runtime-fix-skill references) once. */
function loadPatterns(): Pattern[] {
  if (patterns) return patterns;
  patterns = [];
  const dir = path.join(assetRoot, RUNTIME_REFS);
  for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const name = file.replace(/\.md$/, "");
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const fault = name === "fault-mode-library";
    if (!fault && !typeFiles[name]) continue;
    const heading = fault ? "## 三级根因库" : "## Pattern Matrix";
    const section = text.split(heading)[1]?.split(/\n## /)[0] ?? "";
    for (const line of section.split("\n").slice(3)) {
      if (!line.trim().startsWith("|")) continue;
      const cells = line.trim().slice(1, -1).split("|").map((c) => c.trim());
      if (cells.length < (fault ? 5 : 3)) continue;
      const raw = cells[fault ? 2 : 0]!;
      const kind = fault ? /`(\w+)`/.exec(cells[1]!)?.[1] ?? "Error" : typeFiles[name]!;
      // "A + B / C" => [[A,B],[C]] ; placeholders like <name> split a template into literal parts.
      const literals = raw.split(/\s\/\s/).map((group) =>
        [...group.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1]!.split(/<[a-z-]+>/).map((s) => s.trim()).filter(Boolean)),
      ).filter((g) => g.length);
      patterns.push({ kind, pattern: raw, literals, conclusion: cells[fault ? 3 : 1]!, fix: cells[fault ? 4 : 2]!, source: `${RUNTIME_REFS}/${file}` });
    }
  }
  return patterns;
}

function matchPatterns(signature: Pick<CrashSignature, "kind" | "message" | "code">) {
  const message = (signature.message ?? "").toLowerCase();
  return loadPatterns()
    .filter((p) => p.kind === signature.kind || (p.kind === "Error" && !typeFiles[`${(signature.kind ?? "").toLowerCase()}_patterns`]))
    .filter((p) => p.literals.some((group) => group.every((lit) => {
      if (lit === "undefined/null") return /undefined|null/.test(message);
      if (/^\d+$/.test(lit)) return signature.code === lit || new RegExp(`(^|\\D)${lit}(\\D|$)`).test(message);
      return message.includes(lit.toLowerCase());
    })))
    .slice(0, 5)
    .map(({ literals: _l, ...p }) => p);
}

/* ------------------------------ entry points ------------------------------ */

async function readLocalFaultlog(file: string, signal: AbortSignal, fromDirectory = false) {
  invariant(path.isAbsolute(file), "INVALID_INPUT", "file must be an absolute path");
  const limit = 4_000_000;
  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fromDirectory ? fs.constants.O_NOFOLLOW : 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ToolError("NOT_FOUND", "Fault log file not found", { file });
    throw new ToolError("INVALID_INPUT", `Cannot open fault log file: ${(error as Error).message}`, { file });
  }
  try {
    const stat = await handle.stat();
    invariant(stat.isFile(), "INVALID_INPUT", "file must be a regular file");
    invariant(stat.size <= limit, "INVALID_INPUT", "Fault log file exceeds 4 MB");
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    invariant(length <= limit, "INVALID_INPUT", "Fault log file exceeds 4 MB");
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length)); }
    catch { throw new ToolError("INVALID_INPUT", "Fault log file must contain valid UTF-8"); }
    invariant(text.trim(), "INVALID_INPUT", "Fault log file is empty");
    return { source: path.basename(file), text };
  } finally { await handle.close(); }
}

async function localFaultlogs(directory: string, filters: { name?: string; latest?: number }, signal: AbortSignal) {
  invariant(path.isAbsolute(directory), "INVALID_INPUT", "directory must be an absolute path");
  const root = fs.statSync(directory, { throwIfNoEntry: false });
  invariant(root, "NOT_FOUND", "Fault log directory not found", { directory });
  invariant(root.isDirectory(), "INVALID_INPUT", "directory must refer to a directory");
  const names: string[] = [];
  let visited = 0;
  for await (const entry of await fs.promises.opendir(directory)) {
    signal.throwIfAborted();
    invariant(++visited <= 5000, "INVALID_INPUT", "Fault log directory exceeds 5000 entries", { directory }, "Pass file for an individual report");
    if (entry.isFile() && (filters.name !== undefined ? entry.name === filters.name : /^(?:jscrash|cppcrash|appfreeze|sysfreeze)-[\w.-]+$/.test(entry.name))) names.push(entry.name);
  }
  invariant(names.length, "NOT_FOUND", "No matching fault log files in the directory", { directory, name: filters.name });
  names.sort((a, b) => order(b) - order(a) || b.localeCompare(a));
  const reports = [];
  for (const name of names.slice(0, filters.latest ?? 1)) reports.push(await readLocalFaultlog(path.join(directory, name), signal, true));
  return reports;
}

function sourceLocation(match?: ResolvedRef) {
  if (!match || !match.snippet.some(s => s.startsWith(">")) || match.mapping_note && !match.mapped_from)
    return { status: "unresolved" };
  return { status: match.stale ? "stale" : match.mapped_from ? "mapped" : "source",
    file: match.file, line: match.line, column: match.column, note: match.stale ?? match.mapping_note };
}

export async function diagnoseStack({ file, limit = 10, artifact_id: artifactId, project }:
  { file?: string; limit?: number; artifact_id?: string; project?: string }, signal: AbortSignal) {
  const stored = artifactId ? await lookupArtifact(artifactId) : undefined;
  invariant(!stored || ["text/plain", "application/json"].includes(stored.mime), "INVALID_INPUT", "Expected a text or JSON sample artifact");
  const { source, text } = await readLocalFaultlog(stored?.file ?? file!, signal);
  const retain = async () => artifactId ?? (await saveArtifact(text)).artifact_id;
  const model = project ? await projectModel(project) : undefined;
  const positions = (raw: string) => {
    if (!model) return {};
    return { location: sourceLocation(locate(raw, model, 1)[0]) };
  };
  if (text.trimStart().startsWith("{")) {
    const { arkProfile } = await import("./ark-profile.js");
    const result = arkProfile(text, limit, signal);
    const hotspots = result.hotspots.map(hit => ({ ...hit,
      ...positions(`${hit.file}:${hit.line}${hit.column >= 0 ? ":" + hit.column : ""}`) }));
    return { source, ...result, hotspots, report_artifact: await retain() };
  }
  const snapshots = new Map<string, { thread: string; timestamp: string; frames: string[] }>();
  const cpu: Record<string, number> = {};
  let thread: string | undefined;
  let snapshot: { frames: string[] } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    signal.throwIfAborted();
    const line = raw.trim();
    const usage = /^cpu(\d+) Usage (\d+(?:\.\d+)?)%$/.exec(line);
    if (usage && Number(usage[2]) <= 100) cpu[usage[1]!] = Number(usage[2]);
    const section = /^#ThreadInfos\s+Tid:\s*(\d+)\b/.exec(line);
    if (section) { thread = section[1]; snapshot = undefined; continue; }
    if (line.startsWith("SubmitterStacktrace")) { thread = undefined; snapshot = undefined; continue; }
    if (!thread) continue;
    const stamp = /^(?:Timestamp|SnapshotTime):\s*(.+)$/.exec(line)?.[1];
    if (stamp !== undefined) {
      snapshot = undefined;
      if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(stamp)) continue;
      const value = { thread, timestamp: stamp, frames: [] };
      snapshots.set(`${thread}:${stamp}`, value);
      snapshot = value;
      continue;
    }
    if (!snapshot) continue;
    const native = /^#\d+\s+pc\s+[0-9a-f]+\s+(.+)$/i.exec(line)?.[1];
    const frame = native?.replace(/\([0-9a-f]{16,}\)\s*$/i, "").trim() ?? (/^at\s+.+:\d+:\d+\)?$/.test(line) ? line : undefined);
    if (frame && !/^\/(?:system|vendor|prod(?:uct)?)\//.test(frame) && !/\/foundation\/arkui|libarkweb_engine\.so|\[shmm\]|\banonymous\b/.test(frame)) snapshot.frames.push(frame);
  }
  invariant(snapshots.size, "INVALID_INPUT", "No timestamped thread snapshots found in the sample stack file", undefined,
    "Use a sample stack with #ThreadInfos and Timestamp, or a completed hidebug JS CPU profile JSON. For a single crash report use diagnose.crash.");
  const groups = new Map<string, { parent: string; count: number; examples: { thread: string; timestamp: string; calls: string[] }[] }>();
  for (const { thread, timestamp, frames } of snapshots.values()) {
    const parent = frames.at(-1);
    if (!parent) continue;
    const group = groups.get(parent) ?? { parent, count: 0, examples: [] };
    group.count++;
    if (group.examples.length < 3) group.examples.push({ thread, timestamp, calls: frames.slice(-24).reverse() });
    groups.set(parent, group);
  }
  const metric = (name: string) => {
    const value = new RegExp(`^${name}:[ \\t]+(\\d+)[ \\t]+ms\\b`, "m").exec(text)?.[1];
    return value !== undefined ? Number(value) : null;
  };
  return { source, snapshot_count: snapshots.size, duration_ms: metric("StaticsDuration"), cpu_time_ms: metric("CpuTime"), cpu_usage_percent: cpu,
    hotspot_count: groups.size, hotspots: [...groups.values()].sort((a, b) => b.count - a.count || a.parent.localeCompare(b.parent))
      .slice(0, limit).map(hit => ({ ...hit, ...positions(hit.parent) })),
    report_artifact: await retain() };
}

export async function symbolize(file: string, buildId: string, addresses: string[], signal: AbortSignal) {
  invariant(path.isAbsolute(file), "INVALID_INPUT", "file must be the absolute ELF object path");
  invariant(/^(?:[0-9a-f]{2}){8,64}$/i.test(buildId), "INVALID_INPUT", "build_id must be the hexadecimal ELF Build ID from the fault report");
  invariant(addresses.every((pc) => /^(?:0x)?[0-9a-f]{1,16}$/i.test(pc)), "INVALID_INPUT", "pc must contain hexadecimal image-relative offsets");
  const offsets = addresses.map((pc) => BigInt("0x" + pc.replace(/^0x/i, "")).toString(16)).map((pc) => `0x${pc}`);
  const identity = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
  invariant(identity, "NOT_FOUND", "Native ELF object not found", { file });
  invariant(identity.isFile(), "INVALID_INPUT", "file must be a regular ELF object");
  const { run } = await import("../core/proc.js");
  const { toolCommand } = await import("../core/toolchain.js");
  const notes = await run(toolCommand("llvmReadelf", ["--notes", file]), { signal, timeoutMs: 8000 });
  const ids = [...notes.stdout.matchAll(/^\s*Build ID:\s*([0-9a-f]+)\s*$/gim)].map((m) => m[1]!.toLowerCase());
  invariant(!notes.truncated && ids.length === 1, "EVIDENCE_MISSING", "ELF object did not report a unique Build ID");
  invariant(ids[0] === buildId.toLowerCase(), "CONFLICT", "The ELF object Build ID differs from the fault report", { expected: buildId, actual: ids[0] });
  const result = await run(toolCommand("llvmSymbolizer", ["--no-debuginfod", "--relative-address", "--output-style=JSON", `--obj=${file}`, ...offsets]), { signal, timeoutMs: 15000 });
  const after = fs.statSync(file, { throwIfNoEntry: false, bigint: true });
  invariant(after && after.dev === identity.dev && after.ino === identity.ino && after.size === identity.size && after.ctimeNs === identity.ctimeNs && after.mtimeNs === identity.mtimeNs,
    "CONFLICT", "ELF object changed during symbolication");
  invariant(!result.truncated, "EVIDENCE_MISSING", "Native symbolicator output was truncated");
  type Symbol = { FunctionName?: string; FileName?: string; Line?: number; Column?: number };
  let rows: { Address?: string; Symbol?: Symbol[] }[];
  try { rows = JSON.parse(result.stdout); } catch { throw new ToolError("DEVICE_OUTPUT_INVALID", "LLVM symbolicator returned invalid JSON"); }
  invariant(Array.isArray(rows) && rows.length === offsets.length && rows.every((row, i) => row?.Address?.toLowerCase() === offsets[i] && Array.isArray(row.Symbol)),
    "EVIDENCE_MISSING", "LLVM symbolicator did not report a result for every requested offset");
  const frames = rows.map((row, i) => {
    const symbols = row.Symbol!.map((s) => ({ function: s.FunctionName && s.FunctionName !== "??" ? s.FunctionName : null,
      file: s.FileName && s.FileName !== "??" ? s.FileName : null, line: s.Line || null, column: s.Column || null }))
      .filter((s) => s.function || s.line && s.file);
    return { pc: offsets[i], status: symbols.some((s) => s.line && s.file) ? "source" : symbols.length ? "symbol" : "unresolved", symbols };
  });
  return { file, build_id: ids[0], frames };
}

interface CrashInput {
  target?: string; bundle?: string; log?: string; file?: string; directory?: string; hilog?: boolean; report?: boolean;
  name?: string; latest?: number; since_minutes?: number; project?: string; strict?: boolean; artifact_id?: string;
}

/** Read epoch and local time from one instant. A local faultlog stamp is not UTC. */
async function faultClock(target: string, signal: AbortSignal) {
  const { shell } = await import("./device.js");
  const r = await shell(target, ["date +%s%3N_%Y%m%d%H%M%S%3N"], signal, 5000);
  const stamp = /^(\d{13})_(\d{17})$/.exec(r.stdout.trim());
  invariant(r.code === 0 && !r.truncated && !r.stderr.trim() && stamp && validLocal(stamp[2]!),
    "EVIDENCE_MISSING", "A complete device clock reading is required for faultlog timing");
  const now = Number(stamp[1]), offset = localMs(stamp[2]!) - now;
  invariant(Math.abs(offset) <= 14 * 3600000 && offset % 60000 === 0, "EVIDENCE_MISSING", "Inconsistent device clock");
  return { now, offset };
}

async function faultTimes(target: string, files: string[], signal: AbortSignal, needClock = false) {
  const stamps = files.map(file => ({ file, stamp: faultTime(file) }));
  const mixed = stamps.some(r => r.stamp?.local) && stamps.some(r => r.stamp && !r.stamp.local);
  const clock = needClock || mixed ? await faultClock(target, signal) : undefined;
  return { clock, rows: stamps.map(({ file, stamp }) => ({
    file, at: stamp && stamp.ms - (stamp.local ? clock?.offset ?? 0 : 0),
  })) };
}

const maxInventory = 4096;
interface FaultScan {
  kind: "faultlog_scan"; target: string; bundle?: string; source: string; now: number; offset: number; ids: string[];
}

async function readScan(id: string, target: string, bundle: string): Promise<FaultScan> {
  const row = await lookupArtifact(id);
  invariant(row.mime === "application/json" && row.bytes <= 512 * 1024 && fs.statSync(row.file).size === row.bytes,
    "INVALID_INPUT", "Use scan.artifact_id from a strict faultlog scan");
  let scan: FaultScan;
  const raw = await fs.promises.readFile(row.file, "utf8");
  try { scan = JSON.parse(raw); } catch { throw new ToolError("INVALID_INPUT", "Malformed faultlog scan artifact"); }
  invariant(scan?.kind === "faultlog_scan" && Number.isSafeInteger(scan.now) && scan.now > 0 && Number.isSafeInteger(scan.offset) &&
    Array.isArray(scan.ids) && scan.ids.length <= maxInventory && scan.ids.every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)),
    "INVALID_INPUT", "Use scan.artifact_id from a strict faultlog scan");
  invariant(scan.target === target && scan.bundle === bundle, "CONFLICT", "Faultlog scans must use the same exact connection and bundle");
  return scan;
}

async function deviceReports(input: CrashInput, target: string, signal: AbortSignal) {
  const { bundle, artifact_id, strict, since_minutes, name } = input;
  invariant(bundle === undefined || /^[\w][\w.]*$/.test(bundle), "INVALID_INPUT", "Invalid bundle name");
  const previous = artifact_id ? await readScan(artifact_id, target, bundle!) : undefined;
  const inventory = strict ? await (await import("./device.js")).faultlogInventory(target, signal) : undefined;
  const all = inventory?.names ?? (name ? [name] : await faultlogNames(target, signal));
  const candidates = bundle ? all.filter(n => /^(?:jscrash|cppcrash|appfreeze|sysfreeze)-([^-]+)(?:-|$)/.exec(n)?.[1] === bundle) : all;
  if (name) invariant(candidates.includes(name), "NOT_FOUND", "The exact report is missing from the requested app inventory", { name });
  invariant(!inventory || candidates.length <= maxInventory, "EVIDENCE_MISSING", "Faultlog inventory exceeds the scan limit", { max: maxInventory });
  const { clock, rows: timed } = await faultTimes(target, candidates, signal, !!strict || !!since_minutes);
  if (previous) {
    invariant(previous.source === inventory?.source && previous.offset === clock?.offset, "CONFLICT",
      "Faultlog source or device timezone changed. Start a new baseline.");
    invariant(clock.now > previous.now, "EVIDENCE_MISSING", "The device clock did not advance since the baseline");
  }
  const from_ms = previous?.now ?? (since_minutes ? clock!.now - since_minutes * 60000 : undefined);
  const seen = new Set(previous?.ids);
  const rows = timed.map(({ file, at }) => {
    invariant(!inventory || at !== undefined && at <= clock!.now, "EVIDENCE_MISSING",
      "An inventory timestamp is invalid or later than the device clock", { file });
    const id = inventory ? hash("sha256", file) : "";
    const known = seen.delete(id);
    invariant(!previous || known || at! > previous.now, "EVIDENCE_MISSING",
      "A newly listed report predates or overlaps the baseline. Inspect the delayed report before retesting.", { file });
    return { file, at, id, known };
  });
  invariant(!seen.size, "EVIDENCE_MISSING", "Older faultlogs disappeared. Retention is incomplete; inspect the device before retesting.", { missing: seen.size });
  const matches = rows.filter(r => !r.known && (!name || r.file === name) &&
    (from_ms === undefined || r.at !== undefined && r.at >= from_ms && r.at <= clock!.now))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.file.localeCompare(a.file));
  const names = matches.slice(0, Math.min(input.latest ?? 1, 5)).map(r => r.file);
  if (!inventory || !clock) return { names };
  // Persist only the bounded membership set, never the raw inventory, log body or another bundle's reports.
  const snapshot: FaultScan = { kind: "faultlog_scan", target, bundle, source: inventory.source, ...clock, ids: rows.map(r => r.id) };
  const saved = await saveArtifact(JSON.stringify(snapshot), "application/json");
  return { names, scan: { target, bundle, source: inventory.source, since_minutes, from_ms, to_ms: clock.now,
    artifact_id: saved.artifact_id, scan_artifact: saved.artifact_id, baseline_id: artifact_id,
    inventory_count: rows.length, inventory_complete: true, matched: matches.length, reported: names.length,
    reports_complete: matches.length === names.length,
    ...(matches.length > names.length && { report_limit: "latest=1..5 selects recent reports. Omit limit. Only returned reports were analyzed." }),
    scope: "Readable crash/freeze filenames on this connection. Delayed reports may appear later. Reproduce the same path and assert its expected result separately.",
    ...(bundle && { recheck: { tool: "diagnose", action: "crash", target, bundle, strict: true,
      artifact_id: saved.artifact_id, ...(input.project && { project: input.project }), ...(input.latest && { latest: input.latest }) } }) } };
}

export async function diagnoseCrash(input: CrashInput, target: string | undefined, signal: AbortSignal) {
  const project = input.project ? await projectModel(input.project) : undefined;
  const reports: { source?: string; text: string }[] = [];
  let scan: Awaited<ReturnType<typeof deviceReports>>["scan"];
  const retest = target && input.bundle && !input.strict ? {
    before_retest: { tool: "diagnose", action: "crash", target, bundle: input.bundle, strict: true,
      ...(input.project && { project: input.project }) },
    hint: "For regression, run before_retest now. Keep scan.artifact_id for scan.recheck after the same path. report_artifact identifies a single log.",
  } : undefined;
  if (input.directory !== undefined) reports.push(...await localFaultlogs(input.directory, input, signal));
  else if (input.file !== undefined) reports.push(await readLocalFaultlog(input.file, signal));
  else if (input.log) reports.push({ text: input.log });
  else {
    invariant(target, "DEVICE_UNAVAILABLE", "A device is required to read crash logs, or pass log text");
    const listing = await deviceReports(input, target, signal);
    const { names } = listing;
    scan = listing.scan;
    if (!names.length && scan) return { reports: [], scan };
    invariant(names.length, "NOT_FOUND", input.since_minutes ? `No crash/freeze reports in the last ${input.since_minutes} minutes` : "No crash/freeze reports found on the device",
      { bundle: input.bundle, ...retest }, retest?.hint ?? "Reproduce the crash, then call again or pass log text from hilog");
    for (const name of names) reports.push({ source: name, text: await readFaultlog(target, name, signal) });
  }
  const results = [];
  for (const report of reports) {
    const signature = parseCrash(report.text, report.source);
    // Never attach a nearby app's frames or historical HiLog to the selected project's source.
    const reported = signature.bundle?.split(":")[0];
    const identified = reported?.includes(".") ? reported : undefined;
    invariant(!target || !input.bundle || !identified || input.bundle === identified, "EVIDENCE_MISSING",
      "Faultlog contents identify a different app", { requested: input.bundle, reported: identified, name: report.source });
    const artifact = await saveArtifact(report.text);
    const section = input.hilog ? /^HiLog:[ \t]*\r?$\n([\s\S]*)/m.exec(report.text)?.[1]?.trim() : undefined;
    const hilog = section ? await saveArtifact(section) : undefined;
    const bundle = input.bundle ?? identified;
    const mismatch = project?.bundleName && bundle && project.bundleName !== bundle;
    const primary = signature.frames.join("\n") || report.text.split(/^\s*(?:HiLog:|Other thread info:|Tid:\s*\d+)/m, 1)[0]!;
    const source = project && !mismatch ? locate(primary, project) : [];
    const location = mismatch ? { status: "project_mismatch", expected: project?.bundleName, reported: bundle }
      : project ? sourceLocation(source[0]) : undefined;
    const stamp = report.source && faultTime(report.source);
    results.push({
      ...signature, faultlog: report.source,
      ...(stamp && { fault_time: stamp.local ? { local: report.source?.split("-").at(-1)?.replace(/\.log$/, "") } : { epoch_ms: stamp.ms } }),
      ...(location && { location }),
      ...(source.length ? { source } : {}),
      candidates: signature.type === "jscrash" || signature.kind ? matchPatterns(signature) : [],
      report_artifact: artifact.artifact_id,
      ...(input.hilog ? { hilog: hilog ? { status: "extracted", hilog_artifact: hilog.artifact_id } : { status: "absent" } } : {}),
      guidance: guidance(signature, location?.status),
    });
  }
  const result = { ...retest, reports: results, scan };
  if (!input.report) return result;
  const asText = (value: unknown) => JSON.stringify(value, null, 2).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const sections = results.map(({ candidates, guidance, ...facts }, i) => `<section><h2>Fault log ${i + 1}</h2>
<h3>Observed and extracted evidence</h3><pre>${asText(facts)}</pre>
<h3>Candidate causes from the pattern library</h3><pre>${asText(candidates)}</pre>
<h3>Suggested checks</h3><pre>${asText(guidance)}</pre></section>`);
  const html = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>HarmonyOS fault analysis</title><h1>HarmonyOS fault analysis</h1>" + sections.join("\n") + "</html>";
  const artifact = await saveArtifact(html, "text/html");
  return { ...result, dfx_artifact: artifact.artifact_id };
}

/** An explicit project is part of the requested diagnosis. */
export async function projectModel(root: string) {
  const { inspectProject } = await import("./project.js");
  const project = inspectProject(root);
  return { ...sourceProject(project), bundleName: project.bundleName };
}

/** Compact crash summary for run/launch failures: what crashed, where in the project, likely causes. */
export async function crashSummary(target: string, bundle: string, names: string[], project: string | undefined, signal: AbortSignal) {
  try {
    invariant(names.length, "EVIDENCE_MISSING", "No newly observed faultlog");
    const { rows } = await faultTimes(target, names, signal);
    const latest = rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0]!;
    const result = await diagnoseCrash({ bundle, name: latest.file, project }, target, signal);
    const r = result.reports[0];
    if (!r) return undefined;
    const source = Array.isArray(r.source) ? r.source : undefined;
    return {
      type: r.type, kind: r.kind, message: r.message, code: r.code, faultlog: r.faultlog, failed_dependency: r.failed_dependency, app_frames: r.app_frames.slice(0, 5),
      location: r.location, fault_time: r.fault_time,
      regression: { baseline: { tool: "diagnose", action: "crash", target, bundle, strict: true, project },
        hint: "Before the repaired run, capture a baseline. Repeat the same launch and path, assert the expected UI, then use scan.recheck." },
      ...(source ? { source } : {}),
      candidates: r.candidates.slice(0, 3).map((c) => ({ conclusion: c.conclusion, fix: c.fix })),
      report_artifact: r.report_artifact,
    };
  } catch (error) {
    signal.throwIfAborted();
    return { diagnosis_error: errorResult(error) };
  }
}

/**
 * Report time from the faultlog name: either epoch ms (13 digits) or device-local
 * yyyymmddhhmmss[mmm] (14/17 digits). Local stamps are returned as pseudo-UTC ms of the
 * device's wall clock, so compare them only with the device's local "now".
 */
export function faultTime(name: string): { ms: number; local: boolean } | undefined {
  const m = /-(\d{13,17})(?:\.log)?$/.exec(name);
  if (!m) return undefined;
  const digits = m[1]!;
  if (digits.length === 13) return { ms: Number(digits), local: false };
  if (!validLocal(digits)) return undefined;
  return { ms: localMs(digits), local: true };
}
function validLocal(stamp: string) {
  return (stamp.length === 14 || stamp.length === 17) && new Date(localMs(stamp)).toISOString().replace(/\D/g, "").startsWith(stamp);
}
function localMs(stamp: string) {
  const n = (i: number, len: number) => Number(stamp.slice(i, i + len));
  return Date.UTC(n(0, 4), n(4, 2) - 1, n(6, 2), n(8, 2), n(10, 2), n(12, 2), stamp.length >= 17 ? n(14, 3) : 0);
}
function order(name: string) {
  return faultTime(name)?.ms ?? 0;
}

function guidance(s: CrashSignature, location?: string): string[] {
  const out: string[] = [];
  if (location === "project_mismatch") out.push("The selected source project belongs to another bundle. Use the matching project before inspecting lines.");
  else if (location === "stale" || location === "unresolved") out.push("The source line is unverified. Check the deployed build, matching source and map before editing.");
  else if (s.app_frames.length) out.push(`Open the top app frame first: ${s.app_frames[0]}`);
  if (s.source_map_missing) out.push("SourceMap unavailable: build a debug package to get .ets line numbers");
  if (s.type === "appfreeze") out.push("Main thread was blocked: look for sync I/O, heavy loops or deadlocks in lifecycle/UI callbacks");
  if (s.failed_dependency) out.push(`Shared HSP ${s.failed_dependency.stage} failed for ${s.failed_dependency.bundle}/${s.failed_dependency.module}. Check the provider on this system image and the app's dependency declarations.`);
  else if (s.type === "cppcrash") out.push("Native crash: check N-API handle scopes, null pointers and thread safety in the listed frames");
  if (s.code) out.push(`Search the error code: knowledge action=search query="${s.code}"`);
  return out;
}

/** Build failures: map common ArkTS error codes/messages to knowledge hints. */
export function buildFailureHints(diagnostics: { code?: string; message: string }[]) {
  const hints = new Map<string, string>();
  for (const d of diagnostics) {
    const m = d.message;
    if (/arkts-no-any-unknown|any.*unknown/i.test(m)) hints.set("any", "ArkTS forbids any/unknown: declare explicit types (knowledge: errors/any_type_errors)");
    if (/object literal|arkts-no-untyped-obj-literals/i.test(m)) hints.set("literal", "Object literals need a declared class/interface type (knowledge: errors/object_literal_type_errors)");
    if (/spread|arkts-no-spread/i.test(m)) hints.set("spread", "Object spread is restricted in ArkTS (knowledge: errors/object_spread_errors)");
    if (/possibly (null|undefined)|strictNullChecks/i.test(m)) hints.set("null", "Handle null/undefined explicitly (knowledge: errors/possibly_null_errors)");
    // Device capability (LSP 28005 / 2307 with this text, 28057): the module exists; the target devices lack it.
    if (/system capabilities of devices .* do not include SystemCapability\.\w/i.test(m)) {
      const cap = /(SystemCapability(?:\.\w+)+)/.exec(m)![1];
      hints.set(`syscap:${cap}`, `Not a missing dependency: ${cap} is not available on this module's deviceTypes (module.json5). Use it only from a module whose deviceTypes support it, or add the capability in syscap.json and guard calls with canIUse('${cap}')`);
    } else if (/not supported on all devices|Use the canIUse condition/i.test(m)) {
      hints.set("canIUse", "API not available on every device in deviceTypes: wrap each call in if (canIUse('SystemCapability.…')) { … }, otherwise it crashes on devices without it. The capability is the @syscap of the API: code action=lsp op=hover on it");
    } else if (/Cannot find module|not found.*module|resolve/i.test(m)) hints.set("module", "Missing dependency or wrong import path: run project action=sync, check oh-package.json5");
    if (/compatibleSdkVersion|since API|requires API/i.test(m)) hints.set("api", "API not available at compatibleSdkVersion: raise compatible_api or guard with canIUse");
    if (/Invalid project path|00306003/i.test(m) && /path/i.test(m))
      hints.set("path", "hvigor rejects this project path (typically non-ASCII characters or spaces in a parent directory). Move or copy the project to an ASCII-only path and build there");
    if (/certificate has expired|11013002/i.test(m))
      hints.set("cert-expired", "The signing certificate in build-profile.json5 has expired (debug certificates are short-lived): renew it with sign action=auto force=true (needs auth provider=developer), or in DevEco Studio > Project Structure > Signing Configs");
    else if (/signingConfig|00303107|SignHap/i.test(m)) hints.set("sign", "Packaging needs signing: sign action=auto (debug, real devices) or configure signingConfigs; emulators accept unsigned builds only for entry HAPs built without signing steps");
    if (/Unknown resource name/i.test(m)) hints.set("res", "The $r('app.<type>.<name>') resource is not defined in any module's resources/base/element or media: add it or fix the name");
    if (/Cannot find module '([^']+)'/i.test(m) && !/SystemCapability/.test(m) && /oh-package|dependenc|@ohos\/|^[a-z]/i.test(/Cannot find module '([^']+)'/i.exec(m)![1]!))
      hints.set("module", "Missing dependency or wrong import path: add it to the module's oh-package.json5 and run project action=sync (builds also sync automatically when oh-package.json5 changed)");
    // Only codes the knowledge pack can match: 8-digit build codes and named rules (arkts-no-any-unknown).
    // LSP server codes (2307, 28005...) and upstream check rule ids are not indexed; search the message instead.
    if (d.code && (/^\d{8}$/.test(d.code) || /^arkts-[a-z-]+$/.test(d.code))) hints.set(`code:${d.code}`, `knowledge action=search query="${d.code}"`);
  }
  return [...hints.values()].slice(0, 8);
}
