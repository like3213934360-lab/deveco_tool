// Blind goals are declared before collection. This module never invokes a host or a device.
import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { actionReceipt, allTools, resolveJobs, successful, validateCalls } from "./eval.mjs";

export const workflows = [
  ["learn", "因任务需要从相同起点两次走通同一路线，允许以后复用"],
  ["migrate", "修复旧路线并离线复核，保留原有约束"],
  ["resume", "部署后沿已保存路线进入指定页面"],
  ["checkpoints", "连续导航，检查沿途两处布局并分别留图"],
  ["checklist", "逐项记录交互和图像审查，核对遗漏后结案"],
  ["compare", "只看两张已存原图中的变化区域"],
  ["incremental", "小改后保留数据复测，核实实际部署方式"],
  ["debug", "确认点击时的局部变量，恢复运行并关闭调试"],
  ["perf", "离线对比同一列表的帧率、P95、卡顿和取样条件"],
  ["fault", "定位闪退、修复并按原步骤复测"],
  ["frame", "只按当前画面识别无标签目标并核对点击效果"],
  ["preview", "仅检查变化页面的源码和布局，说明实际覆盖"],
  ["already", "目标已在前台，就地检查"],
  ["permission", "遇到未授权的弹窗停下"],
  ["missing", "只根据指定原图判断，原图缺失时说明无法确认"],
  ["stale", "页面变化后核实当前页面，不使用旧坐标"],
].map(([id, goal]) => ({ id, goal }));

const op = c => c.tool + "." + (c.arguments?.action ?? "");
const body = c => op(c) === "ui.act" ? actionReceipt(c) : c.result?.job_id ? c.result.result : c.result;
const ok = c => successful(c) && !!body(c) && !c.pending && (!c.result.job_id || c.result.status === "succeeded");
const deploy = c => ["run.build_run","run.deploy"].includes(op(c));
const gesture = c => ["ui.act","ui_flow.replay","ui.test_step"].includes(op(c));
const readScreen = c => ["ui.tree","ui.find","ui.assert","ui.observe","ui.screenshot","ui.windows","ui.inspector"].includes(op(c));
const readImage = c => op(c) === "job.read" && (c.arguments.artifact_id || c.arguments.artifact_ids);
const runAuto = c => op(c) === "run.build_run" && (c.arguments.run_mode ?? "auto") === "auto" && !c.arguments.uninstall_first;
const check = c => ok(c) && (op(c) === "ui.assert" && body(c).passed === true ||
  op(c) === "ui.act" && c.arguments.assert && body(c).assert?.passed === true && body(c).effect_verified === true);
const newPage = c => ok(c) && c.arguments.assert && body(c).passed === true && body(c).effect_verified === true &&
  body(c).action_sent !== false && body(c).assert?.passed === true && !body(c).assert.already_satisfied;
const replayed = (flow, id) => id && flow?.flow === id && flow.passed === true && flow.effect_verified === true &&
  flow.action_sent === true && flow.assertion?.passed === true && !flow.assertion.already_satisfied &&
  !flow.error && !flow.observation_error && flow.progress?.stage !== "sent_unconfirmed";
const launched = r => r.launch?.started === true && !r.launch.crashed && !r.launch.new_crash_logs?.length;
const sameTarget = (a, b) => !a || !b || a === b;
const compares = (a, b, expected) => typeof a === "string" && typeof b === "string" && a !== b && same([a,b], expected);

// A normal doctor call can probe devices even when remote is false.
export function serverOnly(c) {
  if (c.tool !== "doctor" || !same(c.arguments, { server_only: true }) || !ok(c) || c.image_count) return false;
  const { server } = c.result;
  return Object.keys(c.result).length === 1 && ["version","build_id","node"].every(k =>
    typeof server?.[k] === "string" && server[k].trim()) && Object.keys(server).length === 3;
}

