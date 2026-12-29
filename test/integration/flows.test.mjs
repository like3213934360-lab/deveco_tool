import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { importFixture } from "../support/bundle.mjs";
import { connect } from "../support/mcp.mjs";
import { workspace } from "../support/workspace.mjs";

const temporary = workspace("flows"), out = temporary.directory;
process.env.DEVECO_STATE_DIR = out;
process.env.DEVECO_COORDINATION_DIR = path.join(out, "coordination");
const bundle = path.join(out, "flows.mjs");
const flows = await importFixture(bundle, {
  stdin: { contents: `
    export * from "./src/domains/flows.ts";
    export { prepareLearning } from "./src/domains/flow-learning.ts";
    export { smartRun } from "./src/domains/ui-session.ts";
    export { device } from "flow:device";
    export { closeDatabase, database, kvGet, kvSet } from "./src/core/db.ts";
    export { resumeJob } from "./src/core/jobs.ts";
    export { stopCleanup } from "./src/core/artifacts.ts";
    export { closeCoordination, resourceStatus } from "./src/core/coordination.ts";
    export { withOperation } from "./src/core/operations.ts";
    export { invokeTool, actionReceipt, attachObservation } from "./src/server.ts";
  `, resolveDir: process.cwd() },
  plugins: [{ name: "offline-target", setup(build) {
    const device = { path: "target", namespace: "offline" };
    build.onResolve({ filter: /^flow:device$/ }, () => device);
    build.onResolve({ filter: /\/device\.js$/ }, ({ importer }) =>
      ["operations.ts", "jobs.ts", "flows.ts", "project.ts", "device-controls.ts", "ui-control.ts", "ui-agent.ts", "ui.ts", "device-resources.ts"]
        .includes(path.basename(importer)) ? device : undefined);
    build.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
      contents: `
        import { AsyncLocalStorage } from "node:async_hooks";
        export const device = {}, claimedDevice = new AsyncLocalStorage();
        export function resolveTarget(target) {
          if (!target) throw Error("Unexpected device lookup");
          device.onResolve?.();
          return target;
        }
        export function deviceInfo(target) { return { target, device_type: "phone", model: "test", screen: { width: 400, height: 800 } }; }
        export const hdc = () => { throw Error("Unexpected HDC call"); }, launch = hdc, deviceScreen = hdc;
        export const deviceSummary = deviceInfo;
        export const installedBundle = hdc, forceStop = hdc, wantArgs = hdc, sendFile = hdc;
        export const shell = (target, args, signal) => device.shell(args.join(" "), signal);
        export const uninstall = () => device.effects.push("uninstall"), installStamp = () => "1:2";
        export function install() { device.effects.push("install"); return { installed: ["entry.hap"] }; }
        export function launchAndCheck() { device.effects.push("launch"); return { started: true }; }
        export const requireLaunch = result => result;
      `,
    }));
  } }],
});
after(async () => { await flows.stopCleanup(); await flows.closeCoordination(); flows.closeDatabase(); temporary.remove(); });

const loginFlow = {
  version: 2,
  id: "login-flow",
  name: "Login",
  app: { bundleName: "com.example.app", module: "entry", ability: "EntryAbility" },
  start: { mode: "restart" },
  variables: { user: { required: true, secret: false }, password: { required: true, secret: true } },
  steps: [
    { id: "s1", action: "tap", timeoutMs: 30000, selector: { text: "登录", text_match: "exact", clickable: true } },
    { id: "s2", action: "input", selector: { key: "username" }, value: "${user}" },
    { id: "s3", action: "input", selector: { key: "password" }, value: "${password}", fragile: false },
    { id: "s4", action: "dircFling", direction: 3, velocity: 600, scope: { display_id: 0, window_type: "app" } },
    { id: "s5", action: "waitVisible", selector: { text: "欢迎" } },
  ],
  assert: { visible: { text: "首页", text_match: "contains" }, timeoutMs: 5000 },
};

test("read-only migration distinguishes rename candidates from lost constraints without revealing input", async () => {
  const project = fs.mkdtempSync(path.join(out, "migration-"));
  const file = path.join(project, ".arkpilot/flows/login-flow.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const examine = async (version, selector) => {
    const data = JSON.stringify({ ...loginFlow, version,
      steps: [{ id: "old", action: "input", value: "sensitive-input", selector }],
      assert: { visible: { text: "Done", textMode: "exact" } } });
    fs.writeFileSync(file, data);
    const result = await flows.checkFlows(project, { id: loginFlow.id }, AbortSignal.timeout(3000));
    assert.equal(result.invalid, 1);
    assert.doesNotMatch(JSON.stringify(result), /sensitive-input/);
    assert.equal(fs.readFileSync(file, "utf8"), data);
    assert.throws(() => flows.readFlow(project, loginFlow.id), { code: "FLOW_INVALID" });
    return result.flows[0].error.details.migration;
  };
  const proposal = await examine(1, { node_id: "a", clickableOnly: true, bundle_name: "app" });
  assert.equal(proposal.written, false);
  assert.equal(proposal.schema_valid_after_changes, true);
  assert.deepEqual(proposal.fields, { textMode: "text_match", node_id: "id", bundle_name: "bundle", clickableOnly: "clickable" });
  for (const [field, selector] of [
    ["textMode", { text: "go", textMode: "exact", text_match: "contains" }],
    ["clickableOnly", { clickableOnly: false }], ["displayId", { displayId: 0 }], ["limit", { limit: 1 }],
    ["onScreenOnly", { onScreenOnly: true }], ["bundle_name", { bundle_name: "old", bundle: "new" }],
  ]) {
    const blocked = await examine(2, selector);
    assert.equal(blocked.schema_valid_after_changes, false);
    assert.ok(blocked.review.includes(field));
  }
  assert.equal(await examine(3, { text: "go" }), undefined);
});

test("a reviewed deployment cannot use a different app, entry, variables or edited path", async () => {
  const project = fs.mkdtempSync(path.join(out, "bound-"));
  const { id, app } = loginFlow;
  await flows.writeFlow(project, loginFlow);
  const values = { user: "name", password: "private-value" };
  const revision = flows.prepareReplay(project, id, values);
  assert.equal(flows.prepareReplay(project, id, values, app, revision), revision);
  for (const field of Object.keys(app))
    assert.throws(() => flows.prepareReplay(project, id, values, { ...app, [field]: "other" }, revision), { code: "CONFLICT" });
  assert.throws(() => flows.prepareReplay(project, id, {}, app, revision), { code: "INVALID_INPUT" });
  await flows.writeFlow(project, { ...loginFlow, name: "edited while building" });
  assert.throws(() => flows.prepareReplay(project, id, values, app, revision), { code: "CONFLICT" });
  await assert.rejects(flows.replayFlow(project, id, "no-device", values, { attach: true, expectedHash: revision },
    AbortSignal.timeout(500), () => assert.fail("no action expected")), { code: "CONFLICT" });
  const hidden = { key: "Login", regex: { bundle: "^COM[.]EXAMPLE[.]APP$" } };
  await flows.writeFlow(project, { ...loginFlow, assert: { hidden } });
  assert.ok(flows.prepareReplay(project, id, values, app), "default regex flags ignore case");
  await flows.writeFlow(project, { ...loginFlow, assert: { hidden: { ...hidden, regex_flags: "u" } } });
  assert.throws(() => flows.prepareReplay(project, id, values, app), { code: "CONFLICT" });
});

// Exercise the job runner, session ownership, tap and assertion paths with a single offline display.
async function tapFlow(goal) {
  const project = fs.mkdtempSync(path.join(out, "tap-"));
  const write = (file, value) => {
    const dest = path.join(project, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(value));
  };
  const { app } = loginFlow;
  write("build-profile.json5", { app: { products: [{ name: "default" }] }, modules: [{ name: "entry", srcPath: "entry" }] });
  write("AppScope/app.json5", { app: { bundleName: app.bundleName } });
  write("entry/src/main/module.json5", { module: { name: "entry", type: "entry", abilities: [{ name: app.ability }] } });
  write("entry/build/default/outputs/default/entry-signed.hap", {});
  const id = "tap";
  await flows.writeFlow(project, { version: 2, app, id, name: id, start: { mode: "attach" },
    steps: [{ id, action: "tap", selector: { key: "Go" } }], assert: { visible: { key: goal }, timeoutMs: 10000 } });
  const state = { taps: 0, shots: 0, waiting: Promise.withResolvers(), bundle: app.bundleName };
  flows.device.effects = [];
  flows.device.shell = (command, signal) => {
    const ok = stdout => ({ code: 0, stdout, stderr: "" });
    if (command.startsWith("ln -sT ")) return ok("CLAIMED");
    if (command.endsWith(" && date +%s%3N")) return ok(String(Date.now()));
    if (command.includes("echo RELEASED")) {
      if (state.release) {
        state.waiting.resolve();
        return state.release.promise.then(() => ok("RELEASED"));
      }
      return ok(state.failRelease ? "UNCONFIRMED" : "RELEASED");
    }
    if (command.includes("snapshot_display")) { state.shots++; return ok("CAPTURE_UNAVAILABLE"); }
    if (command.startsWith("rm ")) return ok("");
    if (command.includes("WindowManagerService") && state.windowRow)
      return ok("WindowName DisplayId Pid WinId Type\n" + state.windowRow + "\nFocus window: 1");
    if (command === "aa dump -l" && state.ability)
      return ok("AbilityRecord ID #1\nstate #FOREGROUND\napp name [" + state.bundle + "]\nmain name [" + state.ability + "]");
    if (/^uitest uiInput click [0-9]+ [0-9]+$/.test(command)) { state.taps++; state.onTap?.(); return ok("No Error"); }
    assert.match(command, /dumpLayout/);
    const click = command.includes("uiInput click");
    if (click) { state.taps++; state.onTap?.(); }
    signal?.throwIfAborted();
    if (click && state.holdAck) {
      state.waiting.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (state.taps && !click && !state.release) state.waiting.resolve();
    const layout = Buffer.from(JSON.stringify(state.tree?.(state.taps) ?? { attributes: { bundleName: state.bundle, type: "Button",
      focused: true, windowId: "1", bounds: "[0,0][400,800]", key: state.taps ? "Done" : "Go", text: "private-screen" } }));
    return ok((click ? "INPUT_DONE\n" : "") + "LAYOUT_BYTES " + layout.length + "\n" + gzipSync(layout).toString("base64") + "\nLAYOUT_DONE");
  };
  return { project, id, state, write };
}

test("queued replay and deployment keep the submitted flow revision without smart mode", async () => {
  for (const tool of ["ui_flow", "run"]) {
    const { project, id, state, write } = await tapFlow("Done");
    const flow = flows.readFlow(project, id);
    // Target resolution is inside the queued job, after the synchronous flow review.
    flows.device.onResolve = () => {
      delete flows.device.onResolve;
      write(".arkpilot/flows/tap.json", { ...flow, steps: [{ id: "changed", action: "tap", selector: { type: "Button" } }] });
    };
    try {
      const input = tool === "ui_flow" ? { action: "replay", id } : { action: "deploy", then_flow: id };
      const result = await flows.invokeTool(tool, { ...input, project, target: "test", wait: 3000 }, AbortSignal.timeout(5000));
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(result.error.code, "CONFLICT");
      assert.deepEqual(flows.device.effects, []);
      assert.equal(state.taps, 0);
    } finally {
      delete flows.device.onResolve;
    }
  }
});

test("resumed smart deployment rechecks the saved selection before each effect and keeps assertions on the launched app", async () => {
  const { project, id, state, write } = await tapFlow("Done");
  const signal = AbortSignal.timeout(5000);
  const crossApp = { project, target: "test", smart: "auto", assert: { hidden: { key: "Go", regex: { bundle: "^other[.]app$" } } } };
  const conflict = await flows.invokeTool("run", { action: "deploy", ...crossApp, wait: 2000 }, signal);
  assert.equal(conflict.error?.code, "CONFLICT");
  assert.deepEqual(flows.device.effects, [], "reject contradictory app assertions before installing");
  const deployed = await flows.invokeTool("run", { action: "deploy", target: "test", project, smart: "auto",
    then_flow: id, wait: 3000 }, signal);
  assert.equal(deployed.status, "succeeded", JSON.stringify(deployed));
  assert.deepEqual(flows.device.effects, ["install", "launch"]);
  flows.device.effects.length = 0;
  const db = await flows.database();
  const row = db.prepare("SELECT input,outputs FROM jobs WHERE id=?").get(deployed.job_id);
  const input = JSON.parse(row.input), { target, select, install, launch } = JSON.parse(row.outputs);
  assert.equal(select.bundleName, loginFlow.app.bundleName);
  const resume = async (name, request, completed, step, code) => {
    const job_id = "j_drift_" + name;
    db.prepare("INSERT INTO jobs(id,kind,status,input,outputs,created,updated) VALUES(?,'deploy','interrupted',?,?,?,?)")
      .run(job_id, JSON.stringify(request), JSON.stringify({ target, select, ...completed }), Date.now(), Date.now());
    await flows.resumeJob(job_id);
    const result = await flows.invokeTool("job", { action: "wait", job_id, wait: 2000 }, signal);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.step, step);
    assert.equal(result.error.code, code);
    assert.deepEqual(flows.device.effects, []);
    assert.equal(state.taps, 1);
  };
  state.bundle = "other.application";
  write("AppScope/app.json5", { app: { bundleName: state.bundle } });
  await resume("app", { ...input, uninstall_first: true }, {}, "uninstall", "CONFLICT");
  await resume("assert", { project, target: "test", smart: "auto", assert: { visible: { key: "Done" }, timeout_ms: 100 } },
    { uninstall: null, install, launch }, "assert", "ASSERTION_FAILED");
  write("AppScope/app.json5", { app: { bundleName: select.bundleName } });
  await resume("crossApp", { ...crossApp, uninstall_first: true }, {}, "uninstall", "CONFLICT");
  await resume("revision", { ...input, _flow_hash: undefined }, { uninstall: null }, "install", "CONFLICT");
  await resume("unbound", { ...input, _flow_hash: undefined }, { uninstall: null, install, launch }, "flow", "CONFLICT");
  await flows.writeFlow(project, { ...flows.readFlow(project, id), name: "Edited after selection" });
  await resume("flow", input, { uninstall: null }, "install", "CONFLICT");
  await resume("destructive", { ...input, uninstall_first: true }, {}, "uninstall", "CONFLICT");
  write("entry/src/main/module.json5", { module: { name: "entry", type: "entry", abilities: [{ name: "OtherAbility" }] } });
  await resume("entry", { project, target: "test", smart: "auto", assert: { visible: { key: "Done" } } },
    { uninstall: null, install }, "launch", "CONFLICT");
});

