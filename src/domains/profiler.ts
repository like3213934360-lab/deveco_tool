import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { saveArtifact } from "../core/artifacts.js";
import { config } from "../core/config.js";
import { invariant, ToolError } from "../core/errors.js";
import { fileSha256, isFile } from "../core/files.js";
import { run } from "../core/proc.js";
import { toolchain, type Toolchain } from "../core/toolchain.js";
import { captureLaunch, captureTools, cpuCycles } from "./profiler-device.js";
import { setTimeout as delay } from "node:timers/promises";
import { forceStop, installedBundle, pidOf } from "./device.js";
import { memoryAnalyzerRuntime } from "./memory-profiler.js";
import { inspectProject, deviceAbility } from "./project.js";
import { locate, sourceProject, type SourceProject } from "./sourcemap.js";

const BRIDGE_TIMEOUT_MS = 600_000;
const MAX_LOCAL_TRACE_BYTES = 256 * 1024 * 1024;

type TraceStreamer = { engine: "trace_streamer"; binary: string; cwd: string };
type ProfilerRuntime =
  | { engine: "profiler_cli"; root: string; java: string; jar: string; cli_config?: string; streamer?: TraceStreamer }
  | TraceStreamer;

export interface ProfileOptions {
  project?: string;
  product?: string;
  bundle?: string;
  ability?: string;
  module?: string;
  cpu?: boolean;
  seconds?: number;
  limit?: number;
}

/** Resolve available tools once, before capture or offline analysis. */
export function profilerRuntime(tc?: Toolchain, mapSources = false): ProfilerRuntime | null {
  const cfg = config();
  if (!tc) {
    try { tc = toolchain(); }
    catch (error) {
      // An independently configured CLT can run without Studio. Never ignore a bad configured SDK.
      if (!(error instanceof ToolError && error.code === "TOOLCHAIN_MISSING") || cfg.studio || cfg.clt || process.env.DEVECO_HOME) throw error;
    }
  }
  const exe = (name: string) => process.platform === "win32" ? `${name}.exe` : name;
  const binary = tc && path.join(tc.kind === "studio" ? path.join(tc.content, "tools") : tc.root, "profiler", "dic_server", exe("trace_streamer"));
  const streamer: TraceStreamer | undefined = binary && isFile(binary) ? { engine: "trace_streamer", binary, cwd: path.dirname(binary) } : undefined;
  const cli = cfg.profiler_clt ?? (tc?.kind === "clt" ? tc.root :
    process.platform === "darwin" ? path.join(os.homedir(), "Library/Huawei/CommandLineTools") : undefined);
  if (!cli) return streamer ?? null;

  const root = path.resolve(cli), lib = path.join(root, "profiler", "lib");
  const jars = fs.statSync(lib, { throwIfNoEntry: false }) ? fs.readdirSync(lib)
    .filter(name => /^profiler-cli-.*\.jar$/i.test(name) && isFile(path.join(lib, name))) : [];
  if (!jars.length) return cfg.profiler_clt ? null : streamer ?? null;
  const version = path.join(root, "version.txt");
  const match = isFile(version) && /Version\s*:\s*(\d+)\.(\d+)/i.exec(fs.readFileSync(version, "utf8"));
  invariant(jars.length === 1 && match && (+match[1]! > 26 || (+match[1]! === 26 && +match[2]! >= 1)),
    "CAPABILITY_UNAVAILABLE", "Use a CLT 26.1+ installation with version.txt and one profiler-cli JAR", { root, jars });
  const embedded = path.join(root, "tool", "jre", "bin", exe("java"));
  const java = isFile(embedded) ? embedded : tc?.components.java;
  invariant(java && isFile(java), "CAPABILITY_UNAVAILABLE", "Java is unavailable for the selected profiler-cli", { root });
  const properties = path.join(lib, "conf", "cli.properties");
  return { engine: "profiler_cli", root, java, jar: path.join(lib, jars[0]!),
    ...(mapSources && streamer ? { streamer } : {}), ...(isFile(properties) ? { cli_config: properties } : {}) };
}

function javaMajor(javaPath: string): number {
  const releaseFile = path.join(path.dirname(path.dirname(javaPath)), "release");
  if (!isFile(releaseFile)) return 0;
  const text = fs.readFileSync(releaseFile, "utf8");
  const m = /^JAVA_VERSION="(\d+)/m.exec(text);
  return m ? Number(m[1]) : 0;
}

function buildJvmArgs(runtime: Extract<ProfilerRuntime, { engine: "profiler_cli" }>): string[] {
  const args: string[] = [];
  if (runtime.cli_config) args.push(`-Dcli.config=${runtime.cli_config}`);
  args.push("-XX:+IgnoreUnrecognizedVMOptions");
  const major = javaMajor(runtime.java);
  if (major >= 24) args.push("--sun-misc-unsafe-memory-access=allow");
  if (major >= 22) args.push("--enable-native-access=ALL-UNNAMED");
  return args;
}

async function invokeProfilerCli(runtime: Extract<ProfilerRuntime, { engine: "profiler_cli" }>, args: string[], signal: AbortSignal) {
  const jvmArgs = buildJvmArgs(runtime);
  const result = await run({ file: runtime.java, args: [...jvmArgs, "-jar", runtime.jar, ...args] }, {
    signal,
    timeoutMs: BRIDGE_TIMEOUT_MS,
    allowFailure: true,
    keepBytes: 256 * 1024,
  });
  invariant(result.code === 0 && !result.truncated, "PROFILER_FAILED", "Incomplete profiler-cli command",
    { command: args.slice(0, 2), exit_code: result.code, truncated: result.truncated, stderr: result.stderr.slice(-1000) });
  return result;
}

