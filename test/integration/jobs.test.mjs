import { temporaryDirectory } from "../support/workspace.mjs";
import { bundleInputScan, importFixture } from "../support/bundle.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { connect } from "../support/mcp.mjs";

// Bundle a small harness that exercises the job runner directly (TS sources -> ESM).
const out = temporaryDirectory("deveco-jobs-");
// Native resolution expands Windows runner short names (e.g. RUNNER~1); JS realpath does not.
const canonicalPath = (file) => { const p = fs.realpathSync.native(file); return process.platform === "win32" ? p.toLowerCase() : p; };
process.env.DEVECO_STATE_DIR = out;
process.env.DEVECO_COORDINATION_DIR = path.join(out, "coordination");
const harness = path.join(out, "harness.ts");
fs.writeFileSync(harness, `
export * from ${JSON.stringify(path.resolve("src/core/jobs.ts"))};
export { startAndWait, jobTool } from ${JSON.stringify(path.resolve("src/tools/jobs.ts"))};
export { presentImages } from ${JSON.stringify(path.resolve("src/domains/gallery.ts"))};
export { pngGray, pngPixels } from ${JSON.stringify(path.resolve("src/domains/ui-media.ts"))};
export { encodePng } from ${JSON.stringify(path.resolve("src/domains/visual.ts"))};
export * from ${JSON.stringify(path.resolve("src/core/artifacts.ts"))};
export * from ${JSON.stringify(path.resolve("src/core/db.ts"))};
export * from ${JSON.stringify(path.resolve("src/core/storage.ts"))};
export { closeCoordination, resourceStatus } from ${JSON.stringify(path.resolve("src/core/coordination.ts"))};
export { appendAudit } from ${JSON.stringify(path.resolve("src/core/audit.ts"))};
export { ToolError } from ${JSON.stringify(path.resolve("src/core/errors.ts"))};
export { formatCheck } from ${JSON.stringify(path.resolve("src/domains/code.ts"))};
export { testLog } from ${JSON.stringify(path.resolve("src/domains/uitest.ts"))};
export { settlePreflight } from ${JSON.stringify(path.resolve("src/jobs.ts"))};
export { prepareReplay, writeFlow } from ${JSON.stringify(path.resolve("src/domains/flows.ts"))};
export { writeState } from ${JSON.stringify(path.resolve("src/domains/hotpath.ts"))};
`);
// The owned workspace resolves packages from the checkout without leaving shared harness files.
const bundle = path.join(out, "harness.mjs");
await bundleInputScan(out);
const m = await importFixture(bundle, { entryPoints: [harness] });
after(async () => {
  await m.shutdownJobs();
  await m.stopCleanup();
  await m.closeCoordination();
  m.closeDatabase();
  fs.rmSync(out, { recursive: true, force: true });
});

let effectRuns = 0;
m.defineJob({
  kind: "t_ok",
  steps: [
    { id: "a", run: async (ctx) => ctx.input.n + 1 },
    { id: "b", effect: true, run: async (ctx) => { effectRuns++; return ctx.outputs.a * 2; } },
    { id: "skip", when: () => false, run: async () => { throw new Error("must not run"); } },
  ],
  summarize: (o) => ({ value: o.b }),
});
m.defineJob({ kind: "t_fail", steps: [{ id: "x", run: async () => { throw new m.ToolError("BUILD_FAILED", "boom", { detail: 1 }, "fix it"); } }] });
m.defineJob({ kind: "t_slow", steps: [{ id: "wait", run: (ctx) => new Promise((resolve, reject) => { const t = setTimeout(resolve, 10000); ctx.signal.addEventListener("abort", () => { clearTimeout(t); reject(ctx.signal.reason); }); }) }] });

test("concurrent first database calls share one connection and close it completely", async () => {
  const connections = await Promise.all(Array.from({ length: 12 }, () => m.database()));
  try {
    assert.equal(new Set(connections).size, 1, "lazy initialization must not leak extra connections");
    m.closeDatabase();
    for (const db of connections) assert.throws(() => db.prepare("SELECT 1"), /not open|closed/i);
  } finally {
    m.closeDatabase();
    for (const db of new Set(connections)) if (db.isOpen) db.close();
  }
});

test("database startup waits for an existing writer before changing journal mode", async () => {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT NOT NULL); BEGIN EXCLUSIVE');
    db.prepare('INSERT INTO kv(key,value) VALUES(?,?)').run('startup-lock', 'preserved');
    parentPort.once('message', () => setTimeout(() => {
      db.exec('COMMIT'); db.close(); parentPort.close();
    }, 250));
    parentPort.postMessage('locked');
  `, { eval: true, workerData: path.join(out, "state.db") });
  const exited = once(worker, "exit");
  try {
    assert.deepEqual(await once(worker, "message"), ["locked"]);
    worker.postMessage("release after startup attempts to open");
    const db = await m.database();
    assert.equal(db.prepare("SELECT value FROM kv WHERE key='startup-lock'").get().value, "preserved");
    assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
    assert.ok(!fs.readdirSync(out).some(name => name.startsWith("state.db.corrupt-")));
    assert.deepEqual(await exited, [0]);
  } finally {
    await worker.terminate();
    await exited;
    m.closeDatabase();
  }
});

test("a locked coordinator yields to other work and can reopen after its first timeout", { timeout: 12000 }, async () => {
  const dir = process.env.DEVECO_COORDINATION_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const holder = new DatabaseSync(path.join(dir, "resources.db"));
  holder.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe(value TEXT); BEGIN IMMEDIATE");
  try {
    let settled = false;
    const startup = m.resourceStatus().finally(() => { settled = true; });
    const expected = assert.rejects(startup, (error) => (error.errcode & 255) === 5);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(settled, false, "a short timer can run while coordinator startup waits for a writer");
    await expected;
  } finally { holder.close(); }
  assert.deepEqual(await m.resourceStatus(), []);
});

test("runs steps in order, skips when=false, summarizes", async () => {
  const { job_id } = await m.startJob("t_ok", { n: 1 });
  const status = await m.waitJob(job_id, 5000);
  assert.equal(status.status, "succeeded");
  assert.deepEqual(status.result, { value: 4 });
  assert.equal(effectRuns, 1);
});

test("request_key identifies the operation independently of wait or JSON member order", async () => {
  const first = await m.startJob("t_ok", { n: 5, wait: 0, options: { a: 1, b: 2 } }, "k1");
  await m.waitJob(first.job_id, 5000);
  const again = await m.startJob("t_ok", { options: { b: 2, a: 1 }, wait: 2000, n: 5 }, "k1");
  assert.equal(again.job_id, first.job_id);
  assert.equal(again.deduplicated, true);
  await assert.rejects(m.startJob("t_ok", { n: 6 }, "k1"), (e) => e.code === "CONFLICT");
  await assert.rejects(m.startJob("t_fail", { n: 5, options: { a: 1, b: 2 } }, "k1"), { code: "CONFLICT" });
});

test("failures keep code, details and hint", async () => {
  const { job_id } = await m.startJob("t_fail", {});
  const status = await m.waitJob(job_id, 5000);
  assert.equal(status.status, "failed");
  assert.equal(status.error.code, "BUILD_FAILED");
  assert.equal(status.error.hint, "fix it");
  assert.deepEqual(status.error.details, { detail: 1 });
});

test("cancel stops a running job", async () => {
  const { job_id } = await m.startJob("t_slow", {});
  await m.waitJob(job_id, 100);
  const status = await m.cancelJob(job_id);
  assert.equal(status.status, "cancelled");
});

test("running elapsed time advances and interrupted detail remains inspectable", async () => {
  const { job_id } = await m.startJob("t_slow", { reason: "inspect" });
  const signal = new AbortController().signal;
  const wait = ms => m.jobTool.handler({ action: "wait", job_id, wait: ms }, { signal });
  try {
    const short = await wait(10);
    assert.match(short.hint, /wait=10 is 10 ms.*same job_id.*wait=45000/);
    assert.deepEqual(short.next, { tool: "job", action: "wait", job_id, wait: 45000 });
    assert.equal((await wait(0)).hint, undefined, "explicit nonblocking read");
    const first = await m.jobStatus(job_id, true);
    await new Promise((r) => setTimeout(r, 60));
    const next = await m.jobStatus(job_id, true);
    assert.ok(next.elapsed_ms >= first.elapsed_ms + 40);
    assert.equal(next.input.reason, "inspect");
  } finally { await m.cancelJob(job_id); }
  assert.equal((await wait(10)).hint, undefined, "terminal job");
  const db = await m.database();
  db.prepare("INSERT INTO jobs(id,kind,status,input,outputs,created,updated) VALUES('j_inspect','t_slow','needs_input','{\"reason\":\"inspect\"}','{\"prior\":1}',0,0)").run();
  const detail = await m.jobStatus("j_inspect", true);
  assert.equal(detail.input.reason, "inspect");
  assert.deepEqual(detail.outputs, { prior: 1 });
  assert.equal(detail.next.action, "resume");
});

test("job detail protects secret inputs and nested receipts without changing failure evidence or resume data", async () => {
  const input = { project: "/fixture", variables: { username: "private-name" }, flow_variables: { code: "private-code" } };
  let first = true;
  m.defineJob({ kind: "t_private_detail", steps: [
    { id: "prepare", effect: true, run: async ctx => ({ directory: "/work", credentials: "private-key", variables: ctx.input.variables,
      nested: [{ access_token: "private-token", keyPassword: "private-password", id: "receipt" }] }) },
    { id: "apply", run: async ctx => {
      if (first) {
        first = false;
        throw new m.ToolError("EFFECT_UNCERTAIN", "verify before continuing", { code: "UNKNOWN", password: "private-password", artifact_id: "a_123456789abcdef0" });
      }
      assert.deepEqual(ctx.input.variables, input.variables);
      assert.deepEqual(ctx.input.flow_variables, input.flow_variables);
      assert.equal(ctx.outputs.prepare.nested[0].keyPassword, "private-password");
      return { finished: true };
    } },
  ] });
  const { job_id } = await m.startJob("t_private_detail", input, "private-detail-key");
  await m.waitJob(job_id, 5000);
  const failed = await m.jobStatus(job_id, true);
  assert.equal(failed.status, "needs_input");
  assert.equal(failed.step, "apply");
  assert.equal(failed.next.action, "resume");
  assert.equal(failed.error.details.artifact_id, "a_123456789abcdef0");
  assert.equal(failed.error.details.code, "UNKNOWN");
  assert.equal(failed.input.project, "/fixture");
  assert.equal(failed.input.variables.username, "[redacted]");
  assert.equal(failed.input.flow_variables.code, "[redacted]");
  assert.equal(failed.outputs.prepare.nested[0].id, "receipt");
  assert.doesNotMatch(JSON.stringify(failed), /private-/);
  assert.equal((await m.startJob("t_private_detail", input, "private-detail-key")).deduplicated, true);
  await assert.rejects(m.startJob("t_private_detail", { ...input, variables: { username: "other" } }, "private-detail-key"), { code: "CONFLICT" });
  const resumed = await m.resumeJob(job_id);
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.status, "running");
  assert.deepEqual(resumed.next, { tool: "job", action: "wait", job_id, wait: 45000 });
  assert.ok(resumed.recent_events.some(e => e.startsWith("needs_input: EFFECT_UNCERTAIN")));
  const complete = await m.waitJob(job_id, 5000);
  assert.equal(complete.status, "succeeded");
  assert.equal(complete.result.apply.finished, true);
  assert.equal(failed.timing.attempt, 1);
  assert.equal(complete.timing.attempt, 2);
  assert.equal(complete.timing.active_ms, failed.timing.attempt_ms + complete.timing.attempt_ms);
  assert.ok(complete.elapsed_ms >= complete.timing.active_ms);
  assert.doesNotMatch(JSON.stringify(complete), /private-/);
});

test("job detail bounds UTF-8 checkpoint previews, retains small receipts, and reuses the single result artifact", async () => {
  const db = await m.database();
  const text = "页面".repeat(12000);
  const install = { stamp: "install-1", package_files: [{ path: "/build.hap", module: "entry", sha256: "x".repeat(64) }] };
  m.defineJob({ kind: "t_large_detail", steps: [
    { id: "preflight", run: async () => ({ errors: 1, report_artifact: "a_123456789abcdef0", diagnostics: text }) },
    { id: "install", run: async () => install },
    { id: "target", run: async () => ({ target: "fixture" }) },
    { id: "cleanup", run: async () => ({ preserved: true }) },
  ] });
  const { job_id } = await m.startJob("t_large_detail", { project: "/demo", note: text });
  const result = await m.waitJob(job_id, 5000);
  assert.equal(result.status, "succeeded");
  assert.equal(result.outputs, undefined);
  assert.match(result.result.result_artifact, /^a_/);
  for (let i = 0; i < 3; i++) {
    const detail = await m.jobStatus(job_id, true);
    assert.equal(detail.result.result_artifact, result.result.result_artifact);
    assert.equal(detail.detail_omitted.outputs, true);
    assert.equal(detail.detail_omitted.input, true);
    assert.ok(Buffer.byteLength(JSON.stringify(detail.outputs)) <= 65536);
    assert.ok(Buffer.byteLength(JSON.stringify(detail.input)) <= 65536);
    assert.equal(detail.input.project, "/demo");
    assert.equal(detail.outputs.target.target, "fixture");
    assert.deepEqual(detail.outputs.install, install);
    assert.equal(detail.outputs.preflight.report_artifact, "a_123456789abcdef0");
    assert.equal(detail.outputs.preflight.errors, 1);
    assert.equal(detail.outputs.preflight.detail_omitted, true);
    assert.equal(detail.outputs.cleanup.preserved, true);
  }
  const artifacts = db.prepare("SELECT file FROM artifacts WHERE job_id=?").all(job_id);
  assert.equal(artifacts.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(artifacts[0].file, "utf8")).preflight.diagnostics, text);
  assert.equal(JSON.parse(db.prepare("SELECT outputs FROM jobs WHERE id=?").get(job_id).outputs).preflight.diagnostics, text);
});

test("job detail shares a large single-step result by JSON Pointer even when its wrapper exceeds the preview budget", async () => {
  const payload = { rows: "x".repeat(65520) };
  m.defineJob({ kind: "t_shared_result", steps: [{ id: "capture", run: async () => payload }], summarize: o => o.capture });
  const { job_id } = await m.startJob("t_shared_result", {});
  assert.deepEqual((await m.waitJob(job_id, 5000)).result, payload);
  const status = await m.jobStatus(job_id, true);
  assert.deepEqual(status.result, payload);
  assert.deepEqual(status.outputs.capture, { same_as: "/result", bytes: Buffer.byteLength(JSON.stringify(payload)) });
  assert.equal(status.detail_omitted, undefined);
  const db = await m.database();
  assert.deepEqual(JSON.parse(db.prepare("SELECT outputs FROM jobs WHERE id=?").get(job_id).outputs), { capture: payload });
  assert.equal(db.prepare("SELECT count(*) n FROM artifacts WHERE job_id=?").get(job_id).n, 0);
});

test("job detail shares only exact large duplicates, retaining small and protected receipts", async () => {
  const body = "界面".repeat(900);
  const outputs = { inspect: { rows: [body], count: 1, previous: body + "!" }, logs: body,
    install: { stamp: body }, cleanup: { note: body }, flow: { passed: false, evidence: body }, keep: { count: 1 } };
  const result = { "group~/new": { data: [body] }, diagnostic: body, install: outputs.install, cleanup: outputs.cleanup, flow: outputs.flow, keep: outputs.keep };
  const db = await m.database(), id = "j_shared_fields";
  db.prepare("INSERT INTO jobs(id,kind,status,input,outputs,result,created,updated) VALUES(?,?,'succeeded','{}',?,?,?,?)")
    .run(id, "t_shared_fields", JSON.stringify(outputs), JSON.stringify(result), Date.now(), Date.now());
  const detail = await m.jobStatus(id, true);
  assert.deepEqual(detail.result, result);
  assert.equal(detail.outputs.inspect.rows.same_as, "/result/group~0~1new/data");
  assert.equal(detail.outputs.logs.same_as, "/result/diagnostic");
  assert.equal(detail.outputs.inspect.previous, body + "!");
  assert.equal(detail.outputs.inspect.count, 1);
  for (const key of ["install", "cleanup", "flow", "keep"]) assert.deepEqual(detail.outputs[key], outputs[key]);
  db.prepare("UPDATE jobs SET status='failed' WHERE id=?").run(id);
  assert.deepEqual((await m.jobStatus(id, true)).outputs, outputs);
});

test("job detail preserves the checkpoint map when result equals outputs", async () => {
  const rows = ["i".repeat(5000)];
  m.defineJob({ kind: "t_matching_outputs", steps: [
    { id: "rows", run: async () => rows }, { id: "ready", run: async () => true },
  ] });
  const { job_id } = await m.startJob("t_matching_outputs", {});
  await m.waitJob(job_id, 5000);
  const response = await m.jobStatus(job_id, true);
  assert.deepEqual(response.result, { rows, ready: true });
  assert.equal(response.outputs.rows.same_as, "/result/rows");
  assert.equal(response.outputs.ready, true);
});

test("job detail hides signing receipt locations while retaining reconciliation identifiers", async () => {
  const db = await m.database(), id = "j_sign_receipts";
  const outputs = { prepare: { password: "encrypted-material", dir: "receipt-dir" },
    certificate: { id: "cert-1", object: "private-cert" }, profile: { object: "private-url", deletion: "no id" } };
  db.prepare("INSERT INTO jobs(id,kind,status,input,outputs,created,updated) VALUES(?,?,'interrupted','{}',?,?,?)")
    .run(id, "auto_sign", JSON.stringify(outputs), Date.now(), Date.now());
  const detail = await m.jobStatus(id, true);
  assert.doesNotMatch(JSON.stringify(detail), /encrypted-material|private-/);
  assert.equal(detail.outputs.prepare.dir, "receipt-dir");
  assert.equal(detail.outputs.certificate.id, "cert-1");
  assert.equal(detail.outputs.profile.deletion, "no id");
  assert.deepEqual(JSON.parse(db.prepare("SELECT outputs FROM jobs WHERE id=?").get(id).outputs), outputs);
});

test("another server's job waits for completion and cannot be silently cancelled", async (t) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const m=await import(${JSON.stringify(pathToFileURL(bundle).href)});
    m.defineJob({kind:'t_foreign_wait',steps:[{id:'work',run:()=>new Promise(r=>setTimeout(()=>r('done'),800))}]});
    const {job_id}=await m.startJob('t_foreign_wait',{});process.stdout.write(job_id+'\\n');
    await m.waitJob(job_id,3000);await m.stopCleanup();m.closeDatabase();
  `], { env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
  const [data] = await once(child.stdout, "data"), id = data.toString().trim();
  await assert.rejects(m.cancelJob(id), { code: "RESOURCE_BUSY" });
  const started = performance.now();
  const result = await m.waitJob(id, 3000);
  assert.equal(result.status, "succeeded");
  assert.ok(performance.now() - started >= 300, "foreign jobs must not cause tight agent polling");
  await exited;
});

