// Offline static inspection, using the same project and flow definitions as the tools.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";

const work = workspace("codebase"), project = path.join(work.directory, "project");
after(work.remove);
process.env.DEVECO_CONFIG = path.join(work.directory, "config.json");
const sdk = path.join(work.directory, "studio");
fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ studio: sdk }));
const { inspectCode, inspectProject, localPages } = await importFixture(path.join(work.directory, "read.mjs"), {
  stdin: { resolveDir: path.resolve(import.meta.dirname, "../.."), contents: `
    export { inspectCode, localPages } from "./src/domains/codebase.ts";
    export { inspectProject } from "./src/domains/project.ts";` },
});
const run = (action, input = {}, signal = AbortSignal.timeout(4000)) => inspectCode(action, project, input, signal);
function write(file, content) {
  const target = path.join(project, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}
write("build-profile.json5", { app: { products: [{ name: "default" }, { name: "watch" }] },
  modules: [{ name: "entry", srcPath: "app", targets: [{ name: "default", applyToProducts: ["default"] }] }, { name: "math", srcPath: "lib" }] });
write("AppScope/app.json5", { app: { bundleName: "demo", label: "$string:sum" } });
write("app/src/main/module.json5", { module: { type: "entry", deviceTypes: ["phone"], mainElement: "Main", pages: "$profile:pages" } });
write("app/src/main/resources/base/profile/pages.json", { src: ["pages/Total"] });
write("lib/oh-package.json5", { name: "math", main: "Index.ets" });
write("lib/Index.ets", "export { sum } from './src/Total'");
write("lib/src/Total.ets", "export function sum(a: number) { return a + 1; }\n// sum(9)\nconst txt = 'sum(1)'");
write("app/oh-package.json5", { dependencies: { math_alias: "file:../lib" } });
write("app/src/main/Page.ets", "import { sum } from 'math_alias'\nfunction total(\n  extra: number\n) {\n  return sum(0)\n}\nText($r('app.string.sum')).id('totalView')");
write("app/src/test/Page.test.ets", "import '../main/Page'");
write("app/src/main/resources/base/element/string.json", "{string:[\n{name:'sum', value:'Sum'}]}");
write("app/src/main/resources/base/media/icon.png", "not code");
write("lib/build/ignored.ets", "sum(0)");
write("lib/oh_modules/ignored.ets", "sum(0)");
write(".arkpilot/flows/total-view.json", { version: 2, start: { mode: "attach" }, id: "total-view", name: "Review", app: { bundleName: "demo", module: "entry", ability: "Main" },
  steps: [{ id: "tap", action: "tap", selector: { key: "totalView" } }] });

test("manifest overview, per-product paths, outlines and pagination", async () => {
  const overview = await run("map");
  const entry = overview.modules.find(m => m.name === "entry");
  assert.deepEqual(entry.pages, ["pages/Total"]);
  assert.deepEqual(entry.local_dependencies, { math_alias: "math" });
  assert.equal((await run("map", { product: "watch" })).total, 1);
  const first = await run("map", { file: "math", query: ".ets", limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.next_offset, 1);
  const second = await run("map", { file: "math", query: ".ets", limit: 1, offset: first.next_offset });
  assert.notEqual(first.files[0].file, second.files[0].file);
  assert.equal((await run("map", { file: "lib/src/Total.ets" })).files[0].symbols[0].name, "sum");
  assert.deepEqual((await run("map", { file: "app/src/main/Page.ets" })).files[0].imports, ["math_alias"]);
  assert.equal((await run("map", { query: "*.png" })).total, 1);
  assert.equal((await run("map", { query: "app/**/Page.ets" })).total, 1);
});

test("symbol, caller and resource matches exclude generated files and distinguish a literal", async () => {
  const r = await run("query", { query: "sum" });
  assert.equal(r.counts.definition, 1);
  assert.equal(r.counts.call, 1);
  assert.ok(r.hits.every(h => !h.code && !h.value));
  const detail = await run("query", { query: "sum", include_code: true });
  assert.match(detail.hits.find(h => h.kind === "definition").code, /export function sum/);
  assert.equal(detail.hits.find(h => h.kind === "resource").value, "Sum");
  assert.equal((await run("query", { text: "app.string.sum" })).total, 1);
  assert.equal((await run("query", { query: "$string:sum" })).total, 3);
  assert.equal(r.counts.reference, 2);
  assert.equal(r.hits.find(h => h.kind === "call").caller, "total");
  const refs = await run("query", { query: "$r('app.string.sum')" });
  assert.deepEqual(refs.counts, { resource: 1, resource_use: 2 });
  assert.equal(refs.hits.find(h => h.kind === "resource").line, 2);
  assert.equal((await run("query", { query: "app.media.icon" })).counts.resource, 1);
  assert.equal((await run("query", { file: "math", text: "sum(" })).counts.text, 3);
  assert.equal((await run("query", { query: "sum", offset: 1, limit: 1 })).hits[0].file, r.hits[1].file);
});

test("module queries use the selected product's exact name and stop at nested module roots", async t => {
  const original = fs.readFileSync(path.join(project, "build-profile.json5"), "utf8");
  const profile = JSON.parse(original);
  // Case-insensitive filesystems can return a different directory spelling than the profile.
  fs.mkdirSync(path.join(project, "lib/child"));
  profile.modules.push({ name: "child", srcPath: "lib/CHILD" },
    { name: "wear", srcPath: "lib/wear", targets: [{ name: "default", applyToProducts: ["watch"] }] });
  write("build-profile.json5", profile);
  const files = ["lib/src/child/Page.ets", "lib/CHILD/Page.ets", "lib/wear/Page.ets", "app/Page.ets"];
  for (const file of files) write(file, "Text('收藏')");
  t.after(() => {
    write("build-profile.json5", original);
    for (const file of files) fs.unlinkSync(path.join(project, file));
  });
  const query = module => run("query", { module, text: "收藏", include_code: true });
  const own = await query("math");
  assert.deepEqual(own.hits.map(hit => hit.file), [files[0]]);
  assert.equal(own.hits[0].code, "Text('收藏')");
  assert.deepEqual((await query("child")).hits.map(hit => hit.file), [files[1]]);
  assert.deepEqual((await run("query", { product: "watch", module: "wear", text: "收藏" })).hits.map(hit => hit.file), [files[2]]);
  assert.deepEqual((await run("query", { module: "entry", query: "app.string.sum" })).counts, { resource_use: 1, resource: 1 });
  for (const module of ["", " ", "lib", "lib/src", "Math", "math@default", "wear", "unknown"]) {
    await assert.rejects(query(module), { code: "INVALID_INPUT" }, module);
  }
  for (const conflict of [{ product: "watch" }, { file: "entry" }, { files: [files[3]] }]) {
    await assert.rejects(run("query", { module: "entry", text: "收藏", ...conflict }), { code: "INVALID_INPUT" });
  }
  for (const ambiguous of [{ name: "math", srcPath: "app" }, { name: "alias", srcPath: "lib" }]) {
    write("build-profile.json5", { ...profile, modules: [...profile.modules, ambiguous] });
    await assert.rejects(query("math"), { code: "INVALID_INPUT" });
  }
});

test("explicit query files share one search, preserve order and exclude unrelated matches", async () => {
  const page = "app/src/main/Page.ets", source = "lib/src/Total.ets";
  const files = [source, page, path.resolve(project, source)];
  const symbols = await run("query", { files, query: "sum", include_code: true });
  assert.equal(symbols.candidate_files, 2);
  assert.deepEqual(symbols.counts, { definition: 1, reference: 1, call: 1, resource_use: 1 });
  assert.match(symbols.hits[0].code, /export function sum/);
  const literals = await run("query", { files, text: "sum(", offset: 2, limit: 1, include_code: true });
  assert.equal(literals.total, 4);
  assert.equal(literals.next_offset, 3);
  assert.equal(literals.hits[0].file, source);
  assert.match(literals.hits[0].code, /'sum\(1\)'/);
  const resources = await run("query", { files: ["AppScope/app.json5", "app/src/main/resources/base/element/string.json"],
    query: "app.string.sum", include_code: true });
  assert.deepEqual(resources.counts, { resource_use: 1, resource: 1 });
  assert.equal(resources.hits[1].value, "Sum");
  assert.equal((await run("query", { files: ["app/src/main/resources/base/media/icon.png"], query: "app.media.icon" })).total, 1);
  const manifest = await run("query", { files: ["build-profile.json5"], text: "products", include_code: true });
  assert.ok(manifest.total && manifest.hits.every(h => !("code" in h)));
});

test("explicit query files reject the whole request for invalid or redirected paths", async t => {
  const source = "lib/src/Total.ets", page = "app/src/main/Page.ets";
  const link = path.join(project, "lib/alias.ets"), dir = path.join(project, "lib/alias");
  fs.symlinkSync(path.join(project, source), link);
  fs.symlinkSync(path.join(project, "lib/src"), dir, "junction");
  t.after(() => { fs.unlinkSync(link); fs.unlinkSync(dir); });
  write("outside.ets", "sum(1)");
  write("lib/notes.txt", "sum(1)");
  for (const bad of ["", " ", "../escape.ets", "outside.ets", "lib/notes.txt", "lib/src", "math", "lib/missing.ets",
    "lib/build/ignored.ets", "lib/oh_modules/ignored.ets", "lib/alias.ets", "lib/alias/Total.ets"]) {
    await assert.rejects(run("query", { query: "sum", files: [source, bad] }), { code: "INVALID_INPUT" }, bad);
  }
  for (const input of [{ files: [] }, { files: Array(201).fill(source) }, { files: [source], file: "entry" },
    { files: [source, page], product: "watch" }, { files: [source], text: "sum" }]) {
    await assert.rejects(run("query", { query: "sum", ...input }), { code: "INVALID_INPUT" });
  }
  assert.equal((await run("query", { query: "sum", files: [source], product: "watch" })).total, 1);

  const file = "lib/replaced.ets", target = path.join(project, file);
  write(file, "sum(0)");
  const pending = run("query", { files: [file], text: "sum(", include_code: true });
  fs.unlinkSync(target);
  fs.symlinkSync(path.join(project, "outside.ets"), target);
  t.after(() => fs.unlinkSync(target));
  await assert.rejects(pending, { code: "INVALID_INPUT" });
});

test("literal code excerpts are opt-in, paged and limited to source lines", async t => {
  const file = "lib/src/Example.ets";
  const needle = "search here";
  const prefix = "// " + "a".repeat(520);
  write(file, "// " + needle + "\n" + prefix + needle + "b".repeat(520) + "\n// hidden");
  t.after(() => fs.unlinkSync(path.join(project, file)));
  const locations = await run("query", { file, text: needle, limit: 1 });
  assert.equal(locations.total, 2);
  assert.equal(locations.hits[0].code, undefined);
  const page = await run("query", { file, text: needle, include_code: true, offset: locations.next_offset, limit: 1 });
  assert.equal(page.hits.length, 1);
  const [hit] = page.hits;
  assert.equal(hit.line, 2);
  assert.equal(hit.column, prefix.length + 1);
  assert.ok(hit.code.includes(needle) && hit.code.length <= 256);
  assert.doesNotMatch(hit.code, /hidden/);
  const manifest = await run("query", { file: "build-profile.json5", text: "products", include_code: true });
  assert.ok(manifest.total && manifest.hits.every(h => !("code" in h)));
  await assert.rejects(run("query", { file, text: "  ", include_code: true }), {
    code: "INVALID_INPUT", message: /nonblank.*whole file.*host.*read-only/i,
  });
});

test("impact follows re-exports, local packages, tests and resource users, without running flows", async () => {
  const r = await run("impact", { files: ["lib/src/Total.ets"] });
  assert.deepEqual(r.importers.map(i => i.distance), [1, 2, 3]);
  assert.deepEqual(r.tests, ["app/src/test/Page.test.ets"]);
  assert.deepEqual(r.exposed_modules.sort(), ["entry", "math"]);
  assert.equal((await run("impact", { files: ["app/src/main/Page.ets"] })).flow_candidates.flows[0].id, "total-view");
  const result = await run("impact", { files: ["app/src/main/resources/base/element/string.json"] });
  assert.ok(result.importers.some(i => i.file === "app/src/main/Page.ets" && i.distance === 1));
});

const selectPages = files => localPages(inspectProject(fs.realpathSync(project)), files, AbortSignal.timeout(4000));

test("local preview credits both imports of one page, without counting unrelated or missing files", async t => {
  const page = "app/src/main/ets/pages/Total.ets", format = "app/src/main/ets/Format.ets", library = "lib/src/Total.ets";
  write(page, "import { sum } from 'math_alias'\nimport { format } from '../Format'\nText(format(sum(1)))");
  write(format, "export function format(n: number) { return n.toString() }");
  t.after(() => { for (const file of [page, format]) fs.unlinkSync(path.join(project, file)); });
  for (const files of [undefined, [library], [format], [library, format], [format, library], [page, library]]) {
    const result = await selectPages(files);
    assert.deepEqual(result.variants.map(v => [v.page, v.module, v.device]), [["pages/Total", "entry@default", "phone"]]);
    assert.deepEqual(result.unmeasured, [], JSON.stringify(files));
  }
  const unrelated = "app/src/test/Page.test.ets";
  const partial = await selectPages([library, unrelated]);
  assert.equal(partial.variants.length, 1);
  assert.equal(partial.unmeasured.length, 1);
  assert.ok(partial.unmeasured[0].includes(unrelated));
  assert.deepEqual((await selectPages([unrelated])).variants, []);
  await assert.rejects(selectPages([library, "lib/deleted.ets"]), { code: "EVIDENCE_MISSING" });
});

test("local preview refuses ambiguous targets and external modules before selecting a page", async t => {
  const original = fs.readFileSync(path.join(project, "build-profile.json5"), "utf8");
  t.after(() => write("build-profile.json5", original));
  const profile = JSON.parse(original);
  profile.modules[0].targets.push({ name: "demo" });
  write("build-profile.json5", profile);
  await assert.rejects(selectPages(), { code: "INVALID_INPUT", details: { module: "entry", targets: ["default", "demo"] } });
  profile.modules[0].targets.pop();
  profile.modules.push({ name: "external", srcPath: "../external" });
  write("../external/src/main/module.json5", { module: { name: "external", type: "har" } });
  write("build-profile.json5", profile);
  await assert.rejects(selectPages(), { code: "EVIDENCE_MISSING", details: { skipped: ["external"] } });
});

test("explicit system resources read the selected SDK table as data", async () => {
  const file = path.join(sdk, "sdk/default/openharmony/ets/build-tools/ets-loader/sysResource.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "module.exports.sys = {symbol:{demo_icon:42}};");
  assert.equal((await run("query", { query: "sys.symbol.demo_icon" })).sdk_resource.id, 42);
  assert.equal((await run("query", { query: "sys.symbol.other" })).sdk_resource.found, false);
  fs.writeFileSync(file, "throw new Error('SDK source must not execute')");
  await assert.rejects(run("query", { query: "sys.symbol.demo_icon" }), { code: "CAPABILITY_UNAVAILABLE" });
});

test("scope validation, cancellation, bounded files and fresh on-disk results", async () => {
  await assert.rejects(run("query", { query: "sum", text: "sum" }), { code: "INVALID_INPUT" });
  await assert.rejects(run("query", { query: "sum", file: "../" }), { code: "INVALID_INPUT" });
  await assert.rejects(run("impact", { files: ["lib/deleted.ets"] }), { code: "INVALID_INPUT" });
  await assert.rejects(run("map", {}, AbortSignal.abort()), { name: "AbortError" });
  write("lib/new.ets", "sum(2)");
  assert.equal((await run("query", { query: "sum", file: "math" })).counts.call, 1);
  write("lib/new.ets", " ".repeat(2 * 1024 * 1024 + 1));
  const changed = await run("query", { query: "sum", file: "math" });
  assert.equal(changed.partial, true);
  assert.deepEqual(changed.skipped, ["lib/new.ets"]);
  const selected = await run("query", { query: "sum", files: ["lib/new.ets", "lib/src/Total.ets"] });
  assert.equal(selected.partial, true);
  assert.deepEqual(selected.skipped, ["lib/new.ets"]);
  assert.equal(selected.total, 1);
});
