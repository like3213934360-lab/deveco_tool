import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";

const work = temporaryDirectory("deveco-sessions-"), bundle = path.join(work, "sessions.mjs");
const { SessionPool } = await importFixture(bundle, { entryPoints: [path.resolve("src/core/sessions.ts")] });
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
