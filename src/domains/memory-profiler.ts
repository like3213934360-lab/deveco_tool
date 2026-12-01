import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { artifactPath, commitArtifact } from "../core/artifacts.js";
import { config } from "../core/config.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { isFile } from "../core/files.js";
import { run } from "../core/proc.js";

export interface MemoryProfileOptions {
  kind: "trace" | "tshandle" | "jsleak";
  inputs: string[];
  category?: string;
  scope?: string;
  top_n?: number;
  parse_only?: boolean;
  format?: "json" | "html";
  mode?: string;
  leaklist?: string;
  so_dir?: string;
  sourcemap?: string;
  namecache?: string;
  baseline?: string;
}

export function memoryAnalyzerRuntime(): string | null {
  const cfg = config();
  const roots = [cfg.profiler_clt, cfg.clt, process.env.DEVECO_HOME, process.platform === "darwin" ? path.join(os.homedir(), "Library/Huawei/CommandLineTools") : undefined];
  const homes = [process.env.DEVECO_MEM_ANALYZER_HOME, ...roots.filter((v): v is string => !!v).map(v => path.join(v, "tool", "memanalyzer"))];
  const name = process.platform === "win32" ? "mem-analyzer.exe" : "mem-analyzer";
  const searched = homes.filter((v): v is string => !!v).map(v => path.resolve(v, name));
  return searched.find(isFile) ?? null;
}

function fileInput(file: string, name: string) {
  invariant(typeof file === "string" && path.isAbsolute(file) && isFile(file), "INVALID_INPUT", `${name} must be an absolute regular file`, { file });
}

function validate(o: MemoryProfileOptions) {
  const format = o.format ?? (o.parse_only ? "json" : "html");
  invariant(["trace", "tshandle", "jsleak"].includes(o.kind) && ["json", "html"].includes(format), "INVALID_INPUT", "Unknown memory analysis kind or report format");
  invariant(Array.isArray(o.inputs) && o.inputs.length <= 64 && (o.kind !== "jsleak" || o.inputs.length === 1), "INVALID_INPUT", "Use up to 64 inputs for trace/tshandle or exactly one for jsleak");
  invariant(o.top_n === undefined || (Number.isInteger(o.top_n) && o.top_n > 0 && o.top_n <= 2147483647), "INVALID_INPUT", "top_n must be a positive 32-bit integer");
  invariant(o.kind === "trace" || (o.category === undefined && o.scope === undefined), "INVALID_INPUT", "category and scope require trace");
  invariant(o.category === undefined || ["nativeheap", "mmap", "dma", "ashmem", "fd", "thread"].includes(o.category), "INVALID_INPUT", "Unknown trace category");
  invariant(o.scope === undefined || ["app-only", "system-only", "app-and-system", "mixed"].includes(o.scope), "INVALID_INPUT", "Unknown trace scope");
  invariant(o.kind === "jsleak" || (o.mode === undefined && o.baseline === undefined), "INVALID_INPUT", "mode and baseline require jsleak");
  invariant(o.mode === undefined || ["all", "property-tag", "pt", "top-chain", "tc"].includes(o.mode), "INVALID_INPUT", "Unknown jsleak mode");
  invariant(o.kind !== "jsleak" || (o.parse_only === undefined && o.so_dir === undefined), "INVALID_INPUT", "jsleak does not accept parse_only or so_dir");
  invariant(o.kind !== "tshandle" || o.leaklist === undefined, "INVALID_INPUT", "tshandle does not accept leaklist");
  invariant(o.kind !== "trace" || (o.sourcemap === undefined && o.namecache === undefined), "INVALID_INPUT", "ArkTS deobfuscation requires jsleak or tshandle");
  invariant(!o.parse_only || (format === "json" && o.scope === undefined), "INVALID_INPUT", "parse_only requires JSON and takes no analysis scope");
  invariant(o.baseline === undefined || (format === "html" && o.leaklist === undefined), "INVALID_INPUT", "Snapshot comparison requires HTML and takes no leaklist");
  if (o.baseline !== undefined) fileInput(o.baseline, "baseline");
  if (o.leaklist !== undefined) fileInput(o.leaklist, "leaklist");
  if (o.so_dir !== undefined) invariant(path.isAbsolute(o.so_dir) && fs.statSync(o.so_dir, { throwIfNoEntry: false })?.isDirectory(), "INVALID_INPUT", "so_dir must be an absolute symbol directory");
  for (const [file, index] of [[o.sourcemap, "sourceMaps.map"], [o.namecache, "nameCache.json"]] as const) {
    if (file !== undefined) fileInput(fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ? path.join(file, index) : file, index);
  }
  return format;
}

