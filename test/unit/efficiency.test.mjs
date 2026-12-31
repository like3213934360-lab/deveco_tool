import { temporaryDirectory } from "../support/workspace.mjs";
// Efficiency features (batch UI steps, screen diff, incremental preflight, ...): pure logic, no device.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { bundleInputScan, importFixture } from "../support/bundle.mjs";
import { runCheck } from "../../resources/vendor/arkts-check.cjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = temporaryDirectory("deveco-eff-");
process.env.DEVECO_STATE_DIR = path.join(out, "state");
const src = (f) => JSON.stringify(path.join(root, "src", f));
const entry = path.join(out, "entry.ts");
fs.writeFileSync(entry, [
  `export { progressSignature } from ${src("domains/ui-session.ts")};`,
  `export { treeSignature } from ${src("domains/ui.ts")};`,
  `export { screenDiff, stepAction, validateBatchSteps, visibleLabels, nextControls } from ${src("domains/uibatch.ts")};`,
  `export { diffSources, importersOf, sourceIdentity, analysisInputs, changedSources, comparePreflight, rememberSources, refreshSources } from ${src("domains/preflight.ts")};`,
  `export { scanInputs } from ${src("domains/input-scan.ts")};`,
  `export { closeDatabase } from ${src("core/db.ts")};`,
  `export { closeAllSessions } from ${src("core/sessions.ts")};`,
  `export { saveExecutedFlow, readFlow } from ${src("domains/flows.ts")};`,
  `export { parseSourceRefs, resolveRef, locate, snippet, mapPosition, mapBreakpoint } from ${src("domains/sourcemap.ts")};`,
  `export { BuildOutputParser } from ${src("domains/project.ts")};`,
  `export { batchAdvice, noteLaunch, repeatHint } from ${src("domains/repeat.ts")};`,
  `export { decideHot, buildSnapshot, hotIdentity } from ${src("domains/hotpath.ts")};`,
  `export { encodePng, compareGray, settledFrame, annotate, baselinePath } from ${src("domains/visual.ts")};`,
  `export { pngGray } from ${src("domains/ui-media.ts")};`,
  `export { profileOperation } from ${src("domains/ark-profile.ts")};`,
  `export { barEvidence, checkLayout } from ${src("domains/layout.ts")};`,
  `export { checkPreviewLayout, previewTap } from ${src("domains/preview-layout.ts")};`,
  `export { designSkeleton } from ${src("domains/design-skeleton.ts")};`,
  `export { parseComposerFps, mergeFrames, frameStats, perfVerdict, parsePss, composerCoverage } from ${src("domains/perf.ts")};`,
  `export { buildFailureHints, parseCrash } from ${src("domains/diagnose.ts")};`,
  `export { actionReceipt, artifactHint, artifactIds, validateTool } from ${src("server.ts")};`,
].join("\n"));
await bundleInputScan(out);
fs.symlinkSync(path.join(root, "node_modules"), path.join(out, "node_modules"), "junction");
const m = await importFixture(path.join(out, "entry.mjs"), { entryPoints: [entry], nodePaths: [path.join(root, "node_modules")] });
after(async () => {
  await m.closeAllSessions();
  m.closeDatabase();
  fs.rmSync(out, { recursive: true, force: true });
});

test("task deadlines survive shared validation while synchronous UI waits stay bounded", async () => {
  const task = { action: "test", project: "/fixture", kind: "instrument" };
  for (const deadline of [1000, 51999, 52000, 52001, 70000, 120000, 600000, 1800000]) {
    for (const wait of [1000, 55000, 60000]) {
      const input = Object.freeze({ ...task, timeout_ms: deadline, wait });
      const { data } = await m.validateTool("project", input);
      assert.equal(data.timeout_ms, deadline);
      assert.equal(data.wait, Math.min(wait, 55000));
    }
    if (deadline > 120000) continue;
    const assertion = Object.freeze({ visible: { text: "ready" }, timeout_ms: deadline });
    const ui = await m.validateTool("ui", { action: "assert", ...assertion });
    assert.equal(ui.data.timeout_ms, Math.min(deadline, 52000));
    const run = await m.validateTool("run", { action: "build_run", project: "/fixture", assert: assertion });
    assert.equal(run.data.assert.timeout_ms, deadline);
  }
  for (const timeout_ms of [999, 1800001]) await assert.rejects(m.validateTool("project", { ...task, timeout_ms }), { code: "INVALID_INPUT" });
});

test("checker explicit file scopes reject invalid and mixed inputs before check or fix", () => {
  const project = fs.mkdtempSync(path.join(out, "checker-"));
  const source = path.join(project, "Main.ets");
  const original = "let unsafe: any = {};\n";
  fs.writeFileSync(source, original);
  fs.writeFileSync(path.join(project, "notes.txt"), original);
  fs.writeFileSync(path.join(project, "types.d.ets"), original);
  fs.writeFileSync(path.join(project, "types.d.ts"), original);
  fs.mkdirSync(path.join(project, "folder.ets"));
  for (const target of [undefined, source, path.join(project, "missing")]) {
    assert.equal(runCheck({ project: target, fix: true }).errorCode, "INVALID_INPUT");
  }
  const invalidScopes = [[], ["missing.ets"], ["folder.ets"], ["notes.txt"], ["types.d.ets"], ["types.d.ts"], [""], [42], "Main.ets", null];
  for (const files of invalidScopes) for (const fix of [false, true]) {
    const result = runCheck({ project, files, fix });
    assert.equal(result.errorCode, "INVALID_INPUT", JSON.stringify({ files, result }));
    assert.equal(result.summary.fileCount, 0);
    assert.equal(fs.readFileSync(source, "utf8"), original);
    assert.equal(fs.existsSync(path.join(project, ".cache")), false);
  }
  const mixed = runCheck({ project, files: [source, "missing.ets", "notes.txt"], fix: true });
  assert.equal(mixed.errorCode, "INVALID_INPUT");
  assert.deepEqual(mixed.details.invalid_files.map((entry) => entry.file), ["missing.ets", "notes.txt"]);
  assert.equal(fs.readFileSync(source, "utf8"), original);
});

let seq = 0;
const node = (type, text, rect, extra = {}) => ({
  i: seq++, parent: null, depth: 1, id: null, type, key: extra.key ?? null, text, rect: { x1: rect[0], y1: rect[1], x2: rect[2], y2: rect[3] },
  clickable: extra.clickable ?? false, enabled: true, visible: true, checked: extra.checked ?? null, selected: null, focused: null,
  bundle: extra.bundle ?? "com.app", window: null, page: null,
});

test("screenDiff: page navigation lists the new page top-down and marks it navigated", () => {
  const home = [node("Text", "首页", [0, 0, 100, 50]), node("Text", "工具", [0, 60, 100, 110], { clickable: true }), node("Text", "我的", [0, 120, 100, 170]), node("Text", "推荐", [0, 180, 100, 230])];
  const tool = [node("Text", "选择壁纸", [0, 0, 100, 50]), node("Button", "本地导入", [0, 60, 100, 110], { clickable: true }), node("Text", "风景", [0, 120, 100, 170]), node("Text", "全部", [0, 70, 50, 90])];
  const d = m.screenDiff(home, tool);
  assert.equal(d.changed, true);
  assert.equal(d.kind, "navigated");
  assert.deepEqual(d.added, ['Text "选择壁纸"', 'Button "本地导入" clickable', 'Text "全部"', 'Text "风景"']);
  assert.equal(d.removed.length, 4);
});

test("screenDiff: a dialog over the page is an update, a toggle is a state change, no-op is none", () => {
  const page = [node("Text", "A", [0, 0, 10, 10]), node("Text", "B", [0, 20, 10, 30]), node("Text", "C", [0, 40, 10, 50]), node("Toggle", "", [0, 60, 10, 70], { key: "sw", checked: false })];
  const dialog = [...page, node("Text", "确定删除?", [0, 80, 10, 90]), node("Button", "取消", [0, 100, 10, 110], { clickable: true })];
  assert.equal(m.screenDiff(page, dialog).kind, "updated");
  const toggled = page.map((n) => (n.key === "sw" ? { ...n, checked: true } : n));
  const s = m.screenDiff(page, toggled);
  assert.equal(s.changed, true);
  assert.equal(s.kind, "state");
  assert.deepEqual([s.added, s.removed], [[], []]);
  assert.deepEqual(m.screenDiff(page, page), { changed: false, added: [], removed: [], kind: "none" });
});

test("continuing a task ignores only a passive status clock tick and never relaxes frame validation", () => {
  const node = { bundle: "com.ohos.sceneboard", window: "bar", focused: false, clickable: false };
  const time = minute => [
    { ...node, i: 0, parent: null, key: "StatusBarBridgeView", text: "" },
    { ...node, i: 1, parent: 0, type: "Row", text: "14, :, " + minute },
    { ...node, i: 2, parent: 1, type: "Text", text: minute },
  ];
  const before = time("58"), after = time("59");
  assert.equal(m.progressSignature(before), m.progressSignature(after));
  assert.notEqual(m.treeSignature(before), m.treeSignature(after));
  for (const attrs of [{ bundle: "example.app" }, { focused: true }, { clickable: true }]) {
    const change = nodes => nodes.map(n => ({ ...n, ...attrs }));
    assert.notEqual(m.progressSignature(change(before)), m.progressSignature(change(after)));
  }
  for (const change of [{ window: "other" }, { text: "Allow once" }, { enabled: false }, { covered_by: { extent: "full" } }])
    assert.notEqual(m.progressSignature(before), m.progressSignature([...after.slice(0, 2), { ...after[2], ...change }]));
  assert.notEqual(m.progressSignature(before.slice(1)), m.progressSignature(after.slice(1)));
});

test("screenDiff: output is bounded (10 per side + counts)", () => {
  const many = Array.from({ length: 30 }, (_, i) => node("Text", `item${i}`, [0, i * 10, 10, i * 10 + 5]));
  const d = m.screenDiff([], many);
  assert.equal(d.added.length, 10);
  assert.equal(d.more_added, 20);
  assert.ok(JSON.stringify(d).length < 1024);
});

test("visibleLabels: app content first, status bar skipped", () => {
  const nodes = [
    node("Text", "12:30", [0, 0, 50, 20], { bundle: "com.ohos.systemui" }),
    node("Text", "选择壁纸", [0, 30, 100, 60]), node("Button", "本地导入", [0, 70, 100, 90], { clickable: true }),
    node("Row", "", [0, 100, 100, 120], { key: "layout-only" }),
  ];
  assert.deepEqual(m.visibleLabels(nodes), ['Text "选择壁纸"', 'Button "本地导入" clickable']);
});

test("stepAction: selector point wins; missing inputs are reported by op", () => {
  assert.deepEqual(m.stepAction({ op: "click", x: 1, y: 2 }, { x: 50, y: 60 }), { action: "click", x: 50, y: 60 });
  assert.deepEqual(m.stepAction({ op: "input", text: "你好" }, { x: 5, y: 6 }), { action: "input", x: 5, y: 6, text: "你好", append: undefined });
  assert.deepEqual(m.stepAction({ op: "clear_text", x: 5, y: 6 }), { action: "clear_text", x: 5, y: 6 });
  for (const op of ["clear_text", "input"]) {
    const field = { key: "Field" };
    assert.deepEqual(m.stepAction({ op, selector: field, ...(op === "input" && { text: "test" }) }, { x: 5, y: 6 }).selector, field);
  }
  assert.deepEqual(m.stepAction({ op: "key", keys: ["ctrl", "a"] }), { action: "keys", keys: ["ctrl", "a"] });
  assert.deepEqual(m.stepAction({ op: "scroll", direction: "down" }), { action: "scroll", direction: "down", speed: undefined });
  assert.throws(() => m.stepAction({ op: "scroll", direction: "down", scroll_offset: 1300 }), /Only scroll_find uses scroll_offset/);
  assert.deepEqual(m.stepAction({ op: "scroll", direction: "up", selector: { key: "nested" } }), { action: "scroll", direction: "up", speed: undefined, selector: { key: "nested" } });
  for (const extra of [{ op: "click", x: 1, y: 2, x2: 4 }, { op: "key", key: "Back", x: 1, y: 2 },
    { op: "wait", x: 1 }, { op: "click", x: 1, y: 2, idle_ms: 1 }])
    assert.throws(() => m.validateBatchSteps([extra]), { code: "INVALID_INPUT" });
  assert.throws(() => m.stepAction({ op: "click" }), /click needs selector or x,y/);
  assert.throws(() => m.stepAction({ op: "swipe", x: 1, y: 2 }), /x,y,x2,y2/);
});

