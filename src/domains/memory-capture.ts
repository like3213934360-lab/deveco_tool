import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { artifactPath, commitArtifact } from "../core/artifacts.js";
import { config } from "../core/config.js";
import { invariant } from "../core/errors.js";
import { pidOf, recvFile, sendFile, shell } from "./device.js";
import { memoryAnalyzerRuntime } from "./memory-profiler.js";

export type CaptureKind = "snapshot" | "allocation";
const HEAP_DIR = "/data/log/reliability/resource_leak/memory_leak";
const requirements = {
  snapshot: { api: 24, tool: "hidumper", extension: ".rawheap" },
  allocation: { api: 26, tool: "hiprofiler_cmd", extension: ".htrace" },
};

export function validateCapture(kind: CaptureKind, bundle?: string, seconds?: number) {
  invariant(bundle && /^[A-Za-z][A-Za-z0-9_.]{1,254}$/.test(bundle), "INVALID_INPUT", "A running app's bundle is required for memory capture");
  invariant(seconds === undefined || (kind === "allocation" && Number.isInteger(seconds) && seconds >= 2 && seconds <= 30),
    "INVALID_INPUT", "Only allocation accepts seconds (2..30)");
  return bundle;
}

export function heapFiles(listing: string) {
  const files = new Map<string, number>();
  for (const line of listing.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/), name = fields.at(-1)!;
    if (fields[0]?.startsWith("-") && /^hidumper-jsheap[-_.\w]+$/.test(name) && /^\d+$/.test(fields[4] ?? "")) files.set(name, Number(fields[4]));
  }
  return files;
}

async function checked(target: string, args: string[], signal: AbortSignal, timeout = 10000) {
  const result = await shell(target, args, signal, timeout);
  signal.throwIfAborted();
  const output = result.stdout + "\n" + result.stderr;
  invariant(result.code === 0 && !/permission (?:check failed|denied)|not found|no such file|not permitted|failed to|error:/i.test(output),
    "PROFILER_FAILED", `Device memory capture command failed: ${args[0]}`, { exit_code: result.code, output: output.trim().slice(-500) },
    "Check the device developer permissions and debug signature. No security settings were changed.");
  return result.stdout.trim();
}

async function snapshot(target: string, pid: number, signal: AbortSignal) {
  const list = async () => heapFiles(await checked(target, ["ls", "-l", HEAP_DIR], signal));
  const previous = await list();
  await checked(target, ["hidumper", "--mem-jsheap", String(pid), "-T", String(pid), "--raw"], signal, 60000);
  let candidate: [string, number] | undefined;
  for (let n = 0; n < 30; n++) {
    await delay(1000, undefined, { signal });
    const fresh = [...await list()].filter(([name]) => !previous.has(name));
    invariant(fresh.length <= 1, "EVIDENCE_MISSING", "Multiple fresh heap snapshots found. Cannot identify this capture");
    const next = fresh[0];
    if (next && next[1] > 0 && candidate?.[0] === next[0] && candidate[1] === next[1])
      return { remote: `${HEAP_DIR}/${next[0]}`, bytes: next[1] };
    candidate = next;
  }
  invariant(false, "EVIDENCE_MISSING", "No new stable heap snapshot appeared", undefined, "Check the running app and its debug signature");
}

// A bounded nativeheap session. Avoid the global stop command, which can stop another user's recording.
function nativeConfig(bundle: string) {
  return `request_id: 1
session_config { buffers { pages: 16384 } }
plugin_configs {
  plugin_name: "nativehook"
  sample_interval: 5000
  config_data {
    process_name: "${bundle}"
    startup_mode: false
    smb_pages: 16384
    max_stack_depth: 30
    sample_interval: 256
    fp_unwind: true
    blocked: true
    offline_symbolization: true
    malloc_disable: false
    js_stack_report: 1
    max_js_stack_depth: 10
  }
}\n`;
}

