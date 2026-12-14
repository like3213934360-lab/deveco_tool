import { temporaryDirectory } from "../support/workspace.mjs";
// Actual domains with an isolated SDK fixture. These checks do not claim real media playback.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { after, test } from "node:test";
import { serveAgent } from "../support/hypium.mjs";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-lifecycle-");
process.env.DEVECO_STATE_DIR = work;
const box = (type, text) => { const b = Buffer.alloc(8 + text.length); b.writeUInt32BE(b.length); b.write(type, 4); Buffer.from(text).copy(b, 8); return b; };
const mediaHeader = Buffer.alloc(24); mediaHeader.writeUInt32BE(1000, 12); mediaHeader.writeUInt32BE(2150, 16);
const movie = box("moov", box("trak", box("mdia", Buffer.concat([box("mdhd", mediaHeader), box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("vide")]))]))));
const fixture = globalThis.__devecoLifecycle = { active: false, recorder: 1, toggles: 0, mode: "ok", removed: [], cli: [], running: true, stopping: false, polls: 0, video: Buffer.concat([box("ftyp", "isom"), box("mdat", "samples"), movie]) };
const bundle = path.join(work, "deveco-lifecycle.mjs");
const m = await importFixture(bundle, { stdin: { contents: `
  export {withAgent,withAgentSession,withGestureAgent,waitForIdle} from "./src/domains/ui-agent.ts";
  export {runBatch,stepAction} from "./src/domains/uibatch.ts";
  export {prepareRecording,startRecording as recordFlow} from "./src/domains/flows.ts";
  export {batchStepSchema} from "./src/domains/ui-input.ts";
  export * from "./src/domains/ui-media.ts";
  export * from "./src/domains/emulator.ts";
  export {closeDatabase,kvSet,kvGet} from "./src/core/db.ts";`, resolveDir: root }, plugins: [{ name: "sdk", setup(b) {
    b.onResolve({ filter: /(?:device|proc|toolchain)\.js$/ }, (a) => /domains\/(?:ui-media|ui-agent|device-resources|emulator)\.ts$/.test(a.importer.replaceAll("\\", "/")) ? { path: path.basename(a.path, ".js"), namespace: "fixture" } : undefined);
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: {
      toolchain: `export function toolCommand(_name,args){return {file:'fixture',args}};`,
      proc: `export function spawnIndependent(){throw new Error('unexpected start')};export async function run(cmd){const f=globalThis.__devecoLifecycle;f.cli.push(cmd.args);if(cmd.args[0]==='-stop'){f.stopping=true;return {code:0,signal:null,stdout:'Stop emulator owned successfully',stderr:''}};if(cmd.args[0]==='-list'){if(f.stopping&&++f.polls>=3)f.running=false;return {code:0,signal:null,stdout:JSON.stringify([{name:'owned',uuid:f.identityUuid??'uuid-one',isRunning:String(f.running),'hw.ramSize':'4096'}]),stderr:''}};throw new Error('unexpected mutation '+cmd.args)};`,
      device: `import fs from 'node:fs';const f=()=>globalThis.__devecoLifecycle;export async function listTargets(){return []};export async function deviceScreen(){throw new Error('unexpected screen query')};export async function hdc(args){if(f().agent)return f().agent.hdc(args);fs.writeFileSync(args.at(-1),f().video);return {stdout:f().receipt??'FileTransfer finish',stderr:'',code:0}};export async function shell(_t,args,signal){
        if(f().agent)return f().agent.shell(args,signal);
        if(args[0]==='rm'){f().removed.push({path:args.at(-1),aborted:signal?.aborted});if(f().cleanupFail)return {stdout:'Permission denied',stderr:'',code:1};return {stdout:'',stderr:'',code:0}};
        signal?.throwIfAborted();if(args[0]==='param')return {stdout:f().emulatorName??'',stderr:'',code:0};if(args[0]==='aa'&&args[1]==='dump')return {stdout:f().dump??('ExtensionRecords:\\n'+(f().active?'uri [/com.huawei.hmos.screenrecorder/entry/ServiceExtAbility]\\nAbilityRecord ID #'+f().recorder+' state #ACTIVE start time [123]':'')),stderr:'',code:0};
        if(args[0]==='aa'){f().toggles++;if(!f().noStart)f().active=!f().active;if(f().toggleCancel){f().controller.abort();signal.throwIfAborted()};return {stdout:'start ability success',stderr:'',code:0}};
        if(args[0]==='hilog'&&args[1]==='-T'&&args[2]==='[ScreenRecorder]')return {stdout:f().recorderLog??'',stderr:'',code:0};
        if(args[0]==='mediatool'&&args[1]==='query')return {stdout:'find 1 result\\n"file://media/fixture"',stderr:'',code:0};
        if(args[0]==='mediatool'&&args[1]==='recv'){if(f().mode==='source')return {stdout:'[FAIL] open source media file failed',stderr:'',code:0};if(f().mode==='cancel'){f().controller.abort();signal.throwIfAborted()};return {stdout:args.at(-1),stderr:'',code:0}};throw new Error('unexpected shell '+args)};`,
    }[a.path] }));
  } }] });
