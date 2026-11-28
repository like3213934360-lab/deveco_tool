// Requires the explicitly selected dedicated project and device; failures are evidence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { app, session } from '../support/acceptance.mjs';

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
