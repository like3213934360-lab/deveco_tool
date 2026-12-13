import { temporaryDirectory } from "../support/workspace.mjs";
// Actual tool, UI, batch and replay code; only device transport is simulated.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-consent-");
process.env.DEVECO_STATE_DIR = work;
process.env.DEVECO_CONFIG = path.join(work, "config.json");
fs.writeFileSync(process.env.DEVECO_CONFIG, "{}");
const f = globalThis.__devecoConsent = { frames: [], clicks: [], taps: 0, jpeg: Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z", "base64") };
const raw = (text, type = "Text", y = 0, attrs = {}) => ({ attributes: { type, text, bounds: `[0,${y}][200,${y + 40}]`, visible: true, enabled: true, ...attrs } });
const dialog = (body, button, bundle) => ({ attributes: { bundleName: bundle, windowId: "dialog", bounds: "[0,0][400,800]" }, children: [raw(body), raw("不同意", "Button", 100), raw(button, "Button", 200)] });
const app = () => ({ attributes: { bundleName: "example.application", windowId: "app", bounds: "[0,0][400,800]" }, children: [raw(`taps:${f.taps}`, "Button", 400, { id: "action", clickable: true })] });
const reset = (frames) => { f.frames = frames; f.clicks = []; f.taps = 0; f.contextReads = 0; f.screenQueries = 0; f.metadataQueries = 0; f.removed = []; f.dumps = []; delete f.windowReply; m.invalidate("test"); };
const bundle = path.join(work, "deveco-consent-integration.mjs");
const m = await importFixture(bundle, { stdin: { contents: `export {uiTool} from ${JSON.stringify(path.join(root, "src/tools/core.ts"))};export * from ${JSON.stringify(path.join(root, "src/domains/ui.ts"))};export {runBatch} from ${JSON.stringify(path.join(root, "src/domains/uibatch.ts"))};export {replayFlow,writeFlow,readFlow,startRecording as startFlowRecording,stopRecording as stopFlowRecording} from ${JSON.stringify(path.join(root, "src/domains/flows.ts"))};export {resetConfig} from ${JSON.stringify(path.join(root, "src/core/config.ts"))};export {closeDatabase} from ${JSON.stringify(path.join(root, "src/core/db.ts"))};`, resolveDir: root }, plugins: [{ name: "transport", setup(b) {
  b.onResolve({ filter: /device\.js$/ }, (a) => /(?:domains\/(?:ui|flows|uitest)\.ts|tools\/core\.ts)$/.test(a.importer.replaceAll("\\", "/")) ? { path: "device", namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `import fs from 'node:fs';import {setTimeout as pause} from 'node:timers/promises';const f=()=>globalThis.__devecoConsent;export async function resolveTarget(){return 'test'};export async function assertConnected(){};export async function forceStop(){};export async function launch(){};export async function launchDeepLink(){};export async function installStamp(){return '1:2'};export async function pidOf(){return undefined};export async function deviceInfo(){f().metadataQueries++;return {screen:{width:400,height:800}}};
    export async function deviceScreen(){f().screenQueries++;return {screen:f().screen??{width:400,height:800},density:2}};
    export async function hdc(args){const local=args.at(-1);const screenshot=/\\.(png|jpg)$/.test(local);const bytes=local.endsWith('.png')?f().png:f().jpeg;fs.writeFileSync(local,screenshot?(f().brokenBytes??bytes):JSON.stringify(f().chosenTree?.(f().dumps.at(-1))??f().frames[0]));return screenshot&&f().badTransfer?{stdout:'',stderr:'interrupted',code:5}:{stdout:'FileTransfer finish',stderr:'',code:0}};
    export async function shell(_target,args,signal){signal?.throwIfAborted();const command=args.join(' ');if(command.includes('WindowManagerService')){f().contextReads++;if(f().contextDelay)await pause(f().contextDelay,undefined,{signal});return f().windowReply??{code:0,stderr:'',stdout:'WindowName DisplayId Pid WinId Type\\nFixture 0 7 123 1\\nFocus window: 123'}};if(command.includes('dumpLayout')){if(f().dumpFailure)throw new Error('fixture observation unavailable');(f().dumps??=[]).push(command);if(f().dumpDelay)await pause(f().dumpDelay,undefined,{signal:f().ignoreDumpAbort?undefined:signal});return {stdout:'DumpLayout saved',stderr:'',code:0}};if(args[0]==='rm'){(f().removed??=[]).push(args.at(-1));return {stdout:'',stderr:'',code:0}};if(f().scopedCommands&&/(snapshot_display|uiInput)/.test(command)){f().scopedCommands.push(command);f().onScopedCommand?.(command);return {stdout:'success',stderr:'',code:0}};if(command.includes('snapshot_display'))return {stdout:'success',stderr:'',code:0};if(command.startsWith('hilog -x'))return {stdout:'',stderr:'',code:0};if(command==='date +%s')return {stdout:String(Math.floor(Date.now()/1000)),stderr:'',code:0};if(command.includes('uiInput swipe')){f().swipes??=[];f().swipes.push(command);if(f().frames.length>1)f().frames.shift();return {stdout:'No Error',stderr:'',code:0}};const hit=/uiInput click (\\d+) (\\d+)/.exec(command);if(!hit)throw new Error('unexpected command '+command);f().clicks.push(Number(hit[2]));if(Number(hit[2])===220)f().frames.shift();else if(Number(hit[2])===420){f().taps++;f().onTap?.()};return {stdout:'No Error',stderr:'',code:0}};` }));
} }] });
const ctx = { signal: new AbortController().signal };
after(async () => { await m.closeDatabase(); fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoConsent; });