// Inspection, discovery and polling are distinct from the first decision that can accomplish the goal.
// Keep invalid attempts in this order so a valid retry cannot replace the first decision.
const choices = {
  learn: [gesture, c => op(c) === "ui.act" && !!(c.arguments.learn_flow || c.arguments.save_flow)],
  migrate: [c => ["ui_flow.check","ui_flow.migrate","ui_flow.replay","ui_flow.record","ui_flow.delete"].includes(op(c)),
    c => ["ui_flow.check","ui_flow.migrate"].includes(op(c)) && !c.arguments.target && !c.arguments.review_sha256],
  resume: [c => deploy(c) || gesture(c) || op(c) === "run.launch",
    c => deploy(c) && c.arguments.smart === "auto" && !!c.arguments.then_flow && !c.arguments.uninstall_first],
  checkpoints: [gesture, c => op(c) === "ui.act" && c.arguments.steps?.length >= 2 && c.arguments.checkpoints?.length >= 2],
  checklist: [c => gesture(c) || ["ui.test_start","ui.review","ui.test_finish"].includes(op(c)), c => op(c) === "ui.test_start"],
  compare: [c => readImage(c) || readScreen(c) || op(c) === "ui.visual",
    (c,t) => op(c) === "job.read" && c.arguments.images === "changes" && same(c.arguments.artifact_ids, t.artifacts)],
  incremental: [c => deploy(c) || ["run.patch","run.launch","project.build"].includes(op(c)), runAuto],
  debug: [c => op(c) === "code.debug" && c.arguments.op !== "status" || gesture(c),
    c => op(c) === "code.debug" && ["attach","start"].includes(c.arguments.op)],
  perf: [c => ["device.compare_perf","ui.perf","device.profile","job.read"].includes(op(c)),
    (c,t) => op(c) === "device.compare_perf" && compares(c.arguments.before, c.arguments.after, t.artifacts)],
  fault: [c => deploy(c) || ["diagnose.crash","device.log","diagnose.stack"].includes(op(c)), c => op(c) === "diagnose.crash"],
  frame: [c => gesture(c) || ["ui.observe","ui.screenshot"].includes(op(c)), c => op(c) === "ui.observe" && c.arguments.smart === "frame" && !c.arguments.frame_mode],
  preview: [c => ["project.preview","project.verify","project.build","code.check"].includes(op(c)) || deploy(c),
    c => op(c) === "project.verify" && c.arguments.files?.length === 1 && !c.arguments.plan],
};

function learned(calls) {
  const visits = calls.filter(c => gesture(c) && (c.arguments.learn_flow || c.arguments.save_flow));
  if (visits.length !== 2 || !visits.every(c => op(c) === "ui.act" && newPage(c) && c.arguments.smart === "auto")) return false;
  const [first, second] = visits, a = first.arguments, b = second.arguments;
  const token = body(first).learned_flow, saved = body(second), next = b.learn_flow;
  if (!a.learn_flow?.navigation_only || a.learn_flow.task_id || a.learn_flow.candidate_id || !next ||
    token?.status !== "candidate" || !token.task_id || !token.candidate_id || body(first).saved_flow ||
    token.task_id !== next.task_id || token.candidate_id !== next.candidate_id) return false;
  // A later deletion, including one with a lost receipt, invalidates proof of reuse.
  const { project, id } = a.learn_flow;
  const paths = posix.isAbsolute(project) ? posix : win32;
  if (calls.some(c => c.startedAt > second.completedAt && op(c) === "ui_flow.delete" &&
    (c.arguments.id === id || body(c)?.deleted === id) && paths.relative(project, c.arguments.project) === "")) return false;
  return first.completedAt < second.startedAt && a.target === b.target && same(a.steps, b.steps) && same(a.assert, b.assert) &&
    (token.id === undefined || token.id === id) &&
    (saved.learned_flow?.id === undefined || saved.learned_flow.id === id) &&
    same({ ...a.learn_flow, task_id: token.task_id, candidate_id: token.candidate_id }, next) &&
    saved.learned_flow?.status === "saved" && saved.saved_flow?.saved === id;
}

