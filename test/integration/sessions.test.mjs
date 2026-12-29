import assert from "node:assert/strict";
import fs from "node:fs";
import { EventEmitter, once, on } from "node:events";
import { createServer } from "node:http2";
import { WebSocket } from "ws";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("deveco-sessions-"), bundle = path.join(work, "sessions.mjs");
const { MirrorView, ToolError, VideoStream, SessionPool, PreviewSessions, closeAllSessions, operationResources, projectResource } = await importFixture(bundle, { stdin: {
  contents: 'export { ToolError } from "./src/core/errors.ts"; export { MirrorView } from "./src/domains/mirror-view.ts"; export { VideoStream } from "./src/domains/mirror-stream.ts"; export * from "./src/core/sessions.ts"; export * from "./src/domains/preview-session.ts"; export { operationResources, projectResource } from "./src/core/operations.ts";',
  resolveDir: process.cwd(),
} });
const { LiveVideo } = await importFixture(path.join(work, "video.mjs"), {
  stdin: { contents: 'export { LiveVideo } from "./src/domains/ui-video.ts";', resolveDir: process.cwd() },
  plugins: [{ name: "display", setup(build) {
    build.onResolve({ filter: /\/device\.js$/ }, ({ importer }) =>
      path.basename(importer) === "ui-video.ts" ? { path: "geometry", namespace: "display" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "display" }, () => ({
      contents: "export const readDisplays = async () => [{id:0,width:360,height:720,rotation:0,screen_id:1}]",
    }));
    build.onResolve({ filter: /\/ui\.js$/ }, ({ importer }) =>
      path.basename(importer) === "ui-video.ts" ? { path: "controls", namespace: "viewer" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "viewer" }, () => ({
      contents: 'export * from "./src/domains/ui.ts"; export const dumpTree = (target, signal) => target.read(signal);',
      resolveDir: process.cwd(),
    }));
  } }],
});

after(() => fs.rmSync(work, { recursive: true, force: true }));

