import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { app } from "../support/acceptance.mjs";
import { waitJob as terminal } from "../support/mcp.mjs";

test("automatic deploy rebuilds edits made after installation before recording a baseline", async (t) => {
  const { call, job, project, target, bundle, file, visible, defer } = await app(t);
  const hasInstalled = async () => {
    const { output } = await call("device", { action: "shell", target, command: `bm dump -n ${bundle}` });
    if (/failed to get information and the parameters may be wrong/i.test(output)) return false;
    assert.ok(output.includes(bundle) && /"installTime":\s*\d+/.test(output), "identify the test installation before cleanup");
    return true;
  };
  if (!await hasInstalled()) defer(async () => {
    if (await hasInstalled()) await call("run", { action: "uninstall", project, target });
    assert.equal(await hasInstalled(), false);
  });
  const source = path.join(project, file), original = fs.readFileSync(source, "utf8");
  assert.match(original, /Hello World/);
  const extra = path.join(path.dirname(source), "BaselineTimingProbe.ets");
  fs.writeFileSync(extra, "export const marker: number = 1;\n", { flag: "wx" });
  defer(() => { fs.writeFileSync(source, original); fs.rmSync(extra, { force: true }); });
  const action = { action: "build_run", project, target, wait: 0 };
  await job("run", action);
  fs.rmSync(extra);
  const before = "Installed baseline A", after = "Workspace edit B";
  fs.writeFileSync(source, original.replaceAll("Hello World", before));
  const pending = await call("run", action), deadline = Date.now() + 120000;
  while (true) {
    const status = await call("job", { action: "status", job_id: pending.job_id });
    assert.ok(["queued", "running"].includes(status.status) && Date.now() < deadline, JSON.stringify(status));
    if (status.step === "launch") {
      fs.writeFileSync(source, original.replaceAll("Hello World", after));
      break;
    }
    await delay(60);
  }
  const installed = await terminal(call, pending);
  assert.equal(installed.status, "failed", JSON.stringify(installed));
  assert.equal(installed.error.code, "BASELINE_INCOMPATIBLE");
  assert.equal(installed.error.details.baseline, false);
  assert.equal(installed.error.details.installed, true);
  assert.equal(installed.error.details.launched, true);
  assert.match(installed.error.message, /compiler receipt/);
  await visible(before);
  const rebuilt = await job("run", action);
  assert.equal(rebuilt.result.path, "full");
  assert.ok(rebuilt.result.installed?.stamp);
  await visible(after);
  assert.equal((await job("run", action)).result.path, "relaunch");
  await visible(after);
});

test("automatic patch restart preserves a click handler's process and relaunches after initialization edits", async (t) => {
  const { call, job, project, target, file, visible, installed, defer } = await app(t);
  const source = path.join(project, file), original = fs.readFileSync(source, "utf8");
  const click = original.replace("this.message = 'Welcome'", "this.message = 'Click updated'");
  const initial = click.replace("'Hello World'", "'Initial updated'");
  assert.notEqual(click, original);
  assert.notEqual(initial, click);
  if (!await installed()) defer(async () => {
    if (await installed()) await call("run", { action: "uninstall", project, target });
    assert.equal(await installed(), false);
  });
  const deployed = await job("run", { action: "build_run", project, target, hot_reload: true, wait: 60000 });
  defer(() => call("run", { action: "reset_patch", project, target }));
  defer(() => fs.writeFileSync(source, original));
  const apply = async (text) => {
    fs.writeFileSync(source, text);
    const patch = await call("run", { action: "patch", project, target, restart: "auto" });
    assert.equal(patch.applied, true);
    assert.ok(patch.patch_version > 0);
    t.diagnostic(`${patch.restart_reason} completed in ${patch.timings_ms.total} ms`);
    return patch;
  };
  const live = await apply(click);
  assert.equal(live.restart_reason, "inline_click_literal");
  assert.equal(live.pid, deployed.result.launch.pid);
  assert.equal(live.restarted, false);
  assert.equal(live.launch, undefined);
  await call("ui", { action: "act", target, op: "click", selector: { text: "Hello World", text_match: "exact" } });
  await visible("Click updated");
  const relaunched = await apply(initial);
  assert.equal(relaunched.restart_reason, "requires_relaunch");
  assert.ok(relaunched.launch.started && relaunched.restarted);
  assert.notEqual(relaunched.pid, live.pid);
  await visible("Initial updated");
});

