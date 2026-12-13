import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { saveArtifact } from "../core/artifacts.js";
import { config } from "../core/config.js";
import { invariant, ToolError } from "../core/errors.js";
import { fileSha256, isFile } from "../core/files.js";
import { killTree, run, spawnManaged } from "../core/proc.js";
import { toolchain, toolCommand, type Toolchain } from "../core/toolchain.js";
import { forceStop, launch, pidOf, recvFile, sendFile, shell } from "./device.js";
import { memoryAnalyzerRuntime } from "./memory-profiler.js";
import { inspectProject, mainAbility } from "./project.js";
import { locate, sourceProject, type SourceProject } from "./sourcemap.js";

const BRIDGE_TIMEOUT_MS = 600_000;
const MAX_LOCAL_TRACE_BYTES = 256 * 1024 * 1024;
const HITRACE_CATS = ["ability", "app", "ace", "ark", "graphic", "window", "ffrt", "binder", "sched", "disk", "freq", "ohos"];

export type ProfilerRuntime =
  | { engine: "profiler_cli"; root: string; java: string; jar: string; cli_config?: string }
  | { engine: "trace_streamer"; binary: string; cwd: string };

export interface ProfileOptions {
  project?: string;
  product?: string;
  bundle?: string;
  ability?: string;
  module?: string;
  seconds?: number;
  limit?: number;
}

/** Discover official CLT profiler-cli JAR first, then fall back to Studio/CLT trace_streamer. */
export function profilerRuntime(tc?: Toolchain): ProfilerRuntime | null {
  const cfg = config();
  let resolvedTc = tc;
  if (!resolvedTc) {
    try { resolvedTc = toolchain(); } catch { resolvedTc = undefined; }
  }
  const win = process.platform === "win32";
  const exe = (name: string) => (win ? `${name}.exe` : name);
  const cltRoots = [
    cfg.profiler_clt,
    resolvedTc?.kind === "clt" ? resolvedTc.root : undefined,
    process.platform === "darwin" ? path.join(os.homedir(), "Library/Huawei/CommandLineTools") : undefined,
  ].filter((v): v is string => !!v).map((v) => path.resolve(v));

  for (const root of cltRoots) {
    const libDir = path.join(root, "profiler", "lib");
    if (!fs.existsSync(libDir)) continue;
    let jars: string[] = [];
    try {
      jars = fs.readdirSync(libDir).filter((f) => /^profiler-cli-.*\.jar$/i.test(f) && isFile(path.join(libDir, f))).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    } catch { continue; }
    if (!jars.length) continue;
    const jreJava = path.join(root, "tool", "jre", "bin", exe("java"));
    const java = isFile(jreJava) ? jreJava : resolvedTc?.components.java;
    if (!java || !isFile(java)) continue;
    const cliProp = path.join(libDir, "conf", "cli.properties");
    return {
      engine: "profiler_cli",
      root,
      java,
      jar: path.join(libDir, jars.at(-1)!),
      ...(isFile(cliProp) ? { cli_config: cliProp } : {}),
    };
  }

  const tsCandidates = [
    resolvedTc ? path.join(resolvedTc.content, "tools", "profiler", "dic_server", exe("trace_streamer")) : undefined,
    resolvedTc ? path.join(resolvedTc.root, "profiler", "dic_server", exe("trace_streamer")) : undefined,
    ...(process.platform === "darwin" ? ["/Applications/DevEco-Studio.app/Contents/tools/profiler/dic_server/trace_streamer"] : []),
    ...(win ? ["C:\\Program Files\\Huawei\\DevEco Studio\\tools\\profiler\\dic_server\\trace_streamer.exe"] : []),
  ].filter((v): v is string => !!v);

  const binary = tsCandidates.find(isFile);
  if (binary) return { engine: "trace_streamer", binary, cwd: path.dirname(binary) };
  return null;
}