test("cancelling a wait leaves the job alive and slow cancellation reports pending cleanup", async () => {
  let finish;
  m.defineJob({ kind: "t_delayed_cleanup", steps: [{ id: "hold", run: () => new Promise((resolve) => { finish = resolve; }) }] });
  const { job_id } = await m.startJob("t_delayed_cleanup", {});
  try {
    await assert.rejects(m.waitJob(job_id, 5000, AbortSignal.timeout(40)), { name: "AbortError" });
    assert.equal((await m.jobStatus(job_id)).status, "running");
    const started = performance.now(), result = await m.cancelJob(job_id);
    assert.ok(performance.now() - started < 2000);
    assert.equal(result.status, "running"); assert.equal(result.cancellation_requested, true);
  } finally { finish(); await m.waitJob(job_id, 1000); }
  assert.equal((await m.jobStatus(job_id)).status, "cancelled");
});

test("invalid persisted job input fails explicitly and releases the runner", async () => {
  const db = await m.database();
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES('j_invalid_input','t_ok','interrupted','not json',0,0)").run();
  await m.resumeJob("j_invalid_input");
  const result = await m.waitJob("j_invalid_input", 1000);
  assert.equal(result.status, "failed"); assert.equal(result.error.code, "INTERNAL");
  assert.equal((await m.cancelJob("j_invalid_input")).status, "failed");
});

test("interrupted effect is not replayed without force", async () => {
  const db = await m.database();
  let runs = 0;
  m.defineJob({ kind: "t_effect", steps: [{ id: "install", effect: true, run: async () => { runs++; return "ok"; } }] });
  // Simulate a crash after intent was recorded.
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES('j_crash','t_effect','interrupted','{}',0,0)").run();
  db.prepare("INSERT INTO effects(job_id,step,state,updated) VALUES('j_crash','install','intent',0)").run();
  await m.resumeJob("j_crash");
  let status = await m.waitJob("j_crash", 3000);
  assert.equal(status.status, "needs_input");
  assert.equal(status.error.code, "EFFECT_UNCERTAIN");
  assert.equal(runs, 0);
  await m.resumeJob("j_crash", true);
  status = await m.waitJob("j_crash", 3000);
  assert.equal(status.status, "succeeded");
  assert.equal(runs, 1);
});

test("command logs preserve partial output, cancellation and the cause of any storage error", async () => {
  let receipt;
  await assert.rejects(m.withCommandLog(async log => {
    fs.writeFileSync(log.file, "partial diagnostic");
    throw new m.ToolError("CANCELLED", "cancelled", { stage: "compile" }, "inspect", true);
  }), e => {
    receipt = e.details.log_artifact;
    return e.code === "CANCELLED" && e.details.stage === "compile" && e.hint === "inspect" && e.retryable;
  });
  assert.match((await m.readArtifact(receipt, {})).content, /partial diagnostic/);
  await assert.rejects(m.withCommandLog(async () => ({})), { code: "PROCESS_LOG_FAILED" });
  const db = await m.database();
  db.exec("CREATE TEMP TRIGGER refuse_log BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT, 'storage error'); END;");
  try {
    await assert.rejects(m.withCommandLog(async log => {
      fs.writeFileSync(log.file, "cancelled");
      throw new m.ToolError("TIMEOUT", "late");
    }), e => e.code === "TIMEOUT" && !e.details.log_artifact && /storage error/.test(e.details.log_error.message));
  } finally { db.exec("DROP TRIGGER refuse_log"); }
});

test("artifacts page by line and filter with grep", async () => {
  const artifact = await m.saveArtifact(Array.from({ length: 500 }, (_, i) => `line ${i}${i % 50 === 0 ? " ERROR" : ""}`).join("\n"));
  const page = await m.readArtifact(artifact.artifact_id, { limit: 100 });
  assert.equal(page.total_lines, 500);
  assert.equal(page.next_line, 100);
  const last = await m.readArtifact(artifact.artifact_id, { line: 450, limit: 100 });
  assert.equal(last.next_line, null);
  const errors = await m.readArtifact(artifact.artifact_id, { grep: "ERROR" });
  assert.equal(errors.matched_lines, 10);
  assert.match(errors.content, /^1: line 0 ERROR/);
});