after(async () => { await m.closeDatabase(); fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoLifecycle; });
test("force overwrite and deletion of a running instance issue no SDK mutation", async () => {
  const before = fixture.cli.length;
  await assert.rejects(m.createEmulator({ name: "owned", device_type: "phone", os_version: "HarmonyOS 7.0.0(26)", memory: 8, force: true }), (e) => e.code === "CAPABILITY_UNAVAILABLE");
  await assert.rejects(m.deleteEmulator("owned"), (e) => e.code === "CONFLICT");
  assert.ok(fixture.cli.slice(before).every((a) => a[0] === "-list"));
});
test("stop waits through closing states before reporting completion", async () => {
  const r = await m.stopEmulator("owned"); assert.equal(r.stopped, "owned"); assert.ok(fixture.polls >= 4); assert.equal(fixture.running, false);
});
test("failed media export retains its session, prevents overwrite and cleans owned staging", async () => {
  const started = await m.startRecording("fixture"); fixture.mode = "source";
  const request = "123.456 10 11 I A077AF/com.huawei.hmos.screenrecorder/[ScreenRecorder]: tag: ExtAbilityProxy onRequest with fileName: ";
  const failed = "124.012 10 11 E A077AF/com.huawei.hmos.screenrecorder/[ScreenRecorder]: tag: AvScreenCaptureRecorder startRecording, error code: 5400103, message: StartRecording AVRecorder Prepare failed.";
  const current = request + started.file;
  for (const log of [failed, current + ".other\n" + failed, [current, request + "other.mp4", failed].join("\n"),
    current + "\n" + failed.replace("10 11", "12 11"), current + "\n" + failed.replace("124.012", "174.012")])
    assert.equal(m.recorderFailure(log, started.file), undefined);
  fixture.recorderLog = current + "\n" + failed;
  try {
    await assert.rejects(m.stopRecording("fixture"), (e) => {
      assert.equal(e.code, "UI_RECORD_FAILED"); assert.match(e.message, /open source media file failed/);
      assert.deepEqual(e.details.recorder, { status: "matched", phase: "prepare", platform_code: "5400103", source: "ScreenRecorder" });
      return true;
    });
  } finally { delete fixture.recorderLog; }
  assert.equal((await m.recordingStatus("fixture")).file, started.file);
  await assert.rejects(m.startRecording("fixture"), (e) => e.code === "CONFLICT");
  assert.ok(fixture.removed.some((r) => r.path.endsWith(started.file)));
  fixture.mode = "ok"; const saved = await m.stopRecording("fixture"); assert.equal(saved.bytes, fixture.video.length); assert.equal(saved.seconds, 2.15); assert.equal((await m.recordingStatus("fixture")).file, undefined);
});
test("cancelled media export retains the receipt and cleanup uses an independent signal", async () => {
  const started = await m.startRecording("fixture"); fixture.mode = "cancel"; fixture.controller = new AbortController();
  await assert.rejects(m.stopRecording("fixture", {}, fixture.controller.signal));
  assert.equal((await m.recordingStatus("fixture")).file, started.file);
  assert.ok(fixture.removed.some((r) => r.path.endsWith(started.file) && !r.aborted));
  fixture.mode = "ok"; await m.stopRecording("fixture", { discard: true }); assert.equal((await m.recordingStatus("fixture")).file, undefined);
});


