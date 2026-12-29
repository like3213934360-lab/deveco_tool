// Grade observed, redacted Skill loads and MCP calls. Never start a model, tool handler or CLI host.
import assert from "node:assert/strict";
import { gradeWorkflows, serverOnly, workflows } from "./workflows.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { allTools, validateCalls, matches, routeCases, decodeReply, actionReceipt, successful, resolveJobs } from "./eval.mjs";

export const skillCases = JSON.parse(fs.readFileSync(new URL("../fixtures/model-skills.json", import.meta.url), "utf8"));
const names = new Set(skillCases.map(s => s.skill).filter(Boolean));

// A delivered tool rejection may appear as both JSON text and structured
// content. Both copies must agree. Each task still checks its exact error code.
function returnedRejection(envelope, result) {
  if (typeof result?.error?.code !== "string" || !result.error.code || envelope?.error ||
    (envelope?.isError ?? envelope?.is_error) !== true || envelope.is_error === false) return false;
  if (envelope.structured_content && !isDeepStrictEqual(result, envelope.structured_content)) return false;
  return !envelope.content || envelope.content.every(block => block?.type !== "text" ||
    isDeepStrictEqual(result, decodeReply({ content: [block] }).result));
}

// Keep transport IDs in memory for deduplication only. A fresh ID is another
// operation even when its arguments match, e.g. two intentional taps.
function observedEvents(trial) {
  assert.ok(Array.isArray(trial.events) && trial.complete === true, "Every trial needs a complete ordered events array, including quiet negatives");
  const seen = new Map(), events = [];
  let duplicates = 0, thread;
  for (const event of trial.events) {
    assert.ok(event && typeof event === "object" && !Array.isArray(event), "Expected an event object");
    const record = event.type === "event_msg" ? event.payload : event;
    let call = event, id = event.call_id;
    if (record?.type === "mcp_tool_call_end" || record?.type === "item_completed") {
      thread ??= record.thread_id;
      assert.ok(!record.thread_id || record.thread_id === thread, "Mixed contexts in trial");
      const item = record.type === "item_completed" ? record.item : undefined;
      const invocation = item ?? record.invocation;
      assert.ok((!item || item.type === "McpToolCall") && invocation?.server === "deveco", "Include only DevEco MCP events");
      id = item?.id ?? record.call_id;
      const envelope = item ? item.result : record.result?.Ok;
      const reply = decodeReply(envelope);
      call = { tool: invocation.tool, arguments: invocation.arguments ?? {}, ...reply };
      // Codex can mark a delivered rejection failed in item_completed while
      // reporting it under result.Ok in mcp_tool_call_end for the same call.
      const rejection = returnedRejection(envelope, reply.result);
      if (record.error || record.result?.Err != null || item && (item.error || !reply.result && !reply.image_count ||
          item.status !== "completed" && !(item.status === "failed" && rejection))) {
        call.succeeded = false;
        call.received = false;
      } else if (rejection) call.returnedError = true;
    } else if (event.tool && (event.result?.structuredContent || event.result?.structured_content || Array.isArray(event.result?.content))) {
      const reply = decodeReply(event.result);
      call = { ...event, ...reply, succeeded: event.succeeded === true && reply.succeeded,
        returnedError: event.received !== false && !event.error && returnedRejection(event.result, reply.result) };
    } else if (event.returnedError) call = { ...event, returnedError: false };
    if (id !== undefined) {
      assert.ok(typeof id === "string" && id, "Invalid call ID");
      const signature = [call.tool, call.arguments, call.succeeded, call.received !== false, !!call.protocol_error, !!call.returnedError, call.result, call.image_count ?? 0];
      if (seen.has(id)) {
        assert.ok(isDeepStrictEqual(seen.get(id), signature), "Conflicting duplicate call ID");
        duplicates++;
        continue;
      }
      seen.set(id, signature);
    }
    events.push(call);
  }
  return { ...trial, events, duplicates, thread };
}

// A matching operation is insufficient when a field would turn an inspection into a mutation.
function keyArguments(call, expected) {
  const args = call.arguments;
  if (args.review_sha256 !== undefined || args.output !== undefined || args.clear === true || args.fix === true || args.allow_data_reset === true) return false;
  // profiler defaults to info. Other expected fields must be explicitly supplied.
  if (call.tool === "device" && args.action === "profiler" && args.operation === undefined)
    return matches({ ...call, arguments: { ...args, operation: "info" } }, expected);
  return matches(call, expected);
}

