import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("deveco-sessions-"), bundle = path.join(work, "sessions.mjs");
const { SessionPool, PreviewSessions, closeAllSessions, operationResources, projectResource } = await importFixture(bundle, { stdin: {
  contents: 'export * from "./src/core/sessions.ts"; export * from "./src/domains/preview-session.ts"; export { operationResources, projectResource } from "./src/core/operations.ts";',
  resolveDir: process.cwd(),
} });
after(() => fs.rmSync(work, { recursive: true, force: true }));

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