test("recorder state rejects unknown and truncated dumps, identifies exact service instances", () => {
  assert.equal(m.recorderInstance("ExtensionRecords:"), undefined);
  assert.equal(m.recorderInstance("ExtensionRecords:\nuri [/com.other/entry/ServiceExtAbility]\nAbilityRecord ID #2 state #ACTIVE start time [9]"), undefined);
  assert.equal(m.recorderInstance("ExtensionRecords:\nuri [/com.huawei.hmos.screenrecorder/entry/ServiceExtAbility]\nAbilityRecord ID #2 state #ACTIVE start time [9]"), "2:9");
  for (const text of ["", "[Fail] disconnected", "AbilityRecord ID #1", "ExtensionRecords:\nuri [/truncated", "ExtensionRecords:\nuri [/com.huawei.hmos.screenrecorder/entry/ServiceExtAbility]"])
    assert.throws(() => m.recorderInstance(text), (e) => e.code === "UI_RECORD_FAILED");
});

test("media lookup distinguishes no match, unique match, ambiguity and command failures", () => {
  assert.equal(m.recordingUri("find 0 result"), undefined);
  assert.equal(m.recordingUri('find 1 result\n"file://media/one"'), "file://media/one");
  for (const text of ['find 2 result\n"file://media/one"\n"file://media/two"', 'find 1 result', '[FAIL] query failed', 'find 0 result\n"file://media/one"'])
    assert.throws(() => m.recordingUri(text));
});

test("a different active recorder is never toggled by the old pending export", async () => {
  const started = await m.startRecording("fixture"), before = fixture.toggles;
  fixture.recorder++;
  assert.equal((await m.recordingStatus("fixture")).status, "busy");
  await assert.rejects(m.stopRecording("fixture"), (e) => e.code === "CONFLICT");
  assert.equal(fixture.toggles, before); assert.equal((await m.recordingStatus("fixture")).file, started.file);
  fixture.active = false; await m.stopRecording("fixture", { discard: true });
});

test("cancellation after a delivered stop never toggles the recorder back on", async () => {
  await m.startRecording("fixture"); fixture.controller = new AbortController(); fixture.toggleCancel = true;
  await assert.rejects(m.stopRecording("fixture", {}, fixture.controller.signal));
  const before = fixture.toggles;
  fixture.toggleCancel = false; fixture.mode = "ok";
  const saved = await m.stopRecording("fixture");
  assert.equal(saved.bytes, fixture.video.length); assert.equal(saved.seconds, 2.15); assert.equal(fixture.toggles, before); assert.equal(fixture.active, false);
});

test("a valid video without an HDC completion receipt retains its session for explicit recovery", async () => {
  const started = await m.startRecording("fixture");
  try {
    fixture.receipt = "[Fail] transfer failed";
    await assert.rejects(m.stopRecording("fixture"), error => error.code === "UI_RECORD_FAILED" && /transfer/.test(error.message));
    assert.equal((await m.recordingStatus("fixture")).file, started.file);
  } finally { delete fixture.receipt; }
  const before = fixture.toggles;
  assert.equal((await m.stopRecording("fixture")).bytes, fixture.video.length);
  assert.equal(fixture.toggles, before);
});

test("zero-byte and unfinished videos retain the session and never become artifacts", async () => {
  const video = fixture.video;
  for (const bad of [Buffer.alloc(0), box("ftyp", "isom")]) {
    const started = await m.startRecording("fixture"); fixture.video = bad;
    await assert.rejects(m.stopRecording("fixture"), (e) => e.code === "UI_RECORD_FAILED");
    assert.equal((await m.recordingStatus("fixture")).file, started.file);
    await m.stopRecording("fixture", { discard: true });
  }
  fixture.video = video;
});


