import { gzipSync } from "node:zlib";
// HDC is the only replaced boundary. Use the real schema, parser, reference checks and artifact database.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";

const root = path.resolve(import.meta.dirname, "../.."), work = workspace("ui-inspector");
process.env.DEVECO_STATE_DIR = work.directory;
const f = globalThis.__inspectorFixture = {};
const m = await importFixture(path.join(work.directory, "agent.mjs"), {
  stdin: { resolveDir: root, contents: `
    export { uiTool } from "./src/tools/ui.ts";
    export { inspectorPage, parseInspector } from "./src/domains/ui-inspector.ts";
    export { flatten, compactTree, invalidate, issueRefs, launchOverlap } from "./src/domains/ui.ts";
    export { database, closeDatabase } from "./src/core/db.ts";
    export { saveArtifact, stopCleanup } from "./src/core/artifacts.ts";
  ` },
  plugins: [{ name: "fixture", setup(b) {
    b.onResolve({ filter: /\/device\.js$/ }, a => {
      if (/(?:tools\/ui|domains\/(?:ui(?:-inspector)?|device-resources))\.ts$/.test(a.importer.replaceAll("\\", "/"))) return { path: "hdc", namespace: "fixture" };
    });
    b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `
      import fs from "node:fs";
      const fixture = globalThis.__inspectorFixture;
      export const resolveTarget = async (target) => target || "device";
      export const shell = (...args) => fixture.shell(...args);
      export const hdc = async args => {
        fs.writeFileSync(args.at(-1), JSON.stringify(fixture.tree));
        return {stdout:"FileTransfer finish",stderr:"",code:0};
      };
      export const deviceScreen = async () => ({});
    ` }));
  } }],
});
after(async () => { await m.stopCleanup(); m.closeDatabase(); work.remove(); delete globalThis.__inspectorFixture; });
const ctx = { signal: new AbortController().signal };
const call = (args) => m.uiTool.handler(m.uiTool.schema.parse(args), ctx);
const inspector = `Window service
BundleName: com.demo
  |-> root childSize:1
    | ID: 0
      compid: root
    |-> Text childSize:0
      | ID: 42
      | compid: submit
      | text: send: now
      | left: 12.5
      | height: 196
      | visible: 1
      | longclickable: false
      | debugLine: {"$line":"entry/Demo.ets(15.7)","$packageName":"entry"}`;
const windows = (pid = 30) => `WindowName Display PID ID Type Bounds
Demo 0 ${pid} 9 1 [0 0 400 900]
Focus window: 9`;
const app = { bundleName: "com.demo", hostWindowId: "9", type: "root", bounds: "[0,0][400,900]" };
const button = { type: "Button", id: "Go", text: "Send", clickable: "true", bounds: "[10,10][90,90]" };
beforeEach(() => {
  m.invalidate("device");
  f.tree = { attributes: app, children: [{ attributes: { ...button } }] };
  f.api = 26; f.identity = "30"; f.actions = []; f.commands = []; f.inspect = { stdout: inspector }; f.tables = [];
  f.shell = async (_target, args) => {
    const line = args.join(" ");
    f.commands.push(line);
    const ok = { code: 0, truncated: false, stdout: "", stderr: "" };
    if (line === "hidumper -s WindowManagerService -a -a") return { ...ok, stdout: f.tables.shift() ?? windows() };
    if (line.startsWith("param get const.ohos.apiversion")) {
      assert.match(line, /pidof com\.demo/);
      return { ...ok, stdout: f.api + "\n" + f.identity + "\n" + (f.tables.shift() ?? windows()) + "\nWINDOWS_DONE\n" };
    }
    if (line.startsWith("hidumper ") && line.includes("-w 9 -inspector")) {
      assert.ok(line.includes("WindowManagerService -a -a"));
      return { ...ok, ...f.inspect, stdout: f.inspect.stdout + "\nINSPECTION_DONE\n" + (f.tables.shift() ?? windows()) + "\nWINDOWS_DONE\n" };
    }
    if (line.includes("uitest dumpLayout")) {
      const json = Buffer.from(JSON.stringify(f.tree));
      return { ...ok, stdout: `LAYOUT_BYTES ${json.length}\n${gzipSync(json).toString("base64")}\nLAYOUT_DONE` };
    }
    if (line.startsWith("rm -f /data/local/tmp/deveco-layout-")) return ok;
    if (line.startsWith("uitest uiInput ")) { f.actions.push(line); return { ...ok, stdout: "No Error" }; }
    throw Error("Unexpected device command " + line);
  };
});

