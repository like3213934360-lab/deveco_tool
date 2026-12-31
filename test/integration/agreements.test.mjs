import { temporaryDirectory } from "../support/workspace.mjs";
// Actual tool, UI, batch and replay code; only device transport is simulated.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-consent-");
process.env.DEVECO_STATE_DIR = work;
process.env.DEVECO_COORDINATION_DIR = path.join(work, "coordination");
process.env.DEVECO_CONFIG = path.join(work, "config.json");
fs.writeFileSync(process.env.DEVECO_CONFIG, "{}");
const layoutPacket = (tree) => {
  const json = Buffer.from(JSON.stringify(tree));
  return `LAYOUT_BYTES ${json.length}\n${gzipSync(json).toString("base64")}\nLAYOUT_DONE`;
};
const f = globalThis.__devecoConsent = { layoutPacket, frames: [], clicks: [], taps: 0, jpeg: Buffer.from("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIABAAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z", "base64") };
const raw = (text, type = "Text", y = 0, attrs = {}) => ({ attributes: { type, text, bounds: `[0,${y}][200,${y + 40}]`, visible: true, enabled: true, ...attrs } });
const dialog = (body, button, bundle) => ({ attributes: { bundleName: bundle, windowId: "dialog", bounds: "[0,0][400,800]" }, children: [raw(body), raw("不同意", "Button", 100), raw(button, "Button", 200)] });
const app = () => ({ attributes: { bundleName: "example.application", windowId: "app", bounds: "[0,0][400,800]" }, children: [raw(`taps:${f.taps}`, "Button", 400, { id: "action", clickable: true })] });
const reset = (frames) => { f.frames = frames; f.clicks = []; f.taps = 0; f.contextReads = 0; f.screenQueries = 0; f.metadataQueries = 0; f.removed = []; f.dumps = []; f.inputs = []; f.shots = []; delete f.windowReply; m.invalidate("test"); };
const bundle = path.join(work, "deveco-consent-integration.mjs");
const m = await importFixture(bundle, { stdin: { contents: `
  export {stopCleanup,lookupArtifact} from "./src/core/artifacts.ts";
  export {invokeTool} from "./src/server.ts";
  export {actionSchema,requestView} from "./src/tools/contracts.ts";
  export {withResources,activeControls,closeCoordination} from "./src/core/coordination.ts";
  export {smartRun} from "./src/domains/ui-session.ts";
  export {withAgentSession} from "./src/domains/ui-agent.ts";
  export {reconcileControl} from "./src/domains/ui-control.ts";
  export {screenshot, grayShot} from "./src/domains/ui-media.ts";
  export {encodePng} from "./src/domains/visual.ts";
  export {uiTool,uiFlowTool} from ${JSON.stringify(path.join(root, "src/tools/ui.ts"))};
  export * from ${JSON.stringify(path.join(root, "src/domains/ui.ts"))};
  export {runBatch} from ${JSON.stringify(path.join(root, "src/domains/uibatch.ts"))};
  export {replayFlow,writeFlow,readFlow,startRecording as startFlowRecording,stopRecording as stopFlowRecording} from ${JSON.stringify(path.join(root, "src/domains/flows.ts"))};
  export {resetConfig} from ${JSON.stringify(path.join(root, "src/core/config.ts"))};
  export {closeDatabase} from ${JSON.stringify(path.join(root, "src/core/db.ts"))};
`, resolveDir: root }, plugins: [{ name: "transport", setup(b) {
  b.onResolve({ filter: /device\.js$/ }, (a) => /(?:domains\/(?:ui|uibatch|ui-media|ui-agent|ui-control|ui-inspector|device-resources|flows|uitest|project)\.ts|tools\/ui\.ts|core\/operations\.ts|\/jobs\.ts)$/.test(a.importer.replaceAll("\\", "/")) ? { path: "device", namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `import fs from 'node:fs';import {setTimeout as pause} from 'node:timers/promises';const f=()=>globalThis.__devecoConsent;export async function resolveTarget(){return 'test'};export async function forceStop(){};export async function launch(){f().onLaunch?.()};export async function launchDeepLink(){};export async function installStamp(){return f().installation??'1:2'};export async function pidOf(){return undefined};
    import {AsyncLocalStorage} from "node:async_hooks";
    export const claimedDevice = new AsyncLocalStorage();
    export async function deviceSummary(){return {device_type:'phone'}};
    export async function deviceInfo(target,signal,display){f().metadataQueries++;return {model:'fixture',...await deviceScreen(target,signal,display)}};
    export async function hilog(_target,options){if(!options.bundle)throw new Error('unscoped log');f().logQueries?.push(options);if(f().logError)throw f().logError;return {lines:0,errors:[],tail:''}}
    export async function deviceScreen(_target,_signal,display){f().screenQueries++;f().measuredDisplay=display;return {screen:f().screen??{width:400,height:800},density:2}};
    export async function hdc(args){
      if (args.join(" ") === "fport ls" && f().forwards) return {code:0,stdout:f().forwards,stderr:""};
      const local=args.at(-1);const screenshot=/\\.(png|jpg)$/.test(local);const bytes=local.endsWith('.png')?f().png:f().jpeg;fs.writeFileSync(local,screenshot?(f().brokenBytes??bytes):JSON.stringify(f().chosenTree?.(f().dumps.at(-1))??f().frames[0]));return screenshot&&f().badTransfer?{stdout:'',stderr:'interrupted',code:5}:{stdout:'FileTransfer finish',stderr:'',code:0}};
    export async function shell(_target,args,signal){signal?.throwIfAborted();const command=args.join(' ');if(command.includes('WindowManagerService')){f().contextReads++;if(f().contextDelay)await pause(f().contextDelay,undefined,{signal});return f().windowReply??{code:0,stderr:'',stdout:'WindowName DisplayId Pid WinId Type\\nFixture 0 7 123 1\\nFocus window: 123'}};
      if (command.includes("echo OWNED"))
        return {code:0,stdout:f().changedDevice || f().lostClaim?"":f().owned?"OWNED":"FREE",stderr:""};
      if (command.startsWith("ln -sT ")) {
        if (f().owned) throw Error("duplicate device claim");
        f().owned=true;
        if (f().lostClaim) throw new Error("claim acknowledgement lost");
        return {code:0,stdout:"CLAIMED",stderr:""};
      }
      if (command.includes("echo RELEASED")) {
        if (!f().owned && !f().lostRelease) throw Error("release without claim");
        if (f().releaseFailure) return {code:1,stdout:"",stderr:"not released"};
        f().owned=false;
        if (f().lostRelease === "pending") { f().lostRelease = "absent"; throw Error("release acknowledgement lost"); }
        return {code:0,stdout:"RELEASED",stderr:""};
      }
      if (command.includes("readlink -q /data/local/tmp/deveco-mcp-control") && command.includes("date +")) {
        if (!f().owned || f().changedDevice) return {code:1,stdout:"",stderr:""};
        f().onVerify?.();
        return {code:0,stdout:String(Date.now()),stderr:""};
      }
      if(args[0]==='rm'){(f().removed??=[]).push(args.at(-1));if(f().cleanupFailure)return {stdout:'',stderr:'permission denied',code:1};return {stdout:'',stderr:'',code:0}}
      if(command.includes('snapshot_display')){
        const take = command.match(/snapshot_display [^;|]+/)[0].trim();
        f().scopedCommands?.push(take);
        f().shots.push(command);
        const remote = take.split(' ')[2], kind = take.split(' ')[4], display = take.split(' -i ')[1] ?? "0";
        const receipt = (f().preamble ?? 'fileType: '+kind+'\\nprocess: display '+display+'\\n\\n')+'success: snapshot display '+display+' , write to '+remote+' as '+kind+', width: 400, height: 800\\n';
        const bytes = f().brokenBytes ?? (kind === 'png' ? f().png : f().jpeg);
        const payload = f().fileTransfer || f().badTransfer ? 'SHOT_FILE ' + bytes.length :
          'SHOT_BYTES '+bytes.length+'\\n'+bytes.toString('base64')+'\\nSHOT_DONE';
        return {stdout: receipt+(f().shotOutput??payload),stderr:'',code:0};
      }
      if (command.startsWith('uinput -K ')) {
        f().inputs.push(command);
        return f().clearReply;
      }
      let receipt = "";
      if (command.includes('uiInput')) {
        f().inputs.push(command);
        if (f().inputReply) return f().inputReply;
        if (f().scopedCommands) {
          f().scopedCommands.push(command); f().onScopedCommand?.(command);
        } else if (command.includes('uiInput swipe')) {
          f().swipes.push(command);
          if (f().frames.length > 1) f().frames.shift();
        } else {
          const hit=/uiInput click (\\d+) (\\d+)/.exec(command);
          if(!hit)throw new Error('unexpected command '+command);
          f().clicks.push(Number(hit[2]));
          if(Number(hit[2])===220)f().frames.shift();
          else if(Number(hit[2])===420){f().taps++;f().onTap?.()}
        }
        if (!command.includes('dumpLayout')) return {stdout:'No Error',stderr:'',code:0};
        if (!command.includes("echo INPUT_DONE")) throw new Error("missing input receipt");
        receipt = "INPUT_DONE\\n";
      }
      if (!command.includes("dumpLayout")) throw new Error("unexpected command "+command);
      if (f().dumpFailure) {
        if (!receipt) throw new Error('fixture observation unavailable');
        return {stdout:receipt, stderr:'fixture observation unavailable', code:1};
      }
      f().dumps.push(command);
      f().onDump?.(claimedDevice.getStore());
      if (f().dumpDelay) {
        // A timer can fire early. Honor the simulated read latency on the same monotonic clock as the action.
        const end = performance.now() + f().dumpDelay;
        for (let left = f().dumpDelay; left > 0; left = end - performance.now()) {
          await pause(Math.ceil(left), undefined, { signal: f().ignoreDumpAbort ? undefined : signal });
        }
      }
      return {stdout:receipt+(f().dumpOutput??f().layoutPacket(f().chosenTree?.(command)??f().frames[0])),stderr:'',code:0}
    };` }));
} }] });
const ctx = { signal: new AbortController().signal };
after(async () => {
  await m.stopCleanup();
  await m.closeCoordination();
  m.closeDatabase();
  fs.rmSync(work, { recursive: true, force: true });
  delete globalThis.__devecoConsent;
});

test("only recorded coordinates need a screen measurement and each new action observes resize", async () => {
  reset([app()]);
  const act = options => m.uiTool.handler({ action: "act", target: "test", op: "click", diff: false, ...options }, ctx);
  await act({ x: 100, y: 200 });
  assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 0]);
  await m.startFlowRecording(work, "test", "resized", "Resize", { bundleName: "example.application", module: "entry", ability: "EntryAbility" });
  try {
    reset([app()]);
    for (const last of [{ op: "mouse_move", x: 10, y: 20 }, { op: "wait", ms: 80 }]) {
      await assert.rejects(m.uiTool.handler({ action: "act", target: "test", steps: [
        { op: "click", selector: { id: "action" } }, last,
      ] }, ctx), { code: "INVALID_INPUT", message: /cannot be replayed/ });
    }
    assert.deepEqual([f.inputs, f.dumps, f.clicks], [[], [], []]);
    await act({ selector: { id: "action" } });
    assert.equal(f.screenQueries, 0);
    for (const [width, height] of [[400, 800], [800, 400]]) {
      f.screen = { width, height };
      await act({ x: 100, y: 200 });
    }
    const assertion = { visible: { id: "action" } };
    for (const options of [{}, { assert: assertion, discard: true }])
      await assert.rejects(m.uiFlowTool.handler({ action: "stop", target: "test", project: work, ...options }, ctx), { code: "INVALID_INPUT" });
    await m.stopFlowRecording("test", { project: work, assert: assertion });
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

test("a new action cannot reuse the previous page or guess among repeated labels", async () => {
  reset([app()]);
  await m.uiTool.handler({ action: "tree", target: "test" }, ctx);
  f.frames = [raw("Different page")];
  const click = selector => m.uiTool.handler({ action: "act", target: "test", op: "click", selector, diff: false }, ctx);
  await assert.rejects(click({ id: "action" }), { code: "UI_NOT_FOUND" });
  assert.equal(f.dumps.length, 2);
  f.frames = [{ attributes: {}, children: [raw("Repeated"), raw("Repeated")] }];
  await assert.rejects(click({ text: "Repeated" }), { code: "UI_AMBIGUOUS" });
  assert.deepEqual(f.clicks, []);
});

test("an incomplete or retired layout cannot establish a hidden assertion", async () => {
  for (const tree of [null, [], {}, { $attrs: { text: "missing" } }, { attributes: {}, children: [null] },
    { attributes: {}, children: {} }, { attributes: {}, $children: [raw("missing")] }]) {
    reset([tree]);
    await assert.rejects(m.uiTool.handler({ action: "assert", target: "test", hidden: { text: "missing" }, timeout_ms: 0 }, ctx),
      { code: "UI_DUMP_FAILED" });
  }
});

test("selector resolution observes once per request, including after failure and cancellation", async () => {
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
    const reads = f.contextReads;
    await assert.rejects(m.uiTool.handler({action:'find',target:'test',selector:{text:'Missing'}},ctx), { code:"DEVICE_OUTPUT_INVALID" });
    assert.equal(f.contextReads, reads + 1);
  }
});