test("accepted start without an ACTIVE service is a failure with a retained receipt", async () => {
  fixture.noStart = true; const before = fixture.toggles;
  await assert.rejects(m.startRecording("fixture"), (e) => e.code === "UI_RECORD_FAILED" && /no recorder service/.test(e.message));
  assert.equal(fixture.toggles, before + 1); assert.equal((await m.recordingStatus("fixture")).status, "idle");
  assert.ok((await m.recordingStatus("fixture")).file);
  await assert.rejects(m.startRecording("fixture"), (e) => e.code === "CONFLICT");
  fixture.noStart = false; await m.stopRecording("fixture", { discard: true });
});


test("export and staging cleanup failures are both reported without losing the receipt", async () => {
  const started = await m.startRecording("fixture"); fixture.mode = "source"; fixture.cleanupFail = true;
  await assert.rejects(m.stopRecording("fixture"), (e) => e.code === "UI_RECORD_FAILED" && /open source/.test(e.details.export.message) && /staging/.test(e.details.cleanup.message));
  assert.equal((await m.recordingStatus("fixture")).file, started.file);
  fixture.cleanupFail = false; fixture.mode = "ok"; await m.stopRecording("fixture", { discard: true });
});


test("offline archive preserves exact legacy receipt, restore is atomic and never calls the SDK", async () => {
  const raw = JSON.stringify({ name: "old.mp4", started: 1, extra: { preserved: true } });
  await m.kvSet("screenrecord:offline:5555", raw);
  const before = fixture.cli.length, toggles = fixture.toggles;
  await assert.rejects(m.archiveRecording("offline:5555", "changed.mp4"), (e) => e.code === "CONFLICT");
  const archived = await m.archiveRecording("offline:5555", "old.mp4", "old instance");
  assert.equal(archived.raw, raw);
  assert.equal(await m.kvGet("screenrecord:offline:5555"), undefined);
  assert.equal((await m.recordingReceipts("offline:5555")).archived[0].raw, raw);
  await m.kvSet("screenrecord:offline:5555", JSON.stringify({ name: "new.mp4", started: 2 }));
  await assert.rejects(m.restoreRecording(archived.receipt_id), (e) => e.code === "CONFLICT");
  const newer = await m.archiveRecording("offline:5555", "new.mp4");
  await m.restoreRecording(archived.receipt_id);
  assert.equal(await m.kvGet("screenrecord:offline:5555"), raw);
  await m.archiveRecording("offline:5555", "old.mp4");
  assert.ok(newer.receipt_id);
  assert.equal(fixture.cli.length, before); assert.equal(fixture.toggles, toggles);
});

test("an unreadable emulator identity never starts recording as a physical device", async () => {
  const toggles = fixture.toggles;
  fixture.emulatorName = 'Get parameter "ohos.qemu.hvd.name" fail! errNum is:1003!';
  try {
    await assert.rejects(m.startRecording("fixture"), { code: "PROCESS_FAILED" });
    assert.equal(fixture.toggles, toggles);
  } finally { delete fixture.emulatorName; }
});

test("reused emulator port and same-name recreated UUID cannot stop another identity", async () => {
  fixture.emulatorName = "owned"; fixture.identityUuid = "uuid-one";
  const started = await m.startRecording("127.0.0.1:12345"), before = fixture.toggles;
  fixture.identityUuid = "uuid-two";
  assert.equal((await m.recordingStatus("127.0.0.1:12345")).status, "identity_mismatch");
  await assert.rejects(m.stopRecording("127.0.0.1:12345", { discard: true }), (e) => e.code === "CONFLICT");
  assert.equal(fixture.toggles, before);
  const archived = await m.archiveRecording("127.0.0.1:12345", started.file);
  assert.equal(archived.receipt.identity.id, "uuid-one");
  fixture.active = false;
  const newer = await m.startRecording("127.0.0.1:12345");
  assert.notEqual(newer.file, started.file);
  await m.stopRecording("127.0.0.1:12345", { discard: true });
  fixture.emulatorName = undefined;
});

