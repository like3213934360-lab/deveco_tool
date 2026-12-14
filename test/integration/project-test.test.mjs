import { temporaryDirectory } from "../support/workspace.mjs";
// SDK process/report boundary, with isolated files and transport; no real device claims.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { importFixture } from "../support/bundle.mjs";
const work = temporaryDirectory("deveco-sdk-reports-");
fs.symlinkSync(path.resolve('node_modules'),path.join(work,'node_modules'),'junction');
process.env.DEVECO_STATE_DIR = work;
after(async () => { await m.stopCleanup(); m.closeDatabase(); delete globalThis.__sdkReports; fs.rmSync(work,{recursive:true,force:true}); });
const f = globalThis.__sdkReports = { root: work, mode: 'valid' };
fs.mkdirSync(path.join(work, 'src/ohosTest'), {recursive: true});
fs.writeFileSync(path.join(work, 'src/ohosTest/Probe.test.ets'), '// discovery fixture');
const bundle = path.join(work, 'test.mjs');
const m = await importFixture(bundle, {stdin: { contents: 'export * from "./src/domains/project-test.ts"; export { closeDatabase } from "./src/core/db.ts"; export { stopCleanup } from "./src/core/artifacts.ts";', resolveDir: path.resolve(".") }, plugins: [{name: 'sdk-boundary', setup(b) {
  b.onResolve({filter: /(?:proc|toolchain|hdc-target|project|device)\.js$/}, a => a.importer.replaceAll('\\','/').endsWith('/domains/project-test.ts') ? {path: path.basename(a.path, '.js'), namespace: 'boundary'} : undefined);
  b.onLoad({filter: /.*/, namespace: 'boundary'}, a => ({resolveDir: path.resolve('.'), contents: {
    toolchain: `export function toolCommand(_tool,args){return {args}} export function sdkInfo(){return {version:'fixture'}}`,
    project: `export {BuildOutputParser} from ${JSON.stringify(path.resolve('src/domains/project.ts'))}; export async function syncProject(){globalThis.__sdkReports.synced=true} export async function checkInstrumentPackages(){const f=globalThis.__sdkReports;if(f.preflightFailure)throw new Error("build failed");return {verified:true,packages:[]}} export function inspectProject(){return {root:globalThis.__sdkReports.root,product:'default',modules:[{name:'entry',root:globalThis.__sdkReports.root}]}}`,
    device: `export async function resolveTarget(target){return target}`,
    'hdc-target': `export async function openHdcTarget(target){return {port:1,routing:{target,commands:1},assertHealthy(){},async close(){globalThis.__sdkReports.closed=true}}}`,
    proc: `import fs from 'node:fs'; import path from 'node:path';
      export async function run(command, options){
        const f=globalThis.__sdkReports; f.args=command.args;
        if(f.failure){
          fs.writeFileSync(options.logFile,f.failure.log);
          for(const line of f.failure.log.split('\\n'))options.onLine?.(line);
          return {code:f.failure.code,elapsedMs:10};
        }
        const result=path.join(f.root,'.test/default/intermediates/ohosTest/coverage_data/test_result.txt');
        const coverage=path.join(f.root,'.test/default/outputs/ohosTest/reports/coverageReport.json');
        for(const file of [result,coverage])fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(result,'class=Probe\\ntest=one\\nresult='+ (f.mode==='business_failure'?'Failure':'Success') +'\\nTests run: 1, Failure: '+(f.mode==='business_failure'?1:0)+', Error: 0, Pass: '+(f.mode==='business_failure'?0:1)+', Ignore: 0\\n');
        fs.writeFileSync(options.logFile,f.mode==='sdk_failure'?'Description: getInitCoverageData failed, SyntaxError: Unexpected non-whitespace character after JSON\\nBUILD SUCCESSFUL':'BUILD SUCCESSFUL');
        if(f.mode!=='sdk_failure')fs.writeFileSync(coverage,f.mode==='invalid_coverage'?'{} trailing':JSON.stringify({summary:{lines:1},files:[]}));
        return {code:0,elapsedMs:10};
      }`,
  }[a.path]}));
}}]});
function hasLog(id) {
  return /^a_[a-f0-9]{16}$/.test(id) && fs.statSync(path.join(work, 'artifacts', id + '.txt')).isFile();
}
async function run(mode, coverage=true) {
  fs.rmSync(path.join(work,'.test'),{recursive:true,force:true});
  f.mode=mode; f.closed=false;
  return m.runProjectTests({project:work,kind:'instrument',target:'explicit-fixture',allow_data_reset:true,coverage,expected_tests:1},new AbortController().signal);
}
test('instrument preflight failure never opens the device channel or runs onDeviceTest', async () => {
  f.preflightFailure=true; f.args=undefined;
  try {
    await assert.rejects(run("unsigned"),e=>e.details?.preflight===true&&e.details.data_reset===false);
    assert.equal(f.closed,false); assert.equal(f.args,undefined);
  } finally {delete f.preflightFailure;}
  const dry=await m.runProjectTests({project:work,kind:"instrument_check"},new AbortController().signal);
  assert.equal(dry.tests_run,false); assert.equal(dry.preflight.verified,true); assert.equal(f.args,undefined);
  assert.equal(dry.verdict,"inconclusive");
  assert.equal(dry.synced,false); assert.ok(!f.synced);
  try {
    const withSync=await m.runProjectTests({project:work,kind:"instrument_check",sync:true},new AbortController().signal);
    assert.equal(withSync.synced,true); assert.equal(f.synced,true); assert.equal(withSync.tests_run,false);
    assert.equal(f.closed,false); assert.equal(f.args,undefined);
  } finally {delete f.synced;}
});
test('coverage serializes shared SDK writer tasks and retains test verdicts independently', async () => {
  const result=await run('valid'); assert.equal(result.verdict,'passed');
  assert.ok(f.args.includes('--no-parallel')); assert.equal(result.coverage_build,'serial'); assert.equal(f.closed,true);
  assert.equal((await run('business_failure')).verdict,'failed');
  await run('valid',false); assert.equal(f.args.includes('--no-parallel'),false);
});
test('SDK coverage error survives exit zero and includes case evidence', async () => {
  await assert.rejects(run('sdk_failure'),e => {
    assert.equal(e.code,'SDK_COVERAGE_FAILED'); assert.equal(e.details.counts.passed,1);
    assert.match(e.details.sdk_error,/getInitCoverageData failed/); assert.ok(hasLog(e.details.log_artifact)); return true;
  });
  assert.equal(f.closed,true);
});
test('malformed final coverage remains a report error, never a test pass', async () => {
  await assert.rejects(run('invalid_coverage'),{code:'TEST_REPORT_INVALID'});
});