for (const phase of ["dispatch", "flow", "assert"]) test(`cancelling deployed smart input during ${phase} preserves its receipt`, { timeout: 8000 }, async () => {
  const { project, id, state } = await tapFlow(phase === "assert" ? "Done" : "Missing");
  state.holdAck = phase === "dispatch";
  const signal = AbortSignal.timeout(6000);
  const run = await flows.invokeTool("run", { action: "deploy", target: "test", project, smart: "auto", then_flow: id,
    ...(phase === "assert" && { assert: { visible: { key: "Missing" }, timeout_ms: 10000 } }), wait: 0 }, signal);
  await Promise.race([state.waiting.promise, flows.invokeTool("job", { action: "wait", job_id: run.job_id, wait: 3000 }, signal)]);
  const result = await flows.invokeTool("job", { action: "cancel", job_id: run.job_id }, signal);
  assert.equal(result.status, "cancelled", JSON.stringify(result));
  const pending = phase !== "assert" && await flows.invokeTool("ui", { action: "session", session_op: "status", target: "test" }, signal);
  try {
    assert.equal(result.error.code, "CANCELLED");
    const proof = result.error.details;
    assert.ok(proof.launched && proof.installed);
    assert.equal(proof.action_sent, state.holdAck ? null : true);
    assert.equal(proof.progress.completed, state.holdAck ? 0 : 1);
    assert.equal(state.taps, 1);
    assert.doesNotMatch(JSON.stringify(result), /private-screen/);
    if (pending) {
      assert.equal(pending.session_id, proof.session_id);
      assert.equal(pending.owner, "paused");
    } else assert.equal(proof.flow_completed, true);
  } finally {
    if (pending) await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id: pending.session_id }, signal);
  }
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("cancellation during final release keeps the completed smart replay receipt", { timeout: 8000 }, async () => {
  const { project, id, state } = await tapFlow("Done");
  state.release = Promise.withResolvers();
  const signal = AbortSignal.timeout(5000);
  const run = await flows.invokeTool("ui_flow", { action: "replay", target: "test", project, id, smart: "auto", wait: 0 }, signal);
  await Promise.race([state.waiting.promise, flows.invokeTool("job", { action: "wait", job_id: run.job_id, wait: 3000 }, signal)]);
  const cancel = flows.invokeTool("job", { action: "cancel", job_id: run.job_id }, signal);
  state.release.resolve();
  const result = await cancel;
  assert.equal(result.status, "cancelled", JSON.stringify(result));
  const proof = result.error.details;
  assert.ok(proof.action_completed && proof.action_sent && proof.effect_verified);
  assert.equal(proof.progress.completed, 1);
  assert.equal(state.taps, 1);
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("deployed smart flow and follow-up assertion report their own released sessions", async () => {
  const { project, id, state } = await tapFlow("Done");
  const signal = AbortSignal.timeout(5000);
  const run = await flows.invokeTool("run", { action: "deploy", target: "test", project, smart: "auto", then_flow: id,
    assert: { visible: { key: "Done" } }, wait: 3000 }, signal);
  assert.equal(run.status, "succeeded", JSON.stringify(run.error));
  for (const receipt of [run.result.flow, run.result.assert]) {
    assert.equal(receipt.session_closed, true);
    assert.equal(receipt.session_id, undefined);
    assert.equal(receipt.effect_verified, true);
  }
  assert.equal(state.taps, 1);
  assert.doesNotMatch(JSON.stringify(run), /private-screen/);
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("cleanup failure after a successful deployed tap retains the verified receipt and session", async () => {
  const { project, id, state } = await tapFlow("Done");
  state.failRelease = true;
  const signal = AbortSignal.timeout(5000);
  const result = await flows.invokeTool("run", { action: "deploy", target: "test", project, smart: "auto", then_flow: id, wait: 3000 }, signal);
  const pending = await flows.invokeTool("ui", { action: "session", session_op: "status", target: "test" }, signal);
  try {
    assert.equal(result.error.code, "DEVICE_CLEANUP_FAILED");
    const proof = result.error.details;
    assert.ok(proof.action_sent && proof.effect_verified);
    assert.equal(proof.progress.completed, 1);
    assert.equal(proof.session_id, pending.session_id);
    assert.equal(proof.session_closed, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private-screen/);
  } finally {
    state.failRelease = false;
    await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id: pending.session_id }, signal);
  }
  assert.equal(state.taps, 1);
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("failed snapshots retain only the verified smart replay receipt", async () => {
  const { project, id, state } = await tapFlow("Done");
  const result = await flows.invokeTool("ui_flow", { action: "replay", target: "test", project, id, smart: "auto",
    snapshot: true, wait: 4000 }, AbortSignal.timeout(5000));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.error.code, "UI_OBSERVATION_FAILED");
  const proof = result.error.details;
  assert.ok(proof.action_completed && proof.action_sent && proof.effect_verified);
  assert.equal(proof.reason, "CAPABILITY_UNAVAILABLE");
  assert.equal(proof.progress.completed, 1);
  assert.deepEqual([state.taps, state.shots], [1, 1]);
  const stored = (await flows.database()).prepare("SELECT * FROM jobs WHERE id=?").get(result.job_id);
  assert.doesNotMatch(JSON.stringify(stored), /private-screen/);
  await assert.rejects(flows.resumeJob(result.job_id, true), /cannot replay inputs/);
});

test("busy reads can be cancelled or finish after release, writes never queue and only the exact owning job is suggested", async () => {
  const target = "reserved-device", signal = AbortSignal.timeout(5000);
  const project = fs.mkdtempSync(path.join(out, "reserved-"));
  const hold = Promise.withResolvers(), acquired = Promise.withResolvers();
  const locked = flows.withOperation("job:deploy", { target, project, _job_id: "j_known" }, signal, async () => {
    acquired.resolve(); await hold.promise;
  });
  let invoked = 0;
  const run = (action, s = signal) => flows.withOperation("ui", { action, target }, s, async () => ++invoked);
  try {
    await Promise.race([acquired.promise, locked]);
    await assert.rejects(flows.withOperation("ui_flow", { action: "delete", project }, signal, async () => ++invoked), error => {
      assert.equal(error.code, "RESOURCE_BUSY");
      assert.deepEqual(error.details.next, { tool: "job", action: "wait", job_id: "j_known", wait: 45000 });
      assert.doesNotMatch(error.hint, /foreground/);
      return true;
    });
    await assert.rejects(run("act"), error => {
      assert.equal(error.code, "RESOURCE_BUSY");
      assert.deepEqual(error.details.next, { tool: "job", action: "wait", job_id: "j_known", wait: 45000 });
      assert.ok(!Object.hasOwn(error.details, "token"));
      return true;
    });
    const timeout = AbortSignal.timeout(40);
    await assert.rejects(run("tree", timeout), error => timeout.aborted &&
      (error === timeout.reason || error.name === "AbortError" && error.cause === timeout.reason));
    const pending = run("find");
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(invoked, 0);
    hold.resolve();
    assert.equal(await pending, 1);
  } finally { hold.resolve(); await locked; }
  assert.equal(invoked, 1);
});

test("smart operations blocked by a job name that job without persisting replay or deployment secrets", async () => {
  const project = fs.mkdtempSync(path.join(out, "reserved-"));
  const target = "busy-target", signal = AbortSignal.timeout(6000);
  await flows.writeFlow(project, loginFlow);
  const acquired = Promise.withResolvers(), release = Promise.withResolvers();
  const hold = flows.withOperation("job:deploy", { target, _job_id: "j_blocking" }, signal, async () => {
    acquired.resolve(); await release.promise;
  });
  try {
    await Promise.race([acquired.promise, hold]);
    const variables = { user: "sensitive-user", password: "sensitive-password" };
    const base = { project, target, smart: "auto", wait: 4000 };
    for (const [tool, input] of [
      ["ui_flow", { action: "replay", id: loginFlow.id, variables }],
      ...["deploy", "build_run"].map(action => ["run", { action, then_flow: loginFlow.id, flow_variables: variables }]),
    ]) {
      const result = await flows.invokeTool(tool, { ...base, ...input }, signal);
      assert.equal(result.status, "failed");
      assert.equal(result.error.code, "RESOURCE_BUSY");
      assert.notEqual(result.job_id, "j_blocking");
      assert.deepEqual(flows.actionReceipt(result).next, { tool: "job", action: "wait", job_id: "j_blocking", wait: 45000 });
      const stored = (await flows.database()).prepare("SELECT * FROM jobs WHERE id=?").get(result.job_id);
      assert.doesNotMatch(JSON.stringify(stored), /sensitive-/);
      await assert.rejects(flows.resumeJob(result.job_id, true), /cannot replay inputs/);
    }
  } finally { release.resolve(); await hold; }
});

test("deployment rejects malformed selectors before creating a job with effects", async () => {
  const project = fs.mkdtempSync(path.join(out, "invalid-assert-"));
  const count = (await flows.database()).prepare("SELECT count(*) AS n FROM jobs");
  const before = count.get().n;
  for (const visible of [{ regex: { text: "[" } }, { xpath: "count(//Button)" }, { text: "ok", regex_flags: "i" }]) {
    await assert.rejects(flows.invokeTool("run", { project, action: "deploy", target: "offline", smart: "auto",
      uninstall_first: true, assert: { visible } }, AbortSignal.timeout(500)), { code: "INVALID_INPUT" });
  }
  assert.equal(count.get().n, before);
});

test("short host previews keep action state, the matching job and useful recovery before large lists", () => {
  const payload = { steps: [{ data: "x".repeat(4000) }], controls: ["First"], passed: true, action_sent: true,
    effect_verified: false, progress: { completed: 1 }, session_id: "s", job_id: "j",
    status: "running", next: { tool: "job", action: "wait", job_id: "j" } };
  const ordered = flows.actionReceipt(payload);
  assert.deepEqual(ordered, payload);
  const head = JSON.stringify(ordered).slice(0, 320);
  for (const key of ["action_sent", "effect_verified", "progress", "session_id", "job_id", "next"]) assert.ok(head.includes(key));
  assert.equal(flows.actionReceipt({ error: { details: { action_sent: null } } }).action_sent, null);
  const busy = (code, next) => flows.actionReceipt({ job_id: "j_failed", error: { code, details: { next } } }).next;
  assert.equal(busy("INVALID_INPUT", payload.next), undefined);
  assert.equal(busy("RESOURCE_BUSY", { ...payload.next, job_id: "j_failed" }), undefined);
  assert.equal(busy("RESOURCE_BUSY", { ...payload.next, action: "resume" }), undefined);
});

test("a failed post-action frame discards only a confirmed closed session and preserves the original effect", () => {
  const receipt = { passed: true, action_sent: true, effect_verified: true, session_id: "owner", phase: "controls" };
  const failed = { status: "failed", kind: "ui_frame", error: { code: "UI_VIDEO_START", details: { session_closed: true } } };
  const result = flows.attachObservation(receipt, failed);
  assert.equal(result.session_closed, true);
  assert.ok(!("session_id" in result) && !("phase" in result));
  assert.ok(result.action_sent && result.effect_verified && result.passed);
  assert.deepEqual(result.observation_error, failed.error);
  const pending = flows.attachObservation(receipt, { job_id: "job", status: "running" });
  assert.equal(pending.session_id, "owner");
  const uncertain = flows.attachObservation(receipt, { error: { code: "DEVICE_CLEANUP_FAILED" } });
  assert.equal(uncertain.session_id, "owner");
  assert.equal(uncertain.session_closed, undefined);
});

test("a live build permits flow inspection but excludes writers before any device action", async t => {
  const project = fs.mkdtempSync(path.join(out, "building-"));
  const { id } = loginFlow, target = "offline-target", signal = AbortSignal.timeout(5000);
  await flows.writeFlow(project, loginFlow);
  const flow = input => flows.invokeTool("ui_flow", { project, ...input }, signal);
  const client = connect({ DEVECO_STATE_DIR: path.join(out, "migrate-client"), DEVECO_CONFIG: undefined });
  t.after(() => client.close());
  await client.initialize();
  const acquired = Promise.withResolvers(), release = Promise.withResolvers();
  const build = flows.withOperation("job:build", { project }, signal, async () => {
    acquired.resolve();
    await release.promise;
  });
  let waiting;
  try {
    await Promise.race([acquired.promise, build]);
    const held = await flows.resourceStatus();
    const { resource } = held.find(r => r.operation === "job:build" && r.owner_alive && r.resource.startsWith("project:"));
    const next = { tool: "job", action: "resources", resource, wait: 20000 };
    assert.deepEqual((await flow({ action: "list" })).flows.map(f => f.id), [id]);
    assert.deepEqual(await flow({ action: "show", id }), loginFlow);
    assert.equal((await flow({ action: "check", id })).flows[0].valid, true);
    const preview = await flow({ action: "migrate", id });
    assert.equal(preview.written, 0);
    await flows.withOperation("ui_flow", { action: "check", project, id, target }, signal, async () => {
      assert.ok((await flows.resourceStatus()).some(r => r.resource === "device:" + target));
    });
    const busy = e => {
      assert.equal(e.code, "RESOURCE_BUSY");
      assert.equal(e.details.operation, "job:build");
      assert.equal(e.details.owner_alive, true);
      assert.match(e.hint, /job:build/);
      assert.doesNotMatch(e.hint, /release_resource|foreground/);
      assert.deepEqual(flows.actionReceipt({ error: e }).next, next);
      return true;
    };
    await assert.rejects(flow({ action: "delete", id }), busy);
    const migration = await client.call("ui_flow", { project, action: "migrate", id, review_sha256: preview.review_sha256 });
    assert.ok(migration.isError);
    assert.equal(migration.data.error.code, "RESOURCE_BUSY");
    assert.deepEqual(migration.data.next, next);
    const replay = await flow({ action: "replay", id, target, smart: "auto", wait: 2000,
      variables: { user: "sensitive-user", password: "sensitive-password" } });
    assert.deepEqual(flows.actionReceipt(replay).next, next);
    assert.doesNotMatch(JSON.stringify(replay), /sensitive-|"token"/);
    await assert.rejects(flows.invokeTool("ui", navigation(project), signal), busy);
    for (const [name, input] of [
      ["ui_flow", { action: "record", project, id }],
      ["ui_flow", { action: "stop", project, discard: true }],
      ["job:flow_replay", { project, id, repair: false }],
      ["job:flow_replay", { project, id, repair: true }],
      ["ui", { action: "act", steps: [{ op: "click", selector: { key: "Login" } }], assert: loginFlow.assert, save_flow: { project, id } }],
    ]) {
      await assert.rejects(flows.withOperation(name, { target, ...input }, signal,
        () => assert.fail("The device handler must not run while the project is reserved")), busy);
    }
    assert.deepEqual(await flows.resourceStatus(), held);
    assert.deepEqual(flows.readFlow(project, id), loginFlow);
    const { tool, ...args } = migration.data.next;
    waiting = client.call(tool, args);
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally {
    release.resolve();
    await build;
  }
  const { data: free } = await waiting;
  assert.ok(free.available && free.action_sent === false && !free.next);
  assert.match(free.hint, /snapshot.*version.*preview/i);
  assert.deepEqual(flows.readFlow(project, id), loginFlow);
  assert.deepEqual(await flow({ action: "delete", id }), { deleted: id });
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("native flow files load, list and preserve selectors and step metadata", async (t) => {
  const project = fs.mkdtempSync(path.join(out, "proj-"));
  fs.mkdirSync(path.join(project, ".arkpilot/flows"), { recursive: true });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), JSON.stringify(loginFlow));
  fs.writeFileSync(path.join(project, ".arkpilot/flows/broken.json"), "{not json");
  const list = flows.matchFlows(project).flows;
  const login = list.find((f) => f.id === "login-flow");
  assert.equal(login.steps, 5);
  assert.deepEqual(login.variables, ["user", "password"]);
  assert.equal(login.has_assert, true);
  assert.ok(list.find((f) => f.id === "broken").invalid);
  t.mock.method(fs, "readdirSync", () => assert.fail("Opening a single flow must not recurse through matchFlows"));
  const flow = flows.readFlow(project, "login-flow");
  await flows.writeFlow(project, flow);
  const again = JSON.parse(fs.readFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), "utf8"));
  assert.deepEqual(again, loginFlow);
});

test("health check and list pagination agree even on invalid and out of order files", async () => {
  const project = fs.mkdtempSync(path.join(out, "pages-"));
  for (const id of ["zz", "a2", "a-1", "a_1"]) await flows.writeFlow(project, { ...loginFlow, id });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/incomplete.json"), "{");
  const signal = new AbortController().signal;
  const ids = [], errors = [];
  let offset = 0;
  do {
    const page = await flows.checkFlows(project, { limit: 2, offset }, signal);
    const list = flows.matchFlows(project, undefined, 2, undefined, offset);
    assert.deepEqual(page.flows.map(f => f.id), list.flows.map(f => f.id));
    assert.equal(page.next_offset, list.next_offset);
    assert.equal(page.total, 5);
    ids.push(...page.flows.map(f => f.id));
    errors.push(...page.flows.filter(f => !f.valid).map(f => f.id));
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.deepEqual(ids, ["a-1", "a2", "a_1", "incomplete", "zz"]);
  assert.deepEqual(errors, ["incomplete"]);
  await assert.rejects(flows.checkFlows(project, { id: "a2", offset: 1 }, signal), { code: "INVALID_INPUT" });
});

test("health checks parse v2 exact selectors without rewriting files or disclosing input values", async () => {
  const project = fs.mkdtempSync(path.join(out, "health-"));
  const dir=path.join(project, ".arkpilot/flows");
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,"login-flow.json");
  const flow=structuredClone(loginFlow);
  flow.requires=[{hidden:{text:"Offline",exact:false}}];
  flow.steps[0].selector={text:"Login",exact:true};
  flow.steps[0].expect={visible:{text:"Next",exact:true}};
  flow.steps[1].selector={xpath:"(//TextInput)[last()]"};
  const raw=JSON.stringify(flow);
  fs.writeFileSync(file,raw);
  const check=()=>flows.checkFlows(project,{id:flow.id,variables:{user:"private-value"}},new AbortController().signal);
  const result=await check();
  assert.equal(result.invalid,0);
  assert.deepEqual(result.flows[0].missing,["password"]);
  assert.equal(result.flows[0].converted_exact,3);
  assert.equal(flows.readFlow(project,flow.id).requires[0].hidden.text_match,"contains");
  assert.equal(result.flows[0].warnings[0].code,"POSITIONAL_SELECTOR");
  assert.doesNotMatch(JSON.stringify(result),/private-value/);
  assert.deepEqual(flows.readFlow(project,flow.id).steps[0].selector,{text:"Login",text_match:"exact"});
  assert.equal(fs.readFileSync(file,"utf8"),raw);
  for(const selector of [{text:"x",exact:true,text_match:"contains"},{exact:true},{text:"x",exact:"true"},{regex:{text:"["}}]){
    flow.steps[0].selector=selector;fs.writeFileSync(file,JSON.stringify(flow));
    assert.equal((await check()).invalid,1);
  }
});

test("invalid flows cannot silently press Back, wipe text, or scroll down", async () => {
  const project = path.join(out, "invalid-inputs");
  const file = path.join(project, ".arkpilot/flows/invalid-inputs.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const invalid of [{ version: 1 }, { version: undefined },
    ...[{ action: "key" }, { action: "key", keys: ["Back"] }, { action: "dircFling" },
      { action: "dircFling", direction: 5 }, { action: "tap" }, { action: "focusInput" },
      { action: "input", selector: { id: "field" }, value: "${unbound}" },
      { action: "tap", point: { xPercent: -1, yPercent: 10 } }, { action: "key", key: "not-a-key" },
      { action: "waitHidden", selector: { key: "gone" }, alternates: [{ key: "unrelated" }] },
      { action: "waitVisible", selector: { key: "ready" }, timeoutMs: 4294967296 },
      { action: "key", key: "Back", timeout_ms: 300 },
      { action: "tap", selector: { key: "ok" }, point: { xPercent: 5, yPercent: 4 } },
      { action: "drag", selector: { id: "start" }, endSelector: { id: "end" },
        gesture: { fromXPercent: 10, fromYPercent: 20, toXPercent: 80, toYPercent: 90 } }].map(step => ({ steps: [{ id: "broken", ...step }] }))]) {
    fs.writeFileSync(file, JSON.stringify({ ...loginFlow, id: "invalid-inputs", ...invalid }));
    await assert.rejects(flows.replayFlow(project, "invalid-inputs", "missing-device", {}, {}, AbortSignal.timeout(1000), () => {}),
      { code: "FLOW_INVALID" });
  }
});

test("replay and deployment require every referenced variable and reject misspelled names without exposing values", async () => {
  const project = path.join(out, "variable-uses");
  const flow = structuredClone(loginFlow);
  flow.variables.user.required = false;
  await flows.writeFlow(project, flow);
  const values = { password: "private-password", usr: "private-name" };
  const rejected = error => {
    assert.equal(error.code, "INVALID_INPUT");
    assert.deepEqual(error.details.missing, ["user"]);
    assert.deepEqual(error.details.unknown, ["usr"]);
    assert.doesNotMatch(JSON.stringify(error), /private-/);
    return true;
  };
  assert.throws(() => flows.requireFlowVariables(flow, values), rejected);
  await assert.rejects(flows.replayFlow(project, flow.id, "missing-device", values, {}, AbortSignal.timeout(1000), () => {}), rejected);
  assert.doesNotThrow(() => flows.requireFlowVariables(flow, { user: "", password: "" }));
});

test("all persisted selector positions enforce the native UI contract before replay", async () => {
  const project = path.join(out, "selectors");
  const file = path.join(project, ".arkpilot/flows/selectors.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const advanced = { xpath: "//Button", regex: { text: "S.*" }, regex_flags: "i", text_match: "prefix", within: "form", index: -1, description: "Save", focused: true };
  const slots = [
    s => ({ steps: [{ id: "s1", action: "tap", selector: s }] }),
    s => ({ steps: [{ id: "s1", action: "drag", selector: { id: "start" }, endSelector: s }] }),
    s => ({ steps: [{ id: "s1", action: "tap", selector: { id: "start" }, alternates: [s] }] }),
    s => ({ assert: { visible: s } }), s => ({ assert: { hidden: s } }), s => ({ assert: { visible: { id: "end" }, alternates: [s] } }),
  ];
  for (const slot of slots) {
    const flow = { ...loginFlow, id: "selectors", ...slot(advanced) };
    await flows.writeFlow(project, flow);
    assert.deepEqual(await flows.showFlow(project, flow.id), flow);
    for (const [key, value] of Object.entries({ textMode: "exact", node_id: "go", bundle_name: "b", clickableOnly: true, onScreenOnly: true, limit: 2 })) {
      const raw = JSON.stringify({ ...flow, ...slot({ ...advanced, [key]: value }) });
      fs.writeFileSync(file, raw);
      assert.ok(flows.matchFlows(project).flows[0].invalid.includes(key), key);
      await assert.rejects(flows.replayFlow(project, flow.id, "missing-device", {}, {}, AbortSignal.timeout(1000), () => {}),
        error => error.code === "FLOW_INVALID" && error.message.includes(key));
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
  }
});

test("draft discovery survives reconnect, isolates project/target and hides input secrets", async () => {
  const project = path.join(out, "draft-project"), other = path.join(out, "other-project");
  const app = loginFlow.app;
  await flows.startRecording(project, "offline-target", "draft", "Draft", app);
  const prepare = (op) => flows.prepareRecording("offline-target", [{ op }], false);
  await flows.recordActions(await prepare("input"), [{ action: { action: "input", x: 10, y: 10, text: "secret-input", append: true }, selector: { id: "field" } }], async () => assert.fail("selector recording needs no display size"));
  const click = { action: "click", x: 5, y: 10 };
  await assert.rejects(flows.recordActions(await prepare("click"), [{ action: click }], async () => {
    throw new DOMException("Cancelled", "AbortError");
  }), { name: "AbortError" });
  await assert.rejects(flows.prepareRecording("offline-target", [{ op: "click" }], false, true), { code: "INVALID_INPUT" });
  const persisted = await flows.kvGet("recording:offline-target");
  assert.doesNotMatch(persisted, /secret-input|"values"/);
  assert.equal(JSON.parse(persisted).flow.steps[0].append, true);
  assert.equal((await flows.listDrafts(other)).length, 0);
  const list = await flows.listDrafts(project); assert.equal(list[0].target, "offline-target");
  const shown = await flows.showFlow(project, "draft"); assert.equal(shown.status, "draft"); assert.doesNotMatch(JSON.stringify(shown), /secret-input/);
  // A newly loaded domain reads the persisted draft instead of an in-memory singleton.
  const reconnected = await import(`${pathToFileURL(bundle).href}?reconnect=1`);
  try {
    assert.equal((await reconnected.showFlow(project, "draft")).status, "draft");
    await assert.rejects(reconnected.stopRecording("offline-target", { discard: true }), { code: "INVALID_INPUT" });
    await assert.rejects(reconnected.stopRecording("offline-target", { project: other, discard: true }), (e) => e.code === "INVALID_INPUT");
    await assert.rejects(reconnected.stopRecording("offline-target", { project }), (e) => e.code === "INVALID_INPUT");
    assert.equal((await reconnected.stopRecording("offline-target", { project, discard: true })).discarded, "draft");
    assert.equal((await flows.listDrafts(project)).length, 0);
  } finally { await reconnected.stopCleanup(); reconnected.closeDatabase(); }
});

test("obsolete drafts cannot be used or expose values, and only their owner can discard them", async () => {
  const project = path.join(out, "obsolete-draft"), target = "retired", key = "recording:" + target;
  const raw = JSON.stringify({ project, target, flow: loginFlow, started: Date.now(), values: { user: "secret-typed-text" } });
  await flows.kvSet(key, raw);
  for (const read of [
    () => flows.prepareRecording(target, [{ op: "click" }], false),
    () => flows.showFlow(project, loginFlow.id),
    () => flows.stopRecording(target, { project, assert: loginFlow.assert }),
  ]) {
    await assert.rejects(read(), e => e.code === "FLOW_INVALID" && !JSON.stringify(e).includes("secret-typed-text"));
    assert.equal(await flows.kvGet(key), raw);
  }
  await assert.rejects(flows.stopRecording(target, { project: out, discard: true }), { code: "INVALID_INPUT" });
  assert.equal((await flows.stopRecording(target, { project, discard: true })).discarded, loginFlow.id);
  assert.equal(await flows.kvGet(key), undefined);
});

test("recorded focus typing uses required secret variables and never stores literal input in a saved flow", () => {
  const flow = structuredClone(loginFlow);
  const step = flows.makeStep(flow, { action: "type", text: "private-password" });
  assert.equal(step.action, "focusInput");
  const name = step.value.slice(2, -1);
  assert.deepEqual(flow.variables[name], { required: true, secret: true });
  assert.doesNotMatch(JSON.stringify({ ...flow, steps: [step] }), /private-password/);
});

test("recording never saves an unlocatable coordinate action when the display is unavailable", () => {
  for (const action of ["click", "double_click", "long_click", "input", "clear_text", "swipe", "drag", "fling"]) {
    const flow = structuredClone(loginFlow), before = structuredClone(flow);
    const input = { action, x: 20, y: 30, x2: 70, y2: 80, text: "private" };
    assert.equal(flows.makeStep(flow, input, undefined, undefined), undefined, action);
    assert.deepEqual(flow, before);
  }
  const drag = { action: "drag", x: 20, y: 30, x2: 70, y2: 80, to: { id: "end" } };
  const step = flows.makeStep(structuredClone(loginFlow), drag, { id: "start" }, undefined);
  assert.deepEqual([step.selector, step.endSelector], [{ id: "start" }, { id: "end" }]);
  assert.equal(flows.recordsCoordinates(drag, step.selector), false);
  assert.equal(flows.recordsCoordinates(drag), true);
});

test("flow recording preflights every step before recording and retains selector waits", async () => {
  const ready = { key: "Ready" }, steps = [{ op: "click", selector: ready }];
  for (const invalid of [{ op: "mouse_move" }, { op: "key", keys: ["Back"] }, { op: "wait", ms: 100 }]) {
    await assert.rejects(flows.prepareRecording("offline", [...steps, invalid], true), e => e.code === "INVALID_INPUT" && e.details.index === 1);
  }
  await flows.prepareRecording("offline", [...steps, { op: "wait", selector: ready }], true);
  const action = { action: "swipe", x: 1, y: 1, x2: 3, y2: 4, speed: 700, to: { key: "End" } };
  await flows.saveExecutedFlow(out, "selector-wait", "ready", loginFlow.app, [
    { action, selector: ready },
    { action: { action: "wait" }, selector: ready, timeoutMs: 1800 },
  ], { visible: ready });
  const saved = flows.readFlow(out, "selector-wait");
  assert.equal(saved.steps[0].velocity, 700);
  assert.equal(saved.steps[0].gesture, undefined);
  assert.deepEqual(saved.steps[1], { id: "s2", action: "waitVisible", selector: ready, timeoutMs: 1800 });
});

test("flow search ranks labels, steps and assertions, discloses invalid files and never indexes input values", async () => {
  const project = path.join(out, "search");
  await flows.writeFlow(project, { ...loginFlow, steps: [...loginFlow.steps, { id: "s6", action: "input", selector: { key: "comment" }, value: "NeverIndexThis" }] });
  await flows.writeFlow(project, { ...loginFlow, id: "home", name: "打开首页", steps: [], start: { mode: "attach" } });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/invalid.json"), "{");
  const result = flows.matchFlows(project, "首页", 1);
  assert.equal(result.total, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.invalid_ids, ["invalid"]);
  assert.match(result.next, /check\(project,id\) offline.*Omit target and repair/);
  assert.match(flows.matchFlows(project).next, /show\(project,id\) only/);
  assert.match(flows.matchFlows(project).next, /check\(project,id\).*Omit smart, wait and repair on check/);
  assert.equal(result.flows[0].id, "home");
  assert.equal(result.flows[0].start, "attach");
  assert.deepEqual(result.flows[0].match.fields, ["name", "assert"]);
  const match = flows.matchFlows(project, "登录");
  assert.equal(match.flows[0].start, "restart");
  assert.deepEqual(match.flows[0].match.fields, ["steps"]);
  assert.equal(flows.matchFlows(project, "NeverIndexThis").total, 0);
  assert.equal(flows.matchFlows(project, "登录", 5, "another.app").total, 0);
  assert.ok(!JSON.stringify(match).includes("NeverIndexThis"));
  await flows.writeFlow(project, { ...loginFlow, id: "tabs", name: "我的标签管理" });
  assert.equal(flows.matchFlows(project, "我的收藏").total, 0);
  assert.match(flows.matchFlows(project, "我的收藏").next, /ui_flow check/);
  assert.doesNotMatch(flows.matchFlows(project, "我的收藏").next, /Valid candidates/);
  assert.equal(flows.matchFlows(project, "我的").flows[0].id, "tabs");
  await flows.writeFlow(project, { ...loginFlow, id: "favorite", name: "打开收藏" });
  assert.deepEqual(flows.matchFlows(project, "我的收藏").flows.map(f => f.id), ["favorite"]);
});

test("offline migration pins selection and source, persists exact constraints and never rewrites valid files", async () => {
  const { project, id, write } = await tapFlow("Done");
  const signal = AbortSignal.timeout(5000), file = id => path.join(project, ".arkpilot/flows", id + ".json");
  const current = flows.readFlow(project, id);
  const original = fs.readFileSync(file(id), "utf8");
  const migrate = options => flows.invokeTool("ui_flow", { action: "migrate", project, ...options }, signal);
  const selector = { text: "private-label", textMode: "exact", clickableOnly: true, bundle_name: current.app.bundleName };
  const legacy = { ...current, id: "old", version: 1, requires: [{ visible: { node_id: "Go" } }],
    steps: [{ id: "start", action: "tap", selector, expect: { visible: { text: "page", exact: false } } }] };
  write(".arkpilot/flows/old.json", legacy);
  write(".arkpilot/flows/renamed.json", { ...current, id: "renamed", assert: { visible: { text: "private-result", exact: true } } });
  const preview = await migrate({});
  assert.equal(preview.mode, "preview", JSON.stringify(preview));
  assert.equal(preview.written, 0);
  assert.equal(preview.ready, 2);
  assert.equal(preview.total, 3);
  assert.deepEqual(preview.flows.find(item => item.id === "old").fields,
    { node_id: "id", textMode: "text_match", clickableOnly: "clickable", bundle_name: "bundle", exact: "text_match" });
  assert.doesNotMatch(JSON.stringify(preview), /private-label|private-result/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file("old"))), legacy);
  const digest = preview.review_sha256;
  assert.match(digest, /^[a-f0-9]{64}$/);
  await assert.rejects(migrate({ id: "old", review_sha256: digest }), { code: "CONFLICT" });
  const other = await tapFlow("Done");
  other.write(".arkpilot/flows/old.json", legacy);
  const one = await migrate({ id: "old" });
  await assert.rejects(migrate({ project: other.project, id: "old", review_sha256: one.review_sha256 }), { code: "CONFLICT" });
  fs.appendFileSync(file("renamed"), "\n");
  await assert.rejects(migrate({ review_sha256: digest }), { code: "CONFLICT" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file("old"))), legacy);
  const fresh = await migrate({});
  const applied = await migrate({ review_sha256: fresh.review_sha256 });
  assert.equal(applied.mode, "apply");
  assert.equal(applied.written, 2);
  assert.match(applied.next, /ui_flow check\(project,id\) without target.*show\(project,id\)/);
  assert.equal(fs.readFileSync(file(id), "utf8"), original);
  const migrated = flows.readFlow(project, "old");
  assert.deepEqual(migrated.requires, [{ visible: { id: "Go" } }]);
  assert.deepEqual(migrated.steps[0].selector,
    { text: "private-label", text_match: "exact", clickable: true, bundle: current.app.bundleName });
  assert.deepEqual(migrated.steps[0].expect, { visible: { text: "page", text_match: "contains" } });
  assert.deepEqual(flows.readFlow(project, "renamed").assert.visible, { text: "private-result", text_match: "exact" });
  await assert.rejects(migrate({ review_sha256: fresh.review_sha256 }), { code: "CONFLICT" });
  assert.equal((await migrate({})).ready, 0);
});

test("migration blocks ambiguous, sensitive, side-effecting and linked sources without leaking contents", async () => {
  const { project, id, write } = await tapFlow("Done");
  const signal = AbortSignal.timeout(5000), dir = path.join(project, ".arkpilot/flows");
  const legacy = { ...flows.readFlow(project, id), version: 1 };
  const blocked = {
    lost: { selector: { key: "Go", onScreenOnly: true } }, false: { selector: { key: "Go", clickableOnly: false } },
    cross: { selector: { key: "Go", bundle_name: "another.app" } }, weak: { selector: { type: "Button" } },
    payment: { selector: { key: "confirmPayment" } }, toggle: { selector: { key: "ok", type: "Switch" } },
    private: { action: "input", value: "personal-input", selector: { key: "field" } },
    point: { point: { xPercent: 5, yPercent: 10 } }, position: { selector: { text: "private-label", index: 1 } },
    unsupported: { selector: { text: "page", textMode: "exact", text_match: "contains" } },
  };
  for (const [name, step] of Object.entries(blocked))
    write(".arkpilot/flows/" + name + ".json", { ...legacy, id: name, steps: [{ id: "start", action: "tap", ...step }] });
  write(".arkpilot/flows/missing.json", { ...legacy, id: "missing", assert: undefined });
  write(".arkpilot/flows/ready.json", { ...legacy, id: "ready" });
  const doubled = JSON.stringify({ ...legacy, id: "duplicate" }).replace('"key":"Go"', '"k\\u0065y":"Delete","key":"Go"');
  fs.writeFileSync(path.join(dir, "duplicate.json"), doubled);
  const external = path.join(project, "external.json");
  fs.writeFileSync(external, JSON.stringify({ ...legacy, id: "hard" }));
  fs.linkSync(external, path.join(dir, "hard.json"));
  fs.symlinkSync(external, path.join(dir, "symbol.json"));
  const names = fs.readdirSync(dir).filter(name => name !== "ready.json");
  const before = names.map(name => fs.readFileSync(path.join(dir, name), "utf8"));
  const migrate = options => flows.invokeTool("ui_flow", { action: "migrate", project, ...options }, signal);
  const preview = await migrate({});
  assert.equal(preview.ready, 1, JSON.stringify(preview));
  assert.equal(preview.blocked, Object.keys(blocked).length + 4);
  assert.doesNotMatch(JSON.stringify(preview), /personal-input|private-label/);
  const result = await migrate({ review_sha256: preview.review_sha256 });
  assert.equal(result.written, 1);
  assert.deepEqual(names.map(name => fs.readFileSync(path.join(dir, name), "utf8")), before);
  assert.equal(flows.readFlow(project, "ready").version, 2);
  await assert.rejects(migrate({ id: "ready", ids: ["ready"] }), { code: "INVALID_INPUT" });
  await assert.rejects(migrate({ ids: ["ready", "ready"] }), { code: "INVALID_INPUT" });
  const linked = fs.mkdtempSync(path.join(out, "link-"));
  fs.symlinkSync(path.dirname(dir), path.join(linked, ".arkpilot"), "junction");
  await assert.rejects(migrate({ project: linked }), { code: "CONFLICT" });
});

function navigation(project, ids = {}) {
  return { action: "act", smart: "auto", target: "test", steps: [{ op: "click", selector: { key: "Go" }, timeout_ms: 200 }],
    assert: { visible: { key: "Done" }, timeout_ms: 200 }, learn_flow: { project, id: "go-done", navigation_only: true, ...ids } };
}

test("learning needs two independent visits in one task and creates a guarded, discoverable attach flow", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(8000);
  const visit = (ids, overrides) => flows.invokeTool("ui", { ...navigation(project, ids), ...overrides }, signal);
  const file = path.join(project, ".arkpilot/flows/go-done.json");
  const first = await visit();
  assert.equal(first.learned_flow?.status, "candidate", JSON.stringify(first));
  assert.equal(state.taps, 1);
  assert.equal(fs.existsSync(file), false);
  assert.doesNotMatch(JSON.stringify(first.learned_flow), /private-screen|com.example.app|Go|Done/);
  const { task_id, candidate_id } = first.learned_flow, ids = { task_id, candidate_id };
  assert.equal((await visit()).learned_flow.status, "skipped", "an already satisfied destination never counts");
  assert.equal(state.taps, 1);
  state.taps = 0;
  const secondTask = await visit();
  assert.equal(secondTask.learned_flow.status, "candidate");
  assert.notEqual(secondTask.learned_flow.task_id, task_id);
  assert.equal(fs.existsSync(file), false);
  state.taps = 0;
  await assert.rejects(visit({ task_id, candidate_id: secondTask.learned_flow.candidate_id }), { code: "CONFLICT" });
  await assert.rejects(visit(ids, { target: "another" }), { code: "CONFLICT" });
  await assert.rejects(visit(ids, { assert: { visible: { key: "Other" } } }), { code: "CONFLICT" });
  assert.equal(state.taps, 0);
  const saved = await visit(ids);
  assert.equal(saved.learned_flow.status, "saved", JSON.stringify(saved));
  assert.equal(saved.saved_flow.saved, "go-done");
  assert.equal(state.taps, 1);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-screen|candidate_id|task_id|windowId|xPercent|yPercent/);
  const flow = flows.readFlow(project, "go-done");
  assert.equal(flow.start.mode, "attach");
  assert.deepEqual(flow.requires, [{ visible: { key: "Go" } }, { hidden: { key: "Done", bundle: loginFlow.app.bundleName } }]);
  await assert.rejects(visit(ids), { code: "CONFLICT" }, "receipt cannot be replayed");
  const lookup = (action, args) => flows.invokeTool("ui_flow", { project, action, ...args }, signal);
  assert.equal((await lookup("list", { query: "go-done" })).flows[0].id, "go-done");
  assert.equal((await lookup("check", { id: "go-done", target: "test" })).flows[0].current.ready, false);
  state.taps = 0;
  assert.equal((await lookup("check", { id: "go-done", target: "test" })).flows[0].current.ready, true);
  const replay = await lookup("replay", { id: "go-done", target: "test", smart: "auto", wait: 3000 });
  assert.equal(replay.result?.effect_verified, true, JSON.stringify(replay));
  assert.equal(state.taps, 1);
  state.taps = 0;
  const reused = await visit({ id: "new-name" }, {
    steps: [{ op: "click", selector: { key: "Go", bundle: state.bundle }, timeout_ms: 500 }],
    assert: { visible: { key: "Done", bundle: state.bundle }, timeout_ms: 600 },
  });
  assert.equal(reused.learned_flow.status, "existing");
  assert.equal(reused.learned_flow.id, "go-done");
  assert.equal(fs.existsSync(path.join(path.dirname(file), "new-name.json")), false);
});