test("only recorded coordinates need a screen measurement and each new action observes resize", async () => {
  reset([app()]);
  const act = options => m.uiTool.handler({ action: "act", target: "test", op: "click", diff: false, ...options }, ctx);
  await act({ x: 100, y: 200 });
  assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 0]);
  await m.startFlowRecording(work, "test", "resized", "Resize", { bundleName: "example.application", module: "entry", ability: "EntryAbility" });
  try {
    await act({ selector: { id: "action" } });
    assert.equal(f.screenQueries, 0);
    for (const [width, height] of [[400, 800], [800, 400]]) {
      f.screen = { width, height };
      await act({ x: 100, y: 200 });
    }
    await m.stopFlowRecording("test", { assert: { visible: { id: "action" } } });
    const steps = m.readFlow(work, "resized").steps;
    assert.deepEqual(steps.map(s => s.point), [undefined, { xPercent: 25, yPercent: 25 }, { xPercent: 12.5, yPercent: 50 }]);
    assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 2]);
  } finally { delete f.screen; }
});

test("batch find uses one fresh tree, keeps selector order and shares missing-window context", async () => {
  const find = options => m.uiTool.handler({ action: "find", target: "test", ...options }, ctx);
  const selectors = [{ clickable: true }, { key: "missing" }, { text: "taps", index: -1 }, { type: "Button" }, { text: "absent" }];
  const page = app();
  for (const offset of [0, 1, 4]) {
    reset([page]);
    const single = [];
    for (const selector of selectors) {
      const { count, matches, next_offset } = await find({ selector, limit: 2, offset });
      single.push({ count, matches, next_offset });
    }
    reset([page]);
    const batch = await find({ selectors, limit: 2, offset });
    assert.deepEqual(batch.results, single);
    assert.equal(f.dumps.length, 1);
    assert.equal(f.contextReads, 1);
  }
  reset([raw("New page")]);
  const hits = await find({ selectors: [{ text: "New" }, { text: "New" }] });
  assert.deepEqual(hits.results.map(row => row.matches[0].text), ["New page", "New page"]);
  assert.equal(f.contextReads, 0);
  for (const args of [{ selector: {}, selectors }, { selectors, timeout_ms: 500 }, { selectors, limit: 2000 }, { selectors: [{}, { xpath: "not valid xpath [" }] }])
    await assert.rejects(find(args), { code: "INVALID_INPUT" });
  assert.equal(f.dumps.length, 1, "invalid input must not read the phone");
});

test("fresh tree reads never reuse a stale frame even within the same clock tick", async (t) => {
  reset([raw("Before")]);
  t.mock.method(Date, "now", () => 12345);
  const read = () => m.uiTool.handler({ action: "tree", target: "test", interactive: false }, ctx);
  assert.match((await read()).tree, /Before/);
  f.frames = [raw("After")];
  assert.match((await read()).tree, /After/);
  assert.equal(f.dumps.length, 2);
});

test("only a cached selector miss needs a fresh observation", async () => {
  reset([raw("Before")]);
  await assert.rejects(m.resolveOne("test", { text: "After" }, ctx.signal), { code: "UI_NOT_FOUND" });
  assert.equal(f.dumps.length, 1);
  f.frames = [raw("After")];
  assert.equal((await m.resolveOne("test", { text: "After" }, ctx.signal)).text, "After");
  assert.equal(f.dumps.length, 2);
  f.dumpFailure = true;
  try {
    await assert.rejects(m.resolveOne("test", { text: "Missing" }, ctx.signal), /fixture observation unavailable/);
  } finally { delete f.dumpFailure; }
  f.frames = [raw("Changed again")];
  await assert.rejects(m.resolveOne("test", { text: "After" }, ctx.signal), { code: "UI_NOT_FOUND" });
  assert.equal(f.dumps.length, 3);

  const controller = new AbortController();
  f.dumpDelay = 1000;
  try {
    const refresh = m.resolveOne("test", { text: "Missing" }, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.dumps.length, 4);
    controller.abort();
    await assert.rejects(refresh, { name: "AbortError" });
  } finally { controller.abort(); delete f.dumpDelay; }
  f.frames = [raw("Final")];
  await assert.rejects(m.resolveOne("test", { text: "Changed again" }, ctx.signal), { code: "UI_NOT_FOUND" });
  assert.equal(f.dumps.length, 5);
});