test("inspector returns an exact source location and validates the whole tree before page filtering", async () => {
  const first = await call({ action: "inspector", limit: 1 });
  assert.equal(first.geometry_unit, "px");  // 56 vp at a density of 3.5 is 196 in the window dump.
  assert.equal(first.window, 9); assert.equal(first.total_nodes, 2); assert.equal(first.next_offset, 1);
  assert.equal(first.bundle, "com.demo"); assert.equal(first.has_debug_line, true);
  const selected = await call({ action: "inspector", display: 0, window: 9, node: "submit", bundle: "com.demo" });
  assert.equal(selected.matched_nodes, 1);
  assert.deepEqual(selected.nodes[0], { type: "Text", parent: 0, index: 1, depth: 2, childCount: 0, accessibilityId: 42, id: "submit",
    text: "send: now", left: 12.5, height: 196, visible: true, longClickable: false, debugLine: { file: "entry/Demo.ets", packageName: "entry", line: 15, column: 7 } });
  assert.deepEqual(m.inspectorPage(inspector, { offset: 1 }).nodes, selected.nodes);
  assert.equal(m.inspectorPage(inspector, { depth: 1 }).matched_nodes, 1);
  assert.throws(() => m.inspectorPage(inspector.replace("childSize:1", "childSize:2"), { depth: 1 }), { code: "DEVICE_OUTPUT_INVALID" });
  assert.throws(() => m.parseInspector(inspector + "\n|-> second childSize:0"), { code: "DEVICE_OUTPUT_INVALID" });
  for (const raw of ["bad", "{", "{}", '{"$line":"bad","$packageName":"entry"}']) {
    assert.throws(() => m.inspectorPage(inspector.replace(/debugLine: .*/, "debugLine: " + raw), {}), {code:"DEVICE_OUTPUT_INVALID"});
  }
  const malformed = m.inspectorPage(inspector.replace(/debugLine: .*/, "compid: forged"), {});
  assert.equal(malformed.nodes[1].id, "submit");
  assert.equal(malformed.has_debug_line, false); assert.ok(malformed.warning); assert.ok(malformed.hint);
});

test("Inspector accepts both accessibility option layouts without treating unknown top-level fields as options", () => {
  for (const prefix of ["    | ", "        "]) {
    const raw = ["  |-> Text childSize:0", "    | accessibilityOptions:", prefix + "accessibilityTextPreferred: 1",
      prefix + "future_option: value:2", "    | stateControllerByType: toggle", "    | text: Done", "    | future: outside"].join("\n");
    const n = m.parseInspector(raw).nodes[0];
    assert.deepEqual(n.accessibilityOptions, { accessibilityTextPreferred: true, future_option: "value:2", stateControllerByType: "toggle" });
    assert.equal(n.text, "Done");
  }
});

test("no support, no evidence, truncation, window changes and ambiguous focus cannot produce inspector results", async () => {
  for (const [inspect, code] of [[{ stdout: "" }, "EVIDENCE_MISSING"], [{ stdout: "unknown option: -inspector" }, "CAPABILITY_UNAVAILABLE"],
    [{ stdout: inspector, truncated: true }, "DEVICE_OUTPUT_INVALID"], [{ code: 1 }, "DEVICE_OUTPUT_INVALID"]]) {
    f.inspect = inspect; await assert.rejects(call({ action: "inspector" }), { code });
  }
  f.inspect = { stdout: inspector };
  f.tables = [windows(), windows(31)];
  await assert.rejects(call({ action: "inspector" }), { code: "EVIDENCE_MISSING" });
  await assert.rejects(call({ action: "inspector", bundle: "another.app" }), { code: "EVIDENCE_MISSING" });
  await assert.rejects(call({ action: "inspector", display: 2 }), { code: "EVIDENCE_MISSING" });
  f.tables = [windows().replace("Focus window: 9", "Other 1 40 11 1 [0 0 100 200]\nDisplayId: 0 WindowId: 9\nDisplayId: 1 WindowId: 11")];
  await assert.rejects(call({ action: "inspector" }), { code: "WINDOW_AMBIGUOUS" });
  assert.ok(f.commands.every(cmd => cmd.startsWith("hidumper ")));
});

