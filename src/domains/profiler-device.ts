import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { invariant, ToolError } from "../core/errors.js";
import { run } from "../core/proc.js";
import { toolCommand } from "../core/toolchain.js";
import { cleanupDevice } from "./device-resources.js";
import { launch, pidOf, recvFile, sendFile, shell } from "./device.js";

const HITRACE_CATS = ["ability", "app", "ace", "ark", "graphic", "window", "ffrt", "binder", "sched", "disk", "freq", "ohos"];

/** One read-only probe. Absence is a valid answer, incomplete transport output is not. */
export async function captureTools(target: string, tools: string[], signal: AbortSignal) {
  invariant(tools.length && tools.every(name => /^[a-zA-Z_][\w-]*$/.test(name)), "INVALID_INPUT", "Invalid capture tool name");
  const command = "for tool in " + tools.join(" ") + '; do command -v "$tool" >/dev/null; echo "$tool $?"; done';
  const result = await shell(target, [command], signal, 5000);
  signal.throwIfAborted();
  const lines = result.stdout.trim().split(/\r?\n/);
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && lines.length === tools.length
    && tools.every((name, i) => lines[i] === name + " 0" || lines[i] === name + " 1"),
    "DEVICE_OUTPUT_INVALID", "Incomplete device profiler capability probe", { output: (result.stdout + result.stderr).slice(-300) });
  return new Set(tools.filter((_, i) => lines[i]!.endsWith(" 0")));
}

/** A binary on PATH is not evidence that the kernel exposes the default event. */
export async function cpuCycles(target: string, signal: AbortSignal) {
  const result = await shell(target, ["hiperf", "list", "hw"], signal, 5000);
  signal.throwIfAborted();
  const text = result.stdout + "\n" + result.stderr;
  if (result.truncated || result.code !== 0) return "probe_failed";
  if (/^\s*event not support hw-cpu-cycles\s*$/im.test(text)) return "unsupported";
  if (/^Supported events for hardware:/im.test(text) && /^\s*hw-cpu-cycles\s*$/m.test(text)) return "listed";
  return "unrecognized";
}

export function recordingArgs(config: string, output: string, duration: number) {
  return ["hiprofiler_cmd", "-s", "-k", "-c", config, "-o", output, "-t", String(duration)];
}

export async function checkedCapture(target: string, args: string[], signal: AbortSignal, timeout = 10000) {
  const result = await shell(target, args, signal, timeout);
  signal.throwIfAborted();
  const output = result.stdout + "\n" + result.stderr;
  const invalidTrace = args[0] === "hitrace" && /\b(?:invalid|error|failed)\b/i.test(output);
  invariant(result.code === 0 && !result.truncated && !invalidTrace && !/permission (?:check failed|denied)|not found|no such file|not permitted|failed to|\[FAIL\]|error:/i.test(output),
    "PROFILER_FAILED", `Device capture command failed: ${args[0]}`, { exit_code: result.code, output: output.trim().slice(-500) },
    "Check the device developer permissions and debug signature. No security settings were changed.");
  return result.stdout.trim();
}

function traceConfig(remoteTrace: string) {
  return [
    "request_id: 1",
    "session_config {",
    "  buffers { pages: 32768 }",
    `  result_file: ${JSON.stringify(remoteTrace)}`,
    "}",
    "plugin_configs {",
    '  plugin_name: "ftrace-plugin"',
    "  sample_interval: 1000",
    "  config_data {",
    '    ftrace_events: "sched/sched_switch"',
    '    ftrace_events: "sched/sched_wakeup"',
    '    ftrace_events: "sched/sched_waking"',
    '    ftrace_events: "sched/sched_blocked_reason"',
    '    ftrace_events: "ftrace/print"',
    ...HITRACE_CATS.map((c) => `    hitrace_categories: ${JSON.stringify(c)}`),
    "    buffer_size_kb: 65536",
    "    flush_interval_ms: 1000",
    "    flush_threshold_kb: 4096",
    "    parse_ksyms: true",
    '    clock: "boot"',
    "  }",
    "}",
    "",
  ].join("\n");
}

interface Launch {
  bundle: string;
  ability: string;
  module?: string;
  seconds: number;
  debuggable: boolean;
  tools: Set<string>;
  tempDir: string;
}