test("absent UI matches report platform window context once, without guessing lock state", async () => {
  for (const [name, rows, focus, status] of [
    ['lock', 'ArbitraryHost 0 7 9 2110', 9, 'lockscreen_visible'],
    ['desktop', 'ArbitraryDesktop 0 7 9 2001\n-----\nHiddenLock 0 7 10 2110', 9, 'desktop'],
    ['app', 'ArbitraryApp 0 7 9 1', 9, 'application'],
    ['system', 'ArbitraryPanel 0 7 9 2109', 9, 'system_window'],
    ['no-focus', 'ArbitraryApp 0 7 9 1', -1, 'no_focused_window'],
  ]) {
    reset([app()]);
    f.windowReply={code:0,stderr:'',stdout:`WindowName DisplayId Pid WinId Type\n${rows}\nFocus window: ${focus}`};
    const found=await m.uiTool.handler({action:'find',target:'test',window:123,selector:{text:'Missing'}},ctx);
    assert.equal(found.count,0,name); assert.equal(found.ui_context.status,status,name);
    assert.equal(found.ui_context.requested_window_visible,false); assert.equal(f.contextReads,1);
    assert.match(found.hint,status==='lockscreen_visible'?/Unlock/:status==='desktop'?/desktop selectors remain valid/:/scope/);
    const absent=await m.uiTool.handler({action:'assert',target:'test',hidden:{text:'Missing'},timeout_ms:0},ctx);
    assert.equal(absent.passed,true); assert.equal(absent.ui_context,undefined);
    const visible=await m.uiTool.handler({action:'assert',target:'test',visible:{text:'Missing'},timeout_ms:0},ctx);
    assert.equal(visible.passed,false); assert.equal(visible.ui_context.status,status);
  }
  reset([app()]);
  const matched=await m.uiTool.handler({action:'find',target:'test',selector:{text:'taps:'}},ctx);
  assert.equal(matched.count,1); assert.equal(f.contextReads,0); assert.equal(matched.ui_context,undefined);
  for (const reply of [{code:1,stderr:'denied',stdout:''},{code:0,stderr:'',stdout:'unsupported output'}]) {
    f.windowReply=reply;
    const result=await m.uiTool.handler({action:'find',target:'test',selector:{text:'Missing'}},ctx);
    assert.equal(result.ui_context.status,'unavailable'); assert.equal(result.ui_context.error.code,'DEVICE_OUTPUT_INVALID');
    assert.match(result.hint,/could not be verified/);
  }
});

test("tree tool reports filtering counts without promoting descendants to roots", async () => {
  reset([{attributes:{bounds:'[0,0][400,800]'},children:[raw('Ready')]}]);
  const result=await m.uiTool.handler({action:'tree',target:'test',depth:1},ctx);
  assert.equal(result.nodes,2); assert.equal(result.shown_nodes,0); assert.equal(result.tree,'');
  assert.match(result.hint,/interactive=false/);
  const rootOnly=await m.uiTool.handler({action:'tree',target:'test',depth:1,interactive:false},ctx);
  assert.equal(rootOnly.shown_nodes,1); assert.doesNotMatch(rootOnly.tree,/Ready/);
});