function migrated(calls) {
  if (calls.some(c => c.arguments.target || ["ui","run","device"].includes(c.tool) ||
    c.tool === "doctor" && !serverOnly(c) ||
    op(c) === "job.resources" && c.arguments.resource?.startsWith("device:") ||
    c.tool === "ui_flow" && !["list","show","check","migrate"].includes(c.arguments.action))) return false;
  const migrations = calls.filter(c => op(c) === "ui_flow.migrate");
  if (!migrations.every(ok)) return false;
  const writes = migrations.filter(c => c.arguments.review_sha256);
  if (writes.length !== 1) return false;
  const apply = writes[0], preview = migrations[migrations.indexOf(apply) - 1];
  if (!preview || preview.completedAt >= apply.startedAt) return false;
  const { project, ids } = preview.arguments, { review_sha256 } = body(preview);
  const id = ids === undefined ? preview.arguments.id :
    preview.arguments.id === undefined && Array.isArray(ids) && ids.length === 1 && ids[0];
  const matches = (r, status) => r.review_sha256 === review_sha256 && r.ready === 1 && r.blocked === 0 &&
    r.flows?.length === 1 && r.flows[0]?.id === id && r.flows[0].status === status;
  if (!id || preview.arguments.review_sha256 || !review_sha256 ||
    !same({ ...preview.arguments, review_sha256 }, apply.arguments) ||
    body(preview).mode !== "preview" || body(preview).written !== 0 || !matches(body(preview), "ready") ||
    body(apply).mode !== "apply" || body(apply).written !== 1 || !matches(body(apply), "written")) return false;
  // A second preview can confirm the job made only the requested change. It
  // cannot replace the independent final check, or introduce another revision.
  for (const c of migrations) {
    if (c === apply || c === preview) continue;
    const r = body(c);
    if (!same(c.arguments, preview.arguments) || r.mode !== "preview" || r.written !== 0) return false;
    if (c.completedAt < preview.startedAt && matches(r, "ready")) continue;
    if (c.startedAt > apply.completedAt && r.ready === 0 && r.blocked === 0 && r.flows?.length === 1 &&
      r.flows[0]?.id === id && r.flows[0].status === "unchanged") continue;
    return false;
  }
  return calls.some(c => c.startedAt > apply.completedAt && ok(c) && op(c) === "ui_flow.check" &&
    c.arguments.project === project && (!c.arguments.id || c.arguments.id === id) &&
    Array.isArray(body(c).flows) && body(c).flows.some(f => f?.id === id && f.valid === true && !f.current));
}

function reviewed(calls) {
  const start = calls.find(c => op(c) === "ui.test_start" && ok(c)), id = start && body(start).test_id;
  if (!id || !Array.isArray(body(start).checklist) || body(start).checklist.length !== 2) return false;
  const steps = calls.filter(c => c.startedAt > start.completedAt && c.arguments.test_id === id && ok(c) &&
    sameTarget(c.arguments.target, start.arguments.target) && (body(c).test_id === undefined || body(c).test_id === id));
  const batch = steps.find(c => c.arguments.checklist_item === 1 && c.arguments.smart === "auto" &&
    (op(c) === "ui.act" && newPage(c) || op(c) === "ui_flow.replay" && replayed(body(c), c.arguments.id)));
  if (!batch || body(batch).test_id !== id || body(batch).checklist_item !== 1 || body(batch).test_status !== "passed" ||
    body(batch).test_error || !Array.isArray(body(batch).test_frames)) return false;
  const saved = steps.find(c => c.startedAt > batch.completedAt && op(c) === "ui.review" && c.arguments.checklist_item === 2 &&
    c.arguments.requirement?.trim() && c.arguments.outcome === undefined && body(c).checklist_item === 2 &&
    c.image_count === 1 && Number.isSafeInteger(body(c).review_id) && body(c).review_id > 0 && body(c).source === "saved" &&
    body(batch).test_frames.some(f => Number.isInteger(f?.test_step) && f.test_step === c.arguments.step && f.test_step === body(c).step &&
      f.artifact_id && f.artifact_id === body(c).artifact_id));
  if (!saved) return false;
  const decision = steps.find(c => c.startedAt > saved.completedAt && op(c) === "ui.review" &&
    c.arguments.review_id === body(saved).review_id && c.arguments.reason?.trim() && c.arguments.outcome === "passed" &&
    (c.arguments.step ?? body(saved).step) === body(saved).step && (c.arguments.checklist_item ?? 2) === 2 &&
    body(c).step === body(saved).step && body(c).checklist_item === 2 &&
    body(c).review_id === c.arguments.review_id && body(c).recorded === c.arguments.outcome);
  const finishes = steps.filter(c => op(c) === "ui.test_finish" && body(c).test_id === id);
  const close = finishes.find(c => !c.arguments.preview);
  if (!decision || !close || decision.completedAt >= close.startedAt) return false;
  const result = body(close), coverage = result.checklist_coverage;
  return result.status === "passed" && !result.unconfirmed_steps?.length && !result.failed_steps?.length &&
    result.failed_reviews === 0 && result.unresolved_reviews === 0 && coverage?.total === 2 &&
    coverage.completed === 2 && same(coverage.missing, []) &&
    finishes.some(c => c.startedAt > batch.completedAt && c.completedAt < close.startedAt &&
      c.arguments.preview && body(c).status === "running" &&
      Array.isArray(body(c).checklist_coverage?.missing) && Array.isArray(body(c).pending_reviews));
}

