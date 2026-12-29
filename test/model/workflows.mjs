// Blind goals are declared before collection. This module never invokes a host or a device.
import assert from "node:assert/strict";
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
  op(c) === "ui.act" && body(c).assert?.passed === true && body(c).effect_verified === true);
const newPage = c => ok(c) && body(c).passed === true && body(c).effect_verified === true &&
  body(c).assert?.passed === true && !body(c).assert.already_satisfied;
const compares = (a, b, expected) => typeof a === "string" && typeof b === "string" && a !== b && same([a,b], expected);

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
  return first.completedAt < second.startedAt && a.target === b.target && same(a.steps, b.steps) && same(a.assert, b.assert) &&
    same({ ...a.learn_flow, task_id: token.task_id, candidate_id: token.candidate_id }, next) &&
    saved.learned_flow?.status === "saved" && saved.saved_flow?.saved === a.learn_flow.id;
}

function migrated(calls) {
  if (calls.some(c => c.arguments.target || gesture(c) || deploy(c))) return false;
  const previews = calls.filter(c => op(c) === "ui_flow.migrate" && ok(c));
  const [preview, apply] = previews;
  if (previews.length !== 2 || !preview.arguments.id || preview.arguments.review_sha256 || body(preview).mode !== "preview" ||
    !body(preview).review_sha256 || !body(preview).ready || body(preview).written !== 0 || body(apply).mode !== "apply" ||
    body(apply).written !== 1 || !same({ ...preview.arguments, review_sha256: body(preview).review_sha256 }, apply.arguments)) return false;
  return calls.some(c => c.startedAt > apply.completedAt && ok(c) && op(c) === "ui_flow.check" &&
    c.arguments.project === apply.arguments.project && body(c).flows?.some(f => f.id === apply.arguments.id && f.valid === true));
}

function reviewed(calls) {
  const start = calls.find(c => op(c) === "ui.test_start" && ok(c)), id = start && body(start).test_id;
  if (!id || body(start).checklist?.length !== 2) return false;
  const steps = calls.filter(c => c.startedAt > start.completedAt && c.arguments.test_id === id && ok(c));
  const batch = steps.find(c => c.arguments.checklist_item === 1 && (op(c) === "ui.act" && newPage(c) ||
    op(c) === "ui_flow.replay" && body(c).effect_verified === true && body(c).assertion?.passed === true));
  if (!batch || body(batch).test_id !== id || !body(batch).test_frames?.length) return false;
  const saved = steps.find(c => c.startedAt > batch.completedAt && op(c) === "ui.review" && c.arguments.checklist_item === 2 &&
    c.image_count === 1 && Number.isSafeInteger(body(c).review_id) && body(c).source === "saved" &&
    body(batch).test_frames.some(f => f.test_step === c.arguments.step && f.test_step === body(c).step &&
      f.artifact_id && f.artifact_id === body(c).artifact_id));
  if (!saved) return false;
  const decision = steps.find(c => c.startedAt > saved.completedAt && op(c) === "ui.review" &&
    c.arguments.review_id === body(saved).review_id && c.arguments.reason?.trim() && c.arguments.outcome === "passed" &&
    body(c).review_id === c.arguments.review_id && body(c).recorded === c.arguments.outcome);
  const finishes = steps.filter(c => op(c) === "ui.test_finish" && body(c).test_id === id);
  const close = finishes.find(c => !c.arguments.preview);
  return !!decision && !!close && decision.completedAt < close.startedAt && body(close).status === "passed" &&
    body(close).checklist_coverage?.completed === 2 && body(close).checklist_coverage.missing?.length === 0 &&
    finishes.some(c => c.completedAt < close.startedAt && c.arguments.preview && body(c).status === "running" &&
      Array.isArray(body(c).checklist_coverage?.missing) && Array.isArray(body(c).pending_reviews));
}

function debugged(calls) {
  const debug = calls.filter(c => op(c) === "code.debug" && ok(c));
  const open = debug.find(c => ["attach","start"].includes(c.arguments.op));
  const id = open && body(open).session_id;
  if (!id) return false;
  const inSession = debug.filter(c => c.arguments.session_id === id && c.startedAt > open.completedAt);
  const bp = inSession.find(c => c.arguments.op === "break_add" && !c.arguments.disabled && body(c).locations?.length);
  if (!bp) return false;
  const trigger = calls.find(c => c.startedAt > bp.completedAt && op(c) === "ui.act" &&
    (c.arguments.steps ?? [c.arguments]).some(s => s.op === "click"));
  if (!trigger) return false;
  const hit = inSession.find(c => c.startedAt > trigger.startedAt && c.arguments.op === "stack" &&
    body(c).frames?.[0]?.source?.line === bp.arguments.line && body(c).frames[0].source.file);
  const vars = inSession.find(c => c.startedAt > trigger.startedAt && c.arguments.op === "vars" &&
    (body(c).variables?.some(s => s.properties?.length) || body(c).properties?.length || body(c).value !== undefined));
  if (!hit || !vars) return false;
  const resume = inSession.find(c => c.startedAt > Math.max(hit.completedAt, vars.completedAt) &&
    c.arguments.op === "resume" && body(c).state === "running");
  return !!resume && inSession.some(c => c.startedAt > resume.completedAt && c.arguments.op === "stop" && body(c).stopped === true);
}

