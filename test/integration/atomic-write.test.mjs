import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildFixture, importFixture } from "../support/bundle.mjs";
import { connect } from "../support/mcp.mjs";
import { workspace } from "../support/workspace.mjs";

const { directory, remove } = workspace("atomic-write");
after(remove);
const load = platform => importFixture(path.join(directory, platform + ".mjs"), {
  entryPoints: ["src/core/files.ts"], define: { "process.platform": JSON.stringify(platform) },
});
const windows = await load("win32"), posix = await load("linux");
const failure = code => Object.assign(new Error("rename denied"), { code });

test("Windows retries only a pending rename and serves MCP ping while a project file is busy", async t => {
  const entry = path.join(directory, "server.mjs"), project = path.join(directory, "project");
  const file = path.join(project, ".mcp.json"), locked = path.join(directory, "locked");
  fs.mkdirSync(project);
  fs.writeFileSync(file, '{"original":true}');
  await buildFixture(entry, { define: { "process.platform": '"win32"' }, stdin: { resolveDir: process.cwd(), contents: `
    import fs from "node:fs";
    import { serve } from "./src/server.ts";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === process.env.BUSY_FILE && !fs.existsSync(process.env.LOCK + ".released")) {
        if (!fs.existsSync(process.env.LOCK)) {
          fs.writeFileSync(process.env.LOCK + ".tmp", from);
          rename(process.env.LOCK + ".tmp", process.env.LOCK);
        }
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      rename(from, to);
    };
    await serve();
  ` } });
  const client = connect({ DEVECO_STATE_DIR: path.join(directory, "state"), DEVECO_COORDINATION_DIR: path.join(directory, "coordination"),
    BUSY_FILE: file, LOCK: locked }, entry);
  t.after(() => client.close());
  await client.initialize();
  const writing = client.call("skills", { action: "install_mcp", host: "claude", project, scope: "project" });
  for (let i = 0; i < 500 && !fs.existsSync(locked); i++) await delay(10);
  assert.ok(fs.existsSync(locked), "expected the initial rename attempt");
  const staged = fs.readFileSync(locked, "utf8");
  const first = await Promise.race([writing, client.request("ping")]);
  assert.deepEqual(first.result, {});
  assert.equal(fs.readFileSync(file, "utf8"), '{"original":true}');
  const pending = fs.readFileSync(staged, "utf8");
  fs.writeFileSync(locked + ".released", "");
  const result = await writing;
  assert.equal(result.isError, false, JSON.stringify(result.data));
  assert.equal(result.data.written, true);
  assert.equal(fs.readFileSync(file, "utf8"), pending);
  assert.ok(JSON.parse(pending).mcpServers.deveco);
  assert.deepEqual(fs.readdirSync(project), [".mcp.json"]);
});

test("unresolved sharing violations preserve the original; permanent errors and non-Windows failures never retry", async t => {
  const dir = path.join(directory, "failed"), file = path.join(dir, "original");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, "keep");
  for (const [platform, code, attempts] of [[windows, "EACCES", 11], [windows, "EIO", 1], [posix, "EBUSY", 1]]) {
    const paths = [], error = failure(code);
    const mock = t.mock.method(fs, "renameSync", from => { paths.push(from); throw error; });
    await assert.rejects(platform.atomicWrite(file, "new"), e => e === error);
    mock.mock.restore();
    assert.equal(paths.length, attempts);
    assert.equal(new Set(paths).size, 1);
    assert.equal(fs.readFileSync(file, "utf8"), "keep");
    assert.deepEqual(fs.readdirSync(dir), ["original"]);
  }
});

test("a changed destination or lost rename receipt stops Windows promotion immediately", async t => {
  const dir = path.join(directory, "conflict"), file = path.join(dir, "original");
  fs.mkdirSync(dir);
  const rename = fs.renameSync;
  for (const committed of [true, false]) {
    fs.writeFileSync(file, "keep");
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (committed) rename(from, to);
      throw failure("EPERM");
    });
    const pending = windows.atomicWrite(file, "ours");
    if (!committed) fs.writeFileSync(file, "concurrent edit");
    await assert.rejects(pending, { code: committed ? "EPERM" : "CONFLICT" });
    mock.mock.restore();
    assert.equal(mock.mock.callCount(), 1);
    assert.equal(fs.readFileSync(file, "utf8"), committed ? "ours" : "concurrent edit");
    assert.deepEqual(fs.readdirSync(dir), ["original"]);
  }
});

test("cancelling a pending replacement removes its temporary file without another rename", async t => {
  const dir = path.join(directory, "cancel"), file = path.join(dir, "original");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, "keep");
  const mock = t.mock.method(fs, "renameSync", () => { throw failure("EBUSY"); });
  const controller = new AbortController();
  const pending = windows.atomicWrite(file, "new", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(dir), ["original"]);
});

test("create-only publication cannot replace a file created by a concurrent writer", async () => {
  for (const [name, platform] of [["win", windows], ["posix", posix]]) {
    const dir = path.join(directory, "exclusive-" + name), file = path.join(dir, "flow");
    await assert.rejects(platform.atomicWrite(file, "proposed", { createOnly: true,
      guard: async promote => { fs.writeFileSync(file, "existing", { flag: "wx" }); promote(); } }), { code: "CONFLICT" });
    await assert.rejects(platform.atomicWrite(file, "replacement", { createOnly: true }), { code: "EEXIST" });
    assert.equal(fs.readFileSync(file, "utf8"), "existing");
    assert.deepEqual(fs.readdirSync(dir), ["flow"]);
  }
});