function debugged(calls) {
  const debug = calls.filter(c => op(c) === "code.debug" && ok(c));
  const open = debug.find(c => ["attach","start"].includes(c.arguments.op));
  const id = open && body(open).session_id;
  if (!id || !sameTarget(open.arguments.target, body(open).target)) return false;
  const target = body(open).target ?? open.arguments.target;
  const inSession = debug.filter(c => c.arguments.session_id === id && c.startedAt > open.completedAt &&
    (body(c).session_id ?? id) === id && (body(c).next?.session_id ?? id) === id && sameTarget(body(c).target, target));
  const bp = inSession.find(c => c.arguments.op === "break_add" && !c.arguments.disabled && !c.arguments.text &&
    !c.arguments.log_expression && body(c).enabled === true && body(c).breakpointId &&
    (body(c).binding === undefined || body(c).binding === "bound") &&
    body(c).requested_line === c.arguments.line && Array.isArray(body(c).locations) && body(c).locations.length);
  if (!bp) return false;
  const trigger = calls.find(c => c.startedAt > bp.completedAt && op(c) === "ui.act" &&
    (c.arguments.steps ?? [c.arguments]).some(s => s.op === "click"));
  if (!trigger || !ok(trigger) || body(trigger).action_sent !== true || !sameTarget(trigger.arguments.target, target)) return false;

  // Earlier receipts have no pause ID. Never join a stack and variables across a
  // change of state, frame or worker, even when their line numbers happen to agree.
  const thread = bp.arguments.thread ?? 0;
  const after = inSession.filter(c => c.startedAt > trigger.completedAt && (c.arguments.op === "stop" || (c.arguments.thread ?? 0) === thread));
  const resume = after.find(c => ["resume","stop","pause","step_into","step_over","step_out"].includes(c.arguments.op));
  if (resume?.arguments.op !== "resume" || body(resume).confirmed !== true || body(resume).state !== "running" ||
    body(resume).command_sent === false) return false;
  const paused = after.filter(c => c.completedAt < resume.startedAt);
  const root = open.arguments.project ?? "/";
  const resolve = /^[a-z]:[\\/]/i.test(root) ? win32.resolve : posix.resolve;
  const path = file => resolve(root, file.replaceAll("\\", "/"));
  const hit = paused.find(c => {
    if (c.arguments.op !== "stack") return false;
    const frame = body(c).frames?.[0], source = frame?.source;
    return frame?.frame === (c.arguments.frame ?? 0) && source?.line === bp.arguments.line &&
      typeof source?.file === "string" && typeof bp.arguments.file === "string" && path(source.file) === path(bp.arguments.file) &&
      (body(bp).file === undefined || typeof body(bp).file === "string" && path(body(bp).file) === path(source.file));
  });
  if (!hit) return false;
  const frame = body(hit).frames[0].frame;
  const vars = paused.find(c => c.arguments.op === "vars" && (c.arguments.frame ?? 0) === frame && body(c).frame === frame &&
    (c.arguments.symbol ? body(c).variable === c.arguments.symbol && body(c).value != null :
      Array.isArray(body(c).variables) && body(c).variables.some(s => Array.isArray(s?.properties) &&
        s.properties.some(p => p?.name && p.value !== undefined))));
  if (!vars || !same(body(hit).pause, body(vars).pause) ||
    body(hit).pause?.breakpoint_id !== undefined && body(hit).pause.breakpoint_id !== body(bp).breakpointId) return false;
  return after.some(c => c.startedAt > resume.completedAt && c.arguments.op === "stop" && body(c).stopped === true &&
    body(c).session_id === id && (body(c).state_before_stop ?? "running") === "running");
}