function javaMajor(javaPath: string): number {
  const releaseFile = path.join(path.dirname(path.dirname(javaPath)), "release");
  if (!isFile(releaseFile)) return 0;
  try {
    const text = fs.readFileSync(releaseFile, "utf8");
    const m = /^JAVA_VERSION="(\d+)/m.exec(text);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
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
  return run({ file: runtime.java, args: [...jvmArgs, "-jar", runtime.jar, ...args] }, {
    signal,
    timeoutMs: BRIDGE_TIMEOUT_MS,
    allowFailure: true,
    keepBytes: 256 * 1024,
  });
}

function parseJsonOrText(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { return trimmed; }
}

function traceStreamerBinary(runtime: ProfilerRuntime): Extract<ProfilerRuntime, { engine: "trace_streamer" }> | undefined {
  if (runtime.engine === "trace_streamer") return runtime;
  const fallback = profilerRuntime(undefined);
  if (fallback?.engine === "trace_streamer") return fallback;
  const macDefault = "/Applications/DevEco-Studio.app/Contents/tools/profiler/dic_server/trace_streamer";
  return process.platform === "darwin" && isFile(macDefault) ? { engine: "trace_streamer", binary: macDefault, cwd: path.dirname(macDefault) } : undefined;
}

async function runTraceStreamer(ts: Extract<ProfilerRuntime, { engine: "trace_streamer" }>, inputFile: string, outDb: string, signal: AbortSignal) {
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
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return cols.some((c) => c.name === column);
  } catch { return false; }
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
    let projModel: SourceProject | undefined;
    if (opts.project) {
      try {
        projModel = sourceProject(inspectProject(opts.project, opts.product));
      } catch { /* non-fatal */ }
    }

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

function findTraceOutputs(rootPath: string): { htrace?: string; perf?: string } {
  if (isFile(rootPath)) {
    return /\.(?:data|perf)$/i.test(rootPath) ? { perf: rootPath } : { htrace: rootPath };
  }
  if (!fs.existsSync(rootPath)) return {};
  const found: { htrace?: string; perf?: string } = {};
  let insight: string | undefined;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        if (/\.insight$/i.test(entry.name)) insight ??= full;
        else if (!found.htrace && /\.(?:htrace|trace|ftrace)$/i.test(entry.name)) found.htrace = full;
        else if (!found.perf && /(?:^perf.*\.data$|\.data$)/i.test(entry.name)) found.perf = full;
      }
    }
  };
  walk(rootPath);
  return insight ? { htrace: insight, perf: insight } : found;
}

/** CLT 26.1 switched the recording verb, file format and analysis arguments together. */
function modernCli(runtime: Extract<ProfilerRuntime, { engine: "profiler_cli" }>) {
  const version = path.join(runtime.root, "version.txt");
  if (!isFile(version)) return false;
  const match = /Version\s*:\s*(\d+)\.(\d+)/i.exec(fs.readFileSync(version, "utf8"));
  return !!match && (Number(match[1]) > 26 || (Number(match[1]) === 26 && Number(match[2]) >= 1));
}

export function launchCommand(modern: boolean, target: string, bundle: string, seconds: number, outDir: string) {
  return ["record", ...(modern ? ["--template", "launch"] : ["app-launch"]), "--device", target, "--bundle", bundle, "-t", String(seconds), "--output", outDir];
}

