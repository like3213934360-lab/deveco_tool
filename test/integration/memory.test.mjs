import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect, waitJob } from '../support/mcp.mjs';
import { workspace } from '../support/workspace.mjs';
import { zipFixture } from '../support/zip.mjs';

// The isolated MCP child launches Node as mem-analyzer. Only its three native subcommands run this fixture.
const preload = String.raw`
const fs = require('node:fs'), path = require('node:path');
const kind = path.basename(process.argv[1] ?? '');
if (['trace', 'tshandle', 'jsleak'].includes(kind) && path.basename(process.argv0).replace(/\.exe$/i, '') === 'mem-analyzer') {
  const [input, ...args] = process.argv.slice(2);
  const arg = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const stem = path.parse(input).name, format = arg('-f'), out = path.join(arg('-d'), stem);
  fs.appendFileSync(process.env.MEMORY_TEST_LOG, JSON.stringify({ kind, input, args, pid: process.pid }) + '\n');
  if (stem === 'sleep') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000); process.exit(2); }
  if (stem === 'failed') { console.error('cannot decode capture'); process.exit(2); }
  if (stem === 'failed-empty') { console.error('No records found'); process.exit(2); }
  if (stem === 'native-empty' || stem === 'native-fatal') {
    console.error('[ERROR] Error: No records found in native_hook_statistic');
    if (stem === 'native-fatal') console.error('[FATAL] could not read input');
    process.exit(1);
  }
  if (stem === 'empty') { console.error('No records found'); process.exit(0); }
  fs.mkdirSync(out, { recursive: true });
  const base = arg('-b'), name = base ? path.parse(base).name + '-vs-' + stem : stem;
  const report = format === 'html' ? '<html><body>' + name + '</body></html>' :
    JSON.stringify({content:{summary:{input, kind}, topSymbols:[{name:'内存分配', size:64}]}});
  fs.writeFileSync(path.join(out, name + '.' + format), stem === 'malformed' ? '{' : report);
  if (kind === 'tshandle') fs.writeFileSync(path.join(out, 'addr_anomaly.txt'), 'address without mapping');
  process.exit(0);
}
`;