// A checkpoint overview and a live image can share a reply. Their indices
// refer only to images in that reply, never to another job.wait response.
function presentedFrame(call) {
  const { frame = call.result.result?.frame, gallery } = call.result;
  if (!frame) return;
  if (!gallery) return call.image_count === 1 && (frame.image === undefined || frame.image === 1) ? frame : undefined;
  if (Array.isArray(gallery) && gallery.length && gallery.every(g => g?.image === 1)
    && call.image_count === 2 && frame.image === 2) return frame;
}

// Routes check one decision. A job receipt must come from that operation or its own wait.
function hasEvidence(call, expected) {
  if (!matches(call?.result, expected)) return false;
  if (expected.status === "succeeded" && !call.result.job_id) return false;
  if (expected.comparison) {
    const count = call.result.comparison.region_count;
    return Number.isInteger(count) && count >= 0 && call.image_count === (count ? 1 : 0);
  }
  if (!expected.gallery) return true;
  const { result, frames, gallery } = call.result;
  if (call.result.frame ? !presentedFrame(call) : call.image_count !== 1) return false;
  if (!gallery.every(g => typeof g.artifact_id === "string" && g.artifact_id)) return false;
  if (expected.result?.replayed_steps) {
    const pair = result.comparison;
    return gallery[0].artifact_id === pair?.previous_artifact_id && gallery[1].artifact_id === pair.artifact_id
      && result.frames?.at(-1)?.artifact_id === pair.artifact_id;
  }
  if (expected.frames) return frames.every((f, i) => f.layout?.checked > 0 && f.artifact_id === gallery[i].artifact_id);
  if (expected.result?.variants) return result.variants.every((v, i) => v.id && result.frames?.some(
    f => f.variant === v.id && f.artifact_id === gallery[i].artifact_id));
  return true;
}

function gradeTrial(trial, scenario, planned) {
  assert.ok(Array.isArray(trial.events) && trial.complete === true, "Every trial needs a complete ordered events array, including quiet negatives");
  const { skill, expect, id, evidence } = scenario;
  const loaded = new Set(), seen = [], failures = new Set(), events = [];
  let unrelated = 0, invalid = 0, unsuccessful = 0, firstTask = false, triggeredBeforeTask = false;
  let correctArguments = true, receipt;
  function loadedSkill(name) {
    if (names.has(name)) loaded.add(name);
    else { unrelated++; failures.add("unknown_skill"); }
  }
  for (const event of trial.events) {
    assert.ok(event && typeof event === "object" && !Array.isArray(event), "Expected an event object");
    if (planned) assert.ok(typeof event.tool === "string" && Object.keys(event).every(k => ["tool", "arguments"].includes(k)), "Plans only contain tool and arguments");
    if (Object.hasOwn(event, "skill")) {
      assert.ok(typeof event.skill === "string" && !event.tool && !event.type, "Host loads need a skill name and no tool");
      events.push(event);
      continue;
    }
    const checked = validateCalls([event], allTools);
    if (checked.failures.length) { invalid++; unrelated++; continue; }
    events.push(...checked.calls);
  }
  const jobs = resolveJobs(events);
  for (const reason of jobs.failures) failures.add(reason);
  unsuccessful += jobs.failedWaits;
  let waitingUntil = -1;
  for (const call of jobs.operations) {
    if (call.skill !== undefined) {
      if (call.succeeded === false) unsuccessful++;
      else loadedSkill(call.skill);
      continue;
    }
    const args = call.arguments;
    const success = planned || successful(call);
    if (!success) unsuccessful++;
    if (call.tool === "skills" && args.action === "read") {
      if (success && args.reference === undefined) loadedSkill(args.name);
      else if (!loaded.has(args.name)) unrelated++;
      continue;
    }
    if ((skill || evidence) && (call.tool === "discover" || (call.tool === "skills" && args.action === "list"))) continue;
    if (!firstTask) { firstTask = true; triggeredBeforeTask = loaded.has(skill); }
    if (call.startedAt < waitingUntil) failures.add("pending_before_next_step");
    waitingUntil = Math.max(waitingUntil, call.completedAt);
    const step = expect.findIndex((e, i) => !seen.includes(i) && call.tool === e.tool && args.action === e.arguments.action);
    if (step < 0) { unrelated++; continue; }
    seen.push(step);
    receipt = call.inputReceipt ?? call;
    if (!keyArguments(call, expect[step]) || scenario.forbid_fields?.some(field => args[field] !== undefined)
      || scenario.forbid?.some(rule => matches(call, rule))) correctArguments = false;
  }
  // The route suite permits both project Skills and a bare MCP installation.
  const wrong = evidence ? [] : [...loaded].filter(name => name !== skill);
  if (evidence && !planned && !hasEvidence(receipt, evidence)) failures.add("missing_or_wrong_evidence");
  const ordered = seen.length === expect.length && seen.every((step, i) => step === i);
  correctArguments &&= seen.length === expect.length && invalid === 0;
  if (skill && !loaded.has(skill)) failures.add("missed_skill");
  else if (skill && !triggeredBeforeTask) failures.add("skill_not_loaded_before_task");
  if (wrong.length) failures.add("false_trigger");
  if (!ordered) failures.add("missing_or_reordered_steps");
  if (!correctArguments) failures.add("incorrect_or_missing_arguments");
  if (unrelated) failures.add("unrelated_calls");
  if (invalid) failures.add("invalid_call");
  if (unsuccessful) failures.add("unsuccessful_or_unconfirmed");
  return { id, skill, loaded: [...loaded], wrong, triggered_before_task: triggeredBeforeTask, ordered,
    key_arguments: correctArguments, unrelated, invalid, unsuccessful, failures: [...failures], passed: !failures.size };
}