function agentDevice(t, { probe = "aarch64 1", sent = "FileTransfer finish", ready = "AGENT_READY", closed = "AGENT_CLOSED", forward = "Forwardport result:OK", delayedRemoval = false, disconnectAt, onIdle } = {}) {
  const events = [], peers = new Set();
  const reply = stdout => ({ code: 0, stdout, stderr: "" });
  let extension;
  fixture.agent = {
    async hdc(args) {
      if (args[2] === "file") {
        events.push("send");
        extension = path.basename(args.at(-1));
        assert.match(extension, /^deveco-agent-[0-9a-f]{16}\.so$/);
        return reply(sent);
      }
      assert.equal(args[2], "fport");
      if (args[3] === "rm") {
        events.push("remove forward");
        if (delayedRemoval) { await Promise.resolve(); events.push("forward removed"); }
        return reply("Remove forward ruler success, ruler:" + args.slice(4).join(" "));
      }
      events.push("forward");
      if (!forward) return reply("");
      await serveAgent(t, (socket, { params }) => {
        peers.add(socket);
        events.push(params.api);
        if (params.api === disconnectAt) return socket.destroy();
        if (params.api === "Driver.waitForIdle") return onIdle(socket, params);
        socket.write(JSON.stringify({ result: params.api === "Driver.create" ? "Driver#1" : true }));
      }, Number(args[3].slice(4)));
      return reply(forward);
    },
    shell([cmd, flag, file], signal) {
      if (cmd.includes("uitest dumpLayout")) {
        const click = cmd.includes("uitest uiInput click");
        if (click) events.push("tap");
        const text = events.includes("Driver.waitForIdle") || events.includes("tap") ? "ready" : "loading";
        events.push("layout");
        const tree = JSON.stringify({ attributes: { text, type: "Text", bounds: "[0,0][200,60]" } });
        return reply(`${click ? "INPUT_DONE\n" : ""}LAYOUT_BYTES ${tree.length}\n${gzipSync(tree).toString("base64")}\nLAYOUT_DONE`);
      }
      if (cmd.includes("uname -m")) { events.push("probe"); return reply(probe); }
      if (cmd.startsWith("uitest start-daemon")) {
        events.push("start");
        assert.ok(cmd.includes("--extension-name " + extension));
        assert.ok(cmd.includes("rm -f /data/local/tmp/" + extension + " || exit"));
        assert.ok(cmd.indexOf("rm -f") > cmd.indexOf("until ") && cmd.indexOf("rm -f") < cmd.indexOf("echo AGENT_READY"));
        return reply(ready);
      }
      assert.equal(signal, undefined);
      if (cmd === "rm") {
        events.push("remove file");
        assert.equal(flag, "-f");
        assert.equal(file, "/data/local/tmp/" + extension);
        return reply("");
      }
      events.push("stop");
      assert.ok(cmd.includes("--extension-name " + extension));
      assert.doesNotMatch(cmd, /killall/);
      assert.match(cmd, /ps -p "\$pid".*kill -9 "\$pid"/);
      return reply(closed);
    },
  };
  t.after(() => { delete fixture.agent; });
  return { events, peers };
}

const move = signal => m.withAgent("test", signal, async (call, driver) => {
  assert.equal(await call("Driver.mouseMoveTo", driver, [{ x: 12, y: 34 }]), true);
});

test("a batch creates no idle agent and reuses one connection across separate action deadlines", async t => {
  const { events, peers } = agentDevice(t, { delayedRemoval: true });
  await m.withAgentSession("test", async () => {});
  assert.deepEqual(events, []);
  await m.withAgentSession("test", async () => {
    const first = new AbortController();
    await move(first.signal);
    first.abort();
    await move();
  });
  assert.equal(peers.size, 1);
  assert.deepEqual(events, ["probe", "forward", "send", "start", "Driver.create", "Driver.mouseMoveTo",
    "Driver.mouseMoveTo", "remove forward", "stop", "forward removed"]);
});

