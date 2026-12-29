import { temporaryDirectory } from "../support/workspace.mjs";
// Gate accounting and baseline semantics are independent of SDK command success.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, '../..'), work = temporaryDirectory("deveco-verify-");
process.env.DEVECO_STATE_DIR = path.join(work, 'state');
process.env.DEVECO_COORDINATION_DIR = path.join(work, 'coordination');
fs.symlinkSync(path.join(root, 'node_modules'), path.join(work, 'node_modules'), 'junction');
const entry = path.join(work, 'entry.ts'), bundle = path.join(work, 'entry.mjs');
fs.writeFileSync(entry, ['domains/project-test', 'domains/evidence', 'domains/quality', 'domains/verify', 'core/operations', 'core/coordination', 'core/artifacts', 'core/audit', 'core/db', 'core/toolchain', 'domains/device', 'domains/entries', 'domains/uitest', 'domains/hotreload', 'domains/appanalyzer', 'domains/testing-runtime', 'domains/testing-console'].map((p) => `export * from ${JSON.stringify(path.join(root, 'src', p + '.ts'))}`).join('\n'));
const m = await importFixture(bundle, { entryPoints: [entry] });
after(async () => { await m.stopCleanup(); await m.closeCoordination(); m.closeDatabase(); fs.rmSync(work, { recursive: true, force: true }); });

test('audit expiry preserves active operation evidence and captures only the current owner', async () => {
  const db = await m.database(), cutoff = Date.now() - 86400000;
  await m.appendAudit({ id: 'unrelated', owner_id: 'another-owner', at: new Date(0).toISOString() });
  await m.withOperation('code', { action: 'check', project: work, password: 'private-value' }, new AbortController().signal, async () => {
    const own = await m.currentAudit(); assert.equal(own.length, 1); assert.equal(own[0].phase, 'intent');
    assert.doesNotMatch(JSON.stringify(own), /private-value|unrelated/);
    db.prepare('UPDATE audit_events SET created=0 WHERE owner=?').run(own[0].owner_id);
    await m.cleanupAudit(cutoff);
    assert.equal((await m.currentAudit()).length, 1, 'a running operation retains its evidence even beyond the retention limit');
    assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events WHERE owner='another-owner'").get().n, 0);
  });
  await m.cleanupAudit(cutoff);
  assert.equal(db.prepare('SELECT count(*) AS n FROM audit_events WHERE created=0').get().n, 0);
  assert.deepEqual(await m.currentAudit(), []);
});

const report = (outcome, summary) => `class=Suite\ntest=one\nresult=${outcome}\nTests run: ${summary}\n`;

test('AppAnalyzer success requires a report for the requested bundle and every requested category', () => {
  const metadata = { reportVersion: '1.0', taskId: 'test-task', bundleName: 'com.example.test' };
  const parse = (report, scope) => m.analyzerReport(JSON.stringify({ ...metadata, ...report }), 'com.example.test', scope);
  assert.equal(parse({ uxIssues: [] }, 'ux').verdict, 'passed');
  assert.equal(parse({ uxIssues: [{result:'PASS'}], powerIssues:[{result:'fail'}] }, 'ux').verdict, 'passed');
  const partial = parse({ uxIssues: [{ result:'unexecuted' }], powerIssues: [{result:'pass'}, {}] }, 'both');
  assert.equal(partial.verdict, 'inconclusive');
  assert.deepEqual(partial.outcomes, { failed:0, passed:1, unexecuted:1, unknown:1 });
  assert.equal(parse({uxIssues:[{result:'skipped'},{result:'fail'}]}, 'ux').verdict, 'failed');
  assert.equal(parse({ uxIssues: [], powerIssues: [{ result: 'fail' }] }, 'both').verdict, 'failed');
  for (const invalid of [{ uxIssues: [] }, { uxIssues: [], powerIssues: ['bad type'] }, { bundleName: 'other', uxIssues: [], powerIssues: [] }]) {
    assert.throws(() => parse(invalid, 'both'), { code: 'EVIDENCE_MISSING' });
  }
  assert.throws(() => m.analyzerReport('{', 'com.example.test', 'ux'), { code: 'EVIDENCE_MISSING' });
  assert.throws(() => m.analyzerOptions.parse({ mode: 'power', minutes: 20 }));
  assert.throws(() => m.analyzerOptions.parse({ mode: 'auto', scope: 'ux', minutes: 4 }));
  assert.equal(m.analyzerOptions.safeParse({ mode: 'ux', scenes: ['S14', 'S18'], packages: ['entry.hap'] }).success, true);
  assert.equal(m.analyzerOptions.safeParse({ mode: 'ux', scenes: ['S14'], packages: ['entry.hap'] }).success, false);
  assert.equal(m.analyzerOptions.safeParse({ mode: 'auto', scope: 'power', scenes: ['S14'] }).success, false);
});