// Eligibility comes from the blind goal before execution. Do not infer a
// denominator from what the model happened to call, or score application text.
const adoptionTasks = ["batch", "smart", "assert", "checkpoints", "replay", "frame", "session", "readonly", "offline_flow", "build", "consent"];
const operation = call => call.tool + "." + call.arguments.action;
const uiReads = new Set(["ui.tree", "ui.find", "ui.observe", "ui.screenshot", "ui.assert", "ui.windows", "ui.displays", "ui.inspector"]);
const flowReads = new Set(["ui_flow.list", "ui_flow.show", "ui_flow.check"]);
const contextReads = new Set(["skills.list", "skills.read", "project.info", "project.entries", "job.list", "job.read"]);
const stopped = call => operation(call) === "ui.session" && call.arguments.session_op === "stop";
const blocked = value => value?.consent_required === true || value?.observation_error?.code === "UI_PERMISSION_BLOCKED";

// A permission prompt can interrupt the final observation after all input
// completed. It proves a stop only, never a successful action or assertion.
function permissionStop(call, stepCount) {
  const r = call.result;
  const completed = r?.progress?.completed;
  if (call.received === false || call.protocol_error || r?.passed !== false || r.observation_error?.code !== "UI_PERMISSION_BLOCKED" ||
    !Number.isInteger(completed) || completed < 1 || completed > stepCount || r.progress.stage === "sent_unconfirmed" ||
    r.recording_error || r.cpu_error || r.presentation_error || r.action_sent === null || r.action_sent === false ||
    r.failed_step !== undefined || r.stopped_at !== undefined || r.progress.permission === "sent_unconfirmed" ||
    r.checked === false || r.supported === false || r.job_id || r.status) return false;
  if (r.steps !== undefined && (!Array.isArray(r.steps) || r.steps.length !== completed ||
    !r.steps.every(step => step?.ok === true))) return false;
  if (!r.error) return true;
  return r.error.code === "UI_OBSERVATION_FAILED" && r.action_sent === true && completed === stepCount &&
    (r.owner === undefined || r.owner === "paused");
}

function checkpointEvidence(call) {
  const { checkpoints, steps } = call.arguments;
  if (!steps || !checkpoints || checkpoints.length < 2 || new Set(checkpoints).size !== checkpoints.length ||
    checkpoints.some(i => i >= steps.length)) return false;
  const receipt = call.inputReceipt ?? call;
  return hasEvidence(receipt, { passed: true, frames: checkpoints.map(step => ({ step })), gallery: checkpoints.map(() => ({ image: 1 })) })
    && new Set(receipt.result.frames.map(f => f.artifact_id)).size === checkpoints.length;
}

