import { temporaryDirectory } from "../support/workspace.mjs";
// System host state machine at the UI boundary; no SDK/device or application-specific product rules.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { importFixture } from "../support/bundle.mjs";
const root = process.cwd();
const state = temporaryDirectory("deveco-form-job-");
const file = path.join(state, 'forms.mjs');
process.env.DEVECO_STATE_DIR = state;
process.env.DEVECO_COORDINATION_DIR = path.join(state, 'coordination');
const f = globalThis.__forms = {};
const bundle = 'com.example.cards', rect = { x1: 0, y1: 0, x2: 1000, y2: 1800 };
function nodes() {
  const out = [];
  const add = (key, text = '', parent = null, bounds = rect) => {
    const i = out.length; out.push({ i, parent, key, text, type: 'Column', rect: bounds, visible: true, clickable: true }); return i;
  };
  if (f.view === 'desktop') {
    const pager = add('GridSwiper_Stack_Swiper');
    for (let page = f.page; page < Math.min(f.page + f.visiblePages, f.pages); page++) {
      const grid = add(`SwiperPage_Grid_WorkSpace_${page}`, '', pager, f.insetGrid ?? rect);
      if (page === 0) for (const { key, image } of f.icons) {
        const icon = add(key, '', grid);
        add(image, '', icon);
      }
      for (const card of f.cards.filter((v) => v.page === page)) {
        const parent = add(`SwiperPage_FormItem_${card.bundle}_${card.id}`, '', grid);
        add(`FormItem_${card.bundle}_${card.id}`, 'Visible content', parent);
      }
    }
  } else if (f.view === 'app-menu') add('AppMenu_HorizontalMenuItem_fixedMenu0', '卡片');
  else if (f.view === 'center') {
    add(f.centerRoot); add('FormCenterSwiper');
    const parent = add(`SwiperItemView_Column_${f.preview}`);
    add(`FormCenterFormItem_Stack_${bundle}_${f.preview}`, `Preview ${f.preview}`, parent);
    add('SwiperLayout_AddToDesktopButton');
  } else if (f.view === 'form-menu') add('FormMenu_HorizontalMenuItem_sec2', '移除');
  else if (f.view === 'confirm') add('advanced_dialog_button_1', '移除');
  else add('UnknownHost');
  f.nodes = out; return out;
}
function reset(extra = {}) {
  Object.assign(f, { view: 'desktop', centerRoot: 'FormManagerView_Stack', page: 0, pages: 5, visiblePages: 1, pageStep: 1, insetGrid: undefined, preview: 0, previews: 2,
    icons: [{ key: `Container_AppIcon_Image_${bundle}EntryAbilityphone0_undefined_0`, image: `AppIcon_Image_${bundle}EntryAbilityphone0_undefined_0` }],
    cards: [{ bundle, id: '9223372036854775800', page: 4 }], calls: [], failAdd: false, abortAdd: false, failRemove: false, failInspect: false, storedDump: '----FormMgr----', controller: new AbortController(), ...extra });
  f.tree = nodes;
  f.readStorage = () => f.storedDump;
  f.act = async (action, signal) => {
    signal.throwIfAborted(); f.calls.push(action);
    if (action.action === 'key') f.view = 'desktop';
    else if (action.action === 'swipe') {
      const delta = action.x > action.x2 ? 1 : -1;
      if (f.view === 'desktop') f.page = Math.max(0, Math.min(Math.floor((f.pages - 1) / f.visiblePages) * f.visiblePages, f.page + delta * f.pageStep));
      if (f.view === 'center' && !extra.stalled) f.preview = Math.max(0, Math.min(f.previews - 1, f.preview + delta));
    } else if (action.action === 'long_click') {
      if (f.page === 0) f.view = 'app-menu';
      else { f.view = 'form-menu'; f.removing = f.cards.find((v) => v.page === f.page)?.id; }
    } else if (f.view === 'app-menu') f.view = 'center';
    else if (f.view === 'center') {
      if (f.failAdd) throw new Error('add rejected');
      f.cards.push({ bundle, id: '9223372036854775801', page: 3 }); f.view = 'desktop';
      if (f.abortAdd) f.controller.abort(new Error('cancelled'));
    } else if (f.view === 'form-menu') { if (f.failRemove) throw new Error('remove rejected'); f.view = 'confirm'; }
    else if (f.view === 'confirm') { f.cards = f.cards.filter((v) => v.id !== f.removing); f.view = 'desktop'; }
    signal.throwIfAborted(); return {};
  };
  return f.controller.signal;
}
const m = await importFixture(file, {stdin:{contents:`export * from './src/domains/forms.ts';export {uiTool} from './src/tools/ui.ts';export {startJob,waitJob,jobStatus,cancelJob} from './src/core/jobs.ts';export {closeDatabase} from './src/core/db.ts';export {closeCoordination} from './src/core/coordination.ts';import './src/jobs.ts';`,resolveDir:root},plugins:[{name:'host',setup(b){
  b.onResolve({filter:/device\.js$/},a=>a.importer.replaceAll('\\','/').endsWith('/core/operations.ts')?{path:'routing',namespace:'host'}:undefined);
  b.onResolve({filter:/^(?:\.\/ui\.js|\.\/device\.js|\.\/entries\.js|node:timers\/promises)$/},a=>a.importer.replaceAll('\\', '/').endsWith('/domains/forms.ts')?{path:a.path,namespace:'host'}:undefined);
  b.onLoad({filter:/.*/,namespace:'host'},a=>({resolveDir:root,contents:a.path==='routing'?`export const resolveTarget=async(t)=>t;`:a.path==='./ui.js'?`export {select,subtree,center} from ${JSON.stringify(path.join(root,'src/domains/ui.ts'))};export const invalidate=()=>{};export const dumpTree=async()=>globalThis.__forms.tree();export const act=async(t,a,s)=>globalThis.__forms.act(a,s);`:a.path==='./device.js'?`export const hilog=async()=>{if(globalThis.__forms.failInspect)throw new Error('log unavailable');return {tail:'formId=9223372036854775801 reason=application_specific',scan:{possibly_truncated:false}}};export const shell=async(t,args)=>({code:0,stderr:'',stdout:args[0].startsWith('hidumper')?globalThis.__forms.readStorage():'phone'});export async function bundleDump(){const data={hapModuleInfos:[{moduleName:'phone',mainElementName:'EntryAbility',abilityInfos:[{name:'FirstAbility'},{name:'SecondAbility'}]}]};return {data,output:JSON.stringify(data)}};`:a.path==='./entries.js'?`export const entryGraph=()=>({bundle:'com.example.cards',entries:[]});`:`export const setTimeout=async(ms,v,{signal})=>{signal.throwIfAborted();};`}));
}}] });
after(async()=>{await m.closeCoordination();await m.closeDatabase(); fs.rmSync(file,{force:true});fs.rmSync(state,{recursive:true,force:true}); delete globalThis.__forms; });
const input = {target:'selected-emulator',bundle,max_pages:8};
test('inventory scans beyond three pages, deduplicates wrapper keys and retains 64-bit IDs',async()=>{
  const result=await m.inventoryForms(input,reset());assert.equal(result.complete,true);assert.equal(result.pages.length,5);assert.equal(result.instances.length,1);assert.equal(result.instances[0].instance_id,'9223372036854775800');assert.equal(result.instances[0].page,4);
  assert.equal((await m.inventoryForms({...input,max_pages:3},reset())).complete,false);
  assert.equal((await m.inventoryForms({...input,max_pages:1},reset({pages:1,cards:[]}))).complete,true);
});
test('multi-page desktops retain both page identities and skipped pages prevent complete inventory', async () => {
  for (const pageStep of [1, 2]) {
    const result = await m.inventoryForms(input, reset({ pages: 4, visiblePages: 2, pageStep,
      cards: [{ bundle, id: '1', page: 1 }, { bundle, id: '3', page: 3 }] }));
    assert.equal(result.complete, true);
    assert.deepEqual(result.pages, [0, 1, 2, 3]);
    assert.deepEqual(result.instances.map((v) => [v.instance_id, v.page]), [['1', 1], ['3', 3]]);
  }
  assert.equal((await m.inventoryForms(input, reset({ pageStep: 2 }))).complete, false);
});
test('desktop traversal swipes the system pager rather than the inset icon grid', async () => {
  const grid = { x1: 200, y1: 300, x2: 800, y2: 1000 };
  assert.equal((await m.inventoryForms(input, reset({ insetGrid: grid }))).complete, true);
  const swipe = f.calls.find((v) => v.action === 'swipe');
  assert.ok(swipe.x > grid.x2 && swipe.x2 < grid.x1, 'Gesture must span the pager beyond the inset grid');
});
test('unknown host fails explicitly',async()=>{
  reset(); f.act=async()=>{}; f.view='unknown';
  let reads = 0; f.tree = () => { reads++; return nodes(); };
  await assert.rejects(m.inventoryForms(input,f.controller.signal),{code:'CAPABILITY_UNAVAILABLE'});
  assert.ok(reads > 1 && reads < 30, 'Readiness polling must stop on an unsupported host');
});
test('owned cleanup waits for desktop transitions without repeating Home or removal', async () => {
  const signal = reset(), before = await m.inventoryForms(input, signal);
  const attached = await m.attachForm({ ...input, form_index: 0 }, before, signal);
  const act = f.act; let transitioning = 0;
  f.calls = [];
  f.act = async (action, signal) => {
    await act(action, signal);
    if (action.action === 'key' || action.action === 'swipe') transitioning = 3;
  };
  f.tree = () => transitioning-- > 0 ? [] : nodes();
  const removed = await m.removeForm(input, attached, signal);
  assert.equal(removed.removed, true);
  assert.equal(removed.preexisting_preserved, true);
  assert.deepEqual(f.cards.map((v) => v.id), before.instances.map((v) => v.instance_id));
  assert.equal(f.calls.filter((v) => v.action === 'long_click').length, 1);
  assert.equal(f.calls.filter((v) => v.action === 'key').length, 2, 'One Home per inventory; no action retries');
});
test('cleanup rereads delayed or lost FormMgr evidence without a second removal', async () => {
  const header = '----FormMgr----\n';
  const current = header+'Total Storage-Form count is 1\nFormId #9223372036854775801\nbundleName [com.example.cards]\nmoduleName [phone]\nabilityName [FormAbility]\nformName [Example]';
  for (const result of [header, header+'Total Storage-Form count is 0', current, 'invalid']) {
    const signal = reset(), before = await m.inventoryForms(input, signal);
    const attached = await m.attachForm({ ...input, form_index: 0 }, before, signal);
    f.calls = [];
    let reads = 0;
    f.readStorage = () => ++reads === 1 ? current : result;
    const cleanup = m.removeForm(input, attached, signal);
    if (result === current || result === 'invalid') {
      await assert.rejects(cleanup, { code: 'FORM_CLEANUP_FAILED' });
      assert.equal(reads, 3);
    } else {
      assert.equal((await cleanup).removed, true);
      assert.equal(reads, 2);
    }
    assert.equal(f.calls.filter(v => v.action === 'long_click').length, 1);
    assert.deepEqual(f.cards.map(v => v.id), ['9223372036854775800']);
  }
});
test('desktop readiness wait honors cancellation before any card mutation', async () => {
  const signal = reset(); let reads = 0;
  f.tree = () => { if (++reads === 2) f.controller.abort(new Error('cancelled during Home')); return []; };
  await assert.rejects(m.inventoryForms(input, signal), /cancelled during Home/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].action, 'key');
});
test('FormMgr distinguishes absent evidence, bad data and complete records without rounding identities', async () => {
  const header = '------FormMgr------\n';
  const one = 'bundleName #com.example.cards\nmoduleName [entry]\nabilityName [FormAbility]\nformName [Example]';
  assert.equal(m.formManagerRows('', 'providers').status, 'unrecognized');
  assert.equal(m.formManagerRows(header, 'storage').status, 'not_reported');
  assert.equal(m.formManagerRows(header+'Total Storage-Form count is 0', 'storage').status, 'reported');
  assert.equal(m.formManagerRows(header+one+'\nbundleName #broken', 'providers').status, 'unrecognized');
  assert.equal(m.formManagerRows(header+one, 'providers').entries[0].name, 'Example');
  const storage = 'Total Storage-Form count is 1\nFormId #9223372036854775801\n'+one.replace('#com.example.cards','[com.example.cards]');
  assert.equal(m.formManagerRows(header+storage.replace('is 1','is 2'), 'storage').status, 'unrecognized');
  const signal = reset({ storedDump:header+storage, cards:[{bundle:'other.app',id:'2',page:1}] });
  const info = await m.platformForms(input, signal);
  assert.equal(f.calls.length, 0);
  assert.equal(info.storage.entries[0].instance_id, '9223372036854775801');
  const before = await m.inventoryForms(input,signal);
  assert.equal(before.instances.length,0);
  assert.deepEqual(before.coverage.stored_not_observed,['9223372036854775801']);
  await assert.rejects(m.attachForm({...input,form_index:0},before,signal),{code:'EVIDENCE_MISSING'});
  assert.equal(f.cards.length, 2, 'stored identifiers must never be removed as a new card');
});
test('desktop refuses longer bundle prefixes and a stalled middle preview cannot be a complete catalog', async () => {
  const signal = reset({ icons: [{key:'Container_AppIcon_Image_'+bundle+'.extraEntryAbilityphone0_undefined_0'}] });
  await assert.rejects(m.catalogForms(input,signal),e=>e.code==='NOT_FOUND' && e.details.action_sent_to_icon===false);
  assert.ok(!f.calls.some(a=>a.action==='long_click'));
  assert.equal((await m.catalogForms(input,reset({preview:2,previews:3,stalled:true}))).complete,false);
});
test('a large catalog retains selected bounds and an explicit preview avoids a round trip', async () => {
  const signal = reset({preview:2,previews:18});
  const defaultScan = await m.catalogForms({target:input.target,bundle},signal);
  assert.equal(defaultScan.complete,true);
  assert.equal(defaultScan.previews.length,18);
  const before = await m.inventoryForms(input,signal);
  await assert.rejects(m.attachForm({...input,form_index:16,max_pages:2},before,signal),{code:"EVIDENCE_MISSING"});
  assert.equal(f.cards.length,1);
  const selected = await m.attachForm({...input,form_index:16,max_pages:5},before,signal);
  assert.equal(selected.selected_index,16);
  await m.removeForm(input,selected,signal);
  await assert.rejects(m.attachForm({...input,form_index:1,max_pages:5},before,signal), {code:'EVIDENCE_MISSING'});
  assert.equal(f.cards.length,1);
});
test('catalog rewinds a default preview in the middle and cannot call a bounded partial scan complete', async () => {
  const catalog = await m.catalogForms(input, reset({ preview: 2, previews: 4 }));
  assert.equal(catalog.complete, true);
  assert.deepEqual(catalog.previews.map((v) => v.index), [0, 1, 2, 3]);
  const partial = await m.catalogForms({ ...input, max_pages: 2 }, reset({ preview: 4, previews: 5 }));
  assert.equal(partial.complete, false);
});
test('observed app icon containers open one catalog despite their nested images', async () => {
  const image = `AppIcon_Image_${bundle}EntryAbilityphone0_undefined_0`;
  for (const key of [`Container_AppIcon_Image_${bundle}EntryAbilityphone0_undefined_0`, `AppIconCommonView_${bundle}.EntryAbility`]) {
    const signal = reset({ icons: [{ key, image }] });
    assert.equal((await m.catalogForms(input, signal)).complete, true);
    assert.equal(f.calls.filter((v) => v.action === 'long_click').length, 1);
    const before = await m.inventoryForms(input, signal);
    const attached = await m.attachForm({ ...input, form_index: 0 }, before, signal);
    assert.equal((await m.removeForm(input, attached, signal)).preexisting_preserved, true);
    assert.deepEqual(f.cards.map((v) => v.id), before.instances.map((v) => v.instance_id));
  }
});
test('multiple observed app entry containers remain ambiguous before any long press', async () => {
  const signal = reset({ icons: [
    { key: `Container_AppIcon_Image_${bundle}FirstAbilityphone0_undefined_0`, image: `AppIcon_Image_${bundle}FirstAbilityphone0_undefined_0` },
    { key: `AppIconCommonView_${bundle}.SecondAbility`, image: `AppIcon_Image_${bundle}SecondAbilityphone0_undefined_0` },
  ] });
  await assert.rejects(m.catalogForms(input, signal), { code: 'UI_AMBIGUOUS' });
  assert.equal(f.calls.filter((v) => v.action === 'long_click').length, 0);
});
test('observed split card center supports enumeration and owned cleanup; unknown roots remain unsupported', async () => {
  const signal = reset({ centerRoot: 'FormCenterSplitView_Navigation' });
  const before = await m.inventoryForms(input, signal);
  const attached = await m.attachForm({ ...input, form_index: 1 }, before, signal);
  assert.equal(attached.selected_index, 1);
  assert.equal((await m.removeForm(input, attached, signal)).preexisting_preserved, true);
  await assert.rejects(m.catalogForms(input, reset({ centerRoot: 'UnknownCardCenter' })), { code: 'CAPABILITY_UNAVAILABLE' });
});
test('catalog indices do not select a declaration; owned removal preserves the existing duplicate',async()=>{
  const signal=reset(),before=await m.inventoryForms(input,signal);
  await assert.rejects(m.attachForm(input,before,signal),{code:'INVALID_INPUT'});
  const attached=await m.attachForm({...input,form_index:1},before,signal);
  assert.equal(attached.instance.instance_id,'9223372036854775801');assert.equal(attached.selected_index,1);
  const observed=await m.inspectForm(input,attached,signal);assert.equal(observed.business_correctness,'not-judged');assert.equal(observed.correlation.declaration_match,'unresolved');
  const removed=await m.removeForm(input,attached,signal);assert.equal(removed.preexisting_preserved,true);assert.deepEqual(f.cards,before.instances.map(v=>({bundle:v.bundle,id:v.instance_id,page:v.page})));
  await assert.rejects(m.removeForm({...input,target:'other'},attached,signal),{code:'CONFLICT'});
});
test('cancellation after add performs bounded cleanup with an independent signal',async()=>{
  const signal=reset({abortAdd:true}),before=await m.inventoryForms(input,signal);
  await assert.rejects(m.attachForm({...input,form_index:0},before,signal),/cancelled/);assert.equal(f.cards.length,1);assert.equal(f.calls.filter(v=>v.action==='long_click').length,2);
});
test('rejected add confirms no addition; failed removal is surfaced without repeated attempts',async()=>{
  let signal=reset({failAdd:true}),before=await m.inventoryForms(input,signal);
  await assert.rejects(m.attachForm({...input,form_index:0},before,signal),/add rejected/);assert.equal(f.cards.length,1);
  signal=reset({abortAdd:true,failRemove:true});before=await m.inventoryForms(input,signal);
  await assert.rejects(m.attachForm({...input,form_index:0},before,signal),e=>e.code==='FORM_CLEANUP_FAILED'&&e.details.original.message==='cancelled'&&e.details.cleanup.message==='remove rejected');assert.equal(f.cards.length,2);assert.equal(f.calls.filter(v=>v.action==='long_click').length,2);
});
test('incomplete baseline prevents any card attachment',async()=>{
  const signal=reset(),before=await m.inventoryForms(input,signal);
  f.calls = [];
  await assert.rejects(m.attachForm({...input,form_index:0},{...before,complete:false},signal),{code:'EVIDENCE_MISSING'});
  assert.equal(f.cards.length,1);
  assert.deepEqual(f.calls, []);
});
test('correlation requires explicit identity and never turns business log messages into a verdict',()=>{
  const instance={bundle,instance_id:'12'},declarations=[{name:'Tile',module_name:'phone',referenced_by:[{owner:'Cards'}],source:{file:'base'}}];
  const exact=m.correlateForm(instance,declarations,`formId=12 bundleName=${bundle} formName=Tile moduleName=phone abilityName=Cards sizeKey=2x2 reason=artifact_missing\nformId=123 formName=Other`);
  assert.equal(exact.matched_lines,1);assert.equal(exact.candidates.length,1);assert.match(exact.declaration_match,/identity-fields-match/);assert.deepEqual(exact.reported_sizes,['2*2']);assert.equal(exact.verdict,undefined);
  assert.equal(m.correlateForm(instance,declarations,'formId=12 formName=Tile').declaration_match,'candidates');
  assert.equal(m.correlateForm(instance,declarations,'formId=12 bundleName=com.other formName=Tile').declaration_match,'unresolved');
});