test("build snapshots track source bytes, ignoring generated profiles and timestamp changes", () => {
  const proj = fs.mkdtempSync(path.join(out, "pf-"));
  const write = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  write("entry/src/main/ets/pages/Index.ets", "a");
  write("entry/src/main/ets/pages/Other.ets", "b");
  write("entry/BuildProfile.ets", "gen");
  write("entry/build/generated/X.ets", "x");
  write("entry/oh_modules/lib/Y.ets", "y");
  write("entry/src/main/ets/types.d.ts", "declare");
  const { sources: first, inputs } = m.buildSnapshot(proj);
  assert.deepEqual(Object.keys(inputs), ["entry/src/main/ets/types.d.ts"]);
  assert.deepEqual(Object.keys(first).sort(), ["entry/src/main/ets/pages/Index.ets", "entry/src/main/ets/pages/Other.ets"]);
  // Touch without changing content (what hvigor does to generated files): not a change.
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(proj, "entry/src/main/ets/pages/Other.ets"), later, later);
  write("entry/BuildProfile.ets", "gen2");
  const touched = m.buildSnapshot(proj);
  assert.deepEqual(m.diffSources(first, touched.sources), []);
  assert.deepEqual(touched.inputs, inputs);
  assert.equal(m.sourceIdentity(first), m.sourceIdentity(touched.sources));
  assert.equal(m.sourceIdentity(first), m.sourceIdentity(Object.fromEntries(Object.entries(first).reverse())));
  // A real edit and a new file are changes.
  write("entry/src/main/ets/pages/Index.ets", "a2");
  write("entry/src/main/ets/pages/New.ets", "n");
  const edited = m.buildSnapshot(proj).sources;
  assert.deepEqual(m.diffSources(first, edited), ["entry/src/main/ets/pages/Index.ets", "entry/src/main/ets/pages/New.ets"]);
  assert.notEqual(m.sourceIdentity(first), m.sourceIdentity(edited));
  fs.rmSync(path.join(proj, "entry/src/main/ets/pages/Index.ets"));
  const removed = m.buildSnapshot(proj).sources;
  assert.deepEqual(m.diffSources(edited, removed), ["entry/src/main/ets/pages/Index.ets"]);
  assert.notEqual(m.sourceIdentity(edited), m.sourceIdentity(removed));
});

test("preflight: importers of a changed file are checked too (relative imports)", () => {
  const proj = fs.mkdtempSync(path.join(out, "imp-"));
  const put = (f, s) => { fs.mkdirSync(path.dirname(path.join(proj, f)), { recursive: true }); fs.writeFileSync(path.join(proj, f), s); };
  put("entry/src/main/ets/pages/Helper.ets", "export function twice(n: number): number { return n * 2 }\n");
  put("entry/src/main/ets/pages/Index.ets", "import { twice } from './Helper';\n");
  put("entry/src/main/ets/view/Card.ets", "import { twice } from '../pages/Helper';\n");
  put("entry/src/main/ets/view/Other.ets", "import { x } from '@ohos/lib';\n");
  put("entry/src/main/ets/model/Index.ets", "export const a = 1\n");
  put("entry/src/main/ets/view/UsesModel.ets", "import { a } from '../model';\n");
  const all = Object.keys(m.buildSnapshot(proj).sources);
  assert.deepEqual(m.importersOf(proj, ["entry/src/main/ets/pages/Helper.ets"], all).sort(), ["entry/src/main/ets/pages/Index.ets", "entry/src/main/ets/view/Card.ets"]);
  assert.deepEqual(m.importersOf(proj, ["entry/src/main/ets/model/Index.ets"], all), ["entry/src/main/ets/view/UsesModel.ets"], "directory import resolves to Index");
  assert.deepEqual(m.importersOf(proj, [], all), []);
  const changed = ["entry/src/main/ets/pages/Helper.ets"];
  assert.throws(() => m.importersOf(proj, changed, ["gone.ets"]), { code: "ENOENT" });
  assert.deepEqual(m.importersOf(proj, changed, ["entry/src/main/ets/pages/Index.ets", "gone.ets"], 1), ["entry/src/main/ets/pages/Index.ets"]);
});

test("parseSourceRefs: debug, release-bundle, normalized OHM and compiler locations; system frames skipped", () => {
  const text = [
    "Stacktrace:",
    "    at onClick (entry/src/main/ets/pages/Index.ets:25:13)",
    "    at anonymous (entry|entry|1.0.0|src/main/ets/pages/Index.ts:30:5)",
    "    at f (@normalized:N&&&Toolbox/src/main/ets/tool/Page&1.0.0:12:5)",
    "    at g (/system/lib/foo.ts:1:1)",
    "    at h (oh_modules/lib/x.ets:4:4)",
    "WARN: ArkTS:WARN File: /proj/features/Toolbox/src/main/ets/x/Page.ets:12:5",
    "10-01 12:30:45.123  1234  1234 I A0/tag: ok 10:23",
    "    at onClick (entry/src/main/ets/pages/Index.ets:25:13)",
  ].join("\n");
  const refs = m.parseSourceRefs(text);
  assert.deepEqual(refs.map((r) => [r.module ?? null, r.rel, r.line, r.column]), [
    [null, "entry/src/main/ets/pages/Index.ets", 25, 13],
    ["entry", "entry/src/main/ets/pages/Index.ts", 30, 5],
    [null, "Toolbox/src/main/ets/tool/Page.ets", 12, 5],
    [null, "/proj/features/Toolbox/src/main/ets/x/Page.ets", 12, 5],
  ]);
});

test("locate: module names map to module folders, .ts frames find .ets sources, snippet marks the line", () => {
  const proj = fs.mkdtempSync(path.join(out, "src-"));
  const file = path.join(proj, "features/Toolbox/src/main/ets/tool/Page.ets");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
  const project = { root: proj, modules: [{ name: "Toolbox", root: path.join(proj, "features/Toolbox") }, { name: "entry", root: path.join(proj, "entry") }] };
  const found = m.locate("at f (Toolbox|Toolbox|1.0.0|src/main/ets/tool/Page.ts:12:5)\nat g (entry/src/main/ets/Missing.ets:1:1)", project);
  assert.equal(found.length, 1);
  assert.equal(found[0].file, "features/Toolbox/src/main/ets/tool/Page.ets");
  assert.equal(found[0].line, 12);
  assert.deepEqual(found[0].snippet, []);
  assert.match(found[0].mapping_note, /unverified/);
  const direct = m.locate("features/Toolbox/src/main/ets/tool/Page.ets:12:5", project);
  assert.ok(direct[0].snippet.some(line => line === ">   12 | line 12"));
  // Paths outside the project are never read.
  assert.equal(m.resolveRef({ rel: "/etc/hosts", line: 1 }, project), undefined);
  assert.deepEqual(m.locate("no locations here", project), []);
  assert.deepEqual(m.locate("x.ets:1:1", undefined), []);
});

test("stack-frame syntax preserves module names that start with a location label", () => {
  for (const module of ["entry", "interface", "Atlas", "FilePicker"]) {
    const rel = `${module}/src/main/ets/Page.ets`;
    for (const frame of [rel, rel.replaceAll("/", "\\"), `${module}|${module}|1.0|src/main/ets/Page.ets`, `@normalized:N&&&${rel}&1.0`]) {
      for (const label of ["", "File:", "at:", "in:"]) {
        const [ref] = m.parseSourceRefs(`at open (${label}${frame}:2:3)`);
        assert.deepEqual([ref?.rel, ref?.line, ref?.column], [rel, 2, 3], label + frame);
      }
    }
  }
});

test("source map readers distinguish missing data, invalid maps and ambiguous project files", () => {
  const root = fs.mkdtempSync(path.join(out, "map-read-"));
  const modules = ["entry", "other"].map(name => ({name, root: path.join(root, name), target: "default"}));
  const project = { root, product: "default", modules };
  const key = "entry|entry|1.0.0|src/main/ets/Page.ts", stack = key + ":1:1";
  const file = path.join(modules[0].root, "src/main/ets/Page.ets");
  const map = path.join(modules[0].root, "build/default/intermediates/loader_out/default/ets/sourceMaps.map");
  fs.mkdirSync(path.dirname(map), {recursive:true});
  for (const mod of modules) {
    const dir = path.join(mod.root, "src/main/ets");
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, "Page.ets"), mod.name);
  }
  assert.match(m.locate(stack, project)[0].mapping_note, /unverified/);
  assert.deepEqual(m.locate("src/main/ets/Page.ets:1:1", project), []);
  assert.deepEqual(m.locate("unknown|unknown|1|src/main/ets/Page.ts:1:1", project), []);
  assert.deepEqual(m.locate("/other-build/src/main/ets/Page.ets:1:1", project), []);
  for (const bad of ["{", "[]", JSON.stringify({[key]: {mappings: "AAAA"}}), JSON.stringify({[key]: {sources:["Page.ets"], mappings:"AAAA"}}),
    ...["AAAA!", "g", "AA", "ACAA", "ADAA", "AADA", "AAAA,,EAAA", "gggggggA"].map(mappings =>
      JSON.stringify({[key]: {version:3, sources:["entry/src/main/ets/Page.ets"], mappings}}))]) {
    fs.writeFileSync(map, bad);
    assert.throws(() => m.locate(stack, project), {code:"SOURCE_MAP_INVALID"}, bad);
    assert.throws(() => m.mapBreakpoint(key, project, file, 1), {code:"SOURCE_MAP_INVALID"}, bad);
  }
  fs.rmSync(map); fs.mkdirSync(map);
  assert.throws(() => m.locate(stack, project), {code:"SOURCE_MAP_INVALID"});
});

test("each explicit unmapped source-map interval ends the previous original location", () => {
  const first = { sources: ["Page.ets"], mappings: "EAAA" };
  assert.equal(m.mapPosition(first, 1, 1), undefined, "an explicit column before the first mapping has no original position");
  assert.deepEqual(m.mapPosition(first, 1), { source: "Page.ets", line: 1, column: 1 }, "line-only lookup retains the first statement");
  // Three generated segments at columns 1, 3 and 5. Each mapped one advances the source line.
  for (let mask = 0; mask < 8; mask++) {
    const mapped = [0, 1, 2].map(i => Boolean(mask & (1 << i)));
    const segments = mapped.map((hasSource, i) => (i === 0 ? "A" : "E") + (hasSource ? "ACA" : ""));
    const map = { sources: ["Page.ets"], mappings: segments.join(",") };
    for (let column = 1; column <= 6; column++) {
      const slot = Math.floor((column - 1) / 2);
      const line = 1 + mapped.slice(0, slot + 1).filter(Boolean).length;
      const expected = mapped[slot] ? { source: "Page.ets", line, column: 1 } : undefined;
      assert.deepEqual(m.mapPosition(map, 1, column), expected, `mapping ${map.mappings}, column ${column}`);
    }
  }
});