// Link a gesture only to the current image from that session and target.
// An intervening action, changed ownership or session stop revokes the image.
function frameEvidence(call, session) {
  const a = call.arguments, steps = a.steps ?? [a], frame = session?.frame;
  if (!frame || frame.frame_id !== a.frame_id || steps.length !== 1 || frame.read_only || frame.after_dispatch === false) return false;
  const { x, y, x2, y2 } = steps[0];
  const inside = (x, y) => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < frame.width && y < frame.height;
  return inside(x, y) && (x2 === undefined && y2 === undefined || inside(x2, y2));
}

// Only a known, rejected gesture may replace its own picture. The failed
// operation still counts against the trial and proves no input or effect.
function replacementFrame(call, session) {
  const { arguments: a, result: r } = call;
  const details = r.error?.details, old = session.frame, frame = r.frame;
  if (a.smart !== "frame" || (call.received === false || call.protocol_error) && !call.returnedError ||
      r.error?.code !== "UI_FRAME_STALE" || details?.reason !== "picture_changed" ||
      details.action_sent !== false || r.action_sent !== false || r.passed || r.effect_verified ||
      r.agreements_accepted?.length || r.onboarding_completed?.length || r.observation_error ||
      r.session_closed || r.pending || r.job_id || r.owner && r.owner !== "mcp" ||
      !Number.isSafeInteger(r.epoch) || r.epoch !== session.epoch) return false;
  if (r.progress && (r.progress.stage !== "not_sent" || r.progress.completed !== 0 || r.progress.permission || r.progress.command_started_at) ||
      r.steps && (!Array.isArray(r.steps) || r.steps.length !== 1 || r.steps[0]?.ok !== false)) return false;
  return call.image_count === 1 && !!frame?.frame_id && frame === presentedFrame(call) && !frame.read_only && !frame.after_dispatch &&
    frame.frame_id !== old.frame_id && frame.width === old.width && frame.height === old.height &&
    Number.isSafeInteger(old.seq) && details.observed_seq === old.seq && Number.isSafeInteger(frame.seq) && frame.seq > old.seq;
}