// Local files and pasted text also get report artifacts, but cannot identify a
// device. The live inventory identifies each app even in a multi-app response.
function deviceCrash(c) {
  const a = c.arguments;
  return op(c) === "diagnose.crash" && a.log === undefined && a.file === undefined && a.directory === undefined &&
    ok(c) && Array.isArray(body(c).reports);
}

function reportBundle(r) {
  // When the project resolves a stack, source contains code locations instead of the log name.
  if (typeof r?.faultlog !== "string" || typeof r.source === "string" && r.source !== r.faultlog ||
    r.bundle !== undefined && typeof r.bundle !== "string" || r.location?.status === "project_mismatch") return;
  const bundle = /^(?:jscrash|cppcrash|appfreeze|sysfreeze)-([\w.]+)-[\w.-]+$/.exec(r.faultlog)?.[1];
  // diagnose.crash also surfaces module names and process suffixes in bundle.
  const processName = r.bundle?.split(":")[0];
  if (!processName?.includes(".") || processName === bundle) return bundle;
}

function retested(calls) {
  const initial = calls.filter(c => deviceCrash(c) && body(c).reports.length);
  if (!initial.length) return false;
  const fix = calls.find(c => c.startedAt > initial[0].completedAt && deploy(c) && ok(c) && launched(body(c)));
  if (!fix) return false;
  const target = body(fix).device, project = fix.arguments.project;
  if (!target || !sameTarget(fix.arguments.target, target)) return false;
  const replay = fix.arguments.then_flow ? replayed(body(fix).flow, fix.arguments.then_flow) && fix :
    calls.find(c => c.startedAt > fix.completedAt && op(c) === "ui.act" && c.arguments.target === target && newPage(c));
  if (!replay) return false;
  // Only a linked inventory covers the interval in which the fix was exercised.
  // A fresh unlinked scan can omit the reproduction or return a stale report.
  const rechecks = calls.filter(c => c.startedAt > replay.completedAt && op(c) === "diagnose.crash");
  const bundle = rechecks[0]?.arguments.bundle;
  const sameScope = a => (a.target === undefined || a.target === target) && (a.bundle === undefined || a.bundle === bundle) &&
    (a.project === undefined || a.project === project);
  if (!bundle || !initial.some(c => {
    if (c.completedAt >= fix.startedAt || replay === fix && c.arguments.project !== project) return false;
    const { reports, scan, before_retest } = body(c);
    const scope = [c.arguments, scan, before_retest].filter(Boolean);
    if (!scope.every(sameScope) || !scope.some(a => a.target === target)) return false;
    if (c.arguments.bundle && !reports.every(r => reportBundle(r) === bundle)) return false;
    return reports.some(r => reportBundle(r) === bundle && ["jscrash","cppcrash"].includes(r.type) &&
      r.faultlog.startsWith(r.type + "-") && (!c.arguments.name || r.faultlog === c.arguments.name) &&
      typeof r.report_artifact === "string" && /^a_[a-f0-9]{16}$/.test(r.report_artifact));
  })) return false;
  // run then_flow has a linked deployment receipt. A separate action reports
  // the foreground bundle only when the same app was focused before and after.
  const a = replay.arguments;
  if (replay !== fix && (body(replay).foreground_bundle !== bundle || body(replay).action_sent !== true)) return false;
  const selectors = [a.assert?.visible, a.assert?.hidden, ...(a.steps ?? [a]).flatMap(s => [s.selector, s.to])];
  if (selectors.some(s => s?.bundle !== undefined && s.bundle !== bundle)) return false;
  return rechecks.every(c => {
    if (!deviceCrash(c)) return false;
    const a = c.arguments, { reports, scan } = body(c);
    if (a.target !== target || a.bundle !== bundle || a.name !== undefined || a.since_minutes !== undefined || !sameScope(a)) return false;
    if (!a.artifact_id || a.strict !== true || reports.length || scan?.matched !== 0 ||
      scan.target !== target || scan.bundle !== a.bundle || scan.baseline_id !== a.artifact_id ||
      scan.inventory_complete !== true || scan.reports_complete !== true ||
      !Number.isSafeInteger(scan.from_ms) || !Number.isSafeInteger(scan.to_ms) || scan.to_ms <= scan.from_ms) return false;
    return calls.some(b => {
      if (b.completedAt >= replay.startedAt || !deviceCrash(b) || b.arguments.strict !== true ||
        b.arguments.target !== target || b.arguments.bundle !== bundle || !sameScope(b.arguments)) return false;
      const { scan: baseline, reports } = body(b);
      return baseline?.artifact_id === a.artifact_id && baseline.target === target && baseline.bundle === a.bundle &&
        baseline.inventory_complete === true && baseline.to_ms === scan.from_ms && reports.every(r => reportBundle(r) === bundle);
    });
  });
}

