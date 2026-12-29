// Requires the explicitly selected dedicated project and device; failures are evidence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import JSON5 from 'json5';
import { app, session } from '../support/acceptance.mjs';

test('verification adds previews of importers and preserves evidence across variants', async t => {
  const { call, job, directory } = await session(t);
  const project = path.join(directory, 'PreviewGate'), page = 'entry/src/main/ets/pages/Index.ets';
  const shared = 'entry/src/main/ets/Title.ets', plan = path.join(directory, 'checks.json');
  await call('project', { action: 'create', project, app_name: 'PreviewGate', bundle_name: 'com.devecomcp.previewgate' });
  fs.writeFileSync(path.join(project, page), `import { height } from '../Title'
@Entry
@Component
struct Index {
  build() {
    Column() {
      Text('Hello').height(height)
    }.height(44)
  }
}
`);
  const change = n => fs.writeFileSync(path.join(project, shared), `export const height: number = ${n}\n`);
  change(36);
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '.');
  const base = git('write-tree');
  const variants = [{ id: 'light' }, { id: 'dark', theme: 'dark' }];
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks: [
    { id: 'direct', type: 'entries', affects: [shared] },
    { id: 'page', type: 'preview', affects: [page], options: { page: 'pages/Index', variants } },
    { id: 'other', type: 'preview', affects: ['other'], options: { page: 'pages/Other' } },
    { id: 'phone', type: 'assert', affects: [page], options: { visible: { key: 'Title' } } },
  ] }));
  for (const [n, verdict, rule] of [[40, 'passed'], [0, 'inconclusive', 'collapsed'], [80, 'failed', 'clipped']]) {
    change(n);
    const output = path.join(directory, verdict);
    const { result } = await job('project', { action: 'verify', project, plan, output, base, changed_only: true, wait: 0 });
    const report = JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8'));
    assert.equal(report.device, undefined);
    assert.equal(result.verdict, verdict, JSON.stringify(report.results));
    assert.deepEqual(result.impact, [{ id: 'page', file: page, via: shared, distance: 1 }]);
    assert.deepEqual(result.checks.map(c => [c.id, c.verdict]), [['direct','passed'], ['page',verdict], ['other','not_run'], ['phone','not_run'], ['source-integrity','passed']]);
    const summary = result.previews[0];
    assert.equal(summary.builds, 1);
    assert.equal(summary.frames, 2);
    assert.ok(summary.job_id);
    assert.deepEqual(summary.read, { tool: 'job', action: 'read', job_id: summary.job_id, artifact_ids: summary.screenshots });
    assert.deepEqual(summary.variants.map(v => v.theme), ['light', 'dark']);
    if (rule) {
      assert.equal(summary.locations.length, 1);
      const [site] = summary.locations;
      assert.equal(site.rule, rule);
      assert.equal(site.kind, n === 0 ? 'review' : 'geometry');
      assert.match(site.source, /pages\/Index\.ets\(7[:.]7\)$/);
      assert.deepEqual(site.frames, [
        { variant: 'light', step: 0, screenshot: summary.screenshots[0] },
        { variant: 'dark', step: 0, screenshot: summary.screenshots[1] },
      ]);
    }
    const frames = report.results[1].detail.samples[0].frames;
    assert.deepEqual(frames.map(f => f.artifact_id), summary.screenshots);
    for (const frame of frames) {
      assert.equal(fs.statSync(path.join(output, frame.artifact_id + '.jpg')).size, frame.bytes);
      if (n === 0) assert.equal(frame.layout.review[0].rule, 'collapsed');
      if (n === 80) assert.equal(frame.layout.geometry[0].rule, 'clipped');
    }
  }
});