test("learning refuses private, read-only and state-changing plans before input", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(6000);
  const act = changes => flows.invokeTool("ui", { ...navigation(project), ...changes }, signal);
  const request = navigation(project).learn_flow;
  for (const step of [
    { op: "input", selector: { key: "Go" }, text: "private-input" },
    { op: "click", x: 15, y: 20 }, { op: "key", key: "Back" }, { op: "wait", selector: { key: "Go" } },
    ...[{ key: "DeleteItem" }, { key: "signIn" }, { key: "logOut" }, { key: "sign_up" }, { id: "PAYNow" },
      { key: "add_to_cart" }, { key: "go", type: "Checkbox" }, { key: "entry_123456" }, { text: "private-label" },
      { key: "Go", bundle: "other.app" }, { key: "Go", index: 0 }, { id: "9182" }, { key: "Go", id: "Go" }]
      .map(selector => ({ op: "click", selector })),
  ]) {
    await assert.rejects(act({ steps: [step] }), e => {
      assert.equal(e.code, "INVALID_INPUT");
      assert.doesNotMatch(JSON.stringify(e), /private-input|private-label/);
      return true;
    });
  }
  for (const changes of [{ smart: undefined }, { smart: "frame" }, { assert: { hidden: { key: "Go" } } },
    { session_id: "00000000-0000-4000-8000-000000000000" }, { save_flow: { project, id: "save" } },
    { learn_flow: { ...request, navigation_only: false } }, { learn_flow: { ...request, unexpected: true } },
    { learn_flow: { ...request, candidate_id: "00000000-0000-4000-8000-000000000000" } }]) {
    await assert.rejects(act(changes), { code: "INVALID_INPUT" });
  }
  await flows.startRecording(project, "test", "active", "record", loginFlow.app);
  try { await assert.rejects(act({}), { code: "CONFLICT" }); }
  finally { await flows.stopRecording("test", { project, discard: true }); }
  assert.equal(state.taps, 0);
  assert.deepEqual(fs.readdirSync(path.join(project, ".arkpilot/flows")), ["tap.json"]);
});