test("source maps: compiled .ts frames map back to the .ets line (release-bundle stacks)", () => {
  // Generated line 1 -> source line 1; line 2 empty; line 3: col 0 -> src line 5 col 4, col 10 -> src line 6 col 2.
  // VLQ: "AAAA" = [0,0,0,0]; "AAIJ" = [0,0,+4,-? ]... build it explicitly.
  const enc = (n) => { let v = n < 0 ? (-n << 1) | 1 : n << 1, s = ""; do { let d = v & 31; v >>>= 5; if (v) d |= 32; s += "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[d]; } while (v); return s; };
  const seg = (...xs) => xs.map(enc).join("");
  const map = { sources: ["entry/src/main/ets/pages/Index.ets"], mappings: [seg(0, 0, 0, 0), "", `${seg(0, 0, 4, 4)},${seg(10, 0, 1, -2)}`].join(";") };
  assert.deepEqual(m.mapPosition(map, 1, 1), { source: "entry/src/main/ets/pages/Index.ets", line: 1, column: 1 });
  assert.deepEqual(m.mapPosition(map, 3, 5), { source: "entry/src/main/ets/pages/Index.ets", line: 5, column: 5 });
  assert.deepEqual(m.mapPosition(map, 3, 41), { source: "entry/src/main/ets/pages/Index.ets", line: 6, column: 3 });
  assert.equal(m.mapPosition(map, 2, 1), undefined, "unmapped line");
  // locate() uses the project's loader_out source map for "module|module|ver|src/....ts" frames.
  const proj = fs.mkdtempSync(path.join(out, "map-"));
  const ets = path.join(proj, "entry/src/main/ets/pages/Index.ets");
  fs.mkdirSync(path.dirname(ets), { recursive: true });
  fs.writeFileSync(ets, Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"));
  const mapsDir = path.join(proj, "entry/build/default/intermediates/loader_out/default/ets");
  fs.mkdirSync(mapsDir, { recursive: true });
  fs.writeFileSync(path.join(mapsDir, "sourceMaps.map"), JSON.stringify({ "entry|entry|1.0.0|src/main/ets/pages/Index.ts": { version: 3, ...map } }));
  const later = new Date(Date.now() + 60000); fs.utimesSync(path.join(mapsDir, "sourceMaps.map"), later, later);
  const found = m.locate("at aboutToAppear (entry|entry|1.0.0|src/main/ets/pages/Index.ts:3:41)", { root: proj, product: "default", modules: [{ name: "entry", root: path.join(proj, "entry"), target: "default" }] });
  assert.equal(found[0].file, "entry/src/main/ets/pages/Index.ets");
  assert.equal(found[0].line, 6);
  assert.equal(found[0].mapped_from, "entry/src/main/ets/pages/Index.ts:3:41");
  assert.equal(found[0].stale, undefined);
});

test("build parser: a failed signing step reports the signer's cause, not just 'Tools execution failed'", () => {
  // MyStarRing on 2026-10-01: the debug certificate expired at 15:36.
  const log = [
    "> hvigor \u001b[91mERROR: Failed :phone:default@SignHap... \u001b[39m",
    "> hvigor \u001b[91mERROR: Tools execution failed.",
    "10-01 20:20:46.862  ERROR - The certificate has expired! NotAfter: Thu Oct 01 15:36:53 CST 2026",
    "10-01 20:20:47.109  ERROR - ",
    "ERROR: 11013002 Certificate format is incorrect, please check your appCertFile parameter.",
    "Error Message: The certificate has expired! NotAfter: Thu Oct 01 15:36:53 CST 2026",
    "> hvigor \u001b[91mERROR: BUILD FAILED in 5 s 937 ms \u001b[39m",
  ];
  const p = new m.BuildOutputParser("/proj");
  for (const l of log) p.line(l);
  const r = p.finish();
  const errors = r.diagnostics.filter((d) => d.severity === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "11013002");
  assert.match(errors[0].message, /certificate has expired/);
  assert.deepEqual(r.failed_tasks, ["phone:default@SignHap"]);
  assert.ok(m.buildFailureHints(errors).some((h) => /expired.*sign action=auto force=true/.test(h)));
  // Without a coded cause the generic line is still reported (never an empty error list).
  const q = new m.BuildOutputParser("/proj");
  for (const l of [log[0], log[1], log[6]]) q.line(l);
  assert.deepEqual(q.finish().diagnostics.map((d) => d.message), ["Tools execution failed. (phone:default@SignHap)"]);
});

test("a live frame never replaces checkpoint images or reuses their gallery position", () => {
  const overview = { data: "gallery", mime: "image/png" }, live = { data: "frame", mime: "image/jpeg" };
  const receipt = { gallery: [{ image: 1, tile: 1 }, { image: 1, tile: 2 }], _checkpointImages: [overview] };
  const combined = m.actionReceipt({ ...receipt, _image: live, frame: { frame_id: "current" } });
  assert.deepEqual(combined._image, [overview, live]);
  assert.equal(combined.frame.image, 2);
  assert.equal(combined.gallery[0].image, 1);
  assert.ok(!("_checkpointImages" in combined));
  assert.deepEqual(m.actionReceipt({ ...receipt, status: "running" })._image, [overview]);
  assert.deepEqual(m.actionReceipt({ ...receipt, observation_error: {} })._image, [overview]);
});

test("warm screens get one batching hint after repeated singles or a fixed sleep without learning a path", () => {
  const tap = { op: "click", selector: { text: "private-label" } };
  const single = (target = "warm", bundle = "app") => m.batchAdvice(target, bundle, [tap]);
  assert.equal(m.batchAdvice("warm", undefined, [tap]), undefined);
  assert.equal(m.batchAdvice("warm", "app", [tap, { op: "wait", selector: tap.selector }]), undefined);
  assert.equal(single(), undefined);
  assert.equal(single("other"), undefined);
  const hint = single();
  assert.match(hint, /smart=auto.*assert.*manual_setup.*Do not repeat/);
  assert.match(hint, /checkpoints.*screenshots=all/);
  assert.doesNotMatch(hint, /private-label/);
  assert.equal(single(), undefined);
  const repeated = [tap, tap].map(({ selector }) => ({ action: { action: "click" }, selector }));
  assert.equal(m.repeatHint("warm", "app", repeated), undefined);
  m.noteLaunch("warm", "app");
  assert.equal(m.repeatHint("warm", "app", repeated), undefined);
  assert.equal(single("warm", "newapp"), undefined);
  assert.match(m.batchAdvice("other", "app2", [tap, { op: "wait", ms: 300 }, tap]), /selector waits/);
  const point = { op: "click", x: 0, y: 2345 }, timed = [point, { op: "wait", ms: 200 }, tap];
  assert.equal(m.batchAdvice("warm", "newapp", [point]), undefined);
  const visual = m.batchAdvice("warm", "newapp", timed);
  assert.match(visual, /observe smart=frame.*act smart=frame.*session_id.*frame_id.*image pixels/);
  assert.doesNotMatch(visual, /2345|private-label/);
  assert.equal(m.batchAdvice("warm", "newapp", timed), undefined);
  assert.equal(m.batchAdvice("warm", undefined, timed), undefined);
  const swipe = [{ op: "swipe", x: 200, y: 600, x2: 200, y2: 100 }, { op: "wait", ms: 300 }];
  assert.match(m.batchAdvice("swipe", "app", swipe), /observe smart=frame.*manual_setup on act only/);
  assert.equal(m.batchAdvice("swipe", "app", swipe), undefined);
  assert.equal(m.batchAdvice("swipe", "app", timed), undefined, "same visual guidance was already sent");
});

test("repeat detection: the same opening taps after a relaunch are suggested once, with exact selectors", () => {
  const tools = { text: "工具", text_match: "exact", clickable: true }, gif = { text: "视频转 GIF", text_match: "exact" };
  const click = selector => ({ action: { action: "click" }, selector });
  const taps = (target, path) => m.repeatHint(target, "app", path.map(click));
  m.noteLaunch("d1", "app");
  assert.equal(taps("d1", [tools, gif]), undefined, "first walk: nothing to compare with");
  m.noteLaunch("d1", "app");
  assert.equal(taps("d1", [tools]), undefined, "one tap is not a path");
  const s = taps("d1", [gif]);
  assert.deepEqual(s.steps, [{ op: "click", selector: tools }, { op: "click", selector: gif }]);
  assert.match(s.note, /then_flow/);
  m.noteLaunch("d1", "app");
  assert.equal(taps("d1", [tools, gif]), undefined, "suggested only once");
  m.noteLaunch("d2", "app");
  assert.equal(taps("d2", [tools, gif]), undefined);
  m.noteLaunch("d2", "app");
  assert.equal(taps("d2", [tools, undefined, gif, tools, gif]), undefined, "do not learn a suffix");
  m.noteLaunch("d1", "app");
  assert.equal(taps("d1", [{ text: "我的" }, gif]), undefined);
});

test("reusable prefixes preserve selector waits and stop at app changes or any text action", () => {
  const tap = key => ({ action: { action: "click" }, selector: { key } });
  const wait = { action: { action: "wait" }, selector: { key: "Ready" }, timeoutMs: 1280 };
  const path = [tap("Open"), wait, tap("Next")];
  for (const action of ["input", "type", "clear_text", "key", "swipe"]) {
    m.noteLaunch(action, "app");
    assert.equal(m.repeatHint(action, "app", path), undefined);
    m.noteLaunch(action, "app");
    assert.equal(m.repeatHint(action, "app", [{ action: { action, text: "secret" } }, ...path]), undefined);
    assert.equal(m.repeatHint(action, "app", path), undefined);
    m.noteLaunch(action, "app");
    const suggestion = m.repeatHint(action, "app", path);
    assert.deepEqual(suggestion.steps[1], { op: "wait", selector: { key: "Ready" }, timeout_ms: 1280 });
    assert.equal(JSON.stringify(suggestion).includes("secret"), false);
  }
  m.noteLaunch("phone", "first");
  m.repeatHint("phone", "first", path);
  m.noteLaunch("phone", "first");
  assert.equal(m.repeatHint("phone", "second", path), undefined);
  m.noteLaunch("phone", "second");
  assert.equal(m.repeatHint("phone", "second", path), undefined);
});

test("auto hot reload: only provably equivalent changes are quick-fixed; every other case says why", () => {
  const src = { "products/phone/src/main/ets/pages/Index.ets": "a", "features/tools/src/main/ets/A.ets": "b" };
  const i1 = { "products/phone/src/main/resources/base/element/string.json": "r1" };
  const modules = [{ name: "phone", target: "phoneTarget" }, { name: "tools", target: "default" }];
  const state = { product: "phoneProduct", moduleTarget: "phoneTarget", modules, module: "phone", moduleRoot: "/p/products/phone", target: "D", install: "100:200", build_identity: "proven-build", sources: src, inputs: i1 };
  const now = (o = {}) => ({ product: "phoneProduct", moduleTarget: "phoneTarget", modules, module: "phone", target: "D", install: "100:200", running: true, sources: src, inputs: i1, moduleRel: "products/phone", ...o });
  for (const selection of [{ product: "watchProduct" }, { module: "watch" }, { moduleTarget: "watchTarget" }]) {
    assert.equal(m.decideHot(state, now(selection)).unchanged, undefined);
    assert.match(m.decideHot(state, now(selection)).reason, /build product, module or module target changed/);
  }
  const edit = { ...src, "products/phone/src/main/ets/pages/Index.ets": "c" };
  for (const selection of [modules.slice(0, 1), [...modules, { name: "extra", target: "default" }], [modules[0], { name: "tools", target: "custom" }]]) {
    for (const sources of [src, edit]) {
      const decision = m.decideHot(state, now({ modules: selection, sources }));
      assert.equal(decision.hot, false); assert.equal(decision.unchanged, undefined);
      assert.match(decision.reason, /module selection/);
    }
  }
  assert.equal(m.decideHot(state, now({ modules: [...modules].reverse() })).unchanged, true);
  assert.match(m.decideHot({ ...state, modules: undefined }, now()).reason, /baseline/);
  assert.deepEqual(m.decideHot(state, now({ sources: edit })), { hot: true, files: ["products/phone/src/main/ets/pages/Index.ets"] });
  assert.equal(m.decideHot(state, now()).unchanged, true, "nothing changed: relaunch only");
  const reason = (s, n) => m.decideHot(s, n).reason;
  assert.match(reason(undefined, now()), /no quick-fix baseline/);
  assert.match(reason({ ...state, install: "" }, now()), /no quick-fix baseline/);
  assert.equal(m.decideHot({ ...state, build_identity: undefined }, now()).unchanged, undefined, "older unproved state must not skip a build");
  assert.match(reason(state, now({ target: "E", sources: edit })), /another device/);
  assert.match(reason(state, now({ install: "100:300", sources: edit })), /reinstalled/);
  assert.match(reason(state, now({ running: false, sources: edit })), /not running/);
  assert.match(reason(state, now({ inputs: { "products/phone/src/main/resources/base/element/string.json": "r2" }, sources: edit })), /resources, manifests or dependencies changed \(products\/phone\/src\/main\/resources/);
  // Only content, independent of object identity and timestamps, determines reuse.
  assert.equal(m.decideHot(state, now({ inputs: { "products/phone/src/main/resources/base/element/string.json": "r1" } })).unchanged, true);
  assert.match(reason({ ...state, inputs: "legacy-digest" }, now()), /no quick-fix baseline/, "old state format is ignored");
  assert.match(reason(state, now({ sources: { ...src, "products/phone/src/main/ets/pages/New.ets": "n" } })), /added/);
  assert.match(reason(state, now({ sources: { "features/tools/src/main/ets/A.ets": "b" } })), /deleted/);
  assert.match(reason(state, now({ sources: { ...src, "features/tools/src/main/ets/A.ets": "z" } })), /outside module phone/);
  assert.equal(m.decideHot(state, now({ sources: { ...src, "features/tools/src/main/ets/A.ets": "b" } })).unchanged, true);
});

test("perf: composer timestamps -> fps, percentiles and jank, independent of the idle refresh rate", () => {
  const dump = ["", "----RenderService----", "The fps of screen [Id:0] is:", ...Array.from({ length: 5 }, (_, i) => String(32380167659063 - i * 8333333)), ""].join("\n");
  assert.equal(m.parseComposerFps(dump).length, 5);
  // 1 s of smooth 120 Hz, then a 3-frame hitch, then smooth again; a 2 s idle pause between gestures.
  const t0 = 1e12, frame = 1e9 / 120, series = [];
  let t = t0;
  for (let i = 0; i < 120; i++) series.push((t += frame));
  series.push((t += 4 * frame)); // 33 ms gap: 3 frames missed
  for (let i = 0; i < 60; i++) series.push((t += frame));
  t += 2e9; // idle
  for (let i = 0; i < 60; i++) series.push((t += frame));
  const merged = m.mergeFrames(series.slice(0, 150), series.slice(100)); // overlapping polls
  assert.equal(merged.length, series.length);
  const s = m.frameStats(merged, 60); // the device reported 60 Hz (idle reading): 120 Hz is inferred
  assert.equal(s.refresh_hz, 120);
  assert.equal(s.janky_frames, 1);
  assert.equal(s.missed_frames, 3);
  assert.ok(s.avg_fps > 115 && s.avg_fps < 120, String(s.avg_fps));
  assert.equal(s.frame_ms.p50, 8.33);
  assert.equal(s.frame_ms.max, 33.3);
  assert.equal(m.perfVerdict(s), "smooth");
  const bad = []; t = t0;
  for (let i = 0; i < 100; i++) bad.push((t += i % 4 === 0 ? 4 * frame : frame));
  assert.equal(m.perfVerdict(m.frameStats(bad, 120)), "janky");
  assert.equal(m.frameStats([t0, t0 + frame], 120), undefined, "too few frames: no verdict");
  assert.equal(m.parseComposerFps(dump.replace("Id:0", "Id:1")), undefined);
  assert.equal(m.parseComposerFps(dump + dump.replace("Id:0", "Id:1")), undefined);
  assert.equal(m.parseComposerFps(dump.replace("32380167659063", "malformed")), undefined);
  assert.equal(m.parsePss("order:45 pss=900413\norder:46 refreshrate=60"), 900413);
});

test("composer coverage requires overlapping histories and exposes empty or disjoint windows", () => {
  assert.equal(m.composerCoverage([[], [1, 2, 3], [3, 4, 5]]).status, "overlapping");
  assert.equal(m.composerCoverage([[1, 2, 3]]).status, "insufficient");
  assert.equal(m.composerCoverage([[1, 2], [3, 4]]).status, "gaps");
  assert.equal(m.composerCoverage([[1, 2], [], [2, 3]]).gaps[0].reason, "empty_window_after_frames");
  assert.deepEqual(m.composerCoverage([[3, 2, 1, 1], [4, 3]]).windows[0], { poll: 0, frames: 3, first_ns: 1, last_ns: 3 });
});

test("frame order and duplicate timestamps cannot create or remove evidence of overlap", () => {
  const stamps = [100, 200, 300];
  const members = mask => stamps.filter((_, i) => mask & (1 << i));
  for (let left = 0; left < 8; left++) for (let right = 0; right < 8; right++) {
    const windows = [members(left), members(right)];
    const reordered = windows.map(frames => [...frames, ...frames].reverse());
    const coverage = m.composerCoverage(windows);
    const status = left === 0 ? "insufficient" : left & right ? "overlapping" : "gaps";
    assert.equal(coverage.status, status, JSON.stringify(windows));
    assert.deepEqual(m.composerCoverage(reordered), coverage);
    assert.deepEqual(m.mergeFrames(...reordered), members(left | right));
  }
});

test("profiler cleanup runs independently after cancellation and preserves completed input on capture failure", async () => {
  const calls = [], cancel = new AbortController();
  const rpc = async (method, signal) => { calls.push(method); signal.throwIfAborted(); return {}; };
  await assert.rejects(m.profileOperation(rpc, 77, async () => {
    cancel.abort();
    cancel.signal.throwIfAborted();
  }, 5, cancel.signal), { name: "AbortError" });
  assert.deepEqual(calls, ["Profiler.enable", "Profiler.start", "Profiler.stop", "Profiler.disable"]);
  for (const failure of ["Profiler.start", "Profiler.stop", "Profiler.disable", "empty profile"]) {
    let sent = 0;
    calls.length = 0;
    const result = m.profileOperation(async (method, signal) => {
      await rpc(method, signal);
      if (method === failure) throw new Error("VM rejected " + method);
      return {};
    }, 77, async () => ({ taps: ++sent }), 5, new AbortController().signal);
    if (failure === "Profiler.start") {
      await assert.rejects(result, /VM rejected/);
      assert.equal(sent, 0);
      assert.deepEqual(calls, ["Profiler.enable", "Profiler.start", "Profiler.disable"]);
    } else {
      const measured = await result;
      assert.equal(measured.cpu_error.code, failure === "empty profile" ? "EVIDENCE_MISSING" : "DEVICE_CLEANUP_FAILED");
      assert.equal(measured.value.taps, 1); assert.equal(sent, 1);
      assert.equal(calls.at(-1), "Profiler.disable");
    }
  }
});

test("flow snapshots wait for matching frames without accepting continuous motion or global dimming", async () => {
  const page = { width: 48, height: 60, gray: new Uint8Array(48 * 60).fill(255) };
  const dim = { ...page, gray: page.gray.map(() => 100) };
  const scroll = { ...page, gray: page.gray.slice() };
  scroll.gray.fill(25, 600, 780);
  const frames = [scroll, page, page];
  const result = await m.settledFrame(async () => frames.shift());
  assert.equal(result.stability.samples, 3);
  assert.equal(result.current, page);
  let reads = 0;
  await assert.rejects(m.settledFrame(async () => ++reads % 2 ? page : dim), e => e.code === "VISUAL_UNSTABLE");
  assert.equal(reads, 4);
  const stop = new AbortController();
  await assert.rejects(m.settledFrame(async () => { stop.abort(); return page; }, stop.signal), { name: "AbortError" });
});

test("visual: PNG round trip, unchanged screen = same, a moved card = one boxed region; bars ignored", () => {
  const W = 120, H = 240;
  const screen = (card = { x: 20, y: 60 }, clock = 0) => {
    const g = new Uint8Array(W * H).fill(240);
    for (let y = 0; y < 10; y++) for (let x = 0; x < W; x++) g[y * W + x] = clock; // status bar (top 6 %)
    for (let y = card.y; y < card.y + 40; y++) for (let x = card.x; x < card.x + 50; x++) g[y * W + x] = 40;
    return { width: W, height: H, gray: g };
  };
  const a = screen();
  const png = m.encodePng(W, H, a.gray);
  assert.deepEqual(m.pngGray(png), a, "grayscale round trip");
  // The RGB annotation decodes with the generic decoder too.
  assert.equal(m.pngGray(m.annotate(a, [{ x: 0, y: 20, w: 30, h: 30 }])).width, W);
  assert.deepEqual(m.compareGray(a, screen({ x: 20, y: 60 }, 255)), { changed_ratio: 0, regions: [] }, "clock change in the status bar is ignored");
  const moved = m.compareGray(a, screen({ x: 20, y: 150 }));
  assert.ok(moved.changed_ratio > 0.05);
  assert.equal(moved.regions.length, 2, "old and new position are separate regions");
  const r = moved.regions.find((x) => x.y >= 130);
  assert.ok(r.x <= 20 && r.x + r.w >= 70 && r.y <= 150 && r.y + r.h >= 190, JSON.stringify(r));
  assert.throws(() => m.compareGray(a, { width: 10, height: 10, gray: new Uint8Array(100) }), /differ in size/);
  // The whole screen dimmed by 40 levels (display dimming / night mode): a global shift, not a change.
  const dim = { width: W, height: H, gray: a.gray.map((v) => Math.max(0, v - 40)) };
  const g = m.compareGray(a, dim);
  assert.deepEqual([g.changed_ratio, g.global_shift, g.brightness_delta], [0, true, -40]);
  // Dimmed AND the card moved: the move is still found.
  const dimMoved = screen({ x: 20, y: 150 }); for (let i = 0; i < dimMoved.gray.length; i++) dimMoved.gray[i] = Math.max(0, dimMoved.gray[i] - 40);
  const gm = m.compareGray(a, dimMoved);
  assert.equal(gm.global_shift, true);
  assert.equal(gm.regions.length, 2);
  // A different page that happens to be darker overall is NOT a global shift (structure differs).
  const other = { width: W, height: H, gray: new Uint8Array(W * H).fill(60) };
  for (let y = 100; y < 220; y++) for (let x = 10; x < 110; x++) other.gray[y * W + x] = 200;
  const go = m.compareGray(a, other);
  assert.ok(go.changed_ratio > 0.1, JSON.stringify(go).slice(0, 120));
  assert.match(m.baselinePath("/p", "gif-page", "VYG-AL00"), /\.arkpilot[\\/]baselines[\\/]gif-page@VYG-AL00\.png$/);
  const name = "flow-" + "a".repeat(64);
  assert.equal(path.basename(m.baselinePath("/p", name, "m")), name + "@m.png");
  assert.throws(() => m.baselinePath("/p", "a".repeat(81), "m"), /baseline name/);
  assert.throws(() => m.baselinePath("/p", "../x", "m"), /baseline name/);
});

test("bar checks isolate the chosen visible application and actual edge windows", () => {
  const scope = { display: 1, bundle: "com.app" }, screen = { width: 360, height: 800 };
  const win = { visible: true, display: 1, id: 2, type: 1, focused: true, bounds: [0, 0, 360, 800] };
  const strip = { ...win, focused: false, type: 2108, id: 3, bounds: [0, 0, 360, 40] };
  const windows = [win, strip, { ...strip, type: 2111, id: 4, bounds: [0, 780, 360, 20] },
    { ...strip, id: 5, type: 2111, bounds: win.bounds }, { ...strip, id: 6, display: 0 }, { ...strip, id: 7, visible: false }];
  const node = (i, y) => ({ i, parent: null, type: "Text", text: "internal", visible: true, bundle: "com.app", window: "2",
    rect: { x1: 0, y1: y, x2: 160, y2: y + 18 }, source: { file: "Main.ets", line: i } });
  const page = [node(1, 56)], items = [...page, node(2, 5), node(3, 780), { ...node(4, 5), window: "9" },
    { ...node(5, 5), bundle: "other" }, { ...node(6, 0), covered_by: { node: 7, type: "Dialog", extent: "full" } },
    { ...node(8, 60), type: "Scroll", text: "", rect: { x1: 0, x2: 360, y1: 60, y2: 780 } },
    { ...node(9, 5), parent: 8 }, { ...node(10, 780), parent: 8 }];
  const bars = m.barEvidence(windows, screen, scope, items, "unmerged");
  const report = m.checkLayout(page, { w: 360, h: 800 }, { bars });
  assert.equal(report.passed, false);
  assert.equal(report.counts.system_bar, 2);
  assert.deepEqual(report.bar_check.bands.map(b => b.id), [3,4]);
  assert.equal(report.bar_check.checked, 3);
  assert.deepEqual(report.issues.map(i => i.source.line), [2,3]);
  assert.doesNotMatch(JSON.stringify(report), /internal/);
  const safe = m.barEvidence(windows, screen, { display: 1, window: 2 }, page, "inspector");
  assert.equal(m.checkLayout(page, { w: 360, h: 800 }, { bars: safe }).passed, true);
  const absent = m.barEvidence([win], screen, scope, page, "unmerged");
  const unknown = m.checkLayout(page, { w: 360, h: 800 }, { bars: absent });
  assert.equal(unknown.passed, false);
  assert.equal(unknown.bar_check.status, "unavailable");
});

test("layout rules: off-screen, overlapping targets, clipped/collapsed text; scrollers and tab bars are not bugs", () => {
  let id = 0;
  const n = (type, rect, extra = {}) => ({ i: id++, parent: extra.parent ?? null, depth: 1, id: null, type, key: extra.key ?? "", text: extra.text ?? "",
    rect: rect ? { x1: rect[0], y1: rect[1], x2: rect[2], y2: rect[3] } : null, clickable: extra.clickable ?? false, enabled: true, visible: true,
    checked: null, selected: null, focused: null, bundle: extra.bundle ?? "com.app", window: null, page: null });
  const screen = { w: 1000, h: 2000 };
  const root = n("Column", [0, 0, 1000, 2000]);
  const ok = [root, n("Button", [100, 100, 400, 260], { parent: root.i, text: "确定", clickable: true })];
  assert.deepEqual(m.checkLayout(ok, screen, { density: 3 }), { passed: true, checked: 1, checked_unit: "nodes", density_source: "device", counts: {}, issues: [] });
  const invalid = ["金额 NaN 元", "-Infinity", "undefined", "[object Object]", "${label}", "$string:key", "Nancy", "nullification"].map(
    text => n("Text", [0, 0, 100, 30], { text }));
  assert.equal(m.checkLayout(invalid, screen).passed, true);
  const detected = m.checkLayout(invalid, screen, { text_checks: true });
  assert.equal(detected.counts.placeholder, 6); assert.equal(detected.passed, false);
  assert.doesNotMatch(JSON.stringify(detected.issues), /金额/);
  // A system dialog in front (no app element): no verdict instead of a false pass.
  const covered = m.checkLayout([n("Text", [0, 0, 100, 50], { text: "允许通知？", bundle: "com.ohos.notificationdialog" })], screen, { bundle: "com.app" });
  assert.equal(covered.passed, false);
  assert.match(covered.error, /nothing was checked/);

  const row = n("Row", [0, 300, 1000, 400]);
  const list = n("List", [0, 0, 1000, 2000]);
  const bar = n("Stack", [0, 1800, 1000, 2000], { clickable: true }); // unlabelled tab-bar background
  const nodes = [
    root, row, list, bar,
    n("Text", [900, 310, 1200, 390], { parent: row.i, text: "很长的标题被挤出屏幕" }), // off screen + clipped by row
    n("Button", [100, 500, 400, 650], { text: "A", clickable: true }),
    n("Button", [150, 520, 450, 660], { text: "B", clickable: true }), // overlaps A
    n("Text", [10, 700, 10, 760], { text: "看不见" }), // collapsed
    n("Text", [0, 2100, 500, 2200], { parent: list.i, text: "滚动区里的下一项" }), // below the fold inside a List: fine
    n("Column", [100, 1850, 300, 1990], { parent: bar.i, text: "首页", clickable: true }), // tab over its bar: fine
    n("Image", [600, 500, 660, 560], { key: "close", clickable: true }), // 20x20 vp
  ];
  const r = m.checkLayout(nodes, screen, { density: 3 });
  assert.equal(r.passed, false);
  assert.deepEqual(r.counts, { offscreen: 1, collapsed: 1, tiny_target: 1, overlap: 1, clipped: 1 });
  assert.equal(r.issues.find((x) => x.rule === "overlap").other, 'Button "B"');
  assert.equal(r.issues.find((x) => x.rule === "tiny_target").detail, "20x20 vp");
  // tiny targets alone are advice, not a failure; other bundles are ignored.
  assert.equal(m.checkLayout([root, nodes.at(-1)], screen, { density: 3 }).passed, true);
  assert.equal(m.checkLayout(nodes, screen, { bundle: "com.other" }).issues.length, 0);
});

const previewViewport = { width: 540, height: 1080, dpi: 240 };
const previewTree = (...$children) => ({ $type: "root", width: "540.000000", height: "1080.000000", $resolution: "1.500000", $children });
const previewNode = ($ID, $type, $rect, attrs = {}, ...$children) => ({
  $ID, $type, $rect, $children,
  $debugLine: JSON.stringify({ $line: `entry/src/main/ets/pages/Index.ets(${$ID}:5)`, $packageName: "entry" }),
  $attrs: { visibility: "Visibility.Visible", opacity: 1, enabled: true, touchable: true,
    hitTestBehavior: "HitTestMode.Default", responseRegion: [], id: "private sample id", content: "private sample label", ...attrs },
});

test("Previewer tap takes either an authored id or an explicit coordinate pair", async () => {
  const validate = step => m.validateTool("project", {
    project: "/fixture", action: "preview", page: "pages/Index", preview_steps: [{ op: "tap", ...step }],
  });
  for (const step of [{ id: "save" }, { x: 0, y: 0 }]) {
    const { data } = await validate(step);
    assert.deepEqual(data.preview_steps, [{ op: "tap", ...step }]);
  }
  for (const step of [{}, { x: 1 }, { y: 2 }, { id: "" }, { id: "save", x: 1 }, { id: "save", x: 1, y: 2 }])
    await assert.rejects(validate(step), { code: "INVALID_INPUT" });
});

test("Previewer rejects unsafe Button targets and never infers id from label, node number or old position", () => {
  const button = previewNode(7, "Button", "10,40,120,60", { id: "save", label: "Save" });
  const tap = (...nodes) => m.previewTap(previewTree(...nodes), previewViewport, "save");
  const column = (attrs, ...children) => previewNode(1, "Column", "0,0,540,1080", attrs, ...children);
  assert.deepEqual(tap(column({}, button)), { x: 70, y: 70 });
  assert.deepEqual(tap({ ...button, $ID: 9, $rect: "200,160,80,60" }), { x: 240, y: 190 });
  for (const id of ["7", "Save", "missing"]) assert.equal(m.previewTap(previewTree(button), previewViewport, id), "UI_NOT_FOUND");
  assert.equal(tap(button, { ...button, $ID: 9 }), "UI_AMBIGUOUS");
  assert.equal(tap(button, previewNode(9, "Text", "60,65,40,30")), "UI_AMBIGUOUS");
  assert.equal(tap(previewNode(9, "Column", "0,0,60,60", {}, button)), "UI_NO_BOUNDS");
  for (const $rect of [undefined, "10,40,0,30", "480,0,120,60"]) assert.equal(tap({ ...button, $rect }), "UI_NO_BOUNDS");
  for (const attrs of [{ visibility: "Visibility.Hidden" }, { opacity: 0 }, { touchable: false }, { enabled: false }, { hitTestBehavior: "HitTestMode.None" }]) {
    assert.equal(tap(column(attrs, button)), "UI_ACTION_FAILED");
    assert.equal(tap({ ...button, $attrs: { ...button.$attrs, ...attrs } }), "UI_ACTION_FAILED");
  }
  assert.equal(tap({ ...button, $attrs: { ...button.$attrs, responseRegion: ["custom"] } }), "UI_ACTION_FAILED");
  assert.equal(tap({ ...button, $type: "Text" }), "UI_ACTION_FAILED");
  assert.equal(m.previewTap(previewTree(button), { ...previewViewport, dpi: 320 }, "save"), "UI_OBSERVATION_FAILED");
});

test("Previewer measures visible boxes, flags ambiguous zeros and edge crops for review and retains no sample text", () => {
  const tree = previewTree(
    previewNode(7, "Row", "195,40,150,90", { clip: "true" }, previewNode(8, "Text", "195,63,300,45")),
    previewNode(12, "Text", "0,0,0,0"),
    previewNode(14, "Button", "246,274,48,36"),
    previewNode(19, "Button", "227,370,86,60"), previewNode(21, "Button", "230,370,81,60"),
    previewNode(23, "Text", "465,442,75,28", { width: "100.00vp" }));
  const result = m.checkPreviewLayout(tree, previewViewport, true);
  assert.equal(result.checked, 6);
  assert.equal(result.anomaly, true);
  assert.equal(result.geometry_count, 3);
  assert.deepEqual(result.geometry.map(x => x.rule), ["tiny_target", "overlap", "clipped"]);
  assert.equal(result.geometry[0].detail, "32x24 vp");
  assert.deepEqual(result.geometry[1].other_bounds, [230, 370, 311, 430]);
  assert.deepEqual(result.geometry[2].bounds, [195, 63, 495, 108]);
  assert.equal(result.geometry[2].element, "Text #8 entry/src/main/ets/pages/Index.ets(8:5)");
  assert.deepEqual(result.review.map(x => x.rule), ["collapsed", "offscreen"]);
  assert.deepEqual(result.unverified, ["unclipped_bounds", "hit_regions", "glyph_clipping"]);
  assert.doesNotMatch(JSON.stringify(result), /private sample|passed/);
});

test("Previewer counts all geometry findings before limiting examples, independent of review order", () => {
  const tiny = previewNode(1, "Button", "10,10,12,12");
  const row = previewNode(2, "Row", "195,40,150,90", {}, previewNode(3, "Text", "195,63,300,45"));
  for (const n of [7, 8, 9, 25]) {
    const zeros = Array.from({ length: n }, (_, i) => previewNode(10 + i, "Text", "0,0,0,0"));
    for (const nodes of [[tiny, ...zeros, row], [...zeros, tiny, row]]) {
      const result = m.checkPreviewLayout(previewTree(...nodes), previewViewport, true);
      assert.equal(result.geometry_count, 2);
      assert.deepEqual(result.geometry.map(issue => issue.rule), ["tiny_target", "clipped"]);
      assert.equal(result.review.length, 6);
      assert.equal(result.more, n + 2 - 8);
    }
    const reviewOnly = m.checkPreviewLayout(previewTree(previewNode(1, "Column", "90,90,420,660", {}, ...zeros)), previewViewport, true);
    assert.equal(reviewOnly.geometry_count, 0);
    assert.equal(reviewOnly.geometry, undefined);
    assert.equal(reviewOnly.review.length, Math.min(n, 8));
    assert.equal(reviewOnly.more ?? 0, Math.max(0, n - 8));
  }
  const many = previewTree(...Array.from({ length: 11 }, (_, i) => previewNode(i, "Button", `0,${i * 40},20,20`)));
  const result = m.checkPreviewLayout(many, previewViewport, true);
  assert.equal(result.geometry_count, 11);
  assert.equal(result.geometry.length, 8);
  assert.equal(result.more, 3);
});

test("Previewer ignores hidden and scrolling controls, explicit ellipses, custom hit areas and parent-child stacking", () => {
  const tree = previewTree(
    previewNode(1, "Row", "0,0,300,40", { visibility: "Visibility.Hidden" }, previewNode(2, "Text", "0,0,0,0")),
    previewNode(3, "Text", "0,0,0,0", { visibility: "Visibility.None" }),
    previewNode(4, "Text", "0,0,0,0", { opacity: 0 }),
    previewNode(5, "List", "0,300,540,200", {}, previewNode(6, "Text", "501,450,39,100", { width: "120vp" }), previewNode(7, "Text", "0,0,0,0")),
    previewNode(8, "Text", "240,234,60,28", { maxLines: "1", textOverflow: "TextOverflow.Ellipsis" }),
    previewNode(9, "Button", "205,120,30,30", { responseRegion: [JSON.stringify({ width: "44vp", height: "44vp" })] }),
    previewNode(10, "Button", "200,100,100,100", {}, previewNode(11, "Button", "200,100,70,70")),
    previewNode(12, "Button", "200,100,48,48", { enabled: false }));
  const result = m.checkPreviewLayout(tree, previewViewport, true);
  assert.equal(result.checked, 4);
  assert.equal(result.anomaly, false);
  assert.equal(result.geometry, undefined);
  assert.equal(result.review, undefined);
});

test("Previewer bounds the receipt and distinguishes unverified layout evidence from malformed responses", () => {
  const text = previewNode(1, "Text", "10,100,50,20");
  const tree = previewTree(text);
  for (const [input, sync, reason] of [
    [tree, false, "frame_sync"], [{ ...tree, height: "540" }, true, "viewport_mismatch"],
    [{ ...tree, $resolution: "2" }, true, "density_mismatch"], [previewTree(), true, "no_nodes"],
    [previewTree(previewNode(2, "Text", "0,0,0,0", { isLayoutDirtyMarked: true })), true, "pending_render"],
  ]) {
    const result = m.checkPreviewLayout(input, previewViewport, sync);
    assert.equal(result.checked, 0);
    assert.deepEqual(result.unverified, [reason]);
    assert.equal(result.passed, undefined);
  }
  const uncertain = m.checkPreviewLayout({ ...previewTree(previewNode(2, "Button", "0,0,25,20"),
    previewNode(3, "Text", "0,0,0,0", { visibility: undefined }), { ...text, $rect: undefined }), $resolution: undefined }, previewViewport, true);
  assert.equal(uncertain.anomaly, false);
  assert.ok(uncertain.unverified.includes("density") && uncertain.unverified.includes("incomplete_nodes"));
  for (const invalid of [{}, { ...tree, $children: {} }, previewTree(null),
    previewTree({ ...text, $rect: "0,0,-1,0" }), previewTree({ ...text, $rect: "0,0,,20" })])
    assert.throws(() => m.checkPreviewLayout(invalid, previewViewport, true), { code: "PREVIEW_TREE_INVALID" });
  const many = previewTree(...Array.from({ length: 11 }, (_, i) => previewNode(i, "Text", "0,0,0,0")));
  const limited = m.checkPreviewLayout(many, previewViewport, true);
  assert.equal(limited.review.length, 8);
  assert.equal(limited.more, 3);
});

test("layout overlap agrees with occupied pixels and preserves the ordered issue prefix", () => {
  const screen = { w: 40, h: 40 };
  // Move one box through exact contact, the 30% boundary, and containment on both sweep axes.
  for (let dx = 0; dx <= 10; dx++) for (let dy = 0; dy <= 6; dy++) {
    const boxes = [[0, 0, 10, 6], [dx, dy, dx + 10, dy + 6], [2, 3, 7, 7], [1, 1, 10, 6], [2, 0, 3, 16]];
    const targets = boxes.map((r, i) => node("Button", "", r, { key: String(i), clickable: true }));
    targets[3].parent = targets[0].i;
    const pixels = boxes.map(([x1, y1, x2, y2]) => {
      const cells = new Set();
      for (let x = x1; x < x2; x++) for (let y = y1; y < y2; y++) cells.add(x + y * screen.w);
      return cells;
    });
    for (const ordered of [targets, [...targets].reverse()]) {
      const expected = [];
      for (const [i, a] of ordered.entries()) for (const b of ordered.slice(i + 1)) {
        if (a.parent === b.i || b.parent === a.i) continue;
        const p = pixels[Number(a.key)], q = pixels[Number(b.key)];
        const shared = [...p].filter(cell => q.has(cell)).length;
        if (10 * shared > 3 * Math.min(p.size, q.size)) expected.push([`Button key=${a.key}`, `Button key=${b.key}`]);
      }
      for (const limit of [0, 1, 3, expected.length]) {
        const result = m.checkLayout(ordered, screen, { min_target_vp: 0, limit });
        assert.equal(result.passed, expected.length === 0);
        assert.equal(result.counts.overlap ?? 0, expected.length);
        assert.equal(result.more ?? 0, Math.max(0, expected.length - limit));
        assert.deepEqual(result.issues.map(issue => [issue.element, issue.other]), expected.slice(0, limit));
      }
    }
  }
});

test("hot path inputs: resources compared by content", () => {
  const proj = fs.mkdtempSync(path.join(out, "in-"));
  const f = path.join(proj, "entry/src/main/resources/base/element/string.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "{}");
  fs.writeFileSync(path.join(proj, "entry/src/main/ets.ets"), "code");
  const a = m.buildSnapshot(proj).inputs;
  assert.deepEqual(Object.keys(a), ["entry/src/main/ets.ets", "entry/src/main/resources/base/element/string.json"]);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(f, later, later);
  assert.deepEqual(m.diffSources(a, m.buildSnapshot(proj).inputs), [], "touched, same content");
  fs.writeFileSync(f, '{"x":1}');
  assert.deepEqual(m.diffSources(a, m.buildSnapshot(proj).inputs), ["entry/src/main/resources/base/element/string.json"]);
  const previousTime=fs.statSync(f), baseline=m.buildSnapshot(proj).inputs;
  fs.writeFileSync(f,'{"y":2}');fs.utimesSync(f,previousTime.atime,previousTime.mtime);
  assert.deepEqual(m.diffSources(baseline,m.buildSnapshot(proj).inputs),["entry/src/main/resources/base/element/string.json"],"restored mtime must not hide a same-size edit");
  const har = fs.mkdtempSync(path.join(out, "external-har-"));
  const externalSource = path.join(har, "src/main/ets/Index.ets");
  fs.mkdirSync(path.dirname(externalSource), { recursive: true });
  fs.writeFileSync(externalSource, "old");
  const withHar = m.buildSnapshot(proj, [har]).inputs;
  const key = path.relative(proj, externalSource).split(path.sep).join("/");
  const legacy = { ...withHar, [key]: "1000,1000:3:c00dbbc9dadfbe1e" }; // SHA-1 prefix of "old"
  assert.deepEqual(m.diffSources(legacy, withHar), [key], "timestamp-based stamps cannot identify the current build");
  assert.notEqual(m.sourceIdentity(legacy), m.sourceIdentity(withHar));
  assert.deepEqual(m.diffSources(withHar, a).filter(file => file === key), [key], "removed input");
  fs.writeFileSync(externalSource, "new");
  assert.deepEqual(m.diffSources(withHar, m.buildSnapshot(proj, [har]).inputs), [key]);
});

test("packaging hashes the same bytes and signing profile as the hot-reload baseline", async () => {
  const project = fs.mkdtempSync(path.join(out, "digest-"));
  for (const size of [0, 1, 65535, 65536, 65537, 196609]) {
    const bytes = Buffer.alloc(size, 42), name = size + ".bin";
    fs.writeFileSync(path.join(project, name), bytes);
    assert.equal(m.buildSnapshot(project).inputs[name], createHash("sha256").update(bytes).digest("hex"));
  }
  fs.writeFileSync(path.join(project, "Page.ets"), "export const value = 1;");
  fs.writeFileSync(path.join(project, "build-profile.json5"), "{temporary:true}");
  const hot = { kind: "hot_identity", project, externalModules: [] };
  const expected = m.hotIdentity(m.buildSnapshot(project), "{}");
  assert.equal(await m.scanInputs({ ...hot, restoredProfile: "{}" }), expected);
  assert.notEqual(await m.scanInputs(hot), expected);
  fs.writeFileSync(path.join(project, "65537.bin"), Buffer.alloc(65537, 43));
  assert.notEqual(await m.scanInputs({ ...hot, restoredProfile: "{}" }), expected);
});

test("preflight rechecks unchanged SDK roots with errors but never narrows a dependency change", async () => {
  const project = fs.mkdtempSync(path.join(out, "dependency-"));
  const library = "libs/shared/src/main/ets/Helper.ts", main = "Page.ets";
  fs.mkdirSync(path.dirname(path.join(project, library)), { recursive: true });
  fs.writeFileSync(path.join(project, library), "export const broken: string = 1;");
  fs.writeFileSync(path.join(project, main), "export const value = 1;");
  fs.writeFileSync(path.join(project, "Consumer.ts"), "import { value } from './Page';");
  fs.writeFileSync(path.join(project, "Reader.ts"), "import { broken } from './libs/shared/src/main/ets/Helper';");
  const initial = await m.changedSources(project);
  assert.ok(initial.expectedProjectFiles.includes(library));
  await m.rememberSources(project, initial.snapshot, [library]);
  assert.deepEqual((await m.changedSources(project)).files, ["Reader.ts", library]);
  const identity = m.sourceIdentity(initial.snapshot);
  const refresh = () => m.refreshSources(project, identity, {}, undefined, new AbortController().signal);
  assert.equal(await refresh(), undefined);
  fs.writeFileSync(path.join(project, main), "export const value = 2;");
  const changed = await refresh();
  assert.deepEqual(changed.files, ["Consumer.ts", main, "Reader.ts", library]);
  assert.equal((await m.changedSources(project, 2)).files, undefined);
  await m.rememberSources(project, changed.snapshot, [library, "missing.ts"]);
  assert.equal((await m.changedSources(project)).files, undefined);
  await m.rememberSources(project, changed.snapshot, [library]);
  fs.writeFileSync(path.join(project, library), "export const broken: string = 'fixed';");
  assert.equal((await refresh()).files, undefined);
});

test("preflight sees edits and retargeting through a linked package even with identical timestamps", async () => {
  const project = fs.mkdtempSync(path.join(out, "linked-package-"));
  const packages = path.join(project, "oh_modules"), link = path.join(packages, "shared");
  fs.mkdirSync(packages);
  const shared = fs.mkdtempSync(path.join(out, "shared-")), file = path.join(shared, "Index.ts");
  fs.writeFileSync(file, "export const value = 1;");
  fs.symlinkSync(shared, link, "junction");
  const initial = await m.changedSources(project);
  await m.rememberSources(project, initial.snapshot);
  const time = fs.statSync(file);
  fs.writeFileSync(file, "export const value = 2;");
  fs.utimesSync(file, time.atime, time.mtime);
  const edited = await m.changedSources(project);
  assert.equal(edited.files, undefined);
  await m.rememberSources(project, edited.snapshot);
  const other = fs.mkdtempSync(path.join(out, "other-"));
  fs.copyFileSync(file, path.join(other, "Index.ts"));
  fs.unlinkSync(link);
  fs.symlinkSync(other, link, "junction");
  assert.equal((await m.changedSources(project)).files, undefined);
});

test("preflight detects a changed source with identical legacy timestamps and size", async (t) => {
  const project = fs.mkdtempSync(path.join(out, "same-stamp-"));
  const file = path.join(project, "Index.ets");
  fs.writeFileSync(file, "new");
  const { mtimeMs, ctimeMs, size } = fs.statSync(file);
  t.after(() => m.closeDatabase());
  // Persist the old bytes' digest with precisely the metadata of the new bytes.
  await m.rememberSources(project, { ...m.analysisInputs(project), "Index.ets": `${mtimeMs},${ctimeMs}:${size}:c00dbbc9dadfbe1e` });
  const changed = await m.changedSources(project);
  assert.deepEqual(changed.files, ["Index.ets"]);
  await m.rememberSources(project, changed.snapshot);
  assert.deepEqual((await m.changedSources(project)).files, []);
});

test("preflight checks every direct importer up to its shared file budget and switches to full on overflow", async () => {
  const project = fs.mkdtempSync(path.join(out, "preflight-fanout-"));
  const source = path.join(project, "Shared.ets");
  const add = index => fs.writeFileSync(path.join(project, "Page" + index + ".ets"), "import { value } from './Shared';");
  fs.writeFileSync(source, "export const value = 0;");
  for (let i = 0; i < 199; i++) add(i);
  await m.rememberSources(project, m.analysisInputs(project));
  fs.writeFileSync(source, "export const value = 1;");
  const exact = await m.changedSources(project);
  assert.deepEqual(exact.files, fs.readdirSync(project).sort());
  assert.equal(exact.importers, 199);
  add(199);
  await m.rememberSources(project, m.analysisInputs(project));
  fs.writeFileSync(source, "export const value = 2;");
  assert.equal((await m.changedSources(project)).files, undefined, "the 201st file must force a complete check");
});

test("preflight keeps non-main inputs outside the project root budget even across a 200-importer change", async () => {
  const project = fs.mkdtempSync(path.join(out, "preflight-sets-"));
  const write = (file, content) => {
    const absolute = path.join(project, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  const main = "entry/src/main/ets/Main.ets", testDir = "entry/src/ohosTest/ets", helper = testDir + "/Shared.ets";
  write(main, "export const value = 1;");
  write(helper, "export const shared = 1;");
  for (let i = 0; i < 200; i++) write(testDir + "/Case" + i + ".ets",
    "import { shared } from './Shared';\nimport { value } from '../../main/ets/Main';");
  await m.rememberSources(project, m.analysisInputs(project));
  write(main, "export const value = 2;");
  const edit = await m.changedSources(project);
  assert.deepEqual(edit.files, [main], "test-only importers must not force a full production check");
  await m.rememberSources(project, edit.snapshot);
  write(helper, "export const shared = 2;");
  const tests = await m.changedSources(project);
  assert.equal(tests.files, undefined);
  assert.deepEqual(tests.expectedProjectFiles, [main]);
  assert.equal(tests.source_scope.project_roots, 1);
  assert.equal(tests.source_scope.outside_roots, 201);
  assert.equal(tests.source_scope.changed_outside_roots, 1);
  assert.deepEqual(tests.source_scope.examples, [helper]);
  await m.rememberSources(project, tests.snapshot);
  const unchanged = await m.changedSources(project);
  assert.deepEqual(unchanged.files, []);
  assert.equal(unchanged.source_scope.outside_roots, 201);
  assert.equal(unchanged.source_scope.changed_outside_roots, 0);
  write(testDir + "/Case0.ets", "export const changed = true;");
  const isolated = await m.changedSources(project);
  assert.equal(isolated.files, undefined, "one changed test must not become an explicit production root");
  assert.deepEqual(isolated.expectedProjectFiles, [main]);
});

test("preflight matches product selection, module exports and external roots", async () => {
  const project = fs.mkdtempSync(path.join(out, "preflight-products-"));
  const external = fs.mkdtempSync(path.join(out, "preflight-library-"));
  const excluded = "car/src/main/ets/Main.ets", exported = "entry/Index.ets";
  fs.writeFileSync(path.join(project, "build-profile.json5"), JSON.stringify({
    app: { products: [{ name: "phone" }, { name: "car" }] },
    modules: [{ name: "entry", srcPath: "entry" }, { name: "library", srcPath: external },
      { name: "car", srcPath: "car", targets: [{ name: "default", applyToProducts: ["car"] }] }],
  }));
  for (const file of [excluded, exported, "entry/tools/Generate.ts", "entry/src/test/ets/Unit.ets"]) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), "export const original = true;");
  }
  fs.writeFileSync(path.join(project, exported), "import { value } from 'library';\nexport const current: number = value;");
  fs.writeFileSync(path.join(external, "Index.ets"), "export const value = 1;");
  const select = { product: "phone" }, library = path.relative(project, path.join(external, "Index.ets")).replaceAll("\\", "/");
  const cold = await m.changedSources(project, 200, select);
  assert.deepEqual(cold.expectedProjectFiles.sort(), [library, exported].sort());
  await m.rememberSources(project, cold.snapshot);
  fs.appendFileSync(path.join(project, excluded), "\n// not in phone");
  const other = await m.changedSources(project, 200, select);
  assert.equal(other.files, undefined);
  assert.deepEqual(other.source_scope.examples, [excluded]);
  await m.rememberSources(project, other.snapshot);
  fs.writeFileSync(path.join(external, "Index.ets"), "export const renamed = 1;");
  const changed = await m.changedSources(project, 200, select);
  assert.equal(changed.files, undefined, "relative imports do not cover package consumers of an external module");
  assert.deepEqual(changed.expectedProjectFiles.sort(), [library, exported].sort());
  await m.rememberSources(project, changed.snapshot);
  const testFile = path.join(external, "src/ohosTest/ets/Case.ets");
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.writeFileSync(testFile, "export const testOnly = true;");
  const testChange = await m.changedSources(project, 200, select);
  assert.deepEqual(testChange.source_scope.examples, [path.relative(project, testFile).replaceAll("\\", "/")]);
});

test("a missing preflight baseline allows a first scan, damaged baselines stop it", () => {
  const snapshot = { "": "selection", "Index.ets": "source" };
  assert.equal(m.comparePreflight(out, snapshot, undefined, 200).files, undefined);
  for (const previous of ["", "null", "{}", "[]", '{"snapshot":[],"failing":[]}', JSON.stringify({ snapshot }),
    JSON.stringify({ snapshot, failing: "Index.ets" }), JSON.stringify({ snapshot: { x: 2 }, failing: [] })]) {
    assert.throws(() => m.comparePreflight(out, snapshot, previous, 200));
  }
});

test("preflight rechecks after config edits, target changes and deletion of a previously failing file", async () => {
  const project = fs.mkdtempSync(path.join(out, "preflight-inputs-"));
  const manifest = path.join(project, "oh-package.json5"), file = path.join(project, "Broken.ets");
  const select = { product: "phone", targets: { entry: "phone" } };
  fs.writeFileSync(manifest, "{name:'original'}");
  fs.writeFileSync(file, "export const bad: number = 'wrong'");
  let previous = await m.changedSources(project, 200, select);
  assert.equal(previous.files, undefined);
  await m.rememberSources(project, previous.snapshot, ["Broken.ets"]);
  assert.deepEqual((await m.changedSources(project, 200, select)).files, ["Broken.ets"]);
  fs.unlinkSync(file);
  previous = await m.changedSources(project, 200, select);
  assert.equal(previous.files, undefined);
  await m.rememberSources(project, previous.snapshot);
  assert.deepEqual((await m.changedSources(project, 200, select)).files, []);
  assert.equal((await m.changedSources(project, 200, { ...select, targets: { entry: "tablet" } })).files, undefined);
  fs.writeFileSync(manifest, "{name:'modified'}");
  assert.equal((await m.changedSources(project, 200, select)).files, undefined);
});

test("artifact read hints: every artifact id in any response shape gets a job read line", () => {
  const a = "a_0123456789abcdef", b = "a_fedcba9876543210", c = "a_1111111111111111";
  // build failure (error.details.log_artifact), crash reports (reports[].report_artifact), device log (artifact_id)
  const err = { code: "BUILD_FAILED", details: { log_artifact: a, diagnostics: [] } };
  assert.match(m.artifactHint("project", err), new RegExp(`log_artifact: job action=read artifact_id=${a}`));
  const crash = { reports: [{ type: "jscrash", report_artifact: b }, { report_artifact: c }] };
  const h = m.artifactHint("diagnose", crash);
  assert.match(h, new RegExp(`report_artifact: job action=read artifact_id=${b}`));
  assert.match(h, new RegExp(c));
  assert.match(m.artifactHint("device", { lines: 300, tail: "...", artifact_id: a }), /artifact_id: job action=read/);
  assert.match(m.artifactHint("run", { status: "failed", error: { details: { crash: { report_artifact: a } } } }), /report_artifact/);
  // nothing to read / reading already
  assert.equal(m.artifactHint("ui", { passed: true }), undefined);
  assert.equal(m.artifactHint("job", { content: a }, "read"), undefined);
  assert.ok(m.artifactHint("job", { status: "succeeded", result: { log_artifact: a } }, "wait"), "job wait results point at their logs too");
  // not every a_ string is an id
  assert.equal(m.artifactIds({ text: a, id: b, name: "a_0123456789abcdeg" }).size, 0);
  // Images are already inline or can be read together, even with a separate full report.
  const frames = [a, b].map(artifact_id => ({ artifact_id }));
  const saved = m.artifactHint("job", { kind: "preview", result: { frames, result_artifact: c }, _image: {} }, "wait");
  assert.match(saved, /artifact_ids=.*overview.*images=originals/);
  assert.ok(saved.includes(c) && !saved.includes(a) && !saved.includes(b));
  assert.match(m.artifactHint("ui", { frames, gallery: frames, _image: [{}] }, "act"), /artifact_ids=/);
  const attached = { kind: "preview", result: { frames }, gallery: frames.map((f, i) => ({ ...f, image: i + 1 })), _image: [{}, {}] };
  assert.equal(m.artifactHint("job", attached, "wait"), undefined);
  const tiles = frames.map((f, i) => ({ ...f, image: 1, tile: i + 1 }));
  for (const images of [{ _image: [{}] }, { _checkpointImages: [{}], _image: {} }]) {
    const hint = m.artifactHint("ui", { frames, gallery: tiles, ...images }, "act");
    assert.match(hint, /Only for finer detail.*artifact_ids=.*images=originals.*crop.*overview is already attached/);
    assert.doesNotMatch(hint, /unshown|other saved/i);
  }
  assert.equal(m.artifactHint("ui", { frames, gallery: attached.gallery, _image: [{}, {}] }, "act"), undefined);
  assert.match(m.artifactHint("ui", { frames, gallery: tiles.slice(0, 1), _image: [{}] }, "act"), /Other saved frames/);
  assert.equal(m.artifactHint("job", { frames, gallery: tiles, _image: [{}] }, "read"), undefined);
  assert.equal(m.artifactHint("project", { ...attached, gallery: frames.map(f => ({ ...f, image: 1 })), _image: [{}] }), undefined);
  assert.match(m.artifactHint("job", { ...attached, result: { frames, result_artifact: c } }, "wait"), /result_artifact/);
  const missing = { ...attached, omitted_artifact_ids: [a], gallery: [{ artifact_id: b, image: 1 }], _image: [{}] };
  assert.match(m.artifactHint("project", missing), /omitted_artifact_ids.*artifact_ids=.*up to 12/);
  assert.match(m.artifactHint("project", { ...attached, _image: [{}] }), /artifact_ids=/);
  assert.equal(m.artifactHint("ui", { artifact_id: a, _image: {} }, "review"), undefined);
  for (const [action, id] of [["observe", { screenshot: a }], ["screenshot", { artifact_id: a }]]) {
    const hint = m.artifactHint("ui", { ...id, image_size: { width: 1080, height: 540 }, _image: {} }, action);
    assert.match(hint, /already attached.*artifact_id=a_0123456789abcdef crop=\{x,y,width,height\}.*image_size pixels.*Omit images/);
    assert.equal(hint.includes("Tree coordinates"), action === "observe");
    assert.doesNotMatch(hint, /images=|Text:|line\/limit|grep|artifact_ids=/);
  }
  assert.equal(m.artifactHint("ui", { frame: { frame_id: "live" }, _image: {} }, "observe"), undefined);
  assert.match(m.artifactHint("ui", { screenshot: a }, "observe"), /screenshot: job action=read/);
  assert.match(m.artifactHint("ui", { after_screenshot: a, step: 2 }, "test_step"), /review.*step=2/);
  // bounded: many ids -> 3 listed + count
  const many = { files: Array.from({ length: 6 }, (_, i) => ({ artifact_id: `a_${String(i).repeat(16)}` })) };
  assert.match(m.artifactHint("ui", many), /\+3 more/);
});

test("cppcrash: only the faulting thread's frames, also with 'Fault thread info:' + 'Tid:' headers", () => {
  const text = ["Module name:com.app", "Reason:Signal:SIGSEGV(SEGV_MAPERR)@0x0", "Fault thread info:", "Tid:12345, Name:com.app",
    "#00 pc 000a1b2c /data/storage/el1/bundle/libs/arm64/libentry.so(Napi_Process+44)", "#01 pc 00012345 /system/lib64/libace_napi.z.so",
    "Tid:12346, Name:OS_IPC", "#00 pc 00099999 /system/lib64/libc.so"].join("\n");
  const c = m.parseCrash(text, "cppcrash-com.app-1-20261002112233000.log");
  assert.equal(c.kind, "SIGSEGV");
  assert.equal(c.frames.length, 2);
  assert.ok(!c.frames.some((f) => /libc\.so/.test(f)));
  const bare = m.parseCrash(text.replace("Fault thread info:\n", ""), "cppcrash-x");
  assert.equal(bare.frames.length, 2, "stack starting directly with Tid:");
});

test("appending historical HiLog leaves the current crash signature unchanged", () => {
  const reports = ["Error name:TypeError", "Reason:Signal:SIGSEGV", "Reason:THREAD_BLOCK_6S", "unclassified fault"];
  for (const newline of ["\n", "\r\n"]) for (const primary of reports) {
    const report = [primary, "Stacktrace:", "at main (entry/src/main/ets/Main.ets:2:3)"].join(newline);
    const signature = m.parseCrash(report);
    for (const old of reports) {
      const appended = [report, "HiLog:", old, "Error code:42", "Cannot get SourceMap", "at previous (Old.ets:1:2)"].join(newline);
      assert.deepEqual(m.parseCrash(appended), signature, JSON.stringify({ primary, old, newline }));
    }
  }
});

test("state database rejects damaged bytes without replacing or moving the database", async () => {
  const dir = fs.mkdtempSync(path.join(out, "db-"));
  fs.writeFileSync(path.join(dir, "state.db"), "this is not a sqlite database".repeat(100));
  const prev = process.env.DEVECO_STATE_DIR;
  process.env.DEVECO_STATE_DIR = dir;
  const bundle = path.join(out, "db.mjs");
  const db = await importFixture(bundle, { entryPoints: [path.join(root, "src/core/db.ts")] });
  try {
    const file = path.join(dir, "state.db"), before = fs.readFileSync(file);
    const calls = await Promise.allSettled([db.database(), db.kvGet("example")]);
    for (const result of calls) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, "STATE_CORRUPT");
      assert.equal(result.reason.details.file, file);
      assert.match(result.reason.hint, /Preserve state.db/);
    }
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(dir), ["state.db"]);
  } finally {
    db.closeDatabase();
    process.env.DEVECO_STATE_DIR = prev;
  }
});

test("saveExecutedFlow: executed batch becomes a replayable flow with secret input variables", async () => {
  const proj = fs.mkdtempSync(path.join(out, "flow-"));
  const saved = await m.saveExecutedFlow(proj, "open-rain", "打开雨雾悬停", { bundleName: "com.app", module: "entry", ability: "EntryAbility" }, [
    { action: { action: "click", x: 10, y: 20 }, selector: { text: "工具", text_match: "exact" } },
    { action: { action: "input", x: 5, y: 5, text: "p@ss-w0rd" }, selector: { key: "search" } },
    { action: { action: "click", x: 500, y: 1000 } },
  ], { visible: { text: "选择壁纸" } }, { w: 1000, h: 2000 });
  assert.equal(saved.steps, 3);
  const original = fs.readFileSync(saved.file);
  await assert.rejects(m.saveExecutedFlow(proj, "open-rain", "replacement", { bundleName:"com.app", module:"entry", ability:"EntryAbility" }, [
    { action: { action: "click", x: 20, y: 50 } }, { action: { action: "mouse_move", x: 1, y: 1 } },
  ], { visible: { key:"title" } }, { w:100, h:200 }), { code:"FLOW_INVALID" });
  assert.deepEqual(fs.readFileSync(saved.file), original, "an incomplete recording must never replace a valid one");
  const flow = m.readFlow(proj, "open-rain");
  assert.deepEqual(flow.steps[0].selector, { text: "工具", text_match: "exact" });
  assert.equal(flow.steps[1].value, "${input1}");
  assert.equal(fs.readFileSync(saved.file, "utf8").includes("p@ss-w0rd"), false, "typed text is not stored in the flow file");
  assert.equal(flow.variables.input1.secret, true);
  assert.deepEqual(flow.steps[2].point, { xPercent: 50, yPercent: 50 });
  assert.deepEqual(flow.assert.visible, { text: "选择壁纸" });
  await assert.rejects(m.saveExecutedFlow(proj, "Bad Id", "x", { bundleName: "a", module: "b", ability: "c" }, [], { visible: { text: "x" } }), /Flow id/);
});

test("nested selector and assertion typos reject before any UI action", async () => {
  for (const input of [
    { action: "assert", visible: { texxt: "never-visible" } },
    { action: "act", steps: [{ op: "click", selector: { texxt: "never-visible" } }] },
    { action: "assert", visible: { regex: { texxt: "wrong" } } },
  ]) await assert.rejects(() => m.validateTool("ui", input));
  await assert.rejects(() => m.validateTool("run", { action: "build_run", project: "/fixture", assert: { visble: { text: "ready" } } }));
});

test("PNG decoders reject truncated pixels, invalid filters, CRCs and missing end markers", async () => {
  const {deflateSync,crc32}=await import('node:zlib');
  const chunk=(type,data)=>{const body=Buffer.concat([Buffer.from(type),data]), head=Buffer.alloc(4),tail=Buffer.alloc(4);head.writeUInt32BE(data.length);tail.writeUInt32BE(crc32(body));return Buffer.concat([head,body,tail])};
  for(const color of [0,2,6]) {
    const header=Buffer.alloc(13);header.writeUInt32BE(2);header.writeUInt32BE(2,4);header[8]=8;header[9]=color;
    const size=(2*({0:1,2:3,6:4}[color])+1)*2;
    const make=(raw)=>Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
    const valid=make(Buffer.alloc(size));assert.equal(m.pngGray(valid).gray.length,4);
    const badFilter=Buffer.alloc(size);badFilter[0]=5;
    const badCrc=Buffer.from(valid);badCrc[29]^=1;
    const badSignature=Buffer.from(valid);badSignature[0]=0;
    for(const bad of [make(Buffer.alloc(1)),make(Buffer.alloc(size+1)),make(badFilter),badCrc,badSignature,valid.subarray(0,-12),Buffer.concat([valid,Buffer.from([0])])]) {
      assert.equal(m.pngGray(bad),undefined);
    }
  }
});

test("hot inputs include build scripts, declarations and arbitrary assets", () => {
  const project=fs.mkdtempSync(path.join(out,'hot-inputs-'));
  const files=['hvigorfile.ts','hvigor/hvigorconfig.ts','libs/Helper.ts','types.d.ts','.ohpmrc','assets/payload.bin','entry/src/main/ets/.hidden/Value.ets','libs/shared/src/main/ets/Value.ets'];
  for(const file of files){fs.mkdirSync(path.dirname(path.join(project,file)),{recursive:true});fs.writeFileSync(path.join(project,file),'before')}
  const before=m.buildSnapshot(project).inputs;
  for(const file of files){fs.writeFileSync(path.join(project,file),'after changed');assert.ok(m.diffSources(before,m.buildSnapshot(project).inputs).includes(file))}
  assert.deepEqual(Object.keys(before).sort(),files.sort());
});

test('source mapping stays within selected product/target and detects only its own stale map',()=>{
  const root=fs.mkdtempSync(path.join(out,'map-identity-')), module=path.join(root,'entry');
  const source=path.join(module,'src/main/ets/A.ets');fs.mkdirSync(path.dirname(source),{recursive:true});fs.writeFileSync(source,'one\ntwo\nthree');
  const key='entry|entry|1|src/main/ets/A.ts';
  const put=(product,target,mappings,extra={})=>{const file=path.join(module,'build',product,'intermediates/loader_out',target,'ets/sourceMaps.map');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({[key]:{version:3,sources:['entry/src/main/ets/A.ets'],mappings},...extra}));return file};
  const selected=put('watch','watchTarget','AACA'), unrelated=put('default','default','AAAA');
  fs.utimesSync(selected,10,10);fs.utimesSync(source,20,20);fs.utimesSync(unrelated,30,30);
  const project={root,product:'watch',modules:[{name:'entry',root:module,target:'watchTarget'}]}, stack='at f (entry|entry|1|src/main/ets/A.ts:1:1)';
  const hit=m.locate(stack,project)[0];assert.equal(hit.line,2);assert.match(hit.stale,/source changed/);
  assert.match(m.locate(stack,{...project,product:undefined})[0].mapping_note,/unverified/);
  const otherVersion = stack.replace('|1|', '|2|');
  assert.equal(m.locate(otherVersion,project)[0].mapped_from,undefined, "an unrelated version cannot supply the only map");
  assert.equal(m.mapBreakpoint(key.replace('|1|','|2|'),project,source,2),undefined);
  put('watch','watchTarget','AACA',{'entry|entry|2|src/main/ets/A.ts':{version:3,sources:['entry/src/main/ets/A.ets'],mappings:'AAAA'}});
  assert.equal(m.locate(stack,project)[0].line,2);
  assert.equal(m.locate(otherVersion,project)[0].line,1);
  assert.equal(m.locate(stack.replace('entry|entry|','entry|other|'),project)[0].mapped_from,undefined);
});

