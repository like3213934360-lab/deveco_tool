import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getEventListeners } from "node:events";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bundleInputScan, importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("deveco-checker-process-"), bundle = path.join(work, "checker.mjs");
const mode = path.join(work, "mode"), started = path.join(work, "started"), requests = path.join(work, "requests");
fs.writeFileSync(requests, "");
const project = path.join(work, "project"), sdk = path.join(work, "sdk");
const scanner = path.join(sdk, "apiscan.cjs");
fs.mkdirSync(project);
const loader = path.join(sdk, "default/openharmony/ets/build-tools/ets-loader/lib/ets_checker.js");
fs.mkdirSync(path.dirname(loader), { recursive: true });
fs.writeFileSync(loader, "const main = require('../main');");
const source = path.join(project, "Index.ets");
fs.writeFileSync(source, "export const value = 1");
process.env.DEVECO_STATE_DIR = path.join(work, "state");
fs.mkdirSync(path.join(work, "resources/vendor"), { recursive: true });
fs.writeFileSync(path.join(work, "resources/vendor/arkts-check.cjs"), `
const fs=require('node:fs'),readline=require('node:readline');
fs.appendFileSync(${JSON.stringify(started)},process.pid+'\\n');
const modeFile=${JSON.stringify(mode)};
const startup=fs.readFileSync(modeFile,'utf8');
require('node:assert/strict').deepEqual(process.argv.slice(2), [${JSON.stringify(loader)}]);
if(startup==='startup-exit'){
 fs.writeSync(2,'MODULE_NOT_FOUND private startup material');
 process.exit(9);
}
if(startup!=='silent')console.log(JSON.stringify({ready:true,pid:startup==='foreign'?process.pid+1:process.pid,loader:startup==='wrong-sdk'?'other':process.argv[2]}));
readline.createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 if(request.shutdown){
   const mode=fs.readFileSync(modeFile,'utf8');
   if(mode==='delay-exit'){setTimeout(()=>process.exit(0),200);return}
   if(mode==='ignore-exit'){setInterval(()=>{},1000);return}
   process.exit(0);
 }
 fs.appendFileSync(${JSON.stringify(requests)},JSON.stringify(request)+'\\n');
 const behavior=fs.readFileSync(modeFile,'utf8');
 if(behavior==='exit'){
  fs.writeFileSync(require('node:path').join(request.scratch,'work'),'pending');
  fs.writeSync(2,'source text mentions JavaScript heap out of memory');
  process.exit(1);
 }
 if(behavior==='heap'){
  fs.writeSync(2,'private project path\\nFATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - Java');
  setTimeout(()=>{
   process.stderr.write('Script heap out of memory\\n'+'sensitive stack frame\\n'.repeat(6000),()=>process.exit(134));
  },25);
  return;
 }
 if(behavior==='signal'){process.kill(process.pid,'SIGTERM');return}
 const memory={worker_peak_rss_kib:process.resourceUsage().maxRSS,heap_used_bytes:process.memoryUsage().heapUsed};
 if(behavior==='malformed'){console.log(JSON.stringify({id:request.id,result:{summary:{errorCount:0}},memory}));return}
 const path=require('node:path'), files=request.files||[];
 const checkedFiles=files.map(file=>path.relative(request.project,file));
 const diag={file:checkedFiles[0],line:1,column:1,severity:'error',message:'fixture diagnostic',rule:'test'};
 const errors=files.filter(file=>fs.readFileSync(file,'utf8').includes('invalid')).map(file=>({...diag,file:path.relative(request.project,file)}));
 const result={success:!errors.length,checkedFiles,errors,fixed:[],alsoModified:[],summary:{errorCount:errors.length,warnCount:0,fileCount:checkedFiles.length,fixedCount:0,checkerDiagCount:errors.length}};
 if(behavior==='count')errors.push(diag);
 if(behavior==='conflict')result.success=!result.success;
 if(behavior==='wrong-file')checkedFiles[0]='Elsewhere.ets';
 if(behavior==='missing-file'){checkedFiles.length=0;result.summary.fileCount=0}
 if(behavior==='legacy'){
   errors.push({filePath:diag.file,line:1,col:1,message:'obsolete',code:42});
   result.summary.errorCount++;result.success=false;
 }
 if(behavior==='missing-fixes')delete result.fixed;
 if(behavior==='memory')memory.heap_used_bytes=-1;
 console.log(JSON.stringify({id:request.id,result,memory}));
});`);
await bundleInputScan(work);
const m = await importFixture(bundle, { stdin: { contents: `export {apiScan,arktsCheck,checkerHeapMiB} from './src/domains/code.ts';export {scanInputs} from './src/domains/input-scan.ts';export {closeAllSessions} from './src/core/sessions.ts';export {stopCleanup} from './src/core/artifacts.ts';export {closeDatabase} from './src/core/db.ts';`, resolveDir: process.cwd() },
  plugins: [{ name: "checker-sdk-boundary", setup(b) {
    b.onResolve({ filter: /toolchain\.js$/ }, () => ({ path: "toolchain", namespace: "fixture" }));
    b.onResolve({ filter: /core\/config\.js$/ }, (a) => a.importer.replaceAll("\\", "/").endsWith("/domains/code.ts") ? { path: "config", namespace: "fixture" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: a.path === "config"
      ? `export const assetRoot=${JSON.stringify(work)};export const stateDir=()=>${JSON.stringify(path.join(work, "state"))};export const config=()=>({session_idle_minutes:10});`
      : `export const toolchain=()=>({root:${JSON.stringify(work)},content:${JSON.stringify(work)},sdk:${JSON.stringify(sdk)},components:{etsLoader:${JSON.stringify(loader)}}});
        export const component=(name)=>name==='etsLoader'?${JSON.stringify(loader)}:name==='apiscan'?${JSON.stringify(scanner)}:process.execPath;
        export function toolCommand(name,args,cwd,env){if(name!=='apiscan')throw Error('unexpected SDK call');return {file:process.execPath,args:[component(name),...args],cwd,env}}
        export const sdkInfo=()=>({});` }));
  } }] });