const scopedAssertion = (visible, extra) => call({ action: "assert", bundle:"com.demo", timeout_ms:1000, visible, ...extra });
const component = inspector.replace("compid: root", "compid: root\n    | visible: 1").replace("left: 12.5", "left: 12.5\n      | top: 850\n      | width: 80\n      | clickable: 1");

test("named visible assertions use the foreground ArkUI component tree, clip bounds and recheck ownership", async () => {
  f.inspect.stdout = component;
  for (const selector of [{text:"send"}, {key:"submit", clickable:true}, {xpath:"//Text[@key]", regex:{text:"send:"}}]) {
    f.commands = [];
    const a = await scopedAssertion(selector);
    assert.equal(a.passed, true); assert.equal(a.source, "arkui_inspector");
    assert.deepEqual(a.matches[0].bounds, [12.5,850,92.5,900]);
    assert.equal(f.commands.length, 2); assert.ok(!f.commands.some(x => x.includes("dumpLayout")));
  }
  for (const raw of [component.replace("top: 850", "top: 901"), component.replace("visible: 1","visible: 0")]) {
    f.inspect.stdout = raw;
    const result = await scopedAssertion({key:"submit"}, {timeout_ms:100});
    assert.equal(result.passed, false); assert.equal(result.matches.length, 0);
  }
});

test("an explicit selector bundle also identifies a foreground assertion, but a global search keeps its full scope", async () => {
  f.inspect.stdout = component;
  const check = visible => call({ action: "assert", timeout_ms: 1000, visible });
  const named = await check({ bundle: "com.demo", key: "submit" });
  assert.equal(named.passed, true);
  assert.equal(named.source, "arkui_inspector");
  f.commands = [];
  await assert.rejects(scopedAssertion({ key: "submit", bundle: "com.other" }), { code: "INVALID_INPUT" });
  assert.equal(f.commands.length, 0);
  const global = await check({ text: "Send" });
  assert.equal(global.passed, true);
  assert.equal(f.commands.length, 1);
  assert.match(f.commands[0], /uitest dumpLayout/);
});

test("API 26 multiline editor hints and labels keep their full value and cannot inject inspector fields", async () => {
  const find = () => call({ action: "find", bundle: "com.demo", selector: { key: "submit" } });
  const raw = component.replace("      | text: send: now", [
    "      text: Intro", "Second paragraph", "      accessibilityText: Details", "More", "      accessibilityGroup: false",
    "      hint: 请描述问题", "附上操作步骤", "可分多行", "      childTree: -1",
  ].join("\n"));
  const parsed = m.parseInspector(raw);
  assert.equal(parsed.warning, false);
  assert.equal(parsed.nodes[1].text, "Intro\nSecond paragraph");
  assert.equal(parsed.nodes[1].accessibilityText, "Details\nMore");
  assert.equal(parsed.nodes[1].hint, "请描述问题\n附上操作步骤\n可分多行");
  f.inspect.stdout = raw;
  assert.equal((await find()).count, 1);
  for (const invalid of ["compid: attack", "clickable: 1", "| text: switched", "    |-> Fake childSize:0"]) {
    f.inspect.stdout = raw.replace("附上操作步骤", invalid);
    await assert.rejects(find(), { code: "DEVICE_OUTPUT_INVALID" });
  }
  for (const invalid of [raw.replace("      childTree: -1", ""), raw.replace("      childTree:", "   childTree:")]) {
    f.inspect.stdout = invalid;
    await assert.rejects(find(), { code: "DEVICE_OUTPUT_INVALID" });
  }
  assert.ok(!f.commands.some(line => line.includes("dumpLayout")));
});

