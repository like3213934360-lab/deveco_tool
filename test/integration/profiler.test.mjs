// Exercise real evidence files and cache with isolated HDC and Java command boundaries.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-profiler-");
process.env.DEVECO_STATE_DIR = path.join(work, "state");
process.env.DEVECO_CONFIG = path.join(work, "config.json");
const clt = path.join(work, "clt");
fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ profiler_clt: clt }));
for (const file of ["profiler/lib/profiler-cli-1.4.0.jar", "tool/jre/bin/java" + (process.platform === "win32" ? ".exe" : "")]) {
  fs.mkdirSync(path.dirname(path.join(clt, file)), { recursive: true });
  fs.writeFileSync(path.join(clt, file), "");
}
fs.writeFileSync(path.join(clt, "version.txt"), "# Version: 26.1.0.428");
const app = "com.example.profile";
const f = globalThis.__profilerFixture = { cmd: [], device: [], api: 26, pid: 123, header: "OHOSPROF", bundle: app };
const m = await importFixture(path.join(work, "profiler.mjs"), { stdin: { resolveDir: root, contents: `
  export * from "./src/domains/profiler.ts";
  export * from "./src/domains/profiler-device.ts";
  export * from "./src/domains/memory-capture.ts";
  export * from "./src/domains/perf-compare.ts";
  export { saveArtifact } from "./src/core/artifacts.ts";
  export { closeDatabase } from "./src/core/db.ts";
` }, plugins: [{ name: "profiler-boundary", setup(b) {
  b.onResolve({ filter: /\/(?:device|proc)\.js$/ }, a => /domains\/(?:memory-capture|profiler|profiler-device|device-resources)\.ts$/.test(a.importer.replaceAll("\\", "/"))
    ? { path: path.basename(a.path, ".js"), namespace: "fixture" } : undefined);
  b.onResolve({ filter: /toolchain\.js$/ }, a => a.importer.endsWith("profiler-device.ts") ? { path: "hdc", namespace: "command" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "command" }, () => ({ contents: "export function toolCommand(file, args){return {file, args}}" }));
  b.onLoad({ filter: /.*/, namespace: "fixture" }, a => ({ contents: a.path === "proc" ? `
    import fs from 'node:fs';
    import path from 'node:path';
    export async function run({file,args}, options){
      const f=globalThis.__profilerFixture;
      if(file === "hdc") return f.record(args[3], options);
      const cmd=args.slice(args.indexOf("-jar")+2);
      f.cmd.push(cmd);
      if(cmd[1] === f.failCommand) return f.failure;
      if (cmd[0] === "record") {
        const out = cmd[cmd.indexOf("--output")+1];
        for (const file of f.files ?? ["launch.insight"]) fs.writeFileSync(path.join(out, file), "trace");
      }
      const data=cmd[1]==="scene-reconstruction"?{scenes:[{bundle:f.bundle,pid:123,start:1000000,end:101000000}]}:{ok:true};
      return {code:0,stdout:JSON.stringify({data}),stderr:""};
    }
  ` : `
    import fs from 'node:fs';
    const f=globalThis.__profilerFixture;
    export function hdc(){throw new Error("Unexpected forward operation")}
    export const launch=()=>{f.launched=true},forceStop=async()=>{f.pid=undefined},pidOf=async()=>f.pid;
    export const installedBundle=async()=>({hapModuleInfos:[{mainElementName:"EntryAbility",moduleName:"entry"}]});
    export async function sendFile(target,local){f.cfg=fs.readFileSync(local,"utf8")}
    export async function recvFile(target,remote,local){fs.writeFileSync(local,f.header);f.remote=remote}
    export async function shell(target,args){
      f.device.push(args);
      if(args[0].startsWith("for tool in ")) {
        const names=args[0].split(";")[0].split(" ").slice(3);
        return { code:0, stderr:"", stdout:f.probe ?? names.map(n=>n+(f.missing?" 1":" 0")).join("\\n") };
      }
      if(args[0]==="rm" && f.cleanupFails)return {code:0,stdout:"",stderr:"permission denied"};
      const stdout=({
        param:String(f.api),stat:"8",hitrace:f.traceReply,hiperf:f.hardware,
        ls:"-rw------- 1 root root 4 2026-01-01 00:00 hidumper-jsheap-old.rawheap"+(f.heap?"\\n-rw------- 1 root root 8 2026-01-01 00:00 hidumper-jsheap-123.rawheap":""),
      })[args[0]]??"";
      if(args[0]==="hidumper")f.heap=true;
      return {code:0,stdout,stderr:""};
    }
  ` }));
} }] });
after(() => { m.closeDatabase(); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__profilerFixture; });
const signal = new AbortController().signal;