after(async () => { await m.closeAllSessions(); await m.stopCleanup(); m.closeDatabase(); fs.rmSync(work, { recursive: true, force: true }); });

test("API scans remove only their own SDK scratch after success, failure and cancellation", async (t) => {
  const temp = path.join(work, "scan-tmp"), callerDir = path.join(temp, "deveco-apiscan-existing");
  fs.mkdirSync(callerDir, { recursive: true });
  fs.writeFileSync(path.join(callerDir, "data"), "caller data");
  t.mock.method(os, "tmpdir", () => temp);
  const versions = path.join(sdk, "resources/apiChange");
  fs.mkdirSync(versions, { recursive: true });
  await assert.rejects(m.apiScan(project, {}, t.signal), { code:"CAPABILITY_UNAVAILABLE" });
  fs.writeFileSync(path.join(versions, "HarmonyOS_6.0.0(20)_Release.json"), "{}");
  await assert.rejects(m.apiScan(project, { files: [source, "missing.ets"] }, t.signal), { code:"INVALID_INPUT" });
  fs.writeFileSync(scanner, `const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const arg = (key) => process.argv[process.argv.indexOf(key) + 1];
    const source = arg('--arkTsFiles'), out = arg('--outputPath');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'api-scan-'));
    // The parent starts reading as soon as .started exists.
    fs.writeFileSync(source + '.tmp', JSON.stringify({ out, scratch }));
    fs.renameSync(source + '.tmp', source + '.started');
    switch (path.basename(source, '.ets')) {
      case 'empty': fs.writeFileSync(path.join(out, 'result.csv'), ''); break;
      case 'invalid': fs.writeFileSync(path.join(out, 'result.csv'), 'error: scan failed'); break;
      case 'partial':
      case 'duplicate':
      case 'success':
        fs.writeFileSync(path.join(out, 'result.csv'), 'Api Definition,Language,ChangeId,Changed in SDK,Affected Versions,Title,Code Location,Change Type\\na,ArkTS,1,26,24,change,file,added\\n');
        if (source.endsWith('partial.ets')) process.exitCode = 1;
        if (source.endsWith('duplicate.ets')) fs.copyFileSync(path.join(out, 'result.csv'), path.join(out, 'other.csv'));
        break;
      case 'failure': process.exitCode = 1; break;
      default: setInterval(() => {}, 1000);
    }`);
  const start = (name) => {
    const source = path.join(project, name + ".ets"), controller = new AbortController();
    fs.writeFileSync(source, "export const value = 0");
    const result = m.apiScan(project, { files: [source] }, controller.signal);
    return { source, controller, result };
  };
  const paths = async ({ source }) => {
    const marker = source + ".started";
    for (let i = 0; !fs.existsSync(marker) && i < 250; i++) await delay(20);
    return JSON.parse(fs.readFileSync(marker, "utf8"));
  };
  const peer = start("peer");
  try {
    const active = await paths(peer);
    for (const mode of ["success", "empty", "invalid", "partial", "duplicate", "failure", "cancel"]) {
      const scan = start(mode);
      try {
        if (mode === "success") assert.equal((await scan.result).findings, 1);
        else {
          const rejected = assert.rejects(scan.result, { code: mode === "cancel" ? "CANCELLED" : "CHECK_FAILED" });
          if (mode === "cancel") { await paths(scan); scan.controller.abort(); }
          await rejected;
        }
        const { out, scratch } = await paths(scan);
        assert.equal(path.dirname(out), temp);
        assert.equal(path.dirname(path.dirname(scratch)), out);
        assert.equal(fs.existsSync(out), false);
        assert.ok(fs.existsSync(active.scratch));
      } finally { scan.controller.abort(); }
    }
  } finally {
    peer.controller.abort();
    await assert.rejects(peer.result, { code: "CANCELLED" });
  }
  assert.deepEqual(fs.readdirSync(temp), [path.basename(callerDir)]);
  assert.equal(fs.readFileSync(path.join(callerDir, "data"), "utf8"), "caller data");
});

