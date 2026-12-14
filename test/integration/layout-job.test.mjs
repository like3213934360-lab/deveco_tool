import { temporaryDirectory } from "../support/workspace.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-layout-");
process.env.DEVECO_STATE_DIR = work;
const existing = { name: "deveco_layout_foldable", uuid: "ddfc32b1-685d-4eeb-ae80-4ec6991bef22",
  instancePath: path.join(work, "sdk", "deveco_layout_foldable"), running: true };
const owned = { owner: "j_card_owned", purpose: "card_0", device_type: "foldable", os_version: "HarmonyOS 7.0.0(26)" };
const fixture = globalThis.__devecoLayoutFixture = { instances: [{ ...existing }], mutations: [], rejectFold: false };
const bundle = path.join(work, "deveco-layout-harness.mjs");
const m = await importFixture(bundle, { stdin: { contents: `export { uiTool } from ${JSON.stringify(path.join(root, "src/tools/ui.ts"))}; export { layoutCheck, withOwnedEmulator } from ${JSON.stringify(path.join(root, "src/domains/layout.ts"))};`, resolveDir: root }, plugins: [{ name: "sdk", setup(b) {
    b.onResolve({ filter: /(?:device|project|emulator|ui|ui-media|jobs|flows)\.js$/ }, (a) => {
      if (/tools\/jobs\.ts$/.test(a.importer.replaceAll("\\", "/")) && /core\/jobs\.js$/.test(a.path)) return { path: "jobs", namespace: "fixture" };
      if (/tools\/ui\.ts$/.test(a.importer.replaceAll("\\", "/")) && /device\.js$/.test(a.path)) return { path: "routing", namespace: "fixture" };
      if (/domains\/layout\.ts$/.test(a.importer.replaceAll("\\", "/"))) return { path: path.basename(a.path, ".js").replace("ui-media", "ui"), namespace: "fixture" };
    });
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: {
      jobs: `export async function startJob(kind,input){globalThis.__devecoLayoutFixture.job={kind,input}; return {job_id:'owned',deduplicated:false}};export async function waitJob(){return {status:'running',job_id:'owned'}};`,
      routing: `export async function resolveTarget(){const e=new Error('Several devices connected');e.code='DEVICE_AMBIGUOUS';throw e};`,
      flows: `export { requireFlowVariables } from "./src/domains/flows.ts"; export function readFlow(){return {app:{bundleName:"com.test.layout",module:"entry",ability:"EntryAbility"},steps:[],variables:{},assert:{visible:{text:"app"}}}}; export async function replayFlow(){
        const state = globalThis.__devecoLayoutFixture;
        if (state.successfulReplays !== undefined) { state.successfulReplays++; return {passed:true} }
        return {passed:false,steps:1,error:{code:"ASSERT_FAILED"}}
      };`,
      project: `export function inspectProject(root,product){globalThis.__devecoLayoutFixture.product=product;return {root,product,bundleName:'com.test.layout',modules:[{name:'entry',type:'entry',deviceTypes:globalThis.__devecoLayoutFixture.supported??['phone']}]}};export function mainAbility(){return {ability:'EntryAbility',module:'entry'}};export async function buildOutputs(_p,task){return task==='assembleHap'?[{path:'/fake.hap'}]:[]};`,
      emulator: `import { randomUUID } from 'node:crypto';
        import path from 'node:path';
        const f = globalThis.__devecoLayoutFixture;
        const instance = name => f.instances.find(row => row.name === name);
        export async function requireDisposableEmulator(signal) {
          signal.throwIfAborted();
          if (f.unsupportedStop) throw Object.assign(new Error("missing disposable controls"), {code:"CAPABILITY_UNAVAILABLE"});
        }
        export async function images() {
          return {images:['foldable','phone','tablet'].map(device_type => ({downloaded:true,device_type,os_version:'HarmonyOS 7.0.0(26)'}))};
        }
        export async function listEmulators(signal, details, directory) {
          signal.throwIfAborted();
          if (!details || directory !== undefined) throw new Error("expected SDK default-directory details");
          if (f.failIdentity) throw new Error("details unavailable");
          return f.instances.map(row => ({...row, isRunning:String(row.running)}));
        }
        export async function createEmulator(input) {
          f.mutations.push(['create', input]);
          if (instance(input.name)) throw new Error("existing name");
          const instancePath = path.join(process.env.DEVECO_STATE_DIR, 'sdk', input.name);
          f.instances.push({name:input.name, uuid:randomUUID(), instancePath, deviceType:input.device_type, running:false});
          return {created:input.name};
        }
        export async function startEmulator(name, options, signal) {
          signal.throwIfAborted();
          f.mutations.push(['start', name, options]);
          instance(name).running = true;
          f.onStart?.(instance(name));
          return {started:name, target:'owned-target', boot_completed:true};
        }
        export async function stopEmulator(name, signal, directory) {
          signal.throwIfAborted();
          if (directory !== undefined) throw new Error("SDK stop only accepts a name");
          f.mutations.push(['stop', name]);
          instance(name).running = false;
          f.onStop?.(instance(name));
          return {stopped:name};
        }
        export async function deleteEmulator(name, signal, directory) {
          signal.throwIfAborted();
          if (directory !== undefined) throw new Error("expected SDK default-directory delete");
          f.mutations.push(['delete', name]);
          if (f.rejectDelete) throw new Error('delete blocked');
          if (!f.keepAfterDelete) f.instances = f.instances.filter(row => row.name !== name);
          return {deleted:name};
        }
        export async function scenario(name, s) {
          if (instance(name).deviceType !== 'foldable') throw new Error('fixed form folded');
          if (f.rejectFold && s.state === 'close') throw new Error('unsupported fold');
        }`,
      device: `export async function install(){};export async function forceStop(){};export async function launch(){};export async function deviceScreen(){
        const f = globalThis.__devecoLayoutFixture;
        if(f.pages) f.nodes = [{i:0,parent:null,type:"Text",text:f.pages.shift(),bundle:"com.test.layout",rect:{x1:0,y1:0,x2:300,y2:100}}];
        return f.sizes?.shift() ?? {density:3,screen:{width:1000,height:2000}}
      };`,
      ui: `export async function dumpTree(){return globalThis.__devecoLayoutFixture.nodes??[{i:0,parent:null,type:'Text',text:'app',bundle:'com.test.layout',rect:{x1:0,y1:0,x2:300,y2:100}}]};export async function acceptAgreements(_t,_s,nodes){return {nodes,accepted:[]}};export function select(nodes,selector){return nodes.filter(n=>n.text===selector.text)};export function center(){return {x:1,y:1}};export async function act(){};export function invalidate(){};export async function listWindows(){return globalThis.__devecoLayoutFixture.windows??[{type:1,visible:true,name:'app',bounds:[0,0,1000,2000]}]};export async function saveTree(){return {artifact_id:'fixture'}};export async function screenshot(){if(globalThis.__devecoLayoutFixture.noShot)throw new Error('no image');return {artifact_id:'shot'}};`,
    }[a.path], loader: "js", resolveDir: process.cwd() }));
  } }] });
