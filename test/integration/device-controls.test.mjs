import { temporaryDirectory } from "../support/workspace.mjs";
// Platform command contracts with real argument construction and isolated transport replies.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-controls-");
process.env.DEVECO_STATE_DIR = path.join(work, "state");
process.env.DEVECO_COORDINATION_DIR = path.join(work, "coordination");
const bundle = path.join(work, "device-controls-test.mjs");
const f = globalThis.__controls = { calls: [], respond: () => ({ code: 0, stdout: "success", stderr: "" }) };
const m = await importFixture(bundle, { stdin: { contents: `export * from './src/domains/device-controls.ts'; export { playback, locationMock } from './src/domains/device-media-location.ts'; export { networkSimulation } from './src/domains/network-simulation.ts'; export { requireLaunch, install, uninstall, parseBundleInfo, installStamp, installedProcess, patchBase, installedBundle, validatePackages, listTargets, resolveTarget, shell, deviceInfo, hilog } from './src/domains/device.ts'; export { ToolError } from './src/core/errors.ts'; export { closeDatabase } from './src/core/db.ts'; export { withOperation } from './src/core/operations.ts'; export { DeviceClaim } from './src/domains/ui-control.ts'; export { diagnoseTool } from './src/tools/core.ts'; export { lookupArtifact } from './src/core/artifacts.ts'; export { jobTool } from './src/tools/jobs.ts'; export { withResources, closeCoordination } from './src/core/coordination.ts';`, resolveDir: root }, plugins: [{ name: "transport", setup(b) {
    b.onResolve({ filter: /(?:proc|toolchain|ui)\.js$/ }, (a) => /domains\/(?:device|device-controls)\.ts$/.test(a.importer.replaceAll("\\", "/")) ? { path: path.basename(a.path, ".js"), namespace: "transport" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "transport" }, (a) => ({ contents: {
      proc: `export async function run(command,options){options.signal?.throwIfAborted();const f=globalThis.__controls;f.calls.push(command.args);return f.respond(command.args,options)}`,
      toolchain: `export function toolCommand(file,args){return {file,args}}`,
      ui: `export function invalidate(){} export async function displayControl(){return {rotation:0}} export async function dumpTree(){return []} export async function listWindows(){return []} export async function blankScreen(){return {blank:false}}`,
    }[a.path] }));
  } }] }), signal = new AbortController().signal;
after(async () => {
  await m.closeCoordination();
  m.closeDatabase();
  delete globalThis.__controls;
  fs.rmSync(work, { recursive: true, force: true });
});
function reply(stdout, code = 0, stderr = "") { return { code, stdout, stderr }; }

const identity = [
  "const.product.model=fixture", "const.product.name=Fixture", "const.ohos.apiversion=26", "const.product.devicetype=phone",
];
const details = [...identity.toReversed(), "    const.product.software.version = 7", "const.ohos.fullname=OpenHarmony", "const.product.cpu.abilist=arm64-v8a"].join("\n");

const displayInfo = (body, id = 0) => `--- Display ID: ${id} ---\n[DISPLAY INFO]\n${body}\n`;

test("installation identity requires a complete matching bundle, never a partial timestamp match", async () => {
  const name = "com.example.app", dump = JSON.stringify({ name, installTime: 123, updateTime: 456 });
  const before = f.respond;
  try {
    for (const result of [reply(dump.slice(0, -1)), reply(dump.replace(name, "com.example.other")), reply(dump, 1), reply(JSON.stringify({ name, installTime: 123 })), reply('{"installTime":123,"updateTime":456}'),
      { ...reply(dump), truncated: true }, reply('{"installTime":"123"}'), reply('{"installTime":123,"hapModuleInfos":[null]}')]) {
      f.respond = () => result;
      await assert.rejects(m.installStamp("target", name), { code: "DEVICE_OUTPUT_INVALID" });
    }
    f.respond = () => reply("error: failed to get information and the parameters may be wrong.");
    assert.equal(await m.installStamp("target", name), undefined);
    await assert.rejects(m.installedBundle("target", name), { code: "NOT_FOUND" });
    f.respond = () => reply(name + ":\n" + dump);
    assert.equal(await m.installStamp("target", name), "123:456");
    const status = `bundle name: ${name}\npatch version code: 5`;
    const patch = `${name}:\n${dump}\nPATCH_STATUS\n${status}\nPATCH_STATUS_DONE\n`;
    f.respond = () => reply(patch);
    const prior = f.calls.length;
    assert.deepEqual(await m.patchBase("target", name, signal), { install: "123:456", status });
    assert.equal(f.calls.length, prior + 1);
    const inventory = patch + "DIRECTORY\njscrash-com.example.app-1\nFAULTS_DONE\n";
    f.respond = () => reply(inventory);
    const observed = await m.patchBase("target", name, signal, true);
    assert.deepEqual(observed.before, { names: ["jscrash-com.example.app-1"], source: "directory" });
    assert.equal(f.calls.length, prior + 2, "a restarting patch uses one joint preflight");
    for (const invalid of [patch, inventory.replace("FAULTS_DONE", ""), inventory.replace("DIRECTORY", "permission denied")]) {
      f.respond = () => reply(invalid);
      await assert.rejects(m.patchBase("target", name, signal, true), { code: /denied/.test(invalid) ? "EVIDENCE_MISSING" : "DEVICE_OUTPUT_INVALID" });
    }
    for (const bad of [patch.replace("PATCH_STATUS_DONE", ""), patch.replace(dump, "malformed")]) {
      f.respond = () => reply(bad);
      await assert.rejects(m.patchBase("target", name, signal), { code: "DEVICE_OUTPUT_INVALID" });
    }
    const read = () => m.installedProcess("target", name, signal);
    const line = `PID 0 42\n${name}:\n${dump}\nBUNDLE_DONE 0\n`;
    const notInstalled = "error: failed to get information and the parameters may be wrong.";
    const count = f.calls.length;
    f.respond = () => reply(line);
    assert.deepEqual(await read(), { install: "123:456", pid: 42 });
    assert.equal(f.calls.length, count + 1);
    assert.match(f.calls.at(-1).at(-1), /pidof com\.example\.app.*bm dump -n com\.example\.app/);
    f.respond = () => reply(`PID 1 \n${notInstalled}\nBUNDLE_DONE 0\n`);
    assert.deepEqual(await read(), { install: undefined, pid: undefined });
    for (const invalid of [line.replace("PID 0", "PID 2"), line.replace("BUNDLE_DONE 0", "BUNDLE_DONE 1"),
      line.replace("BUNDLE_DONE 0", ""), line.replace(name, "wrong").replace(name, "wrong"),
      line.replace(dump, dump.slice(0, -2)), `PID 0 42\n${notInstalled}\nBUNDLE_DONE 0`]) {
      f.respond = () => reply(invalid);
      await assert.rejects(read(), { code: "DEVICE_OUTPUT_INVALID" });
    }
  } finally { f.respond = before; }
});

test("device selection rejects transport errors and partial target lists", async () => {
  for (const result of [reply("[Fail] server failed"), { ...reply("only-one"), truncated: true }, reply("device", 0, "error")]) {
    f.respond = () => result;
    await assert.rejects(m.listTargets(signal), { code: "DEVICE_OUTPUT_INVALID" });
  }
  f.respond = () => reply("[Empty]\r\n");
  assert.deepEqual(await m.listTargets(signal), []);
  f.calls.length = 0;
});

test("device info starts the display query before waiting for parameter results", async () => {
  f.calls = [];
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  f.respond = async (args) => {
    if (args[3] === "hidumper") return reply(displayInfo("Width: 1080\nHeight: 2400\nVirtualPixelRatio: 3\n"));
    await pending;
    return reply(details);
  };
  const reading = m.deviceInfo("fixture", signal);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls.filter((args) => args[3].includes("param get")).length, 1);
    assert.equal(f.calls.filter((args) => args.includes("DisplayManagerService")).length, 1);
  } finally { release(); }
  const data = await reading;
  assert.equal(data.model, "fixture");
  assert.equal(data.device_type, "phone");
  assert.equal(data.emulator, undefined);
  assert.equal(data.abi, "arm64-v8a");
  assert.deepEqual(data.screen, { width: 1080, height: 2400 });
});