test("warm checker requests release abort listeners after every result", async () => {
  fs.writeFileSync(mode, "ready");
  const controller = new AbortController();
  for (let i = 0; i < 15; i++) {
    const result = await m.arktsCheck(project, ["Index.ets"], controller.signal, false, {}, false);
    assert.equal(result.passed, true);
    assert.equal(result.checker.state, i ? "warm" : "cold");
    assert.ok(result.checker.worker_peak_rss_kib > 0 && result.checker.heap_used_bytes > 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
  assert.equal(fs.readFileSync(started, "utf8").trim().split("\n").length, 1);
  assert.equal(fs.readFileSync(requests, "utf8").trim().split("\n").length, 15);
  await m.closeAllSessions();
});

test("checker heap budget respects constrained hosts and caps large hosts", () => {
  const gib = 1024 ** 3;
  for (const [total, limit, expected] of [[8, 0, 2048], [12, 0, 3072], [64, 0, 4096], [32, 4, 2048], [32, 2, 1024]])
    assert.equal(m.checkerHeapMiB(total * gib, limit * gib), expected);
});

test("checker exits report only bounded fatal evidence and never resubmit work", async (t) => {
  const cases = [
    ["startup-exit", "startup", "process_exit", 9, null],
    ["exit", "check", "process_exit", 1, null],
    ["heap", "check", "heap_out_of_memory", 134, null],
  ];
  if (process.platform !== "win32") cases.push(["signal", "check", "signal", null, "SIGTERM"]);
  const calls = () => fs.readFileSync(requests, "utf8").split("\n").length - 1;
  for (const [behavior, stage, reason, code, signal] of cases) {
    fs.writeFileSync(mode, behavior);
    const before = calls();
    try {
      await assert.rejects(m.arktsCheck(project, ["Index.ets"], t.signal, true), error => {
        assert.equal(error.code, "CHECK_FAILED");
        const d = error.details;
        assert.equal(d.stage, stage);
        assert.equal(d.reason, reason);
        assert.equal(d.exit_code, code);
        assert.equal(d.signal, signal);
        assert.ok(d.old_space_limit_mib > 0 && d.old_space_limit_mib <= 4096);
        assert.equal(d.stderr_marker, behavior === "heap" ? "JavaScript heap out of memory" : stage === "startup" ? "MODULE_NOT_FOUND" : undefined);
        if (behavior === "heap") assert.ok(d.stderr_bytes > 100000);
        assert.doesNotMatch(JSON.stringify(error), /private|sensitive|source text/);
        return true;
      });
      assert.equal(calls(), before + Number(stage === "check"));
    } finally { fs.writeFileSync(mode, "ready"); await m.closeAllSessions(); }
  }
});

test("closing the checker waits for exit, including when the worker ignores shutdown", { timeout: 10000 }, async () => {
  for (const behavior of ["delay-exit", "ignore-exit"]) {
    fs.writeFileSync(mode, behavior);
    await m.arktsCheck(project, ["Index.ets"], new AbortController().signal, false, {}, false);
    const pid = Number(fs.readFileSync(started, "utf8").trim().split("\n").at(-1));
    assert.ok(pid > 0);
    try {
      await m.closeAllSessions();
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally { fs.writeFileSync(mode, "ready"); }
  }
});

test("checker exits and malformed results never repeat a fix or certify success", async () => {
  const signal = new AbortController().signal;
  const check = () => m.arktsCheck(project, ["Index.ets"], signal, true);
  const calls = () => fs.readFileSync(requests, "utf8").trim().split("\n").length;
  try {
    for (const failure of ["exit", "malformed", "memory", "count", "conflict", "wrong-file", "missing-file", "legacy", "missing-fixes"]) {
      fs.writeFileSync(mode, "ready");
      assert.equal((await check()).passed, true);
      const before = calls();
      fs.writeFileSync(mode, failure);
      await assert.rejects(check(), { code: "CHECK_FAILED" });
      assert.equal(calls(), before + 1, "a fix may have edited files before the checker failed");
      const last = JSON.parse(fs.readFileSync(requests, "utf8").trim().split("\n").at(-1));
      assert.equal(fs.existsSync(last.scratch), false, "the parent reclaims scratch even after worker exit");
    }
    fs.writeFileSync(mode, "ready");
    assert.equal((await check()).passed, true);
  } finally { fs.writeFileSync(mode, "ready"); await m.closeAllSessions(); }
});

test("checker startup identifies the selected SDK and process before sending any work", async () => {
  const before = fs.readFileSync(requests, "utf8");
  for (const fault of ["foreign", "wrong-sdk"]) {
    fs.writeFileSync(mode, fault);
    try {
      await assert.rejects(m.arktsCheck(project, ["Index.ets"], new AbortController().signal, false, {}, false), { code: "CHECK_FAILED" });
      assert.equal(fs.readFileSync(requests, "utf8"), before);
    } finally { fs.writeFileSync(mode, "ready"); await m.closeAllSessions(); }
  }
});

test("cancellation during checker startup rejects promptly and kills its owned process", async () => {
  fs.writeFileSync(mode, "silent");
  fs.writeFileSync(started, "");
  const controller = new AbortController(), pending = m.arktsCheck(project, ["Index.ets"], controller.signal);
  const waitForStart = async () => {
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const match = /^(\d+)\n/.exec(fs.readFileSync(started, "utf8"));
      if (match) return Number(match[1]);
      await delay(20, undefined, { signal: controller.signal });
    }
    assert.fail("checker did not start");
  };
  let pid;
  try {
    pid = await Promise.race([waitForStart(), pending.then(() => assert.fail("checker completed before startup cancellation"))]);
    const before = performance.now();
    controller.abort();
    await assert.rejects(pending, { code: "CANCELLED", message: "Cancelled during checker startup" });
    assert.ok(performance.now() - before < 1500);
  } finally { controller.abort(); }
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return; throw error; }
    await delay(20);
  }
  assert.fail("cancelled checker still running");
});