after(() => { fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoLayoutFixture; });

test("forms routing bypasses unrelated target ambiguity while ordinary UI preserves it", async () => {
  const ctx = { signal: new AbortController().signal };
  const r = await m.uiTool.handler({ action: "layout", project: "/p", forms: ["foldable"], bar_checks: true }, ctx);
  assert.equal(fixture.job.input.bar_checks, true);
  assert.equal(r.job_id, "owned"); assert.equal(fixture.job.kind, "layout_check");
  await assert.rejects(m.uiTool.handler({ action: "tree" }, ctx), (e) => e.code === "DEVICE_AMBIGUOUS");
});

test("forms use only their owned instance and an unapplied fold cannot pass", async () => {
  fixture.rejectFold = true;
  fixture.nodes = [{ i: 0, parent: null, type: "Text", text: "app", bundle: "com.test.layout", window: "17", rect: { x1: 200, y1: 150, x2: 340, y2: 208 } }];
  fixture.windows = [
    { id: 2, type: 1, visible: true, name: "other", bounds: [0, 0, 70, 80] },
    { id: 17, type: 1, visible: true, name: "app", bounds: [100, 100, 300, 150] },
  ];
  let r;
  try {
    r = await m.layoutCheck({ project: "/p", forms: ["foldable"] }, new AbortController().signal, () => {}, "j_owned");
  } finally { delete fixture.nodes; delete fixture.windows; }
  assert.equal(r.forms[0].results[0].window, "300x150");
  assert.equal(r.passed, false); assert.deepEqual(r.failed, ["foldable/close"]); assert.equal(r.checked_states, 1);
  assert.deepEqual(fixture.instances, [existing]);
  assert.ok(fixture.mutations.every((entry) => (typeof entry[1] === "string" ? entry[1] : entry[1].name) !== "deveco_layout_foldable"));
  const created = fixture.mutations.find((e) => e[0] === "create")[1];
  assert.equal(created.instance_path, undefined);
  assert.equal(created.auto_accept_license, false);
  assert.deepEqual(fixture.mutations.find(e => e[0] === "start"), ["start", created.name, { boot_mode: "coldboot", window: false, auto_accept_license: false }]);
});

