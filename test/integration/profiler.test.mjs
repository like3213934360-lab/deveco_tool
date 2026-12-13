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
  export * from "./src/domains/memory-capture.ts";
  export * from "./src/domains/perf-compare.ts";
  export { saveArtifact } from "./src/core/artifacts.ts";
  export { closeDatabase } from "./src/core/db.ts";
` }, plugins: [{ name: "profiler-boundary", setup(b) {
  b.onResolve({ filter: /(?:device|proc)\.js$/ }, a => /domains\/(?:memory-capture|profiler)\.ts$/.test(a.importer.replaceAll("\\", "/"))
    ? { path: path.basename(a.path, ".js"), namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, a => ({ contents: a.path === "proc" ? `
    import fs from 'node:fs';
    import path from 'node:path';
    export function killTree(){}
    export function spawnManaged(){ throw new Error("Unexpected real process"); }
    export async function run({args}){
      const f=globalThis.__profilerFixture, cmd=args.slice(args.indexOf("-jar")+2); f.cmd.push(cmd);
      if(cmd[0]==="record") fs.writeFileSync(path.join(cmd[cmd.indexOf("--output")+1],"launch.insight"),"trace");
      const data=cmd[1]==="scene-reconstruction"?{scenes:[{bundle:f.bundle,pid:123,start:1000000,end:101000000}]}:{ok:true};
      return {code:0,stdout:JSON.stringify({data}),stderr:""};
    }
  ` : `
    import fs from 'node:fs';
    const f=globalThis.__profilerFixture;
    export const launch=()=>{},forceStop=async()=>{f.pid=undefined},pidOf=async()=>f.pid;
    export async function sendFile(target,local){f.cfg=fs.readFileSync(local,"utf8")}
    export async function recvFile(target,remote,local){fs.writeFileSync(local,f.header);f.remote=remote}
    export async function shell(target,args){
      f.device.push(args);
      const stdout=({
        param:String(f.api),which:f.missing?"":"/system/bin/"+args[1],stat:"8",
        bm:JSON.stringify({hapModuleInfos:[{mainElementName:"EntryAbility",moduleName:"entry"}]}),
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

test("modern CLT launch uses positional .insight files, a matched window and main thread", async () => {
  const opts = { bundle: app, seconds: 6 };
  const a = await m.profileColdStart("phone", opts, signal);
  const b = await m.profileColdStart("phone", opts, signal);
  assert.deepEqual(f.cmd[0].slice(0, 3), ["record", "--template", "launch"]);
  assert.deepEqual(m.launchCommand(false, "phone", app, 6, "/tmp").slice(0, 2), ["record", "app-launch"]);
  const hot = f.cmd.find(c => c[1] === "high-cost-function");
  assert.match(hot[2], /\.insight$/); assert.equal(hot[hot.indexOf("--tid") + 1], "123");
  assert.ok(f.cmd.some(c => c[1] === "hitch-time"));
  const compared = await m.compareArtifacts(a.report_artifact, b.report_artifact);
  assert.equal(compared.metrics.cold_start_ms.before, 100);
  assert.equal(compared.metrics.cold_start_ms.delta, 0);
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
    screen: { w: 1080, h: 2400 }, reasons: [], stats: { frames: 210, active_ms: 2100, refresh_hz: 120, avg_fps: 100, jank_rate: 0, frame_ms: { p95: 11 } } };
  const b = { ...a, stats: { ...a.stats, avg_fps: 110, jank_rate: 0.01, frame_ms: { p95: 10 } } };
  const id = async data => (await m.saveArtifact(JSON.stringify(data), "application/json")).artifact_id;
  const result = await m.compareArtifacts(await id(a), await id(b));
  assert.equal(result.metrics.avg_fps.change_pct, 10);
  assert.equal(result.metrics.p95_frame_ms.delta, -1);
  assert.equal(result.metrics.jank_rate.change_pct, null);
  assert.throws(() => m.compareReports(a, { ...b, gestures: [{ action: "swipe", speed: 1200 }] }), { code: "INVALID_INPUT" });
  assert.throws(() => m.compareReports(a, { ...b, screen: undefined }), { code: "EVIDENCE_MISSING" });
  assert.throws(() => m.compareReports(a, { ...b, target: "other" }), { code: "INVALID_INPUT" });
  assert.throws(() => m.compareReports(a, { ...b, reasons: ["insufficient"] }), { code: "EVIDENCE_MISSING" });
});