test("memory capture validates before device access and reports missing APIs and tools", async () => {
  assert.throws(() => m.validateCapture("snapshot", app, 3), { code: "INVALID_INPUT" });
  assert.throws(() => m.validateCapture("allocation", "com.bad;cmd", 2), { code: "INVALID_INPUT" });
  assert.equal(f.device.length, 0);
  f.api = 25;
  await assert.rejects(m.captureMemory("phone", "allocation", app, 3, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.api = 26; f.missing = true;
  await assert.rejects(m.captureMemory("phone", "snapshot", app, undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.missing = false;
});

test("snapshot transfers one fresh stable file and never deletes existing device files", async () => {
  const result = await m.captureMemory("phone", "snapshot", app, undefined, signal);
  assert.match(f.remote, /-123\.rawheap$/);
  assert.equal(result.next.memory.kind, "jsleak");
  assert.equal(fs.statSync(result.local).size, 8);
  assert.deepEqual(f.device.find(c => c[0] === "hidumper"), ["hidumper", "--mem-jsheap", "123", "-T", "123", "--raw"]);
  assert.equal(f.device.some(c => c[0] === "rm"), false);
});

test("allocation checks OHOSPROF, cleans owned files, and links the offline analyzer", async () => {
  const result = await m.captureMemory("phone", "allocation", app, 4, signal);
  assert.match(f.cfg, /process_name: "com\.example\.profile"/);
  assert.match(result.local, /\.htrace$/);
  assert.deepEqual(result.next.memory, { kind: "trace", inputs: [result.local] });
  assert.equal(f.device.at(-1)[0], "rm");
  assert.ok(f.device.at(-1).includes(f.remote));
  f.header = "NOTTRACE";
  await assert.rejects(m.captureMemory("phone", "allocation", app, 3, signal), { code: "EVIDENCE_MISSING" });
  assert.equal(f.device.at(-1)[0], "rm");
});

test("allocation reports cleanup failure even when capture failed first", async () => {
  const original = f.header;
  f.cleanupFails = true;
  try {
    for (const header of ["OHOSPROF", "NOTTRACE"]) {
      f.header = header;
      await assert.rejects(m.captureMemory("phone", "allocation", app, 3, signal), error => {
        assert.equal(error.code, "DEVICE_CLEANUP_FAILED");
        assert.equal(error.details.original?.code, header === "OHOSPROF" ? undefined : "EVIDENCE_MISSING");
        assert.ok(error.details.files.includes(f.remote));
        assert.match(error.details.cleanup[0].details.output, /permission denied/);
        return true;
      });
    }
  } finally { f.header = original; delete f.cleanupFails; }
});

test("hitrace rejects failure messages even when the shell reports success", async () => {
  try {
    for (const output of ["Invalid parameters", "Trace failed", "ERROR starting trace"]) {
      f.traceReply = output;
      await assert.rejects(m.checkedCapture("phone", ["hitrace", "--trace_begin"], signal), { code: "PROFILER_FAILED" });
    }
  } finally { delete f.traceReply; }
});

test("CPU events must be positively listed and the launch template cannot silently ignore cpu", async () => {
  const before = f.pid;
  try {
    for (const [result, expected] of [
      ["Supported events for hardware:\n  hw-cpu-cycles\n", "listed"],
      ["event not support hw-cpu-cycles\nSupported events for hardware:\n", "unsupported"],
      ["hw-cpu-cycles", "unrecognized"],
    ]) {
      f.hardware = result;
      assert.equal(await m.cpuCycles("phone", signal), expected);
    }
    await assert.rejects(m.profileColdStart("phone", { bundle: app, cpu: false }, signal), { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(f.pid, before);
  } finally { delete f.hardware; }
});

test("a single capability probe differentiates unsupported tools from invalid transport output", async () => {
  const tools = ["hiprofiler_cmd", "hitrace", "hiperf"];
  const before = f.device.length;
  f.probe = "hiprofiler_cmd 1\nhitrace 0\nhiperf 1";
  try {
    assert.deepEqual([...await m.captureTools("phone", tools, signal)], ["hitrace"]);
    assert.equal(f.device.length, before + 1);
    f.probe = "power-shell 0";
    assert.ok((await m.captureTools("phone", ["power-shell"], signal)).has("power-shell"));
    for (const name of ["-invalid", "two words", "name;echo"]) await assert.rejects(m.captureTools("phone", [name], signal), { code: "INVALID_INPUT" });
    for (const reply of ["", "hiprofiler_cmd 1", "hiprofiler_cmd 2\nhitrace 0\nhiperf 0", "[Fail] disconnected"]) {
      f.probe = reply;
      await assert.rejects(m.captureTools("phone", tools, signal), { code: "DEVICE_OUTPUT_INVALID" });
    }
  } finally { delete f.probe; }
});

test("failed or cancelled recorders settle before cleanup, with no launch or second recorder", async () => {
  const options = { bundle: app, ability: "EntryAbility", tempDir: work, seconds: 3, debuggable: true,
    tools: new Set(["hiprofiler_cmd", "hitrace", "hiperf"]) };
  for (const mode of ["early-exit", "sampling-error", "cancel"]) {
    const controller = new AbortController(), started = [], stopped = [];
    f.launched = false;
    f.record = async (name, { signal, onOutput }) => {
      started.push(name);
      try {
        if (mode === "early-exit" || name === "hiperf") return { code: 1, stdout: "", stderr: "failed" };
        if (mode === "cancel") queueMicrotask(() => controller.abort());
        else onOutput("OK\ntracing...");
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      } finally { stopped.push(name); }
    };
    try {
      await assert.rejects(m.captureLaunch("phone", options, controller.signal),
        e => mode === "cancel" ? e.name === "AbortError" : e.code === "PROFILER_FAILED");
      assert.deepEqual(started, mode === "sampling-error" ? ["hiprofiler_cmd", "hiperf"] : ["hiprofiler_cmd"]);
      assert.deepEqual(stopped.sort(), started.sort());
      assert.equal(f.launched, false);
      assert.equal(f.device.at(-1)[0], "rm");
    } finally { delete f.record; }
  }
});

test("unverified or retired CLI formats stop before launching, recording or selecting another engine", async () => {
  const file = path.join(clt, "version.txt"), current = fs.readFileSync(file);
  const extra = path.join(clt, "profiler/lib/profiler-cli-9.jar");
  const before = f.cmd.length;
  f.pid = 123;
  try {
    for (const version of [null, "# Version: invalid", "# Version: 26.0.1"]) {
      if (version === null) fs.rmSync(file); else fs.writeFileSync(file, version);
      await assert.rejects(m.profileColdStart("phone", { bundle: app }, signal), { code: "CAPABILITY_UNAVAILABLE" });
    }
    fs.writeFileSync(file, current);
    fs.writeFileSync(extra, "other jar");
    await assert.rejects(m.profileColdStart("phone", { bundle: app }, signal), { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(f.cmd.length, before);
    assert.equal(f.pid, 123, "must not stop the app");
  } finally { fs.writeFileSync(file, current); fs.rmSync(extra, { force: true }); }
});

test("CLT launch uses positional .insight files, a matched window and main thread", async () => {
  const opts = { bundle: app, seconds: 6 };
  const a = await m.profileColdStart("phone", opts, signal);
  const b = await m.profileColdStart("phone", opts, signal);
  assert.deepEqual(f.cmd[0].slice(0, 3), ["record", "--template", "launch"]);
  assert.ok(f.cmd.every(cmd => !cmd.includes("app-launch") && !cmd.includes("--input")));
  const hot = f.cmd.find(c => c[1] === "high-cost-function");
  assert.match(hot[2], /\.insight$/); assert.equal(hot[hot.indexOf("--tid") + 1], "123");
  assert.ok(f.cmd.some(c => c[1] === "hitch-time"));
  const compared = await m.compareArtifacts(a.report_artifact, b.report_artifact);
  assert.equal(compared.metrics.cold_start_ms.before, 100);
  assert.equal(compared.metrics.cold_start_ms.delta, 0);
});

test("a recording must have exactly one launch file, without retry or alternate input", async () => {
  for (const files of [[], ["old.htrace", "sample.data"], ["a.insight", "b.insight"]]) {
    const before = f.cmd.length;
    f.files = files;
    try { await assert.rejects(m.profileColdStart("phone", { bundle: app }, signal), { code: "PROFILER_FAILED" }); }
    finally { delete f.files; }
    assert.equal(f.cmd.length, before + 1);
  }
});

test("a failed or truncated analysis cannot be returned as a captured launch", async () => {
  for (const [cmd, failure] of [
    ["hitch-time", { code: 1, stderr: "error" }],
    ["launch-phases", { code: 0, truncated: true, stdout: "{}", stderr: "" }],
    ["launch-phases", { code: 0, stdout: "not supported", stderr: "" }],
    ["launch-phases", { code: 0, stdout: '{"code":9,"message":"failed"}', stderr: "" }],
    ["scene-reconstruction", { code: 0, stdout: '{"data":{}}', stderr: "" }],
    ["launch-phases", { code: 0, stdout: "{truncated", stderr: "" }],
  ]) {
    f.failCommand = cmd;
    f.failure = failure;
    try { await assert.rejects(m.profileColdStart("phone", { bundle: app }, signal), { code: "PROFILER_FAILED" }); }
    finally { delete f.failCommand; delete f.failure; }
  }
});

test("offline cache uses content, filter and runtime, returns independent evidence, and never selects another app", async () => {
  const file = path.join(work, "offline.insight"), opts = { bundle: app };
  fs.writeFileSync(file, "first");
  const first = await m.analyzeTraceFile(file, opts, signal), count = f.cmd.length;
  const next = await m.analyzeTraceFile(file, opts, signal);
  assert.equal(next.cache_hit, true); assert.equal(f.cmd.length, count);
  assert.notEqual(first.report_artifact, next.report_artifact);
  assert.equal(m.profilerInfo("status").hits, 1);
  fs.writeFileSync(file, "other");
  assert.equal((await m.analyzeTraceFile(file, opts, signal)).cache_hit, false);
  const wrong = await m.analyzeTraceFile(file, { bundle: "com.unrelated.app" }, signal);
  assert.equal(wrong.verdict, "inconclusive"); assert.equal(wrong.cold_start_ms, undefined);
  assert.equal(m.profilerInfo("clear_cache").cleared, 2);
  assert.equal(m.profilerInfo("status").entries, 0);
});

test("scroll comparison only accepts matching verified gestures, timing and device", async () => {
  const a = { kind: "scroll", engine: "composer", bundle: app, target: "phone", gestures: [{ action: "swipe", speed: 3000 }],
    start: { verified: true, fingerprint: "home" }, activity: [{ index: 0, status: "changed" }],
    sampling: { status: "overlapping", gaps: [], windows: [{ poll: 0 }, { poll: 1 }] },
    screen: { w: 1080, h: 2400 }, reasons: [], stats: { excluded_intervals: [], frames: 210, active_ms: 2100, refresh_hz: 120, avg_fps: 100, jank_rate: 0, frame_ms: { p95: 11 } } };
  const b = { ...a, stats: { ...a.stats, avg_fps: 110, jank_rate: 0.01, frame_ms: { p95: 10 } } };
  const id = async data => (await m.saveArtifact(JSON.stringify(data), "application/json")).artifact_id;
  const result = await m.compareArtifacts(await id(a), await id(b));
  assert.equal(result.metrics.avg_fps.change_pct, 10);
  assert.equal(result.metrics.p95_frame_ms.delta, -1);
  assert.equal(result.metrics.jank_rate.change_pct, null);
  await assert.rejects(m.compareArtifacts(await id({ ...a, start: undefined }), await id({ ...b, start: undefined })),
    err => err.code === "EVIDENCE_MISSING" && err.details.comparable === false && err.details.before.avg_fps === 100 &&
      err.details.after.p95_frame_ms === 10 && err.details.after.jank_rate === 0.01 &&
      !("metrics" in err.details) && !("delta" in err.details.after));
  assert.throws(() => m.compareReports(a, { ...b, start: undefined, stats: { ...b.stats, frame_ms: null } }),
    err => err.code === "EVIDENCE_MISSING" && !err.details?.after);
  assert.throws(() => m.compareReports(a, { ...b, gestures: [{ action: "swipe", speed: 1200 }] }), { code: "INVALID_INPUT" });
  assert.throws(() => m.compareReports(a, { ...b, screen: undefined }), { code: "EVIDENCE_MISSING" });
  assert.throws(() => m.compareReports(a, { ...b, target: "other" }), { code: "INVALID_INPUT" });
  assert.throws(() => m.compareReports(a, { ...b, reasons: ["insufficient"] }), { code: "EVIDENCE_MISSING" });
  assert.throws(() => m.compareReports(a, { ...b, start: { ...b.start, fingerprint: "settings" } }), { code: "INVALID_INPUT" });
  for (const patch of [
    { start: undefined }, { start: { ...b.start, verified: false } }, { activity: [] }, { activity: [{ index: 0, status: "setup_changed" }] },
    { sampling: { ...b.sampling, gaps: [{}] } }, { sampling: { ...b.sampling, windows: [{}] } },
    ...[{ frames: 10 }, { active_ms: 0 }, { excluded_intervals: [{}] }].map(s => ({ stats: { ...b.stats, ...s } })),
  ]) assert.throws(() => m.compareReports(a, { ...b, ...patch }), { code: "EVIDENCE_MISSING" });
});