test("live labels, ambiguous keys, original pages and concurrent writers are checked independently", async () => {
  const { project, state, write } = await tapFlow("Done"), signal = AbortSignal.timeout(8000);
  const visit = ids => flows.invokeTool("ui", navigation(project, ids), signal);
  const tree = (key, extra = {}) => ({ attributes: { key, type: "Button", bundleName: state.bundle, focused: true,
    windowId: "1", bounds: "[0,0][400,800]", ...extra } });
  for (const danger of [{ text: "确认支付" }, { text: "注销账号" }, { text: "加入购物车" }, { text: "Add to cart" },
    { text: "Sign in" }, { text: "Log out" }, { text: "Sign-up" }, { text: "Apply changes" }, { text: "立即续费" },
    { checkable: true }, { type: "Toggle" }, { clickable: false },
    { text: "Next", description: "Next", accessibilityText: "Delete" }, { text: "Next", content: "提交" }]) {
    state.tree = () => tree("Go", danger);
    const refused = await visit();
    assert.equal(refused.action_sent, false);
    assert.equal(refused.learned_flow.status, "skipped");
    assert.equal(refused.error.code, "FLOW_PRECONDITION_FAILED");
  }
  state.tree = () => ({ ...tree("Go"), children: [tree("Go", { type: "Text" })] });
  const duplicate = await visit();
  assert.equal(duplicate.action_sent, false);
  assert.equal(duplicate.learned_flow.status, "skipped");
  assert.equal(state.taps, 0);
  state.tree = n => n ? tree("Done") : tree("Go", { pagePath: "first.ets" });
  const first = (await visit()).learned_flow;
  state.taps = 0;
  state.tree = n => n ? tree("Done") : tree("Go", { pagePath: "unrelated.ets" });
  const receipt = ({ task_id, candidate_id }) => ({ task_id, candidate_id });
  const unrelated = await visit(receipt(first));
  assert.equal(unrelated.learned_flow.status, "skipped");
  assert.equal(unrelated.action_sent, false);
  assert.equal(state.taps, 0);
  const next = (await visit()).learned_flow;
  state.taps = 0;
  state.onTap = () => write(".arkpilot/flows/go-done.json", { user: "do-not-overwrite" });
  const raced = await visit(receipt(next));
  assert.equal(raced.learned_flow.status, "conflict");
  assert.equal(raced.passed, true, "an already verified navigation must not be repeated because creation failed");
  assert.equal(raced.action_sent, true);
  await assert.rejects(visit(), { code: "CONFLICT" });
  assert.equal(state.taps, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, ".arkpilot/flows/go-done.json"))), { user: "do-not-overwrite" });
});