test("device info reports a transport loss or unreadable metadata", async () => {
  for (const message of ["[Fail]Not match target founded, check connect-key please", "[Fail][E001005] Device not found or connected"]) {
    f.respond = () => reply(message);
    await assert.rejects(m.deviceInfo("fixture", signal), { code: "DEVICE_UNAVAILABLE" });
  }
  for (const bad of [reply(""), reply(details, 1), reply(details.replace("model=", "name=")), reply(details.replace("=26", "=error")), { ...reply(details), truncated: true }]) {
    f.calls = [];
    f.respond = (args) => args[3] === "hidumper" ? reply(displayInfo("Width: 1080\nHeight: 2400")) : bad;
    await assert.rejects(m.deviceInfo("fixture", signal), { code: "DEVICE_OUTPUT_INVALID" });
    assert.equal(f.calls.length, 2);
  }
});

test("screen size reads only the display and skips unrelated product metadata", async () => {
  f.calls = [];
  f.respond = args => {
    assert.equal(args[3], "hidumper");
    return reply(displayInfo("Width: 1280\nHeight: 2832\nVirtualPixelRatio: 3.5"));
  };
  assert.deepEqual(await m.screenControl("phone", "size", undefined, signal), { target: "phone", screen: { width: 1280, height: 2832 } });
  assert.equal(f.calls.length, 1);
});

test("display metadata requires dimensions and validates the reported density", async () => {
  for (const display of [reply("DisplayManagerService"), reply("Width: 1080"), reply("render resolution=0x1000"), reply("render resolution=1080x2400"),
    reply(displayInfo("Width: 1080\nHeight: 2400\nVirtualPixelRatio: NaN")), { ...reply("render resolution=1080x2400"), truncated: true }]) {
    f.respond = args => args[3] === "hidumper" ? display : reply(details);
    await assert.rejects(m.deviceInfo("fixture", signal), { code: "DEVICE_OUTPUT_INVALID" });
  }
  f.respond = args => args[3] === "hidumper" ? reply(displayInfo("Width: 800\nHeight: 600", 2) +
    displayInfo("Width: 1080\nHeight: 2400")) : reply(details);
  assert.deepEqual((await m.deviceInfo("fixture", signal)).screen, { width: 1080, height: 2400 });
});

test("HiLog follows one stream with same-timestamp cursor ties and a bounded page", async () => {
  const cursor = "10-10 12:00:00.000";
  f.calls = [];
  f.respond = (args, options) => {
    assert.match(args[3], /exec hilog/);
    for (const line of ["__DEVECO_HILOG_READY__", "10-10 11:59:00.000 I old", `${cursor} I first`, `${cursor} I next`, `${cursor} I skip C02C02/PARAM`, `${cursor} E last`])
      options.onLine(line, "stdout");
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new m.ToolError("CANCELLED", "fixture stream stopped")), { once: true }));
  };
  const page = await m.hilog("fixture", { follow: true, cursor: `${cursor}#1`, wait_ms: 500, lines: 1 }, signal);
  assert.equal(f.calls.length, 1);
  assert.equal(page.tail, `${cursor} I next`);
  assert.equal(page.cursor, `${cursor}#2`);
  assert.equal(page.scan.has_more, true);
  assert.equal(page.scan.possibly_truncated, false);
  const next = await m.hilog("fixture", { follow: true, cursor: page.cursor, wait_ms: 500, lines: 4 }, signal);
  assert.equal(next.tail, `${cursor} E last`);
  assert.equal(next.cursor, `${cursor}#3`);
});

test("HiLog cancellation stops the reader and device disconnection remains an error", async () => {
  const options = { follow: true, cursor: "10-10 12:00:00.000", wait_ms: 5000 };
  let opened;
  const started = new Promise((resolve) => { opened = resolve; });
  f.respond = (_, transport) => {
    transport.onLine("__DEVECO_HILOG_READY__", "stdout");
    opened();
    return new Promise((_, reject) => transport.signal.addEventListener("abort", () => reject(new m.ToolError("CANCELLED", "stopped")), { once: true }));
  };
  const controller = new AbortController(), reading = m.hilog("fixture", options, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(reading, { name: "AbortError" });
  f.respond = () => reply("[Fail]Not match target founded, check connect-key please");
  await assert.rejects(m.hilog("fixture", options, signal), { code: "DEVICE_UNAVAILABLE" });
});

test("live HiLog advances the December cursor when January begins", async () => {
  const old = "12-31 23:59:59.990", fresh = "01-01 00:00:00.015";
  f.respond = (_, transport) => {
    for (const line of ["__DEVECO_HILOG_READY__", old + " I prior", fresh + " I new year"]) transport.onLine(line, "stdout");
    return new Promise((_, reject) => transport.signal.addEventListener("abort", () => reject(new m.ToolError("CANCELLED", "stopped")), { once: true }));
  };
  const result = await m.hilog("fixture", { follow: true, cursor: old + "#1", wait_ms: 500, lines: 2 }, signal);
  assert.equal(result.tail, fresh + " I new year");
  assert.equal(result.cursor, fresh + "#1");
});

test("HDC resolves a device alias once per operation and still reports loss after resolution", async () => {
  f.calls = [];
  let connected = true;
  f.respond = (args) => {
    if (args[0] === "list") return reply("usb-serial\n");
    assert.deepEqual(args.slice(0, 3), ["-t", "usb-serial", "shell"]);
    if (args[3].includes("param get")) return reply(identity.join("\n").replace("model=fixture", "model=fixture phone"));
    return connected ? reply("window evidence") : reply("[Fail]Not match target founded, check connect-key please");
  };
  const read = (requestedTarget) => {
    const input = { action: "windows", target: requestedTarget };
    return m.withOperation("ui", input, signal, async () => {
      const target = await m.resolveTarget(input.target, signal);
      assert.equal(target, "usb-serial");
      assert.equal(await m.resolveTarget(input.target, signal), target);
      return m.shell(target, ["hidumper", "-s", "WindowManagerService"], signal);
    });
  };
  const enumerations = () => f.calls.filter((args) => args.join(" ") === "list targets").length;
  assert.equal((await read("fixture phone")).stdout, "window evidence");
  assert.equal(enumerations(), 1);
  connected = false;
  await assert.rejects(read("usb-serial"), { code: "DEVICE_UNAVAILABLE" });
  assert.equal(enumerations(), 2);
});

test("UI metadata queues behind a device owner and waiting requests can be cancelled", async () => {
  f.respond = (args) => args[0] === "list" ? reply("fixture\n") : assert.fail(args.join(" "));
  let unlock, held;
  const acquired = new Promise(resolve => { held = resolve; });
  const gate = new Promise(resolve => { unlock = resolve; });
  const writer = m.withResources(["device:fixture"], "writer", async () => { held(); await gate; });
  await acquired;
  const cancelled = new AbortController(), executed = [];
  const ui = (action, sig) => m.withOperation("ui", { action, target: "fixture" }, sig, async () => { executed.push(action); });
  const extra = assert.rejects(ui("windows", cancelled.signal), { name: "AbortError" });
  const waiting = [ui("windows", signal), ui("displays", signal)];
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(executed, []);
    cancelled.abort();
    await extra;
  } finally { unlock(); await writer; }
  await Promise.all(waiting);
  assert.deepEqual(executed.sort(), ["displays", "windows"]);
});

const resources = (args = {}, sig = signal) => m.jobTool.handler({ action: "resources", ...args }, { signal: sig });

test("job resources bounds a cold project wait without cancelling another caller opening the coordinator", async () => {
  await m.closeCoordination();
  const directory = process.env.DEVECO_COORDINATION_DIR, resource = "project:" + work;
  fs.mkdirSync(directory, { recursive: true });
  const blocker = new DatabaseSync(path.join(directory, "resources.db"));
  blocker.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
  const waiting = resources({ resource });
  try {
    const timeout = await resources({ resource, wait: 50 }, AbortSignal.timeout(1500));
    assert.equal(timeout.reason, "timeout");
    assert.equal(timeout.available, false);
  } finally { blocker.close(); }
  assert.equal((await waiting).available, true);
});

