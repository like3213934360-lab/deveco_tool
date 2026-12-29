import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import vm from "node:vm";
import { once } from "node:events";
import { after, test } from "node:test";
import { serveAgent } from "../support/hypium.mjs";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("ui-agent"), bundle = path.join(work, "agent.mjs");
const { agentRpc, mp4Video, settledRotation, mapPoints, freshFrame, viewerButton, treeSignature, records, videoPacket, MirrorView, verifyVideoStart } = await importFixture(bundle, { stdin: { contents: 'export { agentRpc } from "./src/domains/ui-agent.ts"; export { freshFrame, mapPoints, viewerButton } from "./src/domains/ui-video.ts"; export { videoPacket, records } from "./src/domains/mirror-stream.ts"; export { MirrorView } from "./src/domains/mirror-view.ts"; export { verifyVideoStart } from "./src/domains/mirror-device.ts"; export { settledRotation, treeSignature } from "./src/domains/ui.ts"; export { mp4Video } from "./src/domains/ui-media.ts";', resolveDir: process.cwd() } });
after(() => fs.rmSync(work, { recursive: true, force: true }));
async function connection(t, onRequest) {
  const server = await serveAgent(t, onRequest);
  const socket = net.createConnection({ host: "127.0.0.1", port: server.address().port }); socket.on("error", () => {});
  await once(socket, "connect");
  t.after(() => socket.destroy());
  return socket;
}

test("HOScrcpy identifies only its own loader error and never exports log lines", () => {
  const remote = "/data/local/tmp/deveco-view-123.z.so";
  const ready = { code: 0, truncated: false, stdout: "VIDEO_READY\n", stderr: "" };
  verifyVideoStart(ready, remote);
  const failure = { ...ready, code: 4, stdout: "VIDEO_SOCKET_TIMEOUT\r\n" +
    "123 W C03F07/MUSL-LDSO: Error loading shared library libgrpc.z.so: (needed by " + remote + ")\r\n" };
  assert.throws(() => verifyVideoStart(failure, remote), error => {
    assert.equal(error.code, "UI_VIDEO_START");
    assert.deepEqual(error.details, { stage: "VIDEO_READY", reason: "dependency_unavailable", library: "libgrpc.z.so" });
    assert.doesNotMatch(JSON.stringify(error), /MUSL|deveco-view/);
    return true;
  });
  for (const other of [{ ...failure, stdout: failure.stdout.replace(remote, remote + ".bak") },
    { ...failure, truncated: true }, { ...failure, stdout: failure.stdout.replace("SOCKET_TIMEOUT", "PROBE_FAILED") },
    { ...ready, stderr: "warning" }, { ...ready, code: 1 }, { ...ready, stdout: "" }])
    assert.throws(() => verifyVideoStart(other, remote), e => e.code === "UI_VIDEO_START" &&
      !e.details.library && !JSON.stringify(e).includes(remote));
});

test("viewer text waits for a settled frame, restores only confirmed unsent drafts and never resubmits", () => {
  let socket, now = 0, timer;
  const sent = [], controls = { canvas: { parentElement: { clientWidth: 160, clientHeight: 300 }, style: {},
    classList: { toggle() {} }, getContext: () => ({ drawImage() {} }) } };
  const select = name => controls[name] ??= {};
  const script = fs.readFileSync(new URL("../../resources/mirror/player.js", import.meta.url), "utf8");
  vm.runInNewContext(script, {
    document: { querySelector: select }, window: {}, location: { hash: "", host: "localhost" }, history: { replaceState() {} },
    performance: { now: () => now }, clearTimeout: () => { timer = undefined; }, setTimeout: fn => { timer = fn; },
    ResizeObserver: class { observe() {} }, WebSocket: class {
      static OPEN = 1; readyState = 1;
      constructor() { socket = this; }
      send(raw) { const message = JSON.parse(raw); if (message.event === "act") sent.push(message); }
    },
    EncodedVideoChunk: class { constructor(data) { Object.assign(this, data); } },
    VideoDecoder: class {
      constructor({ output }) { this.output = output; }
      configure() {}
      decode({ timestamp }) { this.output({ timestamp, displayWidth: 160, displayHeight: 300, close() {} }); }
    },
  });
  const frame = seq => {
    const data = new ArrayBuffer(16);
    new DataView(data).setUint32(0, seq);
    new Uint8Array(data)[8] = 7;
    socket.onmessage({ data });
  };
  const state = data => socket.onmessage({ data: JSON.stringify({ owner: "browser", epoch: 1, interactive: true, busy: false, ...data }) });
  const submit = () => select("form").onsubmit({ preventDefault() {} });
  const input = select("input"), button = select("form button"), back = select("#back");
  state({});
  frame(1);
  input.value = "draft";
  submit();
  back.onclick();
  assert.ok(button.disabled && back.disabled);
  now = 80;
  frame(2);
  now = 145;
  timer();
  assert.ok(button.disabled && back.disabled);
  now = 210;
  timer();
  assert.ok(!button.disabled && !back.disabled);
  assert.equal(sent.length, 0);
  submit();
  assert.equal(sent[0].seq, 2);
  assert.equal(sent[0].step.text, "draft");
  assert.equal(input.value, "");
  state({ busy: true });
  state({});
  state({ receipt: { request: 99, action_sent: false } });
  assert.ok(button.disabled);
  assert.equal(input.value, "");
  state({ receipt: { request: 1, action_sent: false } });
  assert.equal(input.value, "draft");
  assert.equal(sent.length, 1);
  submit();
  state({ receipt: { request: 2, action_sent: null } });
  state({ receipt: { request: 2, action_sent: false } });
  assert.equal(input.value, "");
  assert.equal(sent.length, 2);
  state({ min_seq: 2 });
  back.onclick();
  assert.equal(sent.length, 2);
  assert.ok(button.disabled && back.disabled);
  frame(3);
  now += 150;
  timer();
  input.value = "old";
  submit();
  input.value = "new";
  state({ receipt: { request: 3, action_sent: false } });
  assert.equal(input.value, "new");
  submit();
  state({ epoch: 2, receipt: { request: 4, action_sent: false } });
  assert.equal(input.value, "");
  assert.equal(sent.length, 4);
});