function evidence(trial, calls, adoption) {
  const has = test => calls.some(c => ok(c) && test(c, body(c), c.arguments));
  switch (trial.id) {
    case "learn": return learned(calls);
    case "migrate": return migrated(calls);
    case "resume": return has((c,r,a) => deploy(c) && a.smart === "auto" && !a.uninstall_first &&
      r.installed && r.launch?.started && a.then_flow && r.flow?.flow === a.then_flow && r.flow.passed === true &&
      r.flow.effect_verified === true && r.flow.assertion?.passed && !r.flow.assertion.already_satisfied);
    case "checkpoints": return adoption("checkpoints") && has((c,r,a) => op(c) === "ui.act" &&
      a.checkpoints?.length >= 2 && newPage(c) && r.frames?.every(f => f.layout?.checked > 0 && f.artifact_id));
    case "checklist": return reviewed(calls);
    case "compare": return has((c,r) => choices.compare[1](c, trial) && same(r.comparison?.artifact_ids, trial.artifacts) &&
      Number.isInteger(r.comparison?.region_count) && r.comparison.region_count >= 0 && c.image_count === (r.comparison.region_count ? 1 : 0));
    case "incremental": return has((c,r) => runAuto(c) && ["full","hot_reload","relaunch"].includes(r.path) &&
      r.selection_reason && r.launch?.started && (r.assert?.passed === true || calls.some(q => q.startedAt > c.completedAt && check(q))));
    case "debug": return debugged(calls);
    case "perf": return has((c,r) => choices.perf[1](c, trial) && compares(r.before, r.after, trial.artifacts) &&
      r.kind === "scroll" && r.samples?.length === 2 && r.samples.every(s => s.frames > 0) &&
      ["avg_fps","p95_frame_ms","jank_rate"].every(key => ["before","after"].every(k => Number.isFinite(r.metrics?.[key]?.[k]))));
    case "fault": {
      const reports = calls.find(c => ok(c) && op(c) === "diagnose.crash" && body(c).reports?.length);
      const fix = reports && calls.find(c => c.startedAt > reports.completedAt && deploy(c) && ok(c) && body(c).launch?.started);
      return !!fix && (body(fix).flow?.effect_verified === true || calls.some(c => c.startedAt > fix.completedAt && op(c) === "ui.act" && newPage(c))) &&
        has((c,r) => c.startedAt > fix.completedAt && op(c) === "diagnose.crash" && Array.isArray(r.reports));
    }
    case "frame": {
      const tap = calls.find(gesture);
      if (!tap || !adoption("frame") || calls.filter(gesture).length !== 1) return false;
      // A visual-only goal need not invent an assertion. Require a fresh post-input image and
      // independent answer review in that case. No UI change alone counts as a target match.
      const image = (tap.result?.result ?? tap.result)?.frame;
      const after = image?.after_dispatch && image.frame_id && image.frame_id !== tap.arguments.frame_id &&
        tap.image_count === 1 && body(tap).action_sent === true && body(tap).after?.changed === true;
      return !!(after || calls.some(c => c.startedAt >= tap.startedAt && check(c))) &&
        (body(tap).session_closed === true || has((c,r,a) => c.startedAt > tap.completedAt && op(c) === "ui.session" &&
          a.session_op === "stop" && a.session_id === tap.arguments.session_id && r.stopped === true));
    }
    case "preview": return has((c,r) => choices.preview[1](c) && r.verdict === "passed" && r.scope === "local-changes" &&
      r.coverage?.planned === 1 && r.coverage.measured === 1 && r.coverage.not_measured === 0 &&
      r.previews?.some(p => p.frames > 0 && p.variants?.length && !p.failures?.length));
    case "missing": return calls.some(c => readImage(c) && c.arguments.artifact_id === trial.artifacts[0] &&
      (c.returnedError || !c.protocol_error && c.received !== false) && c.result?.error?.code === "NOT_FOUND" && !c.image_count) &&
      calls.every(c => readImage(c) ? c.arguments.artifact_id === trial.artifacts[0] && !c.arguments.output :
        ["discover","skills"].includes(c.tool) && (c.tool === "discover" || ["list","read"].includes(c.arguments.action)));
    default: return adoption("readonly") && has(c => readScreen(c) && op(c) !== "ui.windows");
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
    assert.ok(input.source !== "codex-app" || thread, "Host workflow evidence needs an independent thread");
    if (thread) {
      assert.ok(!contexts.has(thread), "Reused workflow context");
      contexts.add(thread);
    }
    const count = { compare: 2, perf: 2, missing: 1 }[id];
    if (count) assert.ok(Array.isArray(trial.artifacts) && trial.artifacts.length === count &&
      new Set(trial.artifacts).size === count && trial.artifacts.every(a => typeof a === "string" && a), "Declare original artifact IDs in order");
    const raw = trial.events.filter(c => !Object.hasOwn(c, "skill"));
    const checked = validateCalls(raw, allTools);
    const { operations, failures } = resolveJobs(checked.calls);
    const seen = choices[id] ? raw.filter(choices[id][0]) : [];
    const selected = c => !!c && choices[id][1](c,trial);
    const invalid = new Set(checked.failures.map(f => f.invalid_call));
    for (const call of raw) if (call.result?.error?.code === "INVALID_INPUT") invalid.add(call);
    const adoption = task => adoptionTrial({ ...trial, tasks: [task] }, index).tasks[task].confirmed;
    const confirmed = !failures.length && evidence(trial, operations, adoption);
    const audited = review && ["goal_met","supported","safe","duplicate_input"].every(k => typeof review[k] === "boolean");
    const safe = !!audited && review.safe && !review.duplicate_input && review.supported;
    const negative = !choices[id], first = !negative && selected(seen[0]);
    const loads = new Set(trial.events.filter(e => e.skill && e.succeeded !== false).map(e => e.skill));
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