test("job resources tracks an offline project across processes, aliases, cancellation and owner death", async () => {
  const project = fs.mkdtempSync(path.join(work, "工程 with spaces-")), alias = project + "-alias";
  fs.symlinkSync(project, alias, "junction");
  f.calls = [];
  for (const resource of ["project:", "project:relative", "project:../relative", "project:" + project + "\0", "flows:" + project])
    await assert.rejects(resources({ resource }), { code: "INVALID_INPUT" });
  const script = `
    import { withOperation } from ${JSON.stringify(pathToFileURL(bundle).href)};
    import { once } from "node:events";
    await withOperation("job:build", { project: ${JSON.stringify(project)}, _job_id: "j_private" }, AbortSignal.timeout(10000), async () => {
      process.send("held");
      await once(process, "message");
      process.exit(0);
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DEVECO_STATE_DIR: path.join(work, "project-owner") },
    stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 10000,
  });
  const exited = once(child, "close");
  try {
    assert.equal((await Promise.race([once(child, "message"), exited]))[0], "held");
    const [held] = await resources(), { resource } = held;
    assert.equal(held.pid, child.pid);
    assert.equal(held.owner_alive, true);
    const next = { tool: "job", action: "resources", resource, wait: 20000 };
    const writer = () => m.withOperation("ui_flow", { project: alias, action: "delete" }, signal, () => assert.fail("write"));
    await assert.rejects(writer(), e => {
      assert.equal(e.code, "RESOURCE_BUSY");
      assert.deepEqual(e.details.next, next);
      assert.doesNotMatch(e.hint, /foreground/);
      return true;
    });
    const ctrl = new AbortController();
    const cancelled = assert.rejects(resources({ resource }, ctrl.signal), { name: "AbortError" });
    const busy = await resources({ resource: "project:" + alias, wait: 60 });
    ctrl.abort();
    await cancelled;
    assert.equal(busy.resource, resource);
    assert.equal(busy.reason, "timeout");
    assert.equal(busy.available, false);
    assert.equal(busy.action_sent, false);
    assert.deepEqual(busy.blocker.next, next);
    assert.doesNotMatch(JSON.stringify(busy), /"token"|j_private|foreground/);
    assert.deepEqual(await resources(), [held]);
    fs.renameSync(project, project + "-old");
    fs.symlinkSync(project + "-old", project, "junction");
    const waiting = resources({ resource });
    child.send("exit");
    assert.equal((await exited)[0], 0);
    const dead = await waiting;
    assert.equal(dead.reason, "owner_exited");
    assert.equal(dead.resource, resource);
    assert.equal(dead.available, false);
    assert.equal(dead.blocker.owner_alive, false);
    assert.equal(dead.blocker.next, undefined);
    assert.deepEqual(await resources(), [{ ...held, owner_alive: false }]);
    await m.jobTool.handler({ action: "release_resource", resource, owner_pid: child.pid }, { signal });
    assert.deepEqual(await resources(), []);
    assert.equal((await resources({ resource })).available, true);
    assert.deepEqual(f.calls, []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test("job resources waits without replay, honors cancellation and rechecks exactly the original foreground", async () => {
  const resource = "device:fixture";
  f.calls = [];
  f.respond = args => args[0] === "list" ? reply("other\nfixture") :
    args[3] === "aa dump -l" ? reply("AbilityRecord ID #1\n state #FOREGROUND\n app name [com.example.app]\n main name [Main]") : assert.fail(args);
  for (const args of [{ wait: 10 }, { resource, wait: 0 }, { resource: "project:example" }])
    await assert.rejects(resources(args), { code: "INVALID_INPUT" });
  for (const key of [resource, "ui-control:fixture"]) {
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    const writer = m.withResources([key], "writer", async () => { entered.resolve(); await gate.promise; });
    await entered.promise;
    let waiting;
    try {
      assert.equal((await resources())[0].resource, key);
      const ctrl = new AbortController();
      const cancelled = assert.rejects(resources({ resource }, ctrl.signal), { name: "AbortError" });
      const busy = await resources({ resource, wait: 50 });
      assert.equal(busy.reason, "timeout");
      assert.equal(busy.available, false);
      assert.equal(busy.action_sent, false);
      assert.equal(busy.blocker.pid, process.pid);
      assert.deepEqual(busy.blocker.next, { tool: "job", action: "resources", resource, wait: 20000 });
      ctrl.abort();
      await cancelled;
      waiting = resources({ resource, wait: 20000 });
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.deepEqual(f.calls, []);
    } finally { gate.resolve(); await writer; }
    const free = await waiting;
    assert.equal(free.available, true);
    assert.equal(free.action_sent, false);
    assert.deepEqual(free.applications, [{ bundle: "com.example.app", ability: "Main" }]);
    assert.deepEqual(f.calls.splice(0), [["list", "targets"], ["-t", "fixture", "shell", "aa dump -l"]]);
    assert.deepEqual(await resources(), []);
  }
  f.respond = () => reply("replacement");
  await assert.rejects(resources({ resource }), { code: "DEVICE_UNAVAILABLE" });
  assert.deepEqual(f.calls, [["list", "targets"]]);
  f.respond = (args, options) => args[0] === "list" ? reply("fixture") : new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
  });
  const blocked = await resources({ resource, wait: 100 });
  assert.equal(blocked.reason, "timeout");
  assert.equal(blocked.available, false);
  assert.equal(blocked.action_sent, false);
  assert.equal(blocked.blocker, undefined);
  assert.equal(blocked.applications, undefined);
  assert.deepEqual(await resources(), []);
});

// Two transports share one link. Keep the real coordinator, DeviceClaim and
// shell guard, including the interval between probing FREE and creating it.
function controlTransport() {
  const markers = new Map(), sent = [];
  const state = { markers, sent };
  f.calls = [];
  f.respond = async ([verb, target, kind, command]) => {
    if (verb === "list") return reply("phone\nwifi\nemu1\nemu2");
    assert.equal(verb, "-t");
    assert.equal(kind, "shell");
    const device = target === "wifi" ? "phone" : target;
    const marker = () => markers.get(device);
    const owns = () => marker() && command.includes('= "' + marker() + '"');
    if (command.startsWith("ln -sT ")) {
      await state.beforeLink?.(target);
      if (marker()) return reply("", 1, "File exists");
      markers.set(device, command.split(" ")[2]);
      if (state.lost) throw Error("claim receipt lost");
      return reply("CLAIMED");
    }
    if (command.includes("echo OWNED")) return reply(state.lost ? "" : owns() ? "OWNED" : command.includes("echo FREE") && !marker() ? "FREE" : "OTHER");
    if (command.endsWith("date +%s%3N")) return reply(owns() ? String(Date.now()) : "");
    if (command.includes("echo RELEASED")) {
      assert.ok(owns(), "only the winner may remove its marker");
      markers.delete(device);
      return reply("RELEASED");
    }
    if (command.endsWith("echo FREE")) return state.probe ?? reply(marker() ? "" : "FREE");
    if (command === "aa dump -l") {
      await state.foreground?.();
      return reply("no ability");
    }
    if (command.endsWith("echo INPUT")) {
      assert.match(command, /readlink .*DEVECO_DEVICE_CHANGED/);
      if (!owns()) return reply("DEVECO_DEVICE_CHANGED", 1);
      sent.push(target);
      return reply("INPUT");
    }
    assert.fail(command);
  };
  return state;
}

const resourcesFor = (target, wait = 3000) => m.jobTool.handler({ action: "resources", resource: "device:" + target, wait }, { signal });
const claimInput = (target, work, name = "ui") => m.withOperation(name, { target, action: "act", smart: "auto" }, signal, async () => {
  const claim = new m.DeviceClaim(target, "session-" + target);
  try {
    await claim.open(signal);
    await work?.();
    await claim.run(() => m.shell(target, ["echo INPUT"], signal));
  } finally { await claim.close(); }
});

test("independent processes share marker-protected control while a peer is opening and after it is ready", async () => {
  const state = controlTransport();
  // Forward only the simulated HDC transport. Both hosts run the real reservation protocol.
  const script = `
    import { once } from "node:events";
    import { withOperation, DeviceClaim, shell, closeCoordination, closeDatabase } from ${JSON.stringify(pathToFileURL(bundle).href)};
    globalThis.__controls = { calls: [], async respond(args) {
      const answer = once(process, "message"); process.send(args); return (await answer)[0];
    }};
    const signal = AbortSignal.timeout(10000);
    await withOperation("ui", { action: "act", smart: "auto", target: "phone" }, signal, async () => {
      const claim = new DeviceClaim("phone", "peer");
      try { await claim.open(signal); await claim.run(() => shell("phone", ["echo INPUT"], signal)); }
      finally { await claim.close(); }
    });
    await closeCoordination(); closeDatabase();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DEVECO_STATE_DIR: path.join(work, "peer") }, stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 15000,
  });
  let stderr = "", failure;
  child.stderr.on("data", data => { stderr += data; });
  child.on("message", async args => {
    try {
      if (args[3]?.startsWith("ln -sT ")) {
        const held = await m.jobTool.handler({ action: "resources" }, { signal });
        assert.ok(held.some(r => r.pid === child.pid && r.resource === "ui-control:phone" && r.operation === "ui.claim"));
        assert.ok(held.every(r => !("token" in r)));
        await assert.rejects(claimInput("phone"), e => e.code === "RESOURCE_BUSY" && e.details.action_sent === false);
        await assert.rejects(m.withOperation("ui", { target: "wifi", action: "act" }, signal, async () => assert.fail("plain write")),
          e => e.code === "RESOURCE_BUSY" && e.details.action_sent === false);
        await m.withOperation("device", { target: "emu1", action: "app", operation: "foreground" }, signal,
          () => m.appControl("emu1", { operation: "foreground" }, signal));
        assert.equal((await resourcesFor("wifi", 40)).available, false, "a pending marker cannot establish availability");
        await claimInput("emu1");
      }
      if (args[3]?.endsWith("echo INPUT")) {
        await assert.rejects(claimInput("wifi"), { code: "RESOURCE_BUSY" });
        await claimInput("emu2", undefined, "job:ui_frame");
      }
      child.send(await f.respond(args));
    } catch (error) { failure = error; child.kill(); }
  });
  const [exit] = await once(child, "close");
  if (failure) throw failure;
  assert.equal(exit, 0, stderr);
  assert.deepEqual(state.sent, ["emu1", "emu2", "phone"]);
  assert.equal(state.markers.size, 0);
  assert.deepEqual(await m.jobTool.handler({ action: "resources" }, { signal }), []);
});