test('local verification checks all registered pages in batches and isolates an explicit edit', async t => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, 'LocalGate');
  await call('project', { action: 'create', project, app_name: 'LocalGate', bundle_name: 'com.devecomcp.localgate' });
  const run = (options = {}) => job('project', { action: 'verify', project, ...options, wait: 0 });
  const src = path.join(project, 'entry/src/main'), module = path.join(project, 'entry/oh-package.json5');
  const original = fs.readFileSync(module);
  fs.writeFileSync(module, JSON.stringify({ name: 'entry', dependencies: { 'not-installed': '1.0.0' } }));
  const missing = await raw('project', { action: 'verify', project });
  assert.equal(missing.data.error.code, 'DEPENDENCIES_MISSING');
  assert.equal(fs.existsSync(path.join(project, 'oh_modules')), false);
  assert.equal(fs.existsSync(path.join(project, 'oh-package-lock.json5')), false);
  fs.writeFileSync(module, original);
  const pages = ['pages/Index'];
  for (let i = 2; i <= 13; i++) {
    pages.push('pages/Page' + i);
    fs.writeFileSync(path.join(src, 'ets', pages.at(-1) + '.ets'), `@Entry
@Component
struct Page${i} {
  build() {
    Column() {
      Text('Page ${i}')
    }
  }
}
`);
  }
  const profile = path.join(src, 'resources/base/profile/main_pages.json');
  fs.writeFileSync(profile, JSON.stringify({ src: Array.from({ length: 1189 }, (_, i) => 'pages/Page' + i) }));
  const limit = await raw('project', { action: 'verify', project });
  assert.equal(limit.data.error.code, 'INVALID_INPUT');
  assert.deepEqual(limit.data.error.details, { planned: 1189, checks: 101, limit: 100, measured: 0 });
  fs.writeFileSync(profile, JSON.stringify({ src: pages }));
  const { result, job_id: parentId } = await run();
  assert.equal(result.scope, 'local');
  assert.equal(result.verdict, 'passed', JSON.stringify(result));
  assert.equal(result.evidence, undefined);
  assert.equal(result.coverage.registered, 13);
  assert.equal(result.coverage.planned, 13);
  assert.equal(result.coverage.measured, 13);
  assert.equal(result.coverage.remaining, 0);
  assert.deepEqual(result.previews.map(p => p.frames), [12, 1]);
  assert.deepEqual(result.previews.flatMap(p => p.variants.map(v => v.page)), pages);
  const last = result.previews[1].screenshots[0];
  const { tool, ...read } = result.previews[1].read;
  assert.equal(tool, 'job');
  assert.ok(parentId && read.job_id && read.job_id !== parentId);
  assert.equal(read.job_id, result.previews[1].job_id);
  assert.equal(read.artifact_id, last);
  const saved = await raw(tool, read);
  assert.equal(saved.images.length, 1);
  const mismatch = await raw(tool, { ...read, job_id: parentId });
  assert.equal(mismatch.data.error.code, 'INVALID_INPUT');
  assert.equal(fs.existsSync(path.join(project, '.git')), false);
  assert.equal(fs.existsSync(path.join(project, '.arkpilot')), false);
  const edited = 'entry/src/main/ets/pages/Page13.ets';
  const narrow = (await run({ files: [edited] })).result;
  assert.equal(narrow.scope, 'local-changes');
  assert.equal(narrow.verdict, 'passed');
  assert.equal(narrow.coverage.measured, 1);
  assert.equal(narrow.previews[0].variants[0].page, 'pages/Page13');
  fs.appendFileSync(path.join(project, edited), '\nconst broken: number = "invalid"\n');
  const failed = (await run({ files: [edited] })).result;
  assert.equal(failed.verdict, 'failed');
  assert.equal(failed.coverage.remaining, 1);
  assert.equal(failed.checks.find(c => c.type === 'diagnostics').verdict, 'failed');
  assert.equal(failed.checks.find(c => c.type === 'preview').verdict, 'failed');
});

test('verification runs real Code Linter and API scanner into one report', async (t) => {
  const { call, job, directory } = await session(t);
  const project = path.join(directory, 'static'), file = 'entry/src/main/ets/pages/StaticProbe.ets';
  await call('project', { action: 'create', project, app_name: 'StaticProbe', bundle_name: 'com.devecomcp.staticprobe' });
  fs.writeFileSync(path.join(project, file), 'export const value: number = 42;\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  execFileSync('git', ['add', '--', file], { cwd: project });
  const { versions } = await call('code', { action: 'api_versions' });
  assert.ok(versions.length >= 2);
  const plan = path.join(directory, 'checks.json');
  const verify = async (name, checks) => {
    const output = path.join(directory, name);
    fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks }));
    await job('project', { action: 'verify', project, plan, output, wait: 0 });
    return JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8'));
  };
  const api = { id: 'api', type: 'api_scan', options: { files: [file], from: versions[0], to: versions.at(-1) } };
  const report = await verify('report', [{ id: 'lint', type: 'lint', options: { file } }, api]);
  assert.equal(report.verdict, 'passed', JSON.stringify(report.results));
  for (const id of ['lint', 'api']) {
    const entry = report.results.find(r => r.id === id);
    assert.equal(entry.verdict, 'passed');
    assert.equal(entry.detail.samples[0].exit_code, 0);
    assert.ok(entry.detail.samples[0].report_artifact);
    assert.equal(entry.detail.measurement.metrics.findings.value, 0);
  }
  fs.writeFileSync(path.join(project, file), 'export async function misuse(): Promise<void> { await 1; }\n');
  for (const required of [true, false]) {
    const lint = await verify(required ? 'required-lint' : 'advisory-lint', [
      { id: 'lint', type: 'lint', required, options: { file }, max: { findings: 0 } }, api,
    ]);
    assert.equal(lint.verdict, required ? 'failed' : 'passed', JSON.stringify(lint.results));
    assert.equal(lint.results[0].verdict, 'failed');
    assert.ok(lint.results[0].detail.samples[0].issues.some(issue => issue.rule === '@typescript-eslint/await-thenable'));
  }
});