test("read-only ArkTS checks reuse only unchanged inputs and give each call its own report", async () => {
  fs.writeFileSync(mode, "ready");
  const signal = new AbortController().signal, dependency = path.join(project, "Value.ets");
  const profile = path.join(project, "build-profile.json5");
  fs.writeFileSync(profile, "{app:{products:[{name:'default'},{name:'phone'}]}}");
  fs.writeFileSync(dependency, "export const value = 1");
  fs.writeFileSync(source, "import {value} from './Value'; export const status = 'correct';");
  const check = (selection = {}, fix = false) => m.arktsCheck(project, ["Index.ets"], signal, fix, selection);
  const calls = () => fs.readFileSync(requests, "utf8").split("\n").length - 1;
  const offset = calls();
  const first = await check(), second = await check();
  assert.equal(first.passed, true);
  assert.equal(second.passed, true);
  assert.equal(first.checker.state, "cold");
  assert.deepEqual(second.checker, { state: "cached" });
  assert.notEqual(first.report_artifact, second.report_artifact);
  assert.equal(calls(), offset + 1);

  const { atime, mtime } = fs.statSync(source);
  fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace("correct", "invalid"));
  fs.utimesSync(source, atime, mtime);
  const invalid = await check();
  assert.equal(invalid.passed, false);
  assert.equal(invalid.issues[0].message, "fixture diagnostic");
  assert.equal(calls(), offset + 2);
  assert.equal((await check()).passed, false);
  assert.equal(calls(), offset + 2);

  fs.writeFileSync(dependency, "export const value = 2");
  await check();
  fs.unlinkSync(dependency);
  await check();
  fs.appendFileSync(profile, "\n// Config changed\n");
  await check();
  await check({ product: "phone" });
  await check({ product: "phone" }, true);
  assert.equal(calls(), offset + 7);

  const media = path.join(project, "entry/src/main/resources/base/media");
  await check({ product: "phone" });
  fs.mkdirSync(media, { recursive: true });
  fs.writeFileSync(path.join(media, "badge.png"), "new media resource name");
  await check({ product: "phone" });
  assert.equal(calls(), offset + 9);

  const component = path.resolve(path.dirname(loader), "../components/image.json");
  fs.mkdirSync(path.dirname(component), { recursive: true });
  for (const atomic of [true, false]) {
    fs.writeFileSync(component, JSON.stringify({ name: "Image", atomic }));
    await check({ product: "phone" });
    await check({ product: "phone" });
  }
  assert.equal(calls(), offset + 11, "cached diagnostics must use current SDK descriptors");
});