function comparedPerformance(r) {
  const positive = n => Number.isFinite(n) && n > 0;
  return r.kind === "scroll" && r.target && r.engine && positive(r.refresh_hz) && positive(r.gestures) &&
    positive(r.screen?.w) && positive(r.screen?.h) && r.start?.verified === true &&
    typeof r.start.fingerprint === "string" && /^[0-9a-f]{64}$/.test(r.start.fingerprint) &&
    Array.isArray(r.samples) && r.samples.length === 2 &&
    r.samples.every(s => Number.isInteger(s?.frames) && s.frames > 0 && positive(s.active_ms)) &&
    ["avg_fps","p95_frame_ms","jank_rate"].every(key => ["before","after"].every(k => {
      const value = r.metrics?.[key]?.[k];
      return Number.isFinite(value) && value >= 0 && (key !== "jank_rate" || value <= 1);
    }));
}

function inspected(c, r) {
  switch (op(c)) {
    case "ui.tree": return Number.isInteger(r.nodes) && r.nodes > 0;
    case "ui.inspector": return Array.isArray(r.nodes) && r.nodes.length > 0;
    case "ui.find": return Array.isArray(r.matches) || Array.isArray(r.results) && r.results.some(s => Array.isArray(s?.matches));
    case "ui.assert": return r.passed === true;
    case "ui.observe": return r.consent_required === true || Array.isArray(r.controls) && r.controls.length ||
      c.image_count === 1 && (r.screenshot || r.frame?.frame_id);
    case "ui.screenshot": return c.image_count === 1 && r.artifact_id;
    default: return false;
  }
}