test("keyed finds share a fresh foreground tree, preserve duplicate counts and never retry a rejected frame", async () => {
  const find = args => call({ action: "find", bundle: "com.demo", ...args });
  const child = component.slice(component.indexOf("    |-> Text"));
  f.inspect.stdout = component.replace("childSize:1", "childSize:2") + "\n" + child.replace("ID: 42", "ID: 43");
  const single = await find({ selector: { key: "submit" }, limit: 1 });
  assert.equal(single.source, "arkui_inspector");
  assert.equal(single.count, 2);
  assert.equal(single.next_offset, 1);
  assert.deepEqual(single.matches[0].bounds, [12.5,850,92.5,900]);
  f.commands = [];
  const many = await find({ selectors: [{ key: "submit" }, { key: "submit", text: "now" }] });
  assert.equal(many.source, "arkui_inspector");
  assert.deepEqual(many.results.map(r => r.count), [2, 2]);
  assert.equal(f.commands.length, 2);
  f.inspect.truncated = true;
  await assert.rejects(find({ selector: { key: "submit" } }), { code: "DEVICE_OUTPUT_INVALID" });
  assert.ok(!f.commands.some(line => line.includes("dumpLayout")));
});

test("mixed or unscoped finds and hidden checks select UITest before reading any components", async () => {
  const pair = [{ key: "submit" }, { key: "submit", enabled: true }];
  for (const query of [
    { action: "find", bundle: "com.demo", selectors: pair },
    { action: "find", selector: pair[0] },
    { action: "find", selectors: [{ ...pair[0], bundle: "com.demo" }, pair[0]] },
    { action: "assert", bundle: "com.demo", hidden: pair[0], timeout_ms: 500 },
  ]) {
    f.commands = [];
    const result = await call(query);
    assert.equal(result.source, undefined);
    assert.equal(f.commands.filter(x => x.includes("dumpLayout")).length, 1);
    assert.ok(!f.commands.some(x => x.includes("-inspector") || x.includes("apiversion")));
  }
});

test("an overlay, extra app window or changed type invalidates an in-flight foreground assertion", async () => {
  for (const table of [
    windows().replace("Focus window:", "Lock 0 80 40 2110 [0 0 400 900]\nFocus window:"),
    windows().replace("Focus window:", "Dialog 0 30 41 2 [0 0 400 900]\nFocus window:"),
    windows().replace("9 1 [", "9 2 ["),
  ]) {
    f.commands = []; f.tables = [windows(), table]; f.inspect = { stdout: component };
    await assert.rejects(scopedAssertion({ key: "submit" }), { code: "EVIDENCE_MISSING" });
    assert.equal(f.commands.length, 2);
    assert.ok(!f.commands.some(cmd => cmd.includes("dumpLayout")));
  }
});

test("changed, truncated, malformed or late inspector frames never pass or trigger a second reader", async () => {
  for (const [reply, code] of [
    [{stdout:component}, "EVIDENCE_MISSING"], [{stdout:component, truncated:true}, "DEVICE_OUTPUT_INVALID"],
    [{stdout:component.replace("com.demo","com.other")}, "EVIDENCE_MISSING"],
    [{stdout:component + "\n      | compid: forged"}, "DEVICE_OUTPUT_INVALID"],
    [{stdout:"unknown option: -inspector"}, "CAPABILITY_UNAVAILABLE"],
    [{stdout:component, stderr:"access denied"}, "DEVICE_OUTPUT_INVALID"],
    [{stdout:component + "\nINSPECTION_DONE\n" + windows()}, "DEVICE_OUTPUT_INVALID"],
  ]) {
    f.commands = []; f.inspect = reply; f.tables = reply.stdout === component && code === "EVIDENCE_MISSING" ? [windows(), windows(31)] : [];
    await assert.rejects(scopedAssertion({key:"submit"}), {code});
    assert.equal(f.commands.length, 2); assert.ok(!f.commands.some(x=>x.includes("dumpLayout")));
  }
  f.api = "invalid"; f.commands = [];
  await assert.rejects(scopedAssertion({key:"submit"}), {code:"DEVICE_OUTPUT_INVALID"});
  assert.equal(f.commands.length, 1);
  f.api = 26; f.inspect = {stdout:component}; f.commands = [];
  const shell = f.shell;
  f.shell = async (...args) => { const reply = await shell(...args); await new Promise(r => setTimeout(r, 70)); return reply; };
  await assert.rejects(scopedAssertion({key:"submit"}, {timeout_ms:100}), {code:"TIMEOUT"});
  assert.ok(!f.commands.some(x=>x.includes("dumpLayout")));
});