test('Windows AppAnalyzer keeps CLT and project paths in Java arguments', () => {
  const clt = path.join(work, 'CLT path'), lib = path.join(clt, 'appanalyzer/lib');
  const java = path.join(clt, 'tool/jre/bin/java.exe');
  const configured = path.join(work, 'configured/bin/java.exe'), cwd = path.join(work, '工程 % & QA');
  const args = ['autoAnalyze', '-p', cwd, '-s', 'D04', '-o', path.join(cwd, 'evidence')];
  const launcher = { file: path.join(clt, 'bin/appanalyzer.bat'), args, cwd, env: { Path: 'system', DEVECO_SDK_HOME: path.join(clt, 'sdk') } };
  fs.mkdirSync(lib, { recursive: true });
  assert.throws(() => m.appAnalyzerJavaCommand(launcher), { code: 'CAPABILITY_UNAVAILABLE' });
  fs.mkdirSync(path.dirname(configured), { recursive: true });
  fs.writeFileSync(configured, 'configured Java executable marker');
  assert.equal(m.appAnalyzerJavaCommand(launcher, configured).file, configured);
  fs.mkdirSync(path.dirname(java), { recursive: true });
  fs.writeFileSync(java, 'bundled Java executable marker');
  const command = m.appAnalyzerJavaCommand(launcher, configured);
  assert.equal(command.file, java);
  assert.equal(command.cwd, cwd);
  assert.equal(command.env.DEVECO_SDK_HOME, launcher.env.DEVECO_SDK_HOME);
  assert.equal(command.env.PATH, [path.join(clt, 'tool/node'), 'system'].join(path.delimiter));
  assert.deepEqual(command.args.slice(-(args.length + 3)), ['-classpath', path.join(lib, '*'), 'com.huawei.deveco.appanalyzer.Main', ...args]);
});

test('DevEco Testing discovery requires the bundled Java and reports manifest integrity', () => {
  const install = path.join(work, 'testing'), bin = path.join(install, 'bin');
  const script = path.join(bin, process.platform === 'win32' ? 'DevEcoTestingCli.bat' : 'DevEcoTestingCli.sh');
  const java = path.join(bin, process.platform === 'win32' ? 'java.exe' : 'java'), manifest = path.join(install, 'capabilities.json');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(script, 'discovery fixture');
  assert.equal(m.testingRuntime(install), undefined);
  fs.writeFileSync(java, 'discovery fixture');
  assert.deepEqual(m.testingRuntime(script), { script, java, manifest: 'missing' });
  fs.writeFileSync(manifest, '{"commands":[3]}');
  assert.equal(m.testingRuntime(bin).manifest, 'invalid');
  fs.writeFileSync(manifest, '{"commands":["list","run","list"]}');
  assert.deepEqual(m.testingRuntime(install), { script, java, manifest: 'present', commands: ['list', 'run'] });
  const consoleScript = path.join(bin, process.platform === 'win32' ? 'DevEcoTestingConsole.bat' : 'DevEcoTestingConsole.sh');
  fs.writeFileSync(consoleScript, 'official console launcher');
  assert.equal(m.testingRuntime(install).script, consoleScript);
  assert.equal(m.testingRuntime(script).script, script);
});