export async function captureMemory(target: string, kind: CaptureKind, bundle: string | undefined, seconds: number | undefined, signal: AbortSignal, jobId?: string) {
  bundle = validateCapture(kind, bundle, seconds);
  const { api, tool, extension } = requirements[kind];
  const version = Number(await checked(target, ["param", "get", "const.ohos.apiversion"], signal));
  invariant(Number.isInteger(version) && version >= api, "CAPABILITY_UNAVAILABLE", `${kind} requires HarmonyOS API ${api}+`,
    { device_api: version || null, required_api: api });
  const probe = await shell(target, ["which", tool], signal, 5000);
  signal.throwIfAborted();
  invariant(probe.code === 0 && probe.stdout.trim().endsWith("/" + tool), "CAPABILITY_UNAVAILABLE", `${tool} is unavailable on this device`);
  const pid = await pidOf(target, bundle, signal);
  invariant(pid, "NOT_FOUND", "Start the debuggable app before capturing memory", { bundle });
  const artifact = artifactPath("application/octet-stream");
  const local = artifact.file.replace(/\.bin$/, extension);
  const prefix = `/data/local/tmp/deveco-${artifact.id}`;
  const remoteCfg = prefix + ".config", remoteTrace = prefix + ".htrace";
  const duration = seconds ?? 10;
  const cleanup: string[] = [], cleanupWarnings: string[] = [];
  let committed = false;
  let temporary: string | undefined;
  try {
    let remote = remoteTrace, bytes: number;
    if (kind === "snapshot") {
      ({ remote, bytes } = await snapshot(target, pid, signal));
    } else {
      temporary = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-native-"));
      const cfg = path.join(temporary, "native.config");
      fs.writeFileSync(cfg, nativeConfig(bundle), { mode: 0o600 });
      cleanup.push(remoteCfg, remoteTrace);
      await sendFile(target, cfg, remoteCfg, signal);
      await checked(target, [tool, "-s", "-k", "-c", remoteCfg, "-o", remoteTrace, "-t", String(duration)], signal, duration * 1000 + 30000);
      bytes = Number(await checked(target, ["stat", "-c", "%s", remote], signal));
    }
    invariant(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= config().max_artifact_mb * 1024 * 1024,
      "EVIDENCE_MISSING", "Capture is missing, empty or over the artifact budget", { bytes });
    invariant(await pidOf(target, bundle, signal) === pid, "EVIDENCE_MISSING", "App process changed during memory capture");
    await recvFile(target, remote, local, signal);
    invariant(fs.statSync(local).size === bytes, "EVIDENCE_MISSING", "Capture size changed during transfer");
    if (kind === "allocation") {
      const fd = fs.openSync(local, "r"), magic = Buffer.alloc(8);
      try { fs.readSync(fd, magic); } finally { fs.closeSync(fd); }
      invariant(magic.toString() === "OHOSPROF", "EVIDENCE_MISSING", "Expected an OHOSPROF trace from nativehook");
    }
    signal.throwIfAborted();
    const saved = await commitArtifact(artifact.id, local, "application/octet-stream", jobId);
    committed = true;
    const analyzer = !!memoryAnalyzerRuntime();
    return {
      ...saved, target, bundle, pid, capture: kind, local, device_api: version, analyzer_available: analyzer,
      ...(kind === "allocation" ? { seconds: duration, category: "nativeheap" } : { device_snapshot: remote }),
      ...(!analyzer ? { hint: "Capture retained. Configure profiler_clt or DEVECO_MEM_ANALYZER_HOME for offline analysis." } : {}),
      next: { tool: "device", action: "memory", memory: { kind: kind === "snapshot" ? "jsleak" : "trace", inputs: [local] } },
      cleanup_warnings: cleanupWarnings,
    };
  } finally {
    if (!committed) fs.rmSync(local, { force: true });
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
    if (cleanup.length) {
      const result = await shell(target, ["rm", "-f", ...cleanup], AbortSignal.timeout(10000)).catch(() => undefined);
      if (!result || result.code !== 0 || /error|denied|failed/i.test(result.stdout + result.stderr)) cleanupWarnings.push(...cleanup);
    }
  }
}
