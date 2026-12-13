import { temporaryDirectory } from "../support/workspace.mjs";
// Domain regression tests use an SDK fixture; real patch/UI acceptance is a separate E2E test.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { bundleInputScan } from "../support/input-scan.mjs";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-hot-");
process.env.DEVECO_STATE_DIR = path.join(work, "state");
const fixture = globalThis.__devecoHot = { stamp: "1:2", patch: 3000001, calls: [], fail: false, compile: 0 };
const output = path.join(work, "deveco-hot.mjs");
await bundleInputScan(work);
const m = await importFixture(output, { stdin: { contents: 'export * from "./src/domains/hotreload.ts"; export { hotIdentity, packageBuildReceipt, scanHotProject } from "./src/domains/hotpath.ts"; export { closeAllSessions } from "./src/core/sessions.ts";', resolveDir: root }, plugins: [{ name: "sdk", setup(b) {
  b.onResolve({ filter: /(?:device|proc|toolchain)\.js$/ }, (a) => a.importer.replaceAll("\\", "/").endsWith("/domains/hotreload.ts") ? { path: path.basename(a.path, ".js"), namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: {
    toolchain: `export const toolCommand=()=>({});`,
    proc: `import fs from 'node:fs';import path from 'node:path';export async function run(){const f=globalThis.__devecoHot;f.compile++;if(f.patchOutput){const base=f.patchOutput;fs.mkdirSync(path.dirname(base.hqf),{recursive:true});fs.writeFileSync(base.hqf,'patch');fs.mkdirSync(path.dirname(base.abc),{recursive:true});fs.writeFileSync(base.abc,'abc');f.onCompile?.()}return {code:0,stdout:'',stderr:'',elapsedMs:1}}`,
    device: `import fs from 'node:fs';const f=()=>globalThis.__devecoHot;
      export const resolveTarget=async(target)=>target;export async function installStamp(){return f().stamp};export async function pidOf(){return 123};export async function hdc(){f().calls.push({transfer:true});return {code:0,stdout:'finish',elapsedMs:1}};
      export async function install(target,packages,signal,replace){signal.throwIfAborted();f().calls.push({target,packages:packages.map(p=>fs.readFileSync(p,'utf8')),replace});if(f().fail)throw new Error('install failed');f().patch=f().keepPatch?3000001:0;f().stamp='1:3'};
      export async function shell(target,args){f().calls.push({target,args});return {code:0,stdout:f().query??('bundle name: com.test.hot\\npatch version code: '+f().patch+'\\n'),stderr:''}};`,
  }[a.path] }));
} }] });
after(async () => { await m.closeAllSessions(); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoHot; });
const signal = new AbortController().signal;
async function baseline({ extraSource = false } = {}) {
  Object.assign(fixture, { stamp: "1:2", patch: 3000001, calls: [], fail: false, compile: 0, keepPatch: false, query: undefined, patchOutput: undefined, onCompile: undefined });
  const projectRoot = fs.mkdtempSync(path.join(work, "project-"));
  const project = { root: projectRoot, product: "default", bundleName: "com.test.hot", modules: [{ name: "entry", type: "entry", root: path.join(projectRoot, "entry"), target: "default" }] };
  const source = path.join(project.modules[0].root, "src/main/ets/Index.ets");
  fs.mkdirSync(path.dirname(source), { recursive: true }); fs.writeFileSync(source, "original source");
  if (extraSource) fs.writeFileSync(path.join(path.dirname(source), "Second.ets"), "second baseline");
  fs.writeFileSync(path.join(projectRoot, "build-profile.json5"), JSON.stringify({ app: { products: [{ name: "default" }] } }));
  const identity = m.hotIdentity(await m.scanHotProject(project, signal));
  const packages = ["entry.hap", "shared.hsp"].map((name) => {
    const dir = path.join(projectRoot, "build", name), file = path.join(dir, name);
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, `original ${name}`);
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    fs.writeFileSync(m.packageBuildReceipt(dir), JSON.stringify({ package: name, inputs: identity, sha256 }));
    return { path: file, sha256 };
  });
  await m.recordBaseline(project, "entry", project.bundleName, "owned", signal, packages, { installed: "1:2" });
  const state = path.join(project.modules[0].root, "build/default/intermediates/deveco-mcp-hot.json");
  return { project, source, packages, state, read: () => JSON.parse(fs.readFileSync(state, "utf8")) };
}

test("reset restores immutable original HAP/HSP bytes, verifies patch zero and never rebuilds current edits", async () => {
  const b = await baseline();
  fs.writeFileSync(b.source, "edited source");
  for (const p of b.packages) fs.writeFileSync(p.path, "new build");
  const result = await m.resetHotReload(b.project, "entry", undefined, signal);
  assert.equal(result.reset, true); assert.equal(result.method, "restore_baseline_packages"); assert.equal(result.patch_version, 0);
  assert.deepEqual(fixture.calls, [{ target: "owned", packages: ["original entry.hap", "original shared.hsp"], replace: true }, { target: "owned", args: ["bm", "quickfix", "-q", "-b", "com.test.hot"] }]);
  assert.equal(fixture.compile, 1); assert.equal(fs.readFileSync(b.source, "utf8"), "edited source"); assert.equal(fs.existsSync(b.state), false);
});

