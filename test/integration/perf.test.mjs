import { temporaryDirectory } from "../support/workspace.mjs";
// FPS collection integration with isolated command evidence; no devices or runtime build required.
// Run: node --test test/integration/perf.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-perf-");
const f = globalThis.__devecoPerf = {};
const entry = path.join(work, "perf.mjs");
const m = await importFixture(entry, { stdin: { resolveDir: root, contents:
  "export * from './src/domains/perf.ts'; export { compareReports } from './src/domains/perf-compare.ts'" }, plugins: [{ name: "commands", setup(b) {
  b.onResolve({ filter: /(?:ui|device|artifacts)\.js$/ }, (a) => /domains\/perf\.ts$/.test(a.importer.replaceAll("\\", "/")) ? { path: path.basename(a.path, ".js"), namespace: "fixture" } : undefined);
  b.onLoad({ filter: /.*/, namespace: "fixture" }, (a) => ({ resolveDir: root, contents: {
    artifacts: `export async function saveArtifact(raw){globalThis.__devecoPerf.artifact=JSON.parse(raw);return {artifact_id:'diagnostic'}}`,
    ui: `import { setTimeout as delay } from 'node:timers/promises';
      export { select } from "./src/domains/ui.ts";
      export async function dumpTree(){const f=globalThis.__devecoPerf;f.reads++;return f.page?.()??[{frame:f.still?0:f.gestures}]}
      export async function acceptAgreements(){
        const f=globalThis.__devecoPerf;
        if(f.page)throw new Error('anchored sampling must not change setup');
        return {nodes:f.setup?await dumpTree():undefined,accepted:f.consent?[{kind:'agreement'}]:[]};
      }
      export function automaticActions(accepted){return accepted??[]}
      export function treeSignature(nodes){return JSON.stringify(nodes)}
      export async function act(_t,_g,signal,_exact,observation){
        const f=globalThis.__devecoPerf;signal.throwIfAborted();f.gestures++;
        if(f.page && !observation.manualSetup)throw new Error('setup still enabled');
        if(!f.composerCalls)throw new Error('sampling did not begin before gestures');
        if(_g.action!=='scroll'&&observation.nodes?.[0].frame!==(f.still?0:f.gestures-1))throw new Error('stale baseline');
        delete observation.nodes;
        if(f.failGesture)throw new Error('gesture failed');if(f.cancel)f.controller.abort();
        f.inGesture=true;
        try { if(f.gestureMs)await delay(f.gestureMs,undefined,{signal}); }
        finally { f.inGesture=false; }
        if(f.settled) observation.nodes=[{frame:f.still?0:f.gestures}];
        return {};
      }`,
    device: `export async function shell(_t,args,signal){
      const f=globalThis.__devecoPerf;signal.throwIfAborted();f.commands.push(args);
      const out={code:0,stdout:'',stderr:'',truncated:false,elapsedMs:1};
      if(args[0].includes('fpsClear'))return {...out,stdout:'The fps info of screen [Id:0] is cleared.',...f.clear};
      if(args[0].includes('composer fps')){
        const dump = value => ({...out,...value,stdout:'The fps of screen [Id:0] is:\\n'+value.stdout});
        if(!f.baselineRead){f.baselineRead=true;return dump({stdout:'999000000000',...f.baseline});}
        f.composerCalls++;if(f.inGesture)f.pollsDuringGestures++;
        return dump(typeof f.composer==='function'?await f.composer(signal):f.composer);
      }
      if(args[0]!=='SP_daemon'||args.includes('-profilerfps'))throw Error('unexpected secondary sampler');
      return {...out,stdout:args.includes('-f')?'order:1 refreshrate=60\\norder:2 pss=400':'order:1 pss=500',...f.metrics};
    }`,
  }[a.path] }));
} }] });
after(() => { fs.rmSync(work, { recursive: true, force: true }); delete globalThis.__devecoPerf; });
function reset(values = {}) {
  for (const k of Object.keys(f)) delete f[k];
  Object.assign(f, { commands: [], reads: 0, gestures: 0, composerCalls: 0, pollsDuringGestures: 0, composer: { stdout: '0\n0' }, ...values });
  return new AbortController().signal;
}
const screen = { w: 1080, h: 2400 };
// The first composer read after clear is still before the first gesture.
const during = (stdout, before = "0") => () => {
  if (!f.gestures) return { stdout: before };
  // A 60 Hz monitor has only produced the first half second at poll 2.
  return { stdout: f.composerCalls === 2 ? stdout.split("\n").slice(0, 30).join("\n") : stdout };
};
const anchored = { screen, repeat: 1, bundle: "example.app", selector: { key: "first-row" } };
const page = (patch = {}) => [{ frame: f.gestures, focused: true, window: "10", bundle: anchored.bundle, type: "Text",
  page: "home", key: f.gestures ? "later-row" : "first-row", text: "sensitive row", visible: true,
  rect: { x1: 10, y1: 40, x2: 800, y2: 180 }, ...patch },
  { type: "List", window: patch.window ?? "10", text: "", bundle: anchored.bundle, rect: { x1: 0, y1: 0, x2: 1080, y2: 2400 } }];