test("artifact reads stream long lines, honour cancellation and reject unsafe grep explicitly", async () => {
  const artifact = await m.saveArtifact("start\n" + "鸿".repeat(2 * 1024 * 1024) + "\nend\n");
  const page = await m.readArtifact(artifact.artifact_id, { line: 1, offset: 65530, limit: 2 });
  assert.equal(page.total_lines, 4);
  assert.equal(page.content, "鸿".repeat(60000));
  assert.equal(page.next_line, 1);
  assert.equal(page.next_offset, 125530);
  const tail = await m.readArtifact(artifact.artifact_id, { line: 2 });
  assert.equal(tail.content, "end\n"); assert.equal(tail.next_line, null);
  await assert.rejects(m.readArtifact(artifact.artifact_id, { grep: "[" }), { code: "INVALID_INPUT" });
  await assert.rejects(m.readArtifact(artifact.artifact_id, { grep: "end" }), /lines above 1 MiB/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(m.readArtifact(artifact.artifact_id, {}, controller.signal), { name: "AbortError" });
  const difficult = await m.saveArtifact("a".repeat(10000) + "!");
  const started = performance.now();
  await assert.rejects(m.readArtifact(difficult.artifact_id, { grep: "(a+)+$" }), /100 ms/);
  assert.ok(performance.now() - started < 1500);
});

test("a failed preflight never advances the job to the compiler", async () => {
  const project = fs.mkdtempSync(path.join(out, "preflight-error-"));
  fs.writeFileSync(path.join(project, "build-profile.json5"), "{ app: { products: [{name:'default'}] }, modules: [] }");
  await m.kvSet(`preflight:${project}`, "{invalid");
  const { job_id } = await m.startJob("build", { project });
  const failed = await m.waitJob(job_id, 5000);
  assert.equal(failed.status, "failed");
  assert.equal(failed.step, "preflight", JSON.stringify(failed));
  assert.deepEqual((await m.jobStatus(job_id, true)).outputs, {});
});

test("checker summaries distinguish dependency scope and retain every diagnostic in a pageable artifact", async () => {
  const root = path.join(out, "project");
  const checked = path.join("entry", "src", "main", "ets", "Main.ets"), dependency = path.join("library", "src", "main", "ets", "Helper.ets");
  const diagnostics = [
    ...Array.from({ length: 65 }, (_, i) => ({ file: dependency, line: i + 1, column: 1, severity: "warning", message: `dependency issue ${i}`, rule: "sample-warning" })),
    { file: path.join(root, checked), line: 1, column: 1, severity: "error", message: "root error" },
    { line: 0, column: 0, severity: "error", message: "project configuration error" },
  ];
  const result = await m.formatCheck({ checkedFiles: [checked], errors: diagnostics, summary: { errorCount: 2, warnCount: 65, fileCount: 1 } }, root, false, true);
  assert.equal(result.files, 1);
  assert.equal(result.total, 67);
  assert.deepEqual(result.scope, { mode: "files", requested_files: 1, diagnostic_files: 2, additional_files: 1, unlocated_issues: 1 });
  assert.equal(result.truncated, true);
  assert.equal(result.issues.length, 50);
  assert.deepEqual(result.issues.slice(0, 2).map((issue) => issue.severity), ["error", "error"]);
  let line = 0, content = "", pages = 0;
  do {
    const page = await m.readArtifact(result.report_artifact, { line, limit: 37 });
    content += page.content + "\n";
    line = page.next_line;
    pages++;
  } while (line !== null);
  assert.ok(pages > 1);
  const report = JSON.parse(content);
  assert.equal(report.issues.length, 67);
  assert.deepEqual(report.checked_files, [checked]);
  assert.equal(report.issues.at(-1).message, "dependency issue 64");
  assert.deepEqual(report.scope, result.scope);
  const match = await m.readArtifact(result.report_artifact, { grep: "dependency issue 64" });
  assert.equal(match.matched_lines, 1);
  const preflight = { errors: result.errors, warnings: result.warnings, files: result.files, scope: "changed", diagnostic_scope: result.scope, report_artifact: result.report_artifact, issues: result.issues.slice(0, 10), source_identity: "checked-source" };
  const settled = m.settlePreflight(preflight, true, "checked-source");
  assert.equal(settled.errors, preflight.errors);
  assert.equal(settled.overruled, undefined);
  assert.deepEqual(settled.issues, preflight.issues);
  assert.equal(settled.source_match, true);
  assert.equal(settled.report_artifact, result.report_artifact);
  assert.deepEqual(settled.diagnostic_scope, result.scope);
  assert.equal(settled.scope, "changed");
  assert.equal(settled.files, 1);
  assert.match(settled.note, /does not establish which static findings it covered/);
  assert.equal(preflight.errors, 2, "Settling a build must not rewrite original findings");
  assert.equal(m.settlePreflight(preflight, false), preflight);
  const clean = await m.formatCheck({ checkedFiles: [], errors: [], summary: { errorCount: 0, warnCount: 0, fileCount: 0 } }, root, false, false);
  assert.deepEqual(clean.scope, { mode: "project", requested_files: null, diagnostic_files: 0, additional_files: 0, unlocated_issues: 0 });
  assert.equal(clean.truncated, false);
});

test("a successful build cannot overrule findings from different or unverified source", () => {
  const preflight = { errors: 1, source_identity: "before-repair", issues: [{ message: "real compiler error" }], report_artifact: "original-report" };
  for (const identity of ["after-repair", null, undefined]) {
    const summary = m.settlePreflight(preflight, true, identity);
    assert.equal(summary.errors, 1);
    assert.equal(summary.overruled, undefined);
    assert.equal(summary.source_match, false);
    assert.deepEqual(summary.issues, preflight.issues);
    assert.equal(summary.report_artifact, preflight.report_artifact);
  }
  const legacy = m.settlePreflight({ errors: 1 }, true, "current-source");
  assert.equal(legacy.overruled, undefined);
  assert.equal(legacy.source_match, false);
});

test("force resume never repeats a protected cloud mutation without a receipt", async () => {
  const db = await m.database(); let runs = 0;
  m.defineJob({ kind: "t_protected", steps: [{ id: "create", effect: true, replay: false, run: async () => { runs++; } }] });
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES('j_protected','t_protected','interrupted','{}',0,0)").run();
  db.prepare("INSERT INTO effects(job_id,step,state,updated) VALUES('j_protected','create','intent',0)").run();
  for (const force of [false, true, true]) {
    await m.resumeJob("j_protected", force);
    const status = await m.waitJob("j_protected", 3000);
    assert.equal(status.status, "needs_input"); assert.equal(status.error.code, "EFFECT_UNCERTAIN");
  }
  assert.equal(runs, 0);
});

test("job status and recovery interrupt a foreign owner only when its PID is gone", async (t) => {
  const db = await m.database(), owner = process.pid + 1;
  const kill = process.kill.bind(process);
  let probeError;
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== owner || signal !== 0) return kill(pid, signal);
    if (probeError) throw Object.assign(new Error(probeError), { code: probeError });
    return true;
  });
  const insert = db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated,owner) VALUES(?,'owner_probe',?,'{}',0,0,?)");
  for (const status of ["running", "queued"]) {
    for (probeError of [undefined, "EPERM", "EACCES", "ESRCH"]) {
      const expected = probeError === "ESRCH" ? "interrupted" : status;
      for (const readFirst of [true, false]) {
        const id = `owner_probe_${status}_${probeError}_${readFirst}`;
        insert.run(id, status, owner);
        if (readFirst) assert.equal((await m.jobStatus(id)).status, expected);
        await m.recoverJobs();
        assert.equal(db.prepare("SELECT status FROM jobs WHERE id=?").get(id).status, expected);
        db.prepare("DELETE FROM jobs WHERE id=?").run(id);
      }
    }
  }
});

test("a job left running by a dead server reads as interrupted and resumes", async () => {
  const db = await m.database();
  let runs = 0;
  m.defineJob({ kind: "t_orphan", steps: [{ id: "a", run: async () => ++runs }] });
  // Owner pid 999999 does not exist: the server that ran it crashed.
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated,owner) VALUES('j_orphan','t_orphan','running','{}',0,0,999999)").run();
  const seen = await m.jobStatus("j_orphan");
  assert.equal(seen.status, "interrupted");
  assert.equal(seen.next.action, "resume");
  await m.resumeJob("j_orphan");
  const result = await m.waitJob("j_orphan", 3000);
  assert.equal(result.status, "succeeded");
  assert.equal(result.timing.active_ms, null, "old attempts are never estimated");
  assert.ok(result.timing.attempt_ms >= 0 && result.timing.attempt_ms < result.elapsed_ms);
  db.prepare("DELETE FROM jobs WHERE id=?").run("j_orphan");
  assert.equal(db.prepare("SELECT * FROM job_timing WHERE job_id=?").get("j_orphan"), undefined);
  assert.equal(runs, 1);
  // Cancel also works on an orphan.
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated,owner) VALUES('j_orphan2','t_orphan','queued','{}',0,0,999999)").run();
  assert.equal((await m.cancelJob("j_orphan2")).status, "cancelled");
});

test("capture notifications coalesce and do not repeatedly scan the artifact directory", async (t) => {
  await m.cleanup();
  const original = fs.promises.opendir;
  const scans = t.mock.method(fs.promises, "opendir", (...args) => original(...args));
  for (let i = 0; i < 20; i++) await m.saveArtifact("small capture");
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(scans.mock.callCount(), 0);
});

test("audit wakeups leave artifact quota scheduling to capture notifications", async (t) => {
  await m.cleanup();
  const db = await m.database(), original = db.prepare.bind(db);
  const queries = t.mock.method(db, "prepare", (sql) => original(sql));
  const quota = () => queries.mock.calls.filter(({ arguments: [sql] }) => /COALESCE\(SUM\(bytes\),0\)/.test(sql)).length;
  await m.appendAudit({ id: "event-only", at: new Date().toISOString() });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(quota(), 0);
  await m.saveArtifact("first");
  await m.saveArtifact("second");
  await new Promise((resolve) => setTimeout(resolve, 1300));
  assert.equal(quota(), 1);
});

test("explicit cleanup observes files created after an earlier discovery snapshot", async (t) => {
  await m.stopCleanup();
  const original = fs.promises.opendir;
  let release, reached;
  const gate = new Promise((r) => { release = r; });
  const paused = new Promise((r) => { reached = r; });
  let held = false;
  t.mock.method(fs.promises, "opendir", async (...args) => {
    const directory = await original(...args);
    if (args[0] !== m.artifactDir() || held) return directory;
    held = true;
    // Freeze the exact directory snapshot, independently of OS enumeration timing.
    const entries = []; for await (const entry of directory) entries.push(entry);
    return { async *[Symbol.asyncIterator]() { reached(); await gate; yield* entries; } };
  });
  const earlier = m.cleanup();
  await paused;
  const stray = path.join(m.artifactDir(), "after-snapshot.txt");
  fs.writeFileSync(stray, "old orphan"); fs.utimesSync(stray, new Date(0), new Date(0));
  const requested = m.cleanup();
  release();
  await Promise.all([earlier, requested]);
  assert.equal(fs.existsSync(stray), false);
});

test("cleanup removes expired job-less artifacts, stray files and old UI tests; keeps recent ones", async () => {
  const db = await m.database();
  const fs = await import("node:fs");
  const path = await import("node:path");
  const old = await m.saveArtifact("old screenshot text");
  const fresh = await m.saveArtifact("fresh");
  db.prepare("UPDATE artifacts SET created=0 WHERE id=?").run(old.artifact_id);
  const dir = m.artifactDir();
  const stray = path.join(dir, "a_stray000000000.txt");
  fs.writeFileSync(stray, "orphan");
  fs.utimesSync(stray, new Date(0), new Date(0));
  db.exec("CREATE TABLE IF NOT EXISTS ui_tests (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL)");
  db.prepare("INSERT OR REPLACE INTO ui_tests VALUES('t_old','{}',0),('t_new','{}',?)").run(Date.now());
  await m.cleanup();
  await assert.rejects(m.readArtifact(old.artifact_id), (e) => e.code === "NOT_FOUND");
  assert.equal((await m.readArtifact(fresh.artifact_id)).content, "fresh");
  assert.equal(fs.existsSync(stray), false);
  assert.deepEqual(db.prepare("SELECT id FROM ui_tests ORDER BY id").all().map((r) => r.id), ["t_new"]);
});