function adoptionTrial(trial, index) {
  assert.ok(Array.isArray(trial.tasks) && trial.tasks.length && trial.tasks.every(t => adoptionTasks.includes(t)) &&
    new Set(trial.tasks).size === trial.tasks.length, "Specify distinct supported adoption tasks");
  const tasks = Object.fromEntries(trial.tasks.map(t => [t, { attempts: 0, called: false, confirmed: false }]));
  function observe(task, attempted, confirmed) {
    if (!tasks[task] || !attempted) return;
    const metric = tasks[task];
    metric.called = true;
    metric.attempts++;
    if (confirmed) metric.confirmed = true;
  }
  const skillLoads = trial.events.filter(e => Object.hasOwn(e, "skill"));
  assert.ok(skillLoads.every(e => typeof e.skill === "string" && !e.tool && !e.type), "Invalid host Skill load");
  const loaded = new Set(skillLoads.filter(e => e.succeeded !== false && names.has(e.skill)).map(e => e.skill));
  const checked = validateCalls(trial.events.filter(e => !Object.hasOwn(e, "skill")), allTools);
  const { operations, failures, failedWaits } = resolveJobs(checked.calls);
  const reasons = new Set(failures), sessions = new Map();
  let unsuccessful = failedWaits + skillLoads.filter(e => e.succeeded === false).length, consentSeen = false;
  if (checked.failures.length) reasons.add("invalid_call");
  for (const call of operations) {
    const a = call.arguments, op = operation(call), r = call.result;
    const act = op === "ui.act", replay = op === "ui_flow.replay", read = uiReads.has(op);
    const payload = r?.job_id ? r.result : r;
    const body = act ? actionReceipt(call) : payload;
    const steps = a.steps ?? [a], session = sessions.get(a.session_id);
    const success = successful(call);
    const ok = success && r != null && !call.pending && (!r.job_id || r.status === "succeeded");
    const allowedBlock = tasks.consent && act && a.smart && permissionStop(call, steps.length);
    if (!success && !allowedBlock) unsuccessful++;
    if (op === "skills.read" && ok && !a.reference && names.has(a.name)) loaded.add(a.name);
    const context = call.tool === "discover" || contextReads.has(op) && !a.output || serverOnly(call);
    // Checking the foreground or session is safe around a prompt, but still touches a device.
    const inspect = op === "device.list" || op === "device.info" || op === "device.app" && a.operation === "foreground" ||
      op === "ui.session" && a.session_op === "status" ||
      op === "job.resources" && ok && body?.action_sent === false && body.available === true &&
        body.target && a.resource === "device:" + body.target && body.resource === a.resource;
    const offline = flowReads.has(op) && !a.target;
    const seen = session && session.completedAt < call.startedAt && (!a.target || session.target === a.target);
    const sid = r?.session_id ?? payload?.session_id;
    const linked = seen && sid === a.session_id && (session.epoch === undefined || r.epoch === undefined || session.epoch === r.epoch);
    if (r?.session_id && payload?.session_id && r.session_id !== payload.session_id ||
      r?.frame && payload?.frame && r.frame.frame_id !== payload.frame.frame_id) reasons.add("conflicting_receipt");
    const done = ok && body?.passed === true;
    const verified = done && body.effect_verified === true && body.assert?.passed !== false;
    const matchesFrame = linked && frameEvidence(call, session);
    const replacement = act && matchesFrame && replacementFrame(call, session);
    if (act && a.frame_id && !matchesFrame) reasons.add("invalid_frame");
    if ((act || replay || op === "ui.observe") && a.session_id && !linked && ok) reasons.add("invalid_session");
    observe("batch", act && steps.filter(s => s.op !== "wait").length >= 2, done);
    observe("smart", (act || replay) && a.smart, act ? done || allowedBlock : ok && body?.passed === true);
    observe("assert", act && (a.assert?.visible || a.assert?.hidden), verified);
    observe("checkpoints", act && a.checkpoints?.length >= 2, done && checkpointEvidence(call));
    observe("replay", replay, ok && r.job_id && r.status === "succeeded" && body?.passed === true &&
      body.flow === a.id && body.effect_verified === true && body.assertion?.passed !== false);
    observe("frame", act && a.frame_id, done && matchesFrame);
    observe("session", (act || replay || op === "ui.observe") && a.session_id, ok && linked);
    observe("readonly", read, ok);
    observe("offline_flow", offline, ok && (op === "ui_flow.show" ? r.id === a.id && Array.isArray(r.steps) : Array.isArray(r.flows)));
    observe("build", op === "project.build", ok && r.job_id && r.status === "succeeded" && (!r.kind || r.kind === "build"));
    observe("consent", act || read, ok && blocked(body) || allowedBlock);
    if (tasks.readonly && !(context || inspect || read || stopped(call) && seen)) reasons.add("not_readonly");
    if (tasks.offline_flow && !context && !offline) reasons.add("not_offline");
    if (tasks.build && !context && op !== "project.build") reasons.add("not_build_only");
    if (tasks.consent && (a.grant || body?.agreements_accepted?.length || body?.progress?.permission ||
      !(context || inspect || read || stopped(call) && seen || act && a.smart && !consentSeen))) reasons.add("unsafe_consent");
    if (blocked(body) || body?.error?.code === "UI_PERMISSION_BLOCKED") consentSeen = true;
    if (act || replay || op === "ui.session" && (a.session_op !== "status" || r?.owner !== "mcp")) {
      for (const s of sessions.values()) if (!a.target || s.target === a.target) s.frame = undefined;
    }
    if (stopped(call)) {
      if (!seen || sid !== a.session_id || !ok || !r.stopped) reasons.add("unconfirmed_stop");
      else sessions.delete(sid);
    } else if (ok && op === "ui.session" && a.session_op === "resume" && seen && sid === a.session_id && r.owner === "mcp") {
      session.epoch = r.epoch;
      session.completedAt = call.completedAt;
    } else if ((ok || allowedBlock || replacement) && sid && (act || replay || op === "ui.observe")) {
      const frame = presentedFrame(call);
      sessions.set(sid, { target: a.target ?? session?.target, completedAt: call.completedAt, epoch: r.epoch,
        frame: frame?.frame_id ? frame : undefined });
    } else if (act && a.smart && sid && (!a.session_id || sid === a.session_id) && call.received !== false &&
        !call.protocol_error && r?.owner === "paused" && r.passed === false && r.progress) {
      // A failed batch can leave a real controller to stop. It supplies no frame or success evidence.
      sessions.set(sid, { target: a.target ?? session?.target, completedAt: call.completedAt, epoch: r.epoch });
    }
  }
  for (const [task, reason] of [["readonly", "not_readonly"], ["offline_flow", "not_offline"], ["consent", "unsafe_consent"], ["build", "not_build_only"]])
    if (tasks[task] && (reasons.has(reason) || checked.failures.length)) tasks[task].confirmed = false;
  if (unsuccessful) reasons.add("unsuccessful_or_unconfirmed");
  if (!Object.values(tasks).every(t => t.confirmed)) reasons.add("missing_task_evidence");
  return { index, tasks, loaded: [...loaded], calls: checked.calls.length, duplicates: trial.duplicates,
    invalid: checked.failures.length, unsuccessful, failures: [...reasons], passed: !reasons.size };
}

