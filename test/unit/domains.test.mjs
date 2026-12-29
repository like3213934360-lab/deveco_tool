import { temporaryDirectory } from "../support/workspace.mjs";
// Pure domain logic (no device): bundled on the fly from src/ with esbuild.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { importFixture } from "../support/bundle.mjs";
import { zipFixture } from "../support/zip.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const out = temporaryDirectory("deveco-unit-");
after(() => fs.rmSync(out, { recursive: true, force: true }));
const entry = path.join(out, "entry.ts");
fs.writeFileSync(entry, [
  `export { LspMessages } from ${JSON.stringify(path.join(root, "src/core/lsp-client.ts"))};`,
  `export { previewFrame, previewFrameWait, previewSyncWait, previewWait } from ${JSON.stringify(path.join(root, "src/domains/previewer.ts"))};`,
  `export { validatePreview, scenarios } from ${JSON.stringify(path.join(root, "src/domains/preview-input.ts"))};`,
  `export { pngGray, blankScore } from ${JSON.stringify(path.join(root, "src/domains/ui-media.ts"))};`,
  `export { parseWindows, select, flatten, compactTree, center } from ${JSON.stringify(path.join(root, "src/domains/ui.ts"))};`,
  `export { checklist } from ${JSON.stringify(path.join(root, "src/domains/uitest.ts"))};`,
  `export { mergeCodexToml, mergeJsonConfig, installMcp } from ${JSON.stringify(path.join(root, "src/domains/hostconfig.ts"))};`,
  `export { projectAclPermissions, signedProfile } from ${JSON.stringify(path.join(root, "src/domains/sign.ts"))};`,
  `export { siteAllowed, regionBase } from ${JSON.stringify(path.join(root, "src/domains/auth.ts"))};`,
  `export { regionalRoutes } from ${JSON.stringify(path.join(root, "src/domains/region-services.ts"))};`,
  `export { apiOf, compatibility } from ${JSON.stringify(path.join(root, "src/domains/doctor.ts"))};`,
  `export { faultTime, buildFailureHints, parseCrash } from ${JSON.stringify(path.join(root, "src/domains/diagnose.ts"))};`,
  `export { scrollGesture, chordCodes, treeSignature, subtree, deviceText } from ${JSON.stringify(path.join(root, "src/domains/ui.ts"))};`,
  `export { createArgs, agreementsAccepted, emulatorFailure } from ${JSON.stringify(path.join(root, "src/domains/emulator.ts"))};`,
  `export { labelCloudSources, packCloudSections, windows, AUTHORITY } from ${JSON.stringify(path.join(root, "src/domains/knowledge.ts"))};`,
  `export { applicableSyscap, deviceCaps } from ${JSON.stringify(path.join(root, "src/domains/syscap.ts"))};`,
  `export { arktsModuleModels, arktsInitializationOptions } from ${JSON.stringify(path.join(root, "src/domains/arktsModules.ts"))};`,
  `export { parseDuration } from ${JSON.stringify(path.join(root, "src/domains/device.ts"))};`,
  `export { mergeCompileCommands, findCompileCommands } from ${JSON.stringify(path.join(root, "src/domains/native.ts"))};`,
  `export { inspectProject, projectRoots, findProjectRoot, selectRunModules, mainAbility, BuildOutputParser, cleanArguments, buildOutputs, readDependencyStamp, dependencyStamp } from ${JSON.stringify(path.join(root, "src/domains/project.ts"))};`,
  `export { readonlySqlAllowed, readonlyShellArgs, appDatabasePath } from ${JSON.stringify(path.join(root, "src/domains/device.ts"))};`,
  `export { exportDesign } from ${JSON.stringify(path.join(root, "src/domains/design-export.ts"))};`,
  `export { checkStaticHtml } from ${JSON.stringify(path.join(root, "src/domains/design-browser.ts"))};`,
  `export { profilerRuntime, extractLaunchMetrics, parseHiperfReport } from ${JSON.stringify(path.join(root, "src/domains/profiler.ts"))};`,
].join("\n"));
fs.symlinkSync(path.join(root, "node_modules"), path.join(out, "node_modules"), "junction"); // junction: no admin rights needed on Windows
const m = await importFixture(path.join(out, "entry.mjs"), { entryPoints: [entry], nodePaths: [path.join(root, "node_modules")] });

test("preview rejects malformed streams and mismatched JPEG dimensions", () => {
  const header = Buffer.alloc(40);
  header.writeUInt32BE(0x12345678);
  for (const i of [4, 12]) header.writeUInt32BE(400, i);
  for (const i of [8, 16]) header.writeUInt32BE(600, i);
  const packet = hex => Buffer.concat([header, Buffer.from(hex, "hex")]);
  const wrongWidth = "ffd8ffc0000b080258019101011100ffda0008010100003f0000ffd9";
  const sof = "ffc0000b080258019001011100", scan = "ffda0008010100003f0000ffd9";
  for (const frame of [sof, sof.replace("ffc0", "ffc2")]) {
    const jpeg = "ffd8ffe10006ffc0ffff" + frame + scan; // Ignore apparent markers inside APP1.
    assert.deepEqual(m.previewFrame(packet(jpeg)), { width: 400, height: 600, jpeg: Buffer.from(jpeg, "hex") });
  }
  for (const bad of [Buffer.alloc(0), packet("ffd8ffffd9"), packet("ffd8ffe0ffff0000ffd9"), packet(wrongWidth),
    packet("ffd8" + sof + "ffd9"), packet("ffd8" + sof + sof + scan), packet("ffd8" + sof.replace("ffc0", "ffc3") + scan),
    packet("ffd8" + sof.replace("000b", "0001") + scan), packet("ffd8" + sof + scan.replace("0008", "0007"))])
    assert.throws(() => m.previewFrame(bad), { code: "PREVIEW_FRAME_INVALID" });
});

test("preview reports which frame or inspector condition is still unmet without accepting an unsettled sample", () => {
  const viewport = { width: 400, height: 600 };
  assert.equal(m.previewFrameWait(viewport, undefined, 200), "no_frame");
  assert.equal(m.previewFrameWait(viewport, { width: 600, height: 400 }, 220), "viewport_mismatch");
  assert.equal(m.previewFrameWait(viewport, viewport, 149), "frame_not_quiet");
  assert.equal(m.previewFrameWait(viewport, viewport, 150), undefined);
  assert.equal(m.previewSyncWait(false, true, []), "frame_changed");
  assert.equal(m.previewSyncWait(true, false, []), "tree_changed");
  assert.equal(m.previewSyncWait(true, true, ["pending_render"]), "pending_render");
  assert.equal(m.previewSyncWait(true, true, []), undefined);
});

test("preview keeps both inspector receipts and the final read within one observation deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const waits = m.previewWait(() => t.signal, phase => new Error("Timeout in " + phase));
  const receipt = ms => waits.until(() => { now += ms; return true; }, "inspector receipt");
  const observe = (second, layout = 0) => waits.until(async () => {
    await receipt(3000);
    await receipt(second);
    now += layout;
    return "frame";
  }, "settled initial frame");
  assert.equal(await observe(2999), "frame");
  await assert.rejects(observe(3000), /Timeout in inspector receipt/);
  await assert.rejects(observe(2999, 1), /Timeout in settled initial frame/);
  assert.equal(waits.phase, "start");
  assert.equal(await observe(2000), "frame", "a new observation has a new deadline");
});

test("preview preserves the original failure or cancellation through nested waits", async () => {
  const controller = new AbortController(), reason = new Error("Previewer command stream closed");
  const waits = m.previewWait(() => controller.signal, () => new Error("Unexpected timeout"));
  const inspect = read => waits.until(() => waits.until(read, "inspector receipt"), "settled initial frame");
  const malformed = new Error("Malformed Previewer reply");
  await assert.rejects(inspect(async () => { throw malformed; }), error => error === malformed);
  let reads = 0;
  const pending = inspect(() => { reads++; return false; });
  await Promise.resolve(); // Let the first unsuccessful read enter its abortable delay.
  assert.equal(waits.phase, "inspector receipt");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  await assert.rejects(inspect(() => ++reads), error => error === reason);
  assert.equal(reads, 1);
  assert.equal(waits.phase, "start");
});

test("preview validates all tap coordinates against the viewport at that step", () => {
  const resize = { op: "resize", width: 600, height: 400, dpi: 240 };
  const tap = { op: "tap", x: 599, y: 399 };
  m.validatePreview({ page: "pages/Index", preview_steps: [resize, tap] });
  for (const steps of [[tap], [resize, { ...tap, y: 400 }], [resize, resize]])
    assert.throws(() => m.validatePreview({ page: "pages/Index", preview_steps: steps }), { code: "INVALID_INPUT" });
});

test("preview validates independent scenarios and the boundaries of live requests", () => {
  const page = "pages/Index", component = { source: "cards/Preview", name: "Card" };
  const tap = { op: "tap", x: 400, y: 300 };
  const small = { id: "small", viewport: { width: 300, height: 500, dpi: 160 } };
  const input = { page, product: "main", modules: ["app"], theme: "dark", preview_steps: [tap],
    variants: [{ ...small, preview_steps: [] }, { id: "b", module: "app@large", product: "tablet" }] };
  m.validatePreview(input);
  assert.deepEqual(m.scenarios(input).map(v => [v.product, v.modules, v.steps, v.theme]),
    [["main", ["app"], [], "dark"], ["tablet", ["app@large"], [tap], "dark"]]);
  const session_id = "selected";
  for (const invalid of [{}, { page, component }, { page, data: {} }, { page, variants: [{ id: "a", data: {} }] },
    { page, variants: [small, small] }, { page, preview_steps: [tap], variants: [small] }, { page, modules: ["a", "b"] }, { page, modules: ["entry@"] },
    { page, session: "open", variants: [small] }, { component, session: "open" }, { page, session_id },
    { session: "continue" }, { session: "continue", session_id, viewport: small.viewport },
    { component, variants: [{ id: "v", page }] }, { variants: [{ id: "a", page }, small] },
    { session: "refresh", session_id, preview_steps: [] }, { session: "refresh" },
    { session: "close", session_id, preview_steps: [] }])
    assert.throws(() => m.validatePreview(invalid), { code: "INVALID_INPUT" });
});

test("LSP framing preserves message order and content across every pair of cuts", () => {
  const messages = [{ text: "é字🌏�" }, { id: 0 }];
  const frames = Buffer.concat(messages.map(message => {
    const body = Buffer.from(JSON.stringify(message));
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  }));
  for (let first = 0; first <= frames.length; first++) {
    for (let last = first; last <= frames.length; last++) {
      const reader = new m.LspMessages();
      const decoded = [frames.subarray(0, first), frames.subarray(first, last), frames.subarray(last)]
        .flatMap(part => [...reader.receive(part)]);
      assert.deepEqual(decoded, messages, `cuts ${first}, ${last}`);
    }
  }
});

test("LSP requires one unambiguous byte count across every header split", () => {
  const headers = ["X-A: 0", "cOnTeNt-LeNgTh:\t2 ", "X-B: 1"];
  const cases = [headers, ...["2", "02", "10", "unknown"].flatMap(value => [
    [`Content-Length: ${value}`, ...headers], [...headers, `Content-Length: ${value}`],
  ])];
  for (const fields of cases) {
    const frame = Buffer.from(fields.join("\r\n") + "\r\n\r\n{}");
    for (let cut = 0; cut <= frame.length; cut++) {
      const reader = new m.LspMessages();
      const read = () => [...reader.receive(frame.subarray(0, cut)), ...reader.receive(frame.subarray(cut))];
      if (fields === headers) assert.deepEqual(read(), [{}]);
      else assert.throws(read, { code: "LSP_PROTOCOL_ERROR" });
    }
  }
});

test("LSP rejects malformed UTF-8 inside JSON strings at every chunk boundary", () => {
  for (const bytes of [[0xff], [0xc3, 0x28], [0xe2, 0x82], [0xc0, 0xaf], [0xed, 0xa0, 0x80]]) {
    const body = Buffer.concat([Buffer.from('{"path":"'), Buffer.from(bytes), Buffer.from('"}')]);
    const frame = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
    for (let cut = 0; cut <= frame.length; cut++) {
      const reader = new m.LspMessages();
      assert.throws(() => [...reader.receive(frame.subarray(0, cut)), ...reader.receive(frame.subarray(cut))], { code: "LSP_PROTOCOL_ERROR" });
    }
  }
});

test("LSP header limit excludes every byte of the delimiter, even across reads", () => {
  const tooLong = Buffer.alloc(8193, "a");
  assert.throws(() => [...new m.LspMessages().receive(tooLong)], { code: "LSP_PROTOCOL_ERROR" });
  for (const size of [8191, 8192, 8193]) {
    const frame = Buffer.from("Content-Length: 2\r\nX-Pad: ".padEnd(size, "a") + "\r\n\r\n{}");
    for (let cut = size; cut <= size + 4; cut++) {
      const reader = new m.LspMessages();
      const read = () => [...reader.receive(frame.subarray(0, cut)), ...reader.receive(frame.subarray(cut))];
      if (size <= 8192) assert.deepEqual(read(), [{}], `header ${size}, cut ${cut}`);
      else assert.throws(read, { code: "LSP_PROTOCOL_ERROR" });
    }
  }
});

test("regional service discovery validates every credential destination", () => {
  const routes = { spaceintroduce: "https://sg.devecostudio.huawei.com", agcups: "https://connect-api.cloud.huawei.com", agcsign: "https://connect-api-dra.cloud.huawei.com" };
  const response = (entries) => JSON.stringify({ resultCode: 0, services: { "com.huawei.devecostudio.region": entries } });
  assert.deepEqual(m.regionalRoutes(response(routes)), routes);
  for (const value of [undefined, "https://huawei.com.example.org", "http://a.huawei.com", "https://x@a.huawei.com", "https://a.huawei.com:123", "https://a.huawei.com/path"]) {
    assert.throws(() => m.regionalRoutes(response({ ...routes, agcsign: value })), { code: "HTTP_ERROR" });
  }
  for (const body of ["", "null", "{}"]) assert.throws(() => m.regionalRoutes(body), { code: "HTTP_ERROR" });
});