test("exported copies expire with the artifacts; untracked user files are never touched", async () => {
  const db = await m.database();
  const dir = path.join(out, "exports");
  fs.mkdirSync(dir, { recursive: true });
  const files = Object.fromEntries(["expired", "fresh", "untracked", "replaced", "edited"].map((name) => [name, path.join(dir, name)]));
  const write = (name, body) => m.writeExport(files[name], (stage) => fs.promises.writeFile(stage, body));
  for (const name of ["expired", "fresh", "replaced", "edited"]) await write(name, "original");
  fs.writeFileSync(files.untracked, "mine");
  const due = ["expired", "replaced", "edited"].map((name) => fs.realpathSync.native(files[name]));
  const age = db.prepare("UPDATE exported_files SET created=0 WHERE path=?");
  for (const file of due) age.run(file);
  const replacement = path.join(dir, "replacement");
  fs.writeFileSync(replacement, "user replacement");
  fs.renameSync(replacement, files.replaced);
  fs.appendFileSync(files.edited, " with user's edits");
  await m.cleanup();
  assert.equal(fs.existsSync(files.expired), false);
  assert.equal(fs.readFileSync(files.fresh, "utf8"), "original");
  assert.equal(fs.readFileSync(files.untracked, "utf8"), "mine");
  assert.equal(fs.readFileSync(files.replaced, "utf8"), "user replacement");
  assert.equal(fs.readFileSync(files.edited, "utf8"), "original with user's edits");
  for (const file of due) assert.equal(db.prepare("SELECT 1 FROM exported_files WHERE path=?").get(file), undefined);
});

test("a failed export write preserves the prior file and receipt without leaking a partial copy", async () => {
  const dir = path.join(out, "export-failure"), destination = path.join(dir, "shot.jpg");
  await m.writeExport(destination, (stage) => fs.promises.writeFile(stage, "original"));
  const receipt = (await m.database()).prepare("SELECT created,identity FROM exported_files WHERE path=?");
  const original = receipt.get(fs.realpathSync.native(destination));
  assert.ok(original);
  await assert.rejects(m.writeExport(destination, async (stage) => {
    await fs.promises.writeFile(stage, "partial");
    throw new Error("copy failed");
  }), /copy failed/);
  assert.equal(fs.readFileSync(destination, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(dir), ["shot.jpg"]);
  assert.deepEqual(receipt.get(fs.realpathSync.native(destination)), original);
});

test("24-hour expiry applies to active jobs and reads immediately reject expired artifacts", async () => {
  const db = await m.database();
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES('j_active','t_slow','running','{}',0,0)").run();
  const old = await m.saveArtifact("expired media", "text/plain", "j_active");
  db.prepare("UPDATE artifacts SET created=? WHERE id=?").run(Date.now() - 86400000, old.artifact_id);
  const file = db.prepare("SELECT file FROM artifacts WHERE id=?").get(old.artifact_id).file;
  await assert.rejects(m.readArtifact(old.artifact_id), { code: "NOT_FOUND" });
  await m.cleanup();
  assert.equal(fs.existsSync(file), false);
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j_active'").get().status, "running");
});

test("failed deletion is recorded once, skips later sweeps and never recursively removes exports", async (t) => {
  const db = await m.database();
  const directory = path.join(out, "protected-export"), other = path.join(out, "expired-copy");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "user-file"), "keep");
  fs.writeFileSync(other, "delete");
  await m.trackExport(directory);
  await m.trackExport(other);
  db.prepare("UPDATE exported_files SET created=0 WHERE path IN (?,?)").run(directory, other);
  const unlink = fs.unlinkSync;
  const attempts = t.mock.method(fs, "unlinkSync", (file) => unlink(file));
  assert.equal((await m.cleanup()).failed, 1);
  assert.equal(fs.existsSync(path.join(directory, "user-file")), true);
  assert.ok(db.prepare("SELECT 1 FROM exported_files WHERE path=?").get(directory));
  assert.equal(fs.existsSync(other), false);
  assert.equal(db.prepare("SELECT 1 FROM exported_files WHERE path=?").get(other), undefined);
  assert.ok(db.prepare("SELECT code,failed_at FROM retention_failures WHERE path=?").get(directory));
  fs.rmSync(directory, { recursive: true }); // Fix the obstruction; this must not re-enable deletion.
  fs.writeFileSync(directory, "retained for manual cleanup");
  for (let i = 0; i < 3; i++) assert.equal((await m.cleanup()).failed, 0);
  assert.equal(attempts.mock.calls.filter((call) => call.arguments[0] === directory).length, 1);
  assert.equal(fs.readFileSync(directory, "utf8"), "retained for manual cleanup");
  // A newly generated export has a new lifetime, not an automatic retry of the failed output.
  await m.trackExport(directory);
  assert.equal(db.prepare("SELECT 1 FROM retention_failures WHERE path=?").get(directory), undefined);
  assert.ok(fs.existsSync(directory));
  db.prepare("UPDATE exported_files SET created=0 WHERE path=?").run(directory);
  assert.equal((await m.cleanup()).failed, 0);
  assert.equal(db.prepare("SELECT 1 FROM exported_files WHERE path=?").get(directory), undefined);
  assert.equal(fs.existsSync(directory), false);
});

test("failed artifacts and crash leftovers are excluded from every cleanup path and the byte quota", async (t) => {
  const db = await m.database();
  const old = await m.saveArtifact("blocked media"), fresh = await m.saveArtifact("fresh media");
  const file = db.prepare("SELECT file FROM artifacts WHERE id=?").get(old.artifact_id).file;
  const orphan = path.join(m.artifactDir(), "failed-orphan.mp4");
  fs.writeFileSync(orphan, "unfinished recording");
  fs.utimesSync(orphan, new Date(0), new Date(0));
  db.prepare("UPDATE artifacts SET created=0,bytes=? WHERE id=?").run(600 * 1024 * 1024, old.artifact_id);
  const unlink = fs.promises.unlink;
  const attempts = t.mock.method(fs.promises, "unlink", async (name) => {
    if (name === file || name === orphan) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
    await unlink(name);
  });
  assert.equal((await m.cleanup()).failed, 2);
  for (let i = 0; i < 3; i++) assert.equal((await m.cleanup()).failed, 0);
  for (const name of [file, orphan]) {
    assert.equal(attempts.mock.calls.filter((call) => call.arguments[0] === name).length, 1);
    assert.equal(db.prepare("SELECT code FROM retention_failures WHERE path=?").get(name).code, "EACCES");
    assert.ok(fs.existsSync(name));
  }
  assert.equal((await m.readArtifact(fresh.artifact_id)).content, "fresh media");
  await m.commitArtifact(old.artifact_id, file, "text/plain");
  assert.equal(db.prepare("SELECT 1 FROM retention_failures WHERE path=?").get(file), undefined);
  assert.equal((await m.readArtifact(old.artifact_id)).content, "blocked media");
});

test("byte quota evicts oldest files and retains recent files without reading media content", async () => {
  const db = await m.database(), files = [];
  try {
    for (let i = 0; i < 3; i++) {
      const item = m.artifactPath("video/mp4");
      fs.closeSync(fs.openSync(item.file, "w"));
      fs.truncateSync(item.file, 200 * 1024 * 1024); // Sparse fixture: real size, no large allocation.
      await m.commitArtifact(item.id, item.file, "video/mp4");
      db.prepare("UPDATE artifacts SET created=? WHERE id=?").run(Date.now() - 3000 + i * 1000, item.id);
      files.push(item);
    }
    await m.cleanup();
    assert.deepEqual(files.map(({ file }) => fs.existsSync(file)), [false, true, true]);
  } finally {
    for (const { id, file } of files) {
      fs.rmSync(file, { force: true });
      db.prepare("DELETE FROM artifacts WHERE id=?").run(id);
    }
  }
});

test("an export refreshed during a cleanup batch keeps its new file and retention record", async (t) => {
  const db = await m.database();
  const dir = fs.realpathSync.native(out), exports = Array.from({ length: 65 }, (_, i) => path.join(dir, `refresh-${String(i).padStart(2, "0")}.mp4`));
  for (const file of exports) { fs.writeFileSync(file, "old"); await m.trackExport(file); }
  db.prepare("UPDATE exported_files SET created=0 WHERE path LIKE ?").run(path.join(dir, "refresh-%.mp4"));
  const first = exports[0], refreshed = exports.at(-1), unlink = fs.unlinkSync;
  let refresh;
  t.mock.method(fs, "unlinkSync", (file) => {
    unlink(file);
    if (file === first) {
      refresh = m.writeExport(refreshed, (stage) => fs.writeFileSync(stage, "new capture"));
    }
  });
  await m.cleanup();
  await refresh;
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(refreshed, "utf8"), "new capture");
  assert.ok(db.prepare("SELECT created FROM exported_files WHERE path=?").get(refreshed).created > Date.now() - 5000);
});