test('offline memory analysis runs native subcommands as cancellable MCP jobs and preserves their reports', async t => {
  const work = workspace('memory'), dir = work.directory;
  const binary = path.join(dir, process.platform === 'win32' ? 'mem-analyzer.exe' : 'mem-analyzer');
  const setup = path.join(dir, 'native fixture.cjs'), log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(setup, preload);
  fs.writeFileSync(log, '');
  const client = connect({ DEVECO_MEM_ANALYZER_HOME: dir, DEVECO_STATE_DIR: path.join(dir, 'state'),
    DEVECO_COORDINATION_DIR: path.join(dir, 'locks'), DEVECO_CONFIG: path.join(dir, 'none.json'),
    NODE_OPTIONS: '--require ' + JSON.stringify(setup), MEMORY_TEST_LOG: log });
  t.after(async () => { try { await client.close(); } finally { work.remove(); } });
  await client.initialize();
  const call = async (tool, input) => (await client.call(tool, input)).data;
  const analyze = async (memory, args = {}) => waitJob(call, await call('device', { action: 'memory', memory, wait: 0, ...args }));
  const read = async id => (await call('job', { action: 'read', artifact_id: id })).content;
  const invocations = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const file = (name, bytes) => { const filename = path.join(dir, name); fs.writeFileSync(filename, bytes); return filename; };
  const trace = file('trace sample.htrace', 'OHOSPROF-one'), another = file('second.htrace', 'OHOSPROF-two');
  const snapshot = file('snapshot.heapsnapshot', '{}'), baseline = file('base.heapsnapshot', '{}');
  for (const kind of ['trace', 'tshandle']) {
    const empty = await analyze({ kind, inputs: [] });
    assert.equal(empty.status, 'succeeded', JSON.stringify(empty));
    assert.deepEqual(empty.result.results, []);
  }
  // Windows CI does not require symlink privileges. POSIX preserves the real Node installation's shared-library paths.
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, binary);
  else fs.symlinkSync(process.execPath, binary);

  const leaklist = file('leak definitions', 'fixture');
  const parse = { kind: 'trace', inputs: [another, trace], parse_only: true, top_n: 3, category: 'dma', so_dir: dir, leaklist };
  const first = await analyze(parse, { request_key: 'repeat-memory' });
  assert.equal(first.status, 'succeeded', JSON.stringify(first));
  assert.deepEqual(first.result.results.map(row => row.input), parse.inputs);
  for (const row of first.result.results) {
    const content = await read(row.report_artifact);
    assert.equal(row.bytes, Buffer.byteLength(content));
    assert.equal(fs.readFileSync(row.report_file, 'utf8'), content);
    assert.deepEqual(JSON.parse(content).content.summary, { input: row.input, kind: 'trace' });
    assert.equal(JSON.parse(content).content.topSymbols[0].name, '内存分配');
  }
  assert.equal((await analyze(parse, { request_key: 'repeat-memory' })).job_id, first.job_id);
  const traceCalls = invocations();
  assert.equal(traceCalls.length, 2);
  for (const { args } of traceCalls) {
    assert.equal(args[args.indexOf('-f') + 1], 'json');
    assert.equal(args[args.indexOf('-n') + 1], '3');
    assert.equal(args[args.indexOf('-c') + 1], 'dma');
    assert.equal(args[args.indexOf('-S') + 1], dir);
    assert.equal(args[args.indexOf('-l') + 1], leaklist);
    assert.ok(args.includes('-p') && !args.includes('-s'));
  }

  const archive = file('handles.zip', zipFixture({ 'capture.rawheap': 'fixture' }));
  const sourcemap = file('sourceMaps.map', '{}'), namecache = file('nameCache.json', '{}');
  const handles = await analyze({ kind: 'tshandle', inputs: [archive], sourcemap, namecache });
  assert.equal(handles.status, 'succeeded', JSON.stringify(handles));
  const handle = handles.result.results[0];
  assert.equal(await read(handle.report_artifact), '<html><body>handles</body></html>');
  assert.equal(await read(handle.auxiliary_artifacts[0].artifact_id), 'address without mapping');
  const handleArgs = invocations().at(-1).args;
  assert.equal(handleArgs[handleArgs.indexOf('--sourcemap') + 1], sourcemap);
  assert.equal(handleArgs[handleArgs.indexOf('--namecache') + 1], namecache);
  const comparison = await analyze({ kind: 'jsleak', inputs: [snapshot], baseline, mode: 'top-chain' });
  assert.equal(comparison.status, 'succeeded', JSON.stringify(comparison));
  assert.equal(await read(comparison.result.results[0].report_artifact), '<html><body>base-vs-snapshot</body></html>');
  const { args } = invocations().at(-1);
  assert.equal(args[args.indexOf('-m') + 1], 'top-chain');

  for (const memory of [{ kind: 'jsleak', inputs: [] }, { kind: 'jsleak', inputs: [snapshot, baseline] },
    { kind: 'trace', inputs: [snapshot] }, { kind: 'tshandle', inputs: [trace] }, { kind: 'trace', inputs: [trace], mode: 'top-chain' }]) {
    const rejected = await analyze(memory);
    assert.equal(rejected.error?.code, 'INVALID_INPUT', JSON.stringify(rejected));
  }
  assert.equal(invocations().length, 4, 'invalid input must not start the analyzer');
  const noRecords = ['empty', 'native-empty'].map(stem => file(stem + '.htrace', 'OHOSPROF'));
  const zero = await analyze({ kind: 'trace', inputs: noRecords, category: 'dma', scope: 'system-only' });
  assert.equal(zero.status, 'succeeded', JSON.stringify(zero));
  for (const entry of zero.result.results) {
    assert.equal(entry.records, 0);
    assert.equal(entry.report_artifact, undefined);
  }
  const scopeArgs = invocations().at(-1).args;
  assert.equal(scopeArgs[scopeArgs.indexOf('-s') + 1], 'system-only');
  for (const stem of ['malformed', 'failed', 'failed-empty', 'native-fatal']) {
    const bad = file(stem + '.htrace', 'OHOSPROF');
    const failed = await analyze({ kind: 'trace', inputs: [bad, another], format: 'json' });
    assert.equal(failed.status, 'failed', JSON.stringify(failed));
    assert.equal(failed.error.code, 'PROFILER_FAILED');
    const [failure, success] = failed.error.details.results;
    assert.equal(failure.input, bad);
    assert.equal(failure.error.code, 'PROFILER_FAILED');
    assert.equal(JSON.parse(await read(success.report_artifact)).content.summary.input, another);
  }
  const asleep = file('sleep.htrace', 'OHOSPROF');
  const active = await call('device', { action: 'memory', memory: { kind: 'trace', inputs: [asleep] }, wait: 0 });
  try {
    const until = Date.now() + 10000;
    while (!invocations().some(c => c.input === asleep) && Date.now() < until) await delay(20);
    assert.ok(invocations().some(c => c.input === asleep), 'native analysis process started');
  } finally { await call('job', { action: 'cancel', job_id: active.job_id }); }
  assert.equal((await waitJob(call, await call('job', { action: 'status', job_id: active.job_id }))).status, 'cancelled');
  const sleeper = invocations().find(c => c.input === asleep);
  assert.equal(fs.existsSync(path.dirname(sleeper.args[sleeper.args.indexOf('-d') + 1])), false);
});