test("identity, display and ability are checked on live inspection and before a scoped step", async () => {
  const { project, id, state } = await tapFlow("Done"), signal = AbortSignal.timeout(8000);
  const flow = flows.readFlow(project, id);
  flow.steps[0].scope = { display_id: 0, window_type: "app", ability_name: flow.app.ability };
  await flows.writeFlow(project, flow);
  const inspect = async () => (await flows.checkFlows(project, { target: "test", id }, signal)).flows[0].current;
  const replay = () => flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  for (const [windowRow, ability] of [["Main 1 7 1 1", flow.app.ability], ["System 0 7 1 2001", flow.app.ability],
    ["Other 0 7 2 1", flow.app.ability], ["Main 0 7 1 1", "OtherAbility"]]) {
    Object.assign(state, { windowRow, ability });
    const current = await inspect();
    assert.equal(current.scope_verified, false);
    assert.equal(current.ready, false);
    await assert.rejects(replay(), e => e.code === "FLOW_STEP_FAILED" && e.details.cause.code === "FLOW_PRECONDITION_FAILED");
    assert.equal(state.taps, 0);
  }
  state.ability = flow.app.ability;
  assert.equal((await inspect()).ready, true);
  const result = await replay();
  assert.equal(result.effect_verified, true);
  assert.equal(state.taps, 1);
});