test('application JSON errors are not misclassified as SDK coverage generation failures', async () => {
  const file = path.join(work, 'application.log');
  fs.writeFileSync(file, 'Error: invalid JSON in application payload\nSyntaxError: invalid JSON response\nBUILD SUCCESSFUL');
  assert.equal(await m.sdkCoverageFailure(file), undefined);
});

test('SDK coverage diagnostics survive console formatting at any text boundary', async () => {
  const file = path.join(work, 'color.log');
  for (const kind of ['SyntaxError', 'Error']) {
    const message = `getInitCoverageData failed, ${kind}: bad report`;
    for (let i = 0; i <= message.length; i++) {
      const styled = message.slice(0, i) + '\x1b[31m' + message.slice(i) + '\x1b[0m';
      fs.writeFileSync(file, 'starting\r\n' + styled + '\r\nBUILD SUCCESSFUL');
      assert.equal(await m.sdkCoverageFailure(file), message, JSON.stringify(styled));
    }
  }
});

test('compiler failures precede missing or stale reports and retain source diagnostics', async () => {
  const source=path.join(work,'src/Probe.ets');
  for(const code of [255,0]) {
    f.failure={code,log:`> hvigor ERROR: Failed :entry:default@UnitTestArkTS...\n1 ERROR: 10903329 ArkTS Compiler Error\nError Message: Unknown resource name 'missing'. At File: ${source}:7:9\nCOMPILE RESULT:FAIL {ERROR:1}\n> hvigor ERROR: BUILD FAILED`};
    try {
      await assert.rejects(run('compile_failure'),e=>{
        assert.equal(e.code,'BUILD_FAILED'); assert.equal(e.details.stage,'compile');
        assert.equal(e.details.exit_code,code); assert.ok(hasLog(e.details.log_artifact));
        assert.equal(e.details.diagnostics[0].line,7); assert.equal(e.details.diagnostics[0].file,'src/Probe.ets');
        assert.match(e.details.diagnostics[0].message,/Unknown resource/);
        assert.deepEqual(e.details.failed_tasks,['entry:default@UnitTestArkTS']); return true;
      });
      assert.equal(f.closed,true);
    } finally {delete f.failure;}
  }
});

test('non-compile process failures and successful commands without reports remain distinct', async () => {
  for(const [code,log,expected] of [
    [1,'> hvigor ERROR: Failed :entry:default@InstallHap...\n> hvigor ERROR: device install failed','TEST_EXECUTION_FAILED'],
    [2,'previewer exited unexpectedly','TEST_EXECUTION_FAILED'],
    [0,'BUILD SUCCESSFUL','TEST_REPORT_MISSING'],
  ]) {
    f.failure={code,log};
    try {await assert.rejects(run('no_report',false),e=>e.code===expected&&e.details.exit_code===code&&hasLog(e.details.log_artifact));}
    finally {delete f.failure;}
  }
});

test('SDK emitted descriptions survive exit zero without becoming a root-cause verdict', async () => {
  f.failure={code:0,log:'> hvigor \u001b[91mERROR: \nErrorCode: 00507016\nDescription: Testing on C/C++ methods not supported.\n> hvigor BUILD SUCCESSFUL'};
  try {
    await assert.rejects(run('no_report',false),error=>{
      assert.equal(error.code,'TEST_REPORT_MISSING');
      assert.equal(error.details.exit_code,0);
      assert.ok(hasLog(error.details.log_artifact));
      assert.deepEqual(error.details.diagnostics,[{severity:'error',code:'00507016',message:'Testing on C/C++ methods not supported.'}]);
      assert.match(error.hint,/not verified root causes/);
      assert.match(error.hint,/scope filters cases, not entry imports/);
      return true;
    });
  } finally {delete f.failure;}
});