test("managed storage retains current, rollback and live work; expires repair copies without following links", async () => {
  const kb = path.join(out, "kb"), backups = path.join(out, "backups");
  const keep = path.join(out, "keep-user-data");
  fs.mkdirSync(keep); fs.writeFileSync(path.join(keep, "user.txt"), "keep");
  const current = "current-1234567890abcdef", previous = "previous-1234567890abcdef", orphan = "orphan-1234567890abcdef";
  for (const name of [current, previous, orphan, "unmanaged", ".tmp-aabb", ".upstream-ccdd", ".unknown"]) {
    fs.mkdirSync(path.join(kb, name), { recursive: true });
    fs.writeFileSync(path.join(kb, name, "data"), name);
    fs.utimesSync(path.join(kb, name), new Date(0), new Date(0));
  }
  fs.writeFileSync(path.join(kb, "current.json"), JSON.stringify({ version: "current", directory: current, previous }));
  for (const name of ["expired", "fresh", "busy"]) {
    fs.mkdirSync(path.join(backups, name), { recursive: true });
    fs.writeFileSync(path.join(backups, name, "copy"), name);
  }
  fs.symlinkSync(keep, path.join(backups, "expired", "link"), process.platform === "win32" ? "junction" : "dir");
  for (const name of ["expired", "busy"]) fs.utimesSync(path.join(backups, name), new Date(0), new Date(0));
  const damaged = path.join(out, "state.db.corrupt-old");
  fs.writeFileSync(damaged, "old recovery copy"); fs.utimesSync(damaged, new Date(0), new Date(0));
  const recovery = path.join(out, `state.db.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  fs.writeFileSync(recovery, "just recovered, original mtime was old"); fs.utimesSync(recovery, new Date(0), new Date(0));
  const releases = await m.storageGuard((db) => [m.pinStorage(db, path.join(backups, "busy")), m.pinStorage(db, path.join(kb, ".upstream-ccdd"))]);
  try {
    assert.equal((await m.collectStorage()).failed, 0);
    for (const name of [current, previous, "unmanaged", ".upstream-ccdd", ".unknown"]) assert.ok(fs.existsSync(path.join(kb, name)));
    for (const name of [orphan, ".tmp-aabb"]) assert.equal(fs.existsSync(path.join(kb, name)), false);
    assert.equal(fs.existsSync(path.join(backups, "expired")), false);
    assert.equal(fs.readFileSync(damaged, "utf8"), "old recovery copy");
    assert.ok(fs.existsSync(recovery), "Database copies are outside managed temporary storage");
    assert.ok(fs.existsSync(path.join(backups, "busy")));
    assert.ok(fs.existsSync(path.join(backups, "fresh")));
    assert.equal(fs.readFileSync(path.join(keep, "user.txt"), "utf8"), "keep");
    for (const release of releases) await release();
    assert.equal((await m.collectStorage()).failed, 0);
    assert.equal(fs.existsSync(path.join(backups, "busy")), false);
    assert.equal(fs.existsSync(path.join(kb, ".upstream-ccdd")), false);
  } finally {
    for (const release of releases) await release();
    for (const dir of [kb, backups, keep]) fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(damaged, { force: true });
    fs.rmSync(recovery, { force: true });
  }
});

test("failed knowledge/backup trees are persisted once and skipped before any later directory traversal", async (t) => {
  const roots = [path.join(out, "kb", "failed-pack-1234567890abcdef"), path.join(out, "backups", "failed-repair")];
  for (const dir of roots) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "blocked"), "keep"); fs.utimesSync(dir, new Date(0), new Date(0)); }
  roots.forEach((dir, i) => { roots[i] = canonicalPath(dir); });
  const unlink = fs.promises.unlink;
  const attempts = t.mock.method(fs.promises, "unlink", async (file) => {
    if (roots.includes(path.dirname(file))) throw Object.assign(new Error("Access denied"), { code: "EACCES" });
    return unlink(file);
  });
  try {
    assert.equal((await m.collectStorage()).failed, 2, JSON.stringify({ roots, unlinks: attempts.mock.calls.map((c) => c.arguments[0]) }));
    const count = attempts.mock.callCount();
    const opendir = fs.promises.opendir, scans = t.mock.method(fs.promises, "opendir", (...args) => opendir(...args));
    for (let i = 0; i < 3; i++) assert.equal((await m.collectStorage()).failed, 0);
    assert.equal(attempts.mock.callCount(), count);
    assert.equal(scans.mock.calls.filter((call) => roots.includes(call.arguments[0])).length, 0);
    const db = await m.database();
    for (const dir of roots) assert.equal(db.prepare("SELECT code FROM retention_failures WHERE path=?").get(dir).code, "EACCES");
    attempts.mock.restore();
    fs.rmSync(roots[1], { recursive: true }); // Manual removal, followed by a genuinely new repair operation.
    await m.temporaryStorage(roots[1], async () => { fs.writeFileSync(path.join(roots[1], "new-copy"), "new lifetime"); });
    assert.equal(fs.existsSync(roots[1]), false);
    assert.equal(db.prepare("SELECT 1 FROM retention_failures WHERE path=?").get(roots[1]), undefined);
  } finally { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a pointer change waits for an older sweep then collects the newly unreferenced pack", async (t) => {
  await m.stopCleanup();
  const kb = path.join(out, "kb"), backups = path.join(out, "backups");
  const old = path.join(kb, "before-change-1234567890abcdef"), current = path.join(kb, "after-change-1234567890abcdef");
  for (const dir of [old, current, backups]) fs.mkdirSync(dir, { recursive: true });
  const pointer = path.join(kb, "current.json");
  fs.writeFileSync(pointer, JSON.stringify({ version: "before-change", directory: path.basename(old), previous: path.basename(current) }));
  let resume, reached;
  const barrier = new Promise((resolve) => { resume = resolve; });
  const paused = new Promise((resolve) => { reached = resolve; });
  const opendir = fs.promises.opendir;
  let held = false, scans = 0;
  t.mock.method(fs.promises, "opendir", async (dir, ...args) => {
    if (dir === canonicalPath(kb)) scans++;
    if (dir === canonicalPath(backups) && !held) { held = true; reached(); await barrier; }
    return opendir(dir, ...args);
  });
  let first, second;
  try {
    first = m.collectStorage();
    await Promise.race([paused, first.then(() => { throw new Error("Sweep finished before reaching the controlled pointer-change boundary"); })]);
    fs.writeFileSync(pointer, JSON.stringify({ version: "after-change", directory: path.basename(current), previous: null }));
    m.requestStorageCleanup();
    second = m.collectStorage(true);
    resume(); await second;
    assert.equal(fs.existsSync(old), false, "The old sweep already passed kb before the pointer changed");
    assert.equal(fs.existsSync(current), true);
    assert.equal(scans, 2, "One follow-up scan, not a retry loop");
  } finally {
    resume(); await first; if (second) await second;
    for (const dir of [kb, backups]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a claimed deletion refuses new users and a temporary repair workspace is removed on failure", async (t) => {
  const dir = path.join(out, "backups", "claimed"), file = path.join(dir, "copy");
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, "x");
  let entered, resume;
  const started = new Promise((r) => entered = r), pause = new Promise((r) => resume = r);
  const unlink = fs.promises.unlink;
  const canonicalFile = canonicalPath(file);
  t.mock.method(fs.promises, "unlink", async (name) => { if (name === canonicalFile) { entered(); await pause; } return unlink(name); });
  const removing = m.removeStorage(dir);
  try {
    await Promise.race([started, removing.then(() => assert.fail("Deletion completed without reaching the intended file gate"))]);
    await assert.rejects(m.storageGuard((db) => m.pinStorage(db, file)), { code: "RESOURCE_BUSY" });
    await assert.rejects(m.writeState(file, { moduleRoot: out }), { code: "RESOURCE_BUSY" });
  } finally { resume(); await removing; }
  assert.equal(fs.existsSync(dir), false);
  await assert.rejects(m.temporaryStorage(dir, async () => { fs.writeFileSync(file, "temporary"); throw new Error("repair failed"); }), /repair failed/);
  assert.equal(fs.existsSync(dir), false);
});

test("shutdown cancels pending deadlines and later writes cannot rearm cleanup", async () => {
  const db = await m.database();
  const item = await m.saveArtifact("finish shutdown first");
  const file = db.prepare("SELECT file FROM artifacts WHERE id=?").get(item.artifact_id).file;
  db.prepare("UPDATE artifacts SET created=0 WHERE id=?").run(item.artifact_id);
  m.scheduleCleanup();
  await m.stopCleanup();
  m.scheduleCleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(file));
});

test("managed deletion failures remain excluded in a fresh MCP process", async (t) => {
  const roots = [path.join(out, "kb", "restart-failed-pack-1234567890abcdef"), path.join(out, "backups", "restart-failed-repair")];
  for (const dir of roots) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "blocked"), "manual cleanup only"); fs.utimesSync(dir, new Date(0), new Date(0)); }
  const canonical = roots.map(canonicalPath), unlink = fs.promises.unlink;
  const fault = t.mock.method(fs.promises, "unlink", (file) => canonical.includes(path.dirname(file))
    ? Promise.reject(Object.assign(new Error("Access denied"), { code: "EACCES" })) : unlink(file));
  assert.equal((await m.collectStorage()).failed, 2);
  fault.mock.restore();
  const removable = path.join(out, "kb", "restart-orphan-1234567890abcdef");
  fs.mkdirSync(removable); fs.writeFileSync(path.join(removable, "data"), "remove");
  await m.stopCleanup(); m.closeDatabase();
  const client = connect({ DEVECO_STATE_DIR: out, DEVECO_CONFIG: undefined });
  try {
    await client.initialize();
    const started = Date.now();
    while (fs.existsSync(removable) && Date.now() - started < 5000) {
      await client.request("ping", {}, 1000);
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.existsSync(removable), false);
    for (const dir of roots) assert.equal(fs.readFileSync(path.join(dir, "blocked"), "utf8"), "manual cleanup only");
    assert.doesNotMatch(client.stderr, /\[retention\]/);
  } finally { await client.close(); }
});

test("simultaneous resume claims once and cancellation retains the original runner", async () => {
  const db = await m.database(); let executions = 0, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  m.defineJob({ kind: "t_resume_race", steps: [{ id: "wait", run: async (ctx) => {
    executions++; entered();
    await new Promise((resolve, reject) => { if (ctx.signal.aborted) reject(ctx.signal.reason); else ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }); });
  } }] });
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES('j_race','t_resume_race','interrupted','{}',0,0)").run();
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => m.resumeJob("j_race")));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  await started; assert.equal(executions, 1);
  assert.equal((await m.jobStatus("j_race")).status, "running");
  assert.equal((await m.cancelJob("j_race")).status, "cancelled");
  assert.equal(executions, 1);
});

test("artifact cursors advance and reconstruct every selected line across Unicode page boundaries", async () => {
  const json = JSON.stringify({ evidence: "x".repeat(59985) + "😀" + "尾".repeat(90000) });
  const cases = [json, "", "\n", ...[59998, 59999, 60000, 60001].map(n => "\n" + "x".repeat(n) + "🌏尾\nhit\n")];
  for (const original of cases) {
    const saved = await m.saveArtifact(original, original === json ? "application/json" : "text/plain");
    const lines = original.split("\n");
    for (const grep of [undefined, "尾|hit"]) for (const limit of [1, 3]) {
      const expected = grep ? lines.map((s, i) => `${i + 1}: ${s}`).filter(s => /尾|hit/.test(s)) : lines;
      let line = 0, offset = 0, content = "", pages = 0;
      do {
        const page = await m.readArtifact(saved.artifact_id, { line, offset, limit, grep });
        assert.equal(page.total_lines, lines.length);
        if (grep) assert.equal(page.matched_lines, expected.length);
        assert.ok(page.content.length <= 60000 && page.content.isWellFormed());
        if (pages++ && offset === 0) content += "\n";
        content += page.content;
        assert.ok(page.next_line === null || page.next_line > line || (page.next_line === line && page.next_offset > offset));
        line = page.next_line; offset = page.next_offset;
        assert.ok(pages <= 10, "generated inputs need at most ten pages");
      } while (line !== null);
      assert.equal(content, expected.join("\n"));
      if (original === json && !grep) {
        assert.ok(pages >= 3);
        assert.deepEqual(JSON.parse(content), JSON.parse(original));
      }
    }
  }
});

test("actual deploy and flow workflows refuse uncertain effects even under forced resume", async () => {
  const isolated = `${bundle}-effects.mjs`;
  const runner = await importFixture(isolated, {stdin:{contents:`import ${JSON.stringify(path.resolve("src/jobs.ts"))};export * from ${JSON.stringify(path.resolve("src/core/jobs.ts"))};export {closeDatabase} from ${JSON.stringify(path.resolve("src/core/db.ts"))};export {stopCleanup} from ${JSON.stringify(path.resolve("src/core/artifacts.ts"))};`,resolveDir:process.cwd()},plugins:[{name:"offline-resource-boundary",setup(b){
    b.onResolve({filter:/operations\.js$/},a=>a.importer.replaceAll("\\","/").endsWith("/core/jobs.ts")?{path:"operations",namespace:"fixture"}:undefined);
    b.onLoad({filter:/.*/,namespace:"fixture"},()=>({contents:"export const withOperation=async(_name,_input,_signal,fn)=>fn();"}));
  }}]});
  try {
    const db = await m.database();
    const cases = [
      {kind:"deploy",step:"install",outputs:{target:{target:"offline"},select:{modules:["entry"]},uninstall:null}},
      {kind:"deploy",step:"flow",outputs:{target:{target:"offline"},select:{modules:["entry"]},uninstall:null,install:{installed:true},launch:{started:true}}},
      {kind:"flow_replay",step:"replay",outputs:{}},
    ];
    for (const [i,c] of cases.entries()) {
      const id=`j_real_effect_${i}`, input={project:path.join(out,"missing-project"),target:"offline",then_flow:"dangerous-path"};
      db.prepare("INSERT INTO jobs(id,kind,status,input,outputs,created,updated) VALUES(?,?,'interrupted',?,?,0,0)").run(id,c.kind,JSON.stringify(input),JSON.stringify(c.outputs));
      db.prepare("INSERT INTO effects(job_id,step,state,updated) VALUES(?,?,'intent',0)").run(id,c.step);
      await runner.resumeJob(id,true);const result=await runner.waitJob(id,3000);
      assert.equal(result.status,"needs_input",JSON.stringify(result));assert.equal(result.error.code,"EFFECT_UNCERTAIN");assert.equal(result.error.details.step,c.step);
      assert.equal(db.prepare("SELECT state FROM effects WHERE job_id=? AND step=?").get(id,c.step).state,"intent");
    }
  } finally {await runner.stopCleanup();runner.closeDatabase();fs.rmSync(isolated,{force:true});}
});

test("actual auto-deploy binds its baseline to every selected module target", async () => {
  const isolated = `${bundle}-hot-selection.mjs`, projectRoot = path.join(out, "hot-selection");
  const definitions = globalThis.__hotSelectionJobs = new Map();
  const hp = await importFixture(isolated, { stdin: { contents: `import ${JSON.stringify(path.resolve("src/jobs.ts"))};export * from ${JSON.stringify(path.resolve("src/domains/hotpath.ts"))};export {closeDatabase} from ${JSON.stringify(path.resolve("src/core/db.ts"))};`, resolveDir: process.cwd() },
    plugins: [{ name: "hot-device-compiler-boundary", setup(b) {
      b.onResolve({ filter: /(?:core\/jobs|domains\/(?:device|hotreload))\.js$/ }, (a) => a.importer.replaceAll("\\", "/").endsWith("/src/jobs.ts") ? { path: a.path, namespace: "hot-fixture" } : undefined);
      b.onLoad({ filter: /.*/, namespace: "hot-fixture" }, (a) => ({ contents: a.path.includes("core/jobs")
        ? "export const defineJob=d=>globalThis.__hotSelectionJobs.set(d.kind,d);export const startJob=()=>{throw Error('unexpected start')};export const waitJob=startJob,cancelJob=startJob,jobStatus=startJob;"
        : a.path.includes("hotreload") ? "export const recordBaseline=async(project,_module,_bundle,_target,signal)=>{const hp=await import('./src/domains/hotpath.ts');const snapshot=await hp.scanHotProject(project,signal);return {snapshot,identity:hp.hotIdentity(snapshot),install:'100:200'}};export const applyHotReload=(_p,_m,_s,_l,o)=>{if(o.process?.install!=='100:200'||o.process.pid!==123)throw Error('missing process receipt');throw Error('unexpected hot compile')};"
          : "export const uninstall=async()=>{if(globalThis.__uninstallFailure)throw new Error('uninstall rejected');return {uninstalled:false,reason:'not_installed'}};export const installStamp=async()=> '100:200';export const installedProcess=async()=>({install:'100:200',pid:123});",
        resolveDir: process.cwd() }));
    } }] });
  try {
    fs.mkdirSync(path.join(projectRoot, "AppScope"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "AppScope/app.json5"), JSON.stringify({ app: { bundleName: "com.devecomcp.selection" } }));
    fs.writeFileSync(path.join(projectRoot, "build-profile.json5"), JSON.stringify({ app: { products: [{ name: "default" }] }, modules: [
      { name: "entry", srcPath: "./entry", targets: [{ name: "default", applyToProducts: ["default"] }] },
      { name: "feature", srcPath: "./feature", targets: ["default", "custom"].map((name) => ({ name, applyToProducts: ["default"] })) },
    ] }));
    for (const type of ["entry", "feature"]) {
      const dir = path.join(projectRoot, type, "src/main/ets"); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "Index.ets"), "export const value = 1;");
      fs.writeFileSync(path.join(dir, "../module.json5"), JSON.stringify({ module: { name: type, type, deviceTypes: ["phone"], abilities: [{ name: "EntryAbility" }] } }));
    }
    const steps = definitions.get("build_run").steps, step = (id) => steps.find((s) => s.id === id);
    const ctx = { input: { project: projectRoot }, outputs: { target: { target: "offline", device_type: "phone" } }, signal: new AbortController().signal, log() {} };
    const select = async (modules) => { ctx.input.modules = modules; ctx.outputs.select = await step("select").run(ctx); };
    const file = hp.stateFile(out, projectRoot, "offline");
    const build = definitions.get("build_run"), deploy = definitions.get("deploy");
    for (const [input, reason] of [
      [{ run_mode: "full" }, /run_mode=full/], [{ mode: "release" }, /only debug/],
      [{ hot_reload: true }, /manual patch baseline/], [{ signing_config: "local" }, /signing_config/],
      [{ uninstall_first: true }, /uninstall_first/], [{ debug_line: true }, /debug_line/],
    ]) {
      const request = { ...ctx, input: { ...ctx.input, ...input } };
      assert.equal(step("hot").when(request), false);
      const selection = await step("select").run(request);
      const summary = build.summarize({ select: selection, hot: null }, request.input);
      assert.equal(summary.path, "full");
      assert.match(summary.selection_reason, reason);
    }
    const packages = await deploy.steps.find(s => s.id === "select").run(ctx);
    assert.equal(deploy.summarize({ select: packages }, ctx.input).path, "deploy");
    assert.match(packages.deployment.selection_reason, /existing packages/);
    for (const [before, after] of [
      [["entry"], ["entry", "feature"]], [["entry", "feature"], ["entry"]],
      [["entry", "feature@default"], ["entry", "feature@custom"]],
    ]) {
      fs.rmSync(file, { force: true }); await select(before);
      await step("baseline").run(ctx); assert.equal((await step("baseline").run(ctx)).recorded, true);
      const saved = hp.readState(file);
      assert.deepEqual(saved.modules.map((m) => `${m.name}@${m.target}`), before.map((name) => name.includes("@") ? name : `${name}@default`));
      const unchanged = build.summarize({ ...ctx.outputs, hot: await step("hot").run(ctx), install: null }, ctx.input);
      assert.equal(unchanged.path, "relaunch");
      assert.match(unchanged.selection_reason, /unchanged/);
      assert.equal(unchanged.installed, null);
      await select(after); ctx.outputs.hot = await step("hot").run(ctx);
      assert.equal(ctx.outputs.hot.path, "full"); assert.match(ctx.outputs.hot.selection_reason, /module selection/);
      assert.equal(step("build").when(ctx), true); assert.equal(step("install").when(ctx), true);
      await hp.writeState(file, { ...saved, modules: undefined });
      const invalid = fs.readFileSync(file);
      await assert.rejects(step("hot").run(ctx), { code: "BASELINE_INVALID" });
      assert.deepEqual(fs.readFileSync(file), invalid, "invalid state cannot trigger deployment or be replaced silently");
      await hp.writeState(file, saved);
      delete ctx.outputs.hot;
    }
    await select(["entry"]);
    await step("baseline").run(ctx);
    ctx.input.ability = "EntryAbility";
    fs.writeFileSync(path.join(projectRoot, "entry/src/main/ets/Index.ets"), "export const value = 222;");
    assert.equal(step("hot").replay, false);
    const flow = { version: 2, id: "open", name: "Open", start: { mode: "restart" },
      app: { bundleName: "com.devecomcp.selection", module: "entry", ability: "EntryAbility" },
      steps: [{ id: "ready", action: "waitVisible", selector: { key: "Ready" } }] };
    await m.writeFlow(projectRoot, flow);
    const smart = { ...ctx, input: { ...ctx.input, smart: "auto", then_flow: flow.id,
      _flow_hash: m.prepareReplay(projectRoot, flow.id) }, outputs: { target: ctx.outputs.target } };
    smart.outputs.select = await step("select").run(smart);
    const beforePatch = fs.readFileSync(file);
    await m.writeFlow(projectRoot, { ...flow, name: "Updated during build" });
    await assert.rejects(step("hot").run(smart), { code: "CONFLICT", message: /Flow changed/ });
    assert.deepEqual(fs.readFileSync(file), beforePatch, "a changed flow must stop before a pending patch is recorded");
    await assert.rejects(step("hot").run(ctx), /unexpected hot compile/);
    assert.equal(hp.readState(file).pending, true);
    await assert.rejects(step("hot").run(ctx), { code: "EFFECT_UNCERTAIN" });
    assert.equal(hp.readState(file).pending, true, "a failed auto patch cannot trigger a full deploy on the next call");
    hp.clearState(projectRoot, "offline");
    assert.equal(hp.readState(file), undefined);
    fs.writeFileSync(file, "{");
    await assert.rejects(step("hot").run(ctx), { code: "BASELINE_INVALID" });
    const unverified = { ...ctx, input: { ...ctx.input, uninstall_first: true, hot_reload: true },
      outputs: { ...ctx.outputs, build: { hot_input_issue: "dangling input" } } };
    for (const id of ["uninstall", "install"]) await assert.rejects(step(id).run(unverified),
      { code: "BASELINE_INCOMPATIBLE", details: { installed: false, reason: "dangling input" } });
    let installed=0;const uninstallStep=step("uninstall");assert.equal(uninstallStep.replay,false);
    m.defineJob({kind:'t_actual_uninstall',steps:[{id:'target',run:async()=>({target:'offline'})},uninstallStep,{id:'install',run:async()=>{installed++;return {installed:true}}}]});
    globalThis.__uninstallFailure=true;
    try{const failed=await m.startJob('t_actual_uninstall',{project:projectRoot,uninstall_first:true});assert.equal((await m.waitJob(failed.job_id,2000)).status,'failed');assert.equal(installed,0)}finally{delete globalThis.__uninstallFailure}
    const missing=await m.startJob('t_actual_uninstall',{project:projectRoot,uninstall_first:true});assert.equal((await m.waitJob(missing.job_id,2000)).status,'succeeded');assert.equal(installed,1);
  } finally { hp.closeDatabase(); fs.rmSync(isolated, { force: true }); delete globalThis.__hotSelectionJobs; }
});

test("two independent processes cannot resume one job twice", async () => {
  const db=await m.database(), id="j_cross_process_resume", marker=path.join(out,"resume-executions");
  db.prepare("INSERT INTO jobs(id,kind,status,input,created,updated) VALUES(?,'t_cross_resume','interrupted','{}',0,0)").run(id);
  const code=`import fs from 'node:fs';const m=await import(${JSON.stringify(pathToFileURL(bundle).href)});m.defineJob({kind:'t_cross_resume',steps:[{id:'effect',run:async()=>{fs.appendFileSync(${JSON.stringify(marker)},String(process.pid)+'\\n');await new Promise(r=>setTimeout(r,500));return 'done'}}]});process.stdout.write('ready\\n');process.stdin.once('data',async()=>{try{await m.resumeJob(${JSON.stringify(id)});await m.waitJob(${JSON.stringify(id)},3000)}catch(e){if(!['CONFLICT','INVALID_INPUT'].includes(e.code))process.exitCode=1}finally{await m.stopCleanup();m.closeDatabase();process.stdin.destroy()}});`;
  const children=Array.from({length:2},()=>spawn(process.execPath,["--input-type=module","-e",code],{stdio:["pipe","pipe","pipe"],env:process.env}));
  const closed=children.map(c=>once(c,"close"));
  try {
    await Promise.all(children.map(c=>new Promise((resolve,reject)=>{c.stdout.once("data",resolve);c.once("error",reject)})));
    for(const c of children)c.stdin.end("resume");
    for(const end of closed)assert.deepEqual(await end,[0,null]);
    assert.equal(fs.readFileSync(marker,"utf8").trim().split("\n").length,1);
    assert.equal((await m.jobStatus(id)).status,"succeeded");
  } finally {for(const c of children)if(c.exitCode===null)c.kill("SIGKILL");await Promise.all(closed);}
});


test('stored test logs propagate missing evidence and invalid grep',async()=>{
  const db=await m.database();db.exec('CREATE TABLE IF NOT EXISTS ui_tests (id TEXT PRIMARY KEY,data TEXT NOT NULL,updated INTEGER NOT NULL)');
  const artifact=await m.saveArtifact('recorded log','text/plain');
  const put=logs=>db.prepare('INSERT OR REPLACE INTO ui_tests VALUES(?,?,?)').run('test-logs',JSON.stringify({id:'test-logs',logs}),Date.now());
  put([artifact.artifact_id]);await assert.rejects(m.testLog('test-logs',{grep:'['}),{code:'INVALID_INPUT'});
  put([artifact.artifact_id,'a_0000000000000000']);await assert.rejects(m.testLog('test-logs',{}),{code:'NOT_FOUND'});
  put([artifact.artifact_id]);await assert.rejects(m.testLog('test-logs',{},AbortSignal.abort()),{name:'AbortError'});
});

test('job list and wait project only state until the final status response',async(t)=>{
  const db=await m.database(), prepare=db.prepare.bind(db), queries=[];
  const id='projection-job', now=Date.now();
  db.prepare('INSERT INTO jobs(id,kind,status,input,outputs,owner,created,updated) VALUES(?,?,?,?,?,?,?,?)').run(id,'t_ok','running','{}',JSON.stringify({large:'x'.repeat(1024*1024)}),process.ppid,now,now);
  const mock=t.mock.method(db,'prepare',sql=>{queries.push(sql);return prepare(sql)});
  try{
    await m.listJobs(1,'running');assert.equal(queries.filter(q=>/^SELECT.*FROM jobs/i.test(q)).length,1);assert.ok(!queries.some(q=>/SELECT \*/i.test(q)));
    queries.length=0;await m.waitJob(id,550);
    const statusQueries = queries.filter(q=>/ FROM jobs\b.* WHERE (?:jobs\.)?id=\?/s.test(q));
    assert.ok(statusQueries.every(q=>!/(?:\*|\binput\b|\boutputs\b)/.test(q)), "ordinary wait/status never loads checkpoints");
    assert.equal(queries.filter(q=>/result,error\b.* FROM jobs/s.test(q)).length, 1, "only the final status reads the result");
    assert.ok(queries.filter(q=>/SELECT id,kind,status/.test(q)).length>=3);
    queries.length=0;await m.jobStatus(id,true);
    assert.equal(queries.filter(q=>/SELECT (?:jobs\.)?\*.* FROM jobs/s.test(q)).length,1,"explicit detail loads the durable checkpoints");
  }finally{mock.mock.restore();db.prepare('DELETE FROM jobs WHERE id=?').run(id)}
});

test("verify verdicts survive the 64 KiB result boundary for immediate and deferred reads", async () => {
  m.defineJob({ kind: "verify", steps: [{ id: "verify", run: async ({ input }) => input.report }], summarize: o => o.verify });
  const signal = new AbortController().signal;
  for (const verdict of ["passed", "failed", "blocked", "inconclusive", "not_run", "recorded"]) {
    for (const extra of [0, 1]) {
      const report = { verdict, scope: "full-plan", evidence: { manifest: "manifest.json" }, report_artifact: "a_report", impact: ["界".repeat(10000)] };
      report.impact[0] += "x".repeat(64 * 1024 + extra - Buffer.byteLength(JSON.stringify(report)));
      const { job_id, result, status } = await m.startAndWait("verify", { report }, undefined, 5000, signal);
      assert.equal(status, "succeeded");
      assert.equal(result.verdict, verdict);
      assert.equal(result.scope, report.scope);
      assert.deepEqual(result.evidence, report.evidence);
      assert.equal(result.report_artifact, report.report_artifact);
      if (extra) {
        assert.ok(result.result_artifact);
        assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024);
        assert.deepEqual(JSON.parse((await m.readArtifact(result.result_artifact)).content), report);
      } else assert.deepEqual(result, report);
      for (const action of ["wait", "status"]) {
        const deferred = await m.jobTool.handler({ action, job_id }, { signal });
        assert.deepEqual(deferred.result, result);
      }
    }
  }
});

test("preview inputs stay out of SQLite and large receipts preserve saved images for direct and deferred waits", async () => {
  const signal = new AbortController().signal, db = await m.database();
  const data = { title: "private-preview-sample-alpha", count: 12 };
  const variants = [{ id: "first", data: { title: "private-preview-sample-beta" } }, { id: "second" }];
  const final = m.encodePng(2, 2, Uint8Array.of(1, 2, 3, 4)), intermediate = m.encodePng(2, 2, Uint8Array.of(5, 6, 7, 8));
  // Exercise the real journal, artifact store and both tool wait paths without a platform SDK.
  m.defineJob({ kind: "preview", steps: [{ id: "render", effect: true, replay: false, async run({ input, job_id }) {
    if (input.session === "close") return { session_id: input.session_id, closed: true };
    assert.deepEqual(input.data, data);
    assert.deepEqual(input.variants, variants);
    return { frames: [
      { variant: "first", step: 0 },
      { variant: "first", step: 1, ...await m.saveArtifact(intermediate, "image/png", job_id) },
      { variant: "second", step: 0, ...await m.saveArtifact(final, "image/png", job_id), findings: "界".repeat(input.large ? 24000 : 1) },
    ] };
  } }], summarize: outputs => outputs.render });
  const wait = job_id => m.jobTool.handler({ action: "wait", job_id, wait: 5000 }, { signal });
  for (const large of [false, true]) {
    const key = "preview-key-" + large, input = { data, variants, large };
    const direct = await m.startAndWait("preview", input, key, 5000, signal);
    assert.equal(direct.status, "succeeded");
    assert.equal(direct._image.data, final.toString("base64"));
    assert.equal(Boolean(direct.result.result_artifact), large);
    assert.deepEqual(direct.result.frames.filter(f => f.artifact_id).map(f => [f.variant, f.step]), [["first", 1], ["second", 0]]);
    const first = direct.result.frames.find(f => f.variant === "first" && f.step === 1);
    assert.equal((await m.readArtifact(first.artifact_id)).image, intermediate.toString("base64"));
    const { job_id } = direct;
    assert.equal((await m.startJob("preview", { ...input, data: { count: data.count, title: data.title } }, key)).deduplicated, true);
    await assert.rejects(m.startJob("preview", { ...input, data: { ...data, count: 13 } }, key), { code: "CONFLICT" });
    await assert.rejects(m.startJob("preview", { ...input, variants: [{ ...variants[0], data: {} }] }, key), { code: "CONFLICT" });
    for (let i = 0; i < 2; i++) {
      const deferred = await wait(job_id);
      assert.deepEqual(deferred.result, direct.result);
      assert.deepEqual(deferred._image, direct._image);
    }
    assert.equal(db.prepare("SELECT count(*) n FROM artifacts WHERE job_id=?").get(job_id).n, large ? 3 : 2);
    const last = direct.result.frames.at(-1).artifact_id;
    fs.unlinkSync(db.prepare("SELECT file FROM artifacts WHERE id=?").get(last).file);
    await assert.rejects(wait(job_id), err => err.code === "EVIDENCE_MISSING" && err.details.job_id === job_id && err.details.artifact_ids.at(-1) === last);
    db.prepare("UPDATE jobs SET status='interrupted' WHERE id=?").run(job_id);
    const interrupted = await m.jobStatus(job_id, true);
    assert.doesNotMatch(JSON.stringify(interrupted), /private-preview-sample/);
    assert.equal(interrupted.next, undefined);
    assert.match(interrupted.resume_blocked, /cannot be resumed/);
    await assert.rejects(m.resumeJob(job_id, true), { code: "INVALID_INPUT" });
  }
  const closed = await m.startAndWait("preview", { session: "close", session_id: "demo" }, undefined, 5000, signal);
  assert.equal(closed.result.closed, true);
  assert.equal((await wait(closed.job_id))._image, undefined);
  for (const file of ["state.db", "state.db-wal"]) assert.ok(!fs.readFileSync(path.join(out, file)).includes("private-preview-sample"));
});

test("job.read returns ordered, deduplicated image blocks and lossless crops over MCP", async (t) => {
  const client = connect({ DEVECO_STATE_DIR: out, DEVECO_COORDINATION_DIR: path.join(out, "coordination") });
  t.after(() => client.close());
  await client.initialize();
  const read = args => client.call("job", { action: "read", ...args });
  const png = values => m.encodePng(2, 2, Uint8Array.from(values));
  const a = png([25, 50, 75, 100]), b = png([1, 2, 3, 4]);
  const ids = await Promise.all([a,b,a].map(async bytes => (await m.saveArtifact(bytes, "image/png")).artifact_id));
  const images = await read({ artifact_ids: ids, images: "originals" });
  assert.equal(images.isError, false, JSON.stringify(images.data));
  assert.deepEqual(images.data.gallery.map(x => x.image), [1,2,1]);
  assert.match(images.data.gallery_note, /gallery\.image.*1.*identical bytes/i);
  assert.deepEqual(images.content.filter(x => x.type === "image").map(x => Buffer.from(x.data,"base64")), [a,b]);
  assert.ok(!JSON.stringify(images.data).includes(a.toString("base64")));
  const sheet = await read({ artifact_ids: ids });
  assert.deepEqual(sheet.data.gallery.map(x => x.tile), [1,2,1]);
  assert.match(sheet.data.gallery_note, /gallery\.tile.*1.*identical bytes/i);
  assert.equal(sheet.content.length, 2);
  const artifact_id = ids[0];
  const original = await read({ artifact_id, images: "originals" });
  assert.equal(original.isError, false, JSON.stringify(original.data));
  assert.deepEqual(original.data.gallery, [{ artifact_id, image: 1 }]);
  assert.equal(original.data.gallery_note, undefined);
  assert.deepEqual(original.content[1], images.content[1]);
  const overview = await read({ artifact_id, images: "overview" });
  assert.deepEqual(overview.data.gallery, [{ artifact_id, image: 1, tile: 1, width: 2, height: 2 }]);
  assert.notEqual(overview.content[1].data, original.content[1].data);
  const plain = await read({ artifact_id });
  assert.equal(plain.data.artifact_id, artifact_id);
  assert.deepEqual(plain.content[1], original.content[1]);
  const crop = { x: 1, y: 0, width: 1, height: 2 };
  const part = await read({ artifact_id: ids[0], crop });
  assert.deepEqual([...m.pngGray(Buffer.from(part.content[1].data, "base64")).gray], [50,100]);
  const stats = (await client.call("job", { action: "metrics" })).data;
  assert.equal(stats.images_returned, 7);
  assert.equal(stats.hdc_calls, 0);
  assert.equal(stats.screenshot_captures, 0);
  const thirteen = [ids[1], ...Array(12).fill(ids[0])];
  const summary = await m.presentImages(thirteen, "overview", new AbortController().signal);
  assert.equal(summary.omitted_images, 1);
  assert.deepEqual(summary.omitted_artifact_ids, [ids[1]]);
  assert.deepEqual(summary.gallery.map(g => g.artifact_id), thirteen.slice(1));
  assert.ok(summary.gallery.every(g => g.tile === 1));
  assert.match(summary.gallery_note, /gallery\.tile/);
  const earlier = await read({ artifact_ids: summary.omitted_artifact_ids, images: "originals" });
  assert.deepEqual(Buffer.from(earlier.content[1].data, "base64"), b);
  const broken = await m.saveArtifact(Buffer.from("invalid"), "image/jpeg");
  const log = await m.saveArtifact("not an image");
  const reject = async (args, code = "INVALID_INPUT") => {
    const result = await read(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(result.data.error.code, code, JSON.stringify(args));
    assert.equal(result.content.length, 1);
  };
  for (const args of [{ artifact_ids: ids, artifact_id }, { artifact_ids: ids, crop }, { artifact_ids: ids, grep: "x" },
    { artifact_ids: [log.artifact_id] }, { artifact_id, crop: { ...crop, x: 2 } }, { artifact_ids: Array(13).fill(artifact_id) },
    { images: "originals" }, { artifact_id, images: "changes" }, { artifact_id, crop, images: "originals" },
    { artifact_id, crop, images: "overview" }, { artifact_id: log.artifact_id, images: "originals" }]) await reject(args);
  for (const filter of [{ line: 0 }, { offset: 0 }, { limit: 1 }, { grep: "" }]) {
    await reject({ artifact_id, ...filter });
    await reject({ artifact_id, images: "originals", ...filter });
  }
  assert.equal((await read({ artifact_id: log.artifact_id, line: 0, limit: 1 })).data.content, "not an image");
  await reject({ artifact_ids: [artifact_id, "unknown"] }, "NOT_FOUND");
  await reject({ artifact_ids: [broken.artifact_id] }, "EVIDENCE_MISSING");
  await reject({ artifact_id: broken.artifact_id, images: "overview" }, "EVIDENCE_MISSING");
  const oversized = m.artifactPath("image/png");
  fs.closeSync(fs.openSync(oversized.file, "wx"));
  fs.truncateSync(oversized.file, 12 * 1024 ** 2 + 1);
  await m.commitArtifact(oversized.id, oversized.file, "image/png");
  await reject({ artifact_id: oversized.id, images: "originals" });
  fs.truncateSync((await m.lookupArtifact(artifact_id)).file, a.length - 1);
  await reject({ artifact_id, images: "originals" }, "EVIDENCE_MISSING");
});

test("job.read optionally checks every artifact against job_id, including identical images", async (t) => {
  const client = connect({ DEVECO_STATE_DIR: out, DEVECO_COORDINATION_DIR: path.join(out, "coordination") });
  t.after(() => client.close());
  await client.initialize();
  const read = args => client.call("job", { action: "read", ...args });
  const signal = new AbortController().signal;
  const [{ job_id }, other] = await Promise.all([1, 2].map(n => m.startAndWait("t_ok", { n }, undefined, 5000, signal)));
  const png = m.encodePng(1, 1, Uint8Array.of(42));
  const save = async owner => (await m.saveArtifact(png, "image/png", owner)).artifact_id;
  const ids = await Promise.all(Array.from({ length: 12 }, () => save(job_id)));
  const artifact_id = ids[0], foreign = await save(other.job_id), unowned = await save();
  const crop = { x: 0, y: 0, width: 1, height: 1 };
  const overview = await read({ job_id, artifact_ids: ids, images: "overview" });
  assert.equal(overview.isError, false, JSON.stringify(overview.data));
  assert.deepEqual(overview.data.gallery.map(frame => frame.artifact_id), ids);
  const log = await m.saveArtifact("skip\nhit one\nhit two\nhit three", "text/plain", job_id);
  const binary = await m.saveArtifact(Buffer.from([42]), "application/octet-stream", job_id);
  const page = await read({ job_id, artifact_id: log.artifact_id, grep: "hit", line: 1, offset: 3, limit: 1 });
  assert.equal(page.data.content, "hit two");
  assert.equal(page.data.next_line, 2);
  const file = await read({ job_id, artifact_id: binary.artifact_id });
  assert.equal(fs.readFileSync(file.data.file)[0], 42);
  const mismatch = async (args, id = args.artifact_id) => {
    const rejected = await read(args);
    assert.equal(rejected.data.error.code, "INVALID_INPUT");
    assert.deepEqual(rejected.data.error.details, { artifact_id: id, job_id: args.job_id });
    assert.equal(rejected.content.length, 1);
  };
  for (const args of [{ artifact_id }, { artifact_id, crop }, { artifact_id: log.artifact_id }, { artifact_id: binary.artifact_id }])
    await mismatch({ job_id: other.job_id, ...args });
  await mismatch({ job_id, artifact_id: unowned });
  const artifact_ids = [artifact_id, foreign];
  for (const images of ["overview", "originals", "changes"]) {
    assert.equal((await read({ job_id, artifact_ids: ids.slice(0, 2), images })).isError, false);
    await mismatch({ job_id, artifact_ids, images }, foreign);
    await mismatch({ job_id: other.job_id, artifact_ids, images }, artifact_id);
  }
  assert.equal((await read({ artifact_ids, images: "changes" })).data.comparison.region_count, 0);
  for (const args of [{}, { artifact_id, job_id: "" }, { artifact_id, grep: "" }, { artifact_ids: [...ids, artifact_id] },
    { artifact_id, crop: { ...crop, width: 2 } }])
    assert.equal((await read({ job_id, ...args })).data.error.code, "INVALID_INPUT");
  (await m.database()).prepare("UPDATE artifacts SET created=0 WHERE id=?").run(artifact_id);
  assert.equal((await read({ job_id, artifact_id })).data.error.code, "NOT_FOUND");
});

test("job.read compares full-frame color, returns crop-ready regions and never recaptures", async (t) => {
  const client = connect({ DEVECO_STATE_DIR: out, DEVECO_COORDINATION_DIR: path.join(out, "coordination") });
  t.after(() => client.close());
  await client.initialize();
  const compare = (...artifact_ids) => client.call("job", { action: "read", artifact_ids, images: "changes" });
  const save = async (bytes, mime = "image/png") => (await m.saveArtifact(bytes, mime)).artifact_id;
  const w = 360, h = 600;
  const red = Buffer.alloc(w * h * 3, Buffer.from([255,0,0]));
  const base = await save(m.encodePng(w, h, red, 3));
  const paint = (x, y, width, height, color) => {
    const frame = Buffer.from(red);
    for (let row = y; row < y + height; row++) frame.fill(Buffer.from(color), (row*w + x)*3, (row*w + x + width)*3);
    return frame;
  };
  const changed = async pixels => compare(base, await save(m.encodePng(w, h, pixels, 3)));

  // Red and this green both map to gray level 76.
  const tint = await changed(paint(144, 240, 48, 48, [0,130,0]));
  assert.equal(tint.isError, false, JSON.stringify(tint.data));
  const { regions, artifact_ids } = tint.data.comparison;
  assert.deepEqual(regions, [{ x: 144, y: 240, width: 48, height: 48 }]);
  assert.equal(tint.content.length, 2);
  const panel = m.pngPixels(Buffer.from(tint.content[1].data, "base64"));
  const pixel = (x, y) => [...panel.pixels.subarray((y*panel.width+x)*3, (y*panel.width+x)*3+3)];
  assert.ok(panel.width < w && panel.height < h);
  assert.deepEqual(pixel(panel.width / 4, 60), [255,0,0]);
  assert.deepEqual(pixel(panel.width * 3 / 4, 60), [0,130,0]);
  const detail = await client.call("job", { action: "read", artifact_id: artifact_ids[1], crop: regions[0] });
  assert.deepEqual(m.pngPixels(Buffer.from(detail.content[1].data, "base64")).pixels, Buffer.alloc(48 * 48 * 3, Buffer.from([0,130,0])));

  const white = [255,255,255];
  for (const y of [0,h-1]) {
    const edge = await changed(paint(0, y, w, 1, white));
    assert.equal(edge.data.comparison.regions[0].y, y === 0 ? 0 : h-12);
    const image = m.pngGray(Buffer.from(edge.content[1].data, "base64"));
    assert.ok(image.gray.subarray(image.width * 24).includes(255), "the edge survives thumbnail scaling");
  }
  const popup = paint(45, 211, 264, 211, white);
  assert.deepEqual((await changed(popup)).data.comparison.regions, [{ x: 36, y: 204, width: 276, height: 228 }]);
  const { default: jpeg } = await import("jpeg-js");
  const rgba = Buffer.alloc(w * h * 4, 255);
  for (let i = 0; i < w*h; i++) popup.copy(rgba, i*4, i*3, i*3+3);
  const compress = quality => save(jpeg.encode({ width: w, height: h, data: rgba }, quality).data, "image/jpeg");
  for (const result of [await compare(base, base), await compare(await compress(75), await compress(90))]) {
    assert.equal(result.content.length, 1);
    assert.equal(result.data.comparison.region_count, 0);
    assert.deepEqual(result.data.comparison.regions, []);
    assert.equal(result.data.comparison.verdict, undefined);
  }
  const scattered = Buffer.from(red);
  for (let i = 0; i < 13; i++) scattered.fill(255, i * 24 * 3, (i * 24 + 12) * 3);
  const many = (await changed(scattered)).data.comparison;
  assert.equal(many.region_count, 13);
  assert.equal(many.regions.length, 12);
  assert.ok(many.crop.width >= 300, "combined view includes regions past the summary limit");

  const small = await save(m.encodePng(1, 1, Uint8Array.of(0)));
  assert.equal((await compare(base, small)).data.error.code, "VISUAL_SIZE_MISMATCH");
  assert.equal((await compare(base)).data.error.code, "INVALID_INPUT");
  assert.equal((await compare(base, base, base)).data.error.code, "INVALID_INPUT");
  const stats = (await client.call("job", { action: "metrics" })).data;
  assert.equal(stats.hdc_calls, 0);
  assert.equal(stats.screenshot_captures, 0);
});

test("lost smart sessions reject replay, bind idempotence to private inputs and never persist grants or text", async () => {
  const db = await m.database(), signal = new AbortController().signal;
  // A missing session is resolved in this process, before any device access.
  const connection = { session_id: "b29be58e-283a-44f3-aed4-183e1695977b", target: "expired-session" };
  const request = { ...connection, project: out, id: "counter", smart: "frame", variables: { test: "private-input-body" },
    grant: { source: "user", bundle: "private.grant.example", permission: "ohos.permission.CAMERA", scope: "once", expires_at: Date.now() + 60000 } };
  for (const [kind, input] of [["flow_replay", request], ["ui_frame", connection]]) {
    const key = "expired-" + kind;
    const first = await m.startAndWait(kind, input, key, 5000, signal);
    assert.equal(first.status, "failed");
    assert.equal(first.error.code, "NOT_FOUND");
    assert.match(first.resume_blocked, /cannot replay inputs/);
    assert.equal(first.next, undefined);
    const id = first.job_id;
    const stored = db.prepare("SELECT * FROM jobs WHERE id=?").get(id);
    assert.doesNotMatch(JSON.stringify(stored), /private-input-body|private.grant.example|ohos.permission.CAMERA/);
    assert.deepEqual(await m.startJob(kind, input, key), { job_id: id, deduplicated: true });
    await assert.rejects(m.resumeJob(id, true), /cannot replay inputs/);
    if (kind === "flow_replay") {
      for (const changes of [{ variables: { test: "other" } }, { grant: { ...request.grant, scope: "always" } }]) {
        await assert.rejects(m.startJob(kind, { ...request, ...changes }, key), { code: "CONFLICT" });
      }
    }
  }
});

test("a persisted video receipt cannot return a picture or replay the action after process exit", async () => {
  const db = await m.database(), signal = new AbortController().signal;
  for (const [kind, sent] of [["ui_frame"], ["flow_replay", true], ["flow_replay", false], ["flow_replay", null]]) {
    const job_id = "j_lost_" + kind + "_" + sent;
    const receipt = { session_id: "c5d0fcef-6553-4728-92ed-96f306de2911", frame: { frame_id: "missing" },
      ...(kind === "flow_replay" && { action_sent: sent, progress: { completed: 2 }, effect_verified: true }) };
    db.prepare("INSERT INTO jobs(id,kind,status,input,result,created,updated) VALUES(?,?,'succeeded','{}',?,?,?)")
      .run(job_id, kind, JSON.stringify(receipt), Date.now(), Date.now());
    await assert.rejects(m.jobTool.handler({ action: "wait", job_id, wait: 1000 }, { signal }), e =>
      e.code === "UI_FRAME_STALE" && e.details?.session_id === receipt.session_id && !e.details._image &&
        (kind !== "flow_replay" || e.details?.progress.completed === 2 && e.details.effect_verified && e.details.action_sent === sent));
  }
});