test("a replay distinguishes action completion, a new destination and a read-only assertion", async () => {
  const { project, id, state } = await tapFlow("Done"), signal = AbortSignal.timeout(6000);
  const flow = flows.readFlow(project, id);
  const run = async overrides => {
    await flows.writeFlow(project, { ...flow, ...overrides });
    return flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  };
  const noAssertion = await run({ assert: undefined });
  assert.equal(noAssertion.passed, true);
  assert.equal(noAssertion.effect_verified, false);
  assert.equal(noAssertion.assertion, null);
  state.taps = 0;
  const same = await run({ assert: { visible: { type: "Button" } } });
  assert.equal(same.assertion.passed, true);
  assert.equal(same.assertion.already_satisfied, true);
  assert.equal(same.effect_verified, false);
  const current = await run({ steps: [] });
  assert.equal(current.assertion.passed, true);
  assert.equal(current.effect_verified, true);
  assert.equal(state.taps, 1, "read-only assertion sends no input");
});

test("recorded root scope preserves display, ability and on-screen constraints without treating root as app", async () => {
  const { project, id, state, write } = await tapFlow("Done"), signal = AbortSignal.timeout(8000);
  const selector = { text: "Explore", type: "Button", textMode: "exact", bundle_name: state.bundle,
    clickableOnly: false, onScreenOnly: true, limit: 20 };
  const scope = { display_id: 0, window_type: "root", ability_name: "EntryAbility" };
  const step = { id: "enter", action: "tap", selector: { ...selector, displayId: "0" }, timeoutMs: 180, scope };
  const template = { ...flows.readFlow(project, id), steps: [step], assert: { visible: { ...selector, text: "Result" } } };
  const migrate = args => flows.invokeTool("ui_flow", { action: "migrate", project, id, ...args }, signal);
  for (const conflict of [{ displayId: "2" }, { limit: 3 }, { onScreenOnly: false }, { state: "visible" }]) {
    write(".arkpilot/flows/tap.json", { ...template, steps: [{ ...step, selector: { ...step.selector, ...conflict } }] });
    assert.equal((await migrate({})).blocked, 1);
  }
  write(".arkpilot/flows/tap.json", template);
  assert.throws(() => flows.readFlow(project, id), { code: "FLOW_INVALID" });
  const preview = await migrate({});
  assert.equal(preview.ready, 1);
  assert.equal(preview.flows[0].fields.displayId, "scope.display_id");
  assert.equal((await migrate({ review_sha256: preview.review_sha256 })).written, 1);
  const saved = flows.readFlow(project, id);
  assert.deepEqual(saved.steps[0].scope, scope);
  assert.deepEqual(saved.steps[0].selector, { text: "Explore", type: "Button", text_match: "exact", state: "on_screen", bundle: state.bundle });
  assert.equal(saved.assert.visible.state, "on_screen");
  const inspect = async () => (await flows.checkFlows(project, { target: "test", id }, signal)).flows[0].current;
  const tree = (root = {}, child = {}) => ({ attributes: { type: "root", focused: true, displayId: 0, windowId: 1,
    abilityName: "EntryAbility", bounds: "[0,0][400,800]", bundleName: state.bundle, ...root },
    children: [{ attributes: { type: "Button", text: state.taps ? "Result" : "Explore", clickable: false, bounds: "[50,50][150,100]", ...child } }] });
  for (const mismatch of [{ type: "WindowScene" }, { displayId: 1 }, { abilityName: "OtherAbility" }, { abilityName: undefined }]) {
    state.tree = () => tree(mismatch);
    assert.equal((await inspect()).ready, false);
  }
  state.tree = () => tree({}, { displayId: 1 });
  assert.equal((await inspect()).ready, false);
  state.tree = () => tree({}, { bounds: "[50,850][150,900]" });
  assert.equal((await inspect()).matches, 0);
  state.tree = () => tree({ type: "WindowScene" });
  const replay = () => flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  await assert.rejects(replay(), e => e.details?.cause?.code === "FLOW_PRECONDITION_FAILED");
  assert.equal(state.taps, 0);
  state.tree = () => tree();
  assert.equal((await inspect()).ready, true);
  assert.equal((await replay()).effect_verified, true);
  assert.equal(state.taps, 1);
});

test("a symbolic UITest id is distinct from an ArkUI key at each learned click, wait and assertion", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(5000);
  state.tree = n => ({ attributes: { id: n ? "Destination" : "Entry", key: "Other", bundleName: state.bundle,
    type: "Button", bounds: "[0,0][400,800]", windowId: 1, focused: true } });
  const visit = ids => flows.invokeTool("ui", { ...navigation(project, ids),
    steps: [{ op: "click", selector: { id: "Entry" } }, { op: "wait", selector: { id: "Destination" } }],
    assert: { visible: { id: "Destination" } } }, signal);
  const { task_id, candidate_id } = (await visit()).learned_flow;
  state.taps = 0;
  assert.equal((await visit({ task_id, candidate_id })).learned_flow.status, "saved");
  const learned = flows.readFlow(project, "go-done");
  assert.deepEqual(learned.steps.map(step => step.selector), [{ id: "Entry" }, { id: "Destination" }]);
  assert.deepEqual(learned.assert.visible, { id: "Destination" });
});