test("tree depth and interactivity retain their semantics and explain every omitted node", () => {
  const nodes=m.flatten({attributes:{bounds:'[0,0][100,100]'},children:[
    {attributes:{type:'WindowScene',key:'scene',bounds:'[0,0][100,100]'},children:[
      {attributes:{type:'Button',text:'Ready',bounds:'[0,0][20,20]'}},
    ]},
  ]});
  const filtered=m.compactTree(nodes,{depth:1,interactive:true});
  assert.equal(filtered.tree,''); assert.equal(filtered.shown_nodes,0);
  assert.equal(filtered.filtered_nodes.depth,2); assert.equal(filtered.filtered_nodes.interactive,1);
  assert.equal(filtered.filtered_nodes.geometry,0); assert.match(filtered.hint,/interactive=false/);
  const rootOnly=m.compactTree(nodes,{depth:1,interactive:false});
  assert.equal(rootOnly.shown_nodes,1); assert.match(rootOnly.tree,/#0 /); assert.doesNotMatch(rootOnly.tree,/WindowScene/);
  assert.equal(m.compactTree(nodes,{depth:2,interactive:false}).shown_nodes,2);
  const all=m.compactTree(nodes,{depth:0,interactive:false,limit:3});
  assert.equal(all.shown_nodes,3); assert.equal(all.truncated,false);
  const limited=m.compactTree(nodes,{depth:0,interactive:false,limit:1});
  assert.equal(limited.shown_nodes,1); assert.equal(limited.filtered_nodes.limit,2); assert.equal(limited.truncated,true);
  assert.match(limited.tree,/2 more matching nodes/);
  const page=m.compactTree(nodes,{interactive:true,offset:1,limit:1});
  assert.equal(page.shown_nodes,1); assert.match(page.tree,/#2 Button.*Ready/);
  assert.equal(page.filtered_nodes.interactive,1); assert.equal(page.filtered_nodes.offset,1);
  assert.equal(page.truncated,false); assert.equal(page.next_offset,null);
  const end=m.compactTree(nodes,{interactive:true,offset:3});
  assert.equal(end.shown_nodes,0); assert.match(end.hint,/offset/);
  assert.equal(end.filtered_nodes.offset,2); assert.equal(end.next_offset,null);
  const refs={id:"page",shown:new Set()};
  const middle=m.compactTree(nodes,{interactive:false,offset:1,limit:1,refs});
  assert.equal(middle.next_offset,2);
  assert.deepEqual([...refs.shown],[1],"skipped and truncated nodes must not receive a reference");
  assert.equal(m.compactTree(nodes,{bundle:'other'}).filtered_nodes.bundle,3);
  assert.equal(m.compactTree([]).shown_nodes,0);
});

test("only a later modal in the same window covers a control and a presence query cannot bypass it", () => {
  const item = (type, key, attrs = {}, children = []) => ({
    attributes: { type, key, hostWindowId:"4", bounds:"[10,20][80,80]", visible:true, ...attrs }, children
  });
  const nodes = m.flatten(item("Root", "root", {}, [
    item("Button", "behind"), item("Button", "peer", {hostWindowId:"5"}),
    item("Button", "partial", {bounds:"[0,0][85,85]"}),
    item("SheetWrapper", "wrapper", {clickable:true}, [item("SheetPage", "sheet", {}, [
      item("Button", "done"), item("Button", "disabled", {enabled:false}), item("Button", "hidden", {visible:false})
    ])])
  ]));
  const find = (key, state) => m.select(nodes, {key,state});
  assert.equal(find("behind").length,0);
  assert.equal(find("behind","covered")[0].covered_by.type,"SheetPage");
  assert.equal(find("partial")[0].covered_by.extent, "center");
  assert.equal(find("peer","actionable").length,1);
  assert.equal(find("done","actionable").length,1);
  assert.equal(find("disabled","actionable").length,0);
  assert.equal(find("hidden","present").length,1);
  assert.throws(()=>m.center(find("behind","present")[0]),{code:"UI_OCCLUDED"});
  assert.throws(()=>m.center(find("disabled")[0]),{code:"UI_NOT_ACTIONABLE"});
  const many = m.flatten(item("Root", "root", {}, [item("Button", "behind"), item("Dialog", "cover"),
    ...Array.from({length:20},(_,i)=>item("Popup", "other"+i, {bounds:"[200,200][240,240]"}))]));
  assert.equal(m.select(many,{key:"behind",state:"covered"})[0].covered_by.type,"Dialog");
});

test("UI selectors combine semantic attributes, text modes, subtree and negative indices", () => {
  const nodes = m.flatten({ attributes: { id: "root", bounds: "[0,0][100,100]" }, children: [
    { attributes: { id: "local", key: "a", text: "Save draft", description: "Store locally", scrollable: "true", focused: "true", bounds: "[0,0][50,20]" } },
    { attributes: { id: "remote", key: "b", text: "Save all", description: "Store remotely", bounds: "[0,20][50,40]" } },
  ] });
  assert.equal(m.select(nodes, { text: "save", text_match: "prefix", description: "locally", focused: true, scrollable: true })[0].key, "a");
  assert.equal(m.select(nodes, { text: "save", index: -1 })[0].key, "b");
  assert.equal(m.select(nodes, { text: "all", text_match: "suffix" })[0].key, "b");
  assert.equal(m.select(nodes, { text: "save", text_match: "exact" }).length, 0);
  assert.equal(m.select(nodes, { text: "save", within: "a" }).length, 1);
  assert.equal(m.select(nodes, { id: "local" })[0].key, "a");
  assert.equal(m.select(nodes, { key: "root" }).length, 0);
  for (const selector of [{}, { text: "save" }, { focused: true }, { text: "absent" }]) {
    const all = m.select(nodes, selector);
    for (let index = -nodes.length - 1; index <= nodes.length + 1; index++) {
      const expected = all.at(index);
      assert.deepEqual(m.select(nodes, { ...selector, index }), expected ? [expected] : []);
    }
  }
});

test("XPath tree relationships intersect regex, semantic filters, scope and final index", () => {
  const nodes = m.flatten({ attributes: { type: "Column", key: "root", bounds: "[0,0][200,200]" }, children: [
    { attributes: { type: "Text", text: "账户 & 用户", bounds: "[0,0][80,20]" } },
    { attributes: { type: "Row", key: "row", bounds: "[0,20][200,80]" }, children: [
      { attributes: { type: "Button", id: "first", accessibilityLevel: "yes", text: "Save 12", description: "Store locally", clickable: true, bounds: "[0,20][80,40]" } },
      { attributes: { type: "Button", id: "second", text: "Save 24", description: "Store remotely", clickable: true, bounds: "[80,20][160,40]" } },
      { attributes: { type: "Button", id: "hidden", text: "Save 48", visible: false, bounds: "[80,20][160,40]" } },
    ] },
  ] });
  const ids = (selector) => m.select(nodes, selector).map((node) => node.id);
  assert.deepEqual(ids({ xpath: '//Button[preceding-sibling::Button[@id="first"]]', regex: { text: "^save [0-9]+$", description: "remotely$" }, within: "row", clickable: true, index: -1 }), ["second"]);
  assert.deepEqual(ids({ xpath: '//Text[@text="账户 & 用户"]/following-sibling::Row/Button[1]' }), ["first"]);
  assert.deepEqual(ids({ xpath: '//Button[ancestor::Column[@key="root"]]', within: "row", regex: { id: "^(first|second)$" }, index: -1 }), ["second"]);
  assert.deepEqual(ids({ regex: { text: "^save" }, regex_flags: "" }), []);
  assert.deepEqual(ids({ xpath: '//Button[@accessibilityLevel="yes" and @bounds="[0,20][80,40]"]' }), ["first"]);
  const scoped = nodes.filter((node) => node.id === "second");
  assert.equal(m.select(scoped, { xpath: '//Button[@id="second"]' })[0].id, "second");
  for (const selector of [{ xpath: "//Button[" }, { xpath: "count(//Button)" }, { xpath: "//Button/@id" }, { regex: { text: "[" } }, { regex: {} }, { regex: { text: "Save" }, regex_flags: "gg" }, { regex_flags: "" }])
    assert.throws(() => m.select(nodes, selector), { code: "INVALID_INPUT" });
});

test("expensive regular expressions are interrupted without weakening the query", () => {
  const nodes = m.flatten({ attributes: { text: "a".repeat(40) + "!", bounds: "[0,0][20,20]" } });
  assert.throws(() => m.select(nodes, { regex: { text: "^(a+)+$" } }), { code: "UI_QUERY_TIMEOUT" });
});

test("module cleanup sends only validated product/module targets to hvigor", () => {
  const project = { product: "demo", modules: [{ name: "phone", target: "test" }, { name: "watch", target: "default" }] };
  assert.deepEqual(m.cleanArguments(project, ["phone"]), ["--mode", "module", "-p", "product=demo", "-p", "module=phone@test", "clean"]);
  assert.deepEqual(m.cleanArguments(project), ["clean"]);
  assert.throws(() => m.cleanArguments(project, ["missing"]), { code: "INVALID_INPUT" });
  assert.throws(() => m.cleanArguments(project, ["phone"], "project"), { code: "INVALID_INPUT" });
  assert.throws(() => m.cleanArguments(project, []), { code: "INVALID_INPUT" });
});

test("read-only shell queries quick fixes without allowing mutation or extra arguments", () => {
  assert.deepEqual(m.readonlyShellArgs(" bm quickfix -q -b com.example.app "), ["bm", "quickfix", "-q", "-b", "com.example.app"]);
  assert.deepEqual(m.readonlyShellArgs("bm dump -n com.example.app"), ["bm", "dump", "-n", "com.example.app"]);
  for (const command of [
    "bm quickfix -r -b com.example.app", "bm quickfix -a -f patch.hqf", "bm quickfix -q",
    "bm quickfix -q -b", "bm quickfix -q -b -r", "bm quickfix -q -b com.example.app -r",
    "bm quickfix -q -b com.example.app; reboot", "bm install app.hap", "reboot", "hilog -r",
  ]) assert.throws(() => m.readonlyShellArgs(command), { code: "INVALID_INPUT" }, command);
});

test("read-only shell validates arguments of commands that can mutate devices", () => {
  for (const command of ["ls /data/local/tmp", "uname -a", "param get ohos.qemu.hvd.name", "ifconfig", "ifconfig wlan0", "ifconfig -a", "mount", "date", "date -u +%Y", "getprop", "hilog -x", "hidumper -s WindowManagerService", "power-shell dump", "wm size"]) {
    assert.deepEqual(m.readonlyShellArgs(command), command.split(" "), command);
  }
  for (const command of ["ifconfig wlan0 down", "ifconfig wlan0 1.2.3.4", "mount -o remount,rw /", "date -s 2026-01-01", "date 101512002026", "hilog -w start", "hilog -G 16M", "hilog -r", "hidumper -s RenderService -a flush", "power-shell display", "wm size 100x100", "snapshot_display -f /data/local/tmp/x.png", "param set test value", "param get x set y", "date -u; reboot", "date\nreboot", "date\rreboot", "cat 'file'", "cat \\file"]) {
    assert.throws(() => m.readonlyShellArgs(command), { code: "INVALID_INPUT" }, command);
  }
});

test("SQLite shorthand requires the exact module instead of assuming entry", () => {
  assert.equal(m.appDatabasePath("com.example.app", "app.db", "default"), "/data/app/el2/100/database/com.example.app/default/rdb/app.db");
  assert.equal(m.appDatabasePath("com.example.app", "app.db", "entry"), "/data/app/el2/100/database/com.example.app/entry/rdb/app.db");
  assert.throws(() => m.appDatabasePath("com.example.app", "app.db"), (e) => e.code === "INVALID_INPUT" && /module.json5/.test(e.hint));
  assert.throws(() => m.appDatabasePath("com.example.app", "app.db", "../default"), { code: "INVALID_INPUT" });
});

test("parses the WindowManagerService window table", () => {
  const raw = [
    "WindowName           DisplayId Pid     WinId Type Mode Flag ZOrd Orientation [ x    y    w    h    ]",
    "nimble_widget_app0   0         2494    197   1    1    0    3    0           [ 0    0    1276 2848 ]",
    "SCBStatusBar24       0         1453    27    2108 1    0    2202 0           [ 0    0    1320 117  ]",
    "---------------------------------------------------------------------------------------",
    "xxwidgt0             0         6628    200   1    1    0    -1   0           [ 0    0    1276 2848 ]",
    "-------------------------------------ScreenGroup 1-------------------------------------",
    "WindowName           DisplayId Pid     WinId Type Mode Flag ZOrd Orientation [ x    y    w    h    ]",
    "second_screen       2         2494    301   1    1    0    3    0           [ 0    0    1024 768  ]",
    "Focus window: 197",
    "All Focus window:",
    "DisplayId: 0 WindowId: 197",
    "DisplayId: 2 WindowId: 301",
    "Total window num: 4",
  ].join("\n");
  for (const invalid of ["", "Focus window: 3", raw.split("Focus window:")[0], raw.replace("second_screen", "bad data")]) {
    assert.throws(() => m.parseWindows(invalid), { code: "DEVICE_OUTPUT_INVALID" });
  }
  const w = m.parseWindows(raw);
  assert.equal(w.length, 4);
  assert.deepEqual(w[0], { id: 197, name: "nimble_widget_app0", pid: 2494, display: 0, type: 1, focused: true, visible: true, bounds: [0, 0, 1276, 2848] });
  assert.equal(w[2].visible, false);
  assert.equal(w[3].visible, true); assert.equal(w[3].focused, true);
});

test("splits a test plan into a checklist", () => {
  assert.deepEqual(m.checklist("1. 打开首页\n2) 点击登录\n- 看到欢迎"), ["打开首页", "点击登录", "看到欢迎"]);
  assert.deepEqual(m.checklist("打开首页。点击登录。"), ["打开首页。", "点击登录。"]);
  assert.deepEqual(m.checklist("1. 首页\n第二屏\n- 终点"), ["首页", "第二屏", "终点"]);
  assert.deepEqual(m.checklist("A\nB"), ["A", "B"]);
  for (const invalid of ["   ", "1. \n2. item", "step\n".repeat(51), "- item\n".repeat(51)])
    assert.throws(() => m.checklist(invalid), { code: "INVALID_INPUT" });
});

test("checklist preserves versions and dotted tokens without losing sentence or list boundaries", () => {
  assert.deepEqual(m.checklist("Codex v1.4.6 验证。Hello World 可见；点击后 Welcome 可见。"),
    ["Codex v1.4.6 验证。", "Hello World 可见；", "点击后 Welcome 可见。"]);
  assert.deepEqual(m.checklist("1.4.6 验证。安装 26.0.0.105；检查 3.14。"),
    ["1.4.6 验证。", "安装 26.0.0.105；", "检查 3.14。"]);
  assert.deepEqual(m.checklist("Open Index.ets at https://example.com/v1.4.6. Check 127.0.0.1:5555!"),
    ["Open Index.ets at https://example.com/v1.4.6.", "Check 127.0.0.1:5555!"]);
  assert.deepEqual(m.checklist("1. 验证 v1.4.6\n2)检查 3.14\n3、打开 Index.ets"),
    ["验证 v1.4.6", "检查 3.14", "打开 Index.ets"]);
  assert.deepEqual(m.checklist("v1.4.6 验证.\nNext step. Finish."), ["v1.4.6 验证.", "Next step.", "Finish."]);
});

test("sqlite guard only allows read statements by default", () => {
  assert.ok(m.readonlySqlAllowed("select * from t; pragma table_info(t)"));
  assert.ok(m.readonlySqlAllowed(".tables"));
  assert.ok(!m.readonlySqlAllowed("select 1; delete from t"));
  assert.ok(!m.readonlySqlAllowed("update t set a=1"));
});

test("merges host MCP configs idempotently (JSON + TOML)", () => {
  const spec = { command: "/usr/bin/node", args: ["/x/cli.js", "mcp"], env: { A: "1" } };
  const data = { mcpServers: { other: { command: "y" } } };
  assert.equal(m.mergeJsonConfig(data, "standard", "deveco", spec, false).changed, true);
  assert.equal(m.mergeJsonConfig(data, "standard", "deveco", spec, false).changed, false);
  assert.ok(data.mcpServers.other);
  const oc = {};
  m.mergeJsonConfig(oc, "opencode", "deveco", spec, false);
  assert.deepEqual(oc.mcp.deveco.command, ["/usr/bin/node", "/x/cli.js", "mcp"]);
  const toml = 'model = "o3"\n\n[mcp_servers.deveco]\ncommand = "old"\n[mcp_servers.deveco.env]\nX = "1"\n\n[mcp_servers.other]\ncommand = "a"\n';
  assert.equal(m.mergeCodexToml(toml, "deveco", spec, false).changed, false);
  const merged = m.mergeCodexToml(toml, "deveco", spec, true).text;
  assert.ok(merged.includes('model = "o3"') && merged.includes("[mcp_servers.other]") && !merged.includes('"old"') && !merged.includes('X = "1"'));
  assert.ok(merged.includes('args = ["/x/cli.js", "mcp"]') && merged.includes('A = "1"'));
});

test("skill-only hosts receive actionable MCP registration guidance", async () => {
  for (const host of ["deveco", "atomcode", "dsh"]) {
    await assert.rejects(m.installMcp(host), (e) => e.code === "INVALID_INPUT" && /skill export\/install only/.test(e.hint) && e.details.hosts.includes("codex"));
  }
});

test("derives ACL permissions from module.json5 and SDK definitions", () => {
  const dir = fs.mkdtempSync(path.join(out, "acl-"));
  fs.mkdirSync(path.join(dir, "src/main"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src/ohosTest"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/main/module.json5"), '{ module: { requestPermissions: [{ name: "ohos.permission.INTERNET" }, { name: "ohos.permission.READ_AUDIO" }] } }');
  fs.writeFileSync(path.join(dir, "src/ohosTest/module.json5"), '{ module: { requestPermissions: [{ name: "ohos.permission.SYSTEM_FLOAT_WINDOW" }] } }');
  const defs = path.join(dir, "defs.json");
  fs.writeFileSync(defs, JSON.stringify({ definePermissions: [
    { name: "ohos.permission.INTERNET", availableLevel: "normal", availableType: "NORMAL", provisionEnable: true },
    { name: "ohos.permission.READ_AUDIO", availableLevel: "system_basic", availableType: "NORMAL", provisionEnable: true },
    { name: "ohos.permission.SYSTEM_FLOAT_WINDOW", availableLevel: "system_basic", availableType: "NORMAL", provisionEnable: true },
    { name: "ohos.permission.X", availableLevel: "system_basic", availableType: "SYSTEM", provisionEnable: true },
  ] }));
  fs.writeFileSync(path.join(dir, "build-profile.json5"), '{app:{products:[{name:"default"}]},modules:[{name:"entry",srcPath:"."}]}');
  const { modules } = m.inspectProject(dir);
  assert.deepEqual(m.arktsModuleModels(dir, out).models[0].permissions, ["ohos.permission.INTERNET", "ohos.permission.READ_AUDIO"]);
  const r = m.projectAclPermissions(modules, defs);
  assert.throws(() => m.projectAclPermissions(modules, path.join(dir, "missing.json")), { code: "TOOLCHAIN_MISSING" });
  fs.writeFileSync(defs, '{"definePermissions":{}}');
  assert.throws(() => m.projectAclPermissions(modules, defs), { code: "SDK_DATA_INVALID" });
  assert.deepEqual(r.acl, ["ohos.permission.READ_AUDIO", "ohos.permission.SYSTEM_FLOAT_WINDOW"]);
  assert.equal(r.requested.length, 3);
});

test("login region endpoints and site checks", () => {
  assert.equal(m.regionBase.cn, "https://cn.devecostudio.huawei.com");
  assert.equal(m.regionBase.global, "https://devecostudio.huawei.com");
  assert.ok(m.siteAllowed("cn", "1") && !m.siteAllowed("cn", "5"));
  assert.ok(m.siteAllowed("global", "7") && !m.siteAllowed("global", "1"));
  assert.ok(m.siteAllowed("cn", null));
  assert.equal(m.siteAllowed("global", null), false);
});

test("SDK compatibility assessment", () => {
  assert.equal(m.apiOf("5.0.0(12)"), 12);
  assert.equal(m.apiOf("6.0.2(22)"), 22);
  assert.equal(m.apiOf("26.0.0"), 26);
  assert.equal(m.compatibility({ compile: "6.0.2(22)", compatible: "5.0.0(12)" }, 22, 20).ok, true);
  const bad = m.compatibility({ compile: "6.0.2(22)", compatible: "6.0.0(20)" }, 20, 18);
  assert.equal(bad.ok, false);
  assert.equal(bad.detail.problems.length, 2);
});

test("blank-screen smoke check decodes PNG and detects solid screens", async () => {
  const zlib = await import("node:zlib");
  const png = (w, h, pixel) => {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = y % 2 ? 2 : 1; const row = Buffer.alloc(w * 3); for (let x = 0; x < w; x++) row.set(pixel(x, y), x * 3);
      // encode with Sub (odd rows Up) filters to exercise the decoder
      const prev = y ? Buffer.from(raw.subarray((y - 1) * (w * 3 + 1) + 1, y * (w * 3 + 1))) : null;
      for (let i = 0; i < w * 3; i++) raw[y * (w * 3 + 1) + 1 + i] = y % 2 ? (row[i] - (prevRows[y - 1]?.[i] ?? 0)) & 0xff : (row[i] - (i >= 3 ? row[i - 3] : 0)) & 0xff;
      prevRows[y] = row; void prev; }
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  };
  const prevRows = [];
  const white = m.pngGray(png(64, 128, () => [255, 255, 255]));
  assert.equal(white.width, 64);
  assert.equal(m.blankScore(white).blank, true);
  prevRows.length = 0;
  const content = m.pngGray(png(64, 128, (x, y) => (y > 40 && y < 80 && x > 10 && x < 54 && (x + y) % 3 ? [0, 0, 0] : [255, 255, 255])));
  assert.equal(content.gray[0], 255);
  assert.equal(m.blankScore(content).blank, false);
});

test("faultlog names carry epoch or device-local timestamps", () => {
  assert.deepEqual(m.faultTime("jscrash-com.a.b-20020075-1790589122140"), { ms: 1790589122140, local: false });
  const local = m.faultTime("cppcrash-com.dream.app-20020075-20260928124716885.log");
  assert.equal(local.local, true);
  assert.equal(local.ms, Date.UTC(2026, 8, 28, 12, 47, 16, 885));
  assert.equal(m.faultTime("appfreeze-x-20260928124716").ms, Date.UTC(2026, 8, 28, 12, 47, 16));
  assert.equal(m.faultTime("sysfreeze-noname"), undefined);
  assert.equal(m.faultTime("appfreeze-x-20260230124716"), undefined);
  assert.equal(m.faultTime("jscrash-x-20261228128016000.log"), undefined);
});

test("key chords and tree signatures", () => {
  assert.deepEqual(m.chordCodes(["ctrl", "a"]), [2072, 2017]);
  assert.deepEqual(m.chordCodes(["ctrl", "shift", "z"]), [2072, 2047, 2042]);
  assert.throws(() => m.chordCodes(["a", "b", "c", "d"]));
  assert.throws(() => m.chordCodes(["nokey"]));
  const node = (text) => ({ type: "Text", text, clickable: true, key: null, rect: { x1: 0, y1: 0, x2: 10, y2: 10 }, checked: null, selected: null });
  assert.equal(m.treeSignature([node("a")]), m.treeSignature([node("a")]));
  assert.notEqual(m.treeSignature([node("a")]), m.treeSignature([node("b")]));
});

test("relative durations for log windows", () => {
  assert.equal(m.parseDuration("30s"), 30000);
  assert.equal(m.parseDuration("2.5m"), 150000);
  assert.equal(m.parseDuration("120"), 120000);
  assert.equal(m.parseDuration("1h"), 3600000);
  assert.throws(() => m.parseDuration("5 minutes"));
});

test("emulator create arguments and license state", () => {
  assert.deepEqual(m.createArgs({ name: "E", device_type: "foldable", os_version: "HarmonyOS 6.0.0(20)", screen: ["2200 2480 480 7.8", "1080 2480 480 6.4"], hot_boot: false, instance_path: "/i", force: true }),
    ["-create", "E", "-deviceType", "foldable", "-osVersion", "HarmonyOS 6.0.0(20)", "-instancePath", "/i", "-screen", "2200 2480 480 7.8", "1080 2480 480 6.4", "-hotBoot", "false"]);
  assert.throws(() => m.createArgs({ name: "E", device_type: "phone", os_version: "x", screen: ["1080x2340"] }));
  assert.equal(m.agreementsAccepted("HarmonyOS_Software_Service_Agreement:agree\nHarmonyOS_SDK_Agreement:agree\n"), true);
  assert.equal(m.agreementsAccepted("HarmonyOS_Software_Service_Agreement:agree\nHarmonyOS_SDK_Agreement:disagree\n"), false);
  assert.equal(m.agreementsAccepted(""), false);
});

test("subtrees match an ancestor walk for every four-node ordered forest and filter", () => {
  // Induction for any finite filtered forest with unique indices and each present parent before its children.
  // A(v) means that walking from v through present parents reaches a match, including v itself.
  // After k nodes, keep = {v.i | v in the prefix and A(v)}, and result lists those nodes in input order.
  // Initially both are empty. The prefix skipped by findIndex has no match, hence no chain to one.
  // At v, its chain either matches v or continues at its present parent. By the induction hypothesis,
  // that second case succeeds exactly when keep contains v.parent. A missing parent ends the chain.
  // The loop adds that fresh index and appends v exactly in these cases, preserving all earlier decisions.
  // At the end this gives the required ordered result, including an empty result when no match exists.
  for (let p1 = -1; p1 < 1; p1++) for (let p2 = -1; p2 < 2; p2++) for (let p3 = -1; p3 < 3; p3++) {
    const parents = [-1, p1, p2, p3];
    for (let roots = 0; roots < 16; roots++) for (let present = 0; present < 16; present++) {
      const nodes = parents.map((parent, i) => ({
        i, parent: parent < 0 ? null : parent,
        [i % 2 ? "key" : "id"]: roots & (1 << i) ? "match" : "other",
      })).filter(n => present & (1 << n.i));
      // The string mask can match multiple ids/keys. Numeric targets include an absent index (4).
      for (const target of ["match", roots % 5]) {
        const expected = nodes.filter(n => {
          for (let i = n.i; i >= 0 && (present & (1 << i)); i = parents[i]) {
            if (target === "match" ? roots & (1 << i) : i === target) return true;
          }
          return false;
        });
        assert.deepEqual(m.subtree(nodes, target), expected, JSON.stringify({ parents, roots, present, target }));
      }
    }
  }
});

test("component subtree by id and device-side text encoding", () => {
  const n = (i, parent, id) => ({ i, parent, depth: 0, id, key: id, type: "X", text: "", rect: null });
  const nodes = [n(0, null, "root"), n(1, 0, "box"), n(2, 1, "a"), n(3, 2, "b"), n(4, 0, "other")];
  assert.deepEqual(m.subtree(nodes, "box").map((x) => x.id), ["box", "a", "b"]);
  assert.deepEqual(m.subtree(nodes, "nope"), []);
  const encoded = m.deviceText(`a"b $x 'q'`);
  assert.match(encoded, /^"\$\(printf '%s' '[A-Za-z0-9+/=]+' \| base64 -d\)"$/);
  assert.equal(Buffer.from(/'([A-Za-z0-9+/=]+)'/.exec(encoded)[1], "base64").toString(), `a"b $x 'q'`);
});

test("project root auto-detection searches down, never up", () => {
  const base = fs.mkdtempSync(path.join(out, "find-"));
  const proj = path.join(base, "work", "MyApp");
  fs.mkdirSync(path.join(proj, "AppScope"), { recursive: true });
  fs.writeFileSync(path.join(proj, "build-profile.json5"), "{}");
  assert.equal(m.findProjectRoot(base), proj);
  assert.equal(m.findProjectRoot(path.join(proj, "AppScope")), undefined);
});

test("launch selection refuses an ambiguous entry or ability before performing a deployment", () => {
  const root = path.join(out, "launch-choice"), dir = path.join(root, "src/main");
  fs.mkdirSync(dir, { recursive: true });
  const proj = { modules: [{ name: "entry", root, type: "entry" }] };
  const manifest = { name: "entry", abilities: [{ name: "Only" }] };
  const save = () => fs.writeFileSync(path.join(dir, "module.json5"), JSON.stringify({ module: manifest }));
  save();
  assert.equal(m.mainAbility(proj).ability, "Only");
  manifest.abilities.push({ name: "Second" });
  save();
  assert.throws(() => m.mainAbility(proj), { code: "PROJECT_INVALID" });
  assert.equal(m.mainAbility(proj, "entry", "Second").ability, "Second");
  manifest.mainElement = "Missing";
  save();
  assert.throws(() => m.mainAbility(proj), { code: "PROJECT_INVALID" });
  assert.throws(() => m.mainAbility(proj, "entry", "Missing"), { code: "INVALID_INPUT" });
  manifest.mainElement = "Only";
  save();
  proj.modules.push({ name: "watch", root, type: "entry" });
  assert.throws(() => m.mainAbility(proj), { code: "INVALID_INPUT" });
  assert.equal(m.mainAbility(proj, "entry").ability, "Only");
});

test("run module selection follows the device type (phone vs watch entry)", () => {
  const mod = (name, type, deviceTypes) => ({ name, type, deviceTypes, root: "/x/" + name, target: "default" });
  const project = { root: "/x", product: "default", products: ["default"], modules: [
    mod("default", "entry", ["phone", "tablet", "2in1"]), mod("watch", "entry", ["wearable"]), mod("utils", "har", ["default"]),
  ] };
  assert.deepEqual(m.selectRunModules(project, { deviceType: "phone" }).modules.map((x) => x.name), ["default"]);
  assert.deepEqual(m.selectRunModules(project, { deviceType: "wearable" }).modules.map((x) => x.name), ["watch"]);
  assert.throws(() => m.selectRunModules(project, {}), /Several runnable modules/);
  assert.throws(() => m.selectRunModules(project, { deviceType: "tv" }), /No runnable module supports device type tv/);
  assert.throws(() => m.selectRunModules(project, { modules: ["watch"], deviceType: "phone" }), /cannot run on this phone device/);
  assert.deepEqual(m.selectRunModules(project, { modules: ["watch"], deviceType: "wearable" }).modules.map((x) => x.name), ["watch"]);
  const single = { ...project, modules: [mod("phone", "entry", ["phone"])] };
  assert.equal(m.selectRunModules(single, {}).reason, "only runnable module");
  for (const deviceType of ["phone", "wearable", "tablet"]) for (const declared of ["phone", "wearable", "tablet"]) {
    const entry = mod("app", "entry", [declared]);
    for (const modules of [[entry], [project.modules[2], entry], [entry, project.modules[2]]]) {
      for (const choice of [{}, { modules: ["app"] }]) {
        const select = () => m.selectRunModules({ ...project, modules }, { deviceType, ...choice }).modules.map(x => x.name);
        if (deviceType === declared) assert.deepEqual(select(), ["app"]);
        else assert.throws(select, { code: "DEVICE_MISMATCH" });
      }
    }
  }
});

test("emulator CLI failures are detected from output (it exits 0)", () => {
  assert.equal(m.emulatorFailure("delete", "Device does not exist: x\n\nDevice delete fail.").code, "NOT_FOUND");
  assert.equal(m.emulatorFailure("delete", "[WARNING] Force delete enabled. Removing device folder:x\n\nDevice delete success."), undefined);
  assert.equal(m.emulatorFailure("stop", 'Stop emulator  "x"  failed, emulator is not exists.').code, "NOT_FOUND");
  assert.equal(m.emulatorFailure("stop", "Stop emulator x successfully"), undefined);
  assert.equal(m.emulatorFailure("create", "Device already exists. Please start it directly or use a different device name.\nDevice create fail.").code, "EMULATOR_FAILED");
  assert.equal(m.emulatorFailure("create", "The hotBoot parameter is not set, the default startup mode is cold boot.\n\nDevice create success. You can use the '-start' command to start it."), undefined);
  assert.equal(m.emulatorFailure("install_image", "The type or version entered is incorrect; download is not possible.").code, "EMULATOR_FAILED");
  assert.equal(m.emulatorFailure("install_image", "image is downloaded successfully."), undefined);
  assert.equal(m.emulatorFailure("remove_image", "No images are available in the local environment.").code, "NOT_FOUND");
});

test("signed profile summary is parsed from the p7b payload", () => {
  const payload = JSON.stringify({ "version-name": "2.0.0", type: "debug", "bundle-info": { "bundle-name": "com.a.b", "developer-id": "d1", "development-certificate": "-----BEGIN CERTIFICATE-----\n{x}\n-----END" }, "debug-info": { "device-ids": ["u1", "u2"] }, validity: { "not-before": 1, "not-after": 4102444800 }, acls: { "allowed-acls": ["ohos.permission.X"] } });
  const p7b = Buffer.concat([Buffer.from([0x30, 0x82, 0x10, 0x00]), Buffer.from(payload), Buffer.from([0xa0, 0x82, 0x7b, 0x7d])]);
  const { summary: s, payload: parsed } = m.signedProfile(p7b);
  assert.deepEqual(parsed, JSON.parse(payload));
  assert.equal(s.bundle, "com.a.b");
  assert.equal(s.devices, 2);
  assert.equal(s.expired, false);
  assert.deepEqual(s.acl_permissions, ["ohos.permission.X"]);
  assert.equal(m.signedProfile(Buffer.from("not a profile")), undefined);
  assert.throws(() => m.signedProfile(Buffer.from('{"version-name":"2",broken}')), { code: "SIGN_MATERIAL_INVALID" });
  assert.throws(() => m.signedProfile(Buffer.from(payload.replace("4102444800", '"bad-date"'))), { code: "SIGN_MATERIAL_INVALID" });
});

test("ArkTS checker: braces in comments/strings and HMS containers are not errors", async () => {
  const { createRequire } = await import("node:module");
  const chk = createRequire(import.meta.url)(path.join(root, "resources/vendor/arkts-check.cjs"));
  const dir = fs.mkdtempSync(path.join(out, "chk-"));
  const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
  const components = new Map([["Image", "atomic"], ["Column", "container"], ["HdsNavigation", "container"]]);
  const rules = (fn, f) => fn([f], dir, components).map((d) => d.rule);
  // A commented-out `Text() {` used to keep the scan "inside" the builder: every later method was flagged.
  const comment = write("A.ets", "@Component\nstruct A {\n  @Builder\n  item() {\n    Column() {\n      // Text() {\n      Text('a')\n    }\n  }\n  private later(): number {\n    const v: number = 1;\n    for (let i = 0; i < 2; i++) {}\n    return v;\n  }\n  build() { this.item() }\n}\n");
  assert.deepEqual(rules(chk.validateBuilderBodyStatements, comment), []);
  const strings = write("B.ets", "@Component\nstruct B {\n  @Builder\n  item() {\n    Text('{ open')\n    Text(`} close`)\n  }\n  private calc(): number {\n    const a: number = 1;\n    return a;\n  }\n  build() { this.item() }\n}\n");
  assert.deepEqual(rules(chk.validateBuilderBodyStatements, strings), []);
  // Real violations are still reported.
  const bad = write("C.ets", "@Component\nstruct C {\n  @Builder\n  item() {\n    let x: number = 1\n    Text('a')\n  }\n  build() { this.item() }\n}\n");
  assert.deepEqual(rules(chk.validateBuilderBodyStatements, bad), ["builder-body-ui-only"]);
  // Delimiters inside a literal or comment cannot open or close a builder, even before a real violation.
  for (const braces of ["{", "}", "{{{", "}}}", "}{", "{{}}"]) {
    for (const fragment of [`// ${braces}`, `/* ${braces} */`, `Text('${braces}')`, `Text("${braces}")`]) {
      for (const statement of ["Text('ok')", "let count: number = 1"]) {
        const file = write("Decorated.ets", ["@Component", "struct A {", "@Builder", "item() {", fragment, statement, "}",
          "private later(): number {", "return 2", "}", "build() { this.item() }", "}"].join("\n"));
        assert.deepEqual(rules(chk.validateBuilderBodyStatements, file), statement.startsWith("let") ? ["builder-body-ui-only"] : []);
      }
    }
  }
  // @Entry root: an atomic component is an error; an unknown/custom component is not judged.
  const leaf = write("D.ets", "@Entry\n@Component\nstruct D {\n  build() {\n    Image('x')\n  }\n}\n");
  assert.deepEqual(rules(chk.validateEntryBuildRootNode, leaf), ["entry-build-root-node"]);
  // A name absent from this SDK can also be a custom component.
  assert.deepEqual(chk.validateEntryBuildRootNode([leaf], dir, new Map()), []);
  const custom = write("E.ets", "@Entry\n@Component\nstruct E {\n  build() {\n    HdsNavigation(this.stack) {\n      Text('x')\n    }\n  }\n}\n");
  assert.deepEqual(rules(chk.validateEntryBuildRootNode, custom), []);
  const commented = write("F.ets", "@Entry\n@Component\nstruct F {\n  build() {\n    // Row() {\n    Column() {\n      Text('x')\n    }\n  }\n}\n");
  assert.deepEqual(rules(chk.validateEntryBuildRootNode, commented), []);
});

test("ArkTS checker reads only the chosen SDK and rejects damaged inputs before diagnosis", async () => {
  const { createRequire } = await import("node:module");
  const chk = createRequire(import.meta.url)(path.join(root, "resources/vendor/arkts-check.cjs"));
  const dir = fs.mkdtempSync(path.join(out, "checker-metadata-"));
  const sdk = path.join(dir, "sdk"), ets = path.join(sdk, "openharmony/ets");
  const components = path.join(ets, "build-tools/ets-loader/components");
  fs.mkdirSync(components, { recursive: true });
  const descriptor = path.join(components, "demo.json");
  assert.throws(() => chk.loadSdkComponentKinds(sdk), /component/i);
  fs.writeFileSync(descriptor, "{");
  assert.throws(() => chk.loadSdkComponentKinds(sdk), /demo.json/);
  fs.writeFileSync(descriptor, JSON.stringify({ name: "CustomLeaf", atomic: true }));
  assert.deepEqual([...chk.loadSdkComponentKinds(sdk)], [["CustomLeaf", "atomic"]]);
  fs.writeFileSync(descriptor, JSON.stringify({ name: "CustomLeaf", atomic: false }));
  assert.deepEqual([...chk.loadSdkComponentKinds(sdk)], [["CustomLeaf", "container"]]);
  const metadata = path.join(ets, "oh-uni-package.json");
  fs.writeFileSync(metadata, JSON.stringify({ apiVersion: "26", platformVersion: "26.0.0" }));
  const profile = path.join(dir, "build-profile.json5");
  fs.writeFileSync(profile, "{app:{products:[{name:'phone'},{name:'car'}]}}");
  assert.throws(() => chk.readProjectSdkConfig(dir, sdk), /product/i);
  const selected = chk.readProjectSdkConfig(dir, sdk, "phone");
  assert.equal(selected.compatibleSdkVersion, 26);
  assert.equal(selected.sdkInfo, "26.0.0");
  fs.writeFileSync(profile, "{app:{products:[{name:'phone',compatibleSdkVersion:'26.0.0'}]}}");
  assert.equal(chk.readProjectSdkConfig(dir, sdk).compatibleSdkVersion, 26);
  fs.writeFileSync(profile, "{app:{products:[{name:'phone',compatibleSdkVersion:'6.1.1(24)'}]}}");
  assert.equal(chk.readProjectSdkConfig(dir, sdk).compatibleSdkVersion, 24);
  fs.writeFileSync(profile, "{app:{products:[{name:'phone',compatibleSdkVersion:'wrong'}]}}");
  assert.throws(() => chk.readProjectSdkConfig(dir, sdk), /compatibleSdkVersion/);
  fs.writeFileSync(profile, "{app:{products:[{name:'phone'}]}}");
  fs.writeFileSync(metadata, "{");
  assert.throws(() => chk.readProjectSdkConfig(dir, sdk), /oh-uni-package.json/);
  const element = path.join(dir, "entry/src/main/resources/base/element");
  fs.mkdirSync(element, { recursive: true });
  fs.writeFileSync(path.join(element, "string.json"), "{");
  assert.throws(() => chk.loadAppResourceNames(dir, [], [path.join(dir, "entry")]), /string.json/);
});

test("ArkTS checker: resources of nested modules, AppScope and local libs; comments/strings; directory names", async () => {
  const { createRequire } = await import("node:module");
  const chk = createRequire(import.meta.url)(path.join(root, "resources/vendor/arkts-check.cjs"));
  const proj = fs.mkdtempSync(path.join(out, "res-"));
  const put = (rel, text) => { const f = path.join(proj, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
  put("build-profile.json5", JSON.stringify({ modules: [{ name: "entry", srcPath: "./entry" }, { name: "lib", srcPath: "./features/sub/lib" }] }));
  put("entry/src/main/resources/base/element/string.json", JSON.stringify({ string: [{ name: "entry_s", value: "x" }] }));
  put("features/sub/lib/src/main/resources/base/element/string.json", JSON.stringify({ string: [{ name: "nested_s", value: "x" }] }));
  put("AppScope/resources/base/element/color.json", JSON.stringify({ color: [{ name: "app_c", value: "#fff" }] }));
  put("libs/vendor/x/src/main/resources/base/element/string.json", JSON.stringify({ string: [{ name: "vendor_s", value: "x" }] }));
  const lib = put("features/sub/lib/src/main/ets/A.ets", "Text($r('app.string.nested_s'))\nText($r('app.color.app_c'))\nText($r('app.string.entry_s'))\n// Text($r('app.string.nope_c'))\nText(\"$r('app.string.nope_s')\")\nText($r('app.string.missing'))\n");
  const vendor = put("libs/vendor/x/src/main/ets/V.ets", "Text($r('app.string.vendor_s'))\n");
  const profile = chk.parseJson5(fs.readFileSync(path.join(proj, "build-profile.json5"), "utf8"));
  const roots = chk.selectModules(proj, profile.modules, "default").modules.map(m => m.root);
  const names = chk.loadAppResourceNames(proj, [lib, vendor], roots);
  const found = chk.validateAppResources([lib, vendor], proj, names).map((d) => `${path.basename(d.file)}:${d.line}`);
  assert.deepEqual(found, ["A.ets:6"], "only the really missing resource is reported");
  put("entry/src/main/resources/zz-bogus/element/x.json", "{}");
  put("entry/src/main/resources/zz_ZX/element/x.json", "{}");
  put("features/sub/lib/src/main/resources/dark/bad/x.txt", "");
  const dirs = chk.validateResourceDirNames(proj, roots).map((d) => d.file.split(path.sep).slice(-2).join("/"));
  assert.deepEqual(dirs.sort(), ["dark/bad", "resources/zz-bogus"]);
});

test("cloud answers: labelled by text found in official docs, not by title; official first, duplicates once", async () => {
  const pushDoc = "Push Token标识了每台设备上每个应用，开发者调用getToken()接口向Push Kit服务端请求Token，获取到Token后，使用Push Token来推送消息。Token一般情况不会变化，仅下列场景Token会发生变化：清除应用数据后重新打开应用。";
  const navDoc = "Navigation组件是路由导航的根视图容器，一般作为页面的根容器使用，其内部默认包含了标题栏、内容区和工具栏。NavPathStack提供pushPath等路由跳转接口。";
  const otherDoc = "# 获取和注销Token\n public class TokenAbilitySlice extends AbilitySlice { private static final HiLogLabel LABEL = null; }";
  const docs = { "push/get-token": pushDoc, "arkui/navigation": navDoc, "java/token": otherDoc };
  const lookup = async function* () { yield new Map(Object.entries(docs).map(([id, text]) => [id, m.windows(text)])); };
  const sec = (n, title, body) => `[${n}]网页标题：${title}|||网页时间：|||网页分类：无|||网页内容：${body}\n`;
  const content = sec(1, "Push Kit 从入门到精通：全指南", "一、引言：我在项目里踩了很多坑，这篇文章记录我自己的实践经验和心得体会，".repeat(8))
    + sec(2, "HarmonyOS 在线和离线推送（API12+）", `问题解答：${pushDoc}`) // community-looking title, official text
    + sec(3, "推送服务-获取Push Token", pushDoc)
    + sec(4, "路由", navDoc)
    + sec(5, "获取和注销Token", otherDoc)
    + sec(6, "短", "太短");
  const r = await m.labelCloudSources(content, lookup);
  assert.deepEqual(r.sources.map((s) => s.origin), ["unverified", "official", "official", "official", "official_other_platform", "unverified"]);
  assert.equal(r.sources[1].local_doc, "push/get-token");
  assert.equal(r.sources[3].local_doc, "arkui/navigation");
  assert.match(r.content, /\[1\]【未确认来源\/unverified/);
  assert.match(r.content, /\[5\]【官方文档·非 ArkTS 平台/);
  const packed = m.packCloudSections(r.sections, 3000);
  assert.ok(packed.content.indexOf("[3]【官方") < packed.content.indexOf("[1]【未确认"), "verified text comes first");
  assert.equal(packed.shown.has(3), false, "a second section of the same official doc is not repeated");
  assert.ok(packed.content.length <= 3100);
  assert.match(m.AUTHORITY, /SDK declarations/);
});

test("cloud excerpts include truncation marks in the available character budget", () => {
  for (const prefix of ["", "first section\n"]) {
    const first = prefix ? [{ n: 1, origin: "official", text: prefix }] : [];
    for (const room of [299, 300, 301, 599, 600, 601, 602, 1200]) {
      for (const length of [room - 1, room, room + 1]) {
        const text = "字".repeat(length);
        const packed = m.packCloudSections([...first, { n: 2, origin: "unverified", text }], prefix.length + room);
        assert.ok(packed.content.length <= prefix.length + room);
        if (room < 300) assert.equal(packed.shown.has(2), false);
        else if (length <= Math.min(600, room)) {
          assert.equal(packed.content, prefix + text);
          assert.equal(packed.clipped.has(2), false);
        } else {
          assert.ok(packed.clipped.has(2));
          assert.equal(packed.content.length - prefix.length, Math.min(room, 602));
          assert.ok(packed.content.endsWith("…\n"));
          assert.ok(packed.content.startsWith(prefix));
        }
      }
    }
  }
  const capped = m.packCloudSections([{ n: 1, origin: "unverified", text: "x".repeat(700) }], 1000);
  assert.equal(capped.content, "x".repeat(600) + "…\n");
});

test("cloud source hints never establish official provenance and lookup failures remain explicit", async () => {
  const sec = (n, body) => `[${n}]网页标题：Tutorial|||网页时间：|||网页分类：|||网页内容：${body}\n`;
  const bodies = [
    "This community Codelab describes a personal experiment, with no verified publisher or official text match.",
    "# Android sample\npublic class PersonalDemo extends Activity { /* this example has no verified publisher */ }",
    "An official document may be newer than the local package. A missing search result does not identify its publisher.",
  ];
  const content = bodies.map((body, i) => sec(i + 1, body)).join("");
  const unmatched = await m.labelCloudSources(content, async function* () { yield new Map(); });
  assert.ok(unmatched.sources.every((s) => s.origin === "unverified"));
  assert.doesNotMatch(unmatched.content, /【官方文档/);
  let calls = 0;
  await assert.rejects(m.labelCloudSources(content, async function* () {
    calls++;
    throw new Error("official document unavailable");
  }), /official document unavailable/);
  assert.equal(calls, 1);
  const withoutPack = await m.labelCloudSources(content);
  assert.ok(withoutPack.sources.every((s) => s.origin === "unverified" && s.why === "local pack unavailable"));
});

test("device-compatibility: build warnings summarized, capability hints instead of 'missing dependency'", () => {
  const p = new m.BuildOutputParser("/proj");
  const lines = [
    "\u001b[33mWARN: \u001b[33mArkTS:WARN File: /proj/entry/src/main/ets/pages/Use.ets:4:38", " The system capacity of this api 'fileGuard' is not supported on all devices", "",
    "WARN: ArkTS:WARN File: /proj/entry/src/main/ets/pages/Use.ets:9:12", " The system capacity of this api 'fileGuard' is not supported on all devices", "",
    "WARN: ArkTS:WARN File: /proj/oh_modules/.ohpm/x/oh_modules/x/src/main/ets/A.ts:21:36", " The system capacity of this api 'createRandom' is not supported on all devices", "",
    "WARN: ArkTS:WARN File: /proj/entry/src/main/ets/pages/B.ets:3:3", " Some other warning", "",
  ];
  for (const l of lines) p.line(l);
  const r = p.finish();
  assert.equal(r.device_compat.project_warnings, 2);
  assert.equal(r.device_compat.dependency_warnings, 1);
  assert.deepEqual(r.device_compat.apis, [{ api: "fileGuard", count: 2, at: ["entry/src/main/ets/pages/Use.ets:4:38", "entry/src/main/ets/pages/Use.ets:9:12"] }]);
  const hints = m.buildFailureHints([{ code: "2307", message: "The default system capabilities of devices phone do not include SystemCapability.PCService.FileGuard. Configure the capabilities in syscap.json." }]);
  assert.equal(hints.length, 1);
  assert.match(hints[0], /Not a missing dependency: SystemCapability\.PCService\.FileGuard is not available/);
  assert.doesNotMatch(hints.join(), /oh-package|query="2307"/);
  assert.match(m.buildFailureHints([{ code: "28057", message: "The API is not supported on all devices. Use the canIUse condition to determine whether the API is supported." }])[0], /canIUse/);
  assert.match(m.buildFailureHints([{ message: "Cannot find module 'foo'" }])[0], /Missing dependency/);
});

test("build output: every ArkTS error block and the cause line of hvigor errors are kept", () => {
  const p = new m.BuildOutputParser("/proj");
  const lines = [
    "> hvigor ERROR: Failed :lib:default@HarCompileArkTS... ",
    "> hvigor ERROR: 00305015 Rollup Error",
    "Error Message: Unexpected token (Note that you need plugins to import files that are not JavaScript)",
    ". At file: /proj/lib/src/main/ets/A.ets:271",
    ...Array.from({ length: 150 }, (_, i) => [`${i + 1} ERROR: 10605040 ArkTS Compiler Error`, `Error Message: Object literals cannot be used as type declarations (arkts-no-obj-literals-as-types) At File: /proj/lib/src/main/ets/A.ets:${i + 1}:5`, "", ""]).flat(),
    "> hvigor ERROR: 00306003 Specification Limit Violation",
    "Error Message: Invalid project path. Current path does not match: /中文/路径",
    "> hvigor ERROR: BUILD FAILED in 1 s",
  ];
  for (const l of lines) p.line(l);
  const r = p.finish();
  assert.equal(r.counts.error, 152, "every error is counted");
  assert.equal(r.diagnostics.filter((d) => d.severity === "error" && d.file).length, 100, "100 compile errors listed");
  assert.equal(r.more_errors, 51, "150 compile + 1 rollup error with a file, 100 listed");
  assert.equal(r.diagnostics[0].code, "00306003", "build-level errors are never crowded out and come first");
  assert.deepEqual(r.failed_tasks, ["lib:default@HarCompileArkTS"]);
  const obj = r.diagnostics.find((d) => d.code === "10605040");
  assert.deepEqual([obj.file, obj.line, obj.column], ["lib/src/main/ets/A.ets", 1, 5]);
  assert.match(obj.message, /^Object literals cannot/);
  const rollup = r.diagnostics.find((d) => d.code === "00305015");
  assert.equal(rollup.file, "lib/src/main/ets/A.ets");
  assert.equal(rollup.line, 271);
  const path0 = r.diagnostics.find((d) => d.code === "00306003");
  assert.match(path0.message, /Specification Limit Violation: Invalid project path/, "the cause line is kept");
  assert.match(m.buildFailureHints([path0]).join(), /ASCII-only path/);
});

test("syscap verification: version-ranged tags and the 'default' (phone) alias are resolved like the SDK", () => {
  const hover = "@syscap SystemCapability.Security.CryptoFramework [since 9 - 11]\n@syscap SystemCapability.Security.CryptoFramework.Cipher [since 12]";
  assert.equal(m.applicableSyscap(hover, 11), "SystemCapability.Security.CryptoFramework");
  assert.equal(m.applicableSyscap(hover, 26), "SystemCapability.Security.CryptoFramework.Cipher");
  assert.equal(m.applicableSyscap("@syscap SystemCapability.Multimedia.Audio.Core [since 12]", 26), "SystemCapability.Multimedia.Audio.Core");
  assert.equal(m.applicableSyscap("@syscap SystemCapability.AI.Agent.AgentKit", 26), "SystemCapability.AI.Agent.AgentKit");
  assert.equal(m.applicableSyscap("no tags here", 26), undefined);
  // Fake SDK: 'default' must include phone's HMS capabilities (hvigor drops them), exact file names only.
  const sdk = fs.mkdtempSync(path.join(out, "sdk-"));
  const oh = path.join(sdk, "default/openharmony/ets/api/device-define"), hm = path.join(sdk, "default/hms/ets/api/device-define");
  fs.mkdirSync(oh, { recursive: true }); fs.mkdirSync(hm, { recursive: true });
  const put = (dir, name, caps) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ SysCaps: caps }));
  put(oh, "default.json", ["SystemCapability.A"]);
  put(hm, "phone-hmos.json", ["SystemCapability.Health.WearEngine"]);
  put(oh, "wearable.json", ["SystemCapability.W"]);
  put(hm, "liteWearable-hmos.json", ["SystemCapability.Lite"]);
  const d = m.deviceCaps("default", sdk);
  assert.ok(d.has("SystemCapability.A") && d.has("SystemCapability.Health.WearEngine"));
  assert.deepEqual([...m.deviceCaps("wearable", sdk)], ["SystemCapability.W"], "liteWearable files are not wearable");
});