test("paired measurements check a unique visible start before sampling and again before input", async () => {
  for (const options of [{ bundle: undefined }, { selector: { key: "row", index: 0 } }, { selector: { bundle: "other", text: "row" } }])
    await assert.rejects(m.measureScroll("fixture", { ...anchored, ...options }, reset({ page })), { code: "INVALID_INPUT" });
  for (const render of [() => page({ bundle: "other" }), () => page({ focused: false }), () => page({ covered_by: { extent: "center" } }),
    () => page({ visible: false }), () => [...page(), ...page()], () => page({ type: "Dialog" })]) {
    await assert.rejects(m.measureScroll("fixture", anchored, reset({ page: render })), err =>
      err.code === "PERF_CAPTURE_FAILED" && err.details.action_sent === false);
    assert.equal(f.commands.length, 0);
    assert.equal(f.gestures, 0);
  }
  await assert.rejects(m.measureScroll("fixture", anchored, reset({ page: () => page({ page: f.baselineRead ? "other" : "home" }) })),
    err => err.code === "PERF_CAPTURE_FAILED" && err.details.reason === "anchor_changed" && err.details.action_sent === false);
  assert.equal(f.gestures, 0);
  await assert.rejects(m.measureScroll("fixture", anchored, reset({ page: () => page({ window: f.gestures ? "11" : "10" }) })),
    err => err.code === "PERF_CAPTURE_FAILED" && err.details.reason === "window_changed" &&
      err.details.action_sent === true && err.details.completed_gestures === 1);
  assert.equal(f.gestures, 1);
});
test("a fixed list cannot conceal different initial rows or expose cached rows outside its viewport", async () => {
  const list = (label, cached = "cached") => {
    const [header, container] = page();
    return [
      { ...header, i: 0, parent: null },
      { ...container, i: 1, parent: null, rect: { x1: 0, y1: 200, x2: 1080, y2: 1700 } },
      { ...header, i: 2, parent: 1, focused: false, key: "row", text: label, rect: { x1: 0, y1: 200, x2: 400, y2: 300 } },
      { ...header, i: 3, parent: 1, focused: false, key: "cached", text: cached, rect: { x1: 0, y1: 1750, x2: 400, y2: 1800 } },
    ];
  };
  const opts = { ...anchored, selector: { type: "List" },
    gestures: [{ action: "swipe", x: 530, y: 1400, x2: 530, y2: 480, speed: 3000 }] };
  await assert.rejects(m.measureScroll("fixture", { ...opts, selector: { key: "cached" } }, reset({ page: () => list("a") })),
    err => err.details.reason === "anchor_unverified" && err.details.action_sent === false);
  assert.equal(f.commands.length, 0);
  await assert.rejects(m.measureScroll("fixture", opts, reset({ page: () => list(f.baselineRead ? "b" : "a") })),
    err => err.details.reason === "anchor_changed" && err.details.action_sent === false);
  assert.equal(f.gestures, 0);
  const stdout = Array.from({ length: 25 }, (_, i) => String(Math.round(1e12 + i * 1e9 / 60))).join("\n");
  const measure = async (row, cached) => {
    await m.measureScroll("fixture", opts, reset({ page: () => list(row, cached), composer: during(stdout) }));
    assert.equal(JSON.stringify(f.artifact).includes("private"), false);
    return f.artifact;
  };
  const initial = await measure("private first", "private cache");
  const shifted = await measure("private second", "private cache");
  assert.throws(() => m.compareReports(initial, shifted), /visible content/);
  const refreshed = await measure("private first", "different cache");
  assert.equal(m.compareReports(initial, refreshed).metrics.avg_fps.delta, 0);
});
test("same start across window recreation is comparable without persisting anchor text", async () => {
  const stdout = Array.from({ length: 25 }, (_, i) => String(Math.round(1e12 + i * 1e9 / 60))).join("\n");
  const measure = async window => {
    const r = await m.measureScroll("fixture", anchored, reset({ page: () => page({ window }), composer: during(stdout) }));
    assert.equal(r.start.verified, true);
    assert.equal(r.activity_verified, true);
    assert.deepEqual(r.start, f.artifact.start);
    assert.equal(JSON.stringify(f.artifact).includes("sensitive row"), false);
    return f.artifact;
  };
  const comparison = m.compareReports(await measure("11"), await measure("25"));
  assert.equal(comparison.metrics.avg_fps.delta, 0);
});
test("empty FPS stays inconclusive with raw evidence and no alternate source", async () => {
  const r = await m.measureScroll("fixture", { screen, repeat: 1 }, reset());
  assert.equal(r.verdict, "inconclusive"); assert.equal(r.source, "none");
  assert.equal(r.avg_fps, undefined);
  assert.equal(r.diagnostic_artifact, "diagnostic"); assert.equal(f.gestures, 2);
  assert.ok(f.artifact.captures.some(c => c.stdout.endsWith("0\n0") && c.code === 0));
  assert.doesNotMatch(r.note, /screen did not animate|nothing scrollable/);
});
test("independent refresh and memory measurements share one initial request without replaying gestures", async () => {
  const r = await m.measureScroll("fixture", { screen, repeat: 2, bundle: "example.app" }, reset());
  assert.equal(f.gestures, 4); assert.equal(r.gestures, 4);
  assert.deepEqual(r.memory, { pss_kb_before: 400, pss_kb_after: 500, delta_kb: 100 });
  assert.deepEqual(f.commands.filter(c => c[0] === "SP_daemon"), [
    ["SP_daemon", "-N", "1", "-PKG", "example.app", "-r", "-f"],
    ["SP_daemon", "-N", "1", "-PKG", "example.app", "-r"],
  ]);
});
test("valid composer frames preserve frame statistics and verdict", async () => {
  const stdout = Array.from({ length: 61 }, (_, i) => String(Math.round(1e12 + i * 1e9 / 60))).join('\n');
  const r = await m.measureScroll('fixture', { screen, repeat: 1 }, reset({ composer: during(stdout), gestureMs: 350 }));
  assert.equal(r.source, 'composer'); assert.equal(r.verdict, 'smooth'); assert.equal(r.avg_fps, 60);
  assert.equal(r.frame_ms.p95, 16.67); assert.equal(f.gestures, 2);
  assert.deepEqual(r.reasons, []);
});
test("valid frame timestamps alone do not prove scrolling occurred", async () => {
  const stdout = Array.from({ length: 61 }, (_, i) => String(Math.round(1e12 + i * 1e9 / 60))).join('\n');
  const r = await m.measureScroll('fixture', { screen, repeat: 1 }, reset({ still: true, composer: during(stdout), gestureMs: 350 }));
  assert.equal(r.avg_fps, 60); assert.equal(r.activity_verified, false); assert.equal(r.verdict, 'inconclusive');
  assert.deepEqual(r.reasons.map(r=>r.code), ['activity_unverified']);
  assert.deepEqual(r.reasons[0].gesture_indexes, [0,1]);
  assert.deepEqual(f.artifact.reasons, r.reasons);
});
test("permission, exit and output failures preserve raw evidence and stop before gestures", async () => {
  for (const [fixture, reason] of [
    [{ composer: { code: 1, stderr: "Permission denied" } }, "permission_denied"],
    [{ metrics: { code: 127, stderr: "SP_daemon: command not found" } }, "unsupported_command"],
    [{ composer: { stdout: "fps:60|1", truncated: true } }, "output_truncated"],
    [{ composer: { stdout: "fps:60|1" } }, "unrecognized_output"],
    [{ metrics: { stdout: "order:2 refreshrate=60" } }, "unrecognized_output"],
    [{ baseline: { code: 1, stderr: "Permission denied" } }, "permission_denied"],
  ]) {
    await assert.rejects(m.measureScroll("fixture", { screen, repeat: 1, bundle: "example.app" }, reset(fixture)), err => {
      assert.equal(err.code, "PERF_CAPTURE_FAILED");
      assert.equal(err.details.reason, reason);
      assert.equal(err.details.diagnostic_artifact, "diagnostic");
      assert.equal(err.details.completed_gestures, 0);
      return true;
    });
    assert.equal(f.gestures, 0);
    const failure = Object.values(fixture)[0];
    const saved = f.artifact.captures.at(-1);
    if (failure.stderr) assert.equal(saved.stderr, failure.stderr);
    if (failure.stdout) assert.ok(saved.stdout.includes(failure.stdout));
    assert.equal(saved.code, failure.code ?? 0);
    assert.equal(f.artifact.failure.reason, reason);
  }
});
test("incomplete or failed clear evidence cannot certify stale composer timestamps", async () => {
  for (const clear of [{ code: 1 }, { truncated: true }, { stdout: "unknown command" }, { stderr: "Access denied" }, { stdout: "" }, { stdout: "unconfirmed" }]) {
    await assert.rejects(m.measureScroll("fixture", { screen, repeat: 1 }, reset({ clear })), { code: "PERF_CAPTURE_FAILED" });
    assert.equal(f.artifact.failure.stage, "frame history clear");
    assert.equal(f.gestures, 0);
    assert.equal(f.composerCalls, 0);
  }
});
test("gesture failure stops the sampler without a final read", async () => {
  await assert.rejects(m.measureScroll("fixture", { screen, repeat: 1 }, reset({ failGesture: true })), /gesture failed/);
  assert.equal(f.composerCalls, 1); assert.equal(f.artifact, undefined);
});
test("caller cancellation cancels sampling and never emits a successful result", async () => {
  reset({ cancel: true }); f.controller = new AbortController();
  await assert.rejects(m.measureScroll("fixture", { screen, repeat: 1 }, f.controller.signal));
  assert.equal(f.composerCalls, 1); assert.equal(f.artifact, undefined);
});
test("composer zero records remain diagnostic, not valid frame data", async () => {
  const r = await m.measureScroll("fixture", { screen, repeat: 1 }, reset({ composer: { stdout: "0\n0\n0\n" } }));
  assert.equal(r.verdict, "inconclusive"); assert.equal(r.diagnostics.composer.zero_records, 9);
  assert.equal(r.diagnostics.composer.reason, "all_zero_timestamps");
});
test("long gestures cannot outrun the bounded frame history between composer reads", async () => {
  const started = Date.now();
  const signal = reset({ gestureMs: 3500, composer: () => {
    const last = Math.floor((Date.now() - started) * 120 / 1000);
    const first = Math.max(0, last - 383);
    return { stdout: Array.from({ length: last - first + 1 }, (_, i) => String(Math.round(1e12 + (first + i) * 1e9 / 120))).join('\n') };
  } });
  const r = await m.measureScroll('fixture', { screen, repeat: 1 }, signal);
  assert.ok(f.pollsDuringGestures >= 5, 'sample while act() is awaiting the device');
  assert.equal(r.sampling.status, 'overlapping'); assert.deepEqual(r.sampling.gaps, []);
  assert.equal(r.verdict, 'smooth'); assert.deepEqual(r.excluded_intervals, []);
  assert.ok(r.frames >= 840, 'retain both full 3.5-second gestures, not only two 384-frame tails');
  const reads = f.artifact.captures.filter(c => c.command[0].includes('composer fps') && !c.command[0].includes('fpsClear'));
  assert.ok(reads.length < 15, 'bounded cadence, no busy loop');
  for (let i = 1; i < reads.length; i++) assert.ok(reads[i].started_ms >= reads[i - 1].finished_ms, 'no overlapping reads');
});

