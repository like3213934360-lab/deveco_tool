import { temporaryDirectory } from "../support/workspace.mjs";
// Exercise actual filesystem writers in isolated homes, not just merge helpers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import crypto from "node:crypto";
import { zipFixture } from "../support/zip.mjs";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-hosts-");
process.env.APPDATA = path.join(work, "AppData");
const bundle = path.join(work, "deveco-host-install.mjs");
const m = await importFixture(bundle, { stdin: { contents: `
  export * from "./src/domains/hostconfig.ts";
  export { initHost, listSkills } from "./src/domains/skills.ts";
  export { skillsTool } from "./src/tools/core.ts";
`, resolveDir: root }, plugins: [{ name: "home", setup(b) {
  b.onResolve({ filter: /^node:os$/ }, (a) => /domains\/(?:hostconfig|skills)\.ts$/.test(a.importer.replaceAll("\\", "/")) ? { path: "os", namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `export default {homedir:()=>${JSON.stringify(work)}};` }));
} }] });
after(() => { fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); });
test("all eleven hosts export real skills in both scopes; eight MCP writers preserve peers and are idempotent", async () => {
  const all = ["cursor", "claude", "codex", "opencode", "deveco", "trae-cn", "codebuddy", "qoder", "pi", "atomcode", "dsh"];
  const count = m.listSkills().length; assert.ok(count > 0);
  for (const host of all) for (const scope of ["user", "project"]) {
    const project = path.join(work, "projects", host);
    const entry = m.hosts[host];
    const file = entry && (scope === "user" ? entry.global : path.join(project, entry.project));
    if (file) {
      assert.ok(file.startsWith(work)); fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, entry.format === "codex" ? 'model = "keep-me"\n[mcp_servers.peer]\ncommand = "peer"\n' : JSON.stringify({ keep: "keep-me", [entry.format === "opencode" ? "mcp" : "mcpServers"]: { peer: { command: "peer" } } }));
    }
    const first = await m.initHost(host, { scope, project });
    assert.equal(first.skills.exported.length, count, `${host}/${scope}`); assert.ok(first.skills.directory.startsWith(work));
    for (const name of first.skills.exported) assert.ok(fs.readFileSync(path.join(first.skills.directory, name, "SKILL.md"), "utf8").length > 100);
    const before = file && fs.readFileSync(file, "utf8");
    const second = await m.initHost(host, { scope, project });
    assert.deepEqual(second.skills.unchanged, first.skills.exported);
    assert.deepEqual(second.skills.exported, []);
    if (!entry) { assert.ok(first.mcp.skipped); continue; }
    assert.equal(first.mcp.written, true);
    assert.equal(second.mcp.written, false); assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal((await m.installMcp(host, { scope, project, force: true })).written, true);
    const final = fs.readFileSync(file, "utf8"); assert.match(final, /keep-me/); assert.match(final, /peer/); assert.match(final, /deveco/);
    if (entry.format !== "codex") { const data = JSON.parse(final); assert.equal(data.keep, "keep-me"); assert.deepEqual(data[entry.format === "opencode" ? "mcp" : "mcpServers"].peer, { command: "peer" }); }
  }
});


function marketInstallFixture(t, onDownload, entries = { "wrapper/SKILL.md": "replacement", "wrapper/new.txt": "new" }) {
  const dir = fs.mkdtempSync(path.join(work, "market-")), target = path.join(dir, "example"), skill = path.join(target, "SKILL.md");
  fs.mkdirSync(target);
  fs.writeFileSync(skill, "original");
  fs.writeFileSync(path.join(target, "obsolete"), "old");
  const bytes = zipFixture(entries);
  const fetch = t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    if (url.endsWith("/checksum")) return Response.json({
      code: "20000", data: { sha256: crypto.createHash("sha256").update(bytes).digest("hex"), size: bytes.length },
    });
    onDownload?.(signal, skill);
    return new Response(bytes);
  });
  const install = (signal = t.signal, name = "example") => m.skillsTool.handler({ action: "install", name, path: dir }, { signal });
  return { dir, target, skill, bytes, fetch, install };
}

test("market replacement removes obsolete files and rejects a linked destination before fetching", async (t) => {
  const { dir, target, skill, fetch, install } = marketInstallFixture(t);
  await install();
  assert.equal(fs.readFileSync(skill, "utf8"), "replacement");
  assert.equal(fs.existsSync(path.join(target, "obsolete")), false);
  assert.deepEqual(fs.readdirSync(dir), ["example"]);
  fs.symlinkSync(target, path.join(dir, "linked"), "junction");
  const before = fetch.mock.callCount();
  await assert.rejects(install(t.signal, "linked"), { code: "CONFLICT" });
  assert.equal(fetch.mock.callCount(), before);
});

test("missing skill content cannot replace an existing installation", async (t) => {
  const { skill, install } = marketInstallFixture(t, undefined, { "bad.txt": "no skill" });
  await assert.rejects(install(), { code: "INVALID_INPUT" });
  assert.equal(fs.readFileSync(skill, "utf8"), "original");
});

test("a matching download digest cannot excuse a bad ZIP entry checksum", async (t) => {
  const { skill, install, bytes } = marketInstallFixture(t);
  const offset = bytes.indexOf("replacement");
  assert.ok(offset > 0);
  bytes[offset] ^= 1;
  await assert.rejects(install(), /ZIP entry checksum mismatch/);
  assert.equal(fs.readFileSync(skill, "utf8"), "original");
});

test("a concurrent edit wins over the pending installation", async (t) => {
  const { skill, install } = marketInstallFixture(t, (_signal, file) => fs.writeFileSync(file, "edited during download"));
  await assert.rejects(install(), { code: "CONFLICT" });
  assert.equal(fs.readFileSync(skill, "utf8"), "edited during download");
});

test("cancelling a skill download prevents promotion even if bytes still arrive", async (t) => {
  const cancel = new AbortController();
  let downloadSignal;
  const { skill, install, dir } = marketInstallFixture(t, signal => { downloadSignal = signal; cancel.abort(); });
  await assert.rejects(install(cancel.signal), { name: "AbortError" });
  assert.equal(downloadSignal.aborted, true);
  assert.equal(fs.readFileSync(skill, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(dir), ["example"]);
});

test("cancelling extraction stops before the second entry and removes staged files", async (t) => {
  const { skill, install, dir } = marketInstallFixture(t);
  const cancel = new AbortController(), writeStream = fs.createWriteStream;
  const open = t.mock.method(fs, "createWriteStream", (...args) => {
    const stream = writeStream(...args);
    cancel.abort();
    return stream;
  });
  await assert.rejects(install(cancel.signal), { name: "AbortError" });
  assert.equal(open.mock.callCount(), 1);
  assert.equal(fs.readFileSync(skill, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(dir), ["example"]);
});

test("cancelled skill tag lookup never requests search results", async (t) => {
  const cancel = new AbortController();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    cancel.abort();
    return Response.json({ code: "20000", data: { skill: [{ id: "1", name: "HMOS" }], list: [] } });
  });
  await assert.rejects(m.skillsTool.handler({ action: "search", query: "harmony" }, { signal: cancel.signal }), { name: "AbortError" });
  assert.equal(calls, 1);
});