test("alternating ArkTS scopes reuse recent results and evict the oldest scope at the bound", async () => {
  const dir = path.join(work, "alternating");
  fs.mkdirSync(dir);
  const files = Array.from({ length: 5 }, (_, i) => `Alt${i}.ets`);
  for (const file of files) fs.writeFileSync(path.join(dir, file), "export const answer = 1");
  const signal = new AbortController().signal;
  const check = (file) => m.arktsCheck(dir, [file], signal);
  const count = () => fs.readFileSync(requests, "utf8").trim().split("\n").length;
  const before = count();
  for (const index of [0, 1, 0, 1]) assert.ok((await check(files[index])).passed);
  assert.equal(count(), before + 2);
  for (const file of files.slice(2)) await check(file);
  await check(files[1]);
  assert.equal(count(), before + 5);
  await check(files[0]);
  assert.equal(count(), before + 6);
});

test("only known cache limits bypass reuse, malformed inputs abort the scan", async () => {
  const dir = path.join(work, "scan-boundaries");
  fs.mkdirSync(dir);
  const large = path.join(dir, "large.har");
  fs.writeFileSync(large, "");
  fs.truncateSync(large, 25 * 1024 * 1024);
  const request = { kind: "key", project: dir };
  assert.equal(await m.scanInputs(request), undefined);
  fs.rmSync(large);
  fs.writeFileSync(path.join(dir, "oh-package.json5"), "{");
  await assert.rejects(m.scanInputs(request), /JSON5|invalid|parse/i);
});

test("an aborted source scan does not block the next worker request", async () => {
  const controller = new AbortController();
  const dir = path.join(work, "cancel-scan");
  fs.mkdirSync(dir);
  const large = path.join(dir, "package.har");
  fs.writeFileSync(large, "fixture");
  fs.truncateSync(large, 128 * 1024 * 1024);
  const request = { kind: "identity", project: dir };
  const scan = m.scanInputs(request, controller.signal);
  const cancelled = assert.rejects(scan, { name: "AbortError" });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await cancelled;
  assert.match(await m.scanInputs({ ...request, project }), /^[a-f0-9]{64}$/);
});