test("tree tool reports filtering counts without promoting descendants to roots", async () => {
  reset([{attributes:{bounds:'[0,0][400,800]'},children:[raw('Ready')]}]);
  const result=await m.uiTool.handler({action:'tree',target:'test',depth:1},ctx);
  assert.equal(result.nodes,2); assert.equal(result.shown_nodes,0); assert.equal(result.tree,'');
  assert.match(result.hint,/interactive=false/);
  const rootOnly=await m.uiTool.handler({action:'tree',target:'test',depth:1,interactive:false},ctx);
  assert.equal(rootOnly.shown_nodes,1); assert.doesNotMatch(rootOnly.tree,/Ready/);
  const tree = { action: "tree", target: "test", interactive: false, limit: 1 };
  const page = await m.uiTool.handler(tree, ctx);
  assert.equal(page.next_offset, 1);
  assert.doesNotMatch(page.tree, /Ready/);
  const end = await m.uiTool.handler({ ...tree, offset: page.next_offset }, ctx);
  assert.equal(end.next_offset, null);
  assert.match(end.tree, /#1 .*Ready/);
  assert.equal(end.shown_nodes, 1);
});

test("replacement reuses one focused editor, checks every key release and never repeats a partial edit", async (t) => {
  const editor = (key, focused = true) => raw("old", "TextInput", 400, { key, focused });
  const current = editor("Field");
  const root = (...children) => ({ attributes: { type: "Column", focused: true }, children });
  const replace = { op: "input", selector: { key: "Field" }, text: "next" };
  const act = options => m.uiTool.handler({ target: "test", action: "act", ...options }, ctx);
  const released = { code: 0, stderr: "", stdout: "you raised the key 2017\nyou raised the key 2072\nyou raised the key 2055\n" };
  f.clearReply = released;
  f.scopedCommands = [];
  t.after(() => { delete f.clearReply; delete f.scopedCommands; delete f.inputReply; });
  reset([root(current)]);
  await act({ ...replace, diff: false });
  assert.equal(f.inputs.length, 2);
  assert.match(f.inputs[0], /^uinput -K -d 2072 -d 2017 -u 2017 -u 2072 -i \d+ -d 2055 -u 2055$/);
  assert.match(f.inputs[1], /uitest uiInput inputText .*dumpLayout/);
  assert.ok(!f.inputs[1].includes("next"), "Text must remain encoded in the device shell command");
  reset([root(current)]);
  await act({ ...replace, append: true, diff: false });
  assert.equal(f.inputs.length, 1);
  assert.match(f.inputs[0], /uitest uiInput inputText/);

  for (const broken of [
    { stdout: "" }, { stdout: released.stdout.split("\n").slice(0, 2).join("\n") },
    { stderr: "permission denied" }, { truncated: true }, { code: 1 },
  ]) {
    reset([root(current)]);
    f.clearReply = { ...released, ...broken };
    const result = await act({ steps: [replace, { op: "click", x: 3, y: 6 }] });
    assert.equal(result.failed_step, 0);
    assert.equal(result.error.code, "UI_ACTION_FAILED");
    assert.equal(f.inputs.length, 1, "No typing, replay or subsequent action without a clear receipt");
  }

  f.inputReply = { code: 1, stdout: "", stderr: "refused" };
  for (const [tree, args] of [
    [root(editor("Field", false)), replace], [root(current, editor("Other")), replace],
    [root(current), { op: "clear_text", x: 100, y: 420 }],
  ]) {
    reset([tree]);
    await assert.rejects(act({ ...args, diff: false }), { code: "UI_ACTION_FAILED" });
    assert.equal(f.inputs.length, 1);
    assert.match(f.inputs[0], /uitest uiInput click 100 420/);
  }
});

test("a keyboard may translate an identified editor, never replace it with a lookalike", async t => {
  const field = (focused, extra = {}) => raw("old", "TextInput", focused ? 170 : 400, {
    key: "Field", id: "11", bundleName: "example.app", windowId: "4", focused, ...extra,
  });
  f.clearReply = { code: 0, stderr: "", stdout: "you raised the key 2017\nyou raised the key 2072\nyou raised the key 2055\n" };
  f.scopedCommands = [];
  t.after(() => { delete f.scopedCommands; delete f.clearReply; delete f.onScopedCommand; });
  const replace = () => m.uiTool.handler({ target: "test", action: "act", op: "input", selector: { key: "Field" }, text: "next" }, ctx);
  for (const change of [{}, { id: "12" }, { bundleName: "other.app" }, { windowId: "5" }, { focused: false }]) {
    reset([field(false)]);
    f.onScopedCommand = command => {
      if (command.includes("uiInput click")) f.frames = [field(true, change)];
      if (command.includes("uiInput inputText")) f.frames = [field(true, { text: "next" })];
    };
    if (!Object.keys(change).length) {
      const result = await replace();
      assert.equal(result.editor_relocated, true);
      assert.equal(result.text_observation, "matches");
      assert.match(f.inputs[2], /uiInput inputText 100 190 /);
    } else {
      await assert.rejects(replace(), e => e.code === "UI_OBSERVATION_FAILED" && e.details.text_sent === false);
      assert.equal(f.inputs.length, 1, "no clear or paste after identity or focus changed");
    }
  }
  const anonymous = focused => field(focused, { key: "", id: "" });
  reset([anonymous(false)]);
  f.onScopedCommand = command => {
    if (command.includes("uiInput click")) f.frames = [anonymous(true)];
  };
  await assert.rejects(m.uiTool.handler({ target: "test", action: "act", op: "input",
    selector: { type: "TextInput" }, text: "next" }, ctx), error => {
    assert.equal(error.code, "UI_OBSERVATION_FAILED");
    assert.equal(error.details.focus_clicked, true);
    assert.equal(error.details.text_sent, false);
    assert.match(error.hint, /focused=true.*Do not replay the click/);
    return true;
  });
  assert.equal(f.inputs.length, 1, "moving unnamed field requires independent confirmation before editing");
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
    assert.deepEqual(observed.image_size, { width: 1, height: 1 });
    assert.match(f.dumps[0], /-w 123 -d 2\b/);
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

test("layout transport requires a complete receipt and chooses file transfer before sending a large tree", async () => {
  reset([app()]);
  try {
    f.dumpOutput = JSON.stringify(app());
    await assert.rejects(m.dumpTree("test", ctx.signal), { code: "UI_DUMP_FAILED" });
    assert.equal(f.dumps.length, 1, "no second dump on incomplete output");
    assert.equal(f.removed.length, 1);
    const size = Buffer.byteLength(JSON.stringify(app()));
    f.dumpOutput = `LAYOUT_FILE ${size}\n`;
    assert.ok((await m.dumpTree("test", ctx.signal)).some(n => n.id === "action"));
    assert.equal(f.dumps.length, 2);
    assert.equal(f.removed.length, 2);
    for (const invalid of [`LAYOUT_FILE ${size + 1}`, layoutPacket(app()).replace(String(size), "1"),
      layoutPacket(app()).replace(String(size), String(size + 1)), "LAYOUT_BYTES 3\nYWJj\nLAYOUT_DONE",
      "LAYOUT_BYTES 3\n!!!!\nLAYOUT_DONE"]) {
      f.dumpOutput = invalid;
      const before = f.dumps.length;
      await assert.rejects(m.dumpTree("test", ctx.signal), { code: "UI_DUMP_FAILED" });
      assert.equal(f.dumps.length, before + 1);
    }
    assert.match(f.dumps[0], /exec 3<"\$p" && rm -f "\$p" .*gzip -1c/);
  } finally { delete f.dumpOutput; }
});

test("a failed layout cleanup preserves the original dump failure", async () => {
  reset([app()]);
  f.dumpOutput = "incomplete";
  f.cleanupFailure = true;
  try {
    await assert.rejects(m.dumpTree("test", ctx.signal), error => {
      assert.equal(error.code, "DEVICE_CLEANUP_FAILED");
      assert.equal(error.details.original.code, "UI_DUMP_FAILED");
      assert.equal(error.details.cleanup.length, 1);
      return true;
    });
  } finally { delete f.cleanupFailure; delete f.dumpOutput; }
});

test("UI deadlines cancel a device dump and never certify a late matching observation", async () => {
  reset([raw("Expected")]);
  const selector = { text: "Expected", text_match: "exact" };
  f.dumpDelay = 200;
  try {
    await assert.rejects(m.findElements("test", selector, { timeout_ms: 50, window: 123 }, ctx.signal), { code: "TIMEOUT" });
    f.ignoreDumpAbort = true;
    await assert.rejects(m.waitFor("test", selector, "visible", 50, ctx.signal, { scope: { window: 123 } }), { code: "TIMEOUT" });
    assert.equal(f.dumps.length, 2);
    assert.equal(f.removed.length, 1, "only the interrupted transfer lacks a cleanup receipt");
    assert.ok(f.dumps[0].includes(f.removed[0]));
    assert.ok(!f.dumps[1].includes(f.removed[0]), "a late completion cannot remove the next capture");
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

const liveLayout = options => m.invokeTool("ui", m.requestView("ui", { action: "layout", target: "test", ...options }).args, ctx.signal);

test("live layout exposes late overlaps without changing thresholds, counts or verdict", async () => {
  const children = Array.from({ length: 27 }, (_, i) => {
    const y = i === 26 ? 632 : i * 25;
    return raw(`button ${i}`, "Button", y, { clickable: true, bounds: `[0,${y}][100,${y + 20}]` });
  });
  reset([{ ...app(), children }]);
  const first = await liveLayout({});
  assert.deepEqual(first.counts, { tiny_target: 27, overlap: 1 });
  assert.equal(first.passed, false);
  assert.deepEqual([first.issues.length, first.more], [20, 8]);
  assert.ok(first.issues.every(issue => issue.rule === "tiny_target"));
  assert.match(first.hint, /limit=28.*stable screen.*new tree.*thresholds unchanged/);
  for (const options of [{ limit: 28 }, { view: "full" }]) {
    const full = await liveLayout(options);
    assert.deepEqual(full.counts, first.counts);
    assert.equal(full.passed, first.passed);
    assert.deepEqual(full.issues.slice(0, 20), first.issues);
    assert.equal(full.issues.length, 28);
    assert.equal(full.issues.at(-1).rule, "overlap");
    assert.equal(full.more, undefined);
    assert.equal(full.hint, undefined);
  }
  const narrow = await liveLayout({ display: 0, view: "full", limit: 1 });
  assert.deepEqual([narrow.issues.length, narrow.more, narrow.passed], [1, 27, false]);
  assert.deepEqual(narrow.counts, first.counts);
  assert.equal(f.dumps.length, 4, "one fresh tree per call");
});

test("live layout caps details without changing the verdict for non-strict small targets", async () => {
  const children = Array.from({ length: 201 }, (_, i) =>
    raw(`button ${i}`, "Button", 0, { clickable: true, bounds: `[0,${i * 3}][100,${i * 3 + 2}]` }));
  reset([{ ...app(), children }]);
  const first = await liveLayout({});
  assert.match(first.hint, /limit=200/);
  for (const options of [{ view: "full" }, { limit: 200, strict_targets: true }]) {
    const result = await liveLayout(options);
    assert.deepEqual(result.counts, { tiny_target: 201 });
    assert.deepEqual([result.issues.length, result.more], [200, 1]);
    assert.equal(result.passed, !options.strict_targets);
    assert.match(result.hint, /capped at 200/);
    assert.doesNotMatch(result.hint, /rerun/);
  }
});

test("layout assigns identical labels and bounds by node identity in one tree before truncation", async () => {
  const button = y => raw("Same", "Button", y, { clickable: true, bounds: `[0,${y}][200,${y + 80}]` });
  const panel = { ...raw("NaN", "Column", 0, { key: "panel", bounds: "[0,0][400,800]" }),
    children: [button(0), button(100), button(100), button(200)] };
  reset([{ ...app(), children: [button(0), panel, button(200), button(300), button(300)] }]);
  const plain = await liveLayout({ text_checks: true });
  assert.deepEqual(plain.counts, { placeholder: 1, overlap: 4 });
  assert.equal(plain.passed, false);
  assert.equal("subtree" in plain, false);
  const options = { text_checks: true, selector: { key: "panel" } };
  const { subtree, issues, ...rest } = await liveLayout({ ...options, view: "full" });
  assert.deepEqual(subtree, { root: 2, counts: { inside: 2, crossing: 2, outside: 1 } });
  assert.deepEqual(issues.map(i => [i.subtree, i.inside]), [
    ["inside", undefined], ["crossing", "other"], ["inside", undefined], ["crossing", "element"], ["outside", undefined],
  ]);
  assert.deepEqual({ ...rest, issues: issues.map(({ subtree, inside, ...issue }) => issue) }, plain);
  const short = await liveLayout({ ...options, display: 0, limit: 1 });
  assert.deepEqual(short.subtree, subtree);
  assert.deepEqual(short.issues, issues.slice(0, 1));
  assert.deepEqual([short.more, short.passed, short.checked, short.counts], [4, false, plain.checked, plain.counts]);
  assert.equal(f.dumps.length, 3);
});

test("layout requires one visible root belonging to the checked bundle", async () => {
  const tree = app();
  tree.children.push(raw("Hidden", "Text", 0, { visible: false }), raw("Gone", "Text", 850),
    raw("Other", "Text", 0, { bundleName: "other.app" }), raw("Same"), raw("Same"));
  reset([tree]);
  for (const text of ["Hidden", "Gone", "Other", "Missing"])
    await assert.rejects(liveLayout({ selector: { text } }), { code: "UI_NOT_FOUND" });
  await assert.rejects(liveLayout({ selector: { text: "Same" } }), { code: "UI_AMBIGUOUS" });
  for (const selector of [{ bundle: "other.app" }, { regex: { bundle: "^other" } }])
    await assert.rejects(liveLayout({ selector }), { code: "CONFLICT" });
  await assert.rejects(liveLayout({ display: 0, selector: { text: "Other" } }), { code: "CONFLICT" });
  reset([app()]);
  const root = await liveLayout({ selector: { id: "action", state: "on_screen" } });
  assert.deepEqual(root.subtree, { root: 1, counts: { inside: 1, crossing: 0, outside: 0 } });
  assert.equal(root.passed, true, "tiny targets remain non-strict");
});

test("layout limits and root selectors are specific to ordinary live checks", async () => {
  reset([app()]);
  const limit = action => m.actionSchema(m.uiTool, action, [], true).properties.limit;
  assert.deepEqual([limit("layout").minimum, limit("layout").maximum, limit("tree").maximum], [1, 200, 2000]);
  assert.match(m.actionSchema(m.uiTool, "layout", [], true).properties.selector.description, /inside, crossing or outside/);
  for (const selector of [{}, { index: 0 }, { state: "present" }, { state: "covered" }, { bundle: "other.app" }])
    await assert.rejects(liveLayout({ selector, bundle: "example.application" }), { code: "INVALID_INPUT", message: /selector/ });
  await assert.rejects(liveLayout({ selector: { id: "action" }, bar_checks: true }), { code: "INVALID_INPUT", message: /bar_checks/ });
  for (const value of [0, 1.5, 201])
    await assert.rejects(liveLayout({ limit: value }), { code: "INVALID_INPUT", message: /limit/ });
  for (const options of [{ source_lines: true }, { test_id: "linked" }, { test_id: "saved", step: 0 },
    { project: work }, { project: work, forms: ["phone"] }]) {
    const args = { action: "layout", ...options };
    assert.deepEqual(m.requestView("ui", { ...args, view: "full" }).args, args);
    await assert.rejects(m.invokeTool("ui", { ...args, limit: 21 }, ctx.signal), { code: "INVALID_INPUT", message: /limit/ });
    await assert.rejects(m.invokeTool("ui", { ...args, selector: { key: "panel" } }, ctx.signal), { code: "INVALID_INPUT", message: /selector/ });
  }
  assert.deepEqual([f.dumps.length, f.screenQueries, f.contextReads], [0, 0, 0]);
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

test("fresh_start requires the project identity and waits for the correct app before taking a baseline", async () => {
  reset([app()]);
  const input = { action: "test_start", target: "test", fresh_start: true, plan: "1. Verify the home page" };
  assert.equal(m.uiTool.schema.safeParse(input).success, false);
  assert.equal(m.uiTool.schema.safeParse({ ...input, bundle: "example.application" }).success, false);
  const project = path.join(work, "restart");
  fs.mkdirSync(path.join(project, "AppScope"), { recursive: true });
  fs.mkdirSync(path.join(project, "entry/src/main"), { recursive: true });
  fs.writeFileSync(path.join(project, "AppScope/app.json5"), JSON.stringify({ app: { bundleName: "example.restarted" } }));
  fs.writeFileSync(path.join(project, "build-profile.json5"), JSON.stringify({ app: { products: [{ name: "default" }] }, modules: [{ name: "entry", srcPath: "./entry" }] }));
  fs.writeFileSync(path.join(project, "entry/src/main/module.json5"), JSON.stringify({ module: { name: "entry", type: "entry", abilities: [{ name: "Main" }] } }));
  await assert.rejects(m.uiTool.handler({ ...input, project, bundle: "example.application" }, ctx), { code: "INVALID_INPUT" });
  assert.equal(f.dumps.length, 0);
  await assert.rejects(m.uiTool.handler({ ...input, project }, ctx), { code: "UI_NOT_FOUND" });
  assert.ok(f.dumps.length > 0);
  assert.equal(f.shots.length, 0, "a different app cannot supply the startup baseline");
});

test("UI test inherits the selected display and window for steps and capture", async () => {
  reset([app()]);
  f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nSelected 2 7 123 1\nSeparate 0 8 42 1\nFocus window: 123" };
  f.scopedCommands = [];
  f.chosenTree = (dump) => dump?.includes("-w 123 -d 2")
    ? raw("Selected window", "Text", 0, { bundleName: "example.application", windowId: 123 })
    : raw("Wrong window", "Text", 0, { bundleName: "example.unrelated", windowId: 42 });
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  try {
    const { test_id } = await call({ action: "test_start", plan: "1. Selected window", window: 123, display: 2, bundle: "example.application" });
    const proof = await call({ action: "test_step", test_id, hidden: { text: "Wrong window" }, timeout_ms: 150 });
    assert.equal(proof.passed, true);
    assert.ok(f.dumps.every(dump => dump.includes("-d 2")));
    assert.equal(f.dumps.filter(dump => dump.includes("-w 123 -d 2")).length, 2, "only the selected window can supply the baseline and assertion");
    assert.equal(f.dumps.filter(dump => !dump.includes("-w ")).length, 2, "each read first checks the display for an overlaid permission prompt");
    // Only -w can see the selected window here. The display screenshot cannot prove it.
    await assert.rejects(call({ action: "review", test_id, requirement: "Selected window screenshot" }), { code: "EVIDENCE_MISSING" });
    assert.deepEqual(f.shots, []);
    assert.equal((await call({ action: "test_finish", test_id, preview: true })).projected_status, "inconclusive");
    await assert.rejects(call({ action: "review", test_id, window: 42, display: 0, requirement: "Different window" }), { code: "CONFLICT" });
    const mismatch = await call({ action: "test_step", test_id, window: 42, display: 0, hidden: { text: "Wrong window" }, timeout_ms: 150 });
    assert.equal(mismatch.passed, false, "an explicitly different window must still establish the app's identity");
    const selected = f.chosenTree;
    f.chosenTree = command => command.includes("-w 123") ? selected(command) : dialog("允许访问相机吗？", "仅本次允许", "example.application");
    const blocked = await call({ action: "test_step", test_id, hidden: { text: "Wrong window" }, timeout_ms: 150 });
    assert.equal(blocked.detail.error.code, "UI_PERMISSION_BLOCKED");
    assert.deepEqual(f.clicks, []);
  } finally { delete f.chosenTree; delete f.scopedCommands; }
});

test("a non-focused split-screen window keeps its own baseline, assertion and live review on the selected display", async t => {
  reset([]);
  t.after(() => { delete f.chosenTree; delete f.scopedCommands; });
  f.scopedCommands = [];
  f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nLeft 2 7 123 1 [0 0 200 800]\nRight 2 8 42 1 [200 0 200 800]\nFocus window: 42" };
  const left = raw("Selected", "Text", 0, { bundleName: "example.application", windowId: 123 });
  const right = raw("Other", "root", 0, { bundleName: "other.application", windowId: 42, focused: true, bounds: "[200,0][400,800]" });
  f.chosenTree = cmd => cmd.includes("-w 123") ? left : [right, left];
  const { test_id, baseline_screenshot } = await appTest("Selected", { window: 123, screenshots: "all" });
  assert.ok(baseline_screenshot);
  const step = await testUi({ action: "test_step", test_id, display: 2, visible: { text: "Selected" } });
  assert.equal(step.passed, true);
  assert.ok(step.after_screenshot);
  const request = { action: "review", test_id, requirement: "Selected window screenshot" };
  for (const [source, artifact] of [[0, baseline_screenshot], [step.step, step.after_screenshot], [undefined, undefined]]) {
    const view = await testUi({ ...request, step: source });
    assert.ok(view._image?.data);
    if (artifact) assert.equal(view.artifact_id, artifact);
    await testUi({ action: "review", test_id, review_id: view.review_id, outcome: "passed", reason: "Left pane legible" });
  }
  assert.equal((await testUi({ action: "test_finish", test_id })).status, "passed");
  assert.equal(f.shots.length, 3);
  assert.ok(f.scopedCommands.every(command => command.endsWith("-i 2")));
  assert.ok(f.dumps.every(command => command.includes("-d 2")));
  assert.equal(f.dumps.filter(command => command.includes("-w 123")).length, 6);
});

test("a changed window cannot contribute a baseline, step image or live review, even after another check passed", async t => {
  t.after(() => { delete f.chosenTree; });
  for (const phase of ["baseline", "before", "after", "review"]) {
    reset([]);
    f.windowReply = { code: 0, stderr: "", stdout: "WindowName DisplayId Pid WinId Type\nApp 0 7 123 1 [0 0 400 800]\nFocus window: 123" };
    const original = raw("Selected", "Text", 0, { bundleName: "example.application", windowId: 123 });
    const changed = raw("Selected", "Text", 0, { bundleName: "example.application", windowId: 123, bounds: "[0,100][200,140]" });
    const screenshots = phase === "baseline" || phase === "before" ? "all" : "issues";
    f.chosenTree = () => f.shots.length > Number(phase === "before") ? changed : original;
    const start = () => appTest("Selected", { window: 123, screenshots });
    if (phase === "baseline") {
      await assert.rejects(start(), { code: "EVIDENCE_MISSING" });
      assert.equal(f.shots.length, 1);
      continue;
    }
    const { test_id } = await start();
    const check = { action: "test_step", test_id, visible: { text: "Selected" } };
    if (phase === "review") {
      assert.equal((await testUi(check)).passed, true);
      const request = { action: "review", test_id, requirement: "Inspect the original window" };
      await assert.rejects(testUi(request), { code: "EVIDENCE_MISSING" });
      f.chosenTree = cmd => cmd.includes("-w 123") ? original : changed;
      await assert.rejects(testUi(request), { code: "EVIDENCE_MISSING" });
      assert.equal(f.shots.length, 1, "a known mismatch cannot trigger another screenshot");
      f.chosenTree = cmd => cmd.includes("-w 123") || f.shots.length === 1 ? original
        : [original, dialog("允许访问相机吗？", "仅本次允许", "example.application")];
      await assert.rejects(testUi(request), { code: "UI_PERMISSION_BLOCKED" });
      f.chosenTree = () => original;
      assert.equal((await testUi(check)).passed, true);
      const preview = await testUi({ action:"test_finish", test_id, preview:true });
      assert.equal(preview.projected_status, "inconclusive");
      assert.equal(preview.checklist_coverage.completed, 0);
      assert.deepEqual(preview.pending_reviews, []);
      assert.equal(preview.unconfirmed_steps.length, 3);
    } else {
      const step = await testUi({ ...check, op: "click", x: 50, y: 20, capture: true });
      assert.equal(step.passed, false);
      assert.equal(step.action_sent, phase === "after");
      assert.equal(step.detail.error.code, "EVIDENCE_MISSING");
      assert.equal(step.after_screenshot, undefined);
      assert.equal(f.shots.length, phase === "before" ? 2 : 1);
    }
    assert.equal((await testUi({ action: "test_finish", test_id })).status, phase === "review" ? "inconclusive" : "failed");
    assert.equal(f.inputs.length, phase === "after" ? 1 : 0);
  }
});

test("a failed post-click screenshot stops the test step without repeating the action or passing the session", async () => {
  reset([app()]);
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  const { test_id } = await call({ action: "test_start", plan: "1. Tap the action" });
  f.onTap = () => { f.badTransfer = true; };
  try {
    const result = await call({ action: "test_step", test_id, op: "click", x: 100, y: 420 });
    assert.equal(result.passed, false);
    assert.equal(result.detail.error.code, "SCREENSHOT_FAILED");
    assert.equal(result.detail.action_completed, true);
    assert.equal(f.taps, 1);
    assert.equal((await call({ action: "test_finish", test_id })).status, "failed");
  } finally { delete f.onTap; delete f.badTransfer; }
});

test("scoped steps reuse only a single owned window and never prove absence from the display", async t => {
  const bundle = "example.application";
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  const other = app();
  Object.assign(other.attributes, { bundleName: "system.scene", windowId: "scene" });
  const display = () => ({ attributes: {}, children: [app(), other] });
  reset([display()]);
  f.chosenTree = command => command.includes("-b " + bundle) ? app() : display();
  t.after(() => { delete f.chosenTree; });
  const { test_id } = await call({ action: "test_start", plan: "Tap", bundle, screenshots: "issues" });
  const step = assertion => call({ action: "test_step", test_id, op: "click", selector: { id: "action" }, ...assertion });
  const scoped = () => f.dumps.filter(cmd => cmd.includes("-b " + bundle)).length;
  const start = scoped();
  assert.equal((await step({ visible: { text: "taps:1" } })).passed, true);
  assert.equal(scoped(), start, "a second window with another owner cannot supply the matching control");
  assert.equal((await step({ hidden: { id: "missing" } })).passed, true);
  assert.equal(scoped(), start + 1, "absence requires a scoped dump");
  other.attributes.bundleName = bundle;
  assert.equal((await step({ visible: { text: "taps:3" } })).passed, true);
  assert.equal(scoped(), start + 3, "multiple app windows require scoped reads on both sides");
  await call({ action: "test_finish", test_id });
});

test("a scoped test step keeps the assertion observation and reports app log errors", async () => {
  reset([app()]);
  const call = args => m.uiTool.handler({ target: "test", ...args }, ctx);
  const bundle = "example.application";
  const { test_id } = await call({ action: "test_start", plan: "1. Check action", bundle });
  const before = f.dumps.length;
  f.logError = new Error("app log failed");
  f.logQueries = [];
  try {
    const proof = await call({ action: "test_step", test_id, visible: { id: "action" } });
    assert.equal(proof.passed, false);
    assert.equal(proof.detail.error.message, "app log failed");
    assert.equal(proof.detail.assertion.passed, true);
    assert.equal(f.dumps.length, before + 1);
    assert.deepEqual(f.logQueries.map(q => q.bundle), [bundle]);
    assert.equal((await call({ action: "test_finish", test_id })).status, "failed");
  } finally { delete f.logError; delete f.logQueries; }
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
  const before = f.dumps.length;
  const proof = await call({ action:"test_step", test_id, visible:{text:"Later third"}, limit:2 });
  assert.equal(f.dumps.length, before + 1, "the exported evidence must come from the assertion itself");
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

test("observe and screenshot report the attached pixels for offline crops independently of the tree and request", async () => {
  const { default: jpeg } = await import("jpeg-js");
  const original = f.jpeg;
  reset([raw("Screen", "Text", 0, { bounds: "[0,0][1280,640]" })]);
  f.screen = { width: 1280, height: 640 };
  f.jpeg = jpeg.encode({ width: 1080, height: 540, data: Buffer.alloc(1080 * 540 * 4, 240) }).data;
  f.png = m.encodePng(3, 2, Uint8Array.of(1, 2, 3, 4, 5, 6));
  try {
    const observed = await m.invokeTool("ui", { action: "observe", target: "test" }, ctx.signal);
    assert.match(observed.elements, /\[0,0,1280,640\]/);
    assert.deepEqual(observed.image_size, { width: 1080, height: 540 });
    assert.match(f.shots[0], /-w 1080 -h 540/);
    f.fileTransfer = true;
    const shot = await m.invokeTool("ui", { action: "screenshot", target: "test", format: "png", width: 240 }, ctx.signal);
    assert.deepEqual(shot.image_size, { width: 3, height: 2 });
    for (const [result, bytes] of [[observed, f.jpeg], [shot, f.png]]) {
      const { _image, ...receipt } = result;
      assert.ok(Buffer.from(_image.data, "base64").equals(bytes));
      assert.ok(!JSON.stringify(receipt).includes(_image.data));
      const artifact_id = receipt.screenshot ?? receipt.artifact_id;
      const read = args => m.invokeTool("job", { action: "read", artifact_id, ...args }, ctx.signal);
      const { width, height } = receipt.image_size;
      const crop = { x: width - 1, y: height - 1, width: 1, height: 1 };
      assert.equal((await read({ crop }))._image.length, 1);
      await assert.rejects(read({ crop: { ...crop, x: width } }), { code: "INVALID_INPUT", details: { width, height } });
      await assert.rejects(read({ crop, images: "originals" }), { code: "INVALID_INPUT" });
    }
    assert.deepEqual([f.shots.length, f.dumps.length, f.screenQueries], [2, 1, 2]);
  } finally { f.jpeg = original; delete f.png; delete f.screen; delete f.fileTransfer; }
});

test("inline screenshot verifies length, contents, dimensions and remote cleanup without recapture", async () => {
  reset([app()]);
  f.png = m.encodePng(2, 2, Uint8Array.of(1, 2, 3, 4));
  const payload = f.png.toString("base64");
  const read = () => m.grayShot("test", 2, 2, ctx.signal);
  try {
    assert.deepEqual((await read()).gray, Uint8Array.of(1, 2, 3, 4));
    assert.equal(f.shots.length, 1);
    assert.deepEqual(f.removed, []);
    await assert.rejects(m.grayShot("test", 1, 2, ctx.signal), { code: "SCREENSHOT_FAILED" });
    for (const output of [`SHOT_BYTES 1\n${payload}\nSHOT_DONE`, `SHOT_BYTES ${f.png.length}\n${payload}!\nSHOT_DONE`,
      `SHOT_BYTES ${f.png.length}\n${payload}`]) {
      f.shotOutput = output;
      const start = f.shots.length;
      await assert.rejects(read(), { code: "SCREENSHOT_FAILED" });
      assert.equal(f.shots.length, start + 1);
    }
    assert.equal(f.removed.length, 1, "only an unconfirmed removal needs explicit cleanup");
    delete f.shotOutput;
    f.preamble = "Error: permission denied\n";
    await assert.rejects(read(), { code: "SCREENSHOT_FAILED" });
  } finally { delete f.png; delete f.shotOutput; delete f.preamble; }
});

test("invalid visual inputs fail before querying the screen or capturing a baseline", async () => {
  reset([app()]);
  for (const args of [
    { project: work, name: "../page" },
    { project: work, name: "x".repeat(81) },
    { candidate_image: "screen.png" },
    { reference_image: "before.png", name: "page" },
    { reference_image: "before.png", candidate_image: "after.png", target: "test" },
  ]) {
    await assert.rejects(m.uiTool.handler({ action: "visual", ...args }, ctx), { code: "INVALID_INPUT" });
  }
  assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 0]);
});

test("visual baseline checks measure only the requested display once", async () => {
  reset([app()]);
  await assert.rejects(m.uiTool.handler({ action: "visual", project: work, name: "missing", require_baseline: true, display: 2 }, ctx),
    { code: "BASELINE_MISSING", message: /fixture-display-2/ });
  assert.deepEqual([f.metadataQueries, f.screenQueries, f.measuredDisplay], [1, 1, 2]);
});

test("gray screenshots require a valid transfer receipt and successful remote cleanup", async () => {
  reset([app()]);
  f.png = m.encodePng(2, 2, Uint8Array.of(1, 2, 3, 4));
  const read = () => m.grayShot("test", 2, 2, ctx.signal);
  f.fileTransfer = true;
  try {
    f.badTransfer = true;
    await assert.rejects(read(), { code: "SCREENSHOT_FAILED" });
    f.badTransfer = false;
    f.cleanupFailure = true;
    await assert.rejects(read(), { code: "DEVICE_CLEANUP_FAILED" });
    f.cleanupFailure = false;
    assert.deepEqual((await read()).gray, Uint8Array.of(1, 2, 3, 4));
    assert.equal(f.removed.length, 3);
  } finally { delete f.png; delete f.badTransfer; delete f.cleanupFailure; delete f.fileTransfer; }
});

test("failed and unfinished screenshot transfers preserve an existing destination", async () => {
  reset([app()]);
  const file = path.join(work, "existing.png"), bytes = "keep the original";
  fs.writeFileSync(file, bytes);
  f.brokenBytes = Buffer.from("partial");
  f.fileTransfer = true;
  try {
    for (const failure of [true, false]) {
      f.badTransfer = failure;
      await assert.rejects(m.screenshot("test", { format: "png", save_path: file }, ctx.signal), { code: "SCREENSHOT_FAILED" });
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    }
    assert.equal(f.removed.filter((name) => name.includes("deveco-shot")).length, 2);
    const png = m.encodePng(2, 2, Uint8Array.of(1, 2, 3, 4));
    png.writeUInt32BE(4, 16); // Changed IHDR with the original checksum.
    const jpeg = Buffer.from(f.jpeg);
    const start = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
    assert.ok(start > 0);
    jpeg.writeUInt16BE(0, start + 7); // A complete envelope cannot prove a valid width.
    for (const [format, invalid] of [["png", png], ["jpeg", jpeg]]) {
      f.brokenBytes = invalid;
      await assert.rejects(m.screenshot("test", { format, save_path: file }, ctx.signal), { code: "SCREENSHOT_FAILED" });
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    }
    assert.equal(f.shots.length, 4);
  } finally { delete f.badTransfer; delete f.fileTransfer; delete f.brokenBytes; fs.rmSync(file, { force: true }); }
});

test("ordinary UI selector resolves after unrelated agreements, and read-only observation never accepts", async () => {
  reset([dialog("地图服务的用户协议和隐私政策", "同意并继续", "map.vendor"), dialog("Camera permission: access to your camera", "Allow", "camera.vendor"), app()]);
  await m.uiTool.handler({ action: "tree", target: "test" }, ctx); assert.deepEqual(f.clicks, []);
  const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", selector: { id: "action" }, diff: false }, ctx);
  assert.deepEqual(f.clicks, [220, 220, 420]); assert.equal(result.agreements_accepted.length, 2); assert.equal(f.taps, 1);
});

test("legacy wait receipts include automatic setup even when the requested selector is missing", async () => {
  for (const setup of [false, true]) for (const found of [false, true]) {
    reset(setup ? [dialog("请阅读服务条款和隐私政策", "同意", "terms.vendor"), app()] : [app()]);
    const result = await m.uiTool.handler({ action: "act", target: "test",
      steps: [{ op: "wait", selector: { id: found ? "action" : "missing" }, timeout_ms: 100 }] }, ctx);
    assert.equal(result.passed, found);
    assert.deepEqual(f.clicks, setup ? [220] : []);
    assert.equal(result.action_sent, setup);
  }
  reset([dialog("请阅读服务条款和隐私政策", "同意", "terms.vendor"), app()]);
  await assert.rejects(m.uiTool.handler({ action: "act", target: "test", op: "click", selector: { id: "missing" } }, ctx),
    e => e.code === "UI_NOT_FOUND" && e.details.action_sent === true && e.details.agreements_accepted.length === 1);
  assert.deepEqual(f.clicks, [220]);
});

test("legacy wait receipts survive a late consent click and a failed observation", async () => {
  const selector = { id: "destination" };
  for (const phase of ["assert", "wait"]) for (const sent of [true, null, false]) {
    reset([dialog("请阅读服务条款和隐私政策", "同意", "terms.vendor")]);
    f.chosenTree = () => {
      if (f.dumps.length === 1) return app();
      if (sent === false || f.clicks.length) throw new Error("layout unavailable");
      return f.frames[0];
    };
    if (sent === null) f.inputReply = { code: 1, stdout: "", stderr: "lost receipt" };
    try {
      const steps = [{ op: "wait", ms: 0 }];
      if (phase === "wait") steps.push({ op: "wait", selector });
      const result = await m.uiTool.handler({ action: "act", target: "test", steps,
        ...(phase === "assert" && { assert: { visible: selector } }) }, ctx);
      assert.equal(result.passed, false);
      assert.ok(result.observation_error);
      assert.equal(f.inputs.length, sent === false ? 0 : 1);
      assert.deepEqual(f.clicks, sent === true ? [220] : []);
      assert.equal(result.action_sent, sent, phase);
    } finally { delete f.chosenTree; delete f.inputReply; }
  }
});

test("a short policy link can be reported as a possible prompt without authorizing a tap", async () => {
  const n = (text, i) => ({ text, i, type: i ? "Button" : "Text", parent: null, bundle: "sample", window: "1",
    rect: { x1: 0, x2: 100, y1: i * 40, y2: i * 40 + 35 } });
  const nodes = ["隐私说明", "不同意", "同意"].map(n);
  assert.equal(m.selectorEvidence(nodes, { key: "home" }).possible_prompt.kind, "agreement");
  assert.equal(m.selectorEvidence(nodes.slice(1), { key: "home" }).possible_prompt, undefined);
  assert.deepEqual((await m.acceptAgreements("test", ctx.signal, nodes)).accepted, []);
});

test("a selected denial is evidence of a permission screen, never permission to switch it", async () => {
  const nodes = ["相机权限", "允许", "不允许", "访问相机需要授权此权限"].map((text, i) => ({
    text, i, parent: null, type: i === 1 || i === 2 ? "Button" : "Text", bundle: "settings", window: "1",
    selected: i === 2, clickable: i === 1 || i === 2, rect: { x1: 0, x2: 110, y1: i * 40, y2: i * 40 + 35 }
  }));
  assert.equal(m.selectorEvidence(nodes.slice(0, 3), { key: "home" }).possible_prompt.kind, "permission");
  assert.deepEqual((await m.acceptAgreements("test", ctx.signal, nodes)).accepted, []);
  assert.throws(() => m.requireMatch([nodes[1], nodes[2]], {}), e => e.code === "UI_AMBIGUOUS" && !e.details.refinement);
  assert.throws(() => m.requireMatch([nodes[1], { ...nodes[1], type: "Text", clickable: false }], { text: "允许" }), e =>
    e.code === "UI_AMBIGUOUS" && e.details.refinement.clickable && e.details.action_sent === false);
});

test("manual setup leaves permission dialogs untouched before, between and after explicit actions", async () => {
  const permission = () => dialog("Camera permission: access to your camera", "Allow", "camera.vendor");
  const click = { op: "click", selector: { id: "action" } };
  const single = () => m.uiTool.handler({ action: "act", target: "test", ...click, manual_setup: true }, ctx);
  reset([permission(), app()]);
  await assert.rejects(single(), { code: "UI_NOT_FOUND" });
  assert.deepEqual(f.clicks, []);
  for (const mode of ["single", "batch", "flow"]) {
    reset([app()]);
    f.onTap = () => f.frames.unshift(permission());
    try {
      if (mode === "single") {
        assert.equal((await single()).agreements_accepted, undefined);
        assert.match(f.inputs[0], /uiInput click.*dumpLayout/, "reuse the observation without accepting the permission");
        assert.doesNotMatch(f.inputs[0], /sleep /);
      }
      if (mode === "batch") {
        const result = await m.uiTool.handler({ action: "act", target: "test", manual_setup: true,
          steps: [click, { ...click, timeout_ms: 100 }] }, ctx);
        assert.equal(result.passed, false);
        assert.equal(result.action_sent, true);
      }
      if (mode === "flow") {
        const id = "manual-test";
        await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
          start: { mode: "attach" }, steps: [{ id: "s1", action: "tap", selector: click.selector }],
          assert: { visible: click.selector, timeoutMs: 0 } });
        await assert.rejects(m.replayFlow(work, id, "test", {}, { manualSetup: true }, ctx.signal, () => {}), e =>
          e.code === "ASSERTION_FAILED" && e.details.evidence.possible_prompt.kind === "permission" &&
          !JSON.stringify(e.details.evidence).includes("Allow"));
      }
      assert.deepEqual(f.clicks, [420]);
    } finally { delete f.onTap; }
  }
  reset([app()]);
  await m.uiTool.handler({ action: "act", target: "test", ...click, diff: false, manual_setup: true }, ctx);
  assert.doesNotMatch(f.inputs[0], /dumpLayout/, "no post-observation requested");
  reset([permission(), app()]);
  await m.uiTool.handler({ action: "act", target: "test", ...click, diff: false }, ctx);
  assert.deepEqual(f.clicks, [220, 420], "manual setup must never change the next caller's defaults");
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
test("a percentage point replay reads display bounds once and uses the measured size", async () => {
  reset([app()]);
  const id = "point-replay";
  await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", point: { xPercent: 25, yPercent: 52.5 } }] });
  const result = await m.replayFlow(work, id, "test", {}, {}, ctx.signal, () => {});
  assert.equal(result.passed, true);
  assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 1]);
  assert.deepEqual(f.clicks, [420]);
});

test("flow resolution bounds the first read and never issues an action after a timeout", async () => {
  reset([app()]);
  const id = "bounded-read";
  await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", timeoutMs: 50, selector: { id: "action" } }] });
  f.dumpDelay = 1000;
  try {
    await assert.rejects(m.replayFlow(work, id, "test", {}, {}, ctx.signal, () => {}), (error) => {
      assert.equal(error.code, "FLOW_STEP_FAILED");
      assert.equal(error.details.cause.code, "TIMEOUT");
      return true;
    });
    assert.equal(f.dumps.length, 1);
    assert.equal(f.taps, 0);
  } finally { delete f.dumpDelay; }
});

test("a flow guard blocks the first action and a failed postcondition stops after one tap", async () => {
  const id = "guarded", current = { visible: { id: "action" }, timeoutMs: 0 };
  const missing = { visible: { id: "unprepared" }, timeoutMs: 0 };
  const step = { id: "tap", action: "tap", selector: { id: "action" }, timeoutMs: 0, expect: missing };
  const write = requires => m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, requires, steps: [step, { ...step, id: "next" }] });
  const play = () => m.replayFlow(work, id, "test", {}, {}, ctx.signal, () => {});
  reset([app()]);
  await write([missing]);
  await assert.rejects(play(), e => e.code === "FLOW_PRECONDITION_FAILED" && e.details.evidence.present === 0);
  assert.equal(f.taps, 0);
  await write([current]);
  await assert.rejects(play(), e => e.code === "FLOW_STEP_FAILED" && e.details.action_completed && e.details.failed_step === "tap");
  assert.equal(f.taps, 1);
});

test("failed assertions explain positional misses from the existing frame without another UI read", async () => {
  reset([app()]);
  const id = "position-miss";
  await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, steps: [], assert: { visible: { id: "action", index: 5 }, timeoutMs: 0 } });
  await assert.rejects(m.replayFlow(work, id, "test", {}, {}, ctx.signal, () => {}), e => {
    assert.equal(e.code, "ASSERTION_FAILED");
    assert.deepEqual(e.details.evidence, { present: 1, visible: 1, covered: 0, actionable: 1, requested_index: 5 });
    assert.equal(e.details.completed_steps, 0);
    return true;
  });
  assert.equal(f.dumps.length, 1);
  assert.equal(f.taps, 0);
});

test("flow selection only checks declared alternatives with repair enabled and promotes the matched one", async () => {
  reset([app()]);
  const id = "explicit-repair";
  const step = { id: "tap", action: "tap", timeoutMs: 0, selector: { id: "missing" }, alternates: [{ id: "action" }] };
  await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [step] });
  const play = (options) => m.replayFlow(work, id, "test", {}, options, ctx.signal, () => {});
  await assert.rejects(play({}), error => error.details.cause.code === "UI_NOT_FOUND" && error.details.cause.details.evidence.present === 0);
  assert.equal(f.dumps.length, 1);
  assert.equal(f.taps, 0);
  assert.equal((await play({ repair: true })).repaired, true);
  assert.equal(f.taps, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(work, ".arkpilot/flows", id + ".json"), "utf8"));
  assert.equal(saved.steps[0].selector.id, "action");
  assert.deepEqual(saved.steps[0].alternates, [step.selector]);
});

