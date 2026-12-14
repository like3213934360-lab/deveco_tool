import { temporaryDirectory } from "../support/workspace.mjs";
// Real MCP/jobs + project commands. No fake SDK test verdicts or device success.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { connect, waitJob } from '../support/mcp.mjs';
const work = temporaryDirectory("deveco-gate-", true);
const project = path.join(work, 'project'), clt = path.join(work, 'clt');
fs.mkdirSync(path.join(project, 'AppScope'), { recursive: true }); fs.mkdirSync(clt);
fs.writeFileSync(path.join(project, 'AppScope/app.json5'), JSON.stringify({ app: { bundleName: 'com.devecomcp.gate' } }));
fs.writeFileSync(path.join(project, 'build-profile.json5'), JSON.stringify({ app: { products: [{ name: 'default', compileSdkVersion: 26, compatibleSdkVersion: 23 }] }, modules: [] }));
const config = path.join(work, 'config.json'); fs.writeFileSync(config, JSON.stringify({ clt }));
const client = connect({ DEVECO_STATE_DIR: path.join(work, 'state'), DEVECO_COORDINATION_DIR: path.join(work, 'coordination'), DEVECO_CONFIG: config });
await client.initialize();
after(async () => { await client.close(); fs.rmSync(work, { recursive: true, force: true }); });
const call = async (name, args) => { const r = await client.call(name, args); assert.equal(r.isError, false, JSON.stringify(r.data)); return r.data; };
let sequence = 0;
test("Testing service maintenance uses the advertised CLI and verifies the resulting catalog", async (t) => {
  const directory = path.join(work, "testing cli"), bin = path.join(directory, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const win = process.platform === "win32", ext = win ? ".bat" : ".sh";
  const manifest = path.join(directory, "capabilities.json"), version = path.join(bin, "version"), script = path.join(bin, "DevEcoTestingCli" + ext);
  fs.writeFileSync(path.join(bin, win ? "java.exe" : "java"), "");
  fs.writeFileSync(path.join(bin, "DevEcoTestingConsole" + ext), win ? "@exit /b 89\r\n" : "#!/bin/sh\nexit 89\n", { mode: 0o755 });
  fs.writeFileSync(script, win
    ? '@"%TESTING_FIXTURE_NODE%" fixture.cjs %*\r\n' : '#!/bin/sh\nexec "$TESTING_FIXTURE_NODE" fixture.cjs "$@"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "fixture.cjs"), `
    const fs = require("node:fs");
    const [operation, flag, key] = process.argv.slice(2);
    if (operation === "list") {
      const version = fs.existsSync("version") ? fs.readFileSync("version", "utf8") : "-";
      const status = version === "-" ? "NOT installed" : version === "2.0" ? "Installed" : "Outdated";
      console.log("Service | ServiceKey | Version | Latest | Status | Detail");
      console.log(["Memory", "MemLeakTest", version, "2.0", status, "test"].join(" | "));
    } else if (flag !== "--service" || key !== "MemLeakTest") process.exit(10);
    else if (fs.existsSync("auth-error")) console.error("[ERRORCODE] DT.100901");
    else if (!fs.existsSync("ignore")) fs.writeFileSync("version", operation === "install" ? "1.0" : "2.0");
  `);
  const serviceClient = connect({ DEVECO_TESTING_HOME: directory, TESTING_FIXTURE_NODE: process.execPath,
    DEVECO_STATE_DIR: path.join(directory, "state"), DEVECO_COORDINATION_DIR: path.join(directory, "coordination") });
  t.after(() => serviceClient.close());
  await serviceClient.initialize();
  const request = async (tool, input) => {
    const response = await serviceClient.call(tool, input);
    assert.equal(response.isError, false, JSON.stringify(response.data));
    return response.data;
  };
  const maintain = async (operation, service = "MemLeakTest") => waitJob(request,
    await request("project", { action: "testing", operation, service, wait: 0 }));
  fs.writeFileSync(manifest, JSON.stringify({ commands: ["list"] }));
  assert.equal((await maintain("install")).error.code, "CAPABILITY_UNAVAILABLE");
  assert.equal(fs.existsSync(version), false);
  fs.writeFileSync(manifest, JSON.stringify({ commands: ["list", "install", "update"] }));
  assert.equal((await request("project", { action: "testing", operation: "services" })).service_catalog[0].status, "NOT installed");
  assert.equal((await maintain("update")).error.code, "INVALID_INPUT");
  assert.equal((await maintain("install", "OtherService")).error.code, "NOT_FOUND");
  assert.equal((await maintain("install")).result.after.version, "1.0");
  fs.writeFileSync(path.join(bin, "auth-error"), "");
  assert.equal((await maintain("update")).error.code, "AUTH_REQUIRED");
  fs.unlinkSync(path.join(bin, "auth-error"));
  fs.writeFileSync(path.join(bin, "ignore"), "");
  assert.equal((await maintain("update")).error.code, "EFFECT_UNCERTAIN");
  fs.unlinkSync(path.join(bin, "ignore"));
  assert.equal((await maintain("update")).result.after.version, "2.0");
  assert.equal((await maintain("update")).result.changed, false);
  fs.unlinkSync(script);
  const unavailable = (await maintain("update")).error;
  assert.equal(unavailable.code, "CAPABILITY_UNAVAILABLE");
  assert.match(unavailable.message, /requires DevEcoTestingCli/);
  assert.equal(fs.readFileSync(version, "utf8"), "2.0");
});
const cmd = (script) => ({ file: process.execPath, args: ['-e', script] });
const check = (id, verdict) => ({ id, type: 'command', command: cmd(`console.log(JSON.stringify({verdict:${JSON.stringify(verdict)}}))`) });
test('source origin excludes ignored cache copies before limiting results and retains new source', async () => {
  for (const git of [false, true]) {
    const directory = path.join(work, git ? 'origin-git' : 'origin-plain');
    fs.mkdirSync(path.join(directory, '.cache'), { recursive: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(directory, '.cache', `${i}.ets`), `Text('Origin needle')`);
    fs.writeFileSync(path.join(directory, 'Main.ets'), `Text('Origin needle')`);
    if (git) {
      fs.writeFileSync(path.join(directory, '.gitignore'), '.cache/\ncustom-output/\n');
      fs.mkdirSync(path.join(directory, 'custom-output'));
      fs.writeFileSync(path.join(directory, 'custom-output/Copied.ets'), `Text('Origin needle')`);
      for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'source']])
        assert.equal(spawnSync('git', args, { cwd: directory }).status, 0);
      fs.writeFileSync(path.join(directory, 'New source.ets'), `Text('Origin needle')`);
    }
    const result = await call('code', { action: 'origin', project: directory, text: 'Origin needle' });
    assert.equal(result.total, git ? 2 : 1);
    assert.deepEqual(result.locations.map((v) => v.file).sort(), git ? ['Main.ets', 'New source.ets'] : ['Main.ets']);
    assert.equal(result.mapping, 'static-candidates');
    assert.equal(result.runtime_identity_verified, false);
    if (git) {
      assert.equal(result.locations.find((v) => v.file === 'Main.ets').tracked, true);
      assert.match(result.locations.find(v => v.file === 'Main.ets').commit,/^[a-f0-9]{40,64}$/);
      const child = path.join(directory,'.cache','copy');
      fs.mkdirSync(path.join(child,'build'),{recursive:true});
      for(const file of ['Main.ets','build/Copied.ets']) fs.writeFileSync(path.join(child,file), 'Text("View").id( "btn.1" )');
      const nested = await call('code',{action:'origin',project:child,key:'btn.1'});
      assert.deepEqual(nested.locations.map(item=>[item.file,item.tracked,item.commit]),[['Main.ets',null,null]]);
      assert.equal((await call('code',{action:'origin',project:child,key:'btnX1'})).total,0);
      assert.equal(result.locations.find((v) => v.file === 'New source.ets').tracked, false);
    }
    const explicit = await call('code', { action: 'origin', project: directory, file: '.cache/0.ets', line: 1 });
    assert.equal(explicit.locations[0].evidence, 'caller-location');
  }
});
async function verify(plan, extra = {}) {
  const id = sequence++, file = path.join(work, `plan-${id}.json`), output = path.join(work, `out-${id}`);
  fs.writeFileSync(file, JSON.stringify(plan));
  const result = await waitJob(call, await call('project', { action: 'verify', project, plan: file, output, allow_commands: true, wait: 0, ...extra }));
  return { result, output, report: fs.existsSync(path.join(output, 'report.json')) ? JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8')) : undefined };
}
test('MCP acceptance verdict survives completed job and required failure', async () => {
  const { result, report } = await verify({ schema: 1, checks: [check('first', 'passed'), check('second', 'failed')] });
  assert.equal(result.status, 'succeeded'); assert.equal(result.result.verdict, 'failed'); assert.equal(report.results[1].verdict, 'failed');
});
test('exit zero without business verdict is rejected', async () => {
  const { result } = await verify({ schema: 1, checks: [{ id: 'empty', type: 'command', command: cmd('console.log("{}")') }] });
  assert.equal(result.result.verdict, 'failed');
});
test('prepare failure always attempts cleanup and prevents checks', async () => {
  const { report } = await verify({ schema: 1, prepare: cmd('console.log(JSON.stringify({verdict:"failed"}))'), cleanup: cmd('console.log(JSON.stringify({verdict:"passed"}))'), checks: [check('unexecuted', 'passed')] });
  assert.equal(report.verdict, 'failed'); assert.equal(report.results.find((r) => r.id === 'cleanup').verdict, 'passed'); assert.equal(report.results.find((r) => r.id === 'unexecuted').verdict, 'not_run');
});
test('cleanup failure and source contamination cannot pass', async () => {
  const { result, report } = await verify({ schema: 1, cleanup: cmd('console.log(JSON.stringify({verdict:"failed"}))'), checks: [{ id: 'dirty', type: 'command', command: cmd('require("fs").writeFileSync("unexpected.ets","dirty"); console.log(JSON.stringify({verdict:"passed"}))') }] });
  assert.equal(result.result.verdict, 'failed'); assert.equal(report.results.find((r) => r.id === 'source-integrity').verdict, 'failed');
  assert.deepEqual(report.results.find((r) => r.id === 'source-integrity').detail.changed_files, ['unexpected.ets']);
  fs.unlinkSync(path.join(project, 'unexpected.ets'));
});
test('local verification rejects contradictory scope and missing inputs before starting work', async () => {
  const bad = path.join(work, 'invalid-plan.json');
  fs.writeFileSync(bad, '{"schema":1,"checks":[]}');
  for (const options of [
    { plan: '' }, { plan: bad }, { plan: bad, files: ['Index.ets'] }, { files: [] }, { files: ['../config.json'] },
    { files: ['removed.ets'] }, { files: ['Index.ets'], changed_only: true, base: 'HEAD' },
    { base: 'HEAD' }, { changed_only: true }, { target: 'unused' }, { allow_commands: true }, { baseline_mode: 'record' },
  ]) {
    const reply = await client.call('project', { action: 'verify', project, ...options });
    assert.equal(reply.isError, true, JSON.stringify({ options, data: reply.data }));
    assert.equal(reply.data.job_id, undefined);
  }
  assert.equal(fs.existsSync(path.join(project, '.arkpilot')), false);
});

test('all tool options validate before prepare can mutate anything', async () => {
  for (const [type, options] of [
    ['entries', { nonexistent: true }], ['lint', { fix: true }], ['lint', { options: { fix: true } }],
    ['lint', { options: { output_path: 'ignored' } }], ['api_scan', { files: ['A.ets'], modules: ['entry'] }],
    ['preview', {}], ['preview', { page: 'pages/Index', session: 'open' }], ['preview', { page: 'pages/Index', images: 'overview' }],
    ['preview', { page: 'pages/Index', variants: [{ id: 'sample', product: 'outside-plan' }] }],
  ]) {
    const { result } = await verify({ schema: 1, prepare: cmd('require("fs").writeFileSync("should-not-exist","bad")'), cleanup: cmd('console.log(JSON.stringify({verdict:"passed"}))'), checks: [{ id: 'bad', type, options }] });
    assert.equal(result.status, 'failed'); assert.equal(fs.existsSync(path.join(project, 'should-not-exist')), false);
  }
});

test('static importers never cover unmapped changes, start a phone or leak preview data', async () => {
  const root = path.join(work, 'impact'), shared = 'entry/src/main/ets/Shared.ets', page = 'entry/src/main/ets/pages/Index.ets';
  fs.mkdirSync(path.dirname(path.join(root, page)), { recursive: true });
  fs.cpSync(path.join(project, 'AppScope'), path.join(root, 'AppScope'), { recursive: true });
  fs.writeFileSync(path.join(root, 'build-profile.json5'), JSON.stringify({ app: { products: [{ name: 'default' }] }, modules: [{ name: 'entry', srcPath: 'entry' }] }));
  fs.writeFileSync(path.join(root, 'entry/src/main/module.json5'), JSON.stringify({ module: { name: 'entry', type: 'entry', deviceTypes: ['phone'] } }));
  fs.writeFileSync(path.join(root, shared), 'export const label = "original";');
  fs.writeFileSync(path.join(root, page), "import { label } from '../Shared';");
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init'); git('add', '.');
  const extra = { project: root, changed_only: true, base: git('write-tree'), target: 'unused' };
  fs.writeFileSync(path.join(root, shared), 'export const label = "updated";');
  const preview = { id: 'page', type: 'preview', affects: [page], options: { component: { source: 'pages/Index', name: 'Title' }, data: { label: 'private-sample-title' } } };
  const phone = { id: 'phone', type: 'assert', affects: [page], options: { visible: { key: 'label' } } };
  const { report } = await verify({ schema: 1, checks: [preview, phone] }, extra);
  assert.equal(report.verdict, 'blocked');
  assert.deepEqual(report.results[0].detail.uncovered, [shared]);
  assert.equal(report.device, undefined);
  assert.doesNotMatch(JSON.stringify(report), /private-sample-title/);
  const direct = { ...check('direct', 'passed'), affects: [shared] };
  const { report: selected } = await verify({ schema: 1, checks: [direct, preview, phone] }, extra);
  assert.deepEqual(selected.impact, [{ id: 'page', file: page, via: shared, distance: 1 }]);
  assert.equal(selected.device, undefined);
  assert.equal(selected.results[0].verdict, 'passed');
  assert.equal(selected.results[1].id, 'page');
  assert.ok(['failed', 'blocked'].includes(selected.results[1].verdict), 'Cannot pass or skip a preview without its SDK');
  assert.equal(selected.results[2].verdict, 'not_run');
  assert.doesNotMatch(JSON.stringify(selected), /private-sample-title/);
});
test('changed-only only reserves devices for checks that will run and blocks unmapped paths', async () => {
  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']]) assert.equal(spawnSync('git', args, { cwd: project }).status, 0);
  fs.writeFileSync(path.join(project, 'unmapped.ets'), 'new');
  const origin = await call('code', { action: 'origin', project, file: 'unmapped.ets', line: 1 });
  assert.equal(origin.locations[0].changed, true); assert.equal(origin.locations[0].tracked, false);
  const phone = { id: 'screen', type: 'assert', options: { visible: { key: 'button' } }, affects: ['entry'] };
  const local = { ...check('mapped', 'passed'), affects: ['unmapped.ets'] };
  const args = { changed_only: true, base: 'HEAD', target: 'unused' };
  const offline = async checks => {
    const { result, report } = await verify({ schema: 1, checks }, args);
    assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
    assert.equal(report.device, undefined);
    assert.ok(report.audit.some(e => e.operation === 'job:verify'));
    assert.ok(!report.audit.some(e => e.resources.some(key => key.startsWith('device:'))));
    assert.equal(report.results.find(c => c.id === 'screen').verdict, 'not_run');
    return report;
  };
  const auto = await waitJob(call, await call('project', { action: 'verify', project, changed_only: true, base: 'HEAD', wait: 0 }));
  assert.equal(auto.status, 'succeeded', JSON.stringify(auto.error));
  assert.equal(auto.result.scope, 'local-changes');
  assert.equal(auto.result.coverage.measured, 0);
  assert.match(auto.result.coverage.unmeasured.join(' '), /unmapped.ets/);
  assert.notEqual(auto.result.verdict, 'passed');
  const empty = await offline([phone]);
  assert.equal(empty.verdict, 'blocked');
  assert.deepEqual(empty.results[0].detail.uncovered, ['unmapped.ets']);
  const selected = await offline([phone, local]);
  assert.equal(selected.verdict, 'passed');
  assert.equal(selected.results.find(c => c.id === 'mapped').verdict, 'passed');
  fs.writeFileSync(path.join(project, 'entry'), 'also changed');
  const partial = await offline([phone]);
  assert.equal(partial.verdict, 'blocked');
  assert.deepEqual(partial.results[0].detail.uncovered, ['unmapped.ets']);
  fs.unlinkSync(path.join(project, 'entry'));
  fs.unlinkSync(path.join(project, 'unmapped.ets'));
});
test('recording and absent or incompatible baselines remain distinct from pass', async () => {
  const plan = { schema: 1, checks: [{ id: 'metric', type: 'command', baseline: 'sample', command: cmd('console.log(JSON.stringify({verdict:"passed",metrics:{count:1}}))') }] };
  assert.equal((await verify(plan)).report.verdict, 'blocked');
  assert.equal((await verify(plan, { baseline_mode: 'record' })).report.verdict, 'recorded');
  assert.equal((await verify(plan)).report.verdict, 'passed');
  plan.checks[0].command.args[1] += '; // different measurement command';
  assert.equal((await verify(plan)).report.verdict, 'blocked');
});

test('missing requested metric cannot become a pass or a measured regression', async () => {
  const { report } = await verify({ schema: 1, checks: [{ ...check('measurement', 'passed'), max: { missing: 10 } }] });
  assert.equal(report.verdict, 'inconclusive'); assert.deepEqual(report.results[0].detail.missing_metrics, ['missing']);
});

test('partial measurements do not produce a baseline or lose earlier samples on error', async () => {
  const repeat = (id, second) => {
    const marker = JSON.stringify(path.join(work, id + '.marker'));
    const script = `const fs = require('node:fs'); if(fs.existsSync(${marker})) { ${second} } else {
      fs.writeFileSync(${marker},'1'); console.log(JSON.stringify({verdict:'passed',metrics:{bytes:18, time:27}})) }`;
    return { id, type: 'command', command: cmd(script), repeats: 2, baseline: id };
  };
  const { report } = await verify({ schema: 1, checks: [
    repeat('partial', 'console.log(JSON.stringify({verdict:"passed",metrics:{bytes:23}}))'),
    repeat('interrupted', 'console.log("invalid")'),
  ] }, { baseline_mode: 'record' });
  const [partial, interrupted] = report.results;
  assert.equal(partial.verdict, 'inconclusive');
  assert.equal(partial.detail.baseline, undefined);
  assert.deepEqual(partial.detail.missing_metrics, ['time']);
  assert.deepEqual(Object.keys(partial.detail.measurement.metrics), ['bytes']);
  assert.equal(interrupted.verdict, 'failed');
  assert.equal(interrupted.detail.code, 'COMMAND_FAILED');
  assert.deepEqual([interrupted.detail.completed_samples, interrupted.detail.requested_samples], [1, 2]);
  assert.equal(interrupted.detail.samples[0].metrics.time, 27);
});

test('headless CLI exits zero only for a complete passing verdict', () => {
  for (const verdict of ['passed', 'failed', 'blocked', 'inconclusive']) {
    const file = path.join(work, `cli-${verdict}.json`), out = path.join(work, `cli-${verdict}-out`);
    fs.writeFileSync(file, JSON.stringify({ schema: 1, checks: [check('business', verdict)] }));
    const result = spawnSync(process.execPath, ['bin/deveco-mcp.mjs', 'verify', '--project', project, '--plan', file, '--out', out, '--allow-commands'], { cwd: path.resolve(import.meta.dirname, '../..'), env: { ...process.env, DEVECO_STATE_DIR: path.join(work, `cli-${verdict}-state`), DEVECO_COORDINATION_DIR: path.join(work, 'coordination'), DEVECO_CONFIG: config }, encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, verdict === 'passed' ? 0 : 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).result.verdict, verdict);
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8')).verdict, verdict);
  }
});

test('command timeout records failure and runs independent cleanup', async () => {
  const { report } = await verify({ schema: 1, cleanup: cmd('console.log(JSON.stringify({verdict:"passed"}))'), checks: [{ id: 'slow', type: 'command', command: { ...cmd('setTimeout(()=>{},5000)'), timeout_ms: 100 } }] });
  assert.equal(report.verdict, 'failed'); assert.equal(report.results.find((r) => r.id === 'cleanup').verdict, 'passed');
});

test('cancellation completes cleanup and releases ownership before returning', async () => {
  const file = path.join(work, 'cancel.json'), output = path.join(work, 'cancel-evidence');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, cleanup: cmd('console.log(JSON.stringify({verdict:"passed"}))'), checks: [{ id: 'slow', type: 'command', command: cmd('setTimeout(()=>{},30000)') }] }));
  const started = await call('project', { action: 'verify', project, plan: file, output, allow_commands: true, wait: 0 });
  // Wait for the intent to start; cancelled-before-start is a different path.
  for (let i = 0; i < 100; i++) {
    const status = await call('job', { action: 'status', job_id: started.job_id });
    if (status.step === 'verify') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const cancelled = await call('job', { action: 'cancel', job_id: started.job_id });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await call('job', { action: 'resources' })).length, 0);
  const report = JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8'));
  assert.notEqual(report.verdict, 'passed'); assert.equal(report.results.find((r) => r.id === 'cleanup').verdict, 'passed');
});