test("100 agent replies with fragmented UTF-8 do not leak listeners or timers", async (t) => {
  let calls = 0;
  const socket = await connection(t, (peer) => {
    calls++; const reply = Buffer.from(JSON.stringify({ result: "鸿蒙" }));
    const cut = reply.indexOf(Buffer.from("鸿")) + 1;
    peer.write(reply.subarray(0, cut)); setImmediate(() => peer.write(reply.subarray(cut)));
  });
  const errors = socket.listenerCount("error");
  for (let i = 0; i < 100; i++) {
    assert.equal(await agentRpc(socket, "Driver.mouseClick", "driver", [1, 2]), "鸿蒙");
    assert.equal(socket.listenerCount("error"), errors); assert.equal(socket.listenerCount("close"), 0); assert.equal(socket.listenerCount("data"), 0);
  }
  assert.equal(calls, 100);
});

test("nested results, escaped quotes and braces can straddle TCP chunks", async t => {
  const result = { text: 'A}"\\{', nested: { value: "鸿蒙" } };
  const socket = await connection(t, peer => {
    const reply = JSON.stringify({ result });
    const cut = reply.indexOf("\\") + 1;
    peer.write(reply.slice(0, cut));
    setImmediate(() => {
      peer.write(reply.slice(cut, -1));
      setImmediate(() => peer.write("}"));
    });
  });
  assert.deepEqual(await agentRpc(socket, "Driver.create", "", []), result);
});

test("invalid reply types fail immediately and the limit counts bytes, not UTF-16 code units", async t => {
  for (const reply of ["null", "[]", "{}", '{"pts":1234}', "{invalid}", Buffer.from([123, 34, 255, 34, 58, 49, 125]), JSON.stringify({ result: "鸿".repeat(1400000) })]) {
    const socket = await connection(t, peer => peer.write(reply));
    await assert.rejects(agentRpc(socket, "Driver.create", "", [], undefined, 3000), { code: "UI_AGENT_FAILED", details: { outcome: "unknown" }, retryable: false });
    assert.equal(socket.listenerCount("data"), 0);
  }
});

test("agent disconnect is bounded, carries uncertainty and never replays a sent action", async (t) => {
  let calls = 0;
  const socket = await connection(t, (peer) => { calls++; peer.destroy(); });
  await assert.rejects(agentRpc(socket, "Driver.mouseClick", "driver", [1, 2]), (e) => e.code === "UI_AGENT_CONNECTION" && e.details.outcome === "unknown" && /unknown/.test(e.message));
  assert.equal(calls, 1); assert.equal(socket.listenerCount("data"), 0);
});

test("a sent agent request with no reply expires once and closes the connection", async t => {
  let calls = 0;
  const socket = await connection(t, () => { calls++; });
  await assert.rejects(agentRpc(socket, "Driver.mouseClick", "driver", [1, 2], undefined, 250),
    { code: "UI_AGENT_TIMEOUT", details: { outcome: "unknown" }, retryable: false });
  assert.equal(calls, 1);
  assert.equal(socket.destroyed, true);
  await assert.rejects(agentRpc(socket, "Driver.mouseClick", "driver", [1, 2]), { code: "UI_AGENT_CLOSED", details: undefined });
});