test("explicitly repaired waits and final checks share the same frame and persist only after all checks pass", async () => {
  reset([app()]);
  const id = "wait-repair", primary = { id: "renamed" }, replacement = { id: "action" };
  const flow = { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {},
    steps: [{ id: "wait", action: "waitVisible", timeoutMs: 0, selector: primary, alternates: [replacement] }],
    assert: { visible: { id: "done" }, timeoutMs: 0 } };
  const play = (repair) => m.replayFlow(work, id, "test", {}, { repair }, ctx.signal, () => {});
  await m.writeFlow(work, flow);
  await assert.rejects(play(false), e => e.details.cause.code === "ASSERTION_FAILED");
  await assert.rejects(play(true), { code: "ASSERTION_FAILED" });
  assert.deepEqual(m.readFlow(work, id), flow);
  flow.assert.alternates = [replacement];
  await m.writeFlow(work, flow);
  reset([app()]);
  const result = await play(true);
  assert.equal(result.repaired, true);
  assert.equal(f.dumps.length, 1);
  assert.equal(f.inputs.length, 0);
  const saved = m.readFlow(work, id);
  assert.deepEqual(saved.steps[0].selector, replacement);
  assert.deepEqual(saved.steps[0].alternates, [primary]);
  assert.deepEqual(saved.assert.visible, replacement);
  assert.deepEqual(saved.assert.alternates, [flow.assert.visible]);
  await assert.rejects(m.writeFlow(work, { ...flow, assert: { hidden: primary, alternates: [replacement] } }), /absence/);
});