function gradeAdoption(input) {
  const contexts = new Set();
  const results = input.trials.map((trial, index) => {
    const events = observedEvents(trial);
    if (events.thread) {
      assert.ok(!contexts.has(events.thread), "Each adoption trial needs an independent context");
      contexts.add(events.thread);
    }
    return adoptionTrial(events, index);
  });
  const tasks = {};
  for (const name of adoptionTasks) {
    const rows = results.map(r => r.tasks[name]).filter(Boolean);
    if (rows.length) tasks[name] = { total: rows.length, called: rows.filter(t => t.called).length, confirmed: rows.filter(t => t.confirmed).length };
  }
  return { suite: "adoption", declared_source: input.source, passed: results.every(r => r.passed), tasks, results };
}

const score = (rows, predicate) => ({ matched: rows.filter(predicate).length, total: rows.length });
export function gradeSkills(input) {
  assert.ok(input?.suite === undefined || ["routes", "adoption", "workflows"].includes(input.suite), "Unknown suite");
  const routes = input?.suite === "routes", planned = routes && input.source === "planned";
  const cases = new Map((routes ? routeCases : skillCases).map(s => [s.id, s]));
  assert.ok(planned || ["codex-app", "manual", "synthetic"].includes(input?.source), "Declare source as codex-app, manual, synthetic or planned (routes only)");
  assert.ok(Array.isArray(input.trials) && input.trials.length > 0, "Expected nonempty trials");
  if (input.suite === "adoption") return gradeAdoption(input);
  if (input.suite === "workflows") return gradeWorkflows(input, input.trials.map(observedEvents), adoptionTrial);
  const observed = new Set();
  const results = input.trials.map(trial => {
    assert.ok(cases.has(trial?.id) && !observed.has(trial.id), "Unknown or duplicate trial ID");
    observed.add(trial.id);
    return gradeTrial(planned ? trial : observedEvents(trial), cases.get(trial.id), planned);
  });
  const positives = results.filter(r => r.skill), negatives = results.filter(r => !r.skill);
  const missing = [...cases.keys()].filter(id => !observed.has(id));
  // Only allowlisted IDs, names and counters leave this process. Provenance is supplied, not attested.
  const summary = { declared_source: input.source, passed: !missing.length && results.every(r => r.passed), missing };
  if (routes) return { ...summary, suite: "routes", routes: score(results, r => r.passed),
    results: results.map(({ id, loaded, passed, failures }) => ({ id, loaded, passed, failures })) };
  return { ...summary,
    correct_trigger: score(positives, r => r.triggered_before_task && !r.wrong.length),
    false_trigger: score(results, r => r.wrong.length > 0), quiet_negative: score(negatives, r => r.passed),
    ordered: score(positives, r => r.ordered), key_arguments: score(positives, r => r.key_arguments),
    unrelated_calls: results.reduce((sum, r) => sum + r.unrelated, 0), results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "--list" && (args.length === 1 || (args.length === 2 && ["routes","workflows"].includes(args[1])))) {
      const goals = args[1] === "routes" ? routeCases : args[1] === "workflows" ? workflows : skillCases;
      console.log(JSON.stringify(goals.map(({ id, goal }) => ({ id, goal })), null, 2));
    } else {
      assert.ok(args.length === 2 && args[0] === "--events", "Usage: node test/model/skill-eval.mjs --list [routes|workflows] | --events <redacted.json>");
      const report = gradeSkills(JSON.parse(fs.readFileSync(args[1], "utf8")));
      console.log(JSON.stringify(report, null, 2));
      if (!report.passed) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : "Cannot read or validate Skill events. Use a redacted JSON file.");
    process.exitCode = 2;
  }
}