test("actual checker worker preserves multiline SDK diagnostics for cold, incremental, deleted and bulk inputs", async t => {
  await m.closeAllSessions();
  const script = path.join(work, "resources/vendor/arkts-check.cjs"), previousWorker = fs.readFileSync(script);
  const fixture = path.join(work, "sample"), root = path.join(sdk, "default/openharmony");
  const previousLoader = fs.readFileSync(loader);
  t.after(async () => {
    await m.closeAllSessions();
    fs.writeFileSync(script, previousWorker);
    fs.writeFileSync(loader, previousLoader);
  });
  fs.copyFileSync(path.resolve(import.meta.dirname, "../../resources/vendor/arkts-check.cjs"), script);
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  write(path.join(root, "package.json"), '{"type":"commonjs"}');
  write(path.join(root, "ets/oh-uni-package.json"), '{"apiVersion":26,"platformVersion":"26.0.0"}');
  write(path.join(root, "previewer/common/resources/entry/resources.txt"), "id:1, 'example' 'valid_name'");
  write(path.resolve(loader, "../../components/image.json"), '{"name":"Image","atomic":true}');
  write(path.resolve(loader, "../../main.js"), "exports.partialUpdateConfig={};exports.projectConfig={};");
  write(loader, `
    const path=require('node:path');
    exports.etsStandaloneChecker=(files,log)=>{
      const main=Object.values(files).find(f=>path.basename(f)==='Main.ets');
      if(!main)throw Error("importer missing from the check");
      log.error('\\x1b[31mArkTS:ERROR File: '+main+':2:8\\x1b[0m');
      console.warn('For details about the next message');
      log.error('Invalid type (fixture-type)');
      for(let i=0;i<512;i++) log.debug('compiler noise '.repeat(100));
      log.warn('ArkTS:WARN File: '+main+':3:1\\nCheck this expression');
    };`);
  const helper = path.join(fixture, "Helper.ets"), extra = path.join(fixture, "Extra.ets");
  write(path.join(fixture, "Main.ets"), "import { value } from './Helper'\nconst x = value\nexport const y = 1;");
  write(helper, "export const value = 1;");
  write(extra, "export const extra = 2;");
  let previous;
  async function check(expectedScope, expectedCount, expectedState) {
    const scope = await m.scanInputs({ kind: "changed", project: fixture, maxFiles: 200, previous }, t.signal);
    assert.deepEqual(scope.files, expectedScope);
    const result = await m.arktsCheck(fixture, scope.files, t.signal, false, { expectedProjectFiles: scope.expectedProjectFiles }, false);
    assert.equal(result.files, expectedCount);
    assert.equal(result.checker.state, expectedState);
    assert.ok(result.checker.worker_peak_rss_kib > 0 && result.checker.heap_used_bytes > 0);
    assert.deepEqual(result.issues, [
      { file: "Main.ets", line: 2, column: 8, severity: "error", message: "Invalid type", rule: "fixture-type" },
      { file: "Main.ets", line: 3, column: 1, severity: "warning", message: "Check this expression", rule: "" },
    ]);
    previous = JSON.stringify({ snapshot: scope.snapshot, failing: [] });
    return scope;
  }
  await check(undefined, 3, "cold");
  write(helper, "export const value = 2;");
  await check(["Helper.ets", "Main.ets"], 2, "warm");
  fs.unlinkSync(extra);
  await check(undefined, 2, "warm");
  for (let i = 0; i <= 200; i++) write(path.join(fixture, "Item" + i + ".ets"), "export const value = 3;");
  await check(undefined, 203, "warm");
  const other = "entry/src/ohosTest/ets/Main.ets";
  write(path.join(fixture, other), "export const testOnly = true;");
  const scope = await check(undefined, 203, "warm");
  assert.deepEqual(scope.source_scope.examples, [other]);
  assert.equal(scope.source_scope.changed_outside_roots, 1);
  const wrong = scope.expectedProjectFiles.map(file => file === "Main.ets" ? other : file);
  await assert.rejects(m.arktsCheck(fixture, undefined, t.signal, false, { expectedProjectFiles: wrong }, false),
    { code: "CHECK_FAILED", message: "ArkTS checker did not check the requested files" });
  const explicit = await m.arktsCheck(fixture, [other], t.signal, false, {}, false);
  assert.equal(explicit.files, 1);
  assert.equal(explicit.issues[0].file, path.normalize(other), "explicit roots can include a test file");
});