test('Testing submits a frozen vendor plan for exactly the selected device', () => {
  const plan = path.join(fs.realpathSync(work), 'console.json');
  const params = { solutionName: '稳定性基础质量测试', taskName: 'probe', sn: ['phone'], 'package.name': 'com.example.probe' };
  fs.writeFileSync(plan, JSON.stringify({ taskParams: params }));
  const frozen = m.testingPlan(plan, 'phone');
  assert.throws(() => m.testingPlan(plan, 'watch'));
  fs.writeFileSync(plan, JSON.stringify({ taskParams: { ...params, sn: ['phone', 'watch'] } }));
  assert.throws(() => m.testingPlan(plan, 'phone'));
  assert.deepEqual(frozen, params);
});

test('SDK exit zero never substitutes for complete test accounting', () => {
  assert.equal(m.parseTestReport(report('Failure', '1, Failure: 1, Error: 0, Pass: 0, Ignore: 0')).verdict, 'failed');
  assert.equal(m.parseTestReport(report('Success', '1, Failure: 0, Error: 0, Pass: 1, Ignore: 0').replaceAll('\n', '\r\n')).verdict, 'passed');
  assert.equal(m.parseTestReport(report('Ignore', '1, Failure: 0, Error: 0, Pass: 0, Ignore: 1')).verdict, 'inconclusive');
  assert.equal(m.parseTestReport('Tests run: 0, Failure: 0, Error: 0, Pass: 0, Ignore: 0').verdict, 'inconclusive');
  for (const raw of ['', report('Success', '2, Failure: 0, Error: 0, Pass: 2, Ignore: 0'), report('Unknown', '1, Failure: 0, Error: 0, Pass: 1, Ignore: 0')]) assert.throws(() => m.parseTestReport(raw), { code: 'TEST_REPORT_INVALID' });
});
test('SDK summaries accept exactly the outcome multiset in their case records', () => {
  const outcomes = ['Failure', 'Error', 'Success', 'Ignore'];
  const pairs = outcomes.flatMap(first => outcomes.map(second => [first, second]));
  for (const actual of pairs) for (const claimed of pairs) {
    const cases = actual.map((result, i) => `test=case${i}\nresult=${result}`);
    const counts = Object.fromEntries(outcomes.map(kind => [kind, claimed.filter(result => result === kind).length]));
    const summary = `Tests run: 2, Failure: ${counts.Failure}, Error: ${counts.Error}, Pass: ${counts.Success}, Ignore: ${counts.Ignore}`;
    const raw = ['class=Suite', ...cases, summary].join('\n');
    if (actual.toSorted().join() !== claimed.toSorted().join()) {
      assert.throws(() => m.parseTestReport(raw), { code: 'TEST_REPORT_INVALID' }, raw);
    } else {
      const parsed = m.parseTestReport(raw);
      assert.equal(parsed.verdict === 'passed', actual.every(kind => kind === 'Success'), raw);
      assert.equal(parsed.verdict === 'failed', actual.some(kind => ['Failure', 'Error'].includes(kind)), raw);
    }
  }
});
test('required incomplete work and recording cannot be aggregated green', () => {
  for (const verdict of ['failed', 'blocked', 'inconclusive', 'not_run', 'recorded']) {
    assert.equal(m.aggregate([{ required: true, verdict: 'passed' }, { required: true, verdict }]), verdict);
    assert.match(m.junit([{ id: '<check>', type: 'x', required: true, verdict, elapsed_ms: 10, detail: '</failure>' }]), verdict === 'failed' ? /<failure/ : /<error/);
  }
  assert.equal(m.aggregate([]), 'inconclusive');
  assert.equal(m.aggregate([{ required: true, verdict: 'passed' }, { required: false, verdict: 'failed' }]), 'passed');
});
test('acceptance passes exactly when at least one check is required and all required checks pass', () => {
  const checks = ['passed','failed','blocked','inconclusive','not_run','recorded']
    .flatMap(verdict => [true, false].map(required => ({ verdict, required })));
  for (const left of checks) for (const right of checks) {
    const pair = [left, right], verdict = m.aggregate(pair);
    const mayPass = (left.required || right.required) && pair.every(check => !check.required || check.verdict === 'passed');
    assert.equal(verdict === 'passed', mayPass, JSON.stringify(pair));
    assert.equal(m.aggregate([right, left]), verdict);
    assert.equal(m.aggregate([...pair, left, right]), verdict);
  }
});
test('changed-only maps prefixes explicitly and reports unknown shared files', () => {
  const checks = m.planSchema.parse({ schema: 1, checks: [{ id: 'entry', type: 'test', affects: ['entry'] }] }).checks;
  const selected = m.selectChanged(checks, ['entry/src/A.ets', 'build-profile.json5', 'entry-other/A.ets']);
  assert.deepEqual(selected.selected.map((c) => c.id), ['entry']);
  assert.deepEqual(selected.uncovered, ['build-profile.json5', 'entry-other/A.ets']);
  assert.throws(() => m.planSchema.parse({ schema: 1, prepare: { file: 'node' }, checks }));
  assert.throws(() => m.planSchema.parse({ schema: 1, checks: [checks[0], checks[0]] }));
  for (const id of ['prepare', 'cleanup', 'change-coverage', 'source-integrity']) assert.throws(() => m.planSchema.parse({ schema: 1, checks: [{ id, type: 'entries' }] }));
});
test('verification rejects changes to the submitted plan or selected paths before running any check', async () => {
  const { dir: project } = hotProject(), signal = new AbortController().signal;
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.');
  const plan = path.join(work, 'scope.json'), output = path.join(work, 'scope-evidence');
  const checks = [{ id: 'local', type: 'entries', affects: ['local.ets'] }, { id: 'phone', type: 'form', affects: ['ui.ets'] }];
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks }));
  fs.writeFileSync(path.join(project, 'local.ets'), '');
  const input = await m.prepareVerification({ project, plan, output, changed_only: true, base: git('write-tree'), target: 'unused' }, signal);
  assert.equal(input.target, undefined);
  const mismatched = () => assert.rejects(m.runVerification(input, signal), { code: 'CONFLICT' });
  fs.writeFileSync(path.join(project, 'ui.ets'), '');
  await mismatched();
  fs.unlinkSync(path.join(project, 'ui.ets'));
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks: [{ ...checks[0], id: 'replacement' }] }));
  await mismatched();
  assert.equal(fs.existsSync(output), false);
});
test('baselines require explicit recording and matching measurement identity', async () => {
  const measurement = { metrics: { size: { value: 100, direction: 'lower' } }, diagnostics: ['old'] };
  await assert.rejects(m.qualityBaseline(work, 'quality', { api: 26 }, measurement, 'compare'), { code: 'BASELINE_MISSING' });
  assert.equal((await m.qualityBaseline(work, 'quality', { api: 26 }, measurement, 'record')).verdict, 'recorded');
  await assert.rejects(m.qualityBaseline(work, 'quality', { api: 25 }, measurement, 'compare'), { code: 'BASELINE_INCOMPATIBLE' });
  const changed = { metrics: { size: { value: 111, direction: 'lower' } }, diagnostics: ['new'] };
  const result = await m.qualityBaseline(work, 'quality', { api: 26 }, changed, 'compare', 10);
  assert.equal(result.verdict, 'failed'); assert.equal(result.regression.length, 1); assert.deepEqual(result.diagnostics.added, ['new']);
});
test('source identity detects untracked contamination, excluding generated test output', async () => {
  const project = path.join(work, 'identity'); fs.mkdirSync(project); fs.writeFileSync(path.join(project, 'App.ets'), 'one');
  const first = await m.sourceIdentity(project); fs.mkdirSync(path.join(project, '.test')); fs.writeFileSync(path.join(project, '.test', 'report'), 'generated');
  assert.equal((await m.sourceIdentity(project)).sha256, first.sha256);
  fs.writeFileSync(path.join(project, 'untracked.ets'), 'two'); assert.notEqual((await m.sourceIdentity(project)).sha256, first.sha256);
  const shared = path.join(work, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'Index.ets'), 'before');
  const snapshot = await m.sourceIdentity(project, [shared]);
  assert.ok(snapshot.files.some(f => f.file === '../shared/Index.ets'));
  fs.writeFileSync(path.join(shared, 'Index.ets'), 'after');
  assert.notEqual((await m.sourceIdentity(project, [shared])).sha256, snapshot.sha256);
});
test('permanent evidence is complete after original artifacts are removed', async () => {
  const artifact = await m.saveArtifact('raw evidence', 'text/plain');
  const out = path.join(work, 'export');
  await m.exportEvidence(out, { verdict: 'passed', results: [{ id: 'probe', type: 'test', required: true, verdict: 'passed', elapsed_ms: 10, detail: { log_artifact: artifact.artifact_id } }] });
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.ok(manifest.files.some((f) => f.file.startsWith(artifact.artifact_id)));
  fs.unlinkSync(path.join(m.artifactDir(), `${artifact.artifact_id}.txt`));
  assert.equal(fs.readFileSync(path.join(out, `${artifact.artifact_id}.txt`), 'utf8'), 'raw evidence');
  assert.ok(fs.readFileSync(path.join(out, 'index.html'), 'utf8').includes('junit.xml'));
  await assert.rejects(m.exportEvidence(out, { results: [] }), { code: 'CONFLICT' });
});