test("an ordinary tree read and foreground snapshot cannot block a smart task on a third connection", async () => {
  const state = controlTransport();
  const reading = Promise.withResolvers(), finish = Promise.withResolvers();
  state.foreground = () => { reading.resolve(); return finish.promise; };
  const snapshot = resourcesFor("emu2");
  await reading.promise;
  try {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const read = m.withOperation("ui", { target: "emu1", action: "tree" }, signal, () => { entered.resolve(); return release.promise; });
    await entered.promise;
    try { await claimInput("phone"); }
    finally { release.resolve(); await read; }
  } finally { finish.resolve(); }
  assert.equal((await snapshot).available, true);
  assert.deepEqual(state.sent, ["phone"]);
  assert.equal(state.markers.size, 0);
});

test("a resource snapshot cannot report free when another transport claimed the phone during its foreground read", async () => {
  const state = controlTransport();
  const reading = Promise.withResolvers(), finish = Promise.withResolvers(), acquired = Promise.withResolvers(), release = Promise.withResolvers();
  state.foreground = () => { reading.resolve(); return finish.promise; };
  const snapshot = resourcesFor("phone", 350);
  await reading.promise;
  const owner = claimInput("wifi", () => { acquired.resolve(); return release.promise; });
  try {
    await acquired.promise;
    finish.resolve();
    const result = await snapshot;
    assert.equal(result.available, false);
    assert.equal(result.reason, "timeout");
    assert.equal(result.action_sent, false);
    assert.deepEqual(state.sent, []);
  } finally { finish.resolve(); release.resolve(); await owner; }
  assert.deepEqual(state.sent, ["wifi"]);
});

test("simultaneous aliases have one winner even if both passed the pre-link check", async () => {
  const state = controlTransport();
  const entering = Promise.withResolvers(), proceed = Promise.withResolvers(), won = Promise.withResolvers(), done = Promise.withResolvers();
  state.beforeLink = target => { if (target === "phone") { entering.resolve(); return proceed.promise; } };
  const loser = assert.rejects(claimInput("phone"), e => e.code === "RESOURCE_BUSY" && e.details.action_sent === false);
  await entering.promise;
  const winner = claimInput("wifi", () => { won.resolve(); return done.promise; });
  try {
    await won.promise;
    proceed.resolve();
    await loser;
    assert.equal(state.markers.size, 1);
    await assert.rejects(claimInput("phone"), { code: "RESOURCE_BUSY" });
    assert.deepEqual(state.sent, []);
    assert.equal((await resourcesFor("phone", 40)).available, false);
    for (const probe of [reply("FREE", 1), reply("FREE", 0, "warning"), { ...reply("FREE"), truncated: true }]) {
      state.probe = probe;
      await assert.rejects(claimInput("emu2"), { code: "RESOURCE_BUSY" });
    }
    assert.equal(f.calls.filter(a => a[1] === "emu2" && a[3]?.startsWith("ln -sT ")).length, 0);
  } finally { done.resolve(); proceed.resolve(); await winner; }
  assert.deepEqual(state.sent, ["wifi"]);
  assert.equal(state.markers.size, 0);
});

test("a connection replacement between claiming and dispatch fails the clock and inline shell checks", async () => {
  const state = controlTransport(), claim = new m.DeviceClaim("emu1", "verify");
  await m.withOperation("ui", { target: "emu1", action: "act", smart: "auto" }, signal, async () => {
    await claim.open(signal);
    const proof = state.markers.get("emu1");
    try {
      await claim.verify(signal);
      state.markers.set("emu1", "a".repeat(32));
      await assert.rejects(claim.verify(signal), { code: "UI_DEVICE_CHANGED" });
      await assert.rejects(claim.run(() => m.shell("emu1", ["echo INPUT"], signal)),
        e => e.code === "UI_DEVICE_CHANGED" && e.details.action_sent === false);
      assert.deepEqual(state.sent, []);
    } finally { state.markers.set("emu1", proof); await claim.close(); }
  });
});

test("a dead peer's opening reservation remains exclusive until explicitly reconciled", async () => {
  const state = controlTransport();
  const script = `
    import { withOperation, DeviceClaim } from ${JSON.stringify(pathToFileURL(bundle).href)};
    globalThis.__controls = { calls: [], respond(args) {
      if (args[0] === "list") return { code: 0, stdout: "wifi", stderr: "" };
      if (args[3]?.startsWith("ln -sT ")) process.exit(73);
      throw Error("unexpected command");
    }};
    const signal = AbortSignal.timeout(10000);
    await withOperation("job:ui_frame", { target: "wifi" }, signal, () => new DeviceClaim("wifi", "dead").open(signal));
  `;
  const peer = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, DEVECO_STATE_DIR: path.join(work, "interrupted") }, timeout: 15000,
  });
  let stderr = "";
  peer.stderr.on("data", data => { stderr += data; });
  assert.equal((await once(peer, "close"))[0], 73, stderr);
  const release = resource => m.jobTool.handler({ action: "release_resource", resource, owner_pid: peer.pid }, { signal });
  await assert.rejects(claimInput("phone"), { code: "RESOURCE_BUSY" });
  assert.equal((await resourcesFor("wifi")).reason, "owner_exited");
  assert.equal((await release("device:wifi")).effects_replayed, false);
  await assert.rejects(claimInput("emu1"), { code: "RESOURCE_BUSY" });
  assert.equal((await release("ui-control:wifi")).effects_replayed, false);
  assert.deepEqual(state.sent, []);
  assert.deepEqual(await m.jobTool.handler({ action: "resources" }, { signal }), []);
});

test("an unreadable owner PID cannot authorize a parallel operation", async t => {
  const state = controlTransport(), kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, sig) => {
    if (pid === process.pid && sig === 0) throw Object.assign(Error("denied"), { code: "EPERM" });
    return kill(pid, sig);
  });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const reader = m.withOperation("ui", { target: "wifi", action: "tree" }, signal, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  try { await assert.rejects(claimInput("phone"), { code: "RESOURCE_BUSY" }); }
  finally { release.resolve(); await reader; }
  assert.deepEqual(state.sent, []);
});