test("a failed flow observation never starts a second device read for diagnostics", async () => {
  reset([app()]);
  const id = "unreadable";
  await m.writeFlow(work, { version: 2, id, name: id, app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }] });
  let attempts = 0;
  f.chosenTree = () => { attempts++; throw new Error("layout unavailable"); };
  try {
    await assert.rejects(m.replayFlow(work, id, "test", {}, {}, ctx.signal, () => {}), error => {
      assert.equal(error.code, "FLOW_STEP_FAILED");
      assert.match(error.details.cause.message, /layout unavailable/);
      return true;
    });
    assert.equal(attempts, 1);
    assert.equal(f.taps, 0);
  } finally { delete f.chosenTree; }
});

test("replay handles consent at startup and in final assertion without recording consent as user steps", async () => {
  reset([dialog("首次使用，请阅读用户协议与隐私政策", "接受", "welcome.vendor"), app()]);
  f.onTap = () => { f.frames.unshift(dialog("Please read our terms of service", "Agree", "terms.vendor")); };
  await m.writeFlow(work, { version: 2, id: "consent", name: "consent", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }], assert: { visible: { id: "action" } } });
  const result = await m.replayFlow(work, "consent", "test", {}, {}, ctx.signal, () => {});
  delete f.onTap;
  assert.equal(result.passed, true); assert.equal(result.steps, 1); assert.equal(result.agreements_accepted.length, 2);
  assert.deepEqual(f.clicks, [220, 420, 220]);
  assert.deepEqual([f.metadataQueries, f.screenQueries], [0, 0]);
});
test("a matching entry and destination proves only the final state and never resends the tap", async () => {
  for (const goal of [{ visible: { id: "action" } }, { hidden: { id: "absent" } }]) {
    reset([app()]);
    const result = await m.runBatch("test", [{ op: "click", selector: { id: "action" } }], { assert: goal }, ctx.signal);
    assert.equal(result.assert.passed, true);
    assert.equal(result.assert.already_satisfied, true);
    assert.match(result.hint, /does not prove a transition/);
    assert.deepEqual(f.clicks, [420]);
  }
});
test("a short final assertion never waits for a screen arriving past its own deadline", async () => {
  reset([app()]);
  const selector = { id: "action" };
  const result = await m.runBatch("test", [{ op: "wait", selector }], { assert: { hidden: selector, timeout_ms: 100 } }, ctx.signal);
  assert.equal(result.assert.passed, false);
  assert.equal(result.passed, false);
  assert.equal(f.dumps.length, 1, "no extra poll after the 100 ms budget");
});

test("a retained entry after navigation calls for a distinct visible goal without a second click", async () => {
  reset([app()]);
  const selector = { id: "action" };
  const result = await m.uiTool.handler({ target: "test", action: "act", manual_setup: true, steps: [{ op: "click", selector }],
    assert: { hidden: selector, timeout_ms: 200 } }, ctx);
  assert.equal(result.passed, false);
  assert.equal(result.action_sent, true);
  assert.match(result.hint, /remain in the tree.*unique visible.*Do not repeat input/);
  assert.deepEqual(f.clicks, [420]);
});

test("a fixed wait that cannot fit stops before the step and never sends a later gesture", async () => {
  reset([app()]);
  const result = await m.runBatch("test", [{ op: "wait", ms: 5000 }, { op: "click", x: 10, y: 10 }], { budgetMs: 2000 }, ctx.signal);
  assert.equal(result.passed, false);
  assert.equal(result.stopped_at, 0);
  assert.equal(result.error.code, "TIMEOUT");
  assert.deepEqual(result.steps, []);
  assert.deepEqual(f.inputs, []);
});