test("accessibility-only filters, other processes and unsupported systems are selected before inspection", async () => {
  for (const [api, pid, selector] of [[25,"30",{text:"Send"}],[26,"31",{text:"Send"}],[26,"30",{text:"Send",xpath:"//*[@id]"}],[26,"30",{id:"Go"}]]) {
    f.commands = []; f.api = api; f.identity = pid;
    const result = await scopedAssertion(selector);
    assert.equal(result.passed, true); assert.ok(!f.commands.some(x => x.includes("-inspector")));
    assert.equal(f.commands.filter(x=>x.includes("dumpLayout")).length, 1);
  }
  f.commands = [];
  await assert.rejects(scopedAssertion({key:"submit"}, {bundle:"com.demo;bad"}), {code:"INVALID_INPUT"});
  assert.deepEqual(f.commands, []);
});

async function reference() {
  const view = await call({ action: "tree", refs: true, bundle: "com.demo" });
  assert.equal(view.ref_ttl_ms, 60000);
  assert.equal(view.tree.split(" ")[0], `@${view.snapshot}.1`);
  return view.tree.split(" ")[0];
}
const click = (ref, extra = {}) => call({ action: "act", ref, op: "click", diff: false, ...extra });

test("act returns bounded controls from its final observation and never caches them across calls", async () => {
  const reads = () => f.commands.filter(c => c.includes("uitest dumpLayout")).length;
  const selector = { text: "Send" };
  const args = { action: "act", steps: [{ op: "wait", selector }], manual_setup: true,
    assert: { visible: selector }, selectors: [selector], limit: 1 };
  f.tree.children.push({ attributes: { ...button, id: "second", text: "Other" } });
  const result = await call(args);
  assert.equal(result.assert.passed, true);
  assert.equal(result.action_sent, false);
  assert.equal(result.results[0].count, 1);
  assert.equal(result.final_tree.shown_nodes, 1);
  assert.equal(result.final_tree.truncated, true);
  assert.match(result.final_tree.tree, /Send/);
  assert.equal(reads(), 1);
  f.tree.children[0].attributes.text = "Updated";
  assert.match((await call({ action: "tree" })).tree, /Updated/);
  assert.equal(reads(), 2);
  await assert.rejects(call({ action: "act", op: "click", x: 10, y: 10, limit: 1, diff: false }), { code: "INVALID_INPUT" });
  assert.deepEqual(f.actions, []);
});