test('disposable targets require the installed image and clean after failed/cancelled work', async () => {
  const input = owned;
  let count = fixture.mutations.length;
  await assert.rejects(m.withOwnedEmulator({ ...input, os_version: 'unavailable' }, new AbortController().signal, async () => {}), { code: 'CAPABILITY_UNAVAILABLE' });
  assert.equal(fixture.mutations.length, count);
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    await assert.rejects(m.withOwnedEmulator(input, controller.signal, async ({ target }) => {
      assert.equal(target, 'owned-target');
      if (cancel) controller.abort(new Error('cancelled'));
      else throw new Error('application failed');
    }), cancel ? /cancelled/ : /application failed/);
    assert.deepEqual(fixture.instances, [existing]);
    assert.deepEqual(fixture.mutations.slice(-4).map(row => row[0]), ["create", "start", "stop", "delete"]);
  }
  fixture.rejectDelete = true;
  count = fixture.mutations.length;
  try {
    await assert.rejects(m.withOwnedEmulator(input, new AbortController().signal, async () => { throw new Error('primary failure'); }), e =>
      e.code === 'EMULATOR_CLEANUP_FAILED' && e.details.original.message === 'primary failure' && e.details.cleanup.message === 'delete blocked');
    assert.equal(fixture.mutations.slice(count).filter((v) => v[0] === 'delete').length, 1);
    assert.equal(fixture.instances.length, 2);
    assert.equal(fixture.instances[1].running, false);
  } finally { delete fixture.rejectDelete; fixture.instances = [{ ...existing }]; }
});

test("unknown emulator ownership stops the matrix and preserves the name and original cause", async () => {
  const before = fixture.mutations.length;
  fixture.failIdentity = true;
  try {
    await assert.rejects(m.layoutCheck({ project: "/p", forms: ["phone", "tablet"] }, new AbortController().signal, () => {}),
      e => e.code === "EMULATOR_CLEANUP_FAILED" && e.details.name === fixture.instances[1].name && e.details.cleanup.message === "details unavailable");
    assert.deepEqual(fixture.mutations.slice(before).map(row => row[0]), ["create"]);
  } finally { delete fixture.failIdentity; fixture.instances = [{ ...existing }]; }
});

test("a same-name replacement cannot be used, stopped or deleted by the matrix", async t => {
  for (const stage of ["after start", "during work", "path changed", "after stop"]) await t.test(stage, async () => {
    const before = fixture.mutations.length;
    const replace = row => { row.uuid = "b865ba2c-a505-405f-a98e-a25fb8f0732d"; };
    if (stage === "after start") fixture.onStart = replace;
    if (stage === "after stop") fixture.onStop = replace;
    let visited = false;
    try {
      await assert.rejects(m.withOwnedEmulator(owned, new AbortController().signal, async ({ name }) => {
        visited = true;
        const live = fixture.instances.find(row => row.name === name);
        if (stage === "during work") replace(live);
        if (stage === "path changed") live.instancePath += "-moved";
      }), e => e.code === "EMULATOR_CLEANUP_FAILED" && e.details.cleanup.code === "CONFLICT");
      assert.equal(visited, stage !== "after start");
      assert.deepEqual(fixture.mutations.slice(before).map(row => row[0]),
        stage === "after stop" ? ["create", "start", "stop"] : ["create", "start"]);
      assert.deepEqual(fixture.instances[0], existing);
      assert.equal(fixture.instances[1].running, stage !== "after stop");
    } finally { delete fixture.onStart; delete fixture.onStop; fixture.instances = [{ ...existing }]; }
  });
});

test("cleanup verifies the SDK listing after delete, without retrying a reported success", async () => {
  const before = fixture.mutations.length;
  fixture.keepAfterDelete = true;
  try {
    await assert.rejects(m.withOwnedEmulator(owned, new AbortController().signal, async () => {}),
      e => e.code === "EMULATOR_CLEANUP_FAILED" && e.details.cleanup.code === "EFFECT_UNCERTAIN");
    assert.deepEqual(fixture.mutations.slice(before).map(row => row[0]), ["create", "start", "stop", "delete"]);
    assert.equal(fixture.instances.length, 2);
  } finally { delete fixture.keepAfterDelete; fixture.instances = [{ ...existing }]; }
});

test("a required navigation flow failure makes the whole layout check fail", async () => {
  fixture.rejectFold = false;
  const before = fixture.mutations.length;
  await assert.rejects(m.layoutCheck({ project: "/p", forms: ["foldable"], then_flow: "required-path", flow_variables: { extra: "x" } },
    new AbortController().signal, () => {}, "j_invalid_inputs"), { code: "INVALID_INPUT" });
  assert.equal(fixture.mutations.length, before);
  const r = await m.layoutCheck({ project: "/p", forms: ["foldable"], then_flow: "required-path" }, new AbortController().signal, () => {}, "j_flow_failed");
  assert.equal(r.passed, false); assert.deepEqual(r.failed, ['foldable/open']); assert.equal(r.checked_states, 0); assert.equal(r.forms[0].results.length, 1);
  assert.ok(r.forms.flatMap((form) => form.results).some((row) => row.passed === false && row.flow?.passed === false));
});