test("invalid action arguments accept no consent", async () => {
  reset([dialog("用户协议与隐私政策", "同意", "any.vendor")]);
  for (const args of [{}, { op: "key", key: "not-a-key" }, { op: "key", key: "Home", keys: ["Back"] },
    { steps: [{ op: "click", x: 10, y: 10 }, { op: "key", keys: ["ctrl", "not-a-key"] }] },
    { steps: [{ op: "wait", selector: { id: "action" }, ms: 10 }] },
    { steps: [{ op: "wait", timeout_ms: 300 }] }, { steps: [{ op: "click", x: 10, y: 10, ms: 1 }] },
    { op: "type", selector: { id: "action" }, text: "value" },
    { op: "click", selector: { id: "action" }, x: 10, y: 20 },
    { op: "drag", x: 10, y: 20, to: { id: "action" }, x2: 20, y2: 30 },
    { op: "click", steps: [{ op: "click", x: 1, y: 1 }] }, { op: "input", selector: { id: "action" } }, { op: "input", x: 10, text: "x" }, { steps: [{ op: "input", x: 10, text: "x" }] },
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
test("input stops before select-all if a setup page changes the focused control", async (t) => {
  const field = (key, focused) => raw("value", "TextInput", 400, { key, focused });
  reset([field("Field", false)]);
  f.onTap = () => { f.frames = [onboarding(), field("Other", true)]; };
  t.after(() => { delete f.onTap; });
  await assert.rejects(m.uiTool.handler({
    target: "test", action: "act", op: "input", selector: { key: "Field" }, text: "private", diff: false,
  }, ctx), { code: "UI_OBSERVATION_FAILED" });
  assert.deepEqual(f.clicks, [420, 220]);
  assert.equal(f.inputs.length, 2, "Only focus and setup were allowed");
});

test("batch and replay complete guides between actions without recording them as user steps", async () => {
  for (const mode of ["batch", "replay"]) {
    reset([app()]);
    f.onTap = () => f.frames.unshift(onboarding("请选择界面语言"));
    await m.writeFlow(work, { version: 2, id: "setup", name: "setup", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }], assert: { visible: { id: "action" } } });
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

test("legacy scroll receipts distinguish a visible target, a confirmed swipe and a missing receipt", async t => {
  const frame = text => ({ attributes: { type: "Scroll", key: "list", bounds: "[0,0][400,800]", scrollable: true, visible: true },
    children: [raw(text, "Text", 200)] });
  const find = { op: "scroll_find", selector: { key: "list" }, to: { text: "goal" } };
  const run = args => m.uiTool.handler({ action: "act", target: "test", manual_setup: true, ...args }, ctx);
  t.after(() => { delete f.swipes; delete f.inputReply; });
  for (const [next, code] of [[frame("last"), "UI_NOT_FOUND"], [{ ...app(), children: [frame("first"), frame("first")] }, "UI_AMBIGUOUS"]]) {
    reset([frame("first"), next]);
    f.swipes = [];
    await assert.rejects(run({ op: "scroll_start", selector: { xpath: '//Scroll[.//Text[@text="first"]]' }, diff: false }), e => {
      assert.equal(e.code, code);
      assert.equal(e.details.action_sent, true);
      assert.equal(e.details.gestures, 1);
      assert.match(e.hint, /Do not repeat.*stable key/);
      return true;
    });
    assert.equal(f.swipes.length, 1);
  }
  for (const batch of [false, true]) {
    const call = () => run(batch ? { steps: [find] } : { ...find, diff: false });
    for (const swipe of [false, true]) {
      reset(swipe ? [frame("first"), frame("goal")] : [frame("goal")]);
      f.swipes = [];
      const result = await call();
      assert.equal(f.swipes.length, Number(swipe));
      assert.equal(result.action_sent, swipe);
      if (!batch) {
        assert.equal(result.effect_verified, true);
        if (!swipe) assert.equal(result.note, undefined);
      }
    }
    for (const [tree, sent] of [[app(), false], [frame("first"), true], [frame("first"), null]]) {
      reset([tree]);
      if (sent === null) f.inputReply = { code: 1, stdout: "", stderr: "receipt lost" };
      if (batch) {
        const result = await call();
        assert.equal(result.passed, false);
        assert.equal(result.action_sent, sent);
      } else {
        await assert.rejects(call(), e => e.code === (sent === null ? "UI_ACTION_FAILED" : "UI_NOT_FOUND") && e.details.action_sent === sent);
      }
      assert.equal(f.inputs.length, sent === false ? 0 : 1);
      delete f.inputReply;
    }
  }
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
      await m.writeFlow(work, { version: 2, id: 'scroll', name: 'nested scroll', app: { bundleName: 'example.application', ability: 'EntryAbility', module: 'entry' }, start: { mode: 'attach' }, variables: {}, steps: [{ id: 'scroll', action: 'dircFling', selector: { key: 'nested' }, direction: 2 }], assert: { visible: { text: 'after' } } });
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


test("a missing batch target returns the observed controls without another device read", async () => {
  reset([app()]);
  const result = await m.runBatch("test", [{ op: "click", selector: { id: "missing" }, timeout_ms: 100 },
    { op: "click", selector: { id: "action" } }], {}, ctx.signal);
  assert.equal(result.error.code, "UI_NOT_FOUND");
  assert.equal(result.failed_step, 0);
  assert.equal(result.action_sent, false);
  assert.ok(result.visible.length);
  assert.equal(result.executed.length, 0);
  assert.equal(f.taps, 0);
  assert.equal(f.dumps.length, 1);
});

test("batch actions, wait, assertion and ordered queries share only the final action frame", async () => {
  reset([app()]);
  f.taps = 0;
  const selector = { id: "action" }, tap = { op: "click", selector };
  const args = { action: "act", target: "test", steps: [tap, tap, { op: "wait", selector }], assert: { visible: selector },
    selectors: [selector, { id: "missing" }, selector] };
  await assert.rejects(m.uiTool.handler({ ...args, selectors: [{ regex: { text: "[" } }] }, ctx), { code: "INVALID_INPUT" });
  assert.equal(f.taps, 0);
  f.onTap = () => { f.dumpDelay = 1000; f.frames = [app()]; };
  try {
    const result = await m.uiTool.handler(args, ctx);
    assert.equal(result.passed, true);
    assert.equal(f.taps, 2);
    assert.equal(f.dumps.length, 3);
    assert.equal(f.inputs.length, 2);
    assert.deepEqual(f.dumps.slice(1), f.inputs, "each click and its new frame share one shell call");
    assert.deepEqual(result.results.map(r => r.count), [1, 0, 1]);
    assert.deepEqual(result.results[0].matches, result.assert.matches);
    assert.equal(result.results[0].matches[0].text, "taps:2");
    assert.equal(Object.hasOwn(result, "nodes"), false);
  } finally { delete f.onTap; delete f.dumpDelay; }
});

test("batch observation failure retains executed actions without claiming an unchanged screen", async () => {
  for (const automatic of [true, false]) {
    fs.writeFileSync(process.env.DEVECO_CONFIG, JSON.stringify({ auto_accept_ui_agreements: automatic, auto_complete_ui_onboarding: automatic })); m.resetConfig();
    reset([app()]);
    f.onTap = () => { f.dumpFailure = true; };
    try {
      const result = await m.runBatch("test", [{ op: "click", selector: { id: "action" } }], {}, ctx.signal);
      assert.equal(result.passed, false);
      assert.equal(result.action_sent, true);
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

test("an unconfirmed input stops a batch without a second injection or a layout claim", async () => {
  try {
    for (const stdout of ["", "unsuccessful", "No Error followed by failure", "INPUT_REJECTED"]) {
      reset([app()]);
      f.inputReply = { stdout, stderr: "", code: 0 };
      const click = { op: "click", selector: { id: "action" } };
      const result = await m.runBatch("test", [click, click], {}, ctx.signal);
      assert.equal(result.error.code, "UI_ACTION_FAILED");
      assert.equal(result.action_sent, null);
      assert.equal(result.executed.length, 0);
      assert.equal(f.inputs.length, 1);
      assert.equal(f.dumps.length, 1);
      assert.equal(result.after, undefined);
      await assert.rejects(m.act("test", { action: "click", x: 1, y: 1 }, ctx.signal, true), { code: "UI_ACTION_FAILED" });
    }
  } finally { delete f.inputReply; }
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
    assert.match(f.inputs[0], /uiInput click.*INPUT_DONE.*sleep 0\.25.*dumpLayout/, "settle only after confirmed input");
    assert.equal(Object.hasOwn(diff, "nodes"), false);
    assert.equal(Object.hasOwn(diff, "final_tree"), false);
    delete f.dumpDelay;
    f.taps = 0;
    reset([app()]);
    f.onTap = () => { f.dumpDelay = 550; };
    f.chosenTree = () => f.dumps.length >= 4 ? app() : f.frames[0];
    const observed = await m.uiTool.handler({ ...click, verify_change: true, limit: 5 }, ctx);
    assert.equal(observed.changed, true);
    assert.match(observed.final_tree.tree, /taps:1/);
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
    const result = await m.uiTool.handler({ action: "act", target: "test", op: "click", window: 123, x: 60, y: 400, limit: 5 }, ctx);
    assert.equal(result.after.changed, false);
    assert.match(result.final_tree.tree, /taps:/);
    assert.doesNotMatch(result.final_tree.tree, /unrelated screen/);
    assert.equal(f.dumps.filter(command => /-w 123 -d 2\b/.test(command)).length, 2);
    assert.match(f.dumps.at(-1), /-w 123 -d 2\b/);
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
      assert.equal(error.details.action_sent, true);
      assert.match(error.details.observation_error.message, /fixture observation unavailable/);
      return true;
    });
    assert.equal(f.taps, 1);
  } finally {
    delete f.onTap; delete f.dumpFailure;
    fs.writeFileSync(process.env.DEVECO_CONFIG, "{}"); m.resetConfig();
  }
});

test("test evidence policies count actual shots and allow offline review without a second capture", async () => {
  for (const [screenshots, count] of [[undefined, 1], ["issues", 0], ["all", 5]]) {
    reset([app()]);
    const call = args => m.uiTool.handler(m.uiTool.schema.parse(args), ctx);
    const { test_id } = await call({ action: "test_start", plan: "Action is present", target: "test", screenshots });
    const check = { action: "test_step", test_id, visible: { id: "action" } };
    await call(check);
    const tap = await call({ action: "test_step", test_id, op: "click", x: 100, y: 420 });
    assert.equal(tap.passed, true);
    const result = await call(check);
    assert.equal(f.shots.length, count);
    const review = { action: "review", test_id, requirement: "Inspect after click", step: tap.step };
    if (screenshots === "issues") {
      await assert.rejects(call(review), { code: "EVIDENCE_MISSING" });
      const failed = await call({ ...check, visible: { id: "missing" }, timeout_ms: 100 });
      assert.equal(failed.passed, false);
      assert.ok(failed.after_screenshot);
      assert.equal(f.shots.length, 1);
      assert.equal((await call({ action: "test_finish", test_id })).status, "failed");
      continue;
    }
    if (!screenshots) await assert.rejects(call({ ...review, step: result.step }), { code: "EVIDENCE_MISSING" });
    const saved = await call(review);
    assert.equal(saved.artifact_id, tap.after_screenshot);
    assert.equal(saved.source, "saved");
    assert.equal(saved._image.data, f.jpeg.toString("base64"));
    assert.equal(f.shots.length, count);
    await call({ action: "review", test_id, review_id: saved.review_id, outcome: "insufficient", reason: "fixture" });
    assert.equal((await call({ action: "test_finish", test_id })).status, "inconclusive");
  }
});

test("batch checkpoints reuse action observations, return selected images once and stop on a capture failure", async () => {
  const call = args => m.uiTool.handler(m.uiTool.schema.parse({ target: "test", action: "act", ...args }), ctx);
  const wait = { op: "wait", selector: { id: "action" } }, steps = [wait, wait];
  const page = app();
  page.children[0].attributes.bounds = "[0,400][200,500]";
  reset([page]);
  for (const checkpoints of [[2], [0,0]]) await assert.rejects(call({ steps, checkpoints }), { code: "INVALID_INPUT" });
  assert.equal(f.dumps.length, 0);
  const checked = await call({ steps, checkpoints: [0,1], screenshots: "issues" });
  assert.equal(checked.passed, true);
  assert.equal(checked.frames.length, 2);
  assert.equal(checked.frames[0].layout.checked, 1);
  assert.equal(f.shots.length, 0);
  const final = await call({ steps, checkpoints: [0,1] });
  assert.equal(final.frames[0].artifact_id, undefined);
  assert.ok(final.frames[1].artifact_id);
  assert.equal(f.shots.length, 1);
  assert.equal(final._image.length, 1);
  const every = await call({ steps, checkpoints: [0,1], screenshots: "all" });
  assert.equal(every._image[0].mime, "image/png");
  assert.deepEqual(every.gallery.map(item => item.tile), [1,1]);
  assert.equal(f.shots.length, 3);
  const miss = await call({ steps, checkpoints: [1], screenshots: "issues", assert: { visible: { id: "missing" }, timeout_ms: 100 } });
  assert.equal(miss.passed, false);
  assert.ok(miss.frames[0].artifact_id);
  reset([app()]);
  const tiny = await call({ steps, checkpoints: [0], screenshots: "issues" });
  assert.equal(tiny.frames[0].layout.issues[0].rule, "tiny_target");
  assert.equal(f.shots.length, 1);
  reset([app()]);
  f.badTransfer = true;
  try {
    const tap = { op: "click", x: 100, y: 420 };
    const failed = await call({ steps: [tap,tap], checkpoints: [0] });
    assert.equal(failed.passed, false);
    assert.equal(failed.stopped_at, 1);
    assert.equal(failed.observation_error.code, "SCREENSHOT_FAILED");
    assert.equal(f.taps, 1);
    assert.equal(f.shots.length, 1);
  } finally { delete f.badTransfer; }
});

test("reviews of one saved image retain independent decisions in the HTML report", async () => {
  reset([app()]);
  const call = args => m.uiTool.handler(m.uiTool.schema.parse(args), ctx);
  const { test_id } = await call({ action: "test_start", target: "test", plan: "Check appearance" });
  const proof = await call({ action: "test_step", test_id, visible: { id: "action" }, capture: true });
  for (const outcome of ["passed", "failed"]) {
    const { review_id } = await call({ action: "review", test_id, step: proof.step, requirement: outcome });
    await assert.rejects(call({ action: "review", test_id, review_id, outcome }), { code: "INVALID_INPUT" });
    await call({ action: "review", test_id, review_id, outcome, reason: "Independent fixture decision" });
  }
  assert.equal(f.shots.length, 1);
  assert.equal((await call({ action: "test_finish", test_id })).status, "failed");
  const directory = path.join(work, "dual-review");
  await call({ action: "test_export", test_id, directory });
  const html = fs.readFileSync(path.join(directory, "report.html"), "utf8");
  assert.match(html, /#2 · review <strong class="badge pass">passed/);
  assert.match(html, /#3 · review <strong class="badge fail">failed/);
});

test("a missing action target fails the test even after a successful checklist assertion", async () => {
  reset([app()]);
  const call = args => m.uiTool.handler(m.uiTool.schema.parse(args), ctx);
  const { test_id } = await call({ action: "test_start", target: "test", plan: "Action available", screenshots: "issues" });
  assert.equal((await call({ action: "test_step", test_id, visible: { id: "action" } })).passed, true);
  const miss = await call({ action: "test_step", test_id, op: "click", selector: { id: "missing" } });
  assert.equal(miss.passed, false);
  assert.equal(miss.detail.error.code, "UI_NOT_FOUND");
  assert.equal(miss.detail.action_completed, false);
  assert.equal(f.taps, 0);
  assert.equal(f.shots.length, 1);
  assert.equal((await call({ action: "test_finish", test_id })).status, "failed");
});

const smartApp = () => {
  const tree = app();
  Object.assign(tree.attributes, { type: "root", focused: true });
  return tree;
};
const smartTap = { op: "click", selector: { id: "action" } };
const counted = n => ({ visible: { text: `taps:${n}`, text_match: "exact" } });
const taskCall = input => m.withResources(["device:test"], "ui", () =>
  m.uiTool.handler({ target: "test", action: "act", smart: "auto", ...input }, ctx));
const control = (session_id, session_op, extra) => m.uiTool.handler({ action: "session", session_id, session_op, ...extra }, ctx);

const testUi = args => m.invokeTool("ui", args, ctx.signal);
const startCounter = () => { reset([]); f.frames = [smartApp()]; };
const appTest = (plan, extra) => testUi({ action: "test_start", target: "test", bundle: "example.application", plan, ...extra });
const withFixtureDriver = (observe, run) => m.withAgentSession("test", async session => {
  session.driver = "Driver#1";
  session.socket = Object.assign(new EventEmitter(), {
    destroy() {},
    write(message) {
      const { api } = JSON.parse(message).params;
      observe(api);
      const result = api === "PointerMatrix.create" ? "PointerMatrix#1" : true;
      this.emit("data", Buffer.from(JSON.stringify({ result })));
    },
  });
  return run();
});

test("linked batch covers a real endpoint, saved layout and independent image review without more input", async t => {
  startCounter();
  f.onTap = () => { f.frames = [smartApp()]; };
  t.after(() => { delete f.onTap; });
  const { test_id } = await appTest("1. Counter 2\n2. First layout\n3. Last image");
  const act = { action: "act", smart: "auto", test_id, steps: [smartTap, smartTap], assert: counted(2),
    checkpoints: [0, 1], screenshots: "all" };
  for (const extra of [{}, { checklist_item: 4 }, { checklist_item: 1, assert: undefined },
    { checklist_item: 1, learn_flow: { project:work, id:"no-learning", navigation_only:true } },
    { checklist_item: 1, smart: undefined }, { checklist_item: 1, receipt: { passed: true } }])
    await assert.rejects(testUi({ ...act, ...extra }), { code: "INVALID_INPUT" });
  await assert.rejects(testUi({ ...act, checklist_item: 1, assert: { hidden: { bundle: "foreign.app", text: "other" } } }), { code: "CONFLICT" });
  assert.equal(f.taps, 0);
  const result = await withFixtureDriver(api => {
    if (api === "Driver.click") { f.taps++; f.onTap(); }
  }, () => testUi({ ...act, checklist_item: 1 }));
  assert.equal(result.test_status, "passed", JSON.stringify(result));
  assert.equal(result.test_step, 2);
  assert.deepEqual(result.test_frames, result.frames.map(({ step, artifact_id }) => ({ step, test_step: step + 1, artifact_id })));
  const reads = f.dumps.length;
  const preview = () => testUi({ action: "test_finish", test_id, preview: true });
  const before = await preview();
  assert.equal(before.status, "running");
  assert.equal(before.projected_status, "inconclusive");
  assert.equal(before.report_artifact, undefined);
  assert.deepEqual(before.test_frames, result.test_frames.map(frame => ({ ...frame, assertion_step: result.test_step, checklist_item: 1 })));
  assert.deepEqual(before.checklist_coverage.missing.map(item => item.checklist_item), [2, 3]);
  const layout = { action: "layout", test_id, step: result.test_frames[0].test_step, checklist_item: 2 };
  await assert.rejects(testUi({ ...layout, strict_targets: true }), { code: "INVALID_INPUT" });
  const recorded = await testUi(layout);
  assert.equal(recorded.passed, true, JSON.stringify(recorded));
  assert.deepEqual(recorded.counts, result.frames[0].layout.counts);
  const review = await testUi({ action: "review", test_id, step: result.test_step, checklist_item: 3, requirement: "Second count legible" });
  assert.equal(review.artifact_id, result.frames[1].artifact_id);
  assert.equal(review._image.data, f.jpeg.toString("base64"));
  const decision = { action: "review", test_id, review_id: review.review_id, outcome: "passed", reason: "The fixture text is legible." };
  for (const extra of [{ review_id: undefined }, { reason: " " }])
    await assert.rejects(testUi({ ...decision, ...extra }), { code: "INVALID_INPUT" });
  for (const extra of [{ step: 1 }, { checklist_item: 2 }])
    await assert.rejects(testUi({ ...decision, ...extra }), { code: "CONFLICT" });
  assert.equal((await preview()).pending_reviews[0].review_id, review.review_id);
  await testUi(decision);
  await assert.rejects(testUi(decision), { code: "NOT_FOUND" });
  assert.equal((await preview()).projected_status, "passed");
  const final = await testUi({ action: "test_finish", test_id });
  assert.equal(final.status, "passed");
  assert.deepEqual(final.checklist_coverage, { total: 3, completed: 3, missing: [] });
  assert.deepEqual([f.dumps.length, f.taps, f.shots.length], [reads, 2, 2]);
  await assert.rejects(testUi({ ...act, checklist_item: 1 }), { code: "CONFLICT" });
  assert.equal(f.taps, 2);
});

test("a test capture cannot pair the old assertion with a different screen or an intervening permission dialog", async t => {
  t.after(() => { delete f.chosenTree; delete f.onTap; });
  for (const mode of ["page","window","permission","ambiguous"]) {
    startCounter();
    const { test_id } = await appTest("View the updated counter");
    f.onTap = () => { f.frames = [smartApp()]; };
    f.chosenTree = () => {
      const tree = smartApp();
      if (mode === "ambiguous" && f.taps) tree.children.push(raw("taps:1", "Text", 500));
      if (!f.shots.length) return tree;
      if (mode === "permission") return dialog("Allow camera access?", "Allow once", "example.application");
      if (mode === "window") tree.attributes.windowId = "second";
      if (mode === "page") tree.children[0].attributes.text = "another page";
      return tree;
    };
    const result = await testUi({ action:"act", smart:"auto", test_id, steps:[smartTap], assert:counted(1) });
    try {
      assert.equal(result.passed, false, mode);
      assert.equal(result.action_sent, true);
      assert.equal(result.observation_error?.code, mode === "permission" ? "UI_PERMISSION_BLOCKED" : "EVIDENCE_MISSING");
      assert.equal(result.test_frames?.length, 0);
      assert.equal((await testUi({ action:"test_finish",test_id })).status, "inconclusive");
      assert.equal(f.taps, 1);
    } finally { if (result.session_id) await control(result.session_id, "stop"); }
    delete f.chosenTree;
  }
});

test("a checklist cannot dispatch the first tap when the destination appears while resolving its selector", async t => {
  startCounter();
  const { test_id } = await appTest("Verify the delayed result");
  let reads = 0;
  f.chosenTree = () => {
    const tree = smartApp();
    if (++reads === 1) tree.children[0].attributes.id = "loading";
    else tree.children.push(raw("Goal", "Text", 500));
    return tree;
  };
  t.after(() => { delete f.chosenTree; });
  const result = await testUi({ action:"act",smart:"auto",test_id,steps:[smartTap],assert:{ visible:{ text:"Goal" } } });
  try {
    assert.equal(result.action_sent, false);
    assert.equal(result.error?.details?.already_satisfied, true);
    assert.equal(f.taps, 0);
    assert.notEqual((await testUi({ action:"test_finish",test_id })).status, "passed");
  } finally { if (result.session_id) await control(result.session_id, "stop"); }
});

test("a checklist checks the existing foreground destination before a restart", async t => {
  startCounter();
  let launches = 0;
  f.onLaunch = () => { launches++; };
  t.after(() => { delete f.onLaunch; });
  const { test_id } = await appTest("Counter still zero");
  const id = "restart-existing";
  await m.writeFlow(work, { version:2, id, name:id, app:{ bundleName:"example.application", ability:"EntryAbility", module:"entry" },
    start:{ mode:"restart" }, variables:{}, steps:[{ id:"tap", action:"tap", selector:{ id:"action" } }], assert:counted(0) });
  const result = await m.invokeTool("ui_flow", { action:"replay",smart:"auto",project:work,id,test_id,wait:10000 },ctx.signal);
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "EVIDENCE_MISSING", JSON.stringify(result.error));
  assert.deepEqual([launches, f.taps], [0,0]);
});

test("linked replay validates the saved assertion and app, then records one execution and original screenshot", async t => {
  startCounter();
  f.onTap = () => { f.frames = [smartApp()]; };
  t.after(() => { delete f.onTap; });
  const { test_id } = await appTest("Counter becomes one");
  const flow = { version: 2, id: "test-counter", name: "test counter",
    app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }] };
  const replay = extra => m.invokeTool("ui_flow", { action: "replay", smart: "auto", project: work, id: flow.id, test_id,
    request_key: "linked-replay", wait: 10000, ...extra }, ctx.signal);
  await m.writeFlow(work, flow);
  await assert.rejects(replay(), { code: "INVALID_INPUT" });
  await m.writeFlow(work, { ...flow, assert: { hidden: { bundle: "another.app", id: "action" } } });
  await assert.rejects(replay(), { code: "CONFLICT" });
  await m.writeFlow(work, { ...flow, assert: counted(1) });
  await assert.rejects(replay({ target: "other" }), { code: "CONFLICT" });
  await assert.rejects(replay({ snapshot: true }), { code: "INVALID_INPUT" });
  assert.equal(f.taps, 0);
  const job = await replay();
  assert.equal(job.status, "succeeded", JSON.stringify(job));
  assert.equal(job.result.test_status, "passed");
  assert.equal(job.result.test_step, 1);
  assert.equal(job.result.test_id, test_id);
  assert.deepEqual(job.result.assertion, { passed: true });
  assert.ok(job.result.test_frames[0].artifact_id);
  assert.equal((await replay()).job_id, job.job_id);
  assert.equal((await testUi({ action: "test_finish", test_id })).status, "passed");
  assert.deepEqual([f.taps, f.shots.length], [1, 1]);
});

test("test controls stop at a prompt before, during and after input, even with legacy setup enabled", async t => {
  const prompt = dialog("允许访问相机吗？", "仅本次允许", "example.application");
  reset([prompt, smartApp()]);
  await assert.rejects(appTest("Tap the counter"), { code: "UI_PERMISSION_BLOCKED" });
  assert.deepEqual(f.inputs, []);
  startCounter();
  const { test_id } = await appTest("Tap the counter");
  const step = { action: "test_step", test_id, ...smartTap, ...counted(1) };
  f.chosenTree = command => command.includes("-b ") ? smartApp() : prompt;
  t.after(() => { delete f.chosenTree; delete f.onTap; });
  const blocked = await testUi(step);
  assert.equal(blocked.detail.error.code, "UI_PERMISSION_BLOCKED");
  assert.equal(blocked.action_sent, false);
  assert.equal((await testUi({ action: "test_step", test_id, hidden: { id: "absent" } })).passed, false);
  await assert.rejects(testUi({ action: "review", test_id, requirement: "Inspect counter" }), { code: "UI_PERMISSION_BLOCKED" });
  await assert.rejects(testUi({ action: "layout", test_id }), { code: "UI_PERMISSION_BLOCKED" });
  assert.deepEqual(f.inputs, []);
  delete f.chosenTree;
  f.onTap = () => { f.frames = [prompt, smartApp()]; };
  const after = await testUi(step);
  assert.equal(after.detail.error.code, "UI_PERMISSION_BLOCKED");
  assert.equal(after.action_sent, true);
  assert.equal(after.detail.action_completed, true);
  assert.deepEqual(f.clicks, [420]);
  assert.equal((await testUi({ action: "test_finish", test_id })).status, "failed");

  startCounter();
  const other = await appTest("Two clicks");
  const action = { action: "act", smart: "auto", test_id: other.test_id, steps: [smartTap, smartTap], assert: counted(2) };
  const result = await withFixtureDriver(api => {
    if (api === "Driver.click") { f.taps++; f.onTap(); }
  }, () => testUi(action));
  try {
    assert.equal(result.passed, false);
    assert.equal(result.error.code, "UI_PERMISSION_BLOCKED");
    assert.equal(result.action_sent, true);
    assert.equal(result.progress.completed, 1);
    assert.equal(f.taps, 1);
    assert.deepEqual(f.clicks, []);
  } finally { if (result.session_id) await control(result.session_id, "stop"); }
});

test("a wrong, replaced or expired review image cannot pass or be recaptured from a different screen", async () => {
  startCounter();
  const first = await appTest("Appearance"), second = await appTest("Appearance");
  const request = test_id => testUi({ action: "review", test_id, requirement: "Counter legible" });
  const a = await request(first.test_id), b = await request(second.test_id);
  const decision = { action: "review", test_id: first.test_id, review_id: a.review_id, outcome: "passed", reason: "The label is distinct" };
  await assert.rejects(testUi({ ...decision, test_id: second.test_id }), { code: "NOT_FOUND" });
  fs.writeFileSync((await m.lookupArtifact(a.artifact_id)).file, "changed");
  await assert.rejects(testUi(decision), { code: "EVIDENCE_MISSING" });
  await assert.rejects(testUi({ action: "review", test_id: first.test_id, requirement: "Verify again", step: a.step }), { code: "EVIDENCE_MISSING" });
  const incomplete = await testUi({ action: "test_finish", test_id: first.test_id });
  assert.equal(incomplete.status, "inconclusive");
  assert.equal(incomplete.checklist_coverage.completed, 0);
  const directory = path.join(work, "altered-review");
  const exported = await testUi({ action: "test_export", test_id: first.test_id, directory });
  assert.deepEqual(exported.missing_artifacts, [a.artifact_id]);
  assert.doesNotMatch(fs.readFileSync(path.join(directory, "report.html"), "utf8"), /src="data:image/);
  await testUi({ ...decision, test_id: second.test_id, review_id: b.review_id });
  const preview = { action: "test_finish", test_id: second.test_id, preview: true };
  assert.equal((await testUi(preview)).projected_status, "passed");
  fs.unlinkSync((await m.lookupArtifact(b.artifact_id)).file);
  assert.equal((await testUi(preview)).projected_status, "inconclusive");
  const final = await testUi({ action: "test_finish", test_id: second.test_id });
  assert.equal(final.status, "inconclusive");
  assert.equal(final.checklist_coverage.completed, 0);
  assert.equal(f.shots.length, 2);
});

test("linked checks cannot use a changed installation, an existing goal, or an absent historical image", async t => {
  t.after(() => { delete f.onTap; delete f.installation; });
  for (const mode of ["changed_before", "changed_after", "already_visible", "missing_image"]) {
    startCounter();
    delete f.installation;
    f.onTap = () => {
      f.frames = [smartApp()];
      if (mode === "changed_after") f.installation = "1:3";
    };
    const { test_id } = await appTest("Counter", { screenshots: "issues" });
    const act = { action: "act", smart: "auto", test_id, steps: [smartTap],
      assert: mode === "already_visible" ? { visible: { id: "action" } } : counted(1) };
    if (mode === "already_visible") {
      await assert.rejects(testUi(act), e => e.code === "EVIDENCE_MISSING" && e.details.already_satisfied && e.details.action_sent === false);
      assert.deepEqual(f.inputs, []);
    } else if (mode === "changed_before") {
      f.installation = "2:3";
      await assert.rejects(testUi(act), { code: "EVIDENCE_MISSING" });
      delete f.installation;
      await assert.rejects(testUi(act), { code: "EVIDENCE_MISSING" });
      assert.equal(f.taps, 0);
    } else {
      if (mode === "missing_image") {
        const page = smartApp();
        page.children[0].attributes.bounds = "[0,400][200,520]";
        f.onTap = () => { page.children[0].attributes.text = "taps:1"; f.frames = [page]; };
      }
      const result = await testUi(act);
      try {
        assert.equal(result.action_sent, true);
        if (mode === "missing_image") {
          assert.equal(result.test_status, "passed");
          assert.equal(f.shots.length, 0);
          await assert.rejects(testUi({ action: "review", test_id, step: result.test_step, requirement: "Original counter" }), { code: "EVIDENCE_MISSING" });
          assert.equal(f.shots.length, 0);
        } else {
          assert.equal(result.passed, false);
          assert.equal(result.test_status, "inconclusive");
          assert.equal(result.test_error.code, "EVIDENCE_MISSING");
        }
        assert.equal(f.taps, 1);
      } finally { if (result.session_id) await control(result.session_id, "stop"); }
    }
    assert.equal((await testUi({ action: "test_finish", test_id })).status, "inconclusive");
  }
});

test("live test layouts require owned content, retain failed checks and cannot infer a pass from zero nodes", async () => {
  for (const empty of [true, false]) {
    const tree = smartApp();
    if (empty) tree.children = [];
    else tree.children[0].attributes.bounds = "[450,900][580,940]";
    reset([tree]);
    const { test_id } = await appTest("Current layout");
    const layout = await testUi({ action: "layout", test_id });
    assert.equal(layout.test_status, empty ? "inconclusive" : "failed", JSON.stringify(layout));
    assert.equal((await testUi({ action: "test_finish", test_id })).status, layout.test_status);
  }
  startCounter();
  const { test_id } = await appTest("Current layout");
  assert.equal((await testUi({ action: "layout", test_id })).test_status, "passed");
  assert.equal((await testUi({ action: "test_finish", test_id })).status, "passed");
});

test("a visual review cannot cover a linked assertion failure, and a lost checkpoint never resends input", async t => {
  t.after(() => { delete f.onTap; delete f.badTransfer; });
  for (const lost of [false, true]) {
    startCounter();
    f.onTap = () => { f.frames = [smartApp()]; f.badTransfer = lost; };
    const { test_id } = await appTest("Counter must change");
    const action = { action: "act", smart: "auto", test_id, steps: [smartTap], assert: { ...counted(lost ? 1 : 8), timeout_ms: 300 } };
    const result = await testUi(action);
    try {
      assert.equal(result.passed, false);
      assert.equal(result.action_sent, true);
      const ask = { action: "review", test_id, step: result.test_step, requirement: "Inspect original counter" };
      if (lost) {
        assert.equal(result.observation_error.code, "SCREENSHOT_FAILED");
        await assert.rejects(testUi(ask), { code: "EVIDENCE_MISSING" });
      } else {
        const { review_id } = await testUi(ask);
        await testUi({ action: "review", test_id, review_id, outcome: "passed", reason: "Fixture counter visible" });
      }
      const finished = await testUi({ action: "test_finish", test_id });
      assert.equal(finished.status, lost ? "inconclusive" : "failed");
      assert.equal(finished.checklist_coverage.completed, 0);
      assert.deepEqual(f.clicks, [420]);
      assert.equal(f.shots.length, 1);
    } finally { if (result.session_id) await control(result.session_id, "stop"); }
  }
});

test("smart pinch and rotate check the selected window and both pointer paths before injection", async () => {
  const selector = { id: "action", bundle: "example.application" };
  const pinch = { op: "pinch", selector, touch: { scale: 2, radius: 16 } };
  const rotate = { op: "rotate", selector, touch: { degrees: 180, radius: 16 } };
  const background = smartApp(), other = smartApp();
  background.attributes.focused = false;
  Object.assign(other.attributes, { windowId: "second", bundleName: "other.application", bounds: "[200,0][400,800]" });
  other.children = [];
  const keyboard = { attributes: { windowId: "ime", bundleName: "example.inputmethod" },
    children: [raw("key", "Button", 0, { clickable: true, bounds: "[98,402][103,408]" })] };
  const moved = smartApp();
  moved.children[0].attributes.bounds = "[0,500][200,540]";
  const run = async (step, tree, change) => {
    reset([tree]);
    const calls = [];
    const result = await withFixtureDriver(api => {
      calls.push(api);
      if (api === "PointerMatrix.setPoint" && change) f.frames = [change];
    }, () => taskCall({ ...step, assert: { visible: selector } }));
    assert.deepEqual(f.inputs, []);
    return { result, injections: calls.filter(api => api === "Driver.injectMultiPointerAction").length };
  };
  for (const step of [pinch, rotate]) {
    const { result, injections } = await run(step, smartApp());
    assert.ok(result.passed && result.action_sent);
    assert.equal(injections, 1);
  }
  for (const [step, before, after, code] of [
    [pinch, [other, background], undefined, "UI_OCCLUDED"],
    [rotate, [smartApp(), keyboard], undefined, "UI_OCCLUDED"],
    [pinch, smartApp(), [other, background], "UI_OCCLUDED"],
    [rotate, smartApp(), moved, "UI_STALE_REF"],
    [rotate, smartApp(), dialog("允许访问相机吗？", "仅本次允许", selector.bundle), "UI_PERMISSION_BLOCKED"],
  ]) {
    const { result, injections } = await run(step, before, after);
    assert.equal(result.error?.code, code);
    assert.equal(result.action_sent, false);
    assert.equal(injections, 0);
  }
});

async function failedHide() {
  reset([]);
  f.frames = [smartApp()];
  f.onTap = () => { f.frames = [smartApp()]; };
  try {
    const failed = await taskCall({ ...smartTap, assert: { hidden: { id: "action", bundle: "example.application" }, timeout_ms: 100 } });
    assert.ok(!failed.passed && failed.owner === "paused" && failed.pending && failed.session_id);
    return failed.session_id;
  } finally { delete f.onTap; }
}

const sessionCheck = (session_id, args) => m.invokeTool("ui", { action: "assert", session_id, ...args }, ctx.signal);

test("independent session evidence preserves the failed assertion and checks the original foreground without input", async () => {
  const id = await failedHide(), bundle = "example.application";
  const check = args => sessionCheck(id, { timeout_ms: 300, ...args });
  try {
    const before = await control(id, "status");
    const dumps = f.dumps.length;
    await assert.rejects(check({ ...counted(1), target: "alias" }), { code: "CONFLICT" });
    for (const extra of [{ window: 1 }, { display: 0 }, { smart: "auto" }, { frame_id: id }, { manual_setup: true },
      { bundle: "" }, { bundle, visible: { id: "action", bundle: "other.app" } }])
      await assert.rejects(check({ ...counted(1), ...extra }), { code: "INVALID_INPUT" });
    assert.equal(f.dumps.length, dumps);
    f.onDump = claim => assert.equal(claim?.target, "test");
    const result = await check({ target: "test", bundle, ...counted(1) });
    assert.equal(result.passed, true);
    assert.equal(result.session_id, id);
    assert.equal(result.action_sent, false);
    assert.equal(result.effect_verified, undefined);
    assert.equal((await check({ hidden: { id: "missing", bundle } })).passed, true);
    assert.deepEqual(await control(id, "status"), before);
    await assert.rejects(control(id, "resume", { assert: counted(1) }), { code: "EFFECT_UNCERTAIN" });
    const other = smartApp(), original = smartApp();
    Object.assign(other.attributes, { bundleName: "other.app", windowId: "second" });
    original.attributes.focused = false;
    f.frames = [[other, original]];
    assert.equal((await check({ visible: { id: "action", bundle } })).passed, false);
    assert.equal((await check({ bundle, hidden: { id: "missing" } })).passed, false);
    f.frames = [dialog("允许访问相机吗？", "仅本次允许", bundle)];
    assert.ok((await check({ visible: { text: "仅本次允许" } })).passed);
    assert.deepEqual(f.clicks, [420]);
    assert.deepEqual(await control(id, "status"), before);
  } finally {
    delete f.onDump;
    await control(id, "stop");
  }
  await assert.rejects(check(counted(1)), { code: "NOT_FOUND" });
  assert.deepEqual(await m.activeControls(), []);
});

test("session tree and find inspect fresh controls without issuing references or changing pending work", async () => {
  const session_id = await failedHide(), bundle = "example.application";
  const query = args => m.invokeTool("ui", { session_id, ...args }, ctx.signal);
  const tree = { action: "tree", node: "action", interactive: false, bundle };
  const find = { action: "find", selector: { id: "action", bundle }, timeout_ms: 500 };
  const batch = { action: "find", selectors: [find.selector, counted(1).visible] };
  try {
    const before = await control(session_id, "status"), dumps = f.dumps.length;
    for (const args of [tree, find, batch]) {
      await assert.rejects(query({ ...args, target: "alias" }), { code: "CONFLICT" });
      for (const extra of [{ window: 1 }, { display: 0 }, { smart: "auto" }, { frame_id: session_id }, { manual_setup: true }])
        await assert.rejects(query({ ...args, ...extra }), { code: "INVALID_INPUT" });
    }
    for (const args of [{ ...tree, refs: true }, { ...tree, all_windows: true }, { ...batch, timeout_ms: 500 }, { ...batch, bundle: "other.app" }])
      await assert.rejects(query(args), { code: "INVALID_INPUT" });
    assert.equal(f.dumps.length, dumps);
    f.onDump = claim => assert.equal(claim?.target, "test");
    const view = await query({ ...tree, target: "test" }), one = await query(find), many = await query(batch);
    assert.equal(view.nodes, 1);
    assert.match(view.tree, /taps:1/);
    assert.equal(view.snapshot, undefined);
    assert.equal(one.matches[0].text, "taps:1");
    assert.deepEqual(many.results.map(row => row.count), [1, 1]);
    assert.equal(f.dumps.length, dumps + 3);
    for (const result of [view, one, many]) {
      assert.equal(result.session_id, session_id);
      assert.equal(result.action_sent, false);
      assert.equal(result.passed, undefined);
    }
    assert.deepEqual(await control(session_id, "status"), before);
    await control(session_id, "takeover");
    for (const args of [tree, find, batch]) await assert.rejects(query(args), { code: "RESOURCE_BUSY" });
    assert.equal(f.dumps.length, dumps + 3);
    assert.deepEqual(f.clicks, [420]);
  } finally {
    delete f.onDump;
    await control(session_id, "stop");
  }
  for (const args of [tree, find]) await assert.rejects(query(args), { code: "NOT_FOUND" });
});

for (const args of [
  { action: "assert", hidden: { id: "action", bundle: "example.application" } },
  { action: "find", selector: { type: "root" } },
  { action: "tree", interactive: false },
]) test(`session ${args.action} holds the device lock, respects cancellation and loses access after handoff`, async () => {
  const id = await failedHide();
  const read = (signal = ctx.signal) => m.invokeTool("ui", { session_id: id, ...args }, signal);
  try {
    f.frames[0].children = [];
    const resumed = await control(id, "resume");
    assert.equal(resumed.owner, "mcp");
    const result = await read();
    assert.equal(result.owner, "mcp");
    if (args.action === "assert") assert.ok(result.passed);
    else assert.equal(result.count ?? result.nodes, 1);
    f.dumpDelay = 3000;
    for (const handoff of [false, true]) {
      const started = Promise.withResolvers(), controller = new AbortController();
      f.onDump = started.resolve;
      const reading = read(controller.signal);
      await Promise.race([started.promise, reading]);
      await assert.rejects(read(AbortSignal.timeout(1500)),
        error => error.code === "RESOURCE_BUSY" && error.details?.resource === "device:test");
      const rejected = assert.rejects(reading, handoff ? { code: "UI_CONTROL_CHANGED" } : { name: "AbortError" });
      if (handoff) assert.equal((await control(id, "takeover")).owner, "user");
      else controller.abort();
      await rejected;
      assert.equal((await control(id, "status")).in_flight, false);
    }
    const dumps = f.dumps.length;
    await assert.rejects(read(), { code: "RESOURCE_BUSY" });
    await control(id, "release");
    await assert.rejects(read(), { code: "RESOURCE_BUSY" });
    assert.equal(f.dumps.length, dumps);
    assert.deepEqual(f.clicks, [420]);
  } finally {
    delete f.dumpDelay;
    delete f.onDump;
    await control(id, "stop");
  }
});

test("session assertions surface timeouts, read errors, cleanup failures and lost device identity", async () => {
  const id = await failedHide(), read = () => sessionCheck(id, { ...counted(1), timeout_ms: 100 });
  try {
    f.dumpDelay = 2000;
    await assert.rejects(read(), { code: "TIMEOUT" });
    delete f.dumpDelay;
    f.dumpFailure = true;
    await assert.rejects(read(), /fixture observation unavailable/);
    f.cleanupFailure = true;
    await assert.rejects(read(), e => e.code === "DEVICE_CLEANUP_FAILED" && /observation unavailable/.test(e.details.original.message));
    delete f.cleanupFailure;
    delete f.dumpFailure;
    const dumps = f.dumps.length;
    f.changedDevice = true;
    await assert.rejects(read(), { code: "UI_DEVICE_CHANGED" });
    delete f.changedDevice;
    await assert.rejects(read(), { code: "RESOURCE_BUSY" });
    assert.equal(f.dumps.length, dumps);
    assert.deepEqual(f.clicks, [420]);
  } finally {
    delete f.dumpDelay; delete f.dumpFailure; delete f.cleanupFailure; delete f.changedDevice;
    await control(id, "stop");
  }
});

test("smart input and waits require explicit task grants, without accepting new scopes, apps or a later task", async () => {
  const prompt = (body = "允许访问相机吗？", button = "仅本次允许") => dialog(body, button, "example.application");
  const grant = { source: "user", permission: "ohos.permission.CAMERA", bundle: "example.application",
    scope: "once", expires_at: Date.now() + 60000 };
  for (const [tree, fields] of [
    [prompt(), {}], [prompt(), { grant: { ...grant, bundle: "another.app" } }],
    [prompt(), { grant: { ...grant, expires_at: Date.now() - 1 } }],
    [prompt("允许访问相机和通讯录吗？"), { grant }], [prompt(undefined, "始终允许"), { grant }],
    [prompt(), { manual_setup: true }], [prompt(), { steps: [{ op: "wait", selector: { text: "仅本次允许" } }] }],
    [prompt(), { steps: [smartTap], assert: counted(1) }],
    [dialog("USB 连接方式", "传输文件", "com.huawei.hmos.usbdialog"), { grant }],
    [dialog("允许 USB 调试吗？", "确定", "com.ohos.sceneboard"), {}],
    [prompt(), { steps: [{ op: "wait", selector: { text: "仅本次允许" } }], grant }],
  ]) {
    reset([tree, smartApp()]);
    await assert.rejects(taskCall(fields.steps ? fields : { ...smartTap, ...fields }), { code: "UI_PERMISSION_BLOCKED" });
    assert.deepEqual(f.clicks, []);
    assert.equal(f.owned, false);
  }
  reset([prompt(), smartApp()]);
  f.onTap = () => { f.frames = [smartApp()]; };
  try {
    const result = await taskCall({ ...smartTap, assert: counted(1), grant });
    assert.ok(result.effect_verified);
    assert.deepEqual(f.clicks, [220, 420]);
    assert.equal(result.session_id, undefined);
    assert.equal(result.session_closed, true);
    assert.deepEqual(await m.activeControls(), []);
    reset([prompt()]);
    await assert.rejects(taskCall(smartTap), { code: "UI_PERMISSION_BLOCKED" });
    assert.deepEqual(f.clicks, []);
    assert.deepEqual(await m.activeControls(), []);
  } finally { delete f.onTap; }
});

test("lost input receipt and failed observation reconcile the independent count without duplicate dispatch", async () => {
  for (const loss of ["receipt", "observation"]) {
    reset([]);
    f.frames = [smartApp()];
    const plan = { ...smartTap, assert: counted(1) };
    f.onTap = () => {
      f.frames = [smartApp()];
      if (loss === "receipt") throw Error("transport closed");
      f.dumpFailure = true;
    };
    let id;
    try {
      const failed = await taskCall(plan);
      id = failed.session_id;
      assert.ok(id);
      assert.equal(failed.passed, false);
      assert.equal(failed.owner, "paused");
      assert.match(failed.hint, /resume.*complete original plan/);
      if (loss === "observation") {
        assert.ok(failed.observation_error);
        assert.equal(failed.stopped_at, 1);
      }
      delete f.dumpFailure;
      delete f.onTap;
      assert.equal(f.taps, 1);
      await assert.rejects(taskCall({ ...plan, session_id: id }), { code: "RESOURCE_BUSY" });
      f.changedDevice = true;
      await assert.rejects(control(id, "resume"), { code: "UI_DEVICE_CHANGED" });
      delete f.changedDevice;
      f.frames = [app()];
      f.frames[0].children[0].attributes.text = "taps:0";
      await assert.rejects(control(id, "resume", { assert: counted(0) }),
        error => error.code === "EFFECT_UNCERTAIN" && /original assertion.*cannot replace.*stop this session/.test(error.message));
      f.frames = [smartApp()];
      const resumed = await control(id, "resume");
      assert.equal(resumed.inputs_replayed, 0);
      assert.equal(resumed.pending.next, 1);
      await assert.rejects(taskCall({ ...plan, session_id: id, assert: counted(2) }), { code: "CONFLICT" });
      await assert.rejects(m.smartRun("test", { smart: "auto", session_id: id, assert: plan.assert,
        save_flow: { project: work, id: "partial" } }, [smartTap], ctx.signal, () => assert.fail("A partial path cannot be saved")),
      error => error.code === "CONFLICT" && /Omit save_flow/.test(error.hint));
      const result = await taskCall({ ...plan, session_id: id });
      assert.equal(result.effect_verified, true);
      assert.deepEqual(result.steps, []);
      assert.equal(f.taps, 1);
    } finally {
      delete f.changedDevice; delete f.dumpFailure; delete f.onTap;
      if (id) await control(id, "stop");
    }
    assert.deepEqual(await m.activeControls(), []);
    await assert.rejects(control(id, "status"), { code: "NOT_FOUND" });
  }
});

test("a cleanup failure retains the device claim and actionable session until release is proven", async () => {
  reset([]); f.frames = [smartApp()];
  f.releaseFailure = true;
  let id;
  try {
    await assert.rejects(taskCall(smartTap), e => {
      id = e.details?.session_id;
      assert.equal(e.details?.action_sent, true);
      assert.equal(e.details?.progress?.completed, 1);
      assert.equal(e.details?.effect_verified, false);
      assert.ok(!e.details?.controls && !e.details?.steps);
      return e.code === "DEVICE_CLEANUP_FAILED" && !!id && e.details.completed === true;
    });
    assert.equal((await m.activeControls()).length, 1);
    assert.equal(f.taps, 1);
    const dumps = f.dumps.length;
    await assert.rejects(sessionCheck(id, counted(1)), { code: "RESOURCE_BUSY" });
    assert.equal(f.dumps.length, dumps);
    await assert.rejects(taskCall(smartTap), { code: "RESOURCE_BUSY" });
    assert.equal(f.taps, 1);
  } finally {
    delete f.releaseFailure;
    if (id) await control(id, "stop");
  }
  assert.deepEqual(await m.activeControls(), []);
});

test("a lost release receipt can be confirmed without replaying a completed action", async () => {
  reset([]); f.frames = [smartApp()];
  f.lostRelease = "pending";
  let id;
  try {
    await assert.rejects(taskCall(smartTap), e => {
      id = e.details?.session_id;
      return e.code === "DEVICE_CLEANUP_FAILED" && !!id && e.details.completed === true;
    });
    assert.equal(f.owned, false);
    assert.equal(f.lostRelease, "absent");
    assert.equal((await control(id, "status")).phase, "closing");
    await assert.rejects(taskCall(smartTap), { code: "RESOURCE_BUSY" });
  } finally {
    if (id) await control(id, "stop");
    delete f.lostRelease;
  }
  assert.equal(f.taps, 1);
  assert.deepEqual(await m.activeControls(), []);
});

test("a lost ownership receipt preserves an addressable cleanup without sending a command", async () => {
  reset([smartApp()]);
  f.lostClaim = true;
  let id;
  try {
    await assert.rejects(taskCall(smartTap), e => {
      id = e.details?.session_id;
      return e.code === "DEVICE_CLEANUP_FAILED" && !!id && !!e.details.original;
    });
    assert.equal((await control(id, "status")).phase, "closing");
    await assert.rejects(taskCall(smartTap), { code: "RESOURCE_BUSY" });
    assert.equal(f.owned, true);
    assert.equal(f.taps, 0);
  } finally {
    delete f.lostClaim;
    if (id) await control(id, "stop");
  }
  assert.equal(f.owned, false);
  assert.deepEqual(await m.activeControls(), []);
});

test("dead owner recovery refuses a different phone, an unrecognised extension or an HDC port claimed by another transport", async () => {
  reset([]);
  const marker = "a".repeat(32);
  const port = { part: "agent", name: null, local: 53000, endpoint: "localabstract:uitest_socket" };
  f.owned = true;
  try {
    f.changedDevice = true;
    await assert.rejects(m.reconcileControl("test", marker, [port]), { code: "UI_DEVICE_CHANGED" });
    delete f.changedDevice;
    for (const line of ["other tcp:53000 localabstract:uitest_socket [Forward]",
      "test tcp:53000 localabstract:scrcpy_grpc_socket [Forward]", "test tcp:53000 localabstract:uitest_socket [Reverse]"]) {
      f.forwards = line;
      await assert.rejects(m.reconcileControl("test", marker, [port]), { code: "DEVICE_CLEANUP_FAILED" });
    }
    await assert.rejects(m.reconcileControl("test", marker, [{ part: "agent", name: "agent.so", local: null }]), { code: "INVALID_INPUT" });
    assert.equal(f.owned, true);
    assert.deepEqual(f.removed, []);
    assert.deepEqual(f.inputs, []);
    await m.reconcileControl("test", marker, []);
    assert.equal(f.owned, false);
  } finally {
    f.owned = false;
    delete f.forwards;
    delete f.changedDevice;
  }
});

test("authorization expiry during the transport check is still a zero-input failure", async () => {
  reset([dialog("允许访问相机吗？", "仅本次允许", "example.application"), smartApp()]);
  const grant = { source: "user", permission: "ohos.permission.CAMERA", bundle: "example.application",
    scope: "once", expires_at: Date.now() + 10000 };
  f.onVerify = () => { grant.expires_at = Date.now() - 1; };
  try {
    await assert.rejects(taskCall({ ...smartTap, grant }), { code: "UI_PERMISSION_BLOCKED" });
    assert.deepEqual(f.clicks, []);
    assert.deepEqual(await m.activeControls(), []);
  } finally { delete f.onVerify; }
});

test("a control already present before a lost dispatch is not independent evidence of success", async () => {
  reset([]); f.frames = [smartApp()];
  f.onTap = () => { throw Error("unconfirmed"); };
  const result = await taskCall(smartTap);
  try {
    assert.ok(result.session_id && result.pending);
    await assert.rejects(control(result.session_id, "resume", { assert: counted(0) }), { code: "EFFECT_UNCERTAIN" });
    assert.equal((await control(result.session_id, "status")).owner, "paused");
    assert.equal(f.taps, 1);
  } finally {
    delete f.onTap;
    await control(result.session_id, "stop");
  }
});

test("standalone smart replay follows an explicit second app while deployment stays in its own app", async () => {
  const bundle = "other.application", foreign = { id: "action", bundle };
  const flow = { version: 2, id: "switch", name: "switch",
    app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {},
    steps: [{ id: "open", action: "tap", selector: { id: "action" }, alternates: [foreign], expect: { visible: foreign } }],
    assert: { visible: { ...counted(1).visible, bundle } } };
  const play = (attach = false) => m.withResources(["device:test"], "job:flow_replay", () =>
    m.smartRun("test", { project: work, id: flow.id, smart: "auto", controlsOnly: true }, [], ctx.signal,
      () => m.replayFlow(work, flow.id, "test", {}, { attach }, ctx.signal, () => {})));
  await m.writeFlow(work, flow);
  reset([smartApp()]);
  await assert.rejects(play(true), { code: "CONFLICT" });
  assert.deepEqual(f.clicks, []);
  f.onTap = () => {
    const other = smartApp();
    other.attributes.bundleName = bundle;
    f.frames = [other];
  };
  try {
    const result = await play();
    assert.equal(result.effect_verified, true);
    assert.deepEqual(f.clicks, [420]);
    await m.writeFlow(work, { ...flow, steps: [{ id: "choose", action: "tap", selector: foreign }],
      assert: { visible: { ...counted(2).visible, bundle } } });
    assert.equal((await play()).effect_verified, true);
    assert.deepEqual(f.clicks, [420, 420]);
  } finally { delete f.onTap; }
});

test("smart replay scopes a container swipe to its app before resolving the final coordinates", async () => {
  const tree = { attributes: {}, children: [
    { attributes: { type: "root", windowId: "second", bundleName: "other.application", bounds: "[0,0][200,800]" },
      children: [raw("Foreign", "Scroll", 0, { bounds: "[10,100][190,700]", id: "list" })] },
    { attributes: { type: "root", windowId: "first", bundleName: "example.application", focused: true, bounds: "[200,0][400,800]" },
      children: [raw("First", "Scroll", 0, { bounds: "[210,100][390,700]", id: "list" })] },
  ] };
  const flow = { version: 2, id: "scrollscope", name: "scroll scope",
    app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {},
    steps: [{ id: "scroll", action: "dircFling", selector: { id: "list", index: 0 }, direction: 2 }] };
  await m.writeFlow(work, flow);
  reset([tree]);
  f.swipes = [];
  const result = await m.withResources(["device:test"], "job:flow_replay", () =>
    m.smartRun("test", { project: work, id: flow.id, smart: "auto", controlsOnly: true }, [], ctx.signal,
      () => m.replayFlow(work, flow.id, "test", {}, {}, ctx.signal, () => {})));
  assert.equal(result.passed, true);
  assert.equal(f.swipes.length, 1);
  assert.match(f.swipes[0], /swipe 300 580 300 220/);
});

test("smart waits and final checks with an explicit app require that app in the foreground, including on resume", async () => {
  const bundle = "example.application";
  const switched = (split) => {
    const other = smartApp(), original = smartApp();
    Object.assign(other.attributes, { bundleName: "other.app", windowId: "second" });
    if (!split) return other;
    Object.assign(original.attributes, { focused: false, bounds: "[0,0][200,800]" });
    other.attributes.bounds = "[200,0][400,800]";
    other.children[0].attributes.bounds = "[200,400][400,440]";
    return [other, original];
  };
  for (const split of [false, true]) {
    reset([]);
    f.frames = [smartApp()];
    f.onTap = () => { f.frames = [switched(split)]; };
    const goal = split ? { visible: { ...counted(1).visible, bundle } } : { hidden: { id: "action", bundle } };
    let result;
    try {
      result = await taskCall({ ...smartTap, assert: { ...goal, timeout_ms: 100 } });
      assert.equal(result.action_sent, true);
      assert.equal(result.assert.passed, false);
      assert.equal(result.effect_verified, false);
      assert.equal(result.passed, false);
      assert.equal(result.session_closed, undefined);
      const hits = m.select(await m.dumpTree("test", ctx.signal), goal.visible ?? goal.hidden);
      assert.equal(hits.length, split ? 1 : 0, "selector alone would pass without the foreground check");
      if (split) assert.ok(!hits[0].covered_by);
      await assert.rejects(control(result.session_id, "resume", { assert: goal }), { code: "EFFECT_UNCERTAIN" });
      assert.deepEqual(f.clicks, [420]);
    } finally {
      delete f.onTap;
      if (result?.session_id) await control(result.session_id, "stop");
    }
  }
  reset([switched(true)]);
  const wait = { op: "wait", selector: { id: "action", bundle }, timeout_ms: 100 };
  const blocked = await taskCall({ steps: [wait, { op: "key", key: "back" }] });
  try {
    assert.equal(blocked.failed_step, 0);
    assert.equal(blocked.action_sent, false);
    assert.deepEqual(f.inputs, []);
  } finally { if (blocked.session_id) await control(blocked.session_id, "stop"); }
  reset([]);
  f.frames = [smartApp()];
  f.onTap = () => { f.frames = [smartApp()]; };
  let same;
  try {
    same = await taskCall({ steps: [wait, smartTap], assert: { visible: { ...counted(1).visible, bundle }, timeout_ms: 200 } });
    assert.equal(same.effect_verified, true);
    assert.deepEqual(f.clicks, [420]);
  } finally {
    delete f.onTap;
    if (same?.session_id) await control(same.session_id, "stop");
  }
});

test("smart flow rejects a matching title or a missing control after another app takes focus", async () => {
  const flow = { version: 2, id: "ownership", name: "ownership",
    app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { id: "action" } }] };
  for (const check of [counted(1), { hidden: counted(0).visible }]) {
    await m.writeFlow(work, { ...flow, assert: { ...check, timeoutMs: 0 } });
    reset([smartApp()]);
    f.onTap = () => {
      const other = smartApp();
      other.attributes.bundleName = "other.application";
      f.frames = [other];
    };
    let session_id;
    try {
      await assert.rejects(m.withResources(["device:test"], "job:deploy", () =>
        m.smartRun("test", { project: work, id: flow.id, smart: "auto", controlsOnly: true }, [], ctx.signal,
          () => m.replayFlow(work, flow.id, "test", {}, { attach: true }, ctx.signal, () => {}))), e => {
        session_id = e.details?.session_id;
        return e.code === "ASSERTION_FAILED" && e.details?.action_sent === true && e.details?.progress.completed === 1;
      });
      assert.equal(f.taps, 1);
    } finally {
      delete f.onTap;
      if (session_id) await control(session_id, "stop");
    }
  }
});

test("smart replay refuses recorded permission coordinates, then preserves the original plan across edits and recovery", async () => {
  const flow = { version: 2, id: "smartreplay", name: "smartreplay",
    app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" },
    start: { mode: "attach" }, variables: {},
    steps: [{ id: "tap", action: "tap", point: { xPercent: 25, yPercent: 27.5 } }], assert: counted(1) };
  const play = extra => m.withResources(["device:test"], "job:flow_replay", () =>
    m.smartRun("test", { project: work, id: flow.id, smart: "auto", ...extra }, [], ctx.signal,
      () => m.replayFlow(work, flow.id, "test", {}, {}, ctx.signal, () => {})));
  await m.writeFlow(work, flow);
  reset([dialog("允许访问相机吗？", "仅本次允许", "example.application"), smartApp()]);
  await assert.rejects(play({ grant: { source: "user", permission: "ohos.permission.CAMERA", bundle: "example.application",
    scope: "once", expires_at: Date.now() + 60000 } }), e => e.details?.cause?.code === "UI_PERMISSION_BLOCKED");
  assert.deepEqual(f.clicks, []);
  reset([]); f.frames = [smartApp()];
  flow.steps = [{ id: "tap", action: "tap", selector: { id: "action" }, expect: counted(1) }];
  await m.writeFlow(work, flow);
  let session_id;
  f.onTap = () => { throw Error("lost dispatch receipt"); };
  try {
    await assert.rejects(play(), e => {
      session_id = e.details?.session_id;
      return !!session_id && e.code === "FLOW_STEP_FAILED";
    });
    f.frames = [smartApp()];
    f.frames[0].attributes.bundleName = "different.application";
    await assert.rejects(control(session_id, "resume"), { code: "EFFECT_UNCERTAIN" });
    assert.equal(f.taps, 1);
    f.frames = [smartApp()];
    await control(session_id, "resume");
    await m.writeFlow(work, { ...flow, name: "edited" });
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(play({ session_id }), { code: "CONFLICT" });
      await control(session_id, "resume");
    }
    await m.writeFlow(work, flow);
    assert.equal((await play({ session_id })).effect_verified, true);
    assert.equal(f.taps, 1);
  } finally {
    delete f.onTap;
    if (session_id) await control(session_id, "stop");
  }
});

test("smart takeover finds the first in-flight batch by its exact connection and stops queued input", async () => {
  reset([smartApp()]);
  await assert.rejects(control(undefined, "status", { target: "test" }), { code: "NOT_FOUND" });
  const running = taskCall({ steps: [{ op: "wait", ms: 3000 }, smartTap] });
  let state;
  try {
    for (let i = 0; i < 100 && !state?.executing; ++i) {
      await new Promise(resolve => setTimeout(resolve, 10));
      try { state = await control(undefined, "status", { target: "test" }); }
      catch (e) { if (e.code !== "NOT_FOUND") throw e; }
    }
    assert.equal(state?.executing?.stage, "not_sent");
    await assert.rejects(control(undefined, "status", { target: "other" }), { code: "NOT_FOUND" });
    assert.equal((await control(state.session_id, "takeover")).owner, "user");
    assert.equal((await running).passed, false);
    assert.equal((await control(state.session_id, "status")).in_flight, false);
    assert.deepEqual(f.clicks, []);
  } finally {
    if (state) await control(state.session_id, "stop");
    await running;
  }
  assert.deepEqual(await m.activeControls(), []);
});

test("smart drag without a transport receipt cannot hand over an unconfirmed touch", async () => {
  const tree = smartApp();
  tree.children.push(raw("end", "Button", 540, { id: "end", clickable: true }));
  reset([tree]);
  f.inputReply = { code: 1, stdout: "", stderr: "connection lost" };
  let id;
  try {
    const result = await taskCall({ op: "drag", selector: { id: "action" }, to: { id: "end" } });
    id = result.session_id;
    assert.equal(result.passed, false);
    assert.equal(result.touch_release, "unconfirmed");
    assert.equal(result.owner, "paused");
    const dumps = f.dumps.length;
    await assert.rejects(sessionCheck(id, counted(0)), { code: "UI_CONTROL_CHANGED" });
    assert.equal(f.dumps.length, dumps);
    await assert.rejects(control(id, "takeover"), { code: "EFFECT_UNCERTAIN" });
    await assert.rejects(control(id, "resume"), { code: "EFFECT_UNCERTAIN" });
    assert.equal(f.inputs.length, 1);
    const stopped = await control(id, "stop");
    id = undefined;
    assert.equal(stopped.touch_release, "unconfirmed");
  } finally {
    delete f.inputReply;
    if (id) await control(id, "stop");
  }
});

test("a second app or a broader request replacing an authorized prompt is never clicked", async () => {
  const grant = { source: "user", permission: "ohos.permission.CAMERA", bundle: "example.application",
    scope: "once", expires_at: Date.now() + 60000 };
  for (const changed of [dialog("允许访问相机吗？", "仅本次允许", "another.app"),
    dialog("允许访问相机和通讯录吗？", "仅本次允许", grant.bundle), smartApp()]) {
    reset([dialog("允许访问相机吗？", "仅本次允许", grant.bundle)]);
    f.onVerify = () => { f.frames = [changed]; };
    try {
      await assert.rejects(taskCall({ ...smartTap, grant }), { code: "UI_PERMISSION_BLOCKED" });
      assert.deepEqual(f.inputs, []);
      assert.equal(f.owned, false);
    } finally { delete f.onVerify; }
  }
});