test("newly visible batch goals use the action frame without extra layout requests", async t => {
  const tap = { op: "click", x: 10, y: 10 }, selector = { text: "ready" };
  for (const steps of [[tap], [tap, { op: "wait", selector }]]) {
    const { events } = agentDevice(t);
    const result = await m.runBatch("test", steps, { assert: { visible: selector } }, new AbortController().signal);
    assert.equal(result.assert.passed, true);
    assert.deepEqual(events, ["layout", "tap", "layout"]);
  }
  const { events } = agentDevice(t);
  const unchanged = await m.runBatch("test", [tap], { assert: { visible: { type: "Text" } } }, new AbortController().signal);
  assert.equal(unchanged.passed, true);
  assert.ok(events.filter(event => event === "layout").length > 2, "a pre-existing selector does not signal arrival");
});

test("an explicit idle wait shares the gesture driver, then queries a fresh frame once", async t => {
  const { events, peers } = agentDevice(t, { onIdle(socket, request) {
    assert.equal(request.this, "Driver#1");
    const [idle, remaining] = request.args;
    assert.equal(idle, 120);
    assert.ok(Number.isInteger(remaining) && remaining >= idle && remaining <= 2000);
    socket.write('{"result":true}');
  } });
  const step = m.batchStepSchema.parse({ op: "wait", idle_ms: 120, timeout_ms: 2000 });
  const selector = { text: "ready" };
  await m.withAgentSession("test", async session => {
    await move();
    const result = await m.runBatch("test", [step], { assert: { visible: selector }, selectors: [selector] }, new AbortController().signal);
    assert.equal(result.passed, true);
    assert.equal(result.results[0].count, 1);
    assert.equal(session.completed, 1, "waiting does not add an injected action");
  });
  assert.equal(peers.size, 1);
  assert.deepEqual(events.slice(4), ["Driver.create", "Driver.mouseMoveTo", "layout", "Driver.waitForIdle", "layout", "remove forward", "stop"]);
});

test("idle waits reject conflicting modes before a device read and report false or malformed replies without retry", async t => {
  const signal = new AbortController().signal;
  const step = { op: "wait", idle_ms: 100 };
  for (const extra of [{ ms: 0 }, { selector: { text: "x" } }, { timeout_ms: 100 }, { timeout_ms: 30001 }, { idle_ms: 0 }])
    await assert.rejects(m.runBatch("test", [{ ...step, ...extra }], {}, signal), { code: "INVALID_INPUT" });
  assert.throws(() => m.stepAction({ op: "scroll", direction: "up", idle_ms: 3 }), { code: "INVALID_INPUT" });
  await assert.rejects(m.prepareRecording("saving", [step], true), { code: "INVALID_INPUT" });
  await m.recordFlow(work, "recording", "idle-demo", "demo", { bundleName: "app.test", ability: "Main", module: "entry" });
  await assert.rejects(m.prepareRecording("recording", [step], false), { code: "INVALID_INPUT" });
  for (const [result, code] of [[false, "TIMEOUT"], ["true", "UI_AGENT_FAILED"]]) {
    const { events } = agentDevice(t, { onIdle(socket) { socket.write(JSON.stringify({ result })); } });
    const failure = await m.runBatch("test", [step, { op: "click", x: 1, y: 1 }], {}, signal);
    assert.equal(failure.error.code, code);
    assert.equal(failure.failed_step, 0);
    assert.deepEqual(failure.executed, []);
    assert.deepEqual(events, ["layout", "probe", "forward", "send", "start", "Driver.create", "Driver.waitForIdle", "remove forward", "stop"]);
  }
});

test("an interrupted native idle wait releases its resources without reissuing a request", async t => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const { events } = agentDevice(t, { onIdle() { if (cancel) controller.abort(); } });
    await assert.rejects(m.waitForIdle("test", 50, cancel ? 5000 : 500, controller.signal),
      cancel ? { name: "AbortError" } : { code: "TIMEOUT" });
    assert.deepEqual(events.slice(4), ["Driver.create", "Driver.waitForIdle", "remove forward", "stop"]);
  }
});