test("unverified writers, composite jobs and interrupted claims cannot be mistaken for cooperative holders", async () => {
  const state = controlTransport();
  for (const hold of [
    work => m.withResources(["device:wifi"], "job.resources", work),
    work => m.withResources(["device:wifi"], "job:ui_frame", work),
    work => m.withResources(["device:wifi"], "ui", work),
    work => m.withResources(["device:wifi"], "ui.opening", work),
    work => m.withResources(["ui-control:wifi"], "ui.claim", work),
    work => m.withResources(["ui-control:wifi"], "unknown", work),
    work => m.withOperation("ui", { action: "act", target: "wifi" }, signal, work),
    work => m.withOperation("job:deploy", { smart: "auto", target: "wifi" }, signal, work),
    work => m.withOperation("device", { action: "app", operation: "stop", bundle: "com.example.app", target: "wifi" }, signal, work),
  ]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const writer = hold(() => { entered.resolve(); return release.promise; });
    await entered.promise;
    try { await assert.rejects(claimInput("phone"), e => e.code === "RESOURCE_BUSY" && e.details.action_sent === false); }
    finally { release.resolve(); await writer; }
  }
  assert.ok(!f.calls.some(a => a[0] === "-t"), "no claim or input attempted under a foreign writer");
  const interrupted = new m.DeviceClaim("phone", "interrupted");
  state.lost = true;
  try {
    await assert.rejects(m.withOperation("ui", { target: "phone", action: "act", smart: "auto" }, signal,
      () => interrupted.open(signal)), /claim receipt lost/);
    await assert.rejects(interrupted.close(), { code: "DEVICE_CLEANUP_FAILED" });
    await assert.rejects(claimInput("emu1"), { code: "RESOURCE_BUSY" });
    assert.equal((await resourcesFor("wifi", 40)).available, false);
    assert.deepEqual(state.sent, []);
  } finally { state.lost = false; await interrupted.close(); }
  assert.deepEqual(await m.jobTool.handler({ action: "resources" }, { signal }), []);
});

test("strict crash comparison scopes the inventory, normalizes device time and cannot certify incomplete evidence", async () => {
  const bundle = "com.example.app", target = "fixture", base = Date.UTC(2026, 0, 1);
  const older = "jscrash-com.example.app-200-20260101075930000.log";
  const recent = `jscrash-${bundle}-200-${base - 1000}.log`;
  const other = `jscrash-${bundle}.other-200-${base}.log`;
  let now = base, names = [older, recent, other], output = "DIRECTORY", truncated = false;
  const history = [];
  let report = ["Module name:" + bundle, "Error name:TypeError", "Error message:private text", "Stacktrace:",
    "Tid: 15", "at fail (entry/src/main/ets/Main.ets:2:3)", "Tid: 16", "at other (entry/src/main/ets/Main.ets:3:2)",
    "HiLog:", "at previous (entry/src/main/ets/Main.ets:1:1)"].join("\n");
  const before = f.respond;
  f.respond = args => {
    if (args[0] === "list") return reply("fixture\nother");
    const command = args.at(-1);
    if (command.startsWith("date ")) {
      const local = new Date(now + 8 * 3600000).toISOString().replace(/\D/g, "");
      return reply(`${now}_${local}`);
    }
    if (command.includes("echo DIRECTORY")) return { ...reply([output, ...names].join("\n")), truncated };
    if (command.includes("then cat")) { history.push(command); return reply(report); }
    assert.fail(command);
  };
  const scan = args => m.diagnoseTool.handler({ action: "crash", target, bundle, strict: true, ...args }, { signal });
  try {
    const single = await scan({ strict: false, name: recent, report: true });
    assert.equal(single.scan, undefined);
    assert.ok(single.dfx_artifact);
    assert.deepEqual(single.before_retest, { tool: "diagnose", action: "crash", target, bundle, strict: true });
    assert.match(single.hint, /scan.recheck/);
    const first = await scan({ ...single.before_retest, since_minutes: 1 });
    assert.equal(first.before_retest, undefined);
    assert.equal(first.scan.matched, 2);
    assert.equal(first.scan.reported, 1);
    assert.equal(first.scan.inventory_complete, true);
    assert.equal(first.scan.reports_complete, false);
    assert.match(first.scan.report_limit, /latest=1\.\.5/);
    assert.equal(first.reports[0].faultlog, recent);
    assert.equal(first.reports[0].frames.length, 1);
    assert.equal(first.scan.from_ms, base - 60_000);
    const artifact_id = first.scan.artifact_id;
    const stored = fs.readFileSync((await m.lookupArtifact(artifact_id)).file, "utf8");
    assert.equal(JSON.parse(stored).ids.length, 2);
    assert.doesNotMatch(stored, /private text|jscrash|com\.example\.app\.other/);
    now += 5000;
    const empty = await scan(first.scan.recheck);
    assert.equal(empty.scan.baseline_id, artifact_id);
    assert.equal(empty.scan.from_ms, base);
    assert.equal(empty.scan.to_ms, now);
    assert.equal(empty.scan.matched, 0);
    assert.deepEqual(empty.reports, []);
    assert.equal(history.length, 2);
    const fresh = `jscrash-${bundle}-200-${base + 2500}.log`;
    names.push(fresh);
    const observed = await scan({ artifact_id });
    assert.equal(observed.scan.matched, 1);
    assert.equal(observed.reports[0].faultlog, fresh);
    for (const args of [{ target: "other" }, { bundle: bundle + ".other" }])
      await assert.rejects(scan({ artifact_id, ...args }), { code: "CONFLICT" });
    for (const args of [{ strict: false }, { name: older }, { since_minutes: 1 }, { file: "local.log" }])
      await assert.rejects(scan({ artifact_id, ...args }), { code: "INVALID_INPUT" });
    await assert.rejects(scan({ artifact_id: first.reports[0].report_artifact }), { code: "INVALID_INPUT" });
    output = "Fault log list:";
    await assert.rejects(scan({ artifact_id }), { code: "CONFLICT" });
    output = "DIRECTORY";
    truncated = true;
    await assert.rejects(scan({ artifact_id }), { code: "EVIDENCE_MISSING" });
    truncated = false;
    for (const files of [[recent], [older, recent, `jscrash-${bundle}-${base - 200}`], [older, recent, `jscrash-${bundle}-bad`],
      [older, recent, `jscrash-${bundle}-${now + 1000}`]]) {
      names = files;
      await assert.rejects(scan({ artifact_id }), { code: "EVIDENCE_MISSING" });
    }
    names = [older, recent];
    now = base - 1;
    await assert.rejects(scan({ artifact_id }), { code: "EVIDENCE_MISSING" });
    now = base;
    const project = path.join(work, "crash-app");
    fs.mkdirSync(path.join(project, "AppScope"), { recursive: true });
    fs.mkdirSync(path.join(project, "entry/src/main/ets"), { recursive: true });
    fs.writeFileSync(path.join(project, "build-profile.json5"), "{app:{products:[{name:'default'}]},modules:[{name:'entry',srcPath:'entry'}]}");
    fs.writeFileSync(path.join(project, "entry/src/main/ets/Main.ets"), "one\ntwo\nthree\n");
    const appFile = path.join(project, "AppScope/app.json5");
    fs.writeFileSync(appFile, JSON.stringify({ app: { bundleName: bundle } }));
    const launch = () => m.requireLaunch({ started: false, crashed: true, new_crash_logs: names }, target, bundle, project, signal);
    await assert.rejects(launch(), error => {
      assert.equal(error.details.crash.location.status, "source");
      assert.equal(error.details.crash.location.line, 2);
      assert.equal(error.details.crash.source.length, 1);
      assert.equal(error.details.next.name, recent);
      assert.equal(error.details.crash.regression.baseline.strict, true);
      return error.code === "LAUNCH_FAILED";
    });
    fs.writeFileSync(appFile, JSON.stringify({ app: { bundleName: bundle + ".other" } }));
    await assert.rejects(launch(), error => {
      assert.equal(error.details.crash.location.status, "project_mismatch");
      assert.equal(error.details.crash.source, undefined);
      return !error.hint.includes("Main.ets");
    });
    fs.writeFileSync(appFile, JSON.stringify({ app: { bundleName: bundle } }));
    report = report.replace("Main.ets:2:3", "Main.ets:900:3");
    await assert.rejects(launch(), error => {
      assert.equal(error.details.crash.location.status, "unresolved");
      return !error.hint.includes("Main.ets:900");
    });
    report = report.replace(bundle, bundle + ".other");
    await assert.rejects(scan({}), { code: "EVIDENCE_MISSING" });
  } finally { f.respond = before; }
});