async function runProfilerCliAnalysis(
  runtime: Extract<ProfilerRuntime, { engine: "profiler_cli" }>,
  htraceFile: string | undefined,
  perfFile: string | undefined,
  options: ProfileOptions,
  tempDir: string,
  signal: AbortSignal,
) {
  const limit = options.limit ?? 10;
  const insight = !!htraceFile && /\.insight$/i.test(htraceFile);
  const modern = insight || modernCli(runtime);
  invariant(!modern || htraceFile, "INVALID_INPUT", "CLT 26.1+ needs .insight or a trace with a launch window. Standalone CPU data lacks that window.");
  const file = (name: string) => modern ? [name] : ["--input", name];
  let sceneReconstruction: unknown;
  type Scene = { bundle?: string; pid?: number; start?: number; end?: number };
  let picked: Scene | undefined;
  if (htraceFile) {
    const sceneRes = await invokeProfilerCli(runtime, ["performance", "scene-reconstruction", ...file(htraceFile),
      ...(modern && options.bundle ? ["--bundle", options.bundle] : [])], signal);
    invariant(sceneRes.code === 0, "PROFILER_FAILED", "Scene reconstruction failed", { exit_code: sceneRes.code, stderr: sceneRes.stderr.slice(-500) });
    sceneReconstruction = parseJsonOrText(sceneRes.stdout);
    const scenes = (sceneReconstruction as { data?: { scenes?: Scene[] } })?.data?.scenes;
    if (Array.isArray(scenes)) {
      const matches = scenes.filter((s) => !options.bundle || s.bundle === options.bundle);
      if (matches.length === 1) picked = matches[0];
    }
  }
  const scenePid = Number(picked?.pid), start = Number(picked?.start), end = Number(picked?.end);
  const window = Number.isSafeInteger(scenePid) && scenePid > 0 && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(end) && end > start;
  if (htraceFile && !window) {
    return { verdict: "inconclusive", engine: "profiler_cli", bundle: options.bundle, scene_reconstruction: sceneReconstruction,
      note: "No unique launch scene with a valid PID and time window for this bundle. Record a single launch." };
  }
  const frameArgs = window ? ["--start", String(start), "--end", String(end)] : [];
  const windowArgs = window ? ["--pid", String(scenePid), ...frameArgs] : [];
  const hotInput = perfFile ?? (insight || !modern ? htraceFile : undefined);
  const [phaseRes, frameRes, hotRes] = await Promise.all([
    htraceFile && (modern || options.bundle)
      ? invokeProfilerCli(runtime, ["performance", "launch-phases", ...file(htraceFile), ...(!modern && options.bundle ? ["--bundle", options.bundle] : []), ...windowArgs], signal)
      : undefined,
    htraceFile ? invokeProfilerCli(runtime, ["performance", modern ? "hitch-time" : "lost-frames", ...file(htraceFile), ...frameArgs], signal) : undefined,
    hotInput ? invokeProfilerCli(runtime, ["analyze", "high-cost-function", ...file(hotInput), ...windowArgs,
      ...(modern ? ["--tid", String(scenePid)] : []), "--top", String(Math.min(limit, 100))], signal) : undefined,
  ]);
  if (hotRes) invariant(hotRes.code === 0, "PROFILER_FAILED", "profiler-cli analyze failed", { exit_code: hotRes.code, stderr: hotRes.stderr.slice(0, 1000) });
  const analysis = (result: NonNullable<typeof phaseRes>) => result.code === 0 ? parseJsonOrText(result.stdout)
    : { exit_code: result.code, stderr: result.stderr.slice(0, 500) };
  const sceneColdStartMs = window ? nsToMs(end - start) : undefined;
  const payload: Record<string, unknown> = {
    verdict: "captured", engine: "profiler_cli",
    bundle: options.bundle ?? picked?.bundle, ability: options.ability,
    ...(window ? { pid: scenePid, cold_start_ms: sceneColdStartMs } : {}),
    scene_reconstruction: sceneReconstruction,
    ...(phaseRes ? { launch_phases: analysis(phaseRes) } : {}),
    ...(hotRes ? { high_cost_functions: analysis(hotRes) } : {}),
    ...(frameRes ? { [modern ? "hitch_time" : "lost_frames"]: analysis(frameRes) } : {}),
  };

  const ts = traceStreamerBinary(runtime);
  if (ts && htraceFile && !insight) {
    try {
      const dbPath = path.join(tempDir, "trace.db");
      await runTraceStreamer(ts, htraceFile, dbPath, signal);
      Object.assign(payload, extractLaunchMetrics(dbPath, { ...options, pid: scenePid, limit }), {
        engine: "profiler_cli",
        ...(sceneColdStartMs !== undefined ? { verdict: "captured", cold_start_ms: sceneColdStartMs } : {}),
      });
    } catch { signal.throwIfAborted(); /* preserve profiler_cli output */ }
  }
  return payload;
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
    ...(runtime?.engine === "profiler_cli" ? { format: modernCli(runtime) ? "insight" : "legacy" } : {}),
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
    path.join(runtime.root, "version.txt"), traceStreamerBinary(runtime)?.binary] : [runtime.binary];
  return files.map(file => {
    const stat = file && fs.statSync(file, { throwIfNoEntry: false });
    return stat ? [file, stat.size, stat.mtimeMs, stat.ctimeMs] : null;
  });
}