function nativeArgs(o: MemoryProfileOptions, input: string, format: string, out: string) {
  const args = [o.kind, input, "-f", format, "-d", out, "-n", String(o.top_n ?? (o.kind === "trace" ? 10 : 50))];
  if (o.parse_only) args.push("-p");
  if (o.kind === "trace") {
    args.push("-c", o.category ?? "nativeheap");
    if (!o.parse_only) args.push("-s", o.scope ?? "app-and-system");
  }
  if (o.kind === "jsleak") args.push("-m", o.mode === "pt" ? "property-tag" : o.mode === "tc" ? "top-chain" : o.mode ?? "all");
  for (const [flag, value] of [["-l", o.leaklist], ["-S", o.so_dir], ["--sourcemap", o.sourcemap], ["--namecache", o.namecache], ["-b", o.baseline]] as const) {
    if (value !== undefined) args.push(flag, value);
  }
  return args;
}

function sniff(input: string, kind: MemoryProfileOptions["kind"]) {
  fileInput(input, "input");
  const stem = path.parse(input).name;
  invariant(stem && stem !== "." && stem !== "..", "INVALID_INPUT", "Input basename must identify a report", { input });
  if (kind === "jsleak") return;
  const fd = fs.openSync(input, "r");
  try {
    const head = Buffer.alloc(8);
    const size = fs.readSync(fd, head, 0, head.length, 0);
    const magic = kind === "trace" ? "OHOSPROF" : "PK";
    invariant(size >= magic.length && head.toString("latin1", 0, magic.length) === magic, "INVALID_INPUT",
      kind === "trace" ? "Expected an OHOSPROF htrace capture" : "Expected a tshandle ZIP capture", { input });
  } finally { fs.closeSync(fd); }
}

function reportSize(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  invariant(stat && stat.isFile() && path.relative(path.toNamespacedPath(file), path.toNamespacedPath(fs.realpathSync.native(file))) === "" && stat.size > 0, "PROFILER_FAILED", "mem-analyzer did not produce a regular non-empty report", { name: path.basename(file) });
  invariant(stat.size <= config().max_artifact_mb * 1024 * 1024, "PROFILER_FAILED", "Report exceeds the configured artifact quota", { bytes: stat.size });
  return stat.size;
}

async function publish(file: string, mime: string, jobId?: string) {
  const dest = artifactPath(mime);
  try {
    await fs.promises.copyFile(file, dest.file, fs.constants.COPYFILE_EXCL);
    return { ...await commitArtifact(dest.id, dest.file, mime, jobId), file: dest.file };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") await fs.promises.rm(dest.file, { force: true });
    throw error;
  }
}

// Large native JSON reports can stall the MCP event loop. Check them in a cancellable, heap-limited child.
const checkJson = `
const fs = require("node:fs");
const [file, checkClasses] = process.argv.slice(1);
try {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const data = raw && Object.hasOwn(raw, "content") ? raw.content : raw;
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) process.exitCode = 2;
  else if (checkClasses && Array.isArray(data.arkTsClasses) && !data.arkTsClasses.length) process.stdout.write("no classes");
} catch (error) {
  process.exitCode = error instanceof SyntaxError ? 2 : 1;
}
`;

async function verifyReport(file: string, bytes: number, o: MemoryProfileOptions, format: string, signal: AbortSignal) {
  if (format === "json") {
    const classes = o.kind === "tshandle" && o.parse_only ? "check" : "";
    const result = await run({ file: process.execPath, args: ["--max-old-space-size=256", "-e", checkJson, file, classes], cwd: path.dirname(file) },
      { signal, timeoutMs: 120000, keepBytes: 2048, allowFailure: true });
    invariant(result.code === 0, "PROFILER_FAILED", result.code === 2 ? "mem-analyzer produced malformed or empty JSON" : "Could not validate native JSON with the available memory",
      { bytes, exit_code: result.code, signal: result.signal });
    if (result.stdout === "no classes") return "No ArkTS class associations were returned; check rawheap and address mapping in the ZIP.";
  } else {
    const fd = await fs.promises.open(file, "r");
    try {
      const length = Math.min(bytes, 8192), head = Buffer.alloc(length), tail = Buffer.alloc(length);
      await fd.read(head, 0, length, 0);
      await fd.read(tail, 0, length, bytes - length);
      invariant(/<(?:!doctype\s+html\b|html\b)/i.test(head.toString()) && /<\/html\s*>/i.test(tail.toString()), "PROFILER_FAILED", "mem-analyzer produced an incomplete HTML report");
    } finally { await fd.close(); }
  }
}