test("build identity follows same-size source, resource and HAR edits across a read boundary and reverts with the bytes", async () => {
  const { project, source } = await baseline();
  const files = [source, path.join(project.root, "entry/src/main/resources/rawfile/layout.txt"), path.join(project.root, "dep.har")];
  const bytes = Buffer.alloc(65539, 97), stamp = new Date("2001-01-01T00:00:00Z");
  const write = (file) => { fs.writeFileSync(file, bytes); fs.utimesSync(file, stamp, stamp); };
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    write(file);
  }
  const original = await m.scanHotProject(project, signal), identity = m.hotIdentity(original);
  const reorder = (entries) => Object.fromEntries(Object.entries(entries).reverse());
  assert.equal(m.hotIdentity({ sources: reorder(original.sources), inputs: reorder(original.inputs) }), identity);
  for (const file of files) {
    for (const offset of [0, 65535, 65536, bytes.length - 1]) {
      bytes[offset] = 98;
      write(file);
      assert.notEqual(m.hotIdentity(await m.scanHotProject(project, signal)), identity, `${path.basename(file)} at ${offset}`);
      bytes[offset] = 97;
    }
    write(file);
    assert.equal(m.hotIdentity(await m.scanHotProject(project, signal)), identity);
  }
});

test("an installed patch version belongs to exactly one unambiguous bundle report", async () => {
  const bundle = "com.test.hot", name = `bundle name: ${bundle}`, version = "patch version code: 0";
  for (const newline of ["\n", "\r\n"]) {
    for (const fields of [[name, version], [version, name]]) {
      fixture.query = fields.join(newline);
      assert.equal(await m.installedPatchVersion("owned", bundle, signal), 0);
      for (const extra of ["bundle name: com.other", name, "patch version code: unknown", "patch version code: 3"]) {
        for (let at = 0; at <= fields.length; at++) {
          fixture.query = fields.toSpliced(at, 0, extra).join(newline);
          await assert.rejects(m.installedPatchVersion("owned", bundle, signal), { code: "EFFECT_UNCERTAIN" });
        }
      }
    }
  }
});

test("legacy, wrong-target, replaced-app, changed and missing packages fail before installation", async () => {
  for (const mode of ["legacy", "target", "stamp", "changed", "missing", "directory"]) {
    const b = await baseline(), data = b.read();
    if (mode === "legacy") { delete data.restore; fs.writeFileSync(b.state, JSON.stringify(data)); }
    if (mode === "stamp") fixture.stamp = "1:99";
    if (mode === "directory") { data.restore.directory = "."; fs.writeFileSync(b.state, JSON.stringify(data)); }
    if (["changed", "missing"].includes(mode)) {
      const file = path.join(path.dirname(b.state), data.restore.directory, data.restore.packages[0].file);
      if (mode === "changed") fs.writeFileSync(file, "corrupt"); else fs.rmSync(file);
    }
    await assert.rejects(m.resetHotReload(b.project, "entry", mode === "target" ? "other" : undefined, signal), (e) => ["NOT_FOUND", "CONFLICT"].includes(e.code));
    assert.equal(fixture.calls.length, 0, mode); assert.ok(fs.existsSync(b.state), mode);
  }
});

test("installation failure, unchanged patch and unparseable verification retain the baseline", async () => {
  for (const mode of ["install", "patch", "query"]) {
    const b = await baseline();
    fixture.fail = mode === "install"; fixture.keepPatch = mode === "patch"; fixture.query = mode === "query" ? "error: query failed\npatch version code: 0" : undefined;
    await assert.rejects(m.resetHotReload(b.project, "entry", undefined, signal));
    assert.ok(fs.existsSync(b.state)); assert.ok(fs.existsSync(path.join(path.dirname(b.state), b.read().restore.directory)));
    assert.equal(fixture.calls.filter((c) => c.packages).length, 1); assert.equal(fixture.compile, 1);
  }
});

test("cancelled reset preserves original archive and issues no device mutation", async () => {
  const b = await baseline(), controller = new AbortController(); controller.abort();
  await assert.rejects(m.resetHotReload(b.project, "entry", undefined, controller.signal));
  assert.equal(fixture.calls.length, 0); assert.ok(fs.existsSync(b.state));
});


