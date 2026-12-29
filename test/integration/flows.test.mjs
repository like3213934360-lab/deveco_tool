import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";

const temporary = workspace("flows"), out = temporary.directory;
process.env.DEVECO_STATE_DIR = out;
process.env.DEVECO_COORDINATION_DIR = path.join(out, "coordination");
const bundle = path.join(out, "flows.mjs");
const flows = await importFixture(bundle, {
  stdin: { contents: `
    export * from "./src/domains/flows.ts";
    export { device } from "flow:device";
    export { closeDatabase, database, kvGet, kvSet } from "./src/core/db.ts";
    export { resumeJob } from "./src/core/jobs.ts";
    export { stopCleanup } from "./src/core/artifacts.ts";
    export { closeCoordination, resourceStatus } from "./src/core/coordination.ts";
    export { withOperation } from "./src/core/operations.ts";
    export { invokeTool, actionReceipt } from "./src/server.ts";
  `, resolveDir: process.cwd() },
  plugins: [{ name: "offline-target", setup(build) {
    const device = { path: "target", namespace: "offline" };
    build.onResolve({ filter: /^flow:device$/ }, () => device);
    build.onResolve({ filter: /\/device\.js$/ }, ({ importer }) =>
      ["operations.ts", "jobs.ts", "flows.ts", "ui-control.ts", "ui-agent.ts", "ui.ts", "device-resources.ts"]
        .includes(path.basename(importer)) ? device : undefined);
    build.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
      contents: `
        import { AsyncLocalStorage } from "node:async_hooks";
        export const device = {}, claimedDevice = new AsyncLocalStorage();
        export function resolveTarget(target) { if (!target) throw Error("Unexpected device lookup"); return target; }
        export function deviceInfo(target) { return { target, device_type: "phone", model: "test", screen: { width: 400, height: 800 } }; }
        export const hdc = () => { throw Error("Unexpected HDC call"); }, launch = hdc, deviceScreen = hdc;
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
    if (command.includes("echo RELEASED")) {
      if (state.release) {
        state.waiting.resolve();
        return state.release.promise.then(() => ok("RELEASED"));
      }
      return ok(state.failRelease ? "UNCONFIRMED" : "RELEASED");
    }
    if (command.includes("snapshot_display")) { state.shots++; return ok("CAPTURE_UNAVAILABLE"); }
    if (command.startsWith("rm ")) return ok("");
    assert.match(command, /dumpLayout/);
    const click = command.includes("uiInput click");
    if (click) state.taps++;
    signal?.throwIfAborted();
    if (click && state.holdAck) {
      state.waiting.resolve();
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    if (state.taps && !click && !state.release) state.waiting.resolve();
    const layout = Buffer.from(JSON.stringify({ attributes: { bundleName: state.bundle, type: "Button",
      focused: true, windowId: "1", bounds: "[0,0][400,800]", key: state.taps ? "Done" : "Go", text: "private-screen" } }));
    return ok((click ? "INPUT_DONE\n" : "") + "LAYOUT_BYTES " + layout.length + "\n" + gzipSync(layout).toString("base64") + "\nLAYOUT_DONE");
  };
  return { project, id, state, write };
}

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
  const hold = Promise.withResolvers(), acquired = Promise.withResolvers();
  const locked = flows.withOperation("job:deploy", { target, _job_id: "j_known" }, signal, async () => {
    acquired.resolve(); await hold.promise;
  });
  let invoked = 0;
  const run = (action, s = signal) => flows.withOperation("ui", { action, target }, s, async () => ++invoked);
  try {
    await Promise.race([acquired.promise, locked]);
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

test("a live build permits flow inspection but excludes writers before any device action", async () => {
  const project = fs.mkdtempSync(path.join(out, "building-"));
  const { id } = loginFlow, target = "offline-target", signal = AbortSignal.timeout(5000);
  await flows.writeFlow(project, loginFlow);
  const flow = input => flows.invokeTool("ui_flow", { project, ...input }, signal);
  const acquired = Promise.withResolvers(), release = Promise.withResolvers();
  const build = flows.withOperation("job:build", { project }, signal, async () => {
    acquired.resolve();
    await release.promise;
  });
  try {
    await Promise.race([acquired.promise, build]);
    const held = await flows.resourceStatus();
    assert.ok(held.some(r => r.operation === "job:build" && r.owner_alive && r.resource.startsWith("project:")));
    assert.deepEqual((await flow({ action: "list" })).flows.map(f => f.id), [id]);
    assert.deepEqual(await flow({ action: "show", id }), loginFlow);
    assert.equal((await flow({ action: "check", id })).flows[0].valid, true);
    await flows.withOperation("ui_flow", { action: "check", project, id, target }, signal, async () => {
      assert.ok((await flows.resourceStatus()).some(r => r.resource === "device:" + target));
    });
    const busy = e => {
      assert.equal(e.code, "RESOURCE_BUSY");
      assert.equal(e.details.operation, "job:build");
      assert.equal(e.details.owner_alive, true);
      assert.match(e.hint, /job:build/);
      assert.doesNotMatch(e.hint, /release_resource/);
      return true;
    };
    await assert.rejects(flow({ action: "delete", id }), busy);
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
  } finally {
    release.resolve();
    await build;
  }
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