async function analyzeOne(binary: string, o: MemoryProfileOptions, input: string, format: string, work: string, signal: AbortSignal, jobId?: string) {
  sniff(input, o.kind);
  const stem = path.parse(input).name, out = path.join(work, "reports");
  const env = { ...process.env, TMPDIR: work, TEMP: work, TMP: work };
  const warnings = new Set<string>();
  let nativeEmpty = false, empty = false, otherError = false;
  const result = await run({ file: binary, args: nativeArgs(o, input, format, out), cwd: work, env }, {
    signal, timeoutMs: 600000, keepBytes: 16384, allowFailure: true,
    onLine: (line, stream) => {
      if (stream !== "stderr") return;
      const message = stripVTControlCharacters(line).trim();
      if (/^\[ERROR\] Error: (?:No records found in native_hook_statistic|Detail mode: no outstanding allocations)$/.test(message)) nativeEmpty = true;
      else if (message === "No records found" || message === "Detail mode: no outstanding allocations") empty = true;
      else if (/\[\s*(?:ERROR|FATAL)\s*\]|^(?:error|fatal):/i.test(message)) otherError = true;
      if (o.kind === "jsleak" && /Failed to parse jsleaklist|Cannot open jsleaklist/.test(line)) warnings.add("Native analysis ran without the supplied leak definitions.");
      if (o.kind === "tshandle" && /No \.rawheap file found in ZIP|No js_map file/.test(line)) warnings.add("ArkTS class analysis lacks rawheap or address mapping.");
    },
  });
  const dir = path.join(out, stem);
  // The positional snapshot is target B. With -b A the binary names its report A-vs-B.html.
  const name = o.baseline ? `${path.parse(o.baseline).name}-vs-${stem}.html` : `${stem}.${format}`;
  const file = path.join(dir, name), diagnostics = result.stderr.trim();
  const hasReport = fs.existsSync(file);
  // The native analysis throws these two precise empty-category errors and exits 1 without writing a report.
  const emptyCategory = (result.code === 0 && (empty || nativeEmpty)) || (result.code === 1 && nativeEmpty);
  if (!hasReport && o.kind === "trace" && !o.parse_only && !otherError && emptyCategory) {
    return { input, records: 0, diagnostics };
  }
  invariant(result.code === 0 && hasReport, "PROFILER_FAILED", hasReport ? "mem-analyzer failed" : "mem-analyzer produced no report",
    { input, exit_code: result.code, diagnostics, stdout: result.stdout });
  const bytes = reportSize(file);
  const note = await verifyReport(file, bytes, o, format, signal);
  const aux = path.join(dir, "addr_anomaly.txt");
  const hasAux = o.kind === "tshandle" && format === "html" && fs.existsSync(aux);
  if (hasAux) reportSize(aux);
  signal.throwIfAborted();
  const report = await publish(file, format === "html" ? "text/html" : "application/json", jobId);
  const receipt = { input, report_artifact: report.artifact_id, report_file: report.file, bytes: report.bytes,
    ...(diagnostics || note || warnings.size ? { diagnostics: [diagnostics, note, ...warnings].filter(Boolean).join("\n") } : {}) };
  if (!hasAux) return receipt;
  try {
    const auxiliary = await publish(aux, "text/plain", jobId);
    return { ...receipt, auxiliary_artifacts: [{ name: "addr_anomaly.txt", artifact_id: auxiliary.artifact_id, bytes: auxiliary.bytes }] };
  } catch (error) {
    throw new ToolError("PROFILER_FAILED", "Could not retain the address anomaly report", { ...receipt, cause: errorResult(error) });
  }
}

export async function analyzeMemory(o: MemoryProfileOptions, signal: AbortSignal, jobId?: string) {
  signal.throwIfAborted();
  const format = validate(o);
  const results: (Awaited<ReturnType<typeof analyzeOne>> | { input: string; error: ReturnType<typeof errorResult> })[] = [];
  const output = { engine: "mem-analyzer", kind: o.kind, format, results };
  if (!o.inputs.length) return output;
  const binary = memoryAnalyzerRuntime();
  invariant(binary, "CAPABILITY_UNAVAILABLE", "Official CLT mem-analyzer is unavailable", undefined,
    "Configure profiler_clt or set DEVECO_MEM_ANALYZER_HOME to the installation containing mem-analyzer, config and third_party");
  const root = fs.realpathSync.native(os.tmpdir());
  for (const input of o.inputs) {
    if (signal.aborted) throw new ToolError("CANCELLED", "Memory analysis cancelled", { results }, undefined, true);
    const work = fs.mkdtempSync(path.join(root, "deveco-mem-"));
    try { results.push(await analyzeOne(binary, o, input, format, work, signal, jobId)); }
    catch (error) {
      if (signal.aborted) throw new ToolError("CANCELLED", "Memory analysis cancelled", { results }, undefined, true);
      results.push({ input, error: errorResult(error) });
    } finally { await fs.promises.rm(work, { recursive: true, force: true }); }
  }
  if (signal.aborted) throw new ToolError("CANCELLED", "Memory analysis cancelled", { results }, undefined, true);
  const failed = results.find(r => "error" in r);
  if (failed) throw new ToolError(failed.error.code, failed.error.message, { ...failed.error.details, ...output }, failed.error.hint, failed.error.retryable);
  return output;
}
