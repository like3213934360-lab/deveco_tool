import { temporaryDirectory } from "../support/workspace.mjs";
// Isolated knowledge registry/conversion regression. Run: node --test test/integration/kb-source.test.mjs
// Requires Node >=22.18, esbuild and tar; POSIX also uses zip. No accounts or devices.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { transform } from "esbuild";
import { importFixture } from "../support/bundle.mjs";
import { zipFixture } from "../support/zip.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const work = temporaryDirectory("deveco-kb-source-");
const upstreamName = "@deveco/deveco-cli-knowledgebase";
const signal = new AbortController().signal;
const fault = globalThis.__devecoKbSource = { pointer: false, platform: process.platform };
let m, server, url, registry, responseStatus, disconnect, transfer, tamper, state, downloads;
let sequence = 0;
const archives = new Map();
const exec = promisify(execFile);
const integrity = (bytes) => `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`;
function index(file, title = "Router") {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE vocab(term TEXT PRIMARY KEY); CREATE TABLE documents(id INTEGER PRIMARY KEY, document_id TEXT UNIQUE, catalog_id INTEGER, doc_title TEXT);
    CREATE TABLE segments(id INTEGER PRIMARY KEY, doc_id INTEGER, section_title TEXT DEFAULT '', lead_text TEXT DEFAULT '', search_text TEXT, excerpt_truncated INTEGER DEFAULT 0);
    CREATE VIRTUAL TABLE segments_fts USING fts5(search_text, content='segments', content_rowid='id');
    CREATE TRIGGER segments_ai AFTER INSERT ON segments BEGIN INSERT INTO segments_fts(rowid,search_text) VALUES(new.id,new.search_text); END;
    INSERT INTO segments VALUES(1,1,'Usage','router navigation','router navigation',0);`);
  db.prepare("INSERT INTO documents VALUES(1,'doc/one',0,?)").run(title);
  db.close();
}
async function archive(name, version, upstream = true, marker) {
  const dir = path.join(work, `fixture-${++sequence}`, "package");
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, upstream ? "search.db" : "index.db");
  index(dbFile, marker);
  fs.writeFileSync(path.join(dir, "docs.zip"), zipFixture({ [upstream ? "kb/source/doc/one.md" : "doc/one.md"]: `# Router\n\n## Usage\nrouter navigation official ${version}\n` }));
  if (upstream) {
    fs.writeFileSync(path.join(dir, "index.zip"), zipFixture({ "search.db": fs.readFileSync(dbFile) }));
    fs.rmSync(dbFile);
  } else fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: 1, version, sources: {}, created_at: marker ?? "2026-01-01", counts: { "harmonyos-guides": 1 } }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, ...(upstream ? { apiVersion: 1 } : { kbSchema: 1 }) }));
  const file = path.join(path.dirname(dir), marker ? `.download-user-${marker}.tgz` : "fixture.tgz");
  // Keep the local registry and fetch socket timers running while tar prepares fixtures.
  await exec("tar", ["-czf", file, "-C", path.dirname(dir), "package"]);
  const bytes = fs.readFileSync(file);
  const key = `${name}/${version}/${sequence}`;
  archives.set(key, bytes);
  return { version, ...(upstream ? { apiVersion: 1 } : { kbSchema: 1 }), dist: { tarball: `${url}/archive/${encodeURIComponent(key)}`, integrity: integrity(bytes) }, dir, file };
}
async function metadata(name, versions, tags, upstream = true) {
  const entries = [];
  for (const version of versions) {
    const { dir, file, ...entry } = await archive(name, version, upstream);
    entries.push([version, entry]);
  }
  return { "dist-tags": tags, versions: Object.fromEntries(entries) };
}
function configure(value = {}) {
  fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ npm_registry: url, ...value }));
  m.resetConfig();
}
async function isolate(value = {}) {
  await m.closeKnowledge(); m.closeDatabase();
  state = path.join(work, `state-${++sequence}`);
  process.env.DEVECO_STATE_DIR = state;
  process.env.DEVECO_CONFIG = path.join(work, `config-${sequence}.json`);
  configure(value);
  responseStatus = 200; disconnect = false; transfer = undefined; tamper = false; downloads = 0;
  registry = {
    [upstreamName]: await metadata(upstreamName, ["1.3.5-Test.1", "1.3.5-Test.2"], { latest: "1.3.5-Test.1", daily: "1.3.5-Test.2" }),
    "@private/kb": await metadata("@private/kb", ["1.0.0", "2.0.0"], { latest: "2.0.0" }, false),
  };
}
const pointer = () => fs.readFileSync(path.join(state, "kb/current.json"), "utf8");
const code = (expected) => (e) => e.code === expected;