test('real card job retains cleanup receipt on failure and does not retry failed removal', async () => {
  for (const failRemove of [false, true]) {
    reset({ failInspect: true, failRemove });
    const { job_id } = await m.startJob('form_check', { ...input, form_index: 0 });
    const completed = await m.waitJob(job_id, 1000);
    assert.equal(completed.status, 'failed');
    const detail = await m.jobStatus(job_id, true);
    if (failRemove) {
      assert.equal(completed.error.code, 'FORM_CLEANUP_FAILED');
      assert.equal(completed.error.details.original.message, 'log unavailable');
      assert.equal(f.cards.length, 2);
    } else {
      assert.equal(detail.outputs.cleanup.preexisting_preserved, true);
      assert.equal(f.cards.length, 1);
    }
    assert.equal(f.calls.filter(v => v.action === 'long_click').length, 2);
  }
});

test('matrix reports per-case failure and stops after uncertain cleanup', async () => {
  reset({ failInspect: true, failRemove: true });
  const { job_id } = await m.startJob('form_matrix', { bundle, max_pages: 8, form_cases: [
    { target: 'selected-emulator', form_index: 0 }, { target: 'second-emulator', form_index: 1 },
  ] });
  const completed = await m.waitJob(job_id, 1000);
  assert.equal(completed.status, 'succeeded', 'orchestration completion is not a case pass');
  assert.deepEqual(completed.result.cases.map((c) => c.status), ['failed', 'not_run']);
  assert.equal(completed.result.cases[0].reachability.device_type, 'phone');
  assert.equal(completed.result.cases[0].error.code, 'FORM_CLEANUP_FAILED');
  assert.equal(f.cards.length, 2);
  assert.equal(f.calls.filter(v => v.action === 'long_click').length, 2);
});

test('action-only card flows are rejected before touching the host', async () => {
  reset();
  const directory = path.join(state, 'project/.arkpilot/flows'); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'actions.json'), JSON.stringify({ version: 2, id: 'actions', name: 'no assertions',
    app: { bundleName: bundle, module: 'phone', ability: 'Main' }, start: { mode: 'attach' }, variables: {},
    steps: [{ id: 'tap', action: 'tap', selector: { text: 'Button' } }],
  }));
  await assert.rejects(m.uiTool.handler({ action: 'form', form_action: 'exercise', project: path.join(state, 'project'), bundle,
    target: 'selected-emulator', form_index: 0, then_flow: 'actions' }, { signal: f.controller.signal }),
    e => e.code === 'INVALID_INPUT' && /explicit visible\/hidden assertion/.test(e.message));
  assert.deepEqual(f.calls, []);
});