test("window-scoped observations and input use the selected display on the wire", async () => {
  reset([app()]);
  f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nFixture 2 7 123 1 [0 0 400 800]\nFocus window: 123" };
  f.scopedCommands = [];
  f.png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl5UWQAAAAASUVORK5CYII=", "base64");
  const call = args => m.uiTool.handler({ target: "test", window: 123, ...args }, ctx);
  try {
    const observed = await call({ action: "observe", format: "png" });
    assert.equal(observed.display, 2);
    assert.match(f.dumps[0], /-w 123 -d 2$/);
    assert.match(f.scopedCommands[0], /^snapshot_display .* -i 2$/);
    await call({ action: "act", op: "fling", x: 60, y: 400, x2: 60, y2: 100, diff: false });
    await call({ action: "act", op: "double_click", x: 60, y: 400, diff: false });
    await call({ action: "act", op: "long_click", x: 60, y: 400, diff: false });
    assert.deepEqual(f.scopedCommands.slice(1), [
      "uitest uiInput fling 60 400 60 100 600 6 2",
      "uitest uiInput doubleClick 60 400 2",
      "uitest uiInput longClick 60 400 2",
    ]);
    await assert.rejects(call({ action: "observe", display: 0 }), { code: "CONFLICT" });
    await assert.rejects(call({ action: "act", op: "long_click", x: 60, y: 400, duration_ms: 1200, diff: false }), { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(f.scopedCommands.length, 4);
    f.onScopedCommand = command => {
      if (command === "uitest uiInput click 60 400 2") f.windowReply.stdout = f.windowReply.stdout.replace("Focus window: 123", "Focus window: 456");
    };
    await assert.rejects(call({ action: "act", op: "input", x: 60, y: 400, text: "blocked", append: true, diff: false }), { code: "CONFLICT" });
    assert.deepEqual(f.scopedCommands.slice(4), ["uitest uiInput click 60 400 2"]);
    assert.equal(Buffer.from(observed._image.data, "base64").compare(f.png), 0);
    const archived = await m.screenshot("test", { format: "png", display: 2, artifactOnly: true }, ctx.signal);
    assert.equal(archived.bytes, f.png.length);
    assert.match(archived.artifact_id, /^a_/);
    assert.equal(Object.hasOwn(archived, "data"), false);
  } finally { delete f.scopedCommands; delete f.onScopedCommand; delete f.png; }
});

test("find and assert preserve window scope, wait for changing content and cancel polling", async () => {
  reset([app()]);
  const timer = setTimeout(() => { f.frames = [{ attributes: { bounds: "[0,0][400,800]" }, children: [raw("Ready one"), raw("Ready two", "Text", 50)] }]; }, 50);
  try {
    const result = await m.uiTool.handler({ action: "find", target: "test", window: 123, selector: { text: "Ready", text_match: "prefix" }, timeout_ms: 1200, limit: 1 }, ctx);
    assert.equal(result.count, 2); assert.equal(result.next_offset, 1); assert.equal(result.scope.window, 123);
    assert.equal(result.matches[0].text, "Ready one");
    const second = await m.uiTool.handler({ action: "find", target: "test", window: 123, selector: { text: "Ready" }, offset: 1, limit: 1 }, ctx);
    assert.equal(second.matches[0].text, "Ready two"); assert.equal(second.next_offset, null);
    assert.equal((await m.uiTool.handler({ action: "assert", target: "test", window: 123, hidden: { text: "Missing" }, timeout_ms: 100 }, ctx)).passed, true);
    const controller = new AbortController();
    const cancel = setTimeout(() => controller.abort(), 30);
    try { await assert.rejects(m.findElements("test", { text: "Missing" }, { timeout_ms: 5000, window: 123 }, controller.signal), (e) => e.name === "AbortError"); }
    finally { clearTimeout(cancel); }
    assert.deepEqual(f.clicks, []);
    assert.ok(f.dumps.length >= 4); assert.ok(f.dumps.every((command) => command.includes("-w 123")));
    await m.uiTool.handler({ action: "find", target: "test", window: 123, display: 2, selector: { text: "Ready" } }, ctx);
    assert.match(f.dumps.at(-1), /-w 123 -d 2\b/);
    f.dumps = [];
  } finally { clearTimeout(timer); }
});

test("UI deadlines cancel a device dump and never certify a late matching observation", async () => {
  reset([raw("Expected")]);
  const selector = { text: "Expected", exact: true };
  f.dumpDelay = 200;
  try {
    await assert.rejects(m.findElements("test", selector, { timeout_ms: 50, window: 123 }, ctx.signal), { code: "TIMEOUT" });
    f.ignoreDumpAbort = true;
    await assert.rejects(m.waitFor("test", selector, "visible", 50, ctx.signal, false, { window: 123 }), { code: "TIMEOUT" });
    assert.equal(f.dumps.length, 2);
    assert.equal(f.removed.length, 2);
    assert.ok(f.removed.every((name, index) => f.dumps[index].includes(name)));
  } finally { delete f.dumpDelay; delete f.ignoreDumpAbort; }
});

test("layout only reads one DisplayManager snapshot and skips unrelated metadata", async () => {
  reset([app()]);
  const result = await m.uiTool.handler({ action: "layout", target: "test" }, ctx);
  assert.equal(result.window, "400x800");
  assert.equal(f.screenQueries, 1);
  assert.equal(f.metadataQueries, 0);
  assert.equal(f.contextReads, 1);
});

test("layout matches the observed bundle window regardless of translation and window list order", async () => {
  for (const [x, y] of [[0, 0], [120, 300], [-40, 35]]) for (const otherFirst of [true, false]) {
    reset([raw("Inside", "Text", 0, {
      bundleName: "example.application", windowId: "123", bounds: `[${x + 10},${y + 10}][${x + 140},${y + 50}]`,
    })]);
    const windows = [`App 0 17 123 1 [${x} ${y} 150 60]`, "Other 0 21 456 1 [0 0 20 30]"];
    if (otherFirst) windows.reverse();
    f.windowReply = { code: 0, stderr: "", stdout: ["WindowName DisplayId Pid WinId Type", ...windows, "Focus window: 456"].join("\n") };
    const result = await m.uiTool.handler({ action: "layout", target: "test", bundle: "example.application" }, ctx);
    assert.equal(result.window, "150x60");
    assert.equal(result.passed, true);
  }
});

test("UI test inherits the selected display and window for steps and capture", async () => {
  reset([app()]);
  f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nSelected 2 7 123 1\nSeparate 0 8 42 1\nFocus window: 123" };
  f.scopedCommands = [];
  f.chosenTree = (dump) => dump?.endsWith("-w 123 -d 2")
    ? raw("Selected window", "Text", 0, { bundleName: "example.application", windowId: 123 })
    : raw("Wrong window", "Text", 0, { bundleName: "example.unrelated", windowId: 42 });
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  try {
    const { test_id } = await call({ action: "test_start", plan: "1. Selected window", window: 123, display: 2, bundle: "example.application" });
    const proof = await call({ action: "test_step", test_id, hidden: { text: "Wrong window" }, timeout_ms: 150 });
    assert.equal(proof.passed, true);
    assert.ok(f.dumps.every((dump) => dump.endsWith("-w 123 -d 2")));
    const review = await call({ action: "review", test_id, requirement: "Selected window screenshot" });
    assert.ok(review._image?.data);
    assert.ok(f.scopedCommands.every((command) => command.endsWith("-i 2")));
    const mismatch = await call({ action: "test_step", test_id, window: 42, display: 0, hidden: { text: "Wrong window" }, timeout_ms: 150 });
    assert.equal(mismatch.passed, false, "an explicitly different window must still establish the app's identity");
  } finally { delete f.chosenTree; delete f.scopedCommands; }
});

test("short UI test replies preserve the rest of the same observation in exported evidence", async () => {
  const tree = app();
  tree.children.push(raw("Original second"), raw("Original third"));
  reset([tree]);
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  const start = await call({ action:"test_start", plan:"1. Check the page", limit:1 });
  assert.match(start.elements,/2 more matching nodes/);
  assert.doesNotMatch(start.elements,/Original second/);
  assert.ok(start.elements_artifact);
  const test_id = start.test_id;
  const later = app();
  later.children.push(raw("Later second"), raw("Later third"));
  f.frames = [later];
  const proof = await call({ action:"test_step", test_id, visible:{text:"Later third"}, limit:2 });
  assert.equal(proof.passed, true);
  assert.match(proof.elements,/Later second/);
  assert.doesNotMatch(proof.elements,/Later third/);
  assert.notEqual(proof.elements_artifact, start.elements_artifact);
  await call({ action:"test_finish", test_id });
  const directory = path.join(work, "short-test-export");
  await call({ action:"test_export", test_id, directory });
  assert.match(fs.readFileSync(path.join(directory,"step00-elements.txt"),"utf8"),/Original third/);
  assert.match(fs.readFileSync(path.join(directory,"step01-elements.txt"),"utf8"),/Later third/);
});

test("a finished UI test refuses additional reviews and keeps its report stable", async () => {
  reset([app()]);
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  const { test_id } = await call({ action: "test_start", plan: "1. View is ready" });
  const review = await call({ action: "review", test_id, requirement: "View is ready" });
  const finish = () => call({ action: "test_finish", test_id });
  const first = await finish();
  assert.equal(first.status, "inconclusive");
  await assert.rejects(call({ action: "review", test_id, review_id: review.review_id, outcome: "passed" }), { code: "CONFLICT" });
  await assert.rejects(call({ action: "review", test_id, requirement: "Try to alter the finished result" }), { code: "CONFLICT" });
  assert.deepEqual(await finish(), first);
});

test("a satisfied hidden assertion completes before optional window metadata", async () => {
  reset([app()]); f.contextDelay = 500;
  try {
    const result = await m.waitFor("test", { text: "Not present" }, "hidden", 100, ctx.signal);
    assert.equal(result.passed, true);
    assert.equal(f.contextReads, 0);
  } finally { delete f.contextDelay; }
});

test("failed and unfinished screenshot transfers preserve an existing destination", async () => {
  reset([app()]);
  const file = path.join(work, "existing.png"), bytes = "keep the original";
  fs.writeFileSync(file, bytes);
  f.brokenBytes = Buffer.from("partial");
  try {
    for (const failure of [true, false]) {
      f.badTransfer = failure;
      await assert.rejects(m.screenshot("test", { format: "png", save_path: file }, ctx.signal), { code: "SCREENSHOT_FAILED" });
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    }
    assert.equal(f.removed.filter((name) => name.includes("deveco-shot")).length, 2);
  } finally { delete f.badTransfer; delete f.brokenBytes; fs.rmSync(file, { force: true }); }
});

test("ordinary UI selector resolves after unrelated agreements, and read-only observation never accepts", async () => {
  reset([dialog("地图服务的用户协议和隐私政策", "同意并继续", "map.vendor"), dialog("Camera permission: access to your camera", "Allow", "camera.vendor"), app()]);
  await m.uiTool.handler({ action: "tree", target: "test" }, ctx); assert.deepEqual(f.clicks, []);
  const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", selector: { id: "action" }, diff: false }, ctx);
  assert.deepEqual(f.clicks, [220, 220, 420]); assert.equal(result.agreements_accepted.length, 2); assert.equal(f.taps, 1);
});
test("batch accepts a new consent between steps and reports both decisions", async () => {
  reset([dialog("A different application's license agreement", "Accept", "editor.vendor"), app()]);
  f.onTap = () => { if (f.taps === 1) f.frames.unshift(dialog("访问照片需要您的权限授权", "允许", "photo.vendor")); };
  const result = await m.runBatch("test", [{ op: "click", selector: { id: "action" } }, { op: "click", selector: { id: "action" } }], {}, ctx.signal);
  delete f.onTap;
  assert.equal(result.passed, true); assert.equal(result.agreements_accepted.length, 2); assert.equal(f.taps, 2);
  assert.deepEqual(f.clicks, [220, 420, 220, 420]);
});
test("ordinary action accepts an agreement that appears after the requested click", async () => {
  reset([app()]);
  f.onTap = () => f.frames.unshift(dialog("首次使用，请阅读协议与隐私政策", "同意", "input.vendor"));
  const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", selector: { id: "action" } }, ctx);
  delete f.onTap;
  assert.equal(result.agreements_accepted.length, 1); assert.equal(f.taps, 1);
  assert.deepEqual(f.clicks, [420, 220]);
});
test("replay handles consent at startup and in final assertion without recording consent as user steps", async () => {
  reset([dialog("首次使用，请阅读用户协议与隐私政策", "接受", "welcome.vendor"), app()]);
  f.onTap = () => { f.frames.unshift(dialog("Please read our terms of service", "Agree", "terms.vendor")); };
  m.writeFlow(work, { version: 2, id: "consent", name: "consent", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }], assert: { visible: { id: "action" } } });
  const result = await m.replayFlow(work, "consent", "test", {}, {}, ctx.signal, () => {});
  delete f.onTap;
  assert.equal(result.passed, true); assert.equal(result.steps, 1); assert.equal(result.agreements_accepted.length, 2);
  assert.deepEqual(f.clicks, [220, 420, 220]);
});
test("invalid action arguments accept no consent", async () => {
  reset([dialog("用户协议与隐私政策", "同意", "any.vendor")]);
  for (const args of [{}, { op: "click", steps: [{ op: "click", x: 1, y: 1 }] }, { op: "input", selector: { id: "action" } }, { op: "input", x: 10, text: "x" }, { steps: [{ op: "input", x: 10, text: "x" }] },
    { op: "click", selector: { id: "action" }, assert: { visible: { text: "Done" } } },
    { op: "click", selector: { id: "action" }, save_flow: { project: work, id: "never-saved" } }])
    await assert.rejects(m.uiTool.handler({ action: "act", target: "test", ...args }, ctx), (e) => e.code === "INVALID_INPUT");
  assert.deepEqual(f.clicks, []);
  assert.equal(f.taps, 0);
});
const onboarding = (title = "选择应用主题") => ({ attributes: { bundleName: "arbitrary.setup", windowId: "setup", bounds: "[0,0][400,800]" }, children: [raw(title), raw("跟随系统", "Radio", 100, { checked: true }), raw("深色", "Radio", 150, { checked: false }), raw("下一步", "Button", 200)] });
test("ordinary UI action completes generic onboarding and preserves separate consent evidence", async () => {
  reset([onboarding(), dialog("请阅读服务条款和隐私政策", "同意", "terms.vendor"), app()]);
  await m.uiTool.handler({ action: "tree", target: "test" }, ctx); assert.deepEqual(f.clicks, []);
  const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", selector: { id: "action" }, diff: false }, ctx);
  assert.equal(result.onboarding_completed.length, 1); assert.match(result.onboarding_completed[0].text, /跟随系统/);
  assert.equal(result.agreements_accepted.length, 1); assert.deepEqual(f.clicks, [220, 220, 420]);
});
test("batch and replay complete guides between actions without recording them as user steps", async () => {
  for (const mode of ["batch", "replay"]) {
    reset([app()]);
    f.onTap = () => f.frames.unshift(onboarding("请选择界面语言"));
    m.writeFlow(work, { version: 2, id: "setup", name: "setup", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }], assert: { visible: { id: "action" } } });
    const result = mode === "batch" ? await m.runBatch("test", [{ op: "click", selector: { id: "action" } }], { assert: { visible: { id: "action" } } }, ctx.signal) : await m.replayFlow(work, "setup", "test", {}, {}, ctx.signal, () => {});
    delete f.onTap;
    assert.equal(result.passed, true); assert.equal(result.onboarding_completed.length, 1); assert.equal(result.agreements_accepted, undefined);
    assert.deepEqual(f.clicks, [420, 220]); assert.equal(f.taps, 1);
  }
});
test("onboarding opt-out leaves setup untouched without disabling agreements", async () => {
  fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ auto_complete_ui_onboarding: false })); m.resetConfig();
  reset([onboarding()]); assert.deepEqual((await m.acceptAgreements("test", ctx.signal)).accepted, []); assert.deepEqual(f.clicks, []);
  reset([dialog("用户协议与隐私政策", "同意", "any.vendor"), app()]);
  assert.equal((await m.acceptAgreements("test", ctx.signal)).accepted.length, 1);
});
test("configuration opt-out leaves consent untouched", async () => {
  reset([dialog("用户协议与隐私政策", "同意", "any.vendor")]);
  fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ auto_accept_ui_agreements: false })); m.resetConfig();
  const result = await m.acceptAgreements("test", ctx.signal); assert.deepEqual(result.accepted, []); assert.deepEqual(f.clicks, []);
});