test("overlapping keyframe requests retain their own replies when HTTP/2 trailers arrive out of order", async t => {
  const server = createServer(), reply = value => Buffer.of(0, 0, 0, 0, 2, 8, value);
  let first;
  server.on("stream", (stream, headers) => {
    stream.resume();
    stream.once("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
    if (headers[":path"].endsWith("/onEnd")) return stream.end(Buffer.alloc(5));
    if (!first) first = stream;
    else first.write(reply(17), () => stream.end(reply(23)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const video = new VideoStream(server.address().port, assert.fail);
  t.after(async () => { try { await video.close(); } finally { server.close(); } });
  // Hold the first stream open until the second reply has been consumed.
  const a = video.requestKey(), b = video.requestKey().finally(() => first?.end());
  assert.deepEqual(await Promise.all([a, b]), [17, 23]);
});

test("a moving video frame is read-only, invalidates earlier input and still requires device geometry and fresh pixels", async () => {
  const signal = AbortSignal.timeout(5000), claim = { target: "phone", run: fn => fn(), verify: async () => 2000 };
  const picture = { seq: 4, width: 180, height: 360, image: "AAAA" };
  const view = { drawn: 4, latest: 4, metadata: seq => ({ pts: seq * 400, at: Date.now() - 200 }), capture: async () => picture };
  const video = Object.assign(Object.create(LiveVideo.prototype), { claim, view });
  const observe = options => video.observe(options, 3, signal, { nodes: [], timeout: 600, minSeq: 2, after: 1000, actionSent: true });
  const first = await observe({});
  assert.ok(video.requireFrame(first.frame.frame_id, 3));
  assert.match(first.frame.gesture, /act smart=frame.*session_id.*frame_id/);
  let exports = 0;
  view.capture = async () => {
    const candidate = { ...picture };
    if (++exports === 1) view.drawn = view.latest = ++picture.seq;
    return candidate;
  };
  const stable = await observe({});
  assert.equal(exports, 2);
  assert.equal(stable.frame.seq, 5);
  assert.throws(() => video.requireFrame(first.frame.frame_id, 3),
    e => e.code === "UI_FRAME_STALE" && e.details.reason === "invalid_id" && !("observed_seq" in e.details));
  assert.throws(() => video.requireFrame(stable.frame.frame_id, 4),
    e => e.details.reason === "control_changed" && !("latest_seq" in e.details));
  view.drawn--;
  assert.throws(() => video.requireFrame(stable.frame.frame_id, 3),
    e => e.details.reason === "picture_changed" && e.details.drawn_seq === 4 && e.details.latest_seq === 5);
  view.drawn++;
  assert.ok(video.requireFrame(stable.frame.frame_id, 3));
  picture.seq = 4;
  await assert.rejects(observe({}), { code: "UI_FRAME_STALE" });
  assert.equal(exports, 3, "an unrelated export mismatch must fail directly");
  picture.seq = 5;
  view.latest++;
  assert.throws(() => video.requireFrame(stable.frame.frame_id, 3),
    e => e.code === "UI_FRAME_STALE" && e.details.reason === "picture_changed" && e.details.action_sent === false &&
      e.details.observed_seq === 5 && e.details.drawn_seq === 5 && e.details.latest_seq === 6 &&
      e.details.binding_age_ms >= 0 && /ui find.*session_id/.test(e.hint));
  await assert.rejects(observe({}), e => e.code === "UI_FRAME_UNAVAILABLE" && e.details.phase === "settle" && e.details.action_sent);
  const moving = await observe({ frame_mode: "latest" });
  assert.ok(moving.frame.read_only && moving.frame.after_dispatch);
  assert.equal(moving.frame.frame_id, undefined);
  assert.equal(moving.frame.gesture, undefined);
  assert.equal(video.binding, undefined);
  assert.throws(() => video.requireFrame(first.frame.frame_id, 3), { code: "UI_FRAME_STALE" });
  await assert.rejects(observe({ frame_mode: "latest", refs: true }), { code: "INVALID_INPUT" });
  picture.seq = 2;
  await assert.rejects(observe({ frame_mode: "latest" }), { code: "UI_FRAME_STALE" });
  Object.assign(picture, { seq: 4, width: 360, height: 180 });
  await assert.rejects(observe({ frame_mode: "latest" }), { code: "UI_FRAME_STALE" });
  video.failure = Object.assign(new Error("decoder stopped"), { code: "UI_VIDEO_LOST" });
  await assert.rejects(observe({ frame_mode: "latest" }), { code: "UI_VIDEO_LOST" });
});

test("a stale gesture can return a single, new observation only for the same live foreground", async () => {
  const root = { i: 0, text: "start", key: "go", type: "Button", clickable: true, bundle: "demo", window: "one",
    enabled: true, visible: true, focused: true, rect: { x1: 10, y1: 20, x2: 50, y2: 80 } };
  const signal = AbortSignal.timeout(5000), step = { op: "click", x: 20, y: 30 };
  function setup(node = root) {
    const target = { read: async () => [node] };
    const claim = { target, run: fn => fn(), verify: async () => 2000 };
    const frame = { seq: 5, width: 180, height: 360, image: "AAAA" };
    const view = { drawn: 5, latest: 5, metadata: seq => ({ pts: seq * 400, at: Date.now() - 120 }), capture: async () => ({ ...frame }) };
    const video = Object.assign(Object.create(LiveVideo.prototype), { claim, view });
    const issue = async () => {
      const { frame: old } = await video.observe({}, 3, signal, { nodes: [node], timeout: 500 });
      view.drawn = view.latest = ++frame.seq;
      return old.frame_id;
    };
    const refresh = (id, epoch = 3, s = signal, gesture = step) => video.changedPicture(id, epoch, s, 1000, 1, gesture);
    return { video, target, frame, view, issue, refresh };
  }

  const { issue, refresh, video, view } = setup();
  const id = await issue();
  assert.throws(() => video.requireFrame(id, 3), e => e.code === "UI_FRAME_STALE" &&
    e.details.action_sent === false && e.details.reason === "picture_changed" && e.details.observed_seq === 5 && e.details.latest_seq === 6);
  assert.equal(await refresh("unknown"), undefined);
  assert.equal(await refresh(id, 4), undefined);
  await assert.rejects(refresh(id, 3, signal, { ...step, x: 180 }), { code: "INVALID_INPUT" });
  const replacement = await refresh(id);
  assert.notEqual(replacement.frame.frame_id, id);
  assert.equal(replacement.frame.seq, 6);
  assert.equal(replacement._image.data, "AAAA");
  assert.equal(replacement.frame.after_dispatch, undefined);
  assert.equal(await refresh(id), undefined);
  assert.ok(video.requireFrame(replacement.frame.frame_id, 3));
  const expired = await issue();
  video.binding.issued -= 60000;
  assert.equal(await refresh(expired), undefined);
  const dropped = await issue();
  view.metadata = () => undefined;
  assert.equal(await refresh(dropped), undefined);
  video.binding = undefined;
  assert.equal(await refresh(dropped), undefined);

  for (const update of [{ text: "another" }, { bundle: "other" }, { window: "two" }, { focused: false }]) {
    const other = setup();
    const prior = await other.issue();
    other.target.read = async () => [{ ...root, ...update }];
    await assert.rejects(other.refresh(prior), { code: "UI_FRAME_STALE" });
    assert.equal(other.video.binding, undefined);
  }
  const prompt = setup({ ...root, bundle: "com.ohos.permissionmanager" });
  await assert.rejects(prompt.refresh(await prompt.issue()), { code: "UI_FRAME_STALE" });
  for (const changeAt of ["read", "capture"]) {
    const race = setup();
    const old = await race.issue();
    const change = () => { race.view.latest = race.view.drawn = ++race.frame.seq; };
    if (changeAt === "read") race.target.read = async () => { change(); return [root]; };
    else race.view.capture = async () => { change(); return { ...race.frame }; };
    await assert.rejects(race.refresh(old), { code: "UI_FRAME_STALE" });
    assert.equal(race.video.binding, undefined);
  }
  const stuck = setup(), stale = await stuck.issue(), controller = new AbortController();
  const late = Promise.withResolvers();
  stuck.view.capture = () => {
    queueMicrotask(() => controller.abort());
    return late.promise;
  };
  await assert.rejects(stuck.refresh(stale, 3, controller.signal), { name: "AbortError" });
  late.resolve(stuck.frame);
  await late.promise;
  assert.equal(stuck.video.binding, undefined);
});

test("a first viewer tap survives a redraw only for a stable, verified button on the sampled frame", async () => {
  const signal = AbortSignal.timeout(5000), meta = { pts: 1600, at: Date.now() };
  const root = { i: 0, bundle: "demo", window: "primary", type: "root", focused: true, visible: true };
  const button = { ...root, i: 1, focused: false, clickable: true, type: "Button", key: "go", text: "Go",
    rect: { x1: 12, y1: 8, x2: 100, y2: 36 } };
  const view = { drawn: 4, latest: 4, dimensions: { width: 180, height: 360 }, metadata: () => meta };
  const target = { read: async () => [root, button] };
  const claim = { target, run: fn => fn(), verify: async () => 2000 };
  const video = Object.assign(Object.create(LiveVideo.prototype), { claim, view });
  const baseline = await video.viewerBaseline(signal);
  assert.equal(baseline.seq, 4);
  video.binding = { ...baseline, id: "discard-on-transfer", epoch: 3 };
  assert.equal(video.viewerEvidence(2), undefined);
  const evidence = video.viewerEvidence(3);
  assert.deepEqual(evidence, baseline);
  video.binding = undefined;
  target.read = assert.fail;
  assert.equal(await video.viewerBaseline(signal, evidence), evidence, "no redundant dump for the same image");
  assert.throws(() => video.requireFrame("discard-on-transfer", 4), { code: "UI_FRAME_STALE" });
  view.latest = view.drawn = 5;
  target.read = async () => [root, { ...button, text: "Different" }];
  const changed = await video.viewerBaseline(signal, evidence);
  assert.equal(changed.seq, 5);
  assert.notEqual(changed.signature, evidence.signature);
  const bind = (page, step = { op: "click", x: 12, y: 10 }) => {
    view.latest = view.drawn = 4;
    return video.bindViewer(4, 1, signal, 2, 0, step, page);
  };
  const redraw = nodes => async () => { view.latest = view.drawn = 5; return nodes; };
  target.read = redraw([root, button]);
  const named = await bind(baseline);
  assert.equal(named.id, undefined);
  assert.deepEqual(named.step, { op: "click", selector: { key: "go", bundle: "demo", type: "Button", state: "actionable" } });
  const stale = e => e.code === "UI_FRAME_STALE" && e.details.action_sent === false;
  assert.equal(await video.verifyInput(signal, 1, undefined, 4), 2000);
  await assert.rejects(bind(undefined), stale);
  await assert.rejects(bind({ ...baseline, seq: 3 }), stale);
  await assert.rejects(bind(baseline, { op: "long_click", x: 12, y: 10 }), stale);
  for (const change of [{ text: "Other" }, { window: "popup" }, { rect: { ...button.rect, x1: 16 } },
    { type: "Image", key: "" }, { covered_by: { extent: "center" } }]) {
    target.read = redraw([root, { ...button, ...change }]);
    await assert.rejects(bind(baseline), stale);
  }
  view.latest = view.drawn = 4;
  assert.equal(await video.viewerBaseline(signal), undefined, "redraw during takeover cannot seed a signature");
  target.read = async () => { view.metadata = () => undefined; return [root, button]; };
  await assert.rejects(bind(baseline), stale, "decoder lost its reference during the tree read");
  view.metadata = () => meta;
  claim.verify = async () => { view.metadata = () => undefined; return 2100; };
  await assert.rejects(video.verifyInput(signal, 1, undefined, 4), stale,
    "a named button cannot authorize input across decoder loss during the final device check");
});

test("viewer keyboard may wait for its own decoder frame but cannot bind a replacement or old frame", async () => {
  let reads = 0;
  const signal = AbortSignal.timeout(2000);
  const view = { drawn: 3, latest: 4, dimensions: { width: 180, height: 360 }, metadata: () => ({ pts: 1900, at: Date.now() }) };
  const claim = { target: { read: () => { reads++; return []; } }, run: fn => fn(), verify: async () => 2000 };
  const video = Object.assign(Object.create(LiveVideo.prototype), { claim, view });
  const bind = (step, min = 0) => video.bindViewer(4, 1, signal, 2, min, step);
  const type = { op: "type", text: "example" };
  const stale = e => e.code === "UI_FRAME_STALE" && e.details.action_sent === false;
  setImmediate(() => { view.drawn = 4; });
  assert.equal((await bind(type)).step, type);
  await assert.rejects(bind(type, 4), stale);
  view.drawn = 3;
  setImmediate(() => { view.latest = view.drawn = 5; });
  await assert.rejects(bind({ op: "key", key: "back" }), stale);
  await assert.rejects(bind(type), stale);
  assert.equal(reads, 1);
});

test("concurrent callers share creation and a busy pool has a hard resource bound", async () => {
  const pool = new SessionPool(1), resources = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const create = async () => {
    const resource = { closed: false, close() { this.closed = true; } };
    resources.push(resource); return resource;
  };
  const uses = Array.from({ length: 8 }, () => pool.use("same", create, async (value) => { await gate; return value; }));
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resources.length, 1, "one language-server process per key");
    assert.equal(pool.snapshot().active, 1);
    assert.equal(await pool.releaseIdle(), 0);
    await assert.rejects(pool.use("other", create, async () => {}), { code: "RESOURCE_BUSY" });
    assert.equal(resources.length, 1);
  } finally { release(); await Promise.allSettled(uses); await pool.closeAll(); }
  assert.ok(resources.every((r) => r.closed), "no superseded process leaks");
});

test("failed creation cannot evict a replacement, and idle eviction closes before replacement starts", async () => {
  const pool = new SessionPool(1), events = [];
  try {
    await assert.rejects(pool.use("bad", async () => { throw new Error("startup failed"); }, async () => {}), /startup failed/);
    await pool.use("one", async () => ({ async close() { await new Promise((r) => setTimeout(r, 20)); events.push("closed"); } }), async () => {});
    await pool.use("two", async () => { events.push("created"); return { close() {} }; }, async () => {});
    assert.deepEqual(events, ["closed", "created"]);
    assert.ok(pool.snapshot().idle_remaining_ms[0] > 0);
    assert.equal(await pool.releaseIdle(), 1);
    assert.equal(pool.snapshot().idle, 0);
  } finally { await pool.closeAll(); }
});

test("cleanup failure prevents replacement and is reported to the caller", async () => {
  const pool = new SessionPool(1);
  await pool.use("one", async () => ({ close() { throw new Error("cleanup failed"); } }), async () => {});
  let created = false;
  await assert.rejects(pool.use("two", async () => { created = true; return { close() {} }; }, async () => {}), /cleanup failed/);
  assert.equal(created, false);
  assert.equal(pool.has("one"), true, "an unclosed resource still occupies capacity");
  await assert.rejects(pool.closeAll(), /cleanup failed/);
});

test("shutdown waits for an already retiring resource even when a different cleanup fails", async () => {
  const pool = new SessionPool(2), started = Promise.withResolvers(), release = Promise.withResolvers();
  let fail = true;
  await pool.use("slow", async () => ({ async close() { started.resolve(undefined); await release.promise; } }), async () => {});
  await pool.use("fails", async () => ({ close() { if (fail) throw new Error("cleanup failed"); } }), async () => {});
  const retiring = pool.close("slow");
  await started.promise;
  let returned = false;
  const shutdown = assert.rejects(pool.closeAll(), /cleanup failed/).then(() => { returned = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(returned, false, "report all cleanup outcomes after every outstanding close settles");
  } finally {
    fail = false; release.resolve(undefined);
    await Promise.all([retiring, shutdown]);
    await pool.closeAll();
  }
});

test("shutdown also closes a same-key replacement queued during retirement", async () => {
  const pool = new SessionPool(1), release = Promise.withResolvers(), events = [];
  await pool.use("same", async () => ({ close: () => release.promise }), async () => {});
  const retiring = pool.close("same");
  const next = pool.use("same", async () => {
    events.push("created");
    return { close() { events.push("closed"); } };
  }, async () => {});
  const shutdown = pool.closeAll();
  try {
    assert.deepEqual(events, []);
    release.resolve(undefined);
    await Promise.all([retiring, next, shutdown]);
    assert.deepEqual(events, ["created", "closed"]);
  } finally { await pool.closeAll(); }
});

test("preview sessions bind owner and instance, exclude concurrent commands and never recreate old ids", async (t) => {
  const sessions = new PreviewSessions(), other = new PreviewSessions();
  t.after(closeAllSessions);
  let closes = 0;
  const id = await sessions.open(work, async () => ({ clicks: 0, close() { closes++; } }), async (live, id) => {
    live.clicks++; return id;
  });
  await assert.rejects(other.continue(id, work, assert.fail), { code: "NOT_FOUND" });
  await assert.rejects(sessions.continue(id, work + "-other", assert.fail), { code: "CONFLICT" });
  await assert.rejects(sessions.close(id, work + "-other"), { code: "CONFLICT" });
  await sessions.continue(id, work, async live => {
    await assert.rejects(sessions.continue(id, work, assert.fail), { code: "RESOURCE_BUSY" });
    await assert.rejects(sessions.close(id, work), { code: "RESOURCE_BUSY" });
    assert.equal(live.clicks, 1);
    assert.equal(closes, 0);
  });
  await sessions.close(id, work);
  await assert.rejects(sessions.continue(id, work, assert.fail), { code: "NOT_FOUND" });
  await assert.rejects(sessions.close(id, work), { code: "NOT_FOUND" });
  assert.equal(closes, 1);
});

test("preview sessions expire only when idle, evict bounded resources and close on shutdown", async (t) => {
  t.after(closeAllSessions);
  const sessions = new PreviewSessions(20), closed = [];
  const open = name => sessions.open(work, async () => ({ close() { closed.push(name); } }), async (_, id) => id);
  const one = await open("one"), two = await open("two"), three = await open("three");
  assert.deepEqual(closed, ["one"]);
  await assert.rejects(sessions.continue(one, work, assert.fail), { code: "NOT_FOUND" });
  await sessions.continue(three, work, async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(closed, ["one", "two"]);
  });
  await assert.rejects(sessions.continue(two, work, assert.fail), { code: "NOT_FOUND" });
  await closeAllSessions();
  assert.deepEqual(closed, ["one", "two", "three"]);
  await assert.rejects(sessions.continue(three, work, assert.fail), { code: "NOT_FOUND" });
});

test("failed preview steps and dead renderers invalidate sessions, cleanup errors remain visible", async (t) => {
  t.after(closeAllSessions);
  const sessions = new PreviewSessions(), exit = new AbortController();
  let closes = 0, broken = false;
  const create = async () => ({ failure: exit.signal, close() { closes++; if (broken) throw new Error("cleanup failed"); } });
  const open = () => sessions.open(work, create, async (_, id) => id);
  await assert.rejects(sessions.open(work, create, async () => { throw new Error("cancelled"); }), /cancelled/);
  const id = await open();
  await assert.rejects(sessions.continue(id, work, async () => { throw new Error("timeout"); }), /timeout/);
  await assert.rejects(sessions.continue(id, work, assert.fail), { code: "NOT_FOUND" });
  assert.equal(closes, 2);
  const bad = await open();
  broken = true;
  try {
    await assert.rejects(sessions.close(bad, work), /cleanup failed/);
    await assert.rejects(sessions.continue(bad, work, assert.fail), { code: "NOT_FOUND" });
  } finally { broken = false; await sessions.close(bad, work); }
  const dead = await open();
  exit.abort(new Error("exited"));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(sessions.continue(dead, work, assert.fail), { code: "NOT_FOUND" });
  assert.equal(closes, 5);
});

test("preview reserves external modules across all products, closing still works with a broken profile", async () => {
  const project = path.join(work, "project"), profile = path.join(project, "build-profile.json5");
  fs.mkdirSync(project);
  const modules = ["phone", "pad"].map(name => {
    const root = path.join(work, name, "src/main");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "module.json5"), JSON.stringify({ module: { name, type: "entry" } }));
    return { name, srcPath: "../" + name, targets: [{ name: "default", applyToProducts: [name] }] };
  });
  fs.writeFileSync(profile, JSON.stringify({ app: { products: modules.map(({ name }) => ({ name })) }, modules }));
  const reserve = input => operationResources("job:preview", { project, ...input }, new AbortController().signal);
  const { keys } = await reserve({ product: "phone", variants: [{}, { product: "pad" }, { product: "phone" }] });
  assert.deepEqual(keys.sort(), [project, path.join(work, "phone"), path.join(work, "pad")].map(projectResource).sort());
  fs.writeFileSync(profile, "{");
  assert.deepEqual((await reserve({ session: "close" })).keys, [projectResource(project)]);
});

test("loopback viewer rejects foreign origins, reused and stale tickets, and read-only commands", async t => {
  let epoch = 1, commands = 0, lost = 0;
  const events = new EventEmitter();
  const view = new MirrorView({ state: () => ({ epoch, owner: "mcp", busy: false }),
    handle: async () => { commands++; }, lost: () => { lost++; events.emit("lost"); } }, async () => 0, assert.fail);
  await view.listen();
  t.after(() => view.close());
  const endpoint = ticket => "ws://" + new URL(ticket).host + "/video";
  const open = async (ticket, accepted) => {
    const socket = new WebSocket(endpoint(ticket), { origin: new URL(ticket).origin });
    const limit = AbortSignal.timeout(3000);
    await once(socket, "open", { signal: limit });
    const ready = once(socket, accepted ? "message" : "close", { signal: limit });
    socket.send(JSON.stringify({ token: new URL(ticket).hash.slice(1) }));
    const [reply] = await ready;
    if (accepted) assert.equal(JSON.parse(reply).interactive, accepted === "interactive");
    return socket;
  };
  const ticket = view.ticket("viewer");
  const denied = new WebSocket(endpoint(ticket), { origin: "https://example.invalid" });
  await once(denied, "error", { signal: AbortSignal.timeout(3000) });
  const reader = await open(ticket, "viewer");
  await open(ticket, false);
  const removed = once(reader, "close", { signal: AbortSignal.timeout(3000) });
  reader.send(JSON.stringify({ event: "takeover", epoch }));
  await removed;
  assert.equal(commands, 0);
  const stale = view.ticket("interactive");
  epoch++;
  await open(stale, false);
  const control = await open(view.ticket("interactive"), "interactive");
  const signal = AbortSignal.timeout(3000);
  const closed = once(control, "close", { signal });
  const disconnected = once(events, "lost", { signal });
  control.send(JSON.stringify({ event: "act", epoch: epoch - 1, seq: 1, step: { op: "click", x: 1, y: 1 } }));
  await Promise.all([closed, disconnected]);
  assert.equal(commands, 0);
  assert.equal(lost, 1);
});

test("interactive viewer correlates unsent, busy and uncertain receipts without replay or text leakage", async t => {
  const gate = Promise.withResolvers();
  let actions = 0;
  const view = new MirrorView({ state: () => ({ epoch: 1, owner: "browser", busy: false }), lost() {},
    handle: async () => {
      if (++actions === 1) { await gate.promise; throw new ToolError("RESOURCE_BUSY", "busy", { action_sent: false }); }
      if (actions === 2) throw new Error("lost acknowledgement");
    } }, async () => 0, assert.fail);
  await view.listen();
  t.after(() => view.close());
  const ticket = new URL(view.ticket("interactive"));
  const socket = new WebSocket("ws://" + ticket.host + "/video", { origin: ticket.origin });
  const signal = AbortSignal.timeout(3000);
  await once(socket, "open", { signal });
  const messages = on(socket, "message", { signal });
  t.after(() => messages.return());
  const send = data => socket.send(JSON.stringify(data));
  const act = (request, seq = 1) => send({ event: "act", request, epoch: 1, seq, step: { op: "type", text: "private text" } });
  const receipt = async (request, action_sent) => {
    const raw = String((await messages.next()).value[0]);
    assert.ok(!raw.includes("private text"));
    assert.deepEqual(JSON.parse(raw).receipt, { request, action_sent });
  };
  send({ token: ticket.hash.slice(1) });
  await messages.next();
  view.push({ type: 7, pts: 1, data: Buffer.alloc(10) });
  view.push({ type: 5, pts: 2, data: Buffer.alloc(60) });
  assert.equal((await messages.next()).value[0].readUInt32BE(), 1);
  send({ event: "draw", seq: 1 });
  act(1, 0);
  await receipt(1, false);
  assert.equal(actions, 0);
  act(2);
  act(3);
  await receipt(3, false);
  gate.resolve();
  await receipt(2, false);
  assert.equal(actions, 1);
  act(4);
  await receipt(4, null);
  act(5);
  await receipt(5, true);
  const closed = once(socket, "close", { signal });
  act(5);
  await closed;
  assert.equal(actions, 3);
});

test("a late viewer catches up on a static 25-frame sequence without overflowing the decoder or asking the phone to redraw", async t => {
  const view = new MirrorView({ state: () => ({ epoch: 1, owner: "mcp", busy: false }) }, async () => 0, assert.fail);
  await view.listen();
  t.after(() => view.close());
  view.push({ type: 7, pts: 1, data: Buffer.alloc(10) });
  for (let i = 1; i <= 25; i++) view.push({ type: i === 1 ? 5 : 1, pts: 1000 + i, data: Buffer.alloc(100) });
  const ticket = new URL(view.ticket("viewer"));
  const socket = new WebSocket("ws://" + ticket.host + "/video", { origin: ticket.origin });
  const limit = AbortSignal.timeout(4000);
  await once(socket, "open", { signal: limit });
  const messages = on(socket, "message", { signal: limit });
  socket.send(JSON.stringify({ token: ticket.hash.slice(1) }));
  assert.equal(JSON.parse((await messages.next()).value[0]).interactive, false);
  for (let i = 1; i <= 25; i++) {
    const [data, binary] = (await messages.next()).value;
    assert.ok(binary);
    assert.equal(data.readUInt32BE(), i);
    // Limit the consumer, as a real decoder does when opening a sleeping tab.
    if (i % 4 === 0 || i === 25) socket.send(JSON.stringify({ event: "draw", seq: i }));
  }
  const closed = once(socket, "close", { signal: limit });
  socket.close();
  await closed;
  await messages.return();
  assert.equal(view.stats.key_requests, 0);
  assert.equal(view.stats.dropped, 0);
  assert.equal(view.stats.visible_draws, 7);
  assert.ok(view.stats.max_queue_bytes <= 2 * 1024 * 1024);
});

test("a delayed video packet invalidates old bindings and a slow decoder needs a fresh key frame", async t => {
  const view = new MirrorView({ state: () => ({ epoch: 1, owner: "mcp", busy: false }) }, async () => 0, assert.fail);
  await view.listen();
  t.after(() => view.close());
  const ticket = new URL(view.ticket("decoder"));
  const socket = new WebSocket("ws://" + ticket.host + "/video", { origin: ticket.origin });
  const limit = AbortSignal.timeout(4000);
  await once(socket, "open", { signal: limit });
  const messages = on(socket, "message", { signal: limit });
  t.after(() => messages.return());
  socket.send(JSON.stringify({ token: ticket.hash.slice(1) }));
  await messages.next();
  const send = (type, pts) => view.push({ type, pts, data: Buffer.alloc(32000) });
  view.push({ type: 7, pts: 2, data: Buffer.alloc(20) });
  send(5, 50);
  assert.equal((await messages.next()).value[0].readUInt32BE(), 1);
  assert.equal(view.metadata(1).pts, 50);
  send(1, 25);
  assert.equal(view.stats.stale_packets, 1);
  assert.equal(view.stats.key_requests, 1);
  assert.equal(view.stats.key_replies, 0);
  assert.equal(view.metadata(1), undefined);
  send(1, 60);
  send(5, 80);
  assert.equal((await messages.next()).value[0].readUInt32BE(), 3);
  assert.equal(view.stats.key_replies, 1);
  assert.equal(view.stats.last_key_reply, 0);
  for (let i = 1; i <= 150; i++) send(1, 80 + i);
  assert.ok(view.stats.dropped > 0);
  assert.ok(view.stats.max_queue_bytes <= 2 * 1024 * 1024);
  assert.ok(view.queueBytes <= 2 * 1024 * 1024);
  assert.equal(view.metadata(3), undefined);
  assert.equal(view.stats.drawn, 0);
});
