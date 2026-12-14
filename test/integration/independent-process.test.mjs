import { temporaryDirectory } from "../support/workspace.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { importFixture } from "../support/bundle.mjs";
import { zipFixture } from "../support/zip.mjs";

const work = temporaryDirectory("deveco-independent-"), bundle = path.join(work, "proc.mjs");
fs.symlinkSync(path.resolve("node_modules"), path.join(work, "node_modules"), "junction");
const { spawnIndependent, killAll, killTree, run, unzip } = await importFixture(bundle, { stdin: { contents: `export * from ${JSON.stringify(path.resolve("src/core/proc.ts"))};export {extractZip as unzip} from ${JSON.stringify(path.resolve("src/core/unzip.ts"))};`, resolveDir: process.cwd() }, nodePaths: [path.resolve("node_modules")] });
after(() => fs.rmSync(work, { recursive: true, force: true }));

test("independent programs leave the host descendant tree and retain their exact arguments/output", async () => {
  const log = path.join(work, "program.log"), marker = "literal '$HOME' `echo no` 中文";
  const child = await spawnIndependent({ file: process.execPath, args: ["-e", "console.log(process.argv[1]);setInterval(()=>{},1000)", marker] }, log);
  try {
    await child.detach();
    killAll();
    assert.doesNotThrow(() => process.kill(child.pid, 0));
    if (process.platform !== "win32") {
      const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n").map((s) => s.trim().split(/\s+/).map(Number));
      const parents = new Map(rows);
      for (let pid = child.pid; parents.has(pid); pid = parents.get(pid)) assert.notEqual(pid, process.pid, "host can still kill the independent descendant");
    }
    for (let i = 0; i < 100 && !fs.readFileSync(log, "utf8").includes(marker); i++) await delay(10);
    assert.equal(fs.readFileSync(log, "utf8").trim(), marker);
  } finally { process.kill(child.pid, "SIGTERM"); }
});

test("startup reports executable failure and nonzero exit without losing diagnostics", async () => {
  await assert.rejects(spawnIndependent({ file: path.join(work, "missing"), args: [] }), (e) => e.code === "PROCESS_FAILED" && /ENOENT/.test(e.message));
  const log = path.join(work, "failed.log");
  const child = await spawnIndependent({ file: process.execPath, args: ["-e", "console.error('startup refused');process.exit(7)"] }, log);
  try {
    for (let i = 0; i < 100 && child.exitCode === undefined; i++) await delay(10);
    assert.equal(child.exitCode, 7);
    assert.match(fs.readFileSync(log, "utf8"), /startup refused/);
  } finally { await child.detach(); }
});

test("process group shutdown distinguishes absence from denial and never switches to a single PID", { skip: process.platform === "win32" }, t => {
  const child = { pid: 1234567, kill: t.mock.fn() };
  let code = "ESRCH";
  const group = t.mock.method(process, "kill", () => { throw Object.assign(new Error(code), { code }); });
  const errors = [];
  for (code of ["ESRCH", "EPERM"]) killTree(child, "SIGTERM", e => errors.push(e));
  assert.equal(group.mock.callCount(), 2);
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "PROCESS_CLEANUP_FAILED");
  assert.equal(errors[0].details.cause, "EPERM");
});