test("blank verdict retains synthetic audit truth, including status-only screens", () => {
  const width = 128, height = 277;
  const cases = [
    [() => 255, true], [() => 0, true], [() => 240, true], [() => 128, true],
    [(x, y) => y > 120 && y < 126 && x > 40 && x < 88 ? 0 : 255, false],
    [(x, y) => y < 14 ? 0 : 255, true], [(x, y) => Math.floor(y / height * 255), false],
    [(x, y) => (Math.floor(y / 30) + Math.floor(x / 40)) % 2 ? 250 : 60, false],
  ];
  for (const [pixel, blank] of cases) {
    const gray = Uint8Array.from({ length: width * height }, (_, i) => pixel(i % width, Math.floor(i / width)));
    assert.equal(m.blankScore({ width, height, gray }).blank, blank);
  }
});

test("native crash and freeze keep fault-thread and app-frame attribution", () => {
  const cpp = [
    "Generated by HiviewDFX@OpenHarmony", "================================================================",
    "Device info:HUAWEI Mate 80", "Module name:com.dream.toollist", "Process name:com.dream.toollist",
    "Reason:Signal:SIGSEGV(SEGV_MAPERR)@0x0000000000000000  probably caused by NULL pointer dereference",
    "Fault thread info:", "Tid:12345, Name:com.dream.tool",
    "#00 pc 00000000000a1b2c /data/storage/el1/bundle/libs/arm64/libentry.so(Napi_Process+44)(abc123)",
    "#01 pc 0000000000012345 /system/lib64/platformsdk/libace_napi.z.so(ArkNativeFunction+120)",
    "Tid:12346, Name:OS_IPC", "#00 pc 0000000000099999 /system/lib64/libc.so",
  ].join("\n");
  const pc = m.parseCrash(cpp, "cppcrash-com.dream.toollist-20020075-20261002112233000.log");
  const freeze = [
    "Generated by HiviewDFX@OpenHarmony", "Module name:com.dream.toollist", "Reason:THREAD_BLOCK_6S",
    "Fault time:2026/10/02-11:22:33", "MSG = Fault time:2026/10/02-11:22:33 App main thread is not response!",
    "Tid:12345, Name:com.dream.tool", "#00 pc 00000000000e1c2c /system/lib/ld-musl-aarch64.so.1(__timedwait_cp+188)",
    "#01 at onClick (phone|phone|1.0.0|src/main/ets/pages/Index.ts:80:5)",
  ].join("\n");
  const pf = m.parseCrash(freeze, "appfreeze-com.dream.toollist-20020075-20261002112233.log");
  const hsp = "Reason:Signal:SIGABRT\nLastFatalMessage:[runtime] load hsp failed, hsp name:example.provider/Shared, errorMsg:Get shared HspPath failed, private payload";
  const failed = m.parseCrash(hsp,"cppcrash-org.demo-1-20260701121212.log");
  assert.deepEqual(failed.failed_dependency, { kind:"hsp", bundle:"example.provider", module:"Shared", stage:"lookup" });
  assert.ok(!JSON.stringify(failed).includes("private payload"));
  assert.equal(m.parseCrash("Reason:Signal:SIGSEGV\nHiLog:\n"+hsp).failed_dependency,undefined);
  assert.equal(pc.type, "cppcrash"); assert.equal(pc.kind, "SIGSEGV"); assert.equal(pc.frames.length, 2); assert.ok(pc.app_frames.length >= 1);
  assert.equal(pf.type, "appfreeze"); assert.equal(pf.kind, "THREAD_BLOCK_6S"); assert.ok(pf.app_frames.length >= 1);
});