export async function captureLaunch(target: string, options: Launch, caller: AbortSignal) {
  const started = performance.now();
  const { bundle, ability, seconds, tempDir, tools } = options;
  const useHp = tools.has("hiprofiler_cmd"), sampleCpu = options.debuggable && tools.has("hiperf");
  const prefix = "/data/local/tmp/deveco-prof-" + crypto.randomBytes(8).toString("hex");
  const config = prefix + ".cfg", trace = prefix + (useHp ? ".htrace" : ".trace"), perf = prefix + ".data";
  const files = [trace];
  const cancel = new AbortController();
  const signal = AbortSignal.any([caller, cancel.signal]);
  const recordings: Promise<void>[] = [];
  let failure: unknown, traceActive = false, launchedAt = 0;

  // The shared runner owns output bounds, process groups, cancellation and timer cleanup.
  const record = (args: string[], onOutput?: (tail: string) => void) => {
    const task = run(toolCommand("hdc", ["-t", target, "shell", ...args]), {
      signal, allowFailure: true, timeoutMs: (seconds + 20) * 1000, onOutput,
    }).then(result => {
      const output = result.stdout + "\n" + result.stderr;
      invariant(launchedAt && result.code === 0 && !result.truncated && !/\b(?:fail(?:ed)?|error)\b|permission denied/i.test(output),
        "PROFILER_FAILED", args[0] + (launchedAt ? " capture failed" : " exited before launch"),
        { exit_code: result.code, output: output.slice(-1000) });
    });
    task.catch(error => cancel.abort(error));
    recordings.push(task);
    return task;
  };
  try {
    if (useHp) {
      const localConfig = path.join(tempDir, "hiprofiler.cfg");
      fs.writeFileSync(localConfig, traceConfig(trace));
      files.push(config);
      await sendFile(target, localConfig, config, signal);
      const ready = Promise.withResolvers<void>();
      const timer = setTimeout(() => ready.reject(new ToolError("PROFILER_FAILED", "Timed out waiting for hiprofiler_cmd to begin tracing")), 15000);
      try {
        const done = record(recordingArgs(config, trace, seconds + 1), tail => {
          if (/\btracing(?:\s|\.{3})/i.test(tail)) ready.resolve();
        });
        await Promise.race([ready.promise, done]);
      } finally { clearTimeout(timer); }
      await delay(250, undefined, { signal });
    } else {
      await checkedCapture(target, ["hitrace", "-b", "65536", "--overwrite", "--trace_begin", ...HITRACE_CATS], signal, 15000);
      traceActive = true;
    }
    if (sampleCpu) {
      files.push(perf);
      record(["hiperf", "record", "--app", bundle, "-d", String(seconds), "-f", "1000", "-s", "fp", "--data-limit", "32M", "-o", perf]);
      await delay(150, undefined, { signal });
    }
    signal.throwIfAborted();
    launchedAt = Date.now();
    await launch(target, bundle, ability, options.module, signal);
    let pid: number | undefined;
    for (let i = 0; i < 15 && !pid; i++) {
      pid = await pidOf(target, bundle, signal);
      if (!pid) await delay(200, undefined, { signal });
    }
    invariant(pid, "EVIDENCE_MISSING", "App process was not observed after launch", { bundle });
    if (traceActive) {
      await delay(Math.max(0, seconds * 1000 - (Date.now() - launchedAt)), undefined, { signal });
      await checkedCapture(target, ["hitrace", "--trace_finish", "-o", trace], signal, 30000);
      traceActive = false;
    }
    await Promise.all(recordings);
    const recorded = performance.now();
    const localTrace = path.join(tempDir, useHp ? "launch.htrace" : "launch.ftrace");
    await recvFile(target, trace, localTrace, signal);
    const received = performance.now();
    const cpuReport = sampleCpu
      ? await checkedCapture(target, ["hiperf", "report", "-i", perf, "--sort", "dso,func", "--limit-percent", "0.5"], signal, 20000)
      : undefined;
    return { localTrace, cpuReport, pid, timings_ms: { capture: Math.round(recorded - started),
      transfer: Math.round(received - recorded), cpu_report: Math.round(performance.now() - received) } };
  } catch (error) {
    failure = cancel.signal.reason ?? error;
    throw failure;
  } finally {
    cancel.abort();
    await Promise.allSettled(recordings);
    await cleanupDevice(target, { trace: traceActive, files }, failure);
  }
}