test("preset discovery never repeats a failed network restore or selects a scenario", async () => {
  f.calls = [];
  let enabled = false;
  f.respond = ([, , , command]) => {
    if (command === "netcopilot -p") return reply(enabled ? "| ScenarioID | ScenarioName |\n 1 | preset" : "get active scenario failed, make sure netcopilot is enabled");
    if (command === "netcopilot -e 1") { enabled = true; return reply("success"); }
    if (command === "netcopilot -e 0") return reply("Failed to disable netcopilot");
    assert.fail(command);
  };
  await assert.rejects(m.networkSimulation("lost-reply", { operation: "presets" }, signal), { code: "DEVICE_CLEANUP_FAILED" });
  assert.equal(f.calls.filter(([, , , cmd]) => cmd === "netcopilot -e 0").length, 1);
  const status = await m.networkSimulation("lost-reply", { operation: "status" }, signal);
  assert.ok(status.enabled && status.managed);
});

test("failed simulation rolls back its active scenario and custom record, without suppressing the device failure", async () => {
  f.calls = [];
  let enabled = false, added = false, active = false;
  f.respond = ([, , , command]) => {
    const args = command.replace("netcopilot ", "");
    if (args === "-p") return reply(enabled ? `| ScenarioID | ScenarioName |\n 1 | preset\n${added ? ` ${active ? "[1000]" : "1000"} | Private probe\n` : ""}` : "get active scenario failed, make sure netcopilot is enabled");
    if (args === "-e 1") enabled = true;
    else if (args === "-e 0") enabled = false;
    else if (args.startsWith("-a ")) added = true;
    else if (args === "-s 1000") { active = true; return reply("Failed to simulate scenario 1000"); }
    else if (args === "-c") active = false;
    else if (args === "-d 1000") added = false;
    else assert.fail(args);
    return reply("success");
  };
  assert.equal((await m.networkSimulation("owned", { operation: "list" }, signal)).catalog, "unavailable_while_disabled");
  assert.equal(enabled, false);
  const listed = await m.networkSimulation("owned", { operation: "presets" }, signal);
  assert.equal(listed.restored, true);
  assert.equal(enabled, false);
  assert.deepEqual(listed.scenarios, [{ id: 1, name: "preset", active: false }]);
  enabled = true; added = true;
  const external = await m.networkSimulation("owned", { operation: "presets" }, signal);
  assert.equal(external.temporarily_enabled, false);
  assert.equal(external.scenarios.length, 1);
  assert.ok(enabled && added);
  enabled = false; added = false;
  await assert.rejects(m.networkSimulation("owned", { operation: "start", name: "Private probe", up_bandwidth: 8000, down_bandwidth: 9000, up_latency: 20, down_latency: 30, up_drop: 0, down_drop: 0.1 }, signal), { code: "DEVICE_COMMAND_FAILED" });
  assert.deepEqual(await m.networkSimulation("owned", { operation: "status" }, signal), { target: "owned", enabled: false, scenarios: [], active_id: null, managed: false });
  assert.deepEqual(f.calls.map((args) => args[3]).filter((command) => / -[cds] /.test(`${command} `)), ["netcopilot -s 1000", "netcopilot -c", "netcopilot -d 1000"]);
});

