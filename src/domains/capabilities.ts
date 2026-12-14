import fs from "node:fs";
import path from "node:path";
import { inspectProject } from "./project.js";
import { toolchain, sdkInfo } from "../core/toolchain.js";
import { errorResult } from "../core/errors.js";
import { resourceStatus, coordinationDirectory } from "../core/coordination.js";
import { testingRuntime } from "./testing-runtime.js";

/** Preflight facts are separate from execution evidence and unsupported platform features. */
export async function capabilities(projectPath: string | undefined, targets: string[], target?: string, deviceApi?: number) {
  const matrix: Record<string, unknown>[] = [];
  const add = (action: string, status: "ready_for_attempt" | "blocked" | "unprobed" | "unsupported", reason: string, fix?: string) => matrix.push({ action, status, reason, fix, executed: false });
  let project, components;
  try { components = toolchain().components; } catch (e) { add("toolchain", "blocked", errorResult(e).message, "Configure DevEco Studio/CLT"); }
  try { if (projectPath) project = inspectProject(projectPath); } catch (e) { add("project", "blocked", errorResult(e).message); }
  const appanalyzer = components?.appanalyzer;
  add("runtime.appanalyzer", appanalyzer ? "unprobed" : "blocked", appanalyzer ? "CLT executable found" : "AppAnalyzer CLI was not found", "Set appanalyzer_clt to a Command Line Tools installation containing bin/appanalyzer");
  const { profilerRuntime } = await import("./profiler.js");
  let profiler: ReturnType<typeof profilerRuntime> = null;
  try {
    profiler = profilerRuntime();
    add("runtime.profiler", profiler ? "unprobed" : "blocked", profiler ? `Profiler engine available: ${profiler.engine}` : "No profiler in the selected tools",
      "Set profiler_clt to a CLT 26.1+ with profiler/lib/profiler-cli-*.jar or configure DevEco Studio");
  } catch (error) { add("runtime.profiler", "blocked", errorResult(error).message); }
  const memoryAnalyzer = (await import("./memory-profiler.js")).memoryAnalyzerRuntime();
  add("device.memory", memoryAnalyzer ? "unprobed" : "blocked", memoryAnalyzer ? "Native mem-analyzer found" : "CLT mem-analyzer was not found", "Set profiler_clt to a CLT containing tool/memanalyzer or set DEVECO_MEM_ANALYZER_HOME");
  let testing: ReturnType<typeof testingRuntime>;
  try {
    testing = testingRuntime();
    add("runtime.deveco_testing", testing ? "unprobed" : "blocked", testing ? `CLI and bundled Java found; capability manifest ${testing.manifest}` : "DevEco Testing CLI and its bundled Java were not found", "Set DEVECO_TESTING_HOME to a DevEco Testing CLI installation");
  } catch (e) { add("runtime.deveco_testing", "blocked", errorResult(e).message); }
  add("project.verify", project ? "ready_for_attempt" : "blocked", "Local checks by default. A custom plan defines required evidence", "Pass project, optionally plan and output");
  for (const [kind, directory] of [["local", "test"], ["instrument", "ohosTest"]]) {
    const sources = project?.modules.some((m) => fs.existsSync(path.join(m.root, `src/${directory}`)));
    const ready = !!components?.hvigor && sources && project?.product === "default" && (kind === "local" ? process.platform !== "linux" : target ? targets.includes(target) : targets.length === 1);
    add(`project.test:${kind}`, ready ? "ready_for_attempt" : "blocked", kind === "local" ? "SDK default product and test sources; macOS/Windows previewer" : "SDK default product, ohosTest sources, selected device via a job-scoped HDC channel; erases app data", kind === "instrument" ? "Use a dedicated app, explicit allow_data_reset=true and target; other devices may remain connected" : "Supply src/test on a supported SDK host");
  }
  add("project.test:instrument_check", components?.hvigor && project?.product === "default" && project.modules.some(m => fs.existsSync(path.join(m.root, "src/ohosTest"))) ? "ready_for_attempt" : "blocked",
    "Build and verify both signed packages offline. No device installation or test execution.");
  add("device.capabilities", (target ? targets.includes(target) : targets.length === 1) ? "ready_for_attempt" : "blocked", "Probe selected device binaries, CPU events and display measurements without gestures.");
  add("device.selection", (target ? targets.includes(target) : targets.length === 1) ? "ready_for_attempt" : "blocked", `${targets.length} targets connected`, "Pass exact target when multiple devices are connected");
  for (const action of ["device.app", "device.file", "device.clipboard", "device.font", "device.screen", "device.system", "device.databases", "device.fixture", "device.scenario:permissions", "device.scenario:clear_data", "device.trace", "ui.perf"]) add(action, "unprobed", "Availability depends on selected device, debug package, privileges and returned evidence; never inferred from device presence");
  add("project.preview", components?.previewer && components.hvigor && project ? "ready_for_attempt" : "blocked",
    "Local ArkUI page with SDK Previewer, debug Stage module and installed project dependencies. No device.");
  add("project.entries", project ? "ready_for_attempt" : "blocked", "Manifest/form configuration inspection only; not a lifecycle or host-rendering verdict");
  add("ui.form:desktop", "unprobed", "Bounded desktop inventory, system card center, owned attachment/removal and explicit matrix; recognized host controls required", "Probe inventory/catalog on the selected unlocked device; unknown host structures and size controls are unsupported");
  add("ui.form:disposable", "unprobed", "Matrix emulator cases require an explicitly selected installed device_type/os_version image and a buildable project; only owned instances are removed", "List installed images; no image download or license acceptance is automatic");
  for (const host of ["lockscreen", "assistant"]) add(`ui.form:${host}`, "unsupported", "No verified adapter for this host; desktop evidence does not establish support");
  const selected = target ? targets.includes(target) : targets.length === 1;
  for (const [action, api, reason] of [
    ["ui.source", 26, "ui inspector may return debugLine source positions for a debug_line build. Check has_debug_line."],
    ["device.profile:snapshot", 24, "Capture a running app's raw heap with hidumper."],
    ["device.profile:allocation", 26, "Capture a running app's nativeheap with hiprofiler_cmd."],
  ] as const) {
    const blocked = !selected || deviceApi !== undefined && deviceApi < api;
    add(action, blocked ? "blocked" : "unprobed", reason, `Select a supported device (API ${api}+) and a running debug app.`);
  }
  add("code.map", project ? "ready_for_attempt" : "blocked", "Static project overview. Use code query or impact for source matches.", "Pass a valid project root");
  add("device.compare_perf", "unprobed", "Requires two comparable launch or scroll artifacts.");
  add("perf.source", "unsupported", "Composer FPS does not identify ArkTS calls", "device trace exports official raw events for analysis with matching debug metadata");
  add("scenario.http_mock", "unprobed", "Project-owned prepare/check/cleanup commands may expose test endpoints; no system proxy is installed", "Use reviewed verify commands with allow_commands=true");
  for (const action of ["form.standalone_host", "distributed.device_farm", "release.agc"]) add(action, "unsupported", "No implementation in this release");
  return { matrix, sdk: components ? sdkInfo() : undefined, analysis_runtimes: { appanalyzer: appanalyzer ?? null, profiler: profiler ?? null, memory_analyzer: memoryAnalyzer, deveco_testing: testing ?? null }, coordination: { directory: coordinationDirectory(), resources: await resourceStatus(), scope: "same host, participating server processes; older MCP versions and external tools do not honor these locks", stale_owner: "Inspect side effects, then job release_resource; no automatic stealing" } };
}