export async function analyzeTraceFile(localFile: string, options: ProfileOptions, signal: AbortSignal) {
  invariant(path.isAbsolute(localFile), "INVALID_INPUT", "local trace path must be absolute");
  const stat = fs.lstatSync(localFile, { throwIfNoEntry: false });
  invariant(stat?.isFile() && stat.size > 0 && stat.size <= MAX_LOCAL_TRACE_BYTES, "INVALID_INPUT", "local trace must be a regular non-empty file <= 256 MiB", { local: localFile });
  const runtime = profilerRuntime();
  invariant(runtime, "CAPABILITY_UNAVAILABLE", "No profiler runtime found", undefined, "Install Studio (with trace_streamer) or set profiler_clt to a CLT with profiler-cli-*.jar");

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
      const isPerf = /\.(?:data|perf)$/i.test(localFile);
      report = await runProfilerCliAnalysis(runtime, isPerf ? undefined : localFile, isPerf ? localFile : undefined, { ...options, limit }, tempDir, signal);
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
    if (!ability) {
      const main = mainAbility(project);
      ability = main.ability;
      mod ??= main.module;
    }
  }
  invariant(bundle, "INVALID_INPUT", "Pass bundle or project with a declared bundleName");
  const dump = await shell(target, ["bm", "dump", "-n", bundle], signal, 15000);
  const text = dump.stdout + dump.stderr;
  invariant(dump.code === 0 && !/error:|not found|not exist/i.test(text), "NOT_FOUND", `Application ${bundle} is not installed on ${target}`, { bundle, target });
  const jsonStart = dump.stdout.indexOf("{");
  let debuggable = false;
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(dump.stdout.slice(jsonStart)) as {
        applicationInfo?: { debug?: boolean; appProvisionType?: string };
        hapModuleInfos?: { mainElementName?: string; moduleName?: string; abilityInfos?: { name?: string }[] }[];
      };
      debuggable = parsed.applicationInfo?.debug === true || parsed.applicationInfo?.appProvisionType === "debug";
      if (!ability) {
        const entry = parsed.hapModuleInfos?.find((m) => m.mainElementName || m.abilityInfos?.length) ?? parsed.hapModuleInfos?.[0];
        const rawMain = entry?.mainElementName;
        const shortMain = rawMain && rawMain.startsWith(`${bundle}.`) ? rawMain.slice(bundle.length + 1) : rawMain;
        const infos = entry?.abilityInfos ?? [];
        ability = infos.find((a) => a.name === rawMain || a.name === shortMain)?.name ?? shortMain ?? infos[0]?.name;
        mod ??= entry?.moduleName;
      }
    } catch { /* fallback regex below */ }
  }
  if (!debuggable) debuggable = /"debug"\s*:\s*true/i.test(text);
  if (!ability) ability = /"mainElementName"\s*:\s*"([^"]+)"/.exec(text)?.[1];
  invariant(ability, "PROJECT_INVALID", "Could not determine main ability; pass ability explicitly", { bundle });
  return { bundle, ability, module: mod, debuggable };
}