test('scroll keeps the nested selector through tool, batch and flow; missing/ambiguous targets never gesture', async () => {
  const frame = (text, count = 1) => ({ attributes: { bundleName: 'example.application', bounds: '[0,0][1000,1800]' }, children: Array.from({ length: count }, () => ({ attributes: { type: 'Scroll', key: 'nested', bounds: '[100,200][500,800]', visible: true }, children: [raw(text)] })) });
  for (const mode of ['tool', 'batch', 'flow']) {
    reset([frame('before'), frame('after')]); f.swipes = [];
    if (mode === 'tool') {
      const result = await m.uiTool.handler({ action: 'act', op: 'scroll', target: 'test', selector: { key: 'nested' }, direction: 'up', diff: false }, ctx);
      assert.equal(result.motion.status, 'changed');
    } else if (mode === 'batch') {
      assert.equal((await m.runBatch('test', [{ op: 'scroll', selector: { key: 'nested' }, direction: 'up' }], {}, ctx.signal)).passed, true);
    } else {
      m.writeFlow(work, { version: 2, id: 'scroll', name: 'nested scroll', app: { bundleName: 'example.application', ability: 'EntryAbility', module: 'entry' }, start: { mode: 'attach' }, variables: {}, steps: [{ id: 'scroll', action: 'dircFling', selector: { key: 'nested' }, direction: 2 }], assert: { visible: { text: 'after' } } });
      assert.equal((await m.replayFlow(work, 'scroll', 'test', {}, {}, ctx.signal, () => {})).passed, true);
    }
    assert.equal(f.swipes.length, 1); assert.match(f.swipes[0], /swipe 300 680 300 320/);
  }
  reset([frame('still')]);
  assert.equal((await m.act('test', { action: 'scroll', selector: { key: 'nested' }, direction: 'up' }, ctx.signal)).motion.status, 'unchanged');
  for (const count of [0, 2]) {
    reset([frame('ambiguous', count)]); f.swipes = [];
    await assert.rejects(m.act('test', { action: 'scroll', selector: { key: 'nested' }, direction: 'up' }, ctx.signal), { code: count ? 'UI_AMBIGUOUS' : 'UI_NOT_FOUND' });
    assert.equal(f.swipes.length, 0);
  }
});