test("disjoint windows stay inconclusive even when the missing interval is below the long-gap threshold", async () => {
  const signal = reset({ gestureMs: 250, composer: () => ({ stdout: !f.gestures ? "0" :
    Array.from({ length: 25 }, (_, i) => String(Math.round(1e12 + (f.composerCalls - 2) * 0.45e9 + i * 1e9 / 60))).join('\n') }) });
  const r = await m.measureScroll('fixture', { screen, repeat: 1 }, signal);
  assert.equal(r.source, 'composer'); assert.deepEqual(r.excluded_intervals, []);
  assert.equal(r.sampling.status, 'gaps'); assert.equal(r.sampling.gaps[0].reason, 'non_overlapping_windows');
  assert.equal(r.verdict, 'inconclusive');
  assert.ok(r.reasons.some(r=>r.code==='sampling_incomplete'));
});

test("a composer read failure stops that sampler without retrying at the end", async () => {
  const stdout = Array.from({ length: 61 }, (_, i) => String(Math.round(1e12 + i * 1e9 / 60))).join('\n');
  const signal = reset({ gestureMs: 3000, composer: () => f.composerCalls === 1 ? { stdout } : { code: 1, stderr: 'Permission denied' } });
  await assert.rejects(m.measureScroll("fixture", { screen, repeat: 1 }, signal), { code: "PERF_CAPTURE_FAILED" });
  assert.equal(f.composerCalls, 2); assert.equal(f.gestures, 1);
  assert.equal(f.artifact.failure.reason, "permission_denied");
});