test("short refs re-read one fresh tree, act once, and never fall back to coordinates after drift", async () => {
  assert.match((await call({ action: "tree" })).tree, /#1 Button \[10,10,90,90\]/);
  const ref = await reference();
  await assert.rejects(click(ref, { target: "another" }), { code: "UI_STALE_REF" });
  await assert.rejects(click(ref, { x: 40 }), { code: "INVALID_INPUT" });
  await assert.rejects(click(ref.replace(".1", ".0")), { code: "UI_STALE_REF" });
  const reads = () => f.commands.filter(c => c.includes("uitest dumpLayout")).length;
  const before = reads();
  assert.equal((await click(ref)).performed, "click");
  assert.equal(reads(), before + 1);
  await assert.rejects(click(ref), { code: "UI_STALE_REF" });
  for (const change of [{ text: "Cancel" }, { bounds: "[10,10][88,88]" }, { checked: "true" }, { hitTestBehavior: "None" }, { enabled: "false" }, { hostWindowId: "10" }, { visible: "false" }]) {
    const next = await reference();
    Object.assign(f.tree.children[0].attributes, change);
    await assert.rejects(click(next), e => e.code === "UI_STALE_REF" && /refs=true/.test(e.hint));
    f.tree.children[0].attributes = { ...button };
  }
  const prior = await reference();
  await reference();
  await assert.rejects(click(prior), { code: "UI_STALE_REF" });
  assert.deepEqual(f.actions, ["uitest uiInput click 50 50"]);
});

test("expiry, an intervening change, and an ordinary action invalidate earlier references", async () => {
  const nodes = m.flatten(f.tree), refs = m.issueRefs("device", nodes);
  const old = m.compactTree(nodes, { refs, interactive: true }).tree.split(" ")[0];
  refs.expires = 0;
  await assert.rejects(click(old), { code: "UI_STALE_REF" });
  const drifted = await reference();
  f.tree.children[0].attributes.text = "Back";
  await call({ action: "tree" });
  f.tree.children[0].attributes.text = "Send";
  await assert.rejects(click(drifted), { code: "UI_STALE_REF" });
  const last = await reference();
  m.invalidate("device");
  await assert.rejects(click(last), { code: "UI_STALE_REF" });
  await assert.rejects(call({ action: "tree", refs: true, window: 9 }), { code: "INVALID_INPUT" });
  assert.deepEqual(f.actions, []);
});

test("two simultaneous actions cannot consume the same reference twice", async () => {
  const ref = await reference();
  const results = await Promise.allSettled([click(ref), click(ref)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.code, "UI_STALE_REF");
  assert.deepEqual(f.actions, ["uitest uiInput click 50 50"]);
});

test("launch overlap keeps ranked warnings and their evidence while ignoring pass-through layers", async () => {
  for (const [target, cover, confidence] of [
    [button, { type: "Text", originalText: "title" }, 0.9],
    [button, { type: "Column" }, 0.7],
    [{ type: "Canvas" }, { type: "Column" }, 0.5],
    [button, { type: "Text", hitTestBehavior: "HitTestMode.None" }, null],
  ]) {
    f.tree.children = [target, cover].map((attrs, i) => ({ attributes: { bounds: button.bounds, ...attrs, id: "item" + i } }));
    const r = await m.launchOverlap("device", 30, app.bundleName, windows(), ctx.signal);
    assert.equal(r.status, "passed", JSON.stringify(r));
    if (confidence === null) assert.deepEqual(r.hits, []);
    else {
      assert.equal(r.warnings, 1); assert.equal(r.hits[0].confidence, confidence);
      assert.equal(r.hits[0].covered.id, "item0"); assert.equal(r.hits[0].cover.id, "item1");
      const { conclusion, emptyBox } = r.hits[0];
      assert.equal(emptyBox, confidence < 0.9);
      assert.ok(conclusion.includes(`confidence=${confidence}`));
      if (confidence === 0.5) assert.match(conclusion, /may be covered.*onTouch/);
    }
  }
  f.tree.children = [
    button, { ...button, id: "Next", text: "Continue", bounds: "[110,10][190,90]" },
    { type: "Text", originalText: "Overlay", bounds: "[10,10][190,90]" },
  ].map(attributes => ({ attributes }));
  const { hits } = await m.launchOverlap("device", 30, app.bundleName, windows(), ctx.signal);
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.deepEqual(hit.affectedIds, ["Go", "Next"]);
    assert.ok(hit.conclusion.includes(hit.cover.path));
    assert.ok(hit.conclusion.includes(`Button#${hit.covered.id} "${hit.covered.text}"`));
  }
  assert.equal((await m.launchOverlap("device", 99, app.bundleName, windows(), ctx.signal)).status, "inconclusive");
});

test("test_export writes static, escaped, standalone HTML and reports missing evidence offline", async () => {
  const bad = '</pre><script>alert("Hi")</script><img src=x onerror="1">&';
  const report = await m.saveArtifact("summary", "text/markdown");
  const bytes = Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.alloc(145678, 127), Buffer.from("ffd9", "hex")]);
  const pic = (await m.saveArtifact(bytes, "image/jpeg")).artifact_id;
  const s = { id: "offline", target: bad, bundle: "com.demo", plan: bad, checklist: ["review", bad], status: "inconclusive",
    started: 1, finished: 1001, report: report.artifact_id, logs: [],
    steps: [{ kind: "review", n: 0, before: "expired", after: pic, description: bad, detail: { result: bad }, elements: bad, at: 1 }],
    reviews: [{ checklist_item: 1, step: 0, screenshot: pic, requirement: bad, reason: bad, outcome: "passed" }] };
  const db = await m.database();
  db.prepare("INSERT INTO ui_tests VALUES(?,?,?)").run(s.id, JSON.stringify(s), Date.now());
  const directory = path.join(work.directory, "export");
  const r = await call({ action: "test_export", test_id: s.id, directory });
  assert.ok(["report.html", "report.md", "test.json", "review0.jpg"].every(name => r.files.includes(name)));
  assert.deepEqual(r.missing_artifacts, ["expired"]);
  assert.deepEqual(f.commands, []);
  const html = fs.readFileSync(path.join(directory, r.html), "utf8");
  assert.ok(html.includes("1 / 2 checklist items covered")); assert.ok(html.includes("Before unavailable"));
  assert.match(html, /default-src 'none'/); assert.doesNotMatch(html, /<script|<img src=x|src="https?:/i);
  assert.match(html, /&lt;script&gt;alert\(&quot;Hi&quot;\)&lt;\/script&gt;/);
  const images = [...html.matchAll(/src="data:image\/jpeg;base64,([^"]+)"/g)];
  assert.equal(images.length, 1);
  assert.deepEqual(Buffer.from(images[0][1], "base64"), bytes);
});