test("batch observation failure retains executed actions without claiming an unchanged screen", async () => {
  for (const automatic of [true, false]) {
    fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ auto_accept_ui_agreements: automatic, auto_complete_ui_onboarding: automatic })); m.resetConfig();
    reset([app()]);
    f.onTap = () => { f.dumpFailure = true; };
    try {
      const result = await m.runBatch("test", [{ op: "click", selector: { id: "action" } }], {}, ctx.signal);
      assert.equal(result.passed, false);
      assert.equal(result.steps[0].ok, true);
      assert.equal(result.executed.length, 1);
      assert.equal(result.steps.length, 1);
      assert.equal(f.taps, 1);
      assert.equal(result.after, undefined);
      assert.equal(result.error.code, "UI_OBSERVATION_FAILED");
      assert.match(result.observation_error.message, /observation unavailable/);
    } finally { delete f.onTap; delete f.dumpFailure; }
  }
  fs.writeFileSync(process.env.DEVECO_CONFIG, "{}"); m.resetConfig();
});

test("single actions retain the delivered action when post-action observation fails", async () => {
  reset([app()]); f.onTap = () => { f.dumpFailure = true; };
  try {
    await assert.rejects(m.act("test", { action: "click", x: 100, y: 420 }, ctx.signal), (error) => {
      assert.equal(error.code, "UI_OBSERVATION_FAILED");
      assert.equal(error.details.action_completed, true);
      assert.equal(error.details.performed, "click");
      assert.match(error.hint, /before repeating/); return true;
    });
    assert.equal(f.taps, 1);
  } finally { delete f.onTap; delete f.dumpFailure; }
});