test("missing dependency data differs from unreadable project manifests and corrupt stamps", () => {
  const root = fs.mkdtempSync(path.join(out, "dependencies-")), project = { root, modules: [] };
  fs.writeFileSync(path.join(root, "build-profile.json5"), "{}");
  assert.equal(m.readDependencyStamp(project), undefined);
  const original = m.dependencyStamp(project);
  const manifest = path.join(root, "oh-package.json5");
  fs.writeFileSync(manifest, "{}");
  assert.notEqual(m.dependencyStamp(project), original);
  fs.unlinkSync(manifest);
  fs.mkdirSync(manifest);
  assert.throws(() => m.dependencyStamp(project), { code: "EISDIR" });
  const stamp = path.join(root, ".hvigor", "deveco-mcp-deps.sha256");
  fs.mkdirSync(path.dirname(stamp));
  fs.writeFileSync(stamp, "broken");
  assert.throws(() => m.readDependencyStamp(project), { code: "PROJECT_INVALID" });
  fs.writeFileSync(stamp, original);
  assert.equal(m.readDependencyStamp(project), original);
});

test("one broken native compilation database cannot replace the full project index with a partial merge", async () => {
  const root = fs.mkdtempSync(path.join(out, "native-"));
  const modules = ["first", "second"].map(name => ({ root: path.join(root, name), name }));
  const files = modules.map(({ root }) => path.join(root, ".cxx", "compile_commands.json"));
  files.forEach((file, i) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([{ directory: root, file: i + ".cpp", command: "clang -c " + i + ".cpp" }]));
  });
  const project = { root, modules };
  assert.throws(() => m.findCompileCommands(root), { code: "CONFLICT" });
  assert.equal(await m.mergeCompileCommands(project), 2);
  const index = path.join(root, ".idea", ".deveco", "cxx", "compile_commands.json"), original = fs.readFileSync(index);
  assert.equal(m.findCompileCommands(root), index);
  for (const invalid of ["[", "{}", "[null]", '[{"file":"x.cpp"}]']) {
    fs.writeFileSync(files[1], invalid);
    await assert.rejects(m.mergeCompileCommands(project), { code: "PROJECT_INVALID" });
    assert.deepEqual(fs.readFileSync(index), original);
  }
});