test("timeout and cancellation kill descendants after the group leader exits", { skip: process.platform === "win32" ? "POSIX process-group behavior" : false, timeout: 15000 }, async () => {
  for (const cancel of [false, true]) {
    const pidFile = path.join(work, `descendant-${cancel}.pid`), controller = new AbortController();
    const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));console.log('descendant-ready');setInterval(()=>{},1000)`;
    const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)},process.argv[1]],{stdio:'inherit'});process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)`;
    const start = Date.now();
    try {
      await assert.rejects(run({ file: process.execPath, args: ["-e", parent, pidFile] }, {
        signal: controller.signal, timeoutMs: cancel ? 10000 : 1500,
        onLine: (line) => { if (cancel && line.includes("descendant-ready")) controller.abort(new Error("cancelled fixture")); },
      }), (e) => cancel ? e.code === "CANCELLED" : e.code === "TIMEOUT");
      assert.ok(Date.now() - start < 6500, "stdio inherited by an orphan cannot hang run()");
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      const state = () => { try { return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
      for (let i = 0; i < 50 && state() && !state().startsWith("Z"); i++) await delay(20);
      assert.ok(!state() || state().startsWith("Z"), "owned descendant is no longer executing");
    } finally {
      if (fs.existsSync(pidFile)) { try { process.kill(Number(fs.readFileSync(pidFile)), "SIGKILL"); } catch (e) { if (e.code !== "ESRCH") throw e; } }
    }
  }
});
test("ZIP entry mapping and output stream failures reject without crashing or leaving the archive open", async () => {
  const zip = path.join(work, "entries.zip"), destination = path.join(work, "extract");
  fs.writeFileSync(zip, zipFixture({ "valid.txt": "payload" }));
  const unsafe = path.join(work, "unsafe.zip"); fs.writeFileSync(unsafe, zipFixture({ "../escape.txt": "payload" }));
  await assert.rejects(unzip(unsafe, destination));
  assert.equal(fs.existsSync(path.join(work, "escape.txt")), false);
  fs.mkdirSync(path.join(destination, "valid.txt"), { recursive: true });
  await assert.rejects(unzip(zip, destination), /EISDIR|EPERM|EACCES/);
  fs.rmSync(path.join(destination, "valid.txt"), { recursive: true });
  assert.equal((await unzip(zip, destination)).length, 1);
  assert.equal(fs.readFileSync(path.join(destination, "valid.txt"), "utf8"), "payload");
});

test("a timeout or cancellation after dispatch never recommends replaying an uncertain command", async () => {
  const cmd = { file: process.execPath, args: ["-e", "console.log('sent');setInterval(()=>{},1000)"] };
  const controller = new AbortController();
  const unknown = { retryable: false, details: { outcome: "unknown" } };
  await assert.rejects(run(cmd, { signal: controller.signal, onLine: () => controller.abort(), timeoutMs: 3000 }),
    { ...unknown, code: "CANCELLED" });
  await assert.rejects(run(cmd, { timeoutMs: 250 }), error => {
    assert.equal(error.code, "TIMEOUT");
    assert.equal(error.retryable, false);
    assert.equal(error.details.outcome, "unknown");
    return true;
  });
});

test("process logging and output callbacks fail explicitly without crashing the host", async () => {
  const command = { file: process.execPath, args: ["-e", "console.log('ready');setInterval(()=>{},1000)"] };
  await assert.rejects(run(command, { logFile: work, timeoutMs: 3000 }), { code: "PROCESS_LOG_FAILED" });
  await assert.rejects(run(command, { onLine() { throw new Error("parser refused"); }, timeoutMs: 3000 }),
    (error) => error.code === "PROCESS_OUTPUT_FAILED" && /parser refused/.test(error.message));
  const progress = { file: process.execPath, args: ["-e", "process.stdout.write('trac');setTimeout(()=>process.stdout.write('ing...'),50);setInterval(()=>{},1000)"] };
  await assert.rejects(run(progress, { onOutput(tail) { if (tail.includes("tracing...")) throw new Error("progress refused"); }, timeoutMs: 3000 }),
    (error) => error.code === "PROCESS_OUTPUT_FAILED" && /progress refused/.test(error.message));
  const healthy = await run({ file: process.execPath, args: ["-e", "console.log('healthy')"] });
  assert.equal(healthy.stdout.trim(), "healthy");
});

test("large process output is retained completely on disk and bounded in memory", async () => {
  const logFile = path.join(work, "large.log"), size = 8 * 1024 * 1024;
  const result = await run({ file: process.execPath, args: ["-e", `process.stdout.write('x'.repeat(${size}));process.stderr.write('終'.repeat(1000))`] },
    { logFile, keepBytes: 1024, timeoutMs: 10000 });
  assert.equal(fs.statSync(logFile).size, size + 3000);
  assert.ok(result.stdout.length <= 1024);
  assert.ok(Buffer.byteLength(result.stderr) <= 1024, "keepBytes limits bytes, including multibyte text");
  assert.ok(!result.stderr.includes("�"));
  assert.equal(result.truncated, true);
});