test("gesture cleanup disconnect retains the confirmed action and its observation error", async t => {
  const { events } = agentDevice(t, { disconnectAt: "BackendObjectsCleaner" });
  await assert.rejects(m.withGestureAgent("test", "pinch", async (call, driver, refs, mark) => {
    refs.push("PointerMatrix#1");
    await call("Driver.injectMultiPointerAction", driver, ["PointerMatrix#1", 600]);
    mark();
  }), error => {
    assert.equal(error.code, "UI_OBSERVATION_FAILED");
    assert.equal(error.retryable, false);
    assert.equal(error.details.action_completed, true);
    assert.equal(error.details.performed, "pinch");
    assert.equal(error.details.observation_error.code, "UI_AGENT_CONNECTION");
    return true;
  });
  assert.deepEqual(events.slice(4), ["Driver.create", "Driver.injectMultiPointerAction", "BackendObjectsCleaner", "remove forward", "stop"]);
});

test("a failed teardown reports completed work and preserves a failed batch without replay", async t => {
  for (const passed of [true, false]) {
    const { events } = agentDevice(t, { closed: "[Fail]" });
    await assert.rejects(m.withAgentSession("test", async () => {
      await move();
      return passed ? { passed } : { passed, failed_step: 1,
        error: { code: "UI_NOT_FOUND", message: "Missing target", details: { selector: { key: "Missing" } } } };
    }), error => {
      assert.equal(error.code, "DEVICE_CLEANUP_FAILED");
      assert.equal(error.details.completed, 1);
      if (passed) assert.equal(error.details.action_completed, true);
      else {
        assert.equal(error.details.action_completed, undefined);
        assert.equal(error.details.original.code, "UI_NOT_FOUND");
        assert.equal(error.details.original.details.failed_step, 1);
        assert.equal(error.details.original.details.selector.key, "Missing");
      }
      return true;
    });
    assert.equal(events.filter(e => e === "Driver.mouseMoveTo").length, 1);
    assert.deepEqual(events.slice(-2), ["remove forward", "stop"]);
  }
});

test("forward failure prevents upload and startup", async t => {
  const { events } = agentDevice(t, { forward: "" });
  await assert.rejects(move(), { code: "UI_AGENT_CONNECTION" });
  assert.deepEqual(events, ["probe", "forward"]);
});

test("a pre-existing UITest service never receives a stop or file removal", async t => {
  const { events } = agentDevice(t, { probe: "aarch64 0" });
  await move();
  assert.deepEqual(events, ["probe", "forward", "Driver.create", "Driver.mouseMoveTo", "BackendObjectsCleaner", "remove forward"]);
});

test("unknown transport, failed upload and startup stop before any action or transport switch", async t => {
  let state = agentDevice(t, { probe: "aarch64 2" });
  await assert.rejects(move(), { code: "UI_AGENT_START" });
  assert.deepEqual(state.events, ["probe"]);
  state = agentDevice(t, { sent: "[Fail]" });
  await assert.rejects(move(), { code: "UI_AGENT_START" });
  assert.deepEqual(state.events, ["probe", "forward", "send", "remove forward", "remove file"]);
  state = agentDevice(t, { ready: "[Fail]", closed: "Permission denied" });
  await assert.rejects(move(), e => e.code === "DEVICE_CLEANUP_FAILED" && e.details.original.code === "UI_AGENT_START");
  assert.deepEqual(state.events, ["probe", "forward", "send", "start", "remove forward", "stop", "remove file"]);
});

test("borrowed driver cleanup failure still removes the forward and preserves the action", async t => {
  const { events } = agentDevice(t, { probe: "aarch64 0", disconnectAt: "BackendObjectsCleaner" });
  await assert.rejects(move(), e => e.code === "DEVICE_CLEANUP_FAILED" && e.details.action_completed &&
    e.details.cleanup.code === "UI_AGENT_CONNECTION");
  assert.deepEqual(events, ["probe", "forward", "Driver.create", "Driver.mouseMoveTo", "BackendObjectsCleaner", "remove forward"]);
});