test("ArkUI synthesis preserves the DOM reading order of text around hidden and visible children", () => {
  const rect = { x: 0, y: 0, width: 300, height: 20 };
  const node = (tag, index, parent, text = "") => ({
    tag, index, parent, text, rect, style: { display: "block", visibility: "visible" }, attributes: {}, lines: [],
  });
  const themes = ["light", "dark"].map(scheme => ({ scheme, facts: scheme }));
  for (let hidden = 0; hidden < 8; hidden++) {
    const nodes = [node("html", 0, null), node("body", 1, 0)], expected = [], textRuns = [];
    for (let i = 0; i < 4; i++) {
      const child = node("div", i + 2, 1, "child" + i);
      for (const text of ["first" + i, "second" + i]) {
        textRuns.push({ before: child.index, text, lines: [], rect });
        expected.push(text);
      }
      if (hidden & (1 << i)) child.style.display = "none";
      else expected.push(child.text);
      nodes.push(child);
    }
    textRuns.push({ text: "end", lines: [], rect });
    expected.push("end");
    nodes[1].textRuns = textRuns;
    const facts = Buffer.from(JSON.stringify({ nodes, viewport: { width: 300, height: 20 }, systemUi: [], scrollers: [] }));
    const { code } = m.designSkeleton("ReadingOrder", themes, new Map(themes.map(t => [t.facts, facts])), 23, false);
    const actual = [...code.matchAll(/Text\("(\w+)"\)/g)].map(hit => hit[1]);
    assert.deepEqual(actual, [...expected, ...expected], `hidden mask ${hidden}`);
  }
});