test("cancellation aborts an in-flight composer read and leaves no background polling", async () => {
  const controller = new AbortController();
  reset({ gestureMs: 3000, composer: async signal => {
    if (f.composerCalls === 1) return { stdout: '0' };
    await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { f.composerAborted = true; reject(new Error('composer aborted')); }, { once: true });
      controller.abort();
    });
  } });
  await assert.rejects(m.measureScroll('fixture', { screen, repeat: 1 }, controller.signal));
  assert.equal(f.composerAborted, true); assert.equal(f.composerCalls, 2); assert.equal(f.artifact, undefined);
});


test("timestamps resurfacing after successful clear cannot contaminate the current measurement", async () => {
  const fresh = Array.from({length: 61}, (_, i) => String(Math.round(2e12 + i * 1e9 / 60))).join('\n');
  const old = '1000000000000\n1000016666667';
  const result = await m.measureScroll('fixture', { screen, repeat: 1 }, reset({ baseline: { stdout: old }, composer: during(old + '\n' + fresh, old), gestureMs: 350 }));
  assert.equal(result.verdict, 'smooth'); assert.equal(result.frames, 61);
  assert.equal(result.diagnostics.composer.boundary.stale_timestamps, 2);
  assert.deepEqual(result.excluded_intervals, []);
  assert.ok(f.artifact.captures.some(c => c.stdout === 'The fps of screen [Id:0] is:\n' + old + '\n' + fresh), 'raw history remains available');
});