test("a learning receipt is not durable and expires before a delayed repeat can dispatch", async t => {
  const { project, state } = await tapFlow("Done");
  const first = await flows.invokeTool("ui", navigation(project), AbortSignal.timeout(4000));
  const { task_id, candidate_id } = first.learned_flow;
  const { learn_flow, target, steps, assert: goal } = navigation(project, { task_id, candidate_id });
  const args = [learn_flow, target, loginFlow.app, steps, goal];
  const fresh = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import assert from "node:assert/strict";',
    'import { prepareLearning } from ' + JSON.stringify(pathToFileURL(bundle).href) + ';',
    'await assert.rejects(prepareLearning(...' + JSON.stringify(args) + '), {code:"CONFLICT"});',
  ].join("\n")], { encoding: "utf8", timeout: 5000 });
  assert.equal(fresh.status, 0, fresh.stderr);
  const expired = performance.now() + 601000;
  const clock = t.mock.method(performance, "now", () => expired);
  try { await assert.rejects(flows.prepareLearning(...args), { code: "CONFLICT" }); }
  finally { clock.mock.restore(); }
  assert.equal(state.taps, 1);
  assert.equal(fs.existsSync(path.join(project, ".arkpilot/flows/go-done.json")), false);
});

test("a checklist replay never re-sends input to prove an already satisfied destination", async () => {
  const { project, id, state } = await tapFlow("Go");
  const signal = AbortSignal.timeout(5000);
  const input = { project, id, smart: "auto", test_id: "check", checklist_item: "destination" };
  const replay = () => flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  await assert.rejects(flows.withOperation("job:flow_replay", { project, id, target: "test" }, signal,
    () => flows.smartRun("test", input, [], signal, replay)), error => {
      assert.equal(error.code, "EVIDENCE_MISSING");
      assert.equal(error.details.action_sent, false);
      assert.equal(error.details.already_satisfied, true);
      assert.match(error.hint, /test_step/);
      return true;
    });
  assert.equal(state.taps, 0);
});

test("ambiguous destination evidence never records a candidate or authorizes a repeated tap", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(5000);
  const node = key => ({ attributes: { key, type: "Button", bundleName: state.bundle, focused: true,
    windowId: "1", bounds: "[0,0][400,800]" } });
  state.tree = n => n ? { ...node("Done"), children: [node("Done")] } : node("Go");
  const result = await flows.invokeTool("ui", navigation(project), signal);
  try {
    assert.equal(result.passed, false);
    assert.equal(result.action_sent, true);
    assert.equal(result.effect_verified, false);
    assert.equal(result.observation_error.code, "FLOW_PRECONDITION_FAILED");
    assert.equal(result.learned_flow.status, "skipped");
    assert.equal(result.learned_flow.candidate_id, undefined);
    assert.equal(state.taps, 1);
  } finally {
    if (result.session_id) await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id: result.session_id }, signal);
  }
});

test("learned navigation guards the actual button, page and destination without storing labels", async () => {
  const { project, state, write } = await tapFlow("Done"), signal = AbortSignal.timeout(9000);
  const id = "go-done", file = path.join(project, ".arkpilot/flows", id + ".json");
  const image = { attributes: { type: "Image", key: "Go", clickable: false, bounds: "[0,0][100,100]" } };
  let label = "确认支付", source = "first-private-page", destination = "last-private-page", badge = "12";
  state.tree = count => ({
    attributes: { type: "Button", pagePath: count ? destination : source, bounds: "[0,0][400,800]", windowId: 1,
      clickable: true, bundleName: state.bundle, focused: true, ...(count && { key: "Done" }) },
    children: count ? [] : [image, { attributes: { type: "Row" }, children: [
      { attributes: { type: "Text", text: label, bounds: "[150,0][300,100]" } },
      { attributes: { type: "Text", text: badge, bounds: "[300,0][350,100]" } },
    ] }],
  });
  const visit = ids => flows.invokeTool("ui", navigation(project, ids), signal);
  const refused = await visit();
  assert.equal(refused.error?.code, "FLOW_PRECONDITION_FAILED");
  assert.equal(refused.action_sent, false);
  assert.equal(state.taps, 0);
  label = "First title";
  const receipt = (await visit()).learned_flow;
  state.taps = 0;
  label = "private-label";
  const changed = await visit({ task_id: receipt.task_id, candidate_id: receipt.candidate_id });
  assert.equal(changed.error.code, "FLOW_PRECONDITION_FAILED");
  assert.equal(changed.action_sent, false);
  assert.equal(state.taps, 0);
  assert.equal(fs.existsSync(file), false);
  const { task_id, candidate_id } = (await visit()).learned_flow;
  state.taps = 0;
  badge = "13";
  assert.equal((await visit({ task_id, candidate_id })).learned_flow.status, "saved");
  const saved = flows.readFlow(project, id);
  assert.equal(saved.navigation.anchors.length, 1);
  assert.match(saved.navigation.destination, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-label|private-page|确认支付|windowId|task_id|candidate_id/);
  const replay = () => flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  const inspect = async () => (await flows.checkFlows(project, { target: "test", id }, signal)).flows[0].current;
  assert.equal((await inspect()).destination_satisfied, true);
  await assert.rejects(replay(), e => e.code === "FLOW_PRECONDITION_FAILED" && e.details.already_satisfied);
  destination = "unrelated-page";
  assert.equal((await inspect()).destination_satisfied, false);
  await assert.rejects(replay(), e => e.code === "FLOW_PRECONDITION_FAILED" && !e.details.already_satisfied);
  await assert.rejects(visit(), { code: "FLOW_PRECONDITION_FAILED" });
  assert.equal(state.taps, 1);
  destination = "last-private-page";
  state.taps = 0;
  for (const changed of ["删除", "注销账号", "加入购物车", "Another action"]) {
    label = changed;
    assert.equal((await inspect()).navigation_verified, false);
    await assert.rejects(replay(), e => e.details.cause.code === "FLOW_PRECONDITION_FAILED" && !JSON.stringify(e).includes(changed));
    assert.equal(state.taps, 0);
  }
  label = "private-label";
  source = "other-private-page";
  assert.equal((await inspect()).ready, false);
  await assert.rejects(replay(), e => e.details.cause.code === "FLOW_PRECONDITION_FAILED");
  assert.equal(state.taps, 0);
  source = "first-private-page";
  assert.equal((await inspect()).navigation_verified, true);
  // The first frame satisfies both prerequisites, but the action has since changed.
  const tree = state.tree;
  let reads = 0;
  state.tree = n => { if (++reads === 2) label = "提交"; return tree(n); };
  await assert.rejects(replay(), e => e.details.cause.code === "FLOW_PRECONDITION_FAILED");
  assert.equal(state.taps, 0);
  state.tree = tree;
  label = "private-label";
  destination = "different-outcome";
  await assert.rejects(replay(), e => e.code === "FLOW_PRECONDITION_FAILED" && e.details.step === "destination" &&
    e.details.action_sent && e.details.completed_steps === 1 && e.details.effect_verified === false);
  assert.equal(state.taps, 1);
  for (const patch of [
    { requires: undefined }, { start: { mode: "restart" } }, { navigation: { ...saved.navigation, anchors: [] } },
    { steps: [{ ...saved.steps[0], action: "input", value: "do-not-send" }] },
    { steps: [{ ...saved.steps[0], alternates: [{ key: "Other" }] }] },
  ]) {
    write(".arkpilot/flows/" + id + ".json", { ...saved, ...patch });
    await assert.rejects(replay(), { code: "FLOW_INVALID" });
  }
  assert.equal(state.taps, 1);
  // A separate explicitly authored business flow has no implicit navigation policy.
  state.taps = 0;
  label = "删除";
  assert.equal((await flows.replayFlow(project, "tap", "test", {}, { manualSetup: true }, signal, () => {})).passed, true);
  assert.equal(state.taps, 1);
});

test("learning and replay refuse a second control at the rounded tap point in the same window", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(8000);
  const id = "go-done", file = path.join(project, ".arkpilot/flows", id + ".json");
  const visit = ids => flows.invokeTool("ui", navigation(project, ids), signal);
  const screen = { bundleName: state.bundle, windowId: 1, focused: true, bounds: "[0,0][400,800]" };
  // The selected icon taps (51,51), not the centre of its clickable parent (100,100).
  const icon = { attributes: { type: "Image", key: "Go", clickable: false, bounds: "[0,0][101,101]" } };
  const button = { attributes: { type: "Button", clickable: true, bounds: "[0,0][200,200]" }, children: [icon] };
  const overlap = { type: "Button", id: 5021, text: "删除", clickable: true, bounds: "[51,51][80,80]" };
  let layer;
  state.tree = n => n ? { attributes: { ...screen, type: "Text", key: "Done" } } : {
    attributes: { ...screen, type: "Stack", clickable: true }, children: [
      { attributes: { type: "Stack", clickable: true, bounds: screen.bounds } }, button,
      { attributes: { type: "Text", text: layer ? "Different page text" : "Page text", clickable: false, bounds: screen.bounds } },
      ...(layer ? [{ attributes: { type: "Stack" }, children: [{ attributes: layer }] }] : []),
    ] };
  const first = async () => {
    const { task_id, candidate_id, status } = (await visit()).learned_flow;
    assert.equal(status, "candidate");
    state.taps = 0;
    return { task_id, candidate_id };
  };
  const blocked = await first();
  layer = overlap;
  const result = await visit(blocked);
  assert.equal(result.error?.code, "FLOW_PRECONDITION_FAILED");
  assert.equal(result.action_sent, false);
  assert.equal(result.learned_flow.status, "skipped");
  assert.equal(fs.existsSync(file), false);
  assert.equal(state.taps, 0);
  layer = { ...overlap, hitTestBehavior: "HitTestMode.None" };
  const valid = await first();
  layer = { ...overlap, bounds: "[0,0][51,51]" };
  assert.equal((await visit(valid)).learned_flow.status, "saved");
  state.taps = 0;
  layer = { ...overlap, text: "Other" };
  const check = async () => (await flows.checkFlows(project, { target: "test", id }, signal)).flows[0].current;
  assert.equal((await check()).ready, false);
  const replay = () => flows.replayFlow(project, id, "test", {}, {}, signal, () => {});
  await assert.rejects(replay(), e => e.details?.cause?.code === "FLOW_PRECONDITION_FAILED");
  assert.equal(state.taps, 0);
  layer = { ...overlap, visible: false };
  assert.equal((await check()).ready, true);
  assert.equal((await replay()).effect_verified, true);
  assert.equal(state.taps, 1);
});

test("every learned tap rechecks live evidence, including later steps of a smart replay", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(5500);
  const target = "fixture:1", id = "go-done";
  let warning = false;
  state.tree = n => ({ attributes: { key: ["Go", "Next", "Done"][n], type: "Button", bundleName: state.bundle,
    text: n === 1 && warning ? "Delete" : "page", windowId: 1, focused: true, bounds: "[0,0][400,800]" } });
  const visit = ids => flows.invokeTool("ui", { ...navigation(project, ids), target, steps: [
    { op: "click", selector: { key: "Go" } }, { op: "click", selector: { key: "Next" } },
  ] }, signal);
  const { task_id, candidate_id } = (await visit()).learned_flow;
  state.taps = 0;
  assert.equal((await visit({ task_id, candidate_id })).learned_flow.status, "saved");
  state.taps = 0;
  warning = true;
  const replay = await flows.invokeTool("ui_flow", { action: "replay", project, id, target, smart: "auto", wait: 3000 }, signal);
  try {
    assert.equal(replay.status, "failed", JSON.stringify(replay));
    assert.equal(replay.error.details.action_sent, true);
    assert.equal(replay.error.details.progress.completed, 1);
    assert.equal(state.taps, 1);
  } finally {
    const session_id = replay.error?.details.session_id;
    if (session_id) await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id }, signal);
  }
});