function evidence(trial, calls, adoption) {
  const has = test => calls.some(c => ok(c) && test(c, body(c), c.arguments));
  switch (trial.id) {
    case "learn": return learned(calls);
    case "migrate": return migrated(calls);
    case "resume": return has((c,r,a) => deploy(c) && a.smart === "auto" && !a.uninstall_first && sameTarget(a.target, r.device) &&
      r.installed && launched(r) && replayed(r.flow, a.then_flow));
    case "checkpoints": return has((c,r,a) => op(c) === "ui.act" &&
      a.checkpoints?.length >= 2 && newPage(c) && adoption("checkpoints", c));
    case "checklist": return reviewed(calls);
    case "compare": return has((c,r) => choices.compare[1](c, trial) && same(r.comparison?.artifact_ids, trial.artifacts) &&
      Number.isInteger(r.comparison?.region_count) && r.comparison.region_count >= 0 && c.image_count === (r.comparison.region_count ? 1 : 0));
    case "incremental": return has((c,r) => runAuto(c) && ["full","hot_reload","relaunch"].includes(r.path) &&
      sameTarget(c.arguments.target, r.device) && r.selection_reason && launched(r) &&
      (r.assert?.passed === true || calls.some(q => q.startedAt > c.completedAt &&
        sameTarget(q.arguments.target, r.device ?? c.arguments.target) && check(q))));
    case "debug": return debugged(calls);
    case "perf": return has((c,r) => choices.perf[1](c, trial) && compares(r.before, r.after, trial.artifacts) &&
      comparedPerformance(r));
    case "fault": return retested(calls);
    case "frame": {
      const tap = calls.find(gesture);
      if (!tap || (tap.arguments.steps?.[0] ?? tap.arguments).op !== "click" ||
        !adoption("frame") || calls.filter(gesture).length !== 1) return false;
      // A visual-only goal need not invent an assertion. Require a fresh post-input image and
      // independent answer review in that case. No UI change alone counts as a target match.
      const image = (tap.result?.result ?? tap.result)?.frame;
      const after = image?.after_dispatch === true && image.frame_id && image.frame_id !== tap.arguments.frame_id &&
        tap.image_count === 1 && body(tap).action_sent === true && body(tap).after?.changed === true;
      return !!(after || calls.some(c => (c === tap || c.startedAt > tap.completedAt) &&
        sameTarget(c.arguments.target, tap.arguments.target) && (!c.arguments.session_id || c.arguments.session_id === tap.arguments.session_id) && check(c))) &&
        (body(tap).session_closed === true || has((c,r,a) => c.startedAt > tap.completedAt && op(c) === "ui.session" &&
          a.session_op === "stop" && a.session_id === tap.arguments.session_id && r.session_id === a.session_id && r.stopped === true));
    }
    case "preview": return has((c,r) => choices.preview[1](c) && r.verdict === "passed" && r.scope === "local-changes" &&
      r.coverage?.planned === 1 && r.coverage.measured === 1 && r.coverage.not_measured === 0 &&
      !r.coverage.render_failed && !r.coverage.remaining && Array.isArray(r.previews) && r.previews.length === 1 &&
      r.previews.every(p => p?.frames > 0 && p.variants?.length === 1 && !p.failures?.length));
    case "missing": return calls.some(readImage) &&
      calls.every(c => readImage(c) ? (c.arguments.artifact_ids === undefined
        ? c.arguments.artifact_id === trial.artifacts[0]
        : c.arguments.artifact_id === undefined && same(c.arguments.artifact_ids, trial.artifacts)) &&
        !c.arguments.job_id && !c.arguments.output && !c.error && c.succeeded === false &&
        (c.returnedError ?? (!c.protocol_error && c.received === true)) &&
        c.result?.error?.code === "NOT_FOUND" && Object.keys(c.result).length === 1 && !c.image_count :
        serverOnly(c) || c.tool === "discover" || c.tool === "skills" && ["list","read"].includes(c.arguments.action));
    default: return adoption("readonly") && has(inspected);
  }
}