test("delayed stale frames cannot inflate the gesture window, even if the same history reappears", async () => {
  const ms = Array.from({length: 25}, (_, i) => Math.round(1e12 + i * 1e9 / 60)).join("\n");
  const result = await m.measureScroll("fixture", { screen, repeat: 1 }, reset({ composer: { stdout: ms } }));
  assert.equal(result.verdict, "inconclusive");
  assert.equal(result.diagnostics.composer.boundary.gesture_window.excluded, 25);
  assert.equal(result.diagnostics.composer.timestamps, 0);
  const window = m.gestureFrames([[100], [100, 2e9], [2e9, 20e9, 20.5e9]], [0, 800, 5000], 20);
  assert.deepEqual(window.samples, [[], [], [20e9, 20.5e9]]);
  assert.equal(window.excluded, 2);
});

test("new long gaps remain inconclusive after old timestamps are removed", async () => {
  const frames = [...Array.from({length: 20}, (_, i) => 2e12 + i * 1e9 / 60), ...Array.from({length: 20}, (_, i) => 2e12 + 2e9 + i * 1e9 / 60)];
  const result = await m.measureScroll('fixture', {screen, repeat: 1}, reset({baseline: {stdout: '1000000000000'}, gestureMs: 1200, composer: () => ({stdout: !f.gestures ? '0' : frames.slice(0, f.composerCalls < 4 ? 20 : 40).map(Math.round).join('\n')})}));
  assert.equal(result.verdict, 'inconclusive'); assert.equal(result.excluded_intervals.length, 1);
  assert.ok(result.reasons.some(r=>r.code==='unattributed_gaps'));
});