test("hot reload and deploy", async (t) => {
  const { call, job, directory: work, project, target, bundle, defer, visible } = await app(t);
  const source = path.join(project, "entry/src/main/ets/pages/Index.ets"), originalSource = fs.readFileSync(source);
  defer(() => fs.writeFileSync(source, originalSource));
  const verifyVersion = async (applied) => {
    assert.ok(Number.isSafeInteger(applied.patch_version) && applied.patch_version > 0);
    assert.match(applied.patch_sha256, /^[a-f0-9]{64}$/);
    const patch = await call("device", { action: "shell", target, command: `bm quickfix -q -b ${bundle}` });
    assert.equal(Number(/^\s*patch version code:\s*(\d+)\s*$/m.exec(patch.output)?.[1]), applied.patch_version);
  };
  const verifyReset = async (patchedText) => {
    const reset = await call("run", { action: "reset_patch", project, target });
    assert.equal(reset.reset, true);
    assert.equal(reset.method, "restore_baseline_packages");
    assert.equal(reset.patch_version, 0);
    const retained = await call("device", { action: "sqlite", target, bundle, module: "entry", db: "audit.db", sql: "SELECT * FROM proof WHERE id = 71" });
    assert.deepEqual(retained.rows, [{ id: 71, value: "preserved across reset" }]);
    const query = await call("device", { action: "shell", target, command: `bm quickfix -q -b ${bundle}` });
    assert.match(query.output, /^\s*patch version code:\s*0\s*$/m);
    await call("run", { action: "launch", project, target });
    assert.equal((await call("ui", { action: "assert", target, visible: { text: "Hello World", text_match: "exact" }, timeout_ms: 5000 })).passed, true);
    await call("ui", { action: "act", target, op: "click", selector: { text: "Hello World", text_match: "exact" } });
    assert.equal((await call("ui", { action: "assert", target, visible: { text: "Welcome", text_match: "exact" }, timeout_ms: 5000 })).passed, true);
    assert.equal((await call("ui", { action: "assert", target, hidden: { text: patchedText, text_match: "exact" }, timeout_ms: 5000 })).passed, true);
  };

  await t.test("hot reload patches the running app without restart", async () => {
    const status = await job("run", { action: "build_run", project, target, hot_reload: true, wait: 60000 });
    await call("device", { action: "sqlite", target, bundle, module: "entry", db: "audit.db", sql: "INSERT OR REPLACE INTO proof VALUES (71, 'preserved across reset')", write: true });
    const pid = status.result.launch.pid;
    const page = path.join(project, "entry/src/main/ets/pages/Index.ets");
    fs.writeFileSync(page, fs.readFileSync(page, "utf8").replace("this.message = 'Welcome'", "this.message = 'Patched Live'"));
    const applied = await call("run", { action: "patch", project });
    assert.equal(applied.applied, true);
    assert.equal(applied.pid, pid, "app must not restart");
    await verifyVersion(applied);
    await call("ui", { action: "act", target, op: "click", selector: { text: "Hello World" } });
    const verdict = await call("ui", { action: "assert", target, visible: { text: "Patched Live" }, timeout_ms: 5000 });
    assert.equal(verdict.passed, true);
    // Keep patched sources during reset: rebuilding them would fail the original-behavior assertion.
    try { await verifyReset("Patched Live"); }
    finally { fs.writeFileSync(page, fs.readFileSync(page, "utf8").replace("'Patched Live'", "'Welcome'")); }
  });

  await t.test("deploy without building + uninstall first; hot reload of explicit files with restart", async () => {
    await job("run", { action: "build_run", project, target, hot_reload: true, wait: 60000 });
    const redeploy = await job("run", { action: "build_run", project, target, skip_build: true, uninstall_first: true, hot_reload: true, wait: 60000 });
    assert.equal(redeploy.kind, "deploy");
    await call("device", { action: "sqlite", target, bundle, module: "entry", db: "audit.db", sql: "INSERT OR REPLACE INTO proof VALUES (71, 'preserved across reset')", write: true });
    const page = path.join(project, "entry/src/main/ets/pages/Index.ets");
    const original = fs.readFileSync(page, "utf8");
    fs.writeFileSync(page, original.replace("'Hello World'", "'Hello Files'"));
    try {
      const applied = await call("run", { action: "patch", project, files: ["entry/src/main/ets/pages/Index.ets"], restart: true });
      assert.equal(applied.restarted, true);
      assert.equal((await call("ui", { action: "assert", target, visible: { text: "Hello Files" }, timeout_ms: 5000 })).passed, true);
      await verifyReset("Hello Files");
    } finally {
      fs.writeFileSync(page, original);
    }
  });

  await t.test("auto deploy relaunches unchanged installs and fully deploys dependency changes", async () => {
    const deploy = async () => (await job("run", { action: "build_run", project, target, wait: 60000 })).result;
    const stamp = async () => {
      const dump = await call("device", { action: "shell", target, command: `bm dump -n ${bundle}` });
      const text = dump.output;
      const match = /"updateTime"\s*:\s*(\d+)/.exec(text);
      assert.ok(match, "device bundle metadata must contain updateTime");
      return match[1];
    };
    await deploy();
    const baseline = await deploy(), before = await stamp();
    const unchanged = await deploy();
    assert.equal(unchanged.path, "relaunch");
    assert.ok(!unchanged.installed, "relaunch must not include an install receipt");
    assert.equal(unchanged.build, undefined);
    assert.notEqual(unchanged.launch.pid, baseline.launch.pid, "the app really restarted");
    assert.equal(await stamp(), before, "the installed bundle really stayed unchanged");
    fs.writeFileSync(source, originalSource.toString().replaceAll("Hello World", "Auto patched"));
    try {
      const patched = await deploy();
      assert.equal(patched.path, "hot_reload");
      assert.match(patched.selection_reason, /ArkTS sources/);
      assert.equal(typeof patched.hot_reload.restarted, "boolean");
      assert.ok(!patched.installed && !patched.build);
      assert.equal(patched.launch.started, true);
      assert.deepEqual(patched.hot_reload.files, [path.relative(project, source)]);
      await verifyVersion(patched.hot_reload);
      await visible("Auto patched");
      assert.equal(await stamp(), before, "an automatic patch keeps the installation");
    } finally {
      fs.writeFileSync(source, originalSource);
    }
    const manifest = path.join(project, "entry/oh-package.json5"), original = fs.readFileSync(manifest, "utf8");
    const dependency = path.join(work, "LocalDependency");
    fs.mkdirSync(dependency);
    fs.writeFileSync(path.join(dependency, "oh-package.json5"), JSON.stringify({ name: "audit-local", version: "1.0.0", main: "Index.ets" }));
    fs.writeFileSync(path.join(dependency, "Index.ets"), "export const auditValue: number = 1;\n");
    const edited = JSON5.parse(original);
    edited.dependencies = { ...edited.dependencies, "audit-local": `file:${dependency}` };
    fs.writeFileSync(manifest, JSON.stringify(edited, null, 2));
    try {
      const changed = await deploy();
      assert.equal(changed.path, "full");
      assert.match(changed.selection_reason, /dependencies changed.*oh-package/);
      assert.ok(changed.installed && changed.build);
      assert.notEqual(await stamp(), before, "dependency change really reinstalled the bundle");
      assert.ok(fs.existsSync(path.join(project, "entry/oh_modules/audit-local")), "OHPM really installed the local dependency");
    } finally {
      fs.writeFileSync(manifest, original);
    }
  });

  await t.test("three successive patches keep the original six-second budget", async (t) => {
    await job("run", { action: "build_run", project, target, hot_reload: true, run_mode: "full", wait: 0 });
    t.after(async () => {
      fs.writeFileSync(source, originalSource);
      assert.equal((await call("run", { action: "reset_patch", project, target })).reset, true);
    });
    let previous = "Hello World";
    for (const next of ["Hello One", "Hello Two", "Hello Three"]) await t.test(next, async () => {
      fs.writeFileSync(source, fs.readFileSync(source, "utf8").replace(`'${previous}'`, `'${next}'`));
      previous = next;
      const started = performance.now();
      const applied = await call("run", { action: "patch", project, target, restart: true });
      assert.equal(applied.applied, true);
      const elapsed = performance.now() - started;
      assert.ok(applied.timings_ms.compile > 0 && applied.timings_ms.total >= applied.timings_ms.compile);
      assert.ok(Object.values(applied.timings_ms).every((ms) => Number.isFinite(ms) && ms >= 0));
      t.diagnostic(JSON.stringify({ patch: next, elapsed_ms: Math.round(elapsed), timings_ms: applied.timings_ms }));
      assert.equal((await call("ui", { action: "assert", target, visible: { text: next, text_match: "exact" }, timeout_ms: 5000 })).passed, true);
      assert.ok(elapsed <= 6000, `Patch and restart took ${Math.round(elapsed)} ms; budget is 6000 ms`);
    });
  });
});