/** Probe only the selected target. Do not start a recording, clear history or send input. */
export async function deviceCapabilities(target: string, signal: AbortSignal) {
  const { captureTools, cpuCycles } = await import("./profiler-device.js");
  const { deviceSummary, shell } = await import("./device.js");
  const { parseComposerFps } = await import("./perf.js");
  const names = ["uitest", "hidumper", "SP_daemon", "hiperf", "hiprofiler_cmd", "hitrace", "sqlite3", "hilog", "uinput", "mediatool", "testhelper", "netcopilot", "power-shell"];
  const started = performance.now();
  const [device, tools] = await Promise.all([deviceSummary(target, signal), captureTools(target, names, signal)]);
  const probe = async (name: string, command: string[], parse: (text: string) => number | undefined) => {
    if (!tools.has(name)) return { status: "missing" };
    const result = await shell(target, command, signal, 10000);
    signal.throwIfAborted();
    if (result.code !== 0 || result.truncated || result.stderr.trim()) return { status: "probe_failed", exit_code: result.code };
    const value = parse(result.stdout);
    return value === undefined ? { status: "no_measurement" } : { status: "observed", value };
  };
  const [cpu, refresh, frames] = await Promise.all([
    tools.has("hiperf") ? cpuCycles(target, signal) : "missing",
    probe("SP_daemon", ["SP_daemon", "-N", "1", "-f"], text => Number(/\brefreshrate=(\d+)\b/.exec(text)?.[1]) || undefined),
    probe("hidumper", ["hidumper -s RenderService -a 'composer fps'"], text => parseComposerFps(text)?.length),
  ]);
  const profiler = (await import("./profiler.js")).profilerRuntime();
  const memory = (await import("./memory-profiler.js")).memoryAnalyzerRuntime();
  return { ...device, elapsed_ms: Math.round(performance.now() - started),
    binaries: Object.fromEntries(names.map(name => [name, tools.has(name)])),
    cpu_cycles: cpu, refresh_hz: refresh, composer_timestamps: frames,
    host: { profiler: profiler?.engine ?? null, memory_analyzer: !!memory },
    scope: "Presence and read probes only. No app, recording, write access, or gesture verified." };
}