test('evidence export treats ordinary IDs as text and publishes only complete directories', async () => {
  const directory = path.join(work, 'export-retry'), id = 'a_0123456789abcdef';
  const result = { id, type: 'entries', required: true, verdict: 'passed', elapsed_ms: 2 };
  await assert.rejects(m.exportEvidence(directory, { results: [{ ...result, detail: { missing_artifact: id } }] }), { code: 'EVIDENCE_MISSING' });
  assert.equal(fs.existsSync(directory), false);
  assert.equal(fs.readdirSync(work).some(name => name.startsWith('.deveco-evidence-')), false);
  const leaf = await m.saveArtifact('nested evidence');
  const parent = await m.saveArtifact(JSON.stringify({ screenshot: leaf.artifact_id, text: id }), 'application/json');
  await m.exportEvidence(directory, { results: [{ ...result, detail: { report_artifact: parent.artifact_id, text: id } }] });
  const keys = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')).files.map(entry => entry.file);
  assert.ok(keys.some(name => name.startsWith(leaf.artifact_id)));
  assert.ok(keys.some(name => name.startsWith(parent.artifact_id)));
  assert.equal(keys.some(name => name.startsWith(id)), false);
  const parallel = path.join(work, 'export-parallel');
  const results = await Promise.allSettled([1, 2].map(value => m.exportEvidence(parallel, { results: [], value })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok([1, 2].includes(JSON.parse(fs.readFileSync(path.join(parallel, 'report.json'), 'utf8')).value));
});
test('locks coordinate processes with different state directories and preserve nested ownership', async () => {
  const key = m.projectResource(work);
  await m.withResources([key], 'parent', async () => {
    await m.withResources([key], 'child', async () => assert.equal((await m.resourceStatus()).length, 1));
    const code = `const m=await import(${JSON.stringify(pathToFileURL(bundle).href)}); try{await m.withResources([${JSON.stringify(key)}],'other',async()=>{});process.exitCode=2}catch(e){console.log(e.code)}`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, DEVECO_STATE_DIR: path.join(work, 'other-state') } });
    let output = ''; child.stdout.on('data', (c) => output += c); const [exit] = await once(child, 'exit');
    assert.equal(exit, 0); assert.match(output, /RESOURCE_BUSY/);
  });
  assert.equal((await m.resourceStatus()).length, 0);
  await assert.rejects(m.withResources([key], 'failed', async () => { throw new Error('failure'); }));
  assert.equal((await m.resourceStatus()).length, 0);
});
test('flow reads through a project alias wait for a writer and can be cancelled without running', async () => {
  const project = fs.mkdtempSync(path.join(work, 'flows-')), alias = project + '-alias';
  fs.symlinkSync(project, alias, 'junction');
  const acquired = Promise.withResolvers(), release = Promise.withResolvers();
  const signal = AbortSignal.timeout(5000), cancel = new AbortController();
  const writer = m.withOperation('ui_flow', { action: 'delete', project }, signal, async () => {
    acquired.resolve();
    await release.promise;
  });
  const seen = [];
  const read = (action, signal) => m.withOperation('ui_flow', { action, project: alias }, signal, async () => {
    seen.push(action);
    return (await m.currentAudit())[0].resources;
  });
  let pending, catalog;
  try {
    await Promise.race([acquired.promise, writer]);
    const held = await m.resourceStatus();
    catalog = held.find(row => row.resource.startsWith('flows:'))?.resource;
    assert.ok(catalog);
    const cancelled = assert.rejects(read('list', cancel.signal), { name: 'AbortError' });
    pending = read('show', signal);
    await new Promise(resolve => setImmediate(resolve));
    cancel.abort();
    await cancelled;
    assert.deepEqual(seen, []);
    assert.deepEqual(await m.resourceStatus(), held);
  } finally {
    release.resolve();
    await writer;
  }
  assert.deepEqual(await pending, [catalog]);
  assert.deepEqual(seen, ['show']);
  assert.deepEqual(await m.resourceStatus(), []);
});
function hotProject() {
  const dir = fs.mkdtempSync(path.join(work, 'hot-')), module = path.join(dir, 'entry');
  fs.mkdirSync(path.join(dir, 'AppScope')); fs.mkdirSync(path.join(module, 'src/main/ets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'AppScope/app.json5'), JSON.stringify({ app: { bundleName: 'com.devecomcp.hot', versionName: '1.0.0', versionCode: 1 } }));
  fs.writeFileSync(path.join(dir, 'build-profile.json5'), JSON.stringify({ app: { products: [{ name: 'default' }] }, modules: [{ name: 'entry', srcPath: './entry' }] }));
  fs.writeFileSync(path.join(module, 'src/main/module.json5'), JSON.stringify({ module: { name: 'entry', type: 'entry', mainElement: 'EntryAbility', deviceTypes: ['phone'], abilities: [{ name: 'EntryAbility' }] } }));
  const baseline = path.join(module, 'build/default/intermediates/deveco-mcp-hot.json');
  fs.mkdirSync(path.dirname(baseline), { recursive: true });
  fs.writeFileSync(baseline, JSON.stringify({ module: 'entry', bundle: 'com.devecomcp.hot', target: 'baseline-device', files: {}, at: 1 }));
  return { dir, baseline, project: { root: dir, product: 'default', bundleName: 'com.devecomcp.hot', modules: [{ name: 'entry', root: module, type: 'entry', target: 'default', deviceTypes: ['phone'] }] } };
}
test('direct hot apply and reset reserve their project and recorded device', async () => {
  const p = hotProject(), signal = new AbortController().signal;
  for (const action of ['patch', 'reset_patch']) {
    const input = { action, project: p.dir, module: 'entry' };
    assert.deepEqual((await m.operationResources('run', input, signal)).keys.sort(), [m.projectResource(p.dir), 'device:baseline-device'].sort());
    assert.equal(input.target, 'baseline-device');
  }
});
test('hot apply rejects a conflicting explicit target before compiling or changing its baseline', async () => {
  const p = hotProject(), before = fs.readFileSync(p.baseline);
  await assert.rejects(m.applyHotReload(p.project, 'entry', new AbortController().signal, () => {}, { target: 'another-device' }), { code: 'CONFLICT' });
  assert.deepEqual(fs.readFileSync(p.baseline), before);
  assert.equal(fs.existsSync(path.join(p.dir, 'entry/build/config/buildConfig.json')), false);
});
test('Want values are shell-quoted and integer/line boundaries are enforced', () => {
  const args = m.wantArgs({ uri: 'demo://x?quote=\'&a=$(secret)', parameters: { n: 2, yes: true, text: 'hello world' } });
  assert.ok(args.includes('--pi') && args.includes('--pb') && args.includes('--ps'));
  assert.match(args[1], /^'/); assert.match(args[1], /'\\''/);
  assert.throws(() => m.wantArgs({ parameters: { n: 1.1 } }), { code: 'INVALID_INPUT' });
  assert.throws(() => m.wantArgs({ uri: 'x\ny' }), { code: 'INVALID_INPUT' });
});

test('partial UI checklist evidence never covers unseen requirements', () => {
  const session = { checklist: ['first', 'second'], steps: [{ n: 1, kind: 'assert', passed: true, checklist_item: 1, at: 0 }, { n: 2, kind: 'act', passed: true, checklist_item: 2, at: 0 }], reviews: [] };
  assert.deepEqual(m.missingChecklist(session), [{ checklist_item: 2, requirement: 'second' }]);
  session.reviews.push({ checklist_item: 2, outcome: 'passed', step: 3, requirement: 'second', screenshot: 'artifact' });
  assert.deepEqual(m.missingChecklist(session), []);
});

test('performance verification cannot pass missing or failed frame sampling', () => {
  const complete = { source: 'composer', verdict: 'smooth', activity_verified: true, excluded_intervals: [], sampling: { status: 'overlapping' } };
  assert.equal(m.judge('perf', complete), 'passed');
  for (const sampling of [undefined, { status: 'gaps' }, { status: 'insufficient' }]) assert.equal(m.judge('perf', { ...complete, sampling }), 'inconclusive');
  assert.equal(m.judge('perf', { ...complete, verdict: 'inconclusive' }), 'inconclusive');
  assert.equal(m.judge('perf', { ...complete, excluded_intervals: [{ duration_ms: 500 }] }), 'inconclusive');
});

test('card verification separates attachment, project assertions and owned cleanup', () => {
  const technical = { attachment_verified: true, cleanup: { removed: true, preexisting_preserved: true } };
  assert.equal(m.judge('form', technical), 'inconclusive');
  assert.equal(m.judge('form', { ...technical, project_assertions: { passed: true } }), 'passed');
  assert.equal(m.judge('form', { ...technical, project_assertions: { passed: false } }), 'failed');
  for (const cleanup of [{ removed: false, preexisting_preserved: true }, { removed: true }, { removed: true, preexisting_preserved: false }]) {
    assert.equal(m.judge('form', { ...technical, cleanup, project_assertions: { passed: true } }), 'failed');
  }
  assert.equal(m.checkNeedsDevice(m.planSchema.parse({ schema: 1, checks: [{ id: 'card', type: 'form' }] }).checks[0]), true);
});

test("a replay or deployed flow needs positive effect and final assertion evidence", () => {
  const completed = { passed: true, assertion: { passed: true }, effect_verified: true };
  for (const check of [flow => m.judge("flow", flow), flow => m.judge("deploy", { flow })]) {
    assert.equal(check(completed), "passed");
    for (const missing of [{ passed: true }, { ...completed, assertion: null }, { ...completed, effect_verified: false },
      { ...completed, assertion: { passed: true, already_satisfied: true } }, { ...completed, effect_verified: undefined }]) {
      assert.equal(check(missing), "inconclusive");
    }
    assert.equal(check({ ...completed, passed: false }), "failed");
    assert.equal(check({ ...completed, assertion: { passed: false } }), "failed");
  }
});