test("smart UI distinguishes four state changes, unlabeled controls, duplicate names and foreground loss", () => {
  const rect = [0, 0, 50, 40];
  const base = node("Button", "", rect, { key: "submit", clickable: true });
  for (const attribute of ["enabled", "focused", "checked", "selected"]) {
    const previous = { ...base, [attribute]: false };
    const result = m.screenDiff([previous], [{ ...previous, [attribute]: true }]);
    assert.equal(result.changed, true);
    assert.deepEqual(result.states, [{ type: "Button", key: "submit", attribute, from: false, to: true }]);
    assert.equal(result.kind, "state");
  }
  const duplicate = { ...base, key: null, text: "Settings" };
  const next = { ...duplicate, enabled: false };
  const changes = m.screenDiff([duplicate, duplicate], [next, duplicate]);
  assert.equal(changes.states, undefined);
  assert.equal(changes.ambiguous[0].before, 2);
  const root = { ...node("root", "", rect), window: "main", focused: true };
  const dialog = { ...root, bundle: "com.ohos.permissionmanager", window: "modal" };
  assert.equal(m.screenDiff([root, dialog], [root]).foreground.from.length, 2);
  assert.equal(m.screenDiff([root, dialog], [root]).foreground.to.length, 1);
  const icon = { ...duplicate, window: "main", text: "" };
  const bar = { ...icon, window: "system", bundle: "com.ohos.sceneboard" };
  assert.equal(m.nextControls([root, bar, { ...base, window: "main" }]).some(n => n.needs_frame), false);
  assert.equal(m.nextControls([root, bar, icon])[0].needs_frame, true);
  assert.equal(m.nextControls([root, { ...icon, description: "settings" }])[0].needs_frame, undefined);
  const entries = Array.from({ length: 12 }, (_, i) => ({ ...icon, key: "item" + i }));
  const controls = m.nextControls([root, ...entries, icon]);
  assert.equal(controls.length, 10);
  assert.ok(controls.some(n => n.needs_frame));
  assert.equal(m.screenDiff([duplicate], [duplicate, next]).ambiguous[0].after, 2);
  assert.deepEqual(m.screenDiff([icon], [{ ...icon, selected: true }]).states[0].bounds, icon.rect);
  const usb = { ...root, bundle: "com.huawei.hmos.usbdialog", window: "usb" };
  const change = m.screenDiff([root, usb], [root]);
  assert.ok(change.changed && change.foreground);
  assert.equal(change.effect_verified, undefined);
});

test("a repeated state change or private locator never becomes a navigation suggestion", () => {
  const tap = selector => ({ action: { action: "click" }, selector });
  for (const [i, selector] of [{ key: "DeleteItem" }, { text: "发送" }, { text: "private@example.com" }, { key: "token_value" },
    { key: "Control", checkable: true }, { key: "Stable", index: 1 }].entries()) {
    const target = "risky-" + i;
    for (let run = 0; run < 2; run++) {
      m.noteLaunch(target, "app");
      assert.equal(m.repeatHint(target, "app", [tap({ key: "Open" }), tap(selector)]), undefined);
    }
  }
});