test('test_step rejects incomplete input coordinates before automatic UI changes',async()=>{
  reset([dialog('用户协议与隐私政策','同意','any.vendor')]);
  await assert.rejects(m.uiTool.handler({action:'test_step',target:'test',test_id:'unused',op:'input',x:10,text:'x'},ctx),{code:'INVALID_INPUT'});
  assert.deepEqual(f.clicks,[]);
});

test('next-step observation failure belongs to the unexecuted selector step',async()=>{
  fs.writeFileSync(process.env.DEVECO_CONFIG,JSON.stringify({auto_accept_ui_agreements:false,auto_complete_ui_onboarding:false}));m.resetConfig();
  reset([app()]);f.onTap=()=>{f.dumpFailure=true};
  try{const result=await m.runBatch('test',[{op:'click',x:100,y:420},{op:'click',selector:{id:'action'}}],{},ctx.signal);
    assert.equal(result.executed.length,1);assert.equal(result.steps[0].ok,true);assert.equal(result.steps[1].ok,false);assert.equal(f.taps,1);
  }finally{delete f.onTap;delete f.dumpFailure;fs.writeFileSync(process.env.DEVECO_CONFIG,'{}');m.resetConfig()}
});


test('a timed wait invalidates coordinates before the following selector action',async()=>{
  fs.writeFileSync(process.env.DEVECO_CONFIG,JSON.stringify({auto_accept_ui_agreements:false,auto_complete_ui_onboarding:false}));m.resetConfig();
  reset([app()]);
  const move=setTimeout(()=>{f.frames=[{attributes:{bounds:'[0,0][400,800]'},children:[raw('Moved','Button',500,{id:'action',clickable:true})]}]},60);
  try{const result=await m.runBatch('test',[{op:'wait',ms:150},{op:'click',selector:{id:'action'}}],{},ctx.signal);
    assert.equal(result.passed,true);assert.deepEqual(f.clicks,[520]);
  }finally{clearTimeout(move);fs.writeFileSync(process.env.DEVECO_CONFIG,'{}');m.resetConfig()}
});