test('forms preserve explicit target rules from tool entry through the job input',async()=>{
  const ctx={signal:new AbortController().signal};fixture.rejectFold=false;
  fixture.nodes=[{i:0,parent:null,type:'Button',text:'small',clickable:true,bundle:'com.test.layout',rect:{x1:100,y1:100,x2:160,y2:160}}];
  try{
    await m.uiTool.handler({action:'layout',project:'/p',product:'selected',forms:['foldable'],strict_targets:true,min_target_vp:40},ctx);
    assert.equal(fixture.job.input.strict_targets,true);assert.equal(fixture.job.input.min_target_vp,40);
    const result=await m.layoutCheck(fixture.job.input,ctx.signal,()=>{},'strict');assert.equal(result.passed,false);
    assert.equal(fixture.product,'selected');
    const count=fixture.mutations.length;
    for(const fields of [{bundle:'other'},{target:'other'}])await assert.rejects(m.uiTool.handler({action:'layout',project:'/p',forms:['foldable'],...fields},ctx),{code:'INVALID_INPUT'});
    fixture.unsupportedStop=true;await assert.rejects(m.withOwnedEmulator({owner:'unsupported',purpose:'x',device_type:'foldable',os_version:'HarmonyOS 7.0.0(26)'},ctx.signal,()=>{}),{code:'CAPABILITY_UNAVAILABLE'});
    assert.equal(fixture.mutations.length,count);
  }finally{delete fixture.nodes;delete fixture.unsupportedStop}
});

test("fixed-size forms compare measured vp windows and never fold or reuse an incompatible image", async () => {
  const ctx = { signal: new AbortController().signal };
  const input = { action: "layout", project: "/p", forms: ["phone", "tablet"] };
  assert.ok(m.uiTool.schema.safeParse(input).success);
  assert.ok(!m.uiTool.schema.safeParse({ ...input, forms: ["phone", "phone"] }).success);
  const unsupported = await m.layoutCheck(input, ctx.signal, () => {}, "j_phone");
  assert.equal(unsupported.passed, false);
  assert.match(unsupported.forms[1].skipped, /exclude tablet/);
  fixture.supported = ["phone", "tablet"];
  fixture.sizes = [{ screen: { width: 720, height: 1440 }, density: 2 }, { screen: { width: 1920, height: 1200 }, density: 2 }];
  fixture.nodes = [{ i: 0, parent: null, type: "Text", text: "app", bundle: "com.test.layout", rect: { x1: 10, y1: 20, x2: 900, y2: 100 } }];
  try {
    const r = await m.layoutCheck(input, ctx.signal, () => {}, "j_compare");
    assert.equal(r.checked_states, 2);
    assert.deepEqual(r.failed, ["phone/default"]);
    assert.deepEqual(r.comparison, { baseline: "phone/default", viewport_vp: { w: 360, h: 720 },
      changes: [{ sample: "tablet/default", viewport_vp: { w: 960, h: 600 }, issue_count_delta: { offscreen: -1 } }] });
    assert.ok(r.forms.every(f => f.results[0].tree && f.results[0].screenshot));
  } finally { delete fixture.supported; delete fixture.sizes; delete fixture.nodes; }
});

test("matrix retains the tree but fails when the screenshot did not complete", async () => {
  fixture.noShot = true;
  try {
    const r = await m.layoutCheck({ project: "/p", forms: ["phone"] }, new AbortController().signal, () => {}, "j_no_shot");
    assert.equal(r.passed, false);
    const result = r.forms[0].results[0];
    assert.equal(result.tree, "fixture");
    assert.equal(result.error.code, "EVIDENCE_MISSING");
    assert.equal(result.error.screenshot.message, "no image");
  } finally { delete fixture.noShot; }
});


test("folding rechecks the destination instead of silently comparing another page or repeating a mutation", async () => {
  fixture.rejectFold = false;
  fixture.pages = ["app", "different page"];
  fixture.successfulReplays = 0;
  try {
    const result = await m.layoutCheck({ project: "/p", forms: ["foldable"], then_flow: "navigate" },
      new AbortController().signal, () => {}, "j_changed_page");
    assert.equal(fixture.successfulReplays, 1);
    assert.equal(result.passed, false);
    assert.deepEqual(result.failed, ["foldable/close"]);
    assert.deepEqual(result.forms[0].results.map(row => row.assertion_passed), [true, false]);
    assert.equal(result.comparison, undefined);
  } finally { delete fixture.successfulReplays; delete fixture.nodes; delete fixture.pages; }
});
