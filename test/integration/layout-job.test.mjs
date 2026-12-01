import { temporaryDirectory } from "../support/workspace.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-layout-");
process.env.DEVECO_STATE_DIR = work;
const fixture = globalThis.__devecoLayoutFixture = { instances: [{ name: "deveco_layout_foldable", running: true }], mutations: [], rejectFold: false };
const bundle = path.join(work, "deveco-layout-harness.mjs");
await build({ stdin: { contents: `export { uiTool } from ${JSON.stringify(path.join(root, "src/tools/core.ts"))}; export { layoutCheck, withOwnedEmulator } from ${JSON.stringify(path.join(root, "src/domains/layout.ts"))};`, resolveDir: root }, outfile: bundle,
  bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "error", plugins: [{ name: "sdk", setup(b) {
    b.onResolve({ filter: /(?:device|project|emulator|ui|jobs|flows)\.js$/ }, (a) => {
      if (/tools\/core\.ts$/.test(a.importer.replaceAll("\\", "/")) && /core\/jobs\.js$/.test(a.path)) return { path: "jobs", namespace: "fixture" };
      if (/tools\/core\.ts$/.test(a.importer.replaceAll("\\", "/")) && /device\.js$/.test(a.path)) return { path: "routing", namespace: "fixture" };
      if (/domains\/layout\.ts$/.test(a.importer.replaceAll("\\", "/"))) return { path: path.basename(a.path, ".js"), namespace: "fixture" };
    });
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ contents: {
      jobs: `export async function startJob(kind,input){globalThis.__devecoLayoutFixture.job={kind,input}; return {job_id:'owned',deduplicated:false}};export async function waitJob(){return {status:'running',job_id:'owned'}};`,
      routing: `export async function resolveTarget(){const e=new Error('Several devices connected');e.code='DEVICE_AMBIGUOUS';throw e};`,
      flows: `export async function replayFlow(){return {passed:false,steps:1,error:{code:"ASSERT_FAILED"}}};`,
      project: `export function inspectProject(root,product){globalThis.__devecoLayoutFixture.product=product;return {root,product,bundleName:'com.test.layout',modules:[{name:'entry',type:'entry',deviceTypes:['phone']}]}};export function mainAbility(){return {ability:'EntryAbility',module:'entry'}};export async function buildOutputs(_p,task){return task==='assembleHap'?[{path:'/fake.hap'}]:[]};`,
      emulator: `const f=()=>globalThis.__devecoLayoutFixture;export async function requireScopedStop(){if(f().unsupportedStop)throw Object.assign(new Error("no scoped stop"),{code:"CAPABILITY_UNAVAILABLE"})};export async function images(){return {images:[{downloaded:true,device_type:'foldable',os_version:'HarmonyOS 7.0.0(26)'}]}};export async function listEmulators(){return f().instances};
        export async function createEmulator(input){f().mutations.push(['create',input]);f().instances.push({name:input.name,running:false})};export async function startEmulator(name,options){f().mutations.push(['start',name,options]);f().instances.find(e=>e.name===name).running=true;return {target:'owned-target'}};
        export async function stopEmulator(name,signal){if(signal.aborted)throw new Error('cleanup signal aborted');f().mutations.push(['stop',name]);f().instances.find(e=>e.name===name).running=false};export async function deleteEmulator(name){f().mutations.push(['delete',name]);if(f().rejectDelete)throw new Error('delete blocked');f().instances=f().instances.filter(e=>e.name!==name)};
        export async function scenario(_name,s){if(f().rejectFold&&s.state==='close')throw new Error('unsupported fold')};`,
      device: `export async function install(){};export async function forceStop(){};export async function launch(){};export async function deviceInfo(){return {model:'fixture',screen:{width:1000,height:2000}}};export async function shell(){return {stdout:'VirtualPixelRatio: 3'}};`,
      ui: `export async function dumpTree(){return globalThis.__devecoLayoutFixture.nodes??[{i:0,parent:null,type:'Text',text:'app',bundle:'com.test.layout',rect:{x1:0,y1:0,x2:300,y2:100}}]};export async function acceptAgreements(_t,_s,nodes){return {nodes,accepted:[]}};export function select(){return []};export function center(){return {x:1,y:1}};export async function act(){};export function invalidate(){};export async function listWindows(){return globalThis.__devecoLayoutFixture.windows??[{type:1,visible:true,name:'app',bounds:[0,0,1000,2000]}]};export async function saveTree(){return {artifact_id:'fixture'}};export async function screenshot(){return undefined};`,
    }[a.path], loader: "js" }));
  } }] });
const m = await import(pathToFileURL(bundle).href);
after(() => { fs.rmSync(bundle, { force: true }); fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoLayoutFixture; });

test("forms routing bypasses unrelated target ambiguity while ordinary UI preserves it", async () => {
  const ctx = { signal: new AbortController().signal };
  const r = await m.uiTool.handler({ action: "layout", project: "/p", forms: ["foldable"] }, ctx);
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
  assert.deepEqual(fixture.instances, [{ name: "deveco_layout_foldable", running: true }]);
  assert.ok(fixture.mutations.every((entry) => (typeof entry[1] === "string" ? entry[1] : entry[1].name) !== "deveco_layout_foldable"));
  const created = fixture.mutations.find((e) => e[0] === "create")[1];
  assert.ok(created.instance_path.startsWith(work)); assert.equal(fs.existsSync(created.instance_path), false);
});

test('disposable targets require the installed image and clean after failed/cancelled work', async () => {
  const input = { owner: 'j_card_owned', purpose: 'card_0', device_type: 'foldable', os_version: 'HarmonyOS 7.0.0(26)' };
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
    assert.deepEqual(fixture.instances, [{ name: 'deveco_layout_foldable', running: true }]);
    assert.equal(fs.existsSync(path.join(work, 'emulators', input.owner)), false);
  }
  fixture.rejectDelete = true;
  count = fixture.mutations.length;
  await assert.rejects(m.withOwnedEmulator(input, new AbortController().signal, async () => { throw new Error('primary failure'); }), e =>
    e.code === 'EMULATOR_CLEANUP_FAILED' && e.details.original.message === 'primary failure' && e.details.cleanup.message === 'delete blocked');
  assert.equal(fixture.mutations.slice(count).filter((v) => v[0] === 'delete').length, 1);
  assert.equal(fs.existsSync(path.join(work, 'emulators', input.owner, input.purpose, '.owner')), true);
  fixture.rejectDelete = false;
  fixture.instances = [{ name: 'deveco_layout_foldable', running: true }];
});

test("a required navigation flow failure makes the whole layout check fail", async () => {
  fixture.rejectFold = false;
  const r = await m.layoutCheck({ project: "/p", forms: ["foldable"], then_flow: "required-path" }, new AbortController().signal, () => {}, "j_flow_failed");
  assert.equal(r.passed, false); assert.ok(r.failed.length > 0);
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