test("zero pre-run records do not prove subsequently returned timestamps are fresh", async () => {
  const stdout = Array.from({length: 61}, (_, i) => String(Math.round(2e12 + i * 1e9 / 60))).join('\n');
  const result = await m.measureScroll('fixture', {screen, repeat: 1}, reset({baseline: {stdout: '0\n0'}, composer: during(stdout)}));
  assert.equal(result.verdict, 'inconclusive');
  assert.equal(result.diagnostics.composer.boundary.error, 'no_pre_run_timestamps');
});

test("explicit gesture sequences honor repeat, preserve speed and record actual display dimensions", async () => {
  const gesture = { action: "swipe", x: 480, y: 1500, x2: 480, y2: 300, speed: 10000 };
  const screen = { w: 1260, h: 2700 };
  const result = await m.measureScroll("fixture", { gestures: [gesture], repeat: 3, screen }, reset());
  assert.equal(result.gestures, 3);
  assert.equal(f.gestures, 3);
  assert.deepEqual(f.artifact.gestures, [gesture, gesture, gesture]);
  assert.deepEqual(f.artifact.screen, screen);
});

test("settled observations save exactly one tree per gesture without reusing the previous gesture's end frame", async () => {
  const direct = await m.measureScroll("fixture", { screen }, reset());
  assert.equal(f.reads, 12);
  const reused = await m.measureScroll("fixture", { screen }, reset({ settled: true }));
  assert.equal(f.reads, 6);
  assert.deepEqual(reused.activity.map(item => item.status), direct.activity.map(item => item.status));
  assert.equal(reused.activity_verified, true);
  const prepared = await m.measureScroll("fixture", { screen }, reset({ settled: true, setup: true }));
  assert.equal(f.reads, 6);
  assert.deepEqual(prepared.activity.map(a => a.status), direct.activity.map(a => a.status));
  const changed = await m.measureScroll("fixture", { screen, repeat: 1 }, reset({ setup: true, consent: true }));
  assert.equal(changed.activity_verified, false);
  assert.ok(changed.activity.every(a => a.status === "setup_changed"));
});