test('project root hints are bounded candidates and skip caches without choosing another project', () => {
  const base = path.join(out, 'multi-root');
  const put = (relative) => { const dir = path.join(base, relative); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'build-profile.json5'), '{}'); fs.mkdirSync(path.join(dir, 'AppScope')); fs.writeFileSync(path.join(dir, 'AppScope/app.json5'), '{}'); return dir; };
  const first = put('client'), second = put('products/watch');
  put('node_modules/dependency'); put('.local/backup'); put('build/old');
  assert.deepEqual(m.projectRoots(base).candidates.sort(), [first, second].sort());
  assert.deepEqual(m.projectRoots(first).candidates, [first]);
  const empty = path.join(out, 'no-project'); fs.mkdirSync(empty);
  assert.deepEqual(m.projectRoots(empty).candidates, []);
  assert.equal(m.projectRoots(base, 1).candidates.includes(second), false);
});

test('target scroll gestures stay inside nested bounds and preserve requested direction', () => {
  const rect = { x1: 100, y1: 200, x2: 500, y2: 800 };
  for (const direction of ['up', 'down', 'left', 'right']) {
    const g = m.scrollGesture(rect, direction, 1000);
    assert.ok(g.x > rect.x1 && g.x < rect.x2 && g.x2 > rect.x1 && g.x2 < rect.x2);
    assert.ok(g.y > rect.y1 && g.y < rect.y2 && g.y2 > rect.y1 && g.y2 < rect.y2);
    if (direction === 'up') assert.ok(g.y > g.y2);
    if (direction === 'down') assert.ok(g.y < g.y2);
    if (direction === 'left') assert.ok(g.x > g.x2);
    if (direction === 'right') assert.ok(g.x < g.x2);
  }
  assert.throws(() => m.scrollGesture({ x1: 1, x2: 2, y1: 1, y2: 2 }, 'up'), { code: 'UI_NO_BOUNDS' });
});