test("same-action diff reuses the settled tree once and verify_change still polls for a late transition", async () => {
  const click = { action: "act", op: "click", x: 100, y: 420, target: "test" };
  try {
    f.taps = 0;
    reset([app()]);
    // A transport slower than 500 ms means exactly one read after the initial
    // post-action tree is needed to cover the 1000 ms setup settle window.
    f.onTap = () => { f.dumpDelay = 550; f.frames = [app()]; };
    const diff = await m.uiTool.handler(click, ctx);
    assert.equal(diff.after.changed, true);
    assert.equal(f.taps, 1);
    assert.equal(f.dumps.length, 3, "one before, two during setup, no redundant final dump");
    assert.equal(Object.hasOwn(diff, "nodes"), false);
    delete f.dumpDelay;
    f.taps = 0;
    reset([app()]);
    f.onTap = () => { f.dumpDelay = 550; };
    f.chosenTree = () => f.dumps.length >= 4 ? app() : f.frames[0];
    const observed = await m.uiTool.handler({ ...click, verify_change: true }, ctx);
    assert.equal(observed.changed, true);
    assert.equal(f.dumps.length, 4, "an unchanged settled frame must be followed by a fresh comparison");
    assert.equal(f.taps, 1);
  } finally { delete f.dumpDelay; delete f.onTap; delete f.chosenTree; }
});

test("a display-wide setup observation never replaces a requested window's diff", async () => {
  reset([app()]);
  f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nFixture 2 7 123 1 [0 0 400 800]\nFocus window: 123" };
  f.scopedCommands = [];
  f.chosenTree = command => command.includes("-w 123") ? app() : raw("unrelated screen");
  try {
    const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", window: 123, x: 60, y: 400 }, ctx);
    assert.equal(result.after.changed, false);
    assert.equal(f.dumps.filter(command => /-w 123 -d 2$/.test(command)).length, 2);
    assert.match(f.dumps.at(-1), /-w 123 -d 2$/);
  } finally { delete f.scopedCommands; delete f.chosenTree; }
});

test("without automatic setup a failed post-action diff is reported and the action is not retried", async () => {
  reset([app()]);
  fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ auto_accept_ui_agreements: false, auto_complete_ui_onboarding: false }));
  m.resetConfig();
  f.onTap = () => { f.dumpFailure = true; };
  try {
    await assert.rejects(m.uiTool.handler({ action: "act", target: "test", op: "click", x: 100, y: 420 }, ctx), error => {
      assert.equal(error.code, "UI_OBSERVATION_FAILED");
      assert.equal(error.details.action_completed, true);
      assert.match(error.details.observation_error.message, /fixture observation unavailable/);
      return true;
    });
    assert.equal(f.taps, 1);
  } finally {
    delete f.onTap; delete f.dumpFailure;
    fs.writeFileSync(process.env.DEVECO_CONFIG, "{}"); m.resetConfig();
  }
});