test("interrupted learning allows independent reads and stop, never an unguarded resume", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(5000);
  const request = navigation(project);
  request.assert.visible.key = "Unreached";
  const result = await flows.invokeTool("ui", request, signal);
  const session_id = result.session_id;
  try {
    assert.equal(result.pending?.resumable, false);
    assert.match(result.hint, /Verify remaining keys.*Do not resume or repeat completed input.*shorter path/);
    const call = args => flows.invokeTool("ui", { session_id, ...args }, signal);
    for (const session_op of ["resume", "takeover"]) await assert.rejects(call({ action: "session", session_op }), { code: "CONFLICT" });
    await assert.rejects(call({ action: "session", session_op: "show", interactive: true }), { code: "CONFLICT" });
    const { learn_flow, ...ordinary } = request;
    await assert.rejects(call(ordinary), { code: "RESOURCE_BUSY" });
    const proof = await call({ action: "assert", visible: { key: "Done" }, timeout_ms: 200 });
    assert.equal(proof.passed, true);
    assert.equal(proof.action_sent, false);
    assert.equal(state.taps, 1);
    assert.equal(fs.existsSync(path.join(project, ".arkpilot/flows/go-done.json")), false);
  } finally {
    if (session_id) await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id }, signal);
  }
});

async function recordOneVisit(project, target, id) {
  await flows.startRecording(project, target, id, "draft", loginFlow.app);
  const selector = { key: "Go" };
  const recording = await flows.prepareRecording(target, [{ op: "click", selector }], false);
  await flows.recordActions(recording, [{ action: { action: "click", x: 12, y: 15 }, selector }],
    async () => assert.fail("selector recording needs no display size"));
}

test("saving a different route cannot append to an active recording on the same device", async () => {
  const { project, state } = await tapFlow("Done"), target = "test", signal = AbortSignal.timeout(5000);
  const other = fs.mkdtempSync(path.join(out, "other-"));
  await recordOneVisit(other, target, "active");
  try {
    const before = await flows.kvGet("recording:" + target);
    const { learn_flow, ...request } = navigation(project);
    await assert.rejects(flows.invokeTool("ui", { ...request, save_flow: { project, id: "separate" } }, signal),
      e => e.code === "CONFLICT" && e.details.action_sent === false);
    assert.equal(state.taps, 0);
    assert.equal(await flows.kvGet("recording:" + target), before);
    assert.equal(fs.existsSync(path.join(project, ".arkpilot/flows/separate.json")), false);
  } finally {
    await flows.stopRecording(target, { project: other, discard: true });
  }
});

test("aliased projects share recording ownership and cannot replace files created during recording", async () => {
  const { project, state, write } = await tapFlow("Done"), signal = AbortSignal.timeout(5000);
  const alias = project + "-alias", target = "alias-recorder", id = "go-done";
  fs.symlinkSync(project, alias, "junction");
  await recordOneVisit(alias, target, id);
  try {
    const draftKey = "recording:" + target;
    const original = JSON.parse(await flows.kvGet(draftKey));
    assert.equal(original.project, fs.realpathSync(project));
    // Old drafts may still name the alias as their project root.
    await flows.kvSet(draftKey, JSON.stringify({ ...original, project: alias }));
    assert.equal((await flows.listDrafts(project))[0].id, id);
    await assert.rejects(flows.startRecording(project, "second-recorder", id, "name", loginFlow.app), { code: "CONFLICT" });
    const { learn_flow, ...explicit } = navigation(project);
    await assert.rejects(flows.invokeTool("ui", { ...explicit, learn_flow }, signal), { code: "CONFLICT" });
    await assert.rejects(flows.invokeTool("ui", { ...explicit, save_flow: { project, id } }, signal), { code: "CONFLICT" });
    assert.equal(state.taps, 0);
    const theirs = { user: "unchanged" };
    write(".arkpilot/flows/" + id + ".json", theirs);
    await assert.rejects(flows.stopRecording(target, { project, assert: { visible: { key: "Go" } } }, signal), { code: "CONFLICT" });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(alias, ".arkpilot/flows", id + ".json"), "utf8")), theirs);
    assert.equal((await flows.listDrafts(alias)).length, 1);
  } finally {
    await flows.stopRecording(target, { project, discard: true });
  }
  assert.equal((await flows.listDrafts(project)).length, 0);
});

test("explicit save through an intentional project alias creates once, then refuses every conflicting ID before input", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(6000);
  const alias = project + "-alias", id = "new-route";
  fs.symlinkSync(project, alias, "junction");
  const { learn_flow, ...steps } = navigation(project);
  const save = () => flows.invokeTool("ui", { ...steps, save_flow: { project: alias, id } }, signal);
  const result = await save();
  assert.equal(result.saved_flow.saved, id);
  assert.equal(state.taps, 1);
  assert.equal(flows.readFlow(project, id).navigation, undefined);
  state.taps = 0;
  await assert.rejects(save(), { code: "CONFLICT" });
  await assert.rejects(flows.startRecording(project, "new-recorder", id, id, loginFlow.app), { code: "CONFLICT" });
  await assert.rejects(flows.invokeTool("ui", { ...steps, learn_flow: { ...learn_flow, id } }, signal), { code: "CONFLICT" });
  assert.equal(state.taps, 0);
  assert.deepEqual(flows.deleteFlow(alias, id), { deleted: id });
  assert.equal(fs.existsSync(path.join(project, ".arkpilot/flows", id + ".json")), false);
});

test("a link below the project root cannot redirect save, stop, learning, repair or deletion", async () => {
  for (const part of [".arkpilot", ".arkpilot/flows"]) {
    const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(5000);
    const target = "link-recorder", dir = path.join(project, part), elsewhere = project + "-external";
    const saved = flows.readFlow(project, "tap");
    await recordOneVisit(project, target, "unfinished");
    try {
      fs.renameSync(dir, elsewhere);
      fs.symlinkSync(elsewhere, dir, "junction");
      const externalFlows = part === ".arkpilot" ? path.join(elsewhere, "flows") : elsewhere;
      const original = fs.readFileSync(path.join(externalFlows, "tap.json"));
      const { learn_flow, ...request } = navigation(project);
      await assert.rejects(flows.invokeTool("ui", { ...request, learn_flow }, signal), { code: "CONFLICT" });
      await assert.rejects(flows.invokeTool("ui", { ...request, save_flow: { project, id: "new-route" } }, signal), { code: "CONFLICT" });
      await assert.rejects(flows.writeFlow(project, { ...saved, name: "must-not-write" }), { code: "CONFLICT" });
      await assert.rejects(flows.stopRecording(target, { project, assert: { visible: { key: "Go" } } }, signal), { code: "CONFLICT" });
      await assert.rejects(flows.replayFlow(project, "tap", "test", {}, { repair: true }, signal, () => {}), { code: "CONFLICT" });
      assert.throws(() => flows.deleteFlow(project, "tap"), { code: "CONFLICT" });
      assert.equal(state.taps, 0);
      assert.deepEqual(fs.readdirSync(externalFlows), ["tap.json"]);
      assert.deepEqual(fs.readFileSync(path.join(externalFlows, "tap.json")), original);
    } finally {
      await flows.stopRecording(target, { project, discard: true });
    }
  }
});

test("symbolic IDs distinguish pages even without pagePath, while transient numeric IDs stay out of the saved route", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(6000);
  const id = "go-done";
  let screen = "Overview", transient = 53429;
  state.tree = n => ({ attributes: { id: n ? "Done" : "Go", type: "Button", bundleName: state.bundle, windowId: "1",
    focused: true, clickable: true, bounds: "[0,0][400,800]" }, children: [
      { attributes: { id: n ? "Summary" : screen, type: "Text", bounds: "[100,200][140,250]" } },
      { attributes: { id: ++transient, type: "Text", bounds: "[200,245][235,256]" } },
    ] });
  const visit = ids => flows.invokeTool("ui", { ...navigation(project, ids),
    steps: [{ op: "click", selector: { id: "Go" } }], assert: { visible: { id: "Done" } } }, signal);
  const { task_id, candidate_id } = (await visit()).learned_flow;
  state.taps = 0;
  assert.equal((await visit({ task_id, candidate_id })).learned_flow.status, "saved");
  assert.doesNotMatch(fs.readFileSync(path.join(project, ".arkpilot/flows", id + ".json"), "utf8"), /Overview|Summary|"id":\s*"?534[0-9]{2}/);
  state.taps = 0;
  screen = "Elsewhere";
  await assert.rejects(flows.replayFlow(project, id, "test", {}, {}, signal, () => {}),
    e => e.details.cause.code === "FLOW_PRECONDITION_FAILED");
  assert.equal(state.taps, 0);
});

test("linked flow files cannot be removed, replaced or shadowed by a new recording", async () => {
  const { project } = await tapFlow("Done");
  const file = path.join(project, ".arkpilot/flows/tap.json"), other = project + "-external.json";
  const saved = flows.readFlow(project, "tap"), original = fs.readFileSync(file);
  fs.linkSync(file, other);
  assert.throws(() => flows.deleteFlow(project, "tap"), { code: "FLOW_INVALID" });
  await assert.rejects(flows.writeFlow(project, { ...saved, name: "updated" }), { code: "CONFLICT" });
  await assert.rejects(flows.startRecording(project, "new-recorder", "tap", "name", loginFlow.app), { code: "CONFLICT" });
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readFileSync(other), original);
  assert.equal(fs.lstatSync(other).nlink, 2);
});

test("the same destination key on another page consumes the receipt without qualifying as a second visit", async () => {
  const { project, state } = await tapFlow("Done"), signal = AbortSignal.timeout(6000);
  let destination = "Details";
  state.tree = n => ({ attributes: { key: n ? "Done" : "Go", type: "Button", bundleName: state.bundle, windowId: 1,
    pagePath: n ? destination : "Index", focused: true, bounds: "[0,0][400,800]" } });
  const visit = ids => flows.invokeTool("ui", navigation(project, ids), signal);
  const { task_id, candidate_id } = (await visit()).learned_flow;
  state.taps = 0;
  destination = "Other";
  const second = await visit({ task_id, candidate_id });
  try {
    assert.equal(second.passed, false);
    assert.equal(second.action_sent, true);
    assert.equal(second.effect_verified, false);
    assert.equal(second.observation_error.code, "FLOW_PRECONDITION_FAILED");
    assert.equal(second.learned_flow.status, "skipped");
    assert.equal(fs.existsSync(path.join(project, ".arkpilot/flows/go-done.json")), false);
  } finally {
    if (second.session_id) await flows.invokeTool("ui", { action: "session", session_op: "stop", session_id: second.session_id }, signal);
  }
  await assert.rejects(visit({ task_id, candidate_id }), { code: "CONFLICT" });
  assert.equal(state.taps, 1);
});