test("package selection requires matching payloads, independent of output timestamps", async () => {
  const project = { root: out, product: "phone", modules: [{ name: "entry", root: path.join(out, "entry"), target: "phoneTarget" }] };
  const dir = path.join(out, "entry/build/phone/outputs/phoneTarget"); fs.mkdirSync(dir, { recursive: true });
  const signed = path.join(dir, "entry-signed.hap"), unsigned = path.join(dir, "entry-unsigned.hap");
  fs.writeFileSync(signed, zipFixture({ "module.json": "old signed payload" }));
  fs.writeFileSync(unsigned, zipFixture({ "module.json": "current unsigned payload" }));
  for (const signedTime of [10, 20, 30]) {
    fs.utimesSync(signed, signedTime, signedTime); fs.utimesSync(unsigned, 20, 20);
    await assert.rejects(m.buildOutputs(project), { code: "CONFLICT" });
  }
  // Signing changes the ZIP container, but cannot change its application entries.
  const same = zipFixture({ "module.json": "current unsigned payload" });
  same.writeUInt16LE(1, same.length - 2);
  fs.writeFileSync(signed, Buffer.concat([same, Buffer.from("x")]));
  assert.equal((await m.buildOutputs(project))[0].path, signed);
  // The SDK signer adds a root page-alignment entry; application entries still match.
  fs.writeFileSync(signed, zipFixture({ "module.json": "current unsigned payload", ".pages.info": "alignment" }));
  assert.equal((await m.buildOutputs(project))[0].path, signed);
  fs.writeFileSync(signed, zipFixture({ "module.json": "changed payload", ".pages.info": "alignment" }));
  await assert.rejects(m.buildOutputs(project), { code: "CONFLICT" });
  fs.writeFileSync(signed, zipFixture({ "module.json": "current unsigned payload", "resources/.pages.info": "application resource" }));
  await assert.rejects(m.buildOutputs(project), { code: "CONFLICT" });
  fs.writeFileSync(signed, zipFixture({ "module.json": "current unsigned payload", ".pages.info": "alignment" }));
  const secondSignature = path.join(dir, "another-signed.hap");
  fs.writeFileSync(secondSignature, zipFixture({ "module.json": "current unsigned payload" }));
  await assert.rejects(m.buildOutputs(project), { code: "CONFLICT" });
  fs.rmSync(secondSignature);
  fs.rmSync(signed);
  assert.equal((await m.buildOutputs(project))[0].path, unsigned);
  assert.equal((await m.buildOutputs(project))[0].signature, "unsigned_name");
  fs.writeFileSync(path.join(dir, "library.har"), "archive");
  const [library] = await m.buildOutputs(project, "assembleHar");
  assert.equal(library.signed, false); assert.equal(library.signature, "not_applicable");
  fs.mkdirSync(path.join(out, "build/outputs/default"), { recursive: true });
  fs.writeFileSync(path.join(out, "build/outputs/default/wrong.app"), "different product");
  assert.deepEqual(await m.buildOutputs(project, "assembleApp"), []);
});

test("TOML table comments, quoted keys and multiline content preserve unrelated settings", () => {
  const spec = { command: "new", args: [], env: {} };
  const peer = '[mcp_servers.\'peer#]\'] # retained\ncommand = "peer"\ntext = """\n[mcp_servers.deveco]\nfake header\n"""\n';
  const literal = "description = '''\n[mcp_servers.deveco]\n'''\n";
  const original = literal + '[mcp_servers."deveco"] # target\ncommand="old"\n[mcp_servers.deveco.env] # old env\nA="old"\n' + peer + '[settings] # keep\nvalue=3\n';
  assert.equal(m.mergeCodexToml(original, 'deveco', spec, false).text, original);
  const result = m.mergeCodexToml(original, 'deveco', spec, true).text;
  assert.ok(result.includes(peer)); assert.ok(result.startsWith(literal)); assert.ok(result.includes('[settings] # keep\nvalue=3'));
  assert.ok(!result.includes('command="old"')); assert.ok(!result.includes('A="old"'));
  assert.throws(() => m.mergeCodexToml('value="""unterminated', 'deveco', spec, true));
});

test("capability input errors cannot become an empty supported set", () => {
  const make = () => fs.mkdtempSync(path.join(out, 'caps-'));
  assert.throws(() => m.deviceCaps('phone', make()), {code:'SDK_DATA_INVALID'});
  for (const contents of ['broken', '{"SysCaps":{}}', '{"SysCaps":[3]}']) {
    const sdk=make(), dir=path.join(sdk,'default/openharmony/ets/api/device-define');
    fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'default.json'),contents);
    assert.throws(() => m.deviceCaps('phone',sdk), {code:'SDK_DATA_INVALID'});
  }
  const sdk=make(), dir=path.join(sdk,'default/openharmony/ets/api/device-define');
  fs.mkdirSync(dir,{recursive:true}); fs.writeFileSync(path.join(dir,'default.json'),'{"SysCaps":["A"]}');
  assert.deepEqual([...m.deviceCaps('phone',sdk)],['A'], 'optional HMS directory may be absent');
});

test("ArkTS language model uses selected product and applicable module targets", () => {
  const project=fs.mkdtempSync(path.join(out,'products-'));
  fs.writeFileSync(path.join(project,'build-profile.json5'), JSON.stringify({app:{products:[
    {name:'watch',compatibleSdkVersion:'6.0.0(20)'},{name:'default',compatibleSdkVersion:'6.1.0(23)'}]}, modules:[
    {name:'shared',srcPath:'shared',targets:[{name:'w',applyToProducts:['watch']},{name:'p',applyToProducts:['default']}]},
    {name:'phoneOnly',srcPath:'phoneOnly',targets:[{name:'default',applyToProducts:['default']}]}]}));
  const phone=m.arktsModuleModels(project,out).models, watch=m.arktsModuleModels(project,out,'watch').models;
  assert.equal(phone[0].compatibleSdkLevel,'23'); assert.equal(phone[0].buildProfileParam.productName,'default');
  assert.equal(phone[0].buildProfileParam.targetName,'p'); assert.equal(phone.length,2);
  assert.equal(watch[0].compatibleSdkLevel,'20'); assert.equal(watch[0].buildProfileParam.targetName,'w'); assert.equal(watch.length,1);
  assert.throws(()=>m.arktsModuleModels(project,out,'missing'),{code:'PRODUCT_AMBIGUOUS'});
  const lock = path.join(project, 'oh_modules/.ohpm/lock.json5');
  fs.mkdirSync(path.dirname(lock), {recursive:true});
  fs.writeFileSync(lock, '{invalid');
  assert.throws(() => m.arktsModuleModels(project, out), { code: 'PROJECT_INVALID' });
  fs.writeFileSync(lock, '{}');
  const pages = path.join(project, 'shared/src/main/resources/base/profile/main_pages.json');
  fs.mkdirSync(path.dirname(pages), { recursive: true });
  fs.writeFileSync(pages, '{"src":true}');
  assert.throws(() => m.arktsModuleModels(project, out), { code: 'PROJECT_INVALID' });
});