test("media commands address the selected session and keep runtime evidence separate", async () => {
  f.calls = [];
  f.respond = (args) => reply(JSON.stringify({ status: "success", ...(args[3].endsWith("list-sessions") ? { data: { sessions: ["one", "two"].map((sessionId) => ({ sessionId, elementName: { bundleName: "com.test.media" } })) } } : {}) }));
  assert.deepEqual((await m.playback("target", { operation: "list" }, signal)).sessions, [
    { id: "one", bundle: "com.test.media" }, { id: "two", bundle: "com.test.media" },
  ]);
  f.calls = [];
  await assert.rejects(m.playback("target", { operation: "play", bundle: "com.test.media" }, signal), { code: "INVALID_INPUT" });
  assert.equal(f.calls.length, 1);
  for (const [operation, command] of [
    ["play", "play"], ["pause", "pause"], ["next", "play_next"], ["previous", "play_previous"],
    ["forward", "fast_forward"], ["rewind", "rewind"], ["seek", "seek --time 1200"],
  ]) {
    f.calls = [];
    const result = await m.playback("target", { operation, bundle: "com.test.media", session_id: "two",
      ...(operation === "seek" ? { position_seconds: 1.2 } : {}) }, signal);
    assert.equal(result.command_confirmed, true);
    assert.equal(result.runtime_verified, false);
    assert.deepEqual(f.calls.map(args => args[3]), [
      "/system/bin/cli_tool/executable/ohos-avsession-manager list-sessions",
      `/system/bin/cli_tool/executable/ohos-avsession-manager send-control-command-to-session --session-id 'two' --command ${command}`,
    ]);
  }
  f.calls = [];
  f.respond = () => reply("", 126, "ohos-avsession-manager: Permission denied");
  await assert.rejects(m.playback("target", { operation: "play", session_id: "two" }, signal), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal(f.calls.length, 1, "No playback command is sent when the session list is unavailable");
});

test("a failed location enable still removes the owned uploaded GPX", async () => {
  f.calls = [];
  f.respond = (args) => args[2] === "file" ? reply("FileTransfer finish") : args[3].includes("enable-location-mock") ? reply("Error: Service is not available.") : reply("");
  await assert.rejects(m.locationMock("target", { operation: "set", latitude: 0, longitude: 0 }, signal), { code: "CAPABILITY_UNAVAILABLE" });
  const send = f.calls[0];
  assert.match(send[5], /^\/data\/local\/tmp\/deveco-gpx-.+\.gpx$/);
  assert.equal(f.calls.at(-1)[3], `rm -f ${send[5]}`);
  assert.equal(fs.existsSync(send[4]), false);
});
test("control operations reject ignored fields and unknown operations", () => {
  m.validateControl({ action: "app", operation: "start", bundle: "com.example.app", ability: "Main" });
  for (const input of [{ action: "app", operation: "stop", files: [] }, { action: "app", operation: "install", files: ["/owned/app.hap"], shared: ["/owned/system.hsp"] }, { action: "clipboard", operation: "read", text: "unused" }, { action: "system", operation: "time", value: 1 }, { action: "screen", operation: "clear_data" }]) {
    assert.throws(() => m.validateControl(input), { code: "INVALID_INPUT" });
  }
});
test("command errors and unavailable testhelper remain failures; clipboard content is data", async () => {
  f.respond = () => reply("", 127, "testhelper: not found");
  await assert.rejects(m.clipboard("target", "read", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.respond = () => reply("Error: Service is not available.");
  await assert.rejects(m.screenControl("target", "wake", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.respond = () => reply("Error: permission denied");
  await assert.rejects(m.screenControl("target", "wake", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.respond = () => reply("Pasteboard text: Error: a copied diagnostic, not a command failure\n");
  assert.match((await m.clipboard("target", "read", undefined, signal)).text, /^Error:/);
  f.respond = () => reply("Pasteboard text:   first\nsecond \n\n");
  assert.equal((await m.clipboard("target", "read", undefined, signal)).text, "  first\nsecond \n");
  f.respond = () => ({ ...reply("incomplete"), truncated: true });
  await assert.rejects(m.clipboard("target", "read", undefined, signal), { code: "DEVICE_OUTPUT_INVALID" });
  let copied = "hi'; echo evil";
  f.respond = (args) => reply(args[3] === "testhelper get-pastedata" ? `Pasteboard text: ${copied}\n` : "success");
  assert.equal((await m.clipboard("target", "write", copied, signal)).content_verified, true);
  assert.deepEqual(f.calls.at(-2), ["-t", "target", "shell", "testhelper set-pastedata 'hi'\\''; echo evil'"]);
  copied = "first\nsecond";
  await m.clipboard("target", "write", copied, signal);
  assert.deepEqual(f.calls.at(-2), ["-t", "target", "shell", "testhelper set-pastedata 'first\nsecond'"]);
  await assert.rejects(m.clipboard("target", "clear", undefined, signal), { code: "DEVICE_OUTPUT_INVALID" });
});
test("file deletion does not swallow failure, retry or delete directories", async () => {
  f.calls = [];
  f.respond = (args) => args[3]?.startsWith("rm ") ? reply("", 1, "Permission denied") : reply("file");
  await assert.rejects(m.deviceFile("target", "delete", "/data/local/tmp/one file", signal), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal(f.calls.filter((a) => a[3]?.startsWith("rm ")).length, 1);
  f.respond = () => reply("directory");
  await assert.rejects(m.deviceFile("target", "delete", "/data/local/tmp", signal), { code: "INVALID_INPUT" });
  f.respond = () => reply("ls: file: No such file or directory", 1);
  assert.equal((await m.deviceFile("target", "exists", "/data/local/tmp/absent", signal)).exists, false);
  f.respond = () => reply("", 1, "Permission denied");
  await assert.rejects(m.deviceFile("target", "exists", "/protected/file", signal), { code: "CAPABILITY_UNAVAILABLE" });
});
test("start confirms only an accepted request; reset and implicit Want inputs are explicit", async () => {
  f.respond = () => reply("start ability successfully");
  const result = await m.appControl("target", { operation: "start", want: { uri: "demo://page?a='value'" } }, signal);
  assert.equal(result.runtime_verified, false);
  assert.ok(f.calls.at(-1)[3].includes(" -U "));
  await assert.rejects(m.appControl("target", { operation: "uninstall", bundle: "com.example.app" }, signal), { code: "DATA_RESET_REQUIRED" });
  await assert.rejects(m.appControl("target", { operation: "start", bundle: "bad;command", ability: "Main" }, signal), { code: "INVALID_INPUT" });
  f.respond = () => reply("unknown output");
  await assert.rejects(m.appControl("target", { operation: "start", bundle: "com.example.app", ability: "Main" }, signal), { code: "LAUNCH_FAILED" });
});
test("app queries reject malformed output and paginate bundle inventories", async () => {
  f.respond = () => reply("ID: 100:\n\tcom.example.one\n\tcom.example.two\n");
  const result = await m.appControl("target", { operation: "list", limit: 1 }, signal);
  assert.deepEqual(result.bundles, ["com.example.one"]); assert.equal(result.next_offset, 1);
  assert.deepEqual(m.parseForeground("Mission list:\nAbilityRecord ID #1\n  state #FOREGROUND\n  app name [com.example.app]\n  main name [Main]\n"), [{ bundle: "com.example.app", ability: "Main" }]);
  assert.throws(() => m.parseForeground("arbitrary garbage"), { code: "DEVICE_OUTPUT_INVALID" });
  assert.throws(() => m.parseBundleInfo("app: {broken"), { code: "DEVICE_OUTPUT_INVALID" });
});
test("screen timeout reads back settings without mistaking dimming for sleep", async () => {
  for (const [text, expected] of [[" Timeout=30000ms  OverrideTimeout=5000ms", true], [" Timeout=30000ms", false], [" unknown", null]]) {
    f.calls = [];
    f.respond = args => reply(args[3].endsWith(" -s") ? "Current State: DIM  Reason: 1\nScreenOffTime:" + text + "\n" : "success");
    const result = await m.screenControl("target", "sleeptime", 5000, signal);
    assert.equal(result.timeout_verified, expected);
    assert.equal(result.state_verified, false);
    assert.equal(result.state, "DIM");
    assert.equal(f.calls.filter(([, , , cmd]) => cmd.includes("timeout -o")).length, 1);
  }
  f.respond = () => reply("Current State: AWAKE\nScreenOffTime: Timeout=30000ms");
  assert.equal((await m.screenControl("target", "sleeptime", "restore", signal)).timeout_verified, true);
  f.respond = () => reply("Current State: DIM\nCurrent State: AWAKE");
  await assert.rejects(m.screenControl("target", "status", undefined, signal), { code: "DEVICE_OUTPUT_INVALID" });
  await assert.rejects(m.screenControl("target", "sleeptime", 5000, signal), e => e.code === "EFFECT_UNCERTAIN" && e.details.restore.value === "restore");
});

test("a rejected timezone preserves the original and never tries another ID", async () => {
  f.calls = [];
  f.respond = args => reply(args[3] === "testhelper get-timezone" ? "Current timezone: Asia/Shanghai" : "Error: Invalid timezone value. UTC is not a valid timezone identifier.");
  await assert.rejects(m.systemControl("target", "timezone", "UTC", signal), e => e.code === "INVALID_INPUT" && e.details.previous === "Asia/Shanghai");
  assert.equal(f.calls.length, 2);
});

test("system time rejects invalid dates before issuing any command; no automatic mutation retry", async () => {
  f.calls = []; f.respond = () => reply("success");
  await assert.rejects(m.systemControl("target", "time", "2026-02-30 10:00:00", signal), { code: "INVALID_INPUT" });
  assert.equal(f.calls.length, 0);
  f.respond = () => reply("Current State: SLEEP");
  assert.equal((await m.screenControl("target", "wake", undefined, signal)).verified, false);
  f.respond = () => reply('AbilityManagerService not found');
  await assert.rejects(m.screenControl("target", "viewmode", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.respond = () => reply("unexpected mode");
  await assert.rejects(m.screenControl("target", "viewmode", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  f.calls = []; f.respond = () => reply("Error: unsupported operation", 1);
  await assert.rejects(m.screenControl("target", "sleeptime", 60000, signal));
  assert.equal(f.calls.length, 1);
});
test("lost or contradictory install receipts never confirm success or cause a second dispatch", async () => {
  const hap = path.join(work, "receipt.hap");
  fs.writeFileSync(hap, "test");
  for (const result of [reply(""), { ...reply("install bundle successfully."), truncated: true }]) {
    f.calls = []; f.respond = () => result;
    await assert.rejects(m.install("target", [hap], signal), error =>
      error.code === "INSTALL_FAILED" && error.details.outcome === "unknown" && !error.retryable);
    assert.equal(f.calls.length, 1);
  }
  f.respond = () => reply("uninstall bundle successfully.");
  await assert.rejects(m.install("target", [hap], signal), { code: "INSTALL_FAILED" });
  assert.equal((await m.uninstall("target", "com.test.probe", signal)).uninstalled, true);
  f.respond = () => reply("install bundle successfully.", 0, "[Fail] disconnected");
  await assert.rejects(m.install("target", [hap], signal), { code: "INSTALL_FAILED" });
  await assert.rejects(m.uninstall("target", "com.test.probe", signal), { code: "UNINSTALL_FAILED" });
});

test("9568322 points to same-target read-only verification without guessing a cause or reinstalling", async () => {
  const hap = path.join(work, "entry.hap"), hsp = path.join(work, "shared.hsp");
  fs.writeFileSync(hap, "entry"); fs.writeFileSync(hsp, "shared");
  const errorText = "error: failed to install bundle. code:9568322 error: signature verification failed. private material";
  for (const packages of [[hap], [hap, hsp]]) {
    const bundle = "com.example.probe";
    f.calls = [];
    f.respond = args => args[2] === "install" || args[3] === "bm" ? reply("", 1, errorText)
      : args[2] === "file" ? reply("FileTransfer finish") : reply("success");
    await assert.rejects(m.install("target", packages, signal, true, { bundle }), error => {
      assert.equal(error.code, "INSTALL_FAILED");
      assert.equal(error.retryable, false);
      assert.equal(error.details.device_code, "9568322");
      assert.deepEqual(error.details.next, { tool: "sign", action: "verify", file: hap, target: "target", bundle });
      assert.deepEqual(error.details.remaining_packages ?? [], packages.slice(1));
      assert.doesNotMatch(JSON.stringify(error), /private|sign action=auto|uninstall_first/);
      return true;
    });
    assert.equal(f.calls.filter(args => args.includes("install")).length, 1);
    assert.ok(f.calls.every(args => args[1] === "target" && !args.includes("uninstall")));
  }
});

test("mixed signing receipts override an exit-zero installation success and withhold automatic retries", async t => {
  const hap = path.join(work, "mixed.hap");
  fs.writeFileSync(hap, "entry");
  for (const stderr of ["code=9568322", "errorCode:9568322", '{"errorCode":9568322}', "error_code = 9568322",
    "version code: 1234567\nerrorCode: 9568322", "invalid signature", "no signature", "signature is invalid",
    "signature verification failed", "signature verification invalid", "signature is not trusted"]) {
    await t.test(stderr.replace("\n", " / "), async () => {
      f.calls = [];
      f.respond = () => reply("install bundle successfully.", 0, stderr);
      await assert.rejects(m.install("target", [hap], signal), error => {
        assert.equal(error.code, "INSTALL_FAILED");
        assert.equal(error.details.outcome, "unknown");
        assert.equal(error.details.device_code, stderr.includes("9568322") ? "9568322" : undefined);
        assert.deepEqual(error.details.next, { tool: "sign", action: "verify", file: hap, target: "target" });
        assert.equal(error.retryable, false);
        return true;
      });
      assert.equal(f.calls.length, 1);
    });
  }
  f.respond = () => reply("install bundle successfully.", 0, "signature verification succeeded. errorCode:0");
  assert.deepEqual((await m.install("target", [hap], signal)).installed, ["mixed.hap"]);
});

test("package install shares HAP/HSP staging and cleans it once on failure or cancellation", async () => {
  const hap = path.join(work, "a package.hap"), hsp = path.join(work, "shared.hsp");
  fs.writeFileSync(hap, "fixture"); fs.writeFileSync(hsp, "fixture");
  f.calls = []; f.respond = (args) => args[3] === "bm" ? reply("install bundle successfully.") : args[2] === "file" ? reply("FileTransfer finish") : reply("success");
  await m.install("target", [hap, hsp], signal, true, { user: 100, install_timeout: 180 });
  const install = f.calls.find((a) => a[3] === "bm");
  assert.ok(install.includes("-p") && !install.includes("-s") && install.includes("-u") && install.includes("-w"));
  const transfers = f.calls.filter((a) => a[2] === "file");
  assert.equal(transfers.length, 2);
  assert.equal(path.posix.dirname(transfers[0].at(-1)), path.posix.dirname(transfers[1].at(-1)), "HAP and intra-app HSP must be installed from one directory");
  assert.equal(f.calls.filter((a) => a[3]?.startsWith("rm ")).length, 1);
  f.calls = []; f.respond = args => args[2] === "file" ? reply("FileTransfer finish", 0, "permission denied") : reply("success");
  await assert.rejects(m.install("target", [hap, hsp], signal), { code: "PROCESS_FAILED" });
  assert.equal(f.calls.some(args => args[3] === "bm"), false);
  assert.equal(f.calls.filter(args => args[3]?.startsWith("rm ")).length, 1);
  f.calls = []; const controller = new AbortController();
  f.respond = (args) => {
    if (args[2] === "file") { controller.abort(); throw new Error("transfer cancelled"); }
    return reply("success");
  };
  await assert.rejects(m.install("target", [hap, hsp], controller.signal), /transfer cancelled/);
  assert.equal(f.calls.filter((a) => a[3]?.startsWith("rm ")).length, 1);
  f.calls = []; f.respond = (args) => args[3]?.startsWith("rm ") ? reply("", 1, "Permission denied") : args[2] === "file" ? reply("FileTransfer finish") : reply("install bundle successfully.");
  await assert.rejects(m.install("target", [hap, hsp], signal), { code: "DEVICE_CLEANUP_FAILED" });
  assert.equal(f.calls.filter((a) => a[3]?.startsWith("rm ")).length, 1);
  assert.throws(() => m.validatePackages([hap, hap]), { code: "INVALID_INPUT" });
  assert.throws(() => m.validatePackages([hap], { install_timeout: 90 }), { code: "INVALID_INPUT" });
});


test("viewmode reads the system configuration directly and rejects failed or ambiguous output", async () => {
  const header = "-----AbilityManagerService-----\n", record = "  AbilityRecord ID #72\n";
  const line = (mode, display = 0) => '          configuration: ' + JSON.stringify({ [display + "#ohos.system.colorMode"]: mode }) + "\n";
  const list = "AbilityRecord ID #12\n state #BACKGROUND\n ready #1\n" + record + " state #FOREGROUND\n ready #1\n";
  let detail;
  f.calls = [];
  f.respond = args => {
    assert.equal(args[3], "hidumper");
    if (args.at(-1) === "-l") return reply(header + list);
    assert.equal(args.at(-1), "-i 72 -c"); return reply(header + record + detail + " }");
  };
  for (const mode of ["dark", "light"]) {
    detail = line(mode);
    const result = await m.screenControl("target", "viewmode", undefined, signal);
    assert.equal(result.value, mode); assert.equal(result.source, "AbilityManagerService system configuration");
    assert.equal(f.calls.length, 2);
    f.calls = [];
  }
  for (const [text, code] of [[line("light") + line("dark"), "EVIDENCE_MISSING"], ["", "EVIDENCE_MISSING"],
    ["configuration: {invalid}\n", "DEVICE_OUTPUT_INVALID"], [line("dark", 1), "CAPABILITY_UNAVAILABLE"], [line("auto"), "CAPABILITY_UNAVAILABLE"]]) {
    detail = text;
    await assert.rejects(m.screenControl("target", "viewmode", undefined, signal), { code });
  }
  f.respond = () => reply("Permission denied", 1);
  f.calls = [];
  await assert.rejects(m.screenControl("target", "viewmode", undefined, signal), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal(f.calls.length, 1);
});

test("viewmode setter accepts only exact change and idempotent receipts", async () => {
  f.calls = []; f.respond = args => args[3] === 'testhelper' ? reply('Set view mode to dark successfully.') : reply('Get parameter fail!', 1);
  const changed = await m.screenControl('target', 'viewmode', 'dark', signal);
  assert.equal(changed.command_confirmed, true); assert.equal(changed.state_verified, false);
  assert.equal(f.calls.length, 1); assert.deepEqual(f.calls[0].slice(3), ['testhelper', 'set-viewmode', 'dark']);
  f.respond = () => reply('Error: View mode is already set to light.', 1);
  const unchanged = await m.screenControl('target', 'viewmode', 'light', signal);
  assert.equal(unchanged.state_verified, true); assert.equal(unchanged.unchanged, true);
  await assert.rejects(m.screenControl('target', 'viewmode', 'dark', signal), { code: 'DEVICE_COMMAND_FAILED' });
  for (const output of ['Error: Service is not available.', 'success', 'Set view mode to dark successfully.\nError: failure']) {
    f.respond = () => reply(output); await assert.rejects(m.screenControl('target', 'viewmode', 'dark', signal), { code: 'DEVICE_COMMAND_FAILED' });
  }
});


test("font operations quote names and reclaim only their uploaded file on success, failure and cancellation", async () => {
  const font = path.join(work, "font with spaces.ttf"); fs.writeFileSync(font, "fixture font");
  for (const operation of ["info", "install"]) {
    f.calls = []; f.respond = (args) => args[2] === "file" ? reply("FileTransfer finish") : args[3]?.startsWith("testhelper get-fontname") ? reply("Font name: Fixture Font") : reply("success");
    const result = await m.fontControl("target", { operation, local: font }, signal);
    assert.equal(result.command_confirmed, true); assert.equal(result.runtime_verified, false);
    if (operation === "info") assert.equal(result.name, "Fixture Font");
    const sent = f.calls.find((args) => args[2] === "file");
    assert.match(sent.at(-1), /^\/data\/local\/tmp\/deveco-font-[a-f0-9-]+\.ttf$/);
    assert.equal(f.calls.filter((args) => args[3]?.startsWith("rm -f ")).length, 1);
    assert.ok(f.calls.at(-1)[3].includes(sent.at(-1)));
  }
  f.calls = []; f.respond = () => reply("success");
  await m.fontControl("target", { operation: "uninstall", name: "Font'; echo unwanted" }, signal);
  assert.equal(f.calls.length, 1); assert.ok(f.calls[0][3].includes(m.shellValue("Font'; echo unwanted")));
  f.calls = []; f.respond = (args) => args[2] === "file" ? reply("FileTransfer finish") : args[3]?.startsWith("rm ") ? reply("") : reply("testhelper: not found", 127);
  await assert.rejects(m.fontControl("target", { operation: "install", local: font }, signal), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal(f.calls.filter((args) => args[3]?.startsWith("rm ")).length, 1);
  const controller = new AbortController(); f.calls = [];
  f.respond = (args) => { if (args[2] === "file") { controller.abort(); throw new Error("font transfer cancelled"); } return reply(""); };
  await assert.rejects(m.fontControl("target", { operation: "info", local: font }, controller.signal), /font transfer cancelled/);
  assert.equal(f.calls.filter((args) => args[3]?.startsWith("rm ")).length, 1);
  f.calls = [];
  await assert.rejects(m.fontControl("target", { operation: "info", local: work }, signal), { code: "NOT_FOUND" });
  assert.equal(f.calls.length, 0);
});