test("layout locates the exact overflowing component in a single inspector dump", async () => {
  f.inspect.stdout = inspector.replace("left: 12.5", "left: 395\n      | top: 20\n      | width: 90");
  const input = { action: "layout", bundle: "com.demo", source_lines: true };
  const result = await call(input);
  assert.equal(result.passed, false);
  assert.equal(result.issues[0].rule, "offscreen");
  assert.deepEqual(result.issues[0].source, { file: "entry/Demo.ets", line: 15, column: 7, packageName: "entry" });
  assert.equal(f.commands.filter(c => c.includes("-inspector")).length, 1);
  f.inspect.stdout = f.inspect.stdout.split("      | debugLine:")[0];
  const missing = await call(input);
  assert.equal(missing.has_debug_line, false);
  assert.equal(missing.issues[0].source, undefined);
  await assert.rejects(call({ ...input, bundle: "another.app" }), { code: "EVIDENCE_MISSING" });
  f.tables = [windows(), windows(40)];
  await assert.rejects(call(input), { code: "EVIDENCE_MISSING" });
  assert.ok(!f.commands.some(c => c.includes("dumpLayout")));
});

test("ArkUI compid uses key, while symbolic UITest ids and on-screen checks require the device tree", async () => {
  f.inspect.stdout = component;
  const visible = await scopedAssertion({ key: "submit" });
  assert.equal(visible.source, "arkui_inspector");
  assert.equal(visible.matches[0].key, "submit");
  f.tree.children[0].attributes.key = "native";
  f.commands = [];
  const found = await call({ action: "find", bundle: "com.demo", selectors: [
    { id: "Go" }, { key: "native" }, { id: "native" }, { key: "Go" }, { key: "submit" },
  ] });
  assert.deepEqual(found.results.map(r => r.count), [1, 1, 0, 0, 0]);
  assert.equal(f.commands.filter(c => c.includes("dumpLayout")).length, 1);
  assert.ok(!f.commands.some(c => c.includes("-inspector") || c.includes("apiversion")));
  assert.match(f.commands[0], /uitest dumpLayout/);
  f.commands = [];
  assert.equal((await scopedAssertion({ key: "native", state: "on_screen" })).passed, true);
  assert.match(f.commands[0], /uitest dumpLayout/);
});