function analysisResult(raw: string): Record<string, unknown> {
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new ToolError("PROFILER_FAILED", "Malformed JSON from profiler-cli"); }
  invariant(data && typeof data === "object" && !Array.isArray(data) && Object.keys(data).length &&
    (!Object.hasOwn(data, "code") || data.code === 0) && !data.error,
    "PROFILER_FAILED", "Profiler analysis did not return a successful result");
  return data;
}

async function runTraceStreamer(ts: TraceStreamer, inputFile: string, outDb: string, signal: AbortSignal) {
  const libDir = path.join(ts.cwd, "lib");
  const res = await run({
    file: ts.binary,
    args: [inputFile, "-e", outDb],
    cwd: ts.cwd,
    env: {
      ...process.env,
      DYLD_LIBRARY_PATH: [libDir, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
      LD_LIBRARY_PATH: [libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
    },
  }, { signal, timeoutMs: 120_000, allowFailure: true, keepBytes: 64 * 1024 });
  invariant(res.code === 0 && isFile(outDb), "PROFILER_FAILED", "trace_streamer failed to parse trace into SQLite", {
    exit_code: res.code,
    output: (res.stdout + "\n" + res.stderr).trim().slice(-1500),
  });
}

const nsToMs = (ns: number) => Number((ns / 1_000_000).toFixed(2));

const STAGE_MATCHERS: [string, RegExp][] = [
  ["process_creating", /AppSpawnExecute|SetAppSandboxProperty|AttachApplication/i],
  ["runtime_init", /JsRuntime::Initialize|ModuleSnapshotInterfaces::Deserialize|LoadAllExtensions/i],
  ["ability_stage_on_create", /AbilityStage::OnCreate|HandleLaunchApplication|AbilityStage.*onCreate/i],
  ["abc_module_loading", /JSPandaFileExecutor::ExecuteModule|LoadJSPandaFile|SourceTextModule::Instantiate|SourceTextModule::Evaluate|ExecuteAbc/i],
  ["ui_ability_on_create", /UIAbility::OnCreate|HandleLaunchAbility|AbilityThreadMain|OnCreate\(Want\)|LaunchAbility/i],
  ["window_stage_and_foreground", /OnWindowStageCreate|WindowStage.*Create|HandleAbilityTransaction|UIAbility::OnForeground|OnForeground/i],
  ["load_content_and_page", /UIContent::Initialize|UI\s*Initialize|LoadContent|LoadPage|load\s*page:|CreateView/i],
  ["first_layout", /FlushLayoutTask|FlushBuild/i],
  ["first_render", /FlushRenderTask|FlushVsync|ReceiveVsync|MarshRSTransactionData|SendCommands/i],
];

function hasTableColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

function resolveArkTsRef(sliceName: string, projModel?: SourceProject) {
  let entry: string | undefined;
  let lazy: boolean | undefined;
  const ep = /entryPoint:\s*(?:&([^&\s]+)&|([^\s,|]+))/i.exec(sliceName);
  if (ep) {
    entry = ep[1] ?? ep[2]!;
    const lz = /isLazy:\s*(true|false)/i.exec(sliceName);
    if (lz) lazy = lz[1]!.toLowerCase() === "true";
  } else {
    const abc = /(?:ExecuteFromAbcFile|ExecuteModuleBuffer(?:Secure)?|LoadJSPandaFile(?:Secure)?)\s*:?\s*([^\s|,]+?\.abc)/i.exec(sliceName);
    if (abc) {
      entry = abc[1]!.replace(/^\/data\/storage\/el\d+\/bundle\//i, "");
    } else {
      const page = /load\s*page:\s*([A-Za-z0-9_/-]+)/i.exec(sliceName);
      if (page) entry = `src/main/ets/${page[1]!.replace(/\.ets$/i, "")}`;
    }
  }
  if (!entry) return undefined;
  let file: string | undefined;
  if (projModel) {
    const candidates: string[] = [];
    const clean = entry.replace(/\.abc$/i, ".ets");
    const parts = clean.split("/");
    const modIdx = parts.findIndex((p) => projModel.modules.some((m) => m.name === p));
    if (modIdx >= 0 && parts.length > modIdx + 1) {
      const mod = projModel.modules.find((m) => m.name === parts[modIdx])!;
      const relative = parts.slice(modIdx + 1).join("/").replace(/^ets\//, "src/main/ets/");
      candidates.push(path.join(mod.root, relative));
    }
    if (clean.startsWith("src/main/ets/")) for (const m of projModel.modules) candidates.push(path.join(m.root, clean));
    candidates.push(path.join(projModel.root, clean.endsWith(".ets") ? clean : `${clean}.ets`));
    for (const c of candidates) {
      const target = c.endsWith(".ets") ? c : `${c}.ets`;
      if (isFile(target)) { file = target; break; }
    }
  }
  return { entry, ...(file ? { file } : {}), ...(lazy !== undefined ? { lazy } : {}) };
}

export function extractLaunchMetrics(
  traceDbPath: string,
  opts: { bundle?: string; ability?: string; pid?: number; project?: string; product?: string; limit: number },
  perfDbPath?: string,
) {
  const db = new DatabaseSync(traceDbPath, { readOnly: true });
  try {
    const projModel = opts.project ? sourceProject(inspectProject(opts.project, opts.product)) : undefined;

    const tableNames = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name),
    );
    const traceRange = tableNames.has("trace_range")
      ? (db.prepare("SELECT start_ts, end_ts FROM trace_range LIMIT 1").get() as { start_ts: number; end_ts: number } | undefined)
      : undefined;

    let proc: { ipid: number; pid: number; name: string | null; start_ts: number | null } | undefined;
    if (tableNames.has("process")) {
      if (opts.pid !== undefined) {
        proc = db.prepare("SELECT ipid, pid, name, start_ts FROM process WHERE pid=? LIMIT 1").get(opts.pid) as typeof proc;
      }
      if (!proc && opts.bundle) {
        proc = db.prepare(
          "SELECT ipid, pid, name, start_ts FROM process WHERE name=? OR name LIKE ? OR name=? OR name=? ORDER BY slice_count DESC LIMIT 1",
        ).get(opts.bundle, `${opts.bundle}%`, opts.bundle.slice(0, 15), opts.bundle.slice(-15)) as typeof proc;
      }
    }

    let mainThread: { id: number; itid: number; tid: number; name: string | null; start_ts: number | null; end_ts: number | null } | undefined;
    if (proc && tableNames.has("thread")) {
      mainThread = db.prepare(
        "SELECT id, itid, tid, name, start_ts, end_ts FROM thread WHERE ipid=? AND (is_main_thread=1 OR tid=?) ORDER BY is_main_thread DESC LIMIT 1",
      ).get(proc.ipid, proc.pid) as typeof mainThread;
      if (!mainThread) {
        mainThread = db.prepare("SELECT id, itid, tid, name, start_ts, end_ts FROM thread WHERE ipid=? ORDER BY switch_count DESC LIMIT 1")
          .get(proc.ipid) as typeof mainThread;
      }
    }

    const stages: { stage: string; start_offset_ms: number; duration_ms: number; source: string; detail?: string }[] = [];
    let startAnchorTs: number | undefined;
    let startAnchorSource: string | undefined;
    function addSlice(stage: string, source: "callstack" | "frame_slice", slice: { ts: number; dur: number; name?: string }) {
      if (startAnchorTs === undefined) return;
      stages.push({
        stage,
        start_offset_ms: nsToMs(Math.max(0, slice.ts - startAnchorTs)),
        duration_ms: nsToMs(Math.max(0, slice.dur)),
        source,
        ...(slice.name !== undefined ? { detail: slice.name } : {}),
      });
    }

    // 1. Official app_startup table if populated by trace_streamer
    if (tableNames.has("app_startup") && proc) {
      const hasDict = tableNames.has("data_dict");
      const rows = (hasDict
        ? db.prepare("SELECT a.start_time, a.end_time, COALESCE(d.data, CAST(a.start_name AS TEXT)) AS stage_name FROM app_startup a LEFT JOIN data_dict d ON a.start_name=d.id WHERE a.ipid=? OR a.packed_name=? ORDER BY a.start_time ASC LIMIT 50")
          .all(proc.ipid, opts.bundle ?? "")
        : db.prepare("SELECT start_time, end_time, CAST(start_name AS TEXT) AS stage_name FROM app_startup WHERE ipid=? OR packed_name=? ORDER BY start_time ASC LIMIT 50")
          .all(proc.ipid, opts.bundle ?? "")) as { start_time: number; end_time: number; stage_name: string }[];
      if (rows.length) {
        startAnchorTs = rows[0]!.start_time;
        startAnchorSource = "app_startup_table";
        for (const r of rows) {
          stages.push({
            stage: r.stage_name,
            start_offset_ms: nsToMs(r.start_time - startAnchorTs),
            duration_ms: nsToMs(Math.max(0, r.end_time - r.start_time)),
            source: "app_startup",
          });
        }
      }
    }

    // 2. Callstack launch milestones + page/layout content gate
    let mainSlices: { name: string; ts: number; dur: number; depth: number }[] = [];
    if (tableNames.has("callstack")) {
      if (startAnchorTs === undefined) {
        const bundlePat = opts.bundle ? `%${opts.bundle}%` : "%";
        const trigger = db.prepare(
          "SELECT ts, dur, name FROM callstack WHERE (name LIKE '%StartAbility%' OR name LIKE '%InnerStartAbility%' OR name LIKE '%AppSpawn%') AND (name LIKE ? OR ? = '%') ORDER BY ts ASC LIMIT 1",
        ).get(bundlePat, bundlePat) as { ts: number; dur: number; name: string } | undefined;
        if (trigger && (proc?.start_ts == null || trigger.ts <= proc.start_ts + 2_000_000_000)) {
          startAnchorTs = trigger.ts;
          startAnchorSource = "system_start_ability";
          addSlice("start_ability_trigger", "callstack", trigger);
        }
      }

      if (mainThread) {
        mainSlices = db.prepare(
          "SELECT name, ts, dur, depth FROM callstack WHERE callid IN (?, ?) ORDER BY ts ASC LIMIT 4000",
        ).all(mainThread.id, mainThread.itid) as typeof mainSlices;
        if (startAnchorTs === undefined && mainSlices.length) {
          if (proc?.start_ts != null && proc.start_ts < mainSlices[0]!.ts) {
            startAnchorTs = proc.start_ts;
            startAnchorSource = "process_start_ts";
          } else {
            startAnchorTs = mainSlices[0]!.ts;
            startAnchorSource = /AppSpawn/i.test(mainSlices[0]!.name) ? "appspawn_fork" : "app_main_thread_init";
          }
        }
      }
    }

    const launchFloorTs = startAnchorTs ?? 0;
    const launchHorizonTs = startAnchorTs !== undefined ? startAnchorTs + 15_000_000_000 : Number.MAX_SAFE_INTEGER;
    const windowSlices = mainSlices.filter((s) => s.ts >= launchFloorTs && s.ts <= launchHorizonTs);
    const pageLoadSlice = windowSlices.find((s) => /load\s*page:|LoadContent|LoadPage|CreateView/i.test(s.name));
    const pageGateTs = pageLoadSlice?.ts ?? launchFloorTs;
    const firstLayoutSlice = windowSlices.find((s) => s.ts >= pageGateTs && /FlushLayoutTask|FlushBuild/i.test(s.name));
    const contentGateTs = firstLayoutSlice
      ? firstLayoutSlice.ts
      : pageLoadSlice
        ? pageLoadSlice.ts + Math.max(0, pageLoadSlice.dur)
        : launchFloorTs;

    if (startAnchorTs !== undefined && !stages.some((s) => s.source === "app_startup")) {
      const seen = new Set<string>();
      for (const slice of windowSlices) {
        for (const [stage, re] of STAGE_MATCHERS) {
          if ((stage === "first_layout" || stage === "first_render") && slice.ts < pageGateTs) continue;
          if (!seen.has(stage) && re.test(slice.name)) {
            seen.add(stage);
            addSlice(stage, "callstack", slice);
          }
        }
      }
    }

    // 3. First content frame completion anchor (ignoring pre-page StartWindow placeholder frames)
    let firstFrameEndTs: number | undefined;
    let firstFrameSource: string | undefined;
    let framesSummary: { total: number; jank: number; max_frame_ms: number } | undefined;
    if (proc && tableNames.has("frame_slice")) {
      const fStats = db.prepare(
        "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN flag IN (1, 3) THEN 1 ELSE 0 END), 0) AS jank, COALESCE(MAX(dur), 0) AS max_dur FROM frame_slice WHERE ipid=? AND type=0",
      ).get(proc.ipid) as { total: number; jank: number; max_dur: number };
      if (fStats.total > 0) {
        framesSummary = { total: fStats.total, jank: fStats.jank, max_frame_ms: nsToMs(fStats.max_dur) };
        if (contentGateTs > launchFloorTs) {
          const placeholder = db.prepare(
            "SELECT ts, dur FROM frame_slice WHERE ipid=? AND type=0 AND ts>=? AND (ts + COALESCE(dur, 0)) < ? ORDER BY ts ASC LIMIT 1",
          ).get(proc.ipid, launchFloorTs, contentGateTs) as { ts: number; dur: number } | undefined;
          if (placeholder) addSlice("start_window_rendered", "frame_slice", placeholder);
        }
        const hasDst = hasTableColumn(db, "frame_slice", "dst");
        const first = db.prepare(
          hasDst
            ? "SELECT id, ts, dur, dst FROM frame_slice WHERE ipid=? AND type=0 AND (ts + COALESCE(dur, 0))>=? AND ts>=? ORDER BY ts ASC LIMIT 1"
            : "SELECT id, ts, dur FROM frame_slice WHERE ipid=? AND type=0 AND (ts + COALESCE(dur, 0))>=? AND ts>=? ORDER BY ts ASC LIMIT 1",
        ).get(proc.ipid, contentGateTs, pageGateTs) as { id: number; ts: number; dur: number; dst?: number } | undefined;
        if (first) {
          firstFrameEndTs = first.ts + Math.max(0, first.dur);
          firstFrameSource = "frame_slice";
          addSlice("first_frame_rendered", "frame_slice", first);
          if (hasDst && typeof first.dst === "number" && first.dst > 0) {
            const rsFrame = db.prepare("SELECT ts, dur FROM frame_slice WHERE id=? LIMIT 1").get(first.dst) as { ts: number; dur: number } | undefined;
            if (rsFrame && rsFrame.ts + Math.max(0, rsFrame.dur) > firstFrameEndTs && rsFrame.ts <= firstFrameEndTs + 100_000_000) {
              firstFrameEndTs = rsFrame.ts + Math.max(0, rsFrame.dur);
              firstFrameSource = "frame_slice_rs";
              addSlice("first_frame_render_phase", "frame_slice", rsFrame);
            }
          }
        }
      }
    }
    if (firstFrameEndTs === undefined && startAnchorTs !== undefined && tableNames.has("callstack")) {
      const appRender = windowSlices.find((s) => s.ts >= contentGateTs && /ReceiveVsync|UIVsyncTask|FlushRenderTask|FlushVsync|MarshRSTransactionData|SendCommands/i.test(s.name))
        ?? windowSlices.find((s) => s.ts >= pageGateTs && pageGateTs > startAnchorTs && /ReceiveVsync|UIVsyncTask|FlushRenderTask|FlushVsync|MarshRSTransactionData|SendCommands/i.test(s.name));
      if (appRender) {
        const appEnd = appRender.ts + Math.max(0, appRender.dur);
        const rs = db.prepare(
          "SELECT ts, dur, name FROM callstack WHERE ts>=? AND ts<=? AND (name LIKE '%RSMainThread::ProcessCommandUni%' OR name LIKE '%DoComposition%') ORDER BY ts ASC LIMIT 1",
        ).get(appRender.ts, appEnd + 80_000_000) as { ts: number; dur: number; name: string } | undefined;
        firstFrameEndTs = rs ? Math.max(appEnd, rs.ts + Math.max(0, rs.dur)) : appEnd;
        firstFrameSource = rs ? "render_service_composition" : "vsync_render_slice";
        addSlice("first_frame_rendered", "callstack", appRender);
        if (rs) addSlice("first_frame_composition", "callstack", rs);
      }
    }

    // 4. Main-thread blockers & ArkTS execution attribution (bounded)
    const winStart = startAnchorTs ?? traceRange?.start_ts ?? 0;
    const winEnd = firstFrameEndTs !== undefined ? firstFrameEndTs + 500_000_000 : (traceRange?.end_ts ?? Number.MAX_SAFE_INTEGER);
    let blockers: { name: string; duration_ms: number; offset_ms: number; depth: number; source?: unknown }[] = [];
    if (mainThread && tableNames.has("callstack")) {
      let top = db.prepare(
        "SELECT name, ts, dur, depth FROM callstack WHERE callid IN (?, ?) AND ts>=? AND ts<=? AND dur>=1000000 ORDER BY dur DESC LIMIT ?",
      ).all(mainThread.id, mainThread.itid, winStart, winEnd, opts.limit) as { name: string; ts: number; dur: number; depth: number }[];
      if (!top.length) {
        top = db.prepare(
          "SELECT name, ts, dur, depth FROM callstack WHERE callid IN (?, ?) AND ts>=? AND ts<=? AND dur>0 ORDER BY dur DESC LIMIT ?",
        ).all(mainThread.id, mainThread.itid, winStart, winEnd, opts.limit) as typeof top;
      }
      blockers = top.map((b) => {
        const arkRef = resolveArkTsRef(b.name, projModel);
        const source = arkRef?.file
          ? { file: arkRef.file, kind: "arkts_trace" as const, entry: arkRef.entry }
          : projModel ? locate(b.name, projModel, 1)[0] : undefined;
        return {
          name: b.name,
          duration_ms: nsToMs(b.dur),
          offset_ms: startAnchorTs !== undefined ? nsToMs(Math.max(0, b.ts - startAnchorTs)) : 0,
          depth: b.depth,
          ...(source ? { source } : {}),
        };
      });
    }

    const arktsExecution = windowSlices
      .filter((s) => s.ts >= winStart && s.ts <= winEnd && s.dur > 0 && /JSPandaFileExecutor::Execute|LoadJSPandaFile|SourceTextModule::Evaluate|load\s*page:|CustomNode|aboutToAppear/i.test(s.name))
      .sort((a, b) => b.dur - a.dur)
      .slice(0, opts.limit)
      .map((s) => {
        const ref = resolveArkTsRef(s.name, projModel);
        return {
          name: s.name,
          ...(ref ?? {}),
          duration_ms: nsToMs(s.dur),
          offset_ms: startAnchorTs !== undefined ? nsToMs(Math.max(0, s.ts - startAnchorTs)) : 0,
        };
      });

    // 5. Main-thread scheduling states
    let scheduling: { running_ms: number; runnable_ms: number; io_wait_ms: number; sleep_ms: number; other_ms: number } | undefined;
    if (mainThread && tableNames.has("thread_state")) {
      const schedEnd = firstFrameEndTs ?? traceRange?.end_ts ?? Number.MAX_SAFE_INTEGER;
      const rows = db.prepare(
        "SELECT state, COALESCE(SUM(dur), 0) AS total_ns FROM thread_state WHERE itid=? AND ts>=? AND ts<=? GROUP BY state",
      ).all(mainThread.itid, winStart, schedEnd) as { state: string; total_ns: number }[];
      if (rows.length) {
        let running = 0, runnable = 0, io = 0, sleep = 0, other = 0;
        for (const r of rows) {
          if (r.state === "Running") running += r.total_ns;
          else if (r.state === "R" || r.state === "R+") runnable += r.total_ns;
          else if (r.state === "D" || r.state === "DK") io += r.total_ns;
          else if (r.state === "S" || r.state === "I") sleep += r.total_ns;
          else other += r.total_ns;
        }
        scheduling = {
          running_ms: nsToMs(running),
          runnable_ms: nsToMs(runnable),
          io_wait_ms: nsToMs(io),
          sleep_ms: nsToMs(sleep),
          other_ms: nsToMs(other),
        };
      }
    }

    // 6. Optional CPU hotspots from hiperf SQLite
    let cpuHotspots: { symbol: string; file: string; samples: number; percent: number }[] | undefined;
    if (perfDbPath && isFile(perfDbPath)) {
      cpuHotspots = extractPerfHotspots(perfDbPath, opts.pid ?? proc?.pid, opts.bundle, opts.limit);
    }

    const missingAnchors: string[] = [];
    if (!proc) missingAnchors.push("target_process");
    if (startAnchorTs === undefined) missingAnchors.push("launch_start_anchor");
    if (firstFrameEndTs === undefined) missingAnchors.push("first_frame_anchor");

    const coldStartMs = startAnchorTs !== undefined && firstFrameEndTs !== undefined && firstFrameEndTs > startAnchorTs
      ? nsToMs(firstFrameEndTs - startAnchorTs)
      : null;

    stages.sort((a, b) => a.start_offset_ms - b.start_offset_ms);
    return {
      verdict: coldStartMs !== null ? "captured" as const : "inconclusive" as const,
      engine: "trace_streamer" as const,
      bundle: opts.bundle ?? proc?.name ?? null,
      ability: opts.ability ?? null,
      pid: proc?.pid ?? opts.pid ?? null,
      cold_start_ms: coldStartMs,
      anchors: {
        start: startAnchorSource ?? null,
        first_frame: firstFrameSource ?? null,
        missing: missingAnchors,
      },
      stages,
      ...(scheduling ? { scheduling } : {}),
      ...(framesSummary ? { frames: framesSummary } : {}),
      main_thread_blockers: blockers,
      ...(arktsExecution.length ? { arkts_execution: arktsExecution } : {}),
      ...(cpuHotspots ? { cpu_hotspots: cpuHotspots } : {}),
      trace_window_ms: traceRange && traceRange.end_ts > traceRange.start_ts ? nsToMs(traceRange.end_ts - traceRange.start_ts) : null,
    };
  } finally {
    db.close();
  }
}

function extractPerfHotspots(perfDbPath: string, pid: number | undefined, bundle: string | undefined, limit: number) {
  const db = new DatabaseSync(perfDbPath, { readOnly: true });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
    if (!tables.has("perf_sample") || !tables.has("perf_callchain") || !tables.has("perf_files") || !tables.has("perf_thread")) return undefined;
    let targetPid = pid;
    if (targetPid === undefined && bundle) {
      const row = db.prepare("SELECT process_id FROM perf_thread WHERE thread_name=? OR thread_name LIKE ? OR thread_name=? LIMIT 1")
        .get(bundle, `${bundle.slice(0, 15)}%`, bundle.slice(-15)) as { process_id: number } | undefined;
      targetPid = row?.process_id;
    }
    const where = targetPid !== undefined ? "WHERE pt.process_id=?" : "";
    const params = targetPid !== undefined ? [targetPid, limit] : [limit];
    const hasDict = tables.has("data_dict");
    const nameExpr = hasDict ? "COALESCE(d.data, pf.symbol, 'unknown')" : "COALESCE(pf.symbol, 'unknown')";
    const dictJoin = hasDict ? "LEFT JOIN data_dict d ON pc.name=d.id" : "";
    const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM perf_sample ps JOIN perf_thread pt ON ps.thread_id=pt.thread_id ${where}`)
      .get(...(targetPid !== undefined ? [targetPid] : [])) as { total: number };
    const total = totalRow.total || 1;
    const rows = db.prepare(`
      SELECT ${nameExpr} AS symbol, COALESCE(pf.path, '') AS file, COUNT(*) AS samples
      FROM perf_sample ps
      JOIN perf_thread pt ON ps.thread_id=pt.thread_id
      JOIN perf_callchain pc ON ps.callchain_id=pc.callchain_id AND pc.depth=0
      LEFT JOIN perf_files pf ON pc.file_id=pf.file_id AND (pc.symbol_id=pf.serial_id OR (pc.symbol_id=-1 AND pf.serial_id=0))
      ${dictJoin}
      ${where}
      GROUP BY symbol, file
      ORDER BY samples DESC
      LIMIT ?
    `).all(...params) as { symbol: string; file: string; samples: number }[];
    return rows.map((r) => ({
      symbol: r.symbol,
      file: r.file,
      samples: r.samples,
      percent: Number(((r.samples / total) * 100).toFixed(1)),
    }));
  } finally {
    db.close();
  }
}

export function parseHiperfReport(output: string, limit: number) {
  const hotspots: { symbol: string; file: string; count: number; percent: number }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+(?:\.\d+)?)%\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    hotspots.push({
      symbol: m[4]!,
      file: m[3]!,
      count: Number(m[2]),
      percent: Number(m[1]),
    });
    if (hotspots.length >= limit) break;
  }
  return hotspots;
}

async function runProfilerCliAnalysis(
  runtime: Extract<ProfilerRuntime, { engine: "profiler_cli" }>, trace: string,
  options: ProfileOptions, tempDir: string, signal: AbortSignal,
) {
  const limit = options.limit ?? 10;
  const insight = /\.insight$/i.test(trace);
  const analyze = async (...args: string[]) => analysisResult((await invokeProfilerCli(runtime, args, signal)).stdout);
  const scene = await analyze("performance", "scene-reconstruction", trace, ...(options.bundle ? ["--bundle", options.bundle] : []));
  type Scene = { bundle?: string; pid?: number; start?: number; end?: number };
  const scenes = (scene.data as { scenes?: Scene[] } | undefined)?.scenes;
  invariant(Array.isArray(scenes) && scenes.every(s => s && typeof s === "object"), "PROFILER_FAILED", "Malformed launch scene inventory");
  const matches = scenes.filter(s => !options.bundle || s.bundle === options.bundle);
  const picked = matches.length === 1 ? matches[0] : undefined;
  const pid = Number(picked?.pid), start = Number(picked?.start), end = Number(picked?.end);
  if (!(Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start)) {
    return { verdict: "inconclusive", engine: "profiler_cli", bundle: options.bundle, scene_reconstruction: scene,
      note: "No unique launch scene with a valid PID and time window for this bundle. Record a single launch." };
  }
  const frameArgs = ["--start", String(start), "--end", String(end)];
  const windowArgs = ["--pid", String(pid), ...frameArgs];
  const [phases, hitches, hotspots] = await Promise.all([
    analyze("performance", "launch-phases", trace, ...windowArgs),
    analyze("performance", "hitch-time", trace, ...frameArgs),
    insight ? analyze("analyze", "high-cost-function", trace, ...windowArgs, "--tid", String(pid), "--top", String(Math.min(limit, 100))) : undefined,
  ]);
  const metrics = { pid, cold_start_ms: nsToMs(end - start) };
  const payload = {
    verdict: "captured", engine: "profiler_cli", ...metrics, bundle: options.bundle ?? picked?.bundle, ability: options.ability,
    scene_reconstruction: scene, launch_phases: phases, hitch_time: hitches, ...(hotspots ? { high_cost_functions: hotspots } : {}),
  };
  if (!runtime.streamer || insight) return payload;
  const db = path.join(tempDir, "trace.db");
  await runTraceStreamer(runtime.streamer, trace, db, signal);
  return { ...payload, source_analysis: extractLaunchMetrics(db, { ...options, pid, limit }) };
}

async function saveReport<T extends object>(report: T, jobId?: string) {
  const artifact = await saveArtifact(JSON.stringify(report, null, 2), "application/json", jobId);
  return { ...report, report_artifact: artifact.artifact_id };
}

// Keep only small successful offline analyses. Live captures and source mappings are never reused.
const cache = new Map<string, { expires: number; json: string }>();
const cacheLimit = 8, ttlMs = 300_000;
let hits = 0, misses = 0, generation = 0;
function pruneCache() {
  for (const [key, entry] of cache) if (entry.expires <= Date.now()) cache.delete(key);
}

export function profilerInfo(operation: "status" | "info" | "clear_cache") {
  pruneCache();
  const entries = cache.size;
  if (operation === "clear_cache") {
    cache.clear();
    generation++;
    hits = misses = 0;
    return { cleared: entries, scope: "Offline trace analysis cache in this MCP process. Saved artifacts are unchanged." };
  }
  const status = { entries, capacity: cacheLimit, ttl_ms: ttlMs, hits, misses, scope: "process, offline traces without project" };
  if (operation === "status") return status;
  const runtime = profilerRuntime();
  return {
    engine: runtime?.engine ?? null, memory_analyzer: !!memoryAnalyzerRuntime(), cache: status,
    ...(runtime?.engine === "profiler_cli" ? { format: "insight" } : {}),
    ...(!runtime ? { hint: "Configure profiler_clt or install DevEco Studio with trace_streamer for cold-start profiling." } : {}),
    actions: {
      profile: "bundle or project for a cold launch (stops app). Absolute local for offline analysis.",
      snapshot: "profile capture=snapshot bundle=... for a running debug app (API 24+).",
      allocation: "profile capture=allocation bundle=... seconds=10 for nativeheap (API 26+).",
      memory: "Offline mem-analyzer. Pass memory={kind: jsleak or trace, inputs: [local]}.",
      compare_perf: "Pass before and after from two live report_artifact IDs or ui perf diagnostic_artifact IDs.",
    },
  };
}

function runtimeIdentity(runtime: ProfilerRuntime) {
  const files = runtime.engine === "profiler_cli" ? [runtime.jar, runtime.java, runtime.cli_config,
    path.join(runtime.root, "version.txt")] : [runtime.binary];
  return files.map(file => {
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    return stat ? [file, stat.size, stat.mtimeMs, stat.ctimeMs] : null;
  });
}

export async function analyzeTraceFile(localFile: string, options: ProfileOptions, signal: AbortSignal) {
  invariant(path.isAbsolute(localFile), "INVALID_INPUT", "local trace path must be absolute");
  const stat = fs.lstatSync(localFile, { throwIfNoEntry: false });
  invariant(stat?.isFile() && stat.size > 0 && stat.size <= MAX_LOCAL_TRACE_BYTES, "INVALID_INPUT", "local trace must be a regular non-empty file <= 256 MiB", { local: localFile });
  const runtime = profilerRuntime(undefined, !!options.project);
  invariant(runtime, "CAPABILITY_UNAVAILABLE", "No profiler runtime found", undefined, "Install Studio with trace_streamer or set profiler_clt to a CLT 26.1+ profiler installation");

  const limit = options.limit ?? 10;
  const initialGeneration = generation;
  const key = options.project ? undefined : JSON.stringify([runtimeIdentity(runtime), localFile, await fileSha256(localFile), options, limit]);
  signal.throwIfAborted();
  const unchanged = () => {
    const now = fs.lstatSync(localFile, { throwIfNoEntry: false });
    return now && stat && stat.ino === now.ino && stat.ctimeMs === now.ctimeMs && stat.mtimeMs === now.mtimeMs && stat.size === now.size;
  };
  if (key) {
    pruneCache();
    const hit = cache.get(key);
    if (hit && unchanged()) {
      hits++;
      cache.delete(key);
      cache.set(key, hit);
      return { ...await saveReport(JSON.parse(hit.json)), cache_hit: true };
    }
    misses++;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-prof-"));
  try {
    let report: Record<string, unknown>;
    if (runtime.engine === "profiler_cli") {
      invariant(!/\.(?:data|perf)$/i.test(localFile), "INVALID_INPUT", "Provide a trace or .insight file with a launch window");
      report = await runProfilerCliAnalysis(runtime, localFile, { ...options, limit }, tempDir, signal);
    } else {
      invariant(!/\.insight$/i.test(localFile), "CAPABILITY_UNAVAILABLE", ".insight requires CLT 26.1+ profiler-cli");
      const dbPath = path.join(tempDir, "trace.db");
      await runTraceStreamer(runtime, localFile, dbPath, signal);
      report = extractLaunchMetrics(dbPath, { ...options, limit });
    }
    signal.throwIfAborted();
    invariant(unchanged(), "CONFLICT", "Trace changed during analysis. Retry with a stable file.");
    if (key && initialGeneration === generation && report.verdict === "captured") {
      const json = JSON.stringify(report);
      if (Buffer.byteLength(json) <= 1024 * 1024) {
        cache.set(key, { expires: Date.now() + ttlMs, json });
        while (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
      }
    }
    return { ...await saveReport(report), cache_hit: false };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function resolveAppIdentity(target: string, options: ProfileOptions, signal: AbortSignal) {
  let bundle = options.bundle, ability = options.ability, mod = options.module;
  if (options.project) {
    const project = inspectProject(options.project, options.product);
    bundle ??= project.bundleName;
    const main = await deviceAbility(project, target, signal, mod, ability);
    ability = main.ability;
    mod = main.module;
  }
  invariant(bundle, "INVALID_INPUT", "Pass bundle or project with a declared bundleName");
  const { applicationInfo, hapModuleInfos } = await installedBundle(target, bundle, signal);
  const debuggable = applicationInfo?.debug === true || applicationInfo?.appProvisionType === "debug";
  if (!ability) {
    const entry = hapModuleInfos?.find(m => mod ? m.moduleName === mod : m.mainElementName || m.abilityInfos?.length);
    const rawMain = entry?.mainElementName;
    const shortMain = rawMain?.startsWith(bundle + ".") ? rawMain.slice(bundle.length + 1) : rawMain;
    const infos = entry?.abilityInfos ?? [];
    ability = infos.find(a => a.name === rawMain || a.name === shortMain)?.name ?? shortMain ?? infos[0]?.name;
    mod ??= entry?.moduleName;
  }
  invariant(ability, "PROJECT_INVALID", "Could not determine main ability; pass ability explicitly", { bundle });
  return { bundle, ability, module: mod, debuggable };
}

export async function profileColdStart(target: string, options: ProfileOptions, signal: AbortSignal, jobId?: string) {
  const runtime = profilerRuntime(undefined, !!options.project);
  invariant(runtime, "CAPABILITY_UNAVAILABLE", "No profiler runtime found", undefined, "Install Studio with trace_streamer or set profiler_clt to a CLT 26.1+ profiler installation");

  const start = performance.now();
  invariant(options.cpu === undefined || runtime.engine === "trace_streamer", "CAPABILITY_UNAVAILABLE", "Explicit CPU selection requires the trace_streamer recorder. The profiler CLI owns its launch template.");
  const { bundle, ability, module: mod, debuggable } = await resolveAppIdentity(target, options, signal);
  const seconds = Math.min(30, Math.max(2, options.seconds ?? 6));
  const limit = options.limit ?? 10;
  // Choose the recorder and CPU sampler before stopping the app.
  const tools = runtime.engine === "trace_streamer" ? await captureTools(target, ["hiprofiler_cmd", "hitrace", "hiperf"], signal) : undefined;
  invariant(!tools || tools.has("hiprofiler_cmd") || tools.has("hitrace"), "CAPABILITY_UNAVAILABLE", "No supported device launch recorder");
  invariant(options.cpu !== true || debuggable && tools?.has("hiperf"), "CAPABILITY_UNAVAILABLE",
    "CPU sampling requires a debuggable installation and hiperf", { debuggable, stopped: false });
  if (tools && options.cpu === false) tools.delete("hiperf");
  if (tools?.has("hiperf") && debuggable) {
    const probe = await cpuCycles(target, signal);
    invariant(probe === "listed", "CAPABILITY_UNAVAILABLE", "Cannot confirm hw-cpu-cycles support before launch",
      { cpu_cycles: probe, stopped: false }, "Choose cpu=false for a launch trace without CPU samples, or use a device with hardware counters.");
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-prof-"));

  try {
    await forceStop(target, bundle, signal);
    for (let i = 0; await pidOf(target, bundle, signal); i++) {
      invariant(i < 6, "EVIDENCE_MISSING", "App is still running. Cannot verify a cold start.");
      await delay(250, undefined, { signal });
    }
    const context = { kind: "launch", target, bundle, ability, module: mod, seconds };
    const ready = performance.now();
    if (runtime.engine === "profiler_cli") {
      const outDir = path.join(tempDir, "launch-data");
      fs.mkdirSync(outDir, { recursive: true });
      await invokeProfilerCli(runtime, ["record", "--template", "launch", "--device", target, "--bundle", bundle,
        "-t", String(seconds), "--output", outDir], signal);
      const traces = fs.readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile() && /\.insight$/i.test(entry.name)).map(entry => path.join(entry.parentPath, entry.name));
      invariant(traces.length === 1 && fs.statSync(traces[0]!).size > 0, "PROFILER_FAILED",
        "Expected one non-empty launch .insight recording", { count: traces.length });
      const recorded = performance.now();
      const payload = await runProfilerCliAnalysis(runtime, traces[0]!, { ...options, bundle, ability, limit }, tempDir, signal);
      const report = { ...payload, ...context, timings_ms: { prepare: Math.round(ready - start), capture: Math.round(recorded - ready),
        analysis: Math.round(performance.now() - recorded), total: Math.round(performance.now() - start) } };
      return await saveReport(report, jobId);
    }

    const capture = await captureLaunch(target, { ...context, debuggable, tools: tools!, tempDir }, signal);
    const analyzing = performance.now();
    const traceDb = path.join(tempDir, "trace.db");
    await runTraceStreamer(runtime, capture.localTrace, traceDb, signal);
    const metrics = extractLaunchMetrics(traceDb, { bundle, ability, pid: capture.pid, project: options.project, product: options.product, limit });
    const hotspots = capture.cpuReport === undefined ? undefined : parseHiperfReport(capture.cpuReport, limit);
    invariant(!hotspots || hotspots.length, "EVIDENCE_MISSING", "hiperf report contains no usable samples");
    return await saveReport({ ...metrics, ...context, ...(hotspots ? { cpu_hotspots: hotspots } : {}),
      timings_ms: { prepare: Math.round(ready - start), ...capture.timings_ms, analysis: Math.round(performance.now() - analyzing), total: Math.round(performance.now() - start) },
      cpu_sampling: hotspots ? "captured" : options.cpu === false ? "disabled" : debuggable ? "unavailable" : "skipped_non_debug" }, jobId);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
