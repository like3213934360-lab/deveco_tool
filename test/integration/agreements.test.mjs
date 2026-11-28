import { temporaryDirectory } from "../support/workspace.mjs";
// Actual tool, UI, batch and replay code; only device transport is simulated.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-consent-");
process.env.DEVECO_STATE_DIR = work;
process.env.DEVECO_CONFIG = path.join(work, "config.json");
fs.writeFileSync(process.env.DEVECO_CONFIG, "{}");
const f = globalThis.__devecoConsent = { frames: [], clicks: [], taps: 0 };
const raw = (text, type = "Text", y = 0, attrs = {}) => ({ attributes: { type, text, bounds: `[0,${y}][200,${y + 40}]`, visible: true, enabled: true, ...attrs } });
const dialog = (body, button, bundle) => ({ attributes: { bundleName: bundle, windowId: "dialog", bounds: "[0,0][400,800]" }, children: [raw(body), raw("不同意", "Button", 100), raw(button, "Button", 200)] });
const app = () => ({ attributes: { bundleName: "example.application", windowId: "app", bounds: "[0,0][400,800]" }, children: [raw(`taps:${f.taps}`, "Button", 400, { id: "action", clickable: true })] });
const reset = (frames) => { f.frames = frames; f.clicks = []; f.taps = 0; f.contextReads = 0; f.dumps = []; delete f.windowReply; m.invalidate("test"); };
const bundle = path.join(work, "deveco-consent-integration.mjs");
await build({ stdin: { contents: `export {uiTool} from ${JSON.stringify(path.join(root, "src/tools/core.ts"))};export * from ${JSON.stringify(path.join(root, "src/domains/ui.ts"))};export {runBatch} from ${JSON.stringify(path.join(root, "src/domains/uibatch.ts"))};export {replayFlow,writeFlow} from ${JSON.stringify(path.join(root, "src/domains/flows.ts"))};export {resetConfig} from ${JSON.stringify(path.join(root, "src/core/config.ts"))};export {closeDatabase} from ${JSON.stringify(path.join(root, "src/core/db.ts"))};`, resolveDir: root }, outfile: bundle, bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "error", plugins: [{ name: "transport", setup(b) {
  b.onResolve({ filter: /device\.js$/ }, (a) => /(?:domains\/(?:ui|flows)\.ts|tools\/core\.ts)$/.test(a.importer.replaceAll("\\", "/")) ? { path: "device", namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({ contents: `import fs from 'node:fs';const f=()=>globalThis.__devecoConsent;export async function resolveTarget(){return 'test'};export async function assertConnected(){};export async function forceStop(){};export async function launch(){};export async function deviceInfo(){return {screen:{width:400,height:800}}};
    export async function hdc(args){const local=args.at(-1);fs.writeFileSync(local,local.endsWith('.png')?f().png:JSON.stringify(f().frames[0]));return {stdout:'',stderr:'',code:0}};
    export async function shell(_target,args,signal){signal?.throwIfAborted();const command=args.join(' ');if(command.includes('WindowManagerService')){f().contextReads++;return f().windowReply??{code:0,stderr:'',stdout:'WindowName DisplayId Pid WinId Type\\nFixture 0 7 123 1\\nFocus window: 123'}};if(command.includes('dumpLayout')){if(f().dumpFailure)throw new Error('fixture observation unavailable');(f().dumps??=[]).push(command);return {stdout:'DumpLayout saved',stderr:'',code:0}};if(args[0]==='rm')return {stdout:'',stderr:'',code:0};if(f().scopedCommands&&/(snapshot_display|uiInput)/.test(command)){f().scopedCommands.push(command);f().onScopedCommand?.(command);return {stdout:'success',stderr:'',code:0}};if(command.includes('uiInput swipe')){f().swipes??=[];f().swipes.push(command);if(f().frames.length>1)f().frames.shift();return {stdout:'No Error',stderr:'',code:0}};const hit=/uiInput click (\\d+) (\\d+)/.exec(command);if(!hit)throw new Error('unexpected command '+command);f().clicks.push(Number(hit[2]));if(Number(hit[2])===220)f().frames.shift();else if(Number(hit[2])===420){f().taps++;f().onTap?.()};return {stdout:'No Error',stderr:'',code:0}};` }));
} }] });
const m = await import(pathToFileURL(bundle).href);
const ctx = { signal: new AbortController().signal };
after(async () => { await m.closeDatabase(); fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoConsent; });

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
    const found=await m.uiTool.handler({action:'find',target:'test',window:123,selector:{text:'Missing'},timeout_ms:10},ctx);
    assert.equal(found.count,0,name); assert.equal(found.ui_context.status,status,name);
    assert.equal(found.ui_context.requested_window_visible,false); assert.equal(f.contextReads,1);
    assert.match(found.hint,status==='lockscreen_visible'?/Unlock/:status==='desktop'?/desktop selectors remain valid/:/scope/);
    const absent=await m.uiTool.handler({action:'assert',target:'test',hidden:{text:'Missing'},timeout_ms:0},ctx);
    assert.equal(absent.passed,true); assert.equal(absent.ui_context.status,status);
    const visible=await m.uiTool.handler({action:'assert',target:'test',visible:{text:'Missing'},timeout_ms:0},ctx);
    assert.equal(visible.passed,false); assert.equal(visible.hint,absent.hint);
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
  m.writeFlow(work, { version: 2, id: "consent", name: "consent", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { node_id: "action" } }], assert: { visible: { node_id: "action" } } });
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
    m.writeFlow(work, { version: 2, id: "setup", name: "setup", app: { bundleName: "example.application", ability: "EntryAbility", module: "entry" }, start: { mode: "attach" }, variables: {}, steps: [{ id: "tap", action: "tap", selector: { node_id: "action" } }], assert: { visible: { node_id: "action" } } });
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