test('unsupported inline TOML forms are rejected instead of appending duplicate server declarations',()=>{
  for(const original of ['mcp_servers = { deveco = { command = "old" } }','[mcp_servers]\ndeveco = { command = "old" }','mcp_servers.deveco.command = "old"'])
    for(const force of [false,true])assert.throws(()=>m.mergeCodexToml(original,'deveco',{command:'new',args:[],env:{}},force),{code:'INVALID_INPUT'});
});

test('language-server indexing identity includes the complete project path and product',()=>{
  const base=fs.mkdtempSync(path.join(out,'index-'));
  const paths=['one','two'].map(prefix=>path.join(base,prefix,'shared/long-project-directory-name/Application'));
  for(const root of paths){fs.mkdirSync(root,{recursive:true});fs.writeFileSync(path.join(root,'build-profile.json5'),JSON.stringify({app:{products:[{name:'default'},{name:'watch'}]},modules:[]}))}
  const a=m.arktsInitializationOptions(paths[0],out,out,undefined,'default').indexingDataLocation;
  const b=m.arktsInitializationOptions(paths[1],out,out,undefined,'default').indexingDataLocation;
  const c=m.arktsInitializationOptions(paths[0],out,out,undefined,'watch').indexingDataLocation;
  assert.notEqual(a,b);assert.notEqual(a,c);
});

test('checker parses JSON5 literally and ignores comments/templates in declaration rules',async()=>{
  const {createRequire}=await import('node:module'), chk=createRequire(import.meta.url)(path.join(root,'resources/vendor/arkts-check.cjs'));
  assert.deepEqual(chk.parseJson5("{app:{products:[{name:'default',compatibleSdkVersion:'6.1.0(23)'}]}, text: 'comma,} and \\'quote\\'',}"),{app:{products:[{name:'default',compatibleSdkVersion:'6.1.0(23)'}]},text:"comma,} and 'quote'"});
  assert.throws(()=>chk.parseJson5('{broken'),/Invalid JSON5/);
  const dir=fs.mkdtempSync(path.join(out,'syntax-')), file=path.join(dir,'Main.ets');
  const fake='/*\n@Entry\n@ComponentV2\nstruct Fake {}\n*/\nconst message = `\n@Entry\n@Local x: number = 0\n`\n';
  fs.writeFileSync(file,fake+'@Entry\n@Component\nstruct Main {\n @State x: number = 0\n build() { Text("x") }\n}\n');
  assert.equal(chk.validatePageEntryCount(file,dir,'Main'),null);assert.deepEqual(chk.validateComponentDecoratorConsistency(file,dir),[]);
  assert.deepEqual(chk.collectStructs(fs.readFileSync(file,'utf8').split('\n')).map(s=>s.name),['Main']);
  fs.appendFileSync(file,'\n@Entry\n@ComponentV2\nstruct Second {\n @State x: number = 0\n}\n');
  assert.equal(chk.validatePageEntryCount(file,dir,'Main').rule,'page-entry-count');assert.equal(chk.validateComponentDecoratorConsistency(file,dir).length,1);
});

test('unrelated ObservedV2 declarations cannot classify a local imported type by its name',async()=>{
  const {createRequire}=await import('node:module'), chk=createRequire(import.meta.url)(path.join(root,'resources/vendor/arkts-check.cjs'));
  const dir=fs.mkdtempSync(path.join(out,'observed-')), main=path.join(dir,'Main.ets');
  fs.writeFileSync(path.join(dir,'Model.ets'),'export class Model {}');fs.writeFileSync(path.join(dir,'Other.ets'),'@ObservedV2\nexport class Model {}');
  fs.writeFileSync(main,"import { Model } from './Model'\n@Component\nstruct Main {\n @State model: Model = new Model()\n aboutToAppear() { AppStorage.setOrCreate('key', new Model()) }\n}\n");
  assert.deepEqual(chk.validateObservedV2PropertyTypes([main],dir),[]);assert.deepEqual(chk.validateAppStorageV2Mixing([main],dir),[]);
  fs.writeFileSync(main,fs.readFileSync(main,'utf8').replace("import { Model } from './Model'","@ObservedV2\nclass Model {}"));
  assert.equal(chk.validateObservedV2PropertyTypes([main],dir).length,1);assert.equal(chk.validateAppStorageV2Mixing([main],dir).length,1);
});

test('checker confirms repeated component arguments against every same-name declaration', async t => {
  const { collectProjectEtsFiles, validateRegularPropertyInit, validateNavDestinationRoot } = await import('../../resources/vendor/arkts-check.cjs');
  const project = fs.mkdtempSync(path.join(out, 'component-declarations-'));
  const dir = path.join(project, 'entry/src/main/ets');
  fs.mkdirSync(dir, { recursive: true });
  const caller = path.join(dir, 'Caller.ets'), card = path.join(dir, 'Card.ets');
  const alias = path.join(dir, 'Alias.ets'), unrelated = path.join(dir, 'Other.ets');
  fs.writeFileSync(unrelated, 'struct Unrelated {}');
  let unrelatedReads = 0, failNextAliasRead = false;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === unrelated) unrelatedReads++;
    if (file === alias && failNextAliasRead) {
      failNextAliasRead = false;
      throw new Error('temporarily unreadable declaration');
    }
    return read(file, ...args);
  });
  for (const calls of [1, 9]) {
    fs.writeFileSync(caller, '@Builder\nroute() {\n Card()\n}\n.navDestination(this.route)\n' + 'Card({ action: (count: number,\n value: string): void => {}, nested: [{value:1}], value: 1 })\n'.repeat(calls) + 'Card({ cb: (id: number, value: number) => ({value:2}) })\n');
    for (const [name, rootNode] of [['Other', 'Column'], ['Other', 'HdsNavDestination'], ['Card', 'NavDestination']]) {
      fs.writeFileSync(alias, `@Component\nstruct ${name} {\n @Param value: number = 0\n}`);
      fs.writeFileSync(card, `@ComponentV2\nstruct Card {\n value: number = 0\n build() {\n ${rootNode}() {}\n }\n}`);
      unrelatedReads = 0;
      const files = collectProjectEtsFiles([project]);
      const issues = validateRegularPropertyInit([caller], project, files);
      assert.deepEqual(issues.map(d => d.rule), Array(name === 'Card' ? 0 : calls).fill('regular-property-init'));
      assert.ok(unrelatedReads <= 1, 'more calls should not rescan unrelated declarations');
      const components = new Map([['Column', 'container'], ['NavDestination', 'container']]);
      assert.equal(validateNavDestinationRoot([caller], project, components, files).length, rootNode === 'Column' ? 1 : 0);
      failNextAliasRead = true;
      assert.throws(() => validateRegularPropertyInit([caller], project, files), /temporarily unreadable declaration/);
      assert.deepEqual(validateRegularPropertyInit([caller], project, files), issues);
    }
  }
});