before(async () => {
  const bundle = path.join(work, "knowledge.mjs");
  m = await importFixture(bundle, { packages: "bundle", stdin: { contents: 'export * from "./src/domains/knowledge.ts"; export * from "./src/domains/kb-build.ts"; export { config, resetConfig } from "./src/core/config.ts"; export { closeDatabase } from "./src/core/db.ts"; export { stopCleanup } from "./src/core/artifacts.ts"; export { collectStorage } from "./src/core/storage.ts";', resolveDir: root, sourcefile: "kb-test-entry.ts" },
    // Preserve package-root discovery when relocating the temporary bundle outside the repository.
    define: { "import.meta.url": JSON.stringify(pathToFileURL(path.join(root, "src/core/config.ts")).href) },
    banner: { js: `import {createRequire as testRequire} from 'node:module'; const require = testRequire(${JSON.stringify(path.join(root, "package.json"))});` },
    plugins: [{ name: "pointer-fault", setup(b) {
      // Inject sharing failures in the file writer only. Keep path and SQLite behavior native.
      b.onLoad({ filter: /[\\/]core[\\/]files\.ts$/ }, async ({ path }) => ({
        contents: (await transform(fs.readFileSync(path), { loader: "ts", define: { "process.platform": "globalThis.__devecoKbSource.platform" } })).code,
      }));
      b.onResolve({ filter: /^node:fs$/ }, (a) => /(?:files|knowledge)\.ts$/.test(a.importer) ? { path: "fs", namespace: "fault" } : undefined);
      b.onLoad({ filter: /.*/, namespace: "fault" }, () => ({ contents: "import fs from 'node:fs'; export default {...fs, renameSync:(a,b)=>{if(globalThis.__devecoKbSource.pointer&&b.endsWith('current.json'))throw new Error('injected pointer failure'); return fs.renameSync(a,b)}};" }));
    } }] });
  // Direct module fixtures swap state directories. Real background timers are covered by MCP tests.
  await m.stopCleanup();
  server = http.createServer((req, res) => {
    if (disconnect) { req.socket.destroy(); return; }
    if (responseStatus !== 200) { res.writeHead(responseStatus); res.end("registry error"); return; }
    if (req.url.startsWith("/archive/")) {
      downloads++;
      const bytes = archives.get(decodeURIComponent(req.url.slice(9)));
      if (transfer) {
        res.writeHead(200, { "content-length": bytes.length }); res.flushHeaders();
        res.write(bytes.subarray(0, 32));
        if (transfer.closed) res.once("close", transfer.closed);
        transfer.started?.();
        if (transfer.mode === "disconnect") setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end(tamper ? Buffer.from("invalid archive") : bytes);
    } else {
      const meta = registry[decodeURIComponent(req.url.slice(1))];
      res.setHeader("content-type", "application/json");
      if (!meta) { res.writeHead(404); res.end("{}"); } else res.end(JSON.stringify(meta));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await m?.closeKnowledge();
  await m?.stopCleanup();
  m?.closeDatabase();
  server?.closeAllConnections();
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(work, { recursive: true, force: true });
  delete globalThis.__devecoKbSource;
});

test("an in-flight archive read survives two version switches and releases its retired pack afterward", async (t) => {
  await isolate();
  const first = await archive("@private/kb", "1.0.0", false), second = await archive("@private/kb", "2.0.0", false), third = await archive("@private/kb", "3.0.0", false);
  await m.update({ source: first.file }, signal);
  const original = m.activePack().dir, identity = fs.statSync(path.join(original, "docs.zip"));
  let entered, resume;
  const started = new Promise((r) => entered = r), pause = new Promise((r) => resume = r);
  const read = fs.read;
  t.mock.method(fs, "read", (...args) => {
    const current = fs.fstatSync(args[0]), callback = args.pop();
    return read(...args, (...values) => {
      if (current.dev === identity.dev && current.ino === identity.ino) { entered(); void pause.then(() => callback(...values)); }
      else callback(...values);
    });
  });
  const reading = m.read("doc/one");
  try {
    await started;
    await m.update({ source: second.file }, signal);
    await m.update({ source: third.file }, signal);
    assert.ok(fs.existsSync(original), "A suspended read owns its original pack even after two updates");
    resume();
    assert.match((await reading).content, /official 1\.0\.0/);
    await m.collectStorage();
    assert.equal(fs.existsSync(original), false);
    assert.equal(m.activePack().manifest.version, "3.0.0");
  } finally { resume(); await reading; }
});

test("a busy knowledge pointer releases the SQLite lock and cannot overwrite a concurrent rollback", async t => {
  await isolate();
  for (const version of ["1.0.0", "2.0.0"]) await m.update({ source: (await archive("@private/kb", version, false)).file }, signal);
  const source = (await archive("@private/kb", "3.0.0", false)).file;
  const kb = path.join(state, "kb"), rename = fs.renameSync;
  let notify, staged;
  const busy = new Promise(resolve => { notify = resolve; });
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(kb, "current.json")) {
      const next = JSON.parse(fs.readFileSync(from, "utf8"));
      if (next.version === "3.0.0") {
        staged = path.join(kb, next.directory);
        notify();
        throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
      }
    }
    return rename(from, to);
  });
  fault.platform = "win32";
  try {
    const update = assert.rejects(m.update({ source }, signal), { code: "CONFLICT" });
    await Promise.race([busy, update]);
    await m.collectStorage(true);
    assert.ok(fs.existsSync(staged), "the unpublished pack must stay pinned while waiting");
    await m.rollback();
    await update;
    assert.equal(m.activePack().manifest.version, "1.0.0");
    assert.equal(fs.existsSync(staged), false);
    assert.deepEqual(fs.readdirSync(kb).sort(), [path.basename(m.activePack().dir), "current.json"]);
  } finally { fault.platform = process.platform; }
});

test("default latest upstream converts, searches, reads, fingerprints, no-ops and force rolls back", async () => {
  await isolate();
  // Seed only the isolated state, so an optional bundled pack cannot affect update availability.
  await m.update({ source: (await archive("@private/kb", "1.0.0", false)).file }, signal);
  assert.equal(m.config().kb_source, "upstream");
  assert.equal(m.config().kb_upstream_package, upstreamName);
  const check = await m.status(true);
  assert.equal(check.source, "upstream"); assert.equal(check.tag, "latest");
  assert.equal(check.available_version, "1.3.5-Test.1"); assert.equal(check.update_available, true);
  const installed = await m.update({}, signal);
  assert.equal(installed.updated, true); assert.equal(installed.source, "upstream");
  assert.equal(m.activePack().manifest.sources.upstream.version, "1.3.5-Test.1");
  assert.equal(m.activePack().manifest.sources.local.content_sha256, m.localKnowledgeContentSha256());
  assert.equal((await m.search("router navigation")).results[0].title, "Router");
  assert.match((await m.read("doc/one")).content, /official/);
  const s = await m.status(true, signal);
  assert.equal(s.installed.version, installed.version); assert.equal(s.upstream.installed_version, "1.3.5-Test.1");
  assert.equal(s.update_available, false); assert.equal(s.local_content.state, "unchanged");
  const before = pointer(), count = downloads;
  assert.equal((await m.update({}, signal)).updated, false);
  assert.equal(pointer(), before); assert.equal(downloads, count);
  await m.update({ force: true }, signal); assert.notEqual(pointer(), before);
  await m.rollback(); assert.equal(m.activePack().manifest.sources.upstream.version, "1.3.5-Test.1");
});

test("explicit configuration cannot be missing, empty or use unknown settings", async () => {
  await isolate({ kb_souce: "pack" });
  assert.throws(() => m.config(), /kb_souce/);
  configure({ clt: "tools", studio: "Studio" });
  assert.throws(() => m.config(), /either studio or clt/);
  configure({ clt: "   " });
  assert.throws(() => m.config(), /clt/);
  await isolate(); fs.unlinkSync(process.env.DEVECO_CONFIG);
  assert.throws(() => m.config(), /ENOENT|no such file/);
});

test("a configured upstream package is used exactly as specified", async () => {
  const custom = "@deveco-test/deveco-cli-knowledgebase";
  await isolate({ kb_upstream_package: custom });
  registry[custom] = await metadata(custom, ["1.0.0"], { latest: "1.0.0" });
  const checked = await m.status(true, signal);
  assert.equal(checked.package, custom);
  assert.equal(checked.available_version, "1.0.0");
  await m.update({}, signal);
  assert.equal(m.activePack().manifest.sources.upstream.package, custom);
  assert.equal(m.activePack().manifest.sources.upstream.version, "1.0.0");
});

test("private kb_package requires an explicit source and supports pins and source overrides", async () => {
  await isolate({ kb_package: "@private/kb" });
  assert.throws(() => m.config(), /kb_source/);
  await isolate({ kb_package: "@private/kb", kb_source: "pack" });
  assert.equal(m.config().kb_source, "pack");
  assert.equal((await m.status(true)).source, "pack");
  assert.equal((await m.update({ version: "1.0.0" }, signal)).version, "1.0.0");
  assert.equal((await m.update({}, signal)).version, "2.0.0");
  assert.equal((await m.update({}, signal)).updated, false);
  const upstream = await m.status(true, signal, { source: "upstream", version: "1.3.5-Test.2" });
  assert.equal(upstream.source, "upstream"); assert.equal(upstream.available_version, "1.3.5-Test.2");
  await m.update({ source: "upstream", version: "1.3.5-Test.2" }, signal);
  assert.equal(m.activePack().manifest.sources.upstream.version, "1.3.5-Test.2");
  configure({ kb_package: "@private/kb", kb_source: "upstream" });
  assert.equal((await m.status(true)).source, "upstream");
  assert.equal((await m.status(true)).update_available, false); // latest is older than installed daily; no date-based update.
  assert.equal((await m.status(true, signal, { source: "pack" })).source, "pack");
});

test("daily is opt-in and explicit upstream version is obeyed, including downgrade", async () => {
  await isolate({ kb_upstream_tag: "daily" });
  const s = await m.status(true); assert.equal(s.tag, "daily"); assert.equal(s.available_version, "1.3.5-Test.2");
  await m.update({}, signal); assert.equal(m.activePack().manifest.sources.upstream.version, s.available_version);
  const pinned = await m.status(true, signal, { version: "1.3.5-Test.1" });
  assert.equal(pinned.available_version, "1.3.5-Test.1"); assert.equal(pinned.update_available, true);
  await m.update({ version: "1.3.5-Test.1" }, signal);
  assert.equal(m.activePack().manifest.sources.upstream.version, "1.3.5-Test.1");
  await assert.rejects(m.update({ version: "9.9.9" }, signal), code("NOT_FOUND"));
  await assert.rejects(m.update({ version: "" }, signal), code("INVALID_INPUT"));
  await assert.rejects(m.status(true, signal, { version: "" }), code("INVALID_INPUT"));
});

test("incompatible tag fails before download and never chooses a different release", async () => {
  await isolate();
  registry[upstreamName] = await metadata(upstreamName, ["1.3.5-Test.2", "1.3.5-Test.10", "2.0.0", "3.0.0"], { latest: "2.0.0", daily: "3.0.0" });
  registry[upstreamName].versions["2.0.0"].apiVersion = 2;
  const count = downloads;
  for (const options of [{}, { version:"2.0.0" }]) {
    await assert.rejects(m.status(true, signal, options), code("INVALID_INPUT"));
    await assert.rejects(m.update(options, signal), code("INVALID_INPUT"));
  }
  assert.equal(downloads, count); assert.equal(m.activePack(), undefined);
  const pinned = {version:"1.3.5-Test.2"};
  const checked = await m.status(true, signal, pinned);
  assert.equal(checked.compatibility.latest_compatible, false);
  assert.equal(checked.available_version, pinned.version);
  await m.update(pinned, signal);
  assert.equal(m.activePack().manifest.sources.upstream.version, pinned.version);
  const before = pointer();
  await assert.rejects(m.update({force:true}, signal), code("INVALID_INPUT"));
  assert.equal(pointer(), before);
});

test("search keeps all terms unless a broader query is requested explicitly", async () => {
  await isolate(); await m.update({}, signal);
  const q = "router nonexistent_token";
  const exact = await m.search(q);
  assert.equal(exact.match, "all_terms"); assert.equal(exact.total, 0);
  const broader = await m.search(q, { match:"any_term" });
  assert.equal(broader.match, "any_term"); assert.equal(broader.results[0].title, "Router");
  await assert.rejects(m.search("what is the"), code("INVALID_INPUT"));
});

test("invalid metadata and insufficient compatibility reject both check and update", async (t) => {
  const cases = [
    ["missing tag", (x) => { delete x["dist-tags"].latest; }],
    ["missing version", (x) => { delete x.versions["1.3.5-Test.1"]; }, "NOT_FOUND"],
    ["missing dist", (x) => { delete x.versions["1.3.5-Test.1"].dist; }],
    ["bad integrity", (x) => { x.versions["1.3.5-Test.1"].dist.integrity = "sha1-abc"; }],
    ["missing API", (x) => { delete x.versions["1.3.5-Test.1"].apiVersion; }],
    ["unknown API", (x) => { for (const v of Object.values(x.versions)) v.apiVersion = 2; }],
    ["invalid API", (x) => { x.versions["1.3.5-Test.1"].apiVersion = "1"; }],
    ["array versions", (x) => { x.versions = []; }],
    ["version mismatch", (x) => { x.versions["1.3.5-Test.1"].version = "9.0.0"; }],
  ];
  for (const [name, mutate, expected = "INVALID_INPUT"] of cases) await t.test(name, async () => {
    await isolate(); mutate(registry[upstreamName]);
    await assert.rejects(m.status(true), code(expected));
    await assert.rejects(m.update({}, signal), code(expected));
    assert.equal(fs.existsSync(path.join(state, "kb/current.json")), false);
  });
});

test("check-only rejects file/URL rather than ignoring it; file and URL installs remain supported", async () => {
  await isolate();
  const p = await archive("@private/kb", "1.0.0", false);
  for (const source of [p.file, p.dist.tarball]) {
    await assert.rejects(m.status(true, signal, { source }), /Check-only supports registry/);
    assert.equal((await m.update({ source }, signal)).version, "1.0.0");
    await assert.rejects(m.update({ source, version: "2.0.0" }, signal), code("INVALID_INPUT"));
  }
});

test("registry pin rejects archives of another version even with valid SHA512", async () => {
  await isolate({ kb_package: "@private/kb", kb_source: "pack" });
  await m.update({ version: "1.0.0" }, signal); const before = pointer();
  registry["@private/kb"].versions["2.0.0"].dist = registry["@private/kb"].versions["1.0.0"].dist;
  await assert.rejects(m.update({ version: "2.0.0" }, signal), /Archive version does not match/);
  registry[upstreamName].versions["1.3.5-Test.1"].dist = registry[upstreamName].versions["1.3.5-Test.2"].dist;
  await assert.rejects(m.update({ source: "upstream", version: "1.3.5-Test.1" }, signal), /archive metadata does not match/);
  assert.equal(pointer(), before);
});

test("HTTP401/404 and real disconnected registry surface errors, not no-update", async () => {
  await isolate(); await m.update({}, signal); const before = pointer();
  for (const status of [401, 404, 500]) {
    responseStatus = status;
    await assert.rejects(m.status(true), code("HTTP_ERROR"));
    await assert.rejects(m.update({}, signal), code("HTTP_ERROR"));
  }
  responseStatus = 200; disconnect = true;
  await assert.rejects(m.status(true), /fetch failed/);
  await assert.rejects(m.update({}, signal), /fetch failed/);
  assert.equal(pointer(), before);
});

test("interrupted downloads retain their transport cause without retrying or replacing the active pack", async () => {
  for (const source of ["upstream", "pack", "url"]) {
    await isolate({ kb_package: "@private/kb", kb_source: "pack" });
    await m.update({ source: "upstream" }, signal);
    const before = pointer(), active = m.activePack().dir, count = downloads;
    transfer = { mode: "disconnect" };
    const input = { source: source === "url" ? registry["@private/kb"].versions["2.0.0"].dist.tarball : source, force: true };
    try {
      await assert.rejects(m.update(input, signal), (error) => {
        assert.equal(error.code, "HTTP_ERROR");
        assert.deepEqual(error.details, { phase: "download", transport_code: "UND_ERR_SOCKET" });
        return true;
      });
    } finally { transfer = undefined; }
    assert.equal(downloads - count, 1);
    assert.equal(pointer(), before);
    assert.equal(m.activePack().dir, active);
    assert.deepEqual(fs.readdirSync(path.join(state, "kb")).filter((name) => name.startsWith(".")), []);
  }
});

test("download cancellation stays cancelled and preserves the active pack and cleanup", { timeout: 10000 }, async () => {
  for (const source of ["upstream", "pack", "url"]) {
    await isolate({ kb_package: "@private/kb", kb_source: "pack" });
    await m.update({ source: "upstream" }, signal);
    const before = pointer(), active = m.activePack().dir, controller = new AbortController();
    const started = Promise.withResolvers(), closed = Promise.withResolvers();
    transfer = { mode: "stall", started: started.resolve, closed: closed.resolve };
    const selected = source === "url" ? registry["@private/kb"].versions["2.0.0"].dist.tarball : source;
    const updating = m.update({ source: selected, force: true }, controller.signal);
    try {
      await started.promise; controller.abort();
      await assert.rejects(updating, { name: "AbortError" });
      await Promise.race([closed.promise, new Promise((_, reject) =>
        setTimeout(() => reject(new Error("HTTP remained open")), 1500).unref())]);
    } finally { controller.abort(); transfer = undefined; server.closeAllConnections(); }
    assert.equal(pointer(), before);
    assert.equal(m.activePack().dir, active);
    assert.deepEqual(fs.readdirSync(path.join(state, "kb")).filter((name) => name.startsWith(".")), []);
  }
});

test("same-version pointer failure preserves the installed database and caller-owned archives", async () => {
  await isolate();
  const a = await archive("local", "1.0.0", false, "old"), b = await archive("local", "1.0.0", false, "new");
  await m.update({ source: a.file }, signal);
  const before = pointer(), index = path.join(m.activePack().dir, "index.db"), original = fs.readFileSync(index);
  fault.pointer = true;
  try { await assert.rejects(m.update({ source: b.file, force: true }, signal), /injected pointer failure/); }
  finally { fault.pointer = false; }
  assert.equal(pointer(), before);
  assert.deepEqual(fs.readFileSync(index), original);
  const old = new DatabaseSync(index, { readOnly: true });
  try { assert.equal(old.prepare("SELECT doc_title FROM documents").get().doc_title, "old"); }
  finally { old.close(); }
  for (const pack of [a, b]) assert.equal(integrity(fs.readFileSync(pack.file)), pack.dist.integrity);
  await m.update({ source: b.file, force: true }, signal);
  assert.equal(m.activePack().manifest.created_at, "new");
  await m.rollback();
  assert.equal(m.activePack().manifest.created_at, "old");
});

test("corrupt installed knowledge never selects another source or follows an unsafe rollback path", async () => {
  await isolate();
  await m.update({}, signal);
  const file = path.join(state, "kb", "current.json"), before = pointer(), selected = JSON.parse(before);
  const count = downloads;
  try {
    for (const value of ["{", "null", "{}", ...[
      { version: selected.version }, { directory: selected.directory },
      { ...selected, directory: selected.version }, { ...selected, previous: selected.version },
      { ...selected, directory: "../outside" }, { ...selected, previous: "../outside" },
      { ...selected, directory: "absent" }, { ...selected, version: "wrong" }
    ].map(v => JSON.stringify(v))]) {
      fs.writeFileSync(file, value);
      assert.throws(() => m.activePack(), code("INVALID_INPUT"));
      await assert.rejects(m.status(), code("INVALID_INPUT"));
    }
    fs.writeFileSync(file, JSON.stringify({ ...selected, previous: "../outside" }));
    await assert.rejects(m.rollback(), code("INVALID_INPUT"));
    assert.equal(downloads, count);
  } finally { fs.writeFileSync(file, before); }
  assert.equal(m.activePack().manifest.version, selected.version);
});

test("the longest valid version remains readable and protected after adding the installation suffix", async () => {
  await isolate();
  const version = "v".repeat(128);
  const pack = await archive("@private/kb", version, false);
  await m.update({ source: pack.file }, signal);
  assert.equal(m.activePack().manifest.version, version);
  assert.equal((await m.collectStorage(true)).failed, 0);
  assert.equal(m.activePack().manifest.version, version);
});

test("unsafe archive version cannot escape the KB directory or alter the active pack", async () => {
  await isolate(); await m.update({}, signal);
  const before = m.activePack().dir, unsafe = await archive("local", "../../escape", false);
  await assert.rejects(m.update({ source: unsafe.file }, signal), code("INVALID_INPUT"));
  assert.equal(m.activePack().dir, before);
  assert.equal(fs.existsSync(path.join(work, "escape")), false);
});

test("legacy fingerprint is unknown; differing indexed content is local refresh, not official update", async () => {
  await isolate(); await m.update({}, signal);
  const manifestFile = path.join(m.activePack().dir, "manifest.json");
  const legacy = JSON.parse(fs.readFileSync(manifestFile));
  delete legacy.sources.local.content_sha256;
  fs.writeFileSync(manifestFile, JSON.stringify(legacy));
  let s = await m.status(true);
  assert.equal(s.update_available, false); assert.equal(s.local_content.state, "unknown");
  assert.equal(s.local_update_available, null); assert.equal(s.local_refresh_recommended, true);
  assert.equal((await m.update({}, signal)).updated, true);
  assert.equal((await m.status(false)).local_content.state, "unchanged");
  const local = path.join(work, "alternate-knowledge"); fs.mkdirSync(path.join(local, "rules"), { recursive: true });
  fs.writeFileSync(path.join(local, "rules/example.md"), "# Alternate rules\n\nDifferent indexed knowledge.\n");
  const upstream = await archive(upstreamName, "1.3.5-Test.1");
  const built = await m.buildKnowledgePack({ upstream: upstream.dir, out: path.join(work, "alternate-out"), local });
  assert.equal(JSON.parse(fs.readFileSync(path.join(built.dir, "manifest.json"))).sources.local.content_sha256, m.localKnowledgeContentSha256(local));
  await m.update({ source: built.tarball }, signal);
  s = await m.status(true);
  assert.equal(s.update_available, false); assert.equal(s.local_content.state, "changed"); assert.equal(s.local_update_available, true);
  assert.equal((await m.update({}, signal)).updated, true);
  assert.equal((await m.update({}, signal)).updated, false);
});

test("fingerprint includes relative paths/bodies, excludes NOTICE, and indexes runtime exactly once", async () => {
  await isolate();
  const local = path.join(work, "fingerprint"), runtime = path.join(local, "skills/hmos-runtime-fix-skill/references");
  fs.mkdirSync(runtime, { recursive: true }); fs.mkdirSync(path.join(local, "rules"));
  fs.writeFileSync(path.join(runtime, "a.md"), "# Runtime\nbody\n");
  fs.writeFileSync(path.join(local, "rules/NOTICE.md"), "notice");
  const first = m.localKnowledgeContentSha256(local);
  fs.writeFileSync(path.join(local, "rules/NOTICE.md"), "changed notice"); assert.equal(m.localKnowledgeContentSha256(local), first);
  fs.renameSync(path.join(runtime, "a.md"), path.join(runtime, "b.md")); assert.notEqual(m.localKnowledgeContentSha256(local), first);
  const renamed = m.localKnowledgeContentSha256(local);
  fs.writeFileSync(path.join(runtime, "b.md"), "# Runtime\nnew body\n"); assert.notEqual(m.localKnowledgeContentSha256(local), renamed);
  const upstream = await archive(upstreamName, "1.3.5-Test.1");
  const built = await m.buildKnowledgePack({ upstream: upstream.dir, out: path.join(work, "fingerprint-out"), local, version: "1.0.0" });
  assert.equal(built.counts.runtime, 1); assert.equal(built.counts.skills, undefined); assert.equal(built.counts.rules, undefined);
  await m.update({ source: built.tarball }, signal);
  assert.match((await m.read("doc/one")).content, /router navigation official/);
  assert.match((await m.read("runtime/b")).content, /new body/);
  const invalidPkg = JSON.parse(fs.readFileSync(path.join(upstream.dir, "package.json"))); invalidPkg.apiVersion = 2;
  fs.writeFileSync(path.join(upstream.dir, "package.json"), JSON.stringify(invalidPkg));
  await assert.rejects(m.buildKnowledgePack({ upstream: upstream.dir, out: path.join(work, "invalid-out") }), code("INVALID_INPUT"));
});

test("knowledge archives build when the output and system temporary directory are on different volumes", async (t) => {
  await isolate();
  const upstream = await archive(upstreamName, "1.3.5-Test.1"), out = path.join(work, "cross-volume-out");
  const rename = fs.renameSync, link = fs.linkSync;
  const published = [];
  const checkVolume = (source, destination) => {
    const onOutput = (file) => path.resolve(file).startsWith(out + path.sep);
    if (onOutput(source) !== onOutput(destination)) throw Object.assign(new Error("cross-device operation"), { code: "EXDEV" });
  };
  const boundary = t.mock.method(fs, "renameSync", (source, destination) => {
    checkVolume(source, destination);
    if (path.dirname(destination) === out) published.push(path.basename(destination));
    return rename(source, destination);
  });
  const links = t.mock.method(fs, "linkSync", (source, destination) => {
    checkVolume(source, destination);
    return link(source, destination);
  });
  try {
    const built = await m.buildKnowledgePack({ upstream: upstream.dir, out, version: "1.0.0" });
    assert.deepEqual(published, ["1.0.0", "deveco-kb-1.0.0.tgz", "current"]);
    await m.update({ source: built.tarball }, signal);
    assert.match((await m.read("doc/one")).content, /router navigation official/);
    assert.deepEqual(fs.readdirSync(out).filter((name) => name.startsWith(".tmp-")), []);
  } finally { boundary.mock.restore(); links.mock.restore(); }
});

test("integrity and pointer failures preserve active pointer and previous rollback for both sources", async () => {
  await isolate();
  await m.update({ version: "1.3.5-Test.1" }, signal);
  await m.update({ version: "1.3.5-Test.2" }, signal);
  const before = pointer(), active = m.activePack().dir;
  tamper = true;
  await assert.rejects(m.update({ force: true }, signal), code("INTEGRITY_FAILED"));
  await assert.rejects(m.update({ source: "pack", force: true }, signal), code("HTTP_ERROR")); // default unpublished MCP package has no fixture.
  configure({ kb_package: "@private/kb", kb_source: "pack" });
  await assert.rejects(m.update({ force: true }, signal), code("INTEGRITY_FAILED"));
  assert.equal(pointer(), before); assert.equal(m.activePack().dir, active);
  tamper = false; fault.pointer = true;
  try { await assert.rejects(m.update({ source: "upstream", force: true }, signal), /injected pointer failure/); }
  finally { fault.pointer = false; }
  assert.equal(pointer(), before);
  await m.rollback(); assert.equal(m.activePack().manifest.sources.upstream.version, "1.3.5-Test.1");
  assert.deepEqual(fs.readdirSync(path.join(state, "kb")).filter((name) => name.startsWith(".")), []);
});

test('knowledge publication keeps an existing version and pointer intact on validation or publish failure',async(t)=>{
  const upstream=await archive(upstreamName,'1.3.5-Test.1'), out=path.join(work,'publish-safe');
  const first=await m.buildKnowledgePack({upstream:upstream.dir,out,version:'1.0.0'});
  const previous=fs.readFileSync(first.tarball), pointer=fs.readlinkSync(path.join(out,'current'));
  await assert.rejects(m.buildKnowledgePack({upstream:upstream.dir,out,version:'1.0.0'}),{code:'CONFLICT'});
  const rename=fs.renameSync, mock=t.mock.method(fs,'renameSync',(from,to)=>{if(to===path.join(out,'current'))throw new Error('publish failure');return rename(from,to)});
  try{await assert.rejects(m.buildKnowledgePack({upstream:upstream.dir,out,version:'1.0.1'}),/publish failure/)}finally{mock.mock.restore()}
  assert.deepEqual(fs.readFileSync(first.tarball),previous);assert.equal(fs.readlinkSync(path.join(out,'current')),pointer);
  assert.ok(!fs.existsSync(path.join(out,'1.0.1')));
});