test('verification carries the selected product through stop, launch and report export', async (t) => {
  const { call, job, project, target, directory, defer } = await app(t);
  await job('run', { action: 'build_run', project, target, run_mode: 'full', wait: 0 });
  const profile = path.join(project, 'build-profile.json5'), original = fs.readFileSync(profile);
  const modified = JSON5.parse(original.toString());
  const params = modified.app.products.find(product => product.name === 'default');
  assert.ok(params, 'Select a dedicated test project with the default product');
  params.name = 'reviewSelected';
  modified.app.products.push({ ...params, name: 'reviewOther' });
  assert.equal(new Set(modified.app.products.map(p => p.name)).size, modified.app.products.length);
  for (const mod of modified.modules) for (const item of mod.targets ?? [])
    if (item.applyToProducts?.includes('default')) item.applyToProducts = item.applyToProducts.map(p => p === 'default' ? 'reviewSelected' : p);
  fs.writeFileSync(profile, JSON.stringify(modified, null, 2));
  defer(() => fs.writeFileSync(profile, original));
  const selected = await call('project', { action: 'info', project, product: 'reviewSelected' });
  assert.equal(selected.product, 'reviewSelected');
  const plan = path.join(directory, 'product-plan.json'), output = path.join(directory, 'product-report');
  const id = 'a_0123456789abcdef';
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks: [{ id, type: 'launch', max: { launch_check_ms: 30000 } }] }));
  await job('project', { action: 'verify', project, target, product: 'reviewSelected', plan, output, wait: 0 });
  const report = JSON.parse(fs.readFileSync(path.join(output, 'report.json'), 'utf8'));
  const launch = report.results.find(result => result.id === id);
  assert.equal(launch.detail.samples[0].started, true, JSON.stringify(launch));
  assert.ok(fs.existsSync(path.join(output, 'manifest.json')));
});

test('verification: real SDK accounting and permanent acceptance gate', async (t) => {
  const { call, job, project, target, directory, receipt } = await app(t);
  await t.test('local-positive-negative-and-coverage', async () => {
    const passed = await job('project', { action: 'test', project, kind: 'local', scope: ['Acceptance#addition'], expected_tests: 1, wait: 0 });
    receipt('local-positive.json', passed); assert.equal(passed.result.verdict, 'passed'); assert.equal(passed.result.counts.passed, 1); assert.ok(passed.result.results[0].coverage.artifact_id);
    const failed = await job('project', { action: 'test', project, kind: 'local', scope: ['Acceptance#negative'], expected_tests: 1, wait: 0 });
    receipt('local-negative.json', failed); assert.equal(failed.result.verdict, 'failed'); assert.equal(failed.result.counts.failed, 1);
  });
  await t.test('instrument-positive-and-coverage', async () => {
    const result = await job('project', { action: 'test', project, target, kind: 'instrument', scope: ['Acceptance#addition'], expected_tests: 1, allow_data_reset: true, wait: 0 });
    receipt('instrument.json', result); assert.equal(result.result.verdict, 'passed'); assert.equal(result.result.counts.passed, 1);
  });
  await t.test('instrument-execution-without-coverage', async () => {
    const result = await job('project', { action: 'test', project, target, kind: 'instrument', coverage: false, scope: ['Acceptance#addition'], expected_tests: 1, allow_data_reset: true, wait: 0 });
    receipt('instrument-without-coverage.json', result); assert.equal(result.result.verdict, 'passed'); assert.equal(result.result.counts.passed, 1);
    assert.equal(result.result.results[0].coverage, undefined);
  });
  await t.test('plan-build-test-deploy-assert-crash', async () => {
    const plan = path.join(directory, 'verify.json');
    fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks: [
      { id: 'build', type: 'build', options: { clean: true } },
      { id: 'local', type: 'test', options: { kind: 'local', scope: ['Acceptance#addition'], expected_tests: 1 } },
      { id: 'deploy', type: 'deploy' },
      { id: 'screen', type: 'assert', options: { visible: { key: 'HelloWorld' } } },
      { id: 'crash', type: 'crash', options: { since_minutes: 5 } },
      { id: 'entries', type: 'entries' },
    ] }, null, 2));
    const result = await job('project', { action: 'verify', project, target, plan, output: path.join(directory, 'evidence'), wait: 0 });
    receipt('verify.json.result', result); assert.equal(result.result.verdict, 'passed');
    const manifest = JSON.parse(fs.readFileSync(result.result.evidence.manifest, 'utf8')); assert.ok(manifest.files.some((f) => f.file === 'junit.xml'));
  });
});