test("a package changed since installation cannot replace an existing baseline", async () => {
  const b = await baseline(), previous = fs.readFileSync(b.state, "utf8");
  fs.writeFileSync(b.packages[0].path, "changed after install");
  await assert.rejects(m.recordBaseline(b.project, "entry", "com.test.hot", "owned", signal, b.packages, { installed: "1:2" }), { code: "CONFLICT" });
  assert.equal(fs.readFileSync(b.state, "utf8"), previous);
  assert.equal(fs.readdirSync(path.dirname(b.state)).filter((n) => n.startsWith("deveco-mcp-baseline-")).length, 1);
  assert.equal(fixture.compile, 1);
});

test("a source edit after packaging cannot become a baseline for the installed packages", async () => {
  const b = await baseline(), prior = b.read();
  fs.writeFileSync(b.source, "new source after the installed build");
  await assert.rejects(m.recordBaseline(b.project, "entry", b.project.bundleName, "owned", signal, b.packages, { installed: "1:2" }),
    { code: "BASELINE_INCOMPATIBLE" });
  assert.deepEqual(b.read(), prior);
  assert.equal(fixture.compile, 1);
});

function patchOutput(b) {
  fixture.patchOutput = { hqf: path.join(b.project.modules[0].root, "build/default/outputs/default/entry-default-unsigned.hqf"), abc: path.join(b.project.modules[0].root, "build/default/intermediates/patch/default/ets/patch.abc") };
  fixture.query = "apply quick fix successfully";
}
test("explicit patch files advance only sent digests; other edits remain pending", async () => {
  const b = await baseline({ extraSource: true }), second = path.join(path.dirname(b.source), "Second.ets");
  fs.writeFileSync(b.source, "first edit"); fs.writeFileSync(second, "second edit");
  const before = b.read(); patchOutput(b);
  const first = await m.applyHotReload(b.project, "entry", signal, () => {}, { files: [b.source] });
  assert.equal(first.applied, true); assert.equal(b.read().files[second], before.files[second]);
  assert.notEqual(b.read().files[b.source], before.files[b.source]);
  const next = await m.applyHotReload(b.project, "entry", signal, () => {});
  assert.deepEqual(next.files, [path.relative(b.project.root, second)]);
});
test("direct patches reject replaced installations and source races before device mutation", async () => {
  for (const mode of ["reinstalled", "legacy", "moduleTarget", "duringCompile", "sourceRace"]) {
    const b = await baseline(); fs.writeFileSync(b.source, "edit"); const before = b.read(); patchOutput(b);
    if (mode === "moduleTarget") b.project.modules[0].target = "anotherTarget";
    if (mode === "reinstalled") fixture.stamp = "different-install";
    if (mode === "legacy") { delete before.restore; fs.writeFileSync(b.state, JSON.stringify(before)); }
    if (mode === "duringCompile") fixture.onCompile = () => { fixture.stamp = "different-install"; };
    if (mode === "sourceRace") fixture.onCompile = () => fs.writeFileSync(b.source, "new edit while building");
    await assert.rejects(m.applyHotReload(b.project, "entry", signal, () => {}), { code: "CONFLICT" });
    assert.equal(fixture.calls.length, 0, mode); assert.deepEqual(b.read(), before);
  }
});

test("one hot scan tracks file aliases, their targets and contents without trusting mtime", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(work, "links-"));
  const src = path.join(dir, "entry/src/main/ets"), cache = path.join(dir, ".cache");
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(cache);
  const external = path.join(work, "native.a"), other = path.join(work, "also.a");
  fs.writeFileSync(external, "abcd"); fs.writeFileSync(other, "abcd");
  const alias = path.join(cache, "lib.so.1");
  fs.symlinkSync(external, alias);
  fs.symlinkSync("lib.so.1", path.join(cache, "lib.so"));
  fs.symlinkSync(other, path.join(src, "Alias.ets"));
  fs.writeFileSync(path.join(src, "Main.ets"), "const a = 1");
  const scan = () => m.scanHotProject({ root: dir, modules: [] }, signal);
  const first = await scan();
  assert.deepEqual(Object.keys(first.sources).sort(), ["entry/src/main/ets/Alias.ets", "entry/src/main/ets/Main.ets"]);
  assert.equal(first.inputs["entry/src/main/ets/Main.ets"], undefined);
  assert.match(first.inputs["entry/src/main/ets/Alias.ets"], /^link:/);
  const stat = fs.statSync(external);
  fs.writeFileSync(external, "efgh"); fs.utimesSync(external, stat.atime, stat.mtime);
  assert.notEqual((await scan()).inputs[".cache/lib.so"], first.inputs[".cache/lib.so"]);
  fs.unlinkSync(alias); fs.symlinkSync(other, alias);
  assert.notEqual((await scan()).inputs[".cache/lib.so"], first.inputs[".cache/lib.so"]);
  fs.unlinkSync(other);
  await assert.rejects(scan(), { code: "SOURCE_SCAN_FAILED" });
  fs.mkdirSync(other);
  await assert.rejects(scan(), /non-file link/);
});