export async function profileColdStart(target: string, options: ProfileOptions, signal: AbortSignal, jobId?: string) {
  const runtime = profilerRuntime();
  invariant(runtime, "CAPABILITY_UNAVAILABLE", "No profiler runtime found", undefined, "Install Studio (with trace_streamer) or set profiler_clt to a CLT with profiler-cli-*.jar");

  const { bundle, ability, module: mod, debuggable } = await resolveAppIdentity(target, options, signal);
  const seconds = Math.min(30, Math.max(2, options.seconds ?? 6));
  const limit = options.limit ?? 10;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-prof-"));

  try {
    await forceStop(target, bundle, signal);
    for (let i = 0; i < 6; i++) {
      if (!(await pidOf(target, bundle, signal))) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    invariant(!await pidOf(target, bundle, signal), "EVIDENCE_MISSING", "App is still running. Cannot verify a cold start.");
    const context = { kind: "launch", target, bundle, ability, module: mod, seconds };
    if (runtime.engine === "profiler_cli") {
      const outDir = path.join(tempDir, "launch-data");
      fs.mkdirSync(outDir, { recursive: true });
      const rec = await invokeProfilerCli(runtime, launchCommand(modernCli(runtime), target, bundle, seconds, outDir), signal);
      const outputs = findTraceOutputs(outDir);
      invariant(rec.code === 0 && (!!outputs.htrace || !!outputs.perf), "PROFILER_FAILED", "profiler-cli launch recording failed", {
        exit_code: rec.code,
        stderr: rec.stderr.slice(-1500),
      });
      const payload = await runProfilerCliAnalysis(runtime, outputs.htrace, outputs.perf, { ...options, bundle, ability, limit }, tempDir, signal);
      const report = { ...payload, ...context };
      return await saveReport(report, jobId);
    }

    const token = crypto.randomBytes(6).toString("hex");
    const hasHp = await shell(target, ["which", "hiprofiler_cmd"], signal, 5000);
    const useHiprofiler = hasHp.code === 0 && /hiprofiler_cmd/.test(hasHp.stdout);
    const remoteCfg = `/data/local/tmp/deveco-prof-${token}.cfg`;
    const remoteTrace = `/data/local/tmp/deveco-prof-${token}.${useHiprofiler ? "htrace" : "trace"}`;
    const remotePerf = `/data/local/tmp/deveco-perf-${token}.data`;
    let traceActive = false;
    let hpChild: ReturnType<typeof spawnManaged> | undefined;
    let perfChild: ReturnType<typeof spawnManaged> | undefined;
    let perfDone: Promise<number | null> | undefined;
    let cpuSampling: "captured" | "unavailable" | "skipped_non_debug" = debuggable ? "unavailable" : "skipped_non_debug";
    let failure: unknown;

    try {
      let hpDone: Promise<{ code: number | null; output: string }> | undefined;
      if (useHiprofiler) {
        const localCfg = path.join(tempDir, "hiprofiler.cfg");
        fs.writeFileSync(localCfg, [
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
        ].join("\n"));
        await sendFile(target, localCfg, remoteCfg, signal);
        hpChild = spawnManaged(toolCommand("hdc", ["-t", target, "shell", "hiprofiler_cmd", "-s", "-k", "-c", remoteCfg, "-o", remoteTrace, "-t", String(seconds + 1)]));
        hpChild.stdin?.end();
        let hpOutput = "";
        let exitCode: number | null = null;
        let exited = false;
        let onTracingReady: (() => void) | undefined;
        let onTracingFail: ((err: Error) => void) | undefined;
        const onOut = (chunk: Buffer) => {
          hpOutput += chunk.toString();
          if (hpOutput.includes("tracing ")) onTracingReady?.();
        };
        hpChild.stdout?.on("data", onOut);
        hpChild.stderr?.on("data", onOut);
        hpDone = new Promise<{ code: number | null; output: string }>((resolve) => {
          hpChild!.once("exit", (code) => {
            exited = true;
            exitCode = code;
            onTracingFail?.(new ToolError("PROFILER_FAILED", "hiprofiler_cmd exited before tracing began", { exit_code: code, output: hpOutput.slice(-1500) }));
            resolve({ code, output: hpOutput });
          });
          hpChild!.once("error", (err) => {
            exited = true;
            onTracingFail?.(new ToolError("PROFILER_FAILED", `hiprofiler_cmd failed to spawn: ${err.message}`));
            resolve({ code: null, output: hpOutput });
          });
        });

        await new Promise<void>((resolve, reject) => {
          if (hpOutput.includes("tracing ")) return resolve();
          if (exited) return reject(new ToolError("PROFILER_FAILED", "hiprofiler_cmd exited prematurely", { exit_code: exitCode, output: hpOutput.slice(-1500) }));
          const timer = setTimeout(() => reject(new ToolError("PROFILER_FAILED", "Timed out waiting for hiprofiler_cmd tracing start", { output: hpOutput.slice(-1500) })), 15_000);
          const onAbort = () => {
            killTree(hpChild!);
            reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
          };
          const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); onTracingReady = undefined; onTracingFail = undefined; };
          onTracingReady = () => { cleanup(); resolve(); };
          onTracingFail = (err) => { cleanup(); reject(err); };
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) { cleanup(); onAbort(); }
        });
        await new Promise((r) => setTimeout(r, 250));
      } else {
        let begin = await shell(target, ["hitrace", "-b", "65536", "--overwrite", "--trace_begin", ...HITRACE_CATS], signal, 15000);
        if (begin.code !== 0 || /error|invalid|memory|buffer/i.test(begin.stdout + begin.stderr)) {
          begin = await shell(target, ["hitrace", "-b", "32768", "--overwrite", "--trace_begin", ...HITRACE_CATS], signal, 15000);
        }
        invariant(begin.code === 0 && !/permission denied|error:/i.test(begin.stdout + begin.stderr),
          "CAPABILITY_UNAVAILABLE", "Device hitrace failed to start", { output: (begin.stdout + begin.stderr).trim().slice(0, 1000) });
        traceActive = true;
      }

      if (debuggable) {
        const hasPerf = await shell(target, ["which", "hiperf"], signal, 5000);
        if (hasPerf.code === 0 && /hiperf/.test(hasPerf.stdout)) {
          perfChild = spawnManaged(toolCommand("hdc", [
            "-t", target, "shell", "hiperf", "record", "--app", bundle, "-d", String(seconds), "-f", "1000", "-s", "fp", "--data-limit", "32M", "-o", remotePerf,
          ]));
          perfChild.stdin?.end();
          perfDone = new Promise<number | null>((resolve) => {
            perfChild!.once("exit", (code) => resolve(code));
            perfChild!.once("error", () => resolve(null));
          });
          await new Promise((r) => setTimeout(r, 150));
        }
      }

      const launchedAt = Date.now();
      await launch(target, bundle, ability, mod, signal);
      let pid: number | undefined;
      for (let i = 0; i < 15 && !pid; i++) {
        signal.throwIfAborted();
        pid = await pidOf(target, bundle, signal);
        if (!pid) await new Promise((r) => setTimeout(r, 200));
      }

      if (hpDone) {
        const onAbort = () => { if (hpChild) killTree(hpChild); };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const hpRes = await Promise.race([
            hpDone,
            new Promise<null>((r) => setTimeout(() => r(null), (seconds + 20) * 1000)),
          ]);
          if (hpRes === null) {
            if (hpChild) killTree(hpChild);
            throw new ToolError("PROFILER_FAILED", "hiprofiler_cmd timed out waiting for session completion");
          }
          invariant(hpRes.code === 0, "PROFILER_FAILED", "hiprofiler_cmd capture failed", { exit_code: hpRes.code, output: hpRes.output.slice(-1500) });
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      } else {
        const remaining = Math.max(0, seconds * 1000 - (Date.now() - launchedAt));
        if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
        const finish = await shell(target, ["hitrace", "--trace_finish", "-o", remoteTrace], signal, 30000);
        traceActive = false;
        invariant(finish.code === 0 && !/error:|permission denied/i.test(finish.stdout + finish.stderr),
          "PROFILER_FAILED", "Device hitrace failed to dump", { output: (finish.stdout + finish.stderr).trim().slice(0, 1000) });
      }

      if (perfDone) {
        const perfCode = await Promise.race([perfDone, new Promise<number | null>((r) => setTimeout(() => r(null), 5000))]);
        if (perfCode === null && perfChild) killTree(perfChild);
      }

      const localTrace = path.join(tempDir, useHiprofiler ? "launch.htrace" : "launch.ftrace");
      await recvFile(target, remoteTrace, localTrace, signal);

      let deviceHotspots: ReturnType<typeof parseHiperfReport> | undefined;
      if (perfDone) {
        const rep = await shell(target, ["hiperf", "report", "-i", remotePerf, "--sort", "dso,func", "--limit-percent", "0.5"], signal, 20000);
        if (rep.code === 0) {
          deviceHotspots = parseHiperfReport(rep.stdout, limit);
          cpuSampling = deviceHotspots.length ? "captured" : "unavailable";
        }
      }

      const traceDb = path.join(tempDir, "trace.db");
      await runTraceStreamer(runtime, localTrace, traceDb, signal);

      const metrics = extractLaunchMetrics(traceDb, { bundle, ability, pid, project: options.project, product: options.product, limit });
      const result = {
        ...metrics,
        ...(deviceHotspots?.length ? { cpu_hotspots: deviceHotspots } : {}),
        ...context,
        cpu_sampling: cpuSampling,
      };
      return await saveReport(result, jobId);
    } catch (error) {
      failure = error;
      if (hpChild) killTree(hpChild);
      if (perfChild) killTree(perfChild);
      throw error;
    } finally {
      if (hpChild) killTree(hpChild);
      if (perfChild) killTree(perfChild);
      if (traceActive) await shell(target, ["hitrace", "--trace_finish_nodump"], AbortSignal.timeout(10000)).catch(() => {});
      const cleanup = await shell(target, ["rm", "-f", `'${remoteCfg}'`, `'${remoteTrace}'`, `'${remotePerf}'`], AbortSignal.timeout(10000)).catch((e) => ({ code: 1, stdout: "", stderr: String(e) }));
      if (cleanup.code !== 0 || /error|denied|failed/i.test(cleanup.stdout + cleanup.stderr)) {
        if (!failure) throw new ToolError("CLEANUP_FAILED", "Remote profiler temp cleanup failed", { remoteCfg, remoteTrace, remotePerf, output: cleanup.stdout + cleanup.stderr });
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