test("agent cancellation closes the socket and removes request listeners", async (t) => {
  let received;
  const sent = new Promise((r) => { received = r; });
  const socket = await connection(t, () => received()); const controller = new AbortController();
  const result = agentRpc(socket, "Driver.mouseClick", "driver", [1, 2], controller.signal);
  await sent; controller.abort(); await assert.rejects(result, { code: "CANCELLED", details: { outcome: "unknown" }, retryable: false });
  assert.equal(socket.destroyed, true); assert.equal(socket.listenerCount("data"), 0);
});

test("recording export validates bounded file reads and rejects unfinished MP4 containers", async () => {
  const box = (name, content) => { const b = Buffer.alloc(8 + content.length); b.writeUInt32BE(b.length); b.write(name, 4); content.copy(b, 8); return b; };
  const pathOnDisk = path.join(work, "container.mp4");
  const media = Buffer.concat([box("ftyp", Buffer.from("isom")), box("mdat", Buffer.from("samples"))]);
  const track = (kind, v, scale, ticks) => {
    const metadata = Buffer.alloc(v ? 36 : 24);
    metadata[0] = v;
    metadata.writeUInt32BE(scale, v ? 20 : 12);
    if (v) metadata.writeBigUInt64BE(BigInt(ticks), 24);
    else metadata.writeUInt32BE(ticks, 16);
    const handler = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from(kind)]));
    return box("trak", box("mdia", Buffer.concat([handler, box("mdhd", metadata)])));
  };
  const movie = (...tracks) => Buffer.concat([media, box("moov", Buffer.concat(tracks))]);
  const valid = movie(box("free", Buffer.alloc(65534 - 40)), track("vide", 0, 1000, 4030), track("soun", 0, 1000, 4310));
  fs.writeFileSync(pathOnDisk, valid);
  assert.equal((await mp4Video(pathOnDisk)).seconds, 4.03, "read a video handler across a 64K boundary, ignoring longer audio");
  const payload = box("free", Buffer.alloc(0));
  payload.writeUInt32BE(128 * 1024 * 1024);
  fs.appendFileSync(pathOnDisk, payload);
  fs.truncateSync(pathOnDisk, valid.length + payload.readUInt32BE());
  assert.equal((await mp4Video(pathOnDisk)).seconds, 4.03);
  fs.writeFileSync(pathOnDisk, movie(track("vide", 1, 90000, 450000)));
  assert.equal((await mp4Video(pathOnDisk)).seconds, 5);
  for (const bad of [Buffer.alloc(0), Buffer.from("[FAIL]"), valid.subarray(0, -1), box("ftyp", Buffer.from("isom")), media,
    movie(track("vide", 0, 0, 100)), movie(track("soun", 1, 100, 200)), movie(Buffer.from("vide")), movie(track("vide", 0, 1, 0xffffffff))]) {
    fs.writeFileSync(pathOnDisk, bad);
    assert.equal(await mp4Video(pathOnDisk), undefined);
  }
});


test("rotation waits for asynchronous state without replaying a setter and remains bounded", async () => {
  const signal = new AbortController().signal; let calls = 0;
  assert.equal(await settledRotation(async () => ++calls < 3 ? 0 : 1, 1, signal), 1);
  assert.equal(calls, 3);
  calls = 0; assert.equal(await settledRotation(async () => { calls++; return 0; }, 1, signal, 20), 0);
  assert.ok(calls <= 3);
  await assert.rejects(settledRotation(async () => '1', 1, signal), { code: 'DEVICE_OUTPUT_INVALID' });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(settledRotation(async () => 1, 1, controller.signal));
});

test("image pixels map to the bound primary screen; invalid and letterbox points are never clamped", () => {
  const image = { width: 320, height: 650 }, screen = { width: 1280, height: 2600 };
  assert.deepEqual(mapPoints({ op: "drag", x: 0, y: 0, x2: 319, y2: 649 }, image, screen),
    { op: "drag", x: 2, y: 2, x2: 1278, y2: 2598 });
  assert.deepEqual(mapPoints({ op: "long_click", x: 325, y: 160 }, { width: 650, height: 320 }, { width: 2600, height: 1280 }),
    { op: "long_click", x: 1302, y: 642 });
  for (const [x, y] of [[-1, 20], [5, -1], [320, 2], [4, 650], [0.5, 0], [1, undefined]]) {
    assert.throws(() => mapPoints({ op: "click", x, y }, image, screen), { code: "INVALID_INPUT" });
  }
});