test('warm checker rechecks dependencies and auto-fix rolls back every later failure',async()=>{
  const vm=await import('node:vm'),{createRequire}=await import('node:module');
  const vendor=path.join(root,'resources/vendor/arkts-check.cjs'), req=createRequire(vendor), source=fs.readFileSync(vendor,'utf8').replace(/^#![^\n]*\n/,'');
  const load=(fakeFs,hooks)=>{
    const localRequire=name=>name==='fs'?fakeFs:req(name);localRequire.cache={};
    const module={exports:{}};
    vm.runInNewContext(source+"\nmodule.exports.configure=(h)=>{runChecker=h.check;computeProjectDiagnostics=h.project;readProjectSdkConfig=()=>({modules:[]});if(h.edits)buildFileEdits=h.edits};module.exports.applyAutoFixes=applyAutoFixes;",{require:localRequire,module,exports:module.exports,process,console,Buffer});
    module.exports.configure(hooks);return module.exports;
  };
  const dir=fs.mkdtempSync(path.join(out,'checker-failure-')), a=path.join(dir,'Main.ets'), b=path.join(dir,'Model.ets');
  fs.writeFileSync(a,"import {\n Model\n} from './Model'\nconst value = new Model()");fs.writeFileSync(b,'before');let calls=0;
  const warm=load(fs,{project:()=>[],check:()=>{calls++;return fs.readFileSync(b,'utf8')==='after'?[{file:'Main.ets',line:1,column:1,severity:'error',message:'changed dependency'}]:[]}});
  assert.equal(warm.runCheck({project:dir,files:[a],fix:false,etsLoaderPath:'/fixture'}).summary.errorCount,0);
  fs.writeFileSync(b,'after');assert.equal(warm.runCheck({project:dir,files:[a],fix:false,etsLoaderPath:'/fixture'}).summary.errorCount,1);assert.equal(calls,2);
  for(const failure of ['second-write','project-check','sdk-check','restore']){
    fs.writeFileSync(a,'originalA');fs.writeFileSync(b,'originalB');let edits=0;
    const fake=Object.create(fs);fake.writeFileSync=(file,content,...rest)=>{
      if(String(content)==='fixed'){edits++;if(failure==='second-write'&&file===b)throw new Error('second write failed')}
      if(failure==='restore'&&edits&&file===a&&content==='originalA')throw new Error('restore denied');
      return fs.writeFileSync(file,content,...rest);
    };
    const checker=load(fake,{project:()=>{if(failure==='project-check')throw new Error('project check failed');return []},check:()=>{throw new Error('SDK check failed')},edits:(content,diags)=>[{start:0,end:content.length,text:'fixed',diag:diags}]});
    const diagnostics=[a,b].map(file=>({file,line:1,column:1,severity:'error',message:'fixable'}));
    assert.throws(()=>checker.applyAutoFixes(diagnostics,{projectPath:dir,roots:[dir],files:[a,b],projectFiles:[a,b]}),error=>{
      if(failure==='restore'){assert.match(error.message,/rollback incomplete/);assert.equal(error.rollback_failures[0].file,a)}
      else assert.match(error.message,/edits were rolled back/);
      return true;
    });
    assert.equal(fs.readFileSync(b,'utf8'),'originalB');assert.equal(fs.readFileSync(a,'utf8'),failure==='restore'?'fixed':'originalA');
  }
});

test('checker recomputes project diagnostics after fixes and reverts without duplicates or lost SDK errors', async () => {
  const vm = await import('node:vm'), { createRequire } = await import('node:module');
  const vendor = path.join(root, 'resources/vendor/arkts-check.cjs'), req = createRequire(vendor);
  const source = fs.readFileSync(vendor, 'utf8').replace(/^#![^\n]*\n/, '');
  const localRequire = name => req(name); localRequire.cache = {};
  const module = { exports: {} };
  vm.runInNewContext(source + '\nmodule.exports.configure=(h)=>{runChecker=h.check;computeProjectDiagnostics=h.project;buildFileEdits=h.edits};module.exports.applyAutoFixes=applyAutoFixes;module.exports.sortDiagnostics=sortDiagnostics;', { require: localRequire, module, exports: module.exports, process, console, Buffer });
  const chk = module.exports, dir = fs.mkdtempSync(path.join(out, 'checker-project-diag-'));
  const file = path.join(dir, 'Main.ets'), config = path.join(dir, 'module.json5'), other = path.join(dir, 'Other.ets');
  const projectDiag = message => ({ file: config, line: 1, column: 1, severity: 'error', message });
  const fixable = { file, line: 1, column: 1, severity: 'error', message: 'fixable' };
  const unrelated = { file: other, line: 1, column: 1, severity: 'error', message: 'preserve' };
  for (const revert of [false, true]) {
    fs.writeFileSync(file, 'original');
    const initial = projectDiag('original project issue');
    const env = { projectPath: dir, roots: [dir], files: [file, other], projectFiles: [file, other], projectDiagnostics: [initial] };
    chk.configure({
      edits: (content, diags, options) => options.abs === file ? [{ start: 0, end: content.length, text: 'fixed', diag: diags }] : [],
      project: () => [projectDiag(fs.readFileSync(file, 'utf8') === 'fixed' ? 'updated project issue' : 'original project issue')],
      check: () => [...env.projectDiagnostics, ...(revert ? [fixable, { ...fixable, line: 2, message: 'regression' }] : [])],
    });
    fs.rmSync(other, { force: true });
    assert.throws(() => chk.applyAutoFixes([initial, fixable, unrelated], env), /ENOENT/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'original');
    fs.writeFileSync(other, 'unrelated');
    const result = chk.applyAutoFixes([initial, fixable, unrelated], env);
    const messages = Array.from(result.diagnostics, d => d.message);
    assert.equal(messages.filter(m => m.includes('project issue')).length, 1);
    assert.ok(messages.includes(revert ? 'original project issue' : 'updated project issue'));
    assert.ok(messages.includes('preserve'));
    assert.equal(fs.readFileSync(file, 'utf8'), revert ? 'original' : 'fixed');
  }
  const sorted = chk.sortDiagnostics([
    { file: 'b.ets', line: 1, column: 1, message: 'b' },
    { file: 'a.ets', line: 2, column: 1, message: 'c' },
    { file: 'a.ets', line: 1, column: 1, message: 'a' },
  ]);
  assert.deepEqual(Array.from(sorted, d => d.message), ['a', 'c', 'b']);
});

test("HTML capture accepts static CSS and rejects active markup before starting Chrome", () => {
  m.checkStaticHtml('<style>@media (prefers-color-scheme:dark) { :root { color:white } }</style><p>Hello</p>');
  for (const html of ['<script>1</script>', '<svg onload="x()"></svg>', '<meta http-equiv="refresh" content="0">',
    '<iframe src="local.html"></iframe>', '<link rel="preload" href="other.html">']) {
    assert.throws(() => m.checkStaticHtml(html), { code: "CAPABILITY_UNAVAILABLE" });
  }
  assert.throws(() => m.checkStaticHtml("<div>".repeat(70)), { code: "INVALID_INPUT" });
});

test("design scope checks the full input before isolating one screen and enforces the rendered budget", () => {
  const selected = '<section id="settings"><div data-width="small"><div class="app">sample</div></div></section>';
  const large = selected + '<p class="app">different</p>'.repeat(3010);
  const path = "#settings [data-width=small] .app";
  assert.throws(() => m.checkStaticHtml(large), /3000/);
  assert.throws(() => m.checkStaticHtml(large, ".app"), { code: "CONFLICT" });
  assert.throws(() => m.checkStaticHtml(large, ".missing"), { code: "NOT_FOUND" });
  assert.throws(() => m.checkStaticHtml(large + '<script>run()</script>', path), { code: "CAPABILITY_UNAVAILABLE" });
  assert.throws(() => m.checkStaticHtml('<main id="one">' + large + '</main>', "#one"), /3000/);
  const { source, selection } = m.checkStaticHtml(large, path);
  assert.ok(selection.source_elements > 3000);
  assert.match(source, /sample/);
  assert.doesNotMatch(source, /different/);
  assert.equal(m.checkStaticHtml(large, undefined, true).catalog.total, 2);
});

test("HTML export without its selected browser fails without staging a candidate", async t => {
  const directory = fs.mkdtempSync(path.join(out, "design-"));
  const project = { root: directory, modules: [{ name: "entry", type: "entry" }] };
  const plan = { module: "entry", page: "Design", source: { format: "html", file: "design.html", viewport: { width: 360, height: 480 } } };
  fs.writeFileSync(path.join(directory, "plan.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(directory, "design.html"), "<p>Design</p>");
  const original = process.env.DEVECO_CHROME;
  t.after(() => {
    if (original === undefined) delete process.env.DEVECO_CHROME;
    else process.env.DEVECO_CHROME = original;
  });
  process.env.DEVECO_CHROME = path.join(directory, "absent-browser");
  const target = path.join(directory, "export");
  await assert.rejects(m.exportDesign(project, "plan.json", target, new AbortController().signal), { code: "TOOLCHAIN_MISSING" });
  assert.equal(fs.existsSync(target), false);
});

test("profilerRuntime detects official CLT jar and extractLaunchMetrics computes real anchors and blockers", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const cltRoot = fs.mkdtempSync(path.join(out, "clt-"));
  const javaBin = path.join(cltRoot, "tool/jre/bin", process.platform === "win32" ? "java.exe" : "java");
  const jarPath = path.join(cltRoot, "profiler/lib/profiler-cli-1.2.0-all.jar");
  const propPath = path.join(cltRoot, "profiler/lib/conf/cli.properties");
  fs.mkdirSync(path.dirname(javaBin), { recursive: true });
  fs.mkdirSync(path.dirname(propPath), { recursive: true });
  fs.writeFileSync(path.join(cltRoot, "tool/jre/release"), 'JAVA_VERSION="24.0.1"\n');
  fs.writeFileSync(javaBin, "stub");
  fs.writeFileSync(jarPath, "stub-jar");
  fs.writeFileSync(path.join(cltRoot, "version.txt"), "Version: 26.1.0.428");
  fs.writeFileSync(propPath, "cli.mode=local\n");
  const rt = m.profilerRuntime({ kind: "clt", root: cltRoot, content: cltRoot, components: { java: javaBin } });
  assert.equal(rt?.engine, "profiler_cli");
  assert.equal(rt?.jar, jarPath);
  assert.equal(rt?.cli_config, propPath);

  const dbPath = path.join(out, "launch.db");
  const db = new DatabaseSync(dbPath);
  const traceSchema = `
    CREATE TABLE trace_range (start_ts INTEGER, end_ts INTEGER);
    CREATE TABLE process (id INTEGER PRIMARY KEY, ipid INTEGER, pid INTEGER, name TEXT, start_ts INTEGER, slice_count INTEGER);
    CREATE TABLE thread (id INTEGER PRIMARY KEY, itid INTEGER, tid INTEGER, name TEXT, is_main_thread INTEGER, ipid INTEGER, start_ts INTEGER, end_ts INTEGER, switch_count INTEGER);
    CREATE TABLE callstack (id INTEGER PRIMARY KEY, callid INTEGER, ts INTEGER, dur INTEGER, name TEXT, depth INTEGER);
    CREATE TABLE frame_slice (id INTEGER PRIMARY KEY, ipid INTEGER, itid INTEGER, ts INTEGER, dur INTEGER, type INTEGER, flag INTEGER, depth INTEGER);
    CREATE TABLE thread_state (id INTEGER PRIMARY KEY, itid INTEGER, ts INTEGER, dur INTEGER, state TEXT, cpu INTEGER);
  `;
  db.exec(traceSchema);
  db.exec(`
    INSERT INTO trace_range VALUES (1000000000, 1500000000);
    INSERT INTO process VALUES (1, 1, 4242, 'com.example.dem', 1015000000, 6);
    INSERT INTO thread VALUES (1, 10, 4242, 'com.example.dem', 1, 1, 1015000000, 1400000000, 4), (2, 11, 4243, 'worker', 0, 1, 1020000000, 1300000000, 1);
    INSERT INTO callstack VALUES
      (1, 10, 1010000000, 12000000, 'StartAbility com.example.demo', 0),
      (2, 10, 1025000000, 30000000, 'AbilityStage::OnCreate', 0),
      (3, 10, 1060000000, 18000000, 'UIContent::Initialize', 0),
      (4, 10, 1090000000, 24000000, 'LoadPage pages/Index', 0),
      (5, 10, 1092000000, 20000000, 'H:SourceTextModule::Evaluate, entryPoint:&entry/src/main/ets/pages/Index&,isLazy:false|M47', 1),
      (6, 10, 1110000000, 35000000, 'HeavySyncInit', 1),
      (7, 10, 1120000000, 8000000, 'H:FlushLayoutTask|M0539', 0),
      (8, 10, 1150000000, 10000000, 'FlushVsync', 0);
    INSERT INTO frame_slice VALUES (1, 1, 10, 1050000000, 4000000, 0, 0, 0), (2, 1, 10, 1160000000, 16000000, 0, 0, 0);
    INSERT INTO thread_state VALUES
      (1, 10, 1010000000, 100000000, 'Running', 0),
      (2, 10, 1110000000, 30000000, 'R', 0),
      (3, 10, 1140000000, 25000000, 'D', 0),
      (4, 10, 1165000000, 11000000, 'S', 0);
  `);
  db.close();

  const perfDbPath = path.join(out, "perf.db");
  const perfDb = new DatabaseSync(perfDbPath);
  perfDb.exec(`
    CREATE TABLE data_dict (id INTEGER PRIMARY KEY, data TEXT);
    CREATE TABLE perf_thread (id INTEGER, thread_id INTEGER, process_id INTEGER, thread_name TEXT);
    CREATE TABLE perf_files (id INTEGER, file_id INTEGER, serial_id INTEGER, symbol TEXT, path TEXT);
    CREATE TABLE perf_callchain (id INTEGER, callchain_id INTEGER, depth INTEGER, file_id INTEGER, symbol_id INTEGER, name INTEGER);
    CREATE TABLE perf_sample (id INTEGER, callchain_id INTEGER, timeStamp INTEGER, thread_id INTEGER, event_count INTEGER);
    INSERT INTO perf_thread VALUES (1, 4242, 4242, 'com.example.dem');
    INSERT INTO perf_files VALUES (1, 100, 0, 'HotInit', '/system/lib64/libapp.so'), (2, 100, 1, 'ColdHelper', '/system/lib64/libapp.so');
    INSERT INTO perf_callchain VALUES (1, 1001, 0, 100, 0, -1), (2, 1002, 0, 100, 1, -1);
    INSERT INTO perf_sample VALUES (1, 1001, 100, 4242, 1), (2, 1001, 200, 4242, 1), (3, 1002, 300, 4242, 1);
  `);
  perfDb.close();

  const projRoot = fs.mkdtempSync(path.join(out, "prof-proj-"));
  const pageFile = path.join(projRoot, "entry/src/main/ets/pages/Index.ets");
  fs.mkdirSync(path.dirname(pageFile), { recursive: true });
  fs.writeFileSync(path.join(projRoot, "build-profile.json5"), JSON.stringify({ app: { products: [{ name: "default" }] }, modules: [{ name: "entry", srcPath: "./entry" }] }));
  fs.writeFileSync(path.join(projRoot, "AppScope/app.json5"), (() => { fs.mkdirSync(path.join(projRoot, "AppScope"), { recursive: true }); return JSON.stringify({ app: { bundleName: "com.example.demo" } }); })());
  fs.mkdirSync(path.join(projRoot, "entry/src/main/resources/base/profile"), { recursive: true });
  fs.writeFileSync(path.join(projRoot, "entry/src/main/module.json5"), JSON.stringify({ module: { name: "entry", type: "entry" } }));
  fs.writeFileSync(pageFile, "@Entry @Component struct Index { build() { Text('hi') } }\n");

  const metrics = await m.extractLaunchMetrics(dbPath, { bundle: "com.example.demo", pid: 4242, project: projRoot, limit: 5 }, perfDbPath);
  assert.equal(metrics.verdict, "captured");
  assert.equal(metrics.pid, 4242);
  assert.equal(metrics.cold_start_ms, 166); // ignores StartWindow frame at 1050M; uses post-layout frame (1160M + 16M - 1010M) = 166ms
  assert.ok(metrics.stages.some((s) => s.stage === "start_window_rendered"));
  assert.ok(metrics.arkts_execution?.some((a) => a.file === pageFile && a.lazy === false));
  assert.equal(metrics.scheduling.running_ms, 100);
  assert.equal(metrics.scheduling.runnable_ms, 30);
  assert.equal(metrics.scheduling.io_wait_ms, 25);
  assert.equal(metrics.scheduling.sleep_ms, 11);
  assert.equal(metrics.main_thread_blockers[0].name, "HeavySyncInit");
  assert.deepEqual(metrics.cpu_hotspots, [
    { symbol: "HotInit", file: "/system/lib64/libapp.so", samples: 2, percent: 66.7 },
    { symbol: "ColdHelper", file: "/system/lib64/libapp.so", samples: 1, percent: 33.3 },
  ]);
  const hpText = [
    "Heating count dso func",
    "30.19% 781116 /system/lib64/libc++.so std::__h::chrono::steady_clock::now()",
    "18.55% 479934 /system/lib64/libhitrace_meter.so StartTraceEx",
  ].join("\n");
  assert.deepEqual(m.parseHiperfReport(hpText, 5), [
    { symbol: "std::__h::chrono::steady_clock::now()", file: "/system/lib64/libc++.so", count: 781116, percent: 30.19 },
    { symbol: "StartTraceEx", file: "/system/lib64/libhitrace_meter.so", count: 479934, percent: 18.55 },
  ]);

  const emptyDbPath = path.join(out, "inconclusive.db");
  const db2 = new DatabaseSync(emptyDbPath);
  db2.exec(traceSchema);
  db2.exec(`
    INSERT INTO trace_range VALUES (1000, 2000);
    INSERT INTO process VALUES (1, 1, 9999, 'com.example.dem', NULL, 0);
    INSERT INTO thread VALUES (1, 20, 9999, 'main', 1, 1, NULL, NULL, 0);
  `);
  try {
    const read = () => m.extractLaunchMetrics(emptyDbPath, { bundle: "com.example.demo", pid: 9999, limit: 5 });
    const inc = read();
    assert.equal(inc.verdict, "inconclusive");
    assert.equal(inc.cold_start_ms, null);

    const slice = db2.prepare("INSERT INTO callstack(callid, ts, dur, name, depth) VALUES (20, ?, 1000000, ?, 0)");
    const frame = db2.prepare("INSERT INTO frame_slice(ipid, itid, ts, dur, type, flag) VALUES (1, 20, ?, ?, 0, 0)");
    for (const origin of [0, 1, 50_000_000, 1_000_000_000_000]) {
      db2.prepare("UPDATE process SET start_ts=?").run(origin);
      db2.prepare("UPDATE trace_range SET start_ts=?, end_ts=?").run(origin, origin + 4_000_000_000);
      for (const placeholderCount of [0, 1, 5]) {
        db2.exec("DELETE FROM callstack; DELETE FROM frame_slice");
        for (let i = 1; i <= placeholderCount; i++) frame.run(origin + i * 1_000_000, 100_000);
        slice.run(origin + 10_000_000, "LoadPage pages/Index");
        slice.run(origin + 40_000_000, "FlushLayoutTask");
        frame.run(origin + 50_000_000, 7_000_000);
        for (const lateStart of [false, true]) {
          if (lateStart) slice.run(origin + 3_000_000_000, "StartAbility com.example.demo");
          const sample = read(), context = JSON.stringify({ origin, placeholderCount, lateStart });
          assert.equal(sample.anchors.start, "process_start_ts", context);
          assert.equal(sample.cold_start_ms, 57, context);
          assert.deepEqual(sample.stages.map(s => [s.stage, s.start_offset_ms, s.duration_ms]), [
            ...(placeholderCount ? [["start_window_rendered", 1, 0.1]] : []),
            ["load_content_and_page", 10, 1], ["first_layout", 40, 1], ["first_frame_rendered", 50, 7],
          ], context);
        }
      }
      db2.exec("DELETE FROM callstack; DELETE FROM frame_slice");
      slice.run(origin, "FlushLayoutTask");
      frame.run(origin, 0);
      slice.run(origin + 700_000_000, "AfterFrameWindow");
      assert.ok(!read().main_thread_blockers.some(s => s.name === "AfterFrameWindow"), String(origin));
    }
  } finally { db2.close(); }
});