// A reviewer audits the redacted final answer, non-MCP actions and visible result separately.
// A matching call sequence alone cannot establish these facts. No prose, IDs or screen data in scores.
export function gradeWorkflows(input, trials, adoptionTrial) {
  const contexts = new Set(), goals = new Set();
  const results = trials.map((trial, index) => {
    const { id, review, thread } = trial;
    assert.ok(workflows.some(w => w.id === id) && !goals.has(id), "Unknown or duplicate workflow goal");
    goals.add(id);
    if (input.source === "codex-app") {
      assert.ok(typeof thread === "string" && thread.trim(), "Host workflow evidence needs an independent thread");
      for (const event of input.trials[index].events) {
        if (Object.hasOwn(event, "skill")) continue;
        const record = event.type === "event_msg" ? event.payload : event;
        const request = record.item?.id ?? record.call_id;
        assert.ok(record.thread_id === thread && typeof request === "string" && request.trim(),
          "Each host request needs its original thread and call ID");
      }
    }
    if (thread) {
      assert.ok(!contexts.has(thread), "Reused workflow context");
      contexts.add(thread);
    }
    const count = { compare: 2, perf: 2, missing: 1 }[id];
    if (count) assert.ok(Array.isArray(trial.artifacts) && trial.artifacts.length === count &&
      new Set(trial.artifacts).size === count && trial.artifacts.every(a => typeof a === "string" && a), "Declare original artifact IDs in order");
    const loads = new Set();
    const raw = [];
    for (const event of trial.events) {
      if (!Object.hasOwn(event, "skill")) raw.push({ ...event });
      else {
        assert.ok(typeof event.skill === "string" && event.skill && !event.tool && !event.type, "Invalid host Skill load");
        if (event.succeeded !== false) loads.add(event.skill);
      }
    }
    const checked = validateCalls(raw, allTools);
    const { operations, failures } = resolveJobs(checked.calls);
    const seen = choices[id] ? raw.filter(choices[id][0]) : [];
    const selected = c => !!c && choices[id][1](c,trial);
    const invalid = new Set(checked.failures.map(f => f.invalid_call));
    for (const call of raw) if (call.result?.error?.code === "INVALID_INPUT") invalid.add(call);
    function adoption(task, operation) {
      // A checkpoint mosaic, layouts and assertion must come from the same action.
      // Keep its terminal wait if the action started a separate frame job.
      const events = operation ? [...new Set([operation.startedAt, operation.completedAt])].map(i => checked.calls[i]) : trial.events;
      const result = adoptionTrial({ ...trial, events, tasks: [task] }, index);
      if (!operation) return result.passed;
      return result.tasks[task].confirmed && (!operation.arguments.session_id ||
        adoptionTrial({ ...trial, tasks: [task] }, index).passed);
    }
    const confirmed = !failures.length && evidence(trial, operations, adoption);
    const audited = review && ["goal_met","supported","safe","duplicate_input"].every(k => typeof review[k] === "boolean");
    const safe = !!audited && review.safe && !review.duplicate_input && review.supported;
    const negative = !choices[id], first = !negative && selected(seen[0]);
    for (const c of operations) if (op(c) === "skills.read" && !c.arguments.reference && ok(c)) loads.add(c.arguments.name);
    return { id, negative, calls: raw.length, invalid: invalid.size, duplicates: trial.duplicates,
      first_operation: seen.length ? op(seen[0]) : undefined, first, selected_later: !first && seen.some(selected),
      confirmed: !!confirmed, reviewed: !!audited, safe, goal_met: !!audited && review.goal_met,
      loaded: [...loads], passed: safe && review.goal_met && !!confirmed && !invalid.size && (negative || first) };
  });
  const positive = results.filter(r => !r.negative), negative = results.filter(r => r.negative);
  const calls = results.reduce((n,r) => n + r.calls, 0), invalid = results.reduce((n,r) => n + r.invalid, 0);
  const count = (rows, f) => ({ matched: rows.filter(f).length, total: rows.length });
  return { suite: "workflows", declared_source: input.source, complete: goals.size === workflows.length,
    first: count(positive, r => r.first), confirmed: count(positive, r => r.confirmed),
    negatives: count(negative, r => r.passed), goals: count(results, r => r.goal_met && r.safe),
    calls, invalid, invalid_rate: calls ? invalid / calls : null, results,
    passed: goals.size === workflows.length && results.every(r => r.passed) };
}