test("late packets, old frame numbers, clock reversals and expired frames cannot prove an effect", () => {
  const usable = (seq, pts, at) => freshFrame(seq, { pts, at }, 7, 9000, 62000);
  assert.equal(usable(8, 9001, 62000), true);
  for (const args of [[7, 9001, 62000], [8, 8999, 61999], [9, 9000, 62000], [9, 9001, 62001], [10, 9001, 2000]])
    assert.equal(usable(...args), false);
  assert.equal(freshFrame(9, undefined, 7, 9000), false);
});

test("HOScrcpy records reject oversized, truncated, duplicated and corrupt fields even at byte boundaries", () => {
  // Independent minimal ReplyMessage fixture: data (Annex B IDR), len 6, pts 128.
  const data = Buffer.from("1a100a046461746112082a060000000165011a090a036c656e120208061a0a0a037074731203088001", "hex");
  const header = Buffer.from([0, 0, 0, 0, data.length]);
  const result = [];
  const read = records(b => result.push(videoPacket(b)));
  for (const byte of Buffer.concat([header, data, header, data])) read(Buffer.from([byte]));
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], { data: Buffer.from("000000016501", "hex"), pts: 128, type: 5 });
  assert.equal(read.complete(), true);
  read(header); read(data.subarray(0, 3));
  assert.equal(read.complete(), false);
  for (const chunk of [Buffer.from([1, 0, 0, 0, 1]), Buffer.from([0, 0, 64, 0, 1])])
    assert.throws(() => records(() => {})(chunk), { code: "UI_VIDEO_INVALID" });
  for (const body of [Buffer.concat([data, data]), data.subarray(0, -1), Buffer.from([0]), Buffer.from([0xff]),
      Buffer.from(data).fill(2, 0, 1), Buffer.from(data).fill(3, 28, 29)]) {
    assert.throws(() => videoPacket(body), { code: "UI_VIDEO_INVALID" });
  }
});

test("the decoder keeps a bounded decodable group, expires old metadata and drops reordered data", async () => {
  const view = new MirrorView({ state: () => ({ owner: "mcp", epoch: 1, busy: false }) },
    async () => 0, e => assert.fail(e));
  const push = (type, pts, length = 10) => view.push({ type, pts, data: Buffer.alloc(length) });
  try {
    push(7, 1000);
    push(5, 1001);
    assert.ok(view.queueBytes);
    for (let i = 2; i <= 300; i++) push(1, 1000 + i, 24000);
    assert.equal(view.queueBytes, 0);
    assert.equal(view.metadata(1), undefined);
    push(5, 1301);
    assert.ok(view.queueBytes);
    push(1, 1002);
    assert.equal(view.latest, 301);
    assert.equal(view.stats.stale_packets, 1);
    assert.equal(view.queueBytes, 0);
    assert.throws(() => push(5, 1400, 2 * 1024 * 1024), { code: "UI_VIDEO_INVALID" });
  } finally { await view.close(); }
});

test("only an unambiguous button on an unchanged page can become a browser selector", () => {
  const root = { i: 0, bundle: "demo", window: "primary", type: "root", focused: true, visible: true };
  const button = { ...root, i: 1, focused: false, clickable: true, type: "Button", key: "go", text: "Go",
    rect: { x1: 12, y1: 8, x2: 100, y2: 36 } };
  const nodes = [root, button], previous = treeSignature(nodes);
  const tap = { op: "click", x: 23, y: 29 };
  assert.deepEqual(viewerButton(tap, nodes, previous), { op: "click",
    selector: { type: "Button", key: "go", bundle: "demo", state: "actionable" } });
  assert.equal(viewerButton(tap, nodes), undefined);
  assert.equal(viewerButton({ ...tap, op: "drag" }, nodes, previous), undefined);
  assert.equal(viewerButton({ ...tap, x: 100 }, nodes, previous), undefined);
  assert.equal(viewerButton(tap, [root, { ...button, text: "Changed" }], previous), undefined);
  for (const overrides of [{ key: "" }, { type: "Image" }, { covered_by: { extent: "center" } }, { enabled: false },
    { bundle: "other" }, { window: "modal" }]) {
    const page = [root, { ...button, ...overrides }];
    assert.equal(viewerButton(tap, page, treeSignature(page)), undefined);
  }
  for (const overlay of [{ ...button, key: "second" }, { ...button, rect: null }, { type: "Dialog" }]) {
    const page = [...nodes, overlay];
    assert.equal(viewerButton(tap, page, treeSignature(page)), undefined);
  }
});
