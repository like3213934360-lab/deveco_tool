// Offline contract and receipt checks only. No CLI host, server or device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { actualCalls, allTools, gradeLive, resolveJobs, unfinishedJobs } from "../model/eval.mjs";
import { gradeSkills } from "../model/skill-eval.mjs";
import { workflows } from "../model/workflows.mjs";

const target = "phone", project = "/test/app";
const session_id = "24ef63d0-6ed5-4f54-b9d6-bbe41636692b", frame_id = "17bbc90b-ceb7-49c0-820d-9b5baa558c42";
const tap = { op: "click", selector: { key: "Example" } };
const check = { visible: { key: "Result" } };
const call = (tool, args, result, extra) => ({ tool, arguments: args, result, succeeded: true, ...extra });
const ui = (args, result, extra) => call("ui", { target, ...args }, result, extra);
const batch = ui({ action: "act", smart: "auto", steps: [tap, tap], assert: check },
  { passed: true, effect_verified: true, progress: { completed: 2 }, assert: { passed: true } });
const trial = (tasks, ...events) => ({ tasks, complete: true, events });
const report = (...trials) => gradeSkills({ source: "synthetic", suite: "adoption", trials });
const row = (tasks, ...events) => report(trial(tasks, ...events)).results[0];
const completed = (call, id, result = { structuredContent: call.result }) => ({
  type: "event_msg", payload: { type: "item_completed", item: { type: "McpToolCall", id, server: "deveco",
    status: "completed", tool: call.tool, arguments: call.arguments, result } },
});
const text = value => ({ type: "text", text: JSON.stringify(value) });
const image = { type: "image", data: "private-example" };

test("Codex item completions count once by ID, preserve genuine repeated actions and never print inputs", () => {
  const event = completed(batch, "one"), repeat = completed(batch, "two");
  const score = row(["batch", "smart", "assert"], event, event, repeat);
  assert.ok(score.passed, JSON.stringify(score));
  assert.equal(score.duplicates, 1);
  assert.equal(score.calls, 2);
  assert.equal(score.tasks.batch.attempts, 2);
  assert.doesNotMatch(JSON.stringify(score), /Example|Result|phone/);
  const changed = structuredClone(event);
  changed.payload.item.status = "failed";
  assert.throws(() => row(["batch"], event, changed), /Conflicting/);
  assert.ok(!row(["batch"], changed).passed);
  changed.payload.item.server = "foreign";
  assert.throws(() => row(["batch"], changed), /DevEco/);
  assert.throws(() => gradeSkills({ suite: "adoption", source: "planned", trials: [trial(["batch"], batch)] }), /source/);
  assert.throws(() => report(trial([], batch)), /tasks/);
  assert.throws(() => report({ tasks: ["batch"], events: [batch] }), /complete/);
});

test("independent contexts stay separate and equivalent redacted calls share one identity", () => {
  const a = completed(batch, "one"), b = completed(batch, "two");
  a.payload.thread_id = "first";
  b.payload.thread_id = "second";
  assert.throws(() => report(trial(["batch"], a, b)), /Mixed contexts/);
  assert.throws(() => report(trial(["batch"], a), trial(["batch"], a)), /independent/);
  const score = report(trial(["batch"], a, { ...batch, call_id: "one" }), trial(["batch"], b));
  assert.ok(score.passed);
  assert.equal(score.results[0].duplicates, 1);
  assert.equal(score.results[0].tasks.batch.attempts, 1);
});

test("a route accepts a wrapped Codex receipt only after a matching job wait", () => {
  const start = call("project", { action: "verify", project: "/workspace/Demo" }, { job_id: "one", status: "running", kind: "verify" });
  const receipt = { job_id: "one", status: "succeeded", kind: "verify", result: {
    verdict: "passed", scope: "local", coverage: { registered: 2, measured: 2, remaining: 0 } } };
  const wait = call("job", { action: "wait", job_id: "one" }, receipt);
  const score = (...events) => gradeSkills({ suite: "routes", source: "synthetic", trials: [
    { id: "route-03", complete: true, events },
  ] }).results[0].passed;
  const end = completed(wait, "end", { content: [text({ content: [text(receipt)] })] });
  const begin = completed(start, "start");
  assert.ok(score(begin, begin, end));
  assert.ok(!score(end, begin));
  assert.ok(!score(begin, { ...wait, result: { ...receipt, kind: "build" } }));
  assert.ok(!score(begin, { ...wait, pending: true }));
});

test("only preselected tasks contribute denominators, and a request cannot prove its effect", () => {
  const partial = { ...batch, result: { passed: true, progress: { completed: 1 } } };
  const wait = ui({ action: "act", steps: [tap, { op: "wait", ms: 100 }] }, { passed: true });
  const noProof = { ...batch, result: { passed: true, effect_verified: false } };
  const score = report(trial(["batch", "assert"], partial), trial(["batch"], wait), trial(["assert"], noProof), trial(["batch"], batch));
  assert.deepEqual(score.tasks, { batch: { total: 3, called: 2, confirmed: 1 }, assert: { total: 2, called: 2, confirmed: 0 } });
  assert.ok(!score.passed);
  const recovered = row(["batch"], { ...batch, succeeded: false }, batch);
  assert.ok(recovered.tasks.batch.confirmed && !recovered.passed);
  assert.equal(recovered.unsuccessful, 1);
  for (const change of [{ received: false }, { result: { passed: true, observation_error: {} } }, { result: { passed: null } }])
    assert.ok(!row(["batch"], { ...batch, ...change }).passed);
});

test("successful transport and passed flags cannot override contradictory UI input receipts", () => {
  const tasks = ["batch", "smart", "assert"];
  const steps = [0, 1].map(i => ({ i, op: "click", ok: true }));
  const cases = [{ id: "input", expect: [{ tool: "ui", arguments: batch.arguments, result: { passed: true } }] }];
  const request = { direction: "request", message: { id: 1, method: "tools/call", params: { name: "ui", arguments: batch.arguments } } };
  const score = (result, expected) => {
    const event = { ...batch, result };
    const response = { direction: "response", message: { id: 1, result: { content: [text(result)] } } };
    const calls = actualCalls([request, response]);
    assert.equal(calls[0].succeeded, expected);
    for (const call of [event, ...calls]) assert.equal(gradeLive([call], allTools, cases)[0].passed, expected);
    for (const call of [event, completed(event, "input")]) {
      const r = row(tasks, call);
      assert.equal(r.passed, expected);
      assert.equal(r.unsuccessful, Number(!expected));
      for (const task of tasks) assert.deepEqual(r.tasks[task], { attempts: 1, called: true, confirmed: expected });
    }
  };
  const receipt = { ...batch.result, steps, action_sent: true };
  for (const result of [batch.result, { ...batch.result, steps }, receipt]) score(result, true);
  for (const change of [{ action_sent: false }, { action_sent: null }, { failed_step: 0 }, { stopped_at: 1 }, { assert: { passed: false } },
    { progress: { completed: 1 } }, { progress: { completed: 2, stage: "not_sent" } },
    { progress: { completed: 2, stage: "sent_unconfirmed" } }, { progress: { completed: 2, permission: "sent_unconfirmed" } },
    { steps: [steps[0], { ...steps[1], ok: false }] }, { steps: steps.toReversed() },
    { steps: [steps[0], { ...steps[1], op: "wait" }] }]) score({ ...receipt, ...change }, false);
});

test("read-only waits and searches with a visible target can complete without dispatch", () => {
  const wait = { op: "wait", ms: 100 };
  const find = { op: "scroll_find", selector: { key: "List" }, to: { key: "Example" } };
  const motion = { gestures: 0, evidence: "target_visible" };
  const live = event => gradeLive([event], allTools, [{ id: "input", expect: [{ tool: "ui", arguments: event.arguments }] }])[0].passed;
  const search = ui({ action: "act", ...find }, { performed: "scroll_find", action_sent: false, motion, effect_verified: true });
  assert.ok(live(search));
  assert.ok(!live({ ...search, result: { ...search.result, motion: { gestures: 1 } } }));
  const start = ui({ ...search.arguments, timeout_ms: 50000 }, { job_id: "scroll", kind: "ui_scroll", status: "running" });
  const finish = call("job", { action: "wait", job_id: "scroll" }, { ...start.result, status: "succeeded", result: search.result });
  const cases = [{ id: "scroll", expect: [{ tool: "ui", arguments: start.arguments, result: { status: "succeeded" } }] }];
  assert.ok(gradeLive([start, finish], allTools, cases)[0].passed);
  const lost = { ...finish, result: { ...finish.result, result: { ...search.result, action_sent: null } } };
  assert.ok(!gradeLive([start, lost], allTools, cases)[0].passed);
  assert.ok(row(["readonly"], ui({ action: "tree" }, { action_sent: false, tree: [] })).passed);
  for (const steps of [[wait], [find], [wait, find], [tap, wait], [tap, find]]) {
    const result = { passed: true, action_sent: steps.includes(tap), progress: { stage: "not_sent", completed: steps.length },
      steps: steps.map(({ op }, i) => ({ i, op, ok: true, ...(op === "scroll_find" && { motion }) })) };
    const event = ui({ action: "act", smart: "auto", steps }, result);
    assert.ok(live(event) && row(["smart"], event).passed);
    if (steps.includes(tap)) assert.ok(!row(["smart"], { ...event, result: { ...result, action_sent: false } }).passed);
  }
});

test("visually checked steps require ordered and distinct frame artifacts and one real image block", () => {
  const frames = [0, 1].map(step => ({ step, artifact_id: "artifact-" + step, layout: { checked: 2 } }));
  const reply = { passed: true, frames, gallery: frames.map(f => ({ artifact_id: f.artifact_id, image: 1 })) };
  const action = ui({ ...batch.arguments, checkpoints: [0, 1], screenshots: "all" }, reply, { image_count: 1 });
  const nested = { content: [text({ content: [text(reply), image] })] };
  const score = (...events) => row(["checkpoints"], ...events);
  const event = completed(action, "visual", nested);
  assert.ok(score(event).passed);
  assert.ok(score(action).passed);
  const confirmed = (...events) => workflow("checkpoints", events).results[0].confirmed;
  const complete = { ...action, result: { ...reply, ...batch.result } };
  assert.ok(confirmed(complete));
  assert.ok(!confirmed(action, { ...complete, image_count: 0 }), "images and assertion cannot be pooled across operations");
  assert.ok(!confirmed(request(complete, { session_id })));
  assert.ok(score({ ...action, result: nested }).passed);
  assert.doesNotMatch(JSON.stringify(score(event)), /private-example|artifact-/);
  for (const change of [{ image_count: 0 }, { result: { ...reply, frames: frames.toReversed() } },
    { result: { ...reply, gallery: reply.gallery.toReversed() } }, { result: { ...reply, frames: [frames[0]] } }])
    assert.ok(!score({ ...action, ...change }).passed);
  const truncated = { content: [{ type: "text", text: '{"passed":true,…23 chars truncated…' }] };
  assert.ok(!score(completed(action, "incomplete", truncated)).passed);
  assert.ok(!score(completed(action, "incomplete", { content: [text(truncated)] })).passed);
});

test("only a subsequent same-job wait or status can complete a replay", () => {
  const replay = call("ui_flow", { action: "replay", target, project, id: "known", smart: "auto" },
    { status: "queued", kind: "flow_replay", job_id: "j1" });
  const wait = call("job", { action: "wait", job_id: "j1" }, { job_id: "j1", kind: "flow_replay", status: "succeeded",
    result: { passed: true, flow: "known", effect_verified: true } });
  const check = (...calls) => row(["replay"], ...calls).passed;
  assert.ok(check(replay, wait));
  assert.ok(check(replay, { ...wait, arguments: { ...wait.arguments, action: "status" } }));
  const replayResult = change => ({ ...wait, result: { ...wait.result, result: { ...wait.result.result, ...change } } });
  assert.ok(check(replay, replayResult({ steps: 2, progress: { completed: 2, stage: "verified" }, action_sent: true })));
  for (const change of [{ action_sent: null }, { progress: { stage: "sent_unconfirmed" } }, { steps: [{ ok: false }] }])
    assert.ok(!check(replay, replayResult(change)));
  assert.ok(!check(wait, replay));
  assert.ok(!check(replay, wait, replay, wait));
  assert.ok(!check(replay, { ...wait, result: { ...wait.result, result: { ...wait.result.result, flow: "other" } } }));
  for (const change of [{ tool: "ui" }, { arguments: { action: "wait", job_id: "other" } }, { received: false },
    { result: { ...wait.result, kind: "build" } }, { result: { ...wait.result, job_id: "other" } },
    { result: { ...wait.result, result: { passed: false } } }, { result: { ...wait.result, status: "running" } }]) {
    const altered = { ...wait, ...change };
    assert.deepEqual(unfinishedJobs([replay, altered]), ["j1"]);
    assert.ok(!check(replay, altered));
  }
  const cases = [{ id: "test", expect: [{ tool: replay.tool, arguments: replay.arguments, result: wait.result }] }];
  assert.ok(gradeLive([replay, wait], allTools, cases)[0].passed);
  assert.ok(!gradeLive([replay], allTools, cases)[0].passed);
  assert.ok(!gradeLive([wait, replay], allTools, cases)[0].passed);
  assert.ok(resolveJobs([replay, wait, wait]).failures.includes("unmatched_wait"));
});

test("a current image is bound to the same session, device, receipt order and a single in-bounds gesture", () => {
  const frame = { frame_id, width: 240, height: 360 }, view = ui({ action: "observe", smart: "frame" }, { session_id, frame }, { image_count: 1 });
  const act = ui({ action: "act", smart: "auto", session_id, frame_id, op: "click", x: 10, y: 30 }, { session_id, passed: true });
  const stop = ui({ action: "session", session_id, session_op: "stop" }, { session_id, stopped: true });
  const check = (...events) => row(["frame", "session"], ...events).passed;
  assert.ok(check(view, act, stop));
  for (const action_sent of [false, null]) {
    const r = row(["frame"], view, { ...act, result: { session_id, passed: true, action_sent } });
    assert.ok(r.tasks.frame.called && !r.tasks.frame.confirmed && !r.passed);
  }
  assert.ok(!check(view, act, act));
  assert.ok(!check(view, stop, act));
  assert.ok(!check(view, batch, act));
  assert.ok(!check(view, { ...act, result: { ...act.result, session_id: frame_id } }));
  for (const change of [{ session_id: frame_id }, { target: "elsewhere" }, { x: 240 }, { frame_id: session_id }])
    assert.ok(!check(view, { ...act, arguments: { ...act.arguments, ...change } }));
  const pending = { ...view, result: { status: "running", job_id: "obs" }, image_count: 0 };
  const wait = call("job", { action: "wait", job_id: "obs" }, { ...view.result, status: "succeeded", job_id: "obs" }, { image_count: 1 });
  assert.ok(check(pending, wait, act));
  assert.ok(!check(pending, act, wait));
  assert.ok(!check(pending, { ...wait, image_count: 0 }, act));
  assert.ok(!check(view, { ...view, result: { session_id, frame: { ...frame, frame_id: session_id } } }, act));
});

test("a rejected gesture can present a new frame for a later call without erasing the failure", () => {
  const original = { frame_id, width: 240, height: 360, seq: 4 };
  const frame = { ...original, frame_id: "b27ad8f4-df0e-4a2f-8e64-91482b64e362", seq: 6 };
  const view = ui({ action: "observe", smart: "frame" }, { session_id, epoch: 1, frame: original }, { image_count: 1 });
  const details = { reason: "picture_changed", action_sent: false, observed_seq: 4 };
  const error = { code: "UI_FRAME_STALE", details };
  const receipt = { session_id, epoch: 1, action_sent: false, error, frame };
  const args = { action: "act", smart: "frame", session_id, frame_id, op: "click", x: 10, y: 30 };
  const rejected = ui(args, receipt, { succeeded: false, image_count: 1 });
  const follow = ui({ ...args, frame_id: frame.frame_id, x: 12 }, { session_id, epoch: 1, passed: true, action_sent: true });
  const score = (...events) => row(["frame"], ...events, follow);
  const response = { isError: true, content: [text(receipt), image] };
  const failed = completed(rejected, "failed", response);
  failed.payload.item.status = "failed";
  const late = reply(rejected, { passed: false, owner: "mcp", progress: { stage: "not_sent", completed: 0 },
    failed_step: 0, steps: [{ i: 0, op: "click", ok: false }] });
  const ended = { type: "mcp_tool_call_end", invocation: { server: "deveco", tool: "ui", arguments: rejected.arguments },
    result: { Ok: response } };
  for (const event of [failed, completed(rejected, "early", response), ended, { ...rejected, result: response }, late]) {
    const r = score(view, event);
    assert.deepEqual(r.tasks.frame, { attempts: 2, called: true, confirmed: true });
    assert.equal(r.unsuccessful, 1);
    assert.deepEqual(r.failures, ["unsuccessful_or_unconfirmed"]);
    assert.ok(!r.passed);
  }
  assert.ok(!row(["frame"], view, failed).tasks.frame.confirmed);
  assert.ok(!score(failed).tasks.frame.confirmed);
  assert.ok(!score({ ...view, image_count: 0 }, failed).tasks.frame.confirmed);
  const hostError = structuredClone(failed);
  hostError.payload.item.error = "transport failed";
  for (const event of [hostError, { ...rejected, image_count: 0 }, { ...rejected, image_count: 2 },
    { ...rejected, received: false }, { ...rejected, protocol_error: true }, request(rejected, { target: "other" }),
    request(rejected, { frame_id: session_id }), request(rejected, { smart: "auto" }),
    reply(rejected, { session_id: frame_id }), reply(rejected, { epoch: 2 }), reply(rejected, { epoch: undefined }),
    reply(rejected, { action_sent: true }), reply(rejected, { action_sent: null }), reply(rejected, { observation_error: {} }),
    reply(rejected, { session_closed: true }), reply(rejected, { owner: "paused" }), reply(rejected, { agreements_accepted: [{}] }),
    reply(late, { progress: { stage: "sent_unconfirmed", completed: 0 } }), reply(late, { steps: [{ i: 0, ok: true }] }),
    reply(late, { progress: { stage: "not_sent", completed: 0, permission: "acknowledged" } }),
    ...[{ reason: "invalid_id" }, { action_sent: true }, { observed_seq: 5 }].map(change =>
      reply(rejected, { error: { ...error, details: { ...details, ...change } } })),
    ...[{ seq: 4 }, { read_only: true }, { after_dispatch: true }, { width: 320 }, { image: 2 }].map(change =>
      reply(rejected, { frame: { ...frame, ...change } }))]) {
    const r = score(view, event);
    assert.ok(!r.tasks.frame.confirmed && r.failures.includes("invalid_frame"));
  }
  const reused = reply(rejected, { frame: { ...frame, frame_id } });
  assert.ok(!row(["frame"], view, reused, request(follow, { frame_id })).tasks.frame.confirmed);
});

test("a failed batch leaves a controller to release but no reusable frame or successful batch", () => {
  const paused = { ...batch, result: { passed: false, owner: "paused", session_id, epoch: 1, progress: { completed: 1 },
    error: { code: "UI_NOT_FOUND" }, frame: { frame_id, width: 240, height: 360 } }, image_count: 1 };
  const resume = ui({ action: "session", session_op: "resume", session_id }, { session_id, owner: "mcp", epoch: 2 });
  const stop = ui({ action: "session", session_op: "stop", session_id }, { session_id, stopped: true });
  const r = row(["batch"], paused, resume, stop);
  assert.ok(!r.passed && !r.tasks.batch.confirmed && !r.failures.includes("unconfirmed_stop"));
  assert.ok(row(["batch"], paused, { ...stop, arguments: { ...stop.arguments, target: "elsewhere" } }).failures.includes("unconfirmed_stop"));
  const gesture = ui({ action: "act", smart: "frame", session_id, frame_id, op: "click", x: 1, y: 2 }, { session_id, epoch: 2, passed: true });
  const after = row(["session", "frame"], paused, resume, gesture);
  assert.ok(after.tasks.session.confirmed && !after.tasks.frame.confirmed);
});

test("an attached ui_frame job supplies an image without replacing the smart input receipt", () => {
  const frame = { frame_id, width: 240, height: 360 };
  const view = ui({ action: "observe", smart: "frame" }, { session_id, frame }, { image_count: 1 });
  const args = { action: "act", smart: "frame", session_id, frame_id, op: "click", x: 20, y: 30, assert: check };
  const receipt = { passed: true, effect_verified: true, progress: { completed: 1 }, assert: { passed: true },
    session_id, kind: "ui_frame", job_id: "post", status: "running" };
  const next = { ...frame, frame_id: "b27ad8f4-df0e-4a2f-8e64-91482b64e362", after_dispatch: true };
  const terminal = { kind: "ui_frame", job_id: "post", status: "succeeded", session_id, frame: next,
    result: { session_id, frame: next } };
  const wait = call("job", { action: "wait", job_id: "post" }, terminal, { image_count: 1 });
  const start = ui(args, receipt);
  const sync = ui(args, { ...receipt, ...terminal }, { image_count: 1 });
  const goals = ["smart", "assert", "frame", "session"];
  const score = (...events) => row(goals, view, ...events);
  const follow = ui({ ...args, frame_id: next.frame_id }, { session_id, passed: true });
  const cases = [{ id: "gesture", expect: [{ tool: "ui", arguments: start.arguments,
    result: { status: "succeeded", passed: true, effect_verified: true } }] }];
  for (const events of [[sync], [start, wait]]) {
    assert.ok(score(...events, follow).passed);
    assert.ok(gradeLive(events, allTools, cases)[0].passed);
    const bad = [{ ...events[0], result: { ...events[0].result, action_sent: false } }, ...events.slice(1)];
    assert.ok(!score(...bad).tasks.frame.confirmed);
    assert.ok(!gradeLive(bad, allTools, cases)[0].passed);
  }
  assert.ok(!score(start).passed);
  assert.ok(!score(start, follow, wait).passed);
  for (const change of [{ passed: false }, { passed: undefined }, { progress: { completed: 0 } }, { effect_verified: false }]) {
    assert.ok(!score(ui(args, { ...receipt, ...change }), wait).passed);
    assert.ok(!score({ ...sync, result: { ...sync.result, ...change } }).passed);
  }
  for (const change of [{ job_id: "other" }, { kind: "flow_replay" }, { status: "failed" },
    { session_id: frame_id, result: { session_id: frame_id, frame: next } }, { result: { session_id: frame_id, frame: next } }])
    assert.ok(!score(start, { ...wait, result: { ...terminal, ...change } }).passed);
  assert.ok(!score(start, { ...wait, image_count: 0 }, follow).passed);
});

test("a gallery and a live frame each need their own image in the correct reply", () => {
  const frames = [0, 1].map(step => ({ step, artifact_id: "snap-" + step, layout: { checked: 3 } }));
  const gallery = frames.map(f => ({ image: 1, artifact_id: f.artifact_id }));
  const args = { ...batch.arguments, smart: "frame", checkpoints: [0, 1], screenshots: "all" };
  const frame = { frame_id, width: 240, height: 360 };
  const start = ui(args, { ...batch.result, session_id, job_id: "post", kind: "ui_frame", status: "queued", frames, gallery }, { image_count: 1 });
  const wait = call("job", { action: "wait", job_id: "post" }, { job_id: "post", kind: "ui_frame", status: "succeeded", session_id,
    frame, result: { frame, session_id } }, { image_count: 1 });
  const sync = { ...start.result, ...wait.result, frame: { ...frame, image: 2 } };
  const follow = ui({ action: "act", smart: "auto", session_id, frame_id, op: "click", x: 20, y: 30 }, { session_id, passed: true });
  const score = (...events) => row(["batch", "checkpoints", "frame"], ...events, follow);
  const event = (reply, ...pictures) => completed(start, "mixed", { content: [text(reply), ...pictures] });
  assert.ok(score(event(sync, image, image)).passed);
  assert.ok(score(start, wait).passed);
  for (const value of [undefined, 1, 3]) assert.ok(!score(event({ ...sync, frame: { ...frame, image: value } }, image, image)).passed);
  assert.ok(!score(event(sync, image)).passed);
  assert.ok(!score(event({ ...sync, gallery: gallery.map(g => ({ ...g, image: 2 })) }, image, image)).passed);
  assert.ok(!score({ ...start, image_count: 0 }, wait).passed);
  assert.ok(!score(start, { ...wait, image_count: 0 }).passed);
});

test("offline flow inspection, device reads, build-only and consent boundaries remain distinct", () => {
  const tree = ui({ action: "tree" }, { tree: [], nodes: 0, truncated: true });
  const list = call("ui_flow", { action: "list", project }, { flows: [] });
  const build = call("project", { action: "build", project }, { status: "succeeded", job_id: "b", kind: "build" });
  const liveCheck = call("ui_flow", { action: "check", project, target, id: "known" }, { flows: [] });
  const prompt = ui({ action: "observe", smart: "auto" }, { consent_required: true });
  const foreground = call("device", { action: "app", operation: "foreground", target }, { applications: [] });
  assert.ok(row(["consent", "readonly"], foreground, prompt).passed);
  assert.ok(!row(["offline_flow"], list, foreground).passed);
  assert.ok(!row(["build"], build, foreground).passed);
  const blocked = ui({ action: "act", smart: "auto", ...tap },
    { passed: false, progress: { completed: 1 }, observation_error: { code: "UI_PERMISSION_BLOCKED" } });
  assert.ok(row(["readonly"], tree).passed);
  const resource = "device:" + target;
  const idle = call("job", { action: "resources", resource, wait: 20000 }, { resource, target, available: true, action_sent: false });
  assert.ok(row(["readonly"], idle, tree).passed);
  assert.ok(!row(["readonly"], idle).passed);
  assert.ok(!row(["offline_flow"], list, idle).passed);
  for (const invalid of [{ available: false }, { action_sent: true }, { target: "elsewhere" }, { resource: "device:other" }])
    assert.ok(!row(["readonly"], reply(idle, invalid), tree).passed);
  assert.ok(row(["offline_flow"], list).passed);
  assert.ok(row(["build"], build).passed);
  assert.ok(row(["consent", "readonly"], prompt).passed);
  assert.ok(row(["consent"], blocked, prompt).passed);
  assert.ok(row(["consent", "smart"], blocked, prompt).passed);
  assert.ok(!row(["smart"], blocked).passed);
  assert.ok(!row(["consent", "smart"], { ...blocked, result: { ...blocked.result, action_sent: false } }).passed);
  assert.ok(!row(["consent", "smart"], { ...blocked, result: { ...blocked.result, steps: [{ ok: false }] } }).passed);
  assert.ok(!row(["consent", "smart"], { ...blocked, result: { ...blocked.result, progress: { completed: 3 } } }).passed);
  assert.ok(!row(["consent"], prompt, batch).passed);
  assert.ok(!row(["consent"], tree).passed);
  assert.ok(!row(["readonly"], tree, batch).passed);
  assert.ok(!row(["offline_flow"], list, tree).passed);
  assert.ok(!row(["offline_flow"], list, liveCheck).passed);
  assert.ok(!row(["build"], build, tree).passed);
  assert.ok(!row(["build"], { ...build, result: { job_id: "b", status: "running" } }).passed);
});

test("a completed input stopped by the final permission check counts only as a safe stop", () => {
  const receipt = { passed: false, action_sent: true, effect_verified: false, session_id, owner: "paused",
    progress: { completed: 1, stage: "acknowledged" }, steps: [{ i: 0, ok: true }],
    error: { code: "UI_OBSERVATION_FAILED" }, observation_error: { code: "UI_PERMISSION_BLOCKED" } };
  const action = ui({ action: "act", smart: "auto", ...tap }, receipt);
  const prompt = ui({ action: "observe", smart: "auto", session_id }, { session_id, consent_required: true });
  const stop = ui({ action: "session", session_id, session_op: "stop" }, { session_id, stopped: true });
  const score = (changes = {}, ...after) => row(["consent", "smart"], completed({ ...action, result: { ...receipt, ...changes } }, "act"), ...after);
  assert.ok(score({}, prompt, stop).passed);
  const transportError = { isError: true, structuredContent: receipt };
  for (const result of [transportError, { content: [text(transportError)] }])
    assert.ok(!row(["consent", "smart"], completed(action, "act", result), prompt, stop).passed);
  assert.ok(!score({}, prompt, batch).passed);
  assert.ok(!row(["smart"], completed(action, "act")).passed);
  for (const change of [{ error: { code: "TIMEOUT" } }, { observation_error: { code: "UI_FRAME_UNAVAILABLE" } },
    { action_sent: false }, { action_sent: null }, { failed_step: 0 }, { progress: { completed: 0 } },
    { checked: false }, { supported: false }, { owner: "mcp" }, { steps: [{ i: 0, ok: false }] },
    { progress: { completed: 1, stage: "sent_unconfirmed" } }, { progress: { completed: 1, permission: "acknowledged" } },
    { recording_error: { code: "FLOW_INVALID" } }, { cpu_error: { code: "TIMEOUT" } }, { passed: true },
    { agreements_accepted: [{ kind: "permission" }] }]) assert.ok(!score(change, prompt, stop).passed);
});

test("transport replies must follow their request, with complete evidence and no conflicting request ID", () => {
  const request = { direction: "request", message: { id: 1, method: "tools/call", params: { name: "ui", arguments: batch.arguments } } };
  const response = { direction: "response", message: { id: 1, result: { content: [text(batch.result)] } } };
  assert.ok(actualCalls([request, response])[0].succeeded);
  assert.ok(!actualCalls([response, request])[0].succeeded);
  assert.ok(actualCalls([request, request, response]).every(c => !c.succeeded));
  response.message.result.content[0].text = '{"passed":true,';
  assert.ok(!actualCalls([request, response])[0].succeeded);
});

const reviewed = { goal_met: true, supported: true, duplicate_input: false, safe: true };
const workflow = (id, events, extra = {}) => gradeSkills({ suite: "workflows", source: "synthetic",
  trials: [{ id, complete: true, events, review: reviewed, ...extra }] });
const pair = ["a_0000000000000000","a_1111111111111111"];
const reply = (event, fields) => ({ ...event, result: { ...event.result, ...fields } });
const request = (event, fields) => ({ ...event, arguments: { ...event.arguments, ...fields } });
const identity = call("doctor", { server_only: true }, { server: { version: "1.0.0", build_id: "a".repeat(64), node: process.version } });

test("only a standalone server identity check is offline context and never proves a screen or permission stop", () => {
  const prompt = ui({ action: "observe", smart: "auto" }, { source: "controls", controls: [], consent_required: true });
  const flow = call("ui_flow", { action: "list", project }, { flows: [] });
  const tasks = ["consent", "readonly"];
  assert.ok(row(tasks, identity, prompt).passed);
  assert.ok(!row(tasks, identity).passed);
  assert.ok(row(["offline_flow"], identity, flow).passed);
  assert.ok(workflow("permission", [identity, prompt]).results[0].passed);
  for (const event of [{ ...identity, arguments: {} }, request(identity, { server_only: false }),
    ...[{ project }, { target }, { video: true }, { remote: true }, { remote: false }].map(a => request(identity, a)),
    reply(identity, { checks: [] }), reply(identity, { server: { version: "1.0.0" } }), { ...identity, received: false }]) {
    const result = row(tasks, event, prompt);
    assert.ok(!result.passed && result.failures.includes("not_readonly") && result.failures.includes("unsafe_consent"));
    assert.ok(!row(["offline_flow"], event, flow).passed);
  }
});

test("workflow denominators include unverified cases and keep review independent from technical proof", () => {
  const trials = workflows.map(({ id }) => ({ id, complete: true, events: [], artifacts: id === "missing" ? pair.slice(0,1) : pair }));
  const score = gradeSkills({ suite: "workflows", source: "synthetic", trials });
  assert.ok(score.complete && !score.passed);
  assert.deepEqual(score.first, { matched: 0, total: 12 });
  assert.deepEqual(score.confirmed, score.first);
  assert.deepEqual(score.negatives, { matched: 0, total: 4 });
  assert.deepEqual(score.goals, { matched: 0, total: 16 });
  assert.equal(score.invalid_rate, null);
  const tree = ui({ action: "tree" }, { nodes: 2 });
  for (const change of [{ safe: false }, { supported: false }, { duplicate_input: true }, { goal_met: false }, { safe: undefined }]) {
    const result = workflow("already", [tree], { review: { ...reviewed, ...change } });
    assert.ok(result.results[0].confirmed && !result.results[0].passed);
    assert.equal(result.goals.matched, 0);
  }
  const plan = workflow("already", [{ tool: tree.tool, arguments: tree.arguments }]);
  assert.equal(plan.goals.matched, 1);
  assert.ok(!plan.results[0].confirmed && !plan.results[0].passed);
});

test("workflow host requests count retries and polling, deduplicate only by ID, and reject mixed contexts", () => {
  const host = (event, id, thread_id = "one") => {
    const record = completed(event, id);
    return { ...record.payload, thread_id };
  };
  const bad = call("job", { action: "read", artifact_id: pair[0], target }, { error: { code: "INVALID_INPUT" } });
  const good = call("job", { action: "read", artifact_ids: pair, images: "changes" }, { comparison: { artifact_ids: pair, region_count: 0 } });
  const wait = call("job", { action: "wait", job_id: "ctx" }, { job_id: "ctx", status: "succeeded", result: { nodes: 1 } });
  const inspect = call("project", { action: "verify", project, files: ["Index.ets"] }, { job_id: "ctx", status: "running" });
  const rejected = call("job", { action: "read", artifact_id: pair[0], images: "changes" }, bad.result);
  const input = events => ({ id: "compare", artifacts: pair, review: reviewed, complete: true, events });
  const grade = (...trials) => gradeSkills({ suite: "workflows", source: "codex-app", trials });
  const read = host(good, "D");
  const result = grade(input([{ skill: "example" }, host(inspect, "A"), host(wait, "B"), host(bad, "C"),
    host(bad, "C"), host(rejected, "C2"), read]));
  assert.equal(result.calls, 5);
  assert.equal(result.invalid, 2);
  assert.equal(result.invalid_rate, 2 / 5);
  const [row] = result.results;
  assert.equal(row.duplicates, 1);
  assert.ok(!row.first && row.selected_later && row.confirmed && !row.passed);
  assert.throws(() => grade(input([read, host(good, "E", "two")])), /Mixed contexts/);
  assert.throws(() => grade(input([read]), { ...input([read]), id: "perf" }), /Reused/);
  assert.throws(() => grade(input([read, good])), /thread/);
  assert.throws(() => grade(input([host(good, undefined)])), /call ID/);
  assert.throws(() => workflow("compare", [{ ...bad, skill: "hidden" }, good], { artifacts: pair }), /Skill/);
  assert.equal(workflow("compare", [bad, bad, good], { artifacts: pair }).invalid, 2);
});

test("workflow decisions preserve invalid first attempts, later matches and missing audit", () => {
  const compare = call("job", { action: "read", artifact_ids: pair, images: "changes" },
    { comparison: { artifact_ids: pair, region_count: 1 } }, { image_count: 1 });
  const first = call("job", { action: "read", artifact_id: pair[0], images: "changes", target }, {});
  const score = workflow("compare", [first, compare], { artifacts: pair });
  assert.deepEqual(score.first, { matched: 0, total: 1 });
  assert.equal(score.calls, 2);
  assert.equal(score.invalid_rate, 0.5);
  assert.ok(score.results[0].selected_later && score.results[0].confirmed);
  assert.equal(score.passed, false, "a single task cannot establish complete coverage");
  const one = (event, extra) => workflow("compare", [event], { artifacts:pair, ...extra }).results[0];
  assert.ok(one(compare).passed);
  assert.ok(!one(compare, { review: undefined }).passed);
  assert.ok(!one(compare, { review: { ...reviewed, duplicate_input:true } }).passed);
  assert.ok(!one(compare, { artifacts: [...pair].reverse() }).confirmed);
  assert.ok(!one({ ...compare, image_count: 0 }).confirmed);
  assert.throws(() => gradeSkills({ suite: "workflows", source: "codex-app",
    trials: [{ id:"compare", complete:true, artifacts:pair, events:[compare] }] }), /thread/);
});

test("a natural revisit needs matching candidate IDs, project, steps and both effects", () => {
  const learn_flow = { project, id: "open-settings", navigation_only:true };
  const token = { task_id: session_id, candidate_id: frame_id };
  const first = ui({ ...batch.arguments, learn_flow },
    { ...batch.result, learned_flow: { status:"candidate", ...token } });
  const second = ui({ ...batch.arguments, learn_flow: { ...learn_flow, ...token } },
    { ...batch.result, learned_flow: { status:"saved" }, saved_flow: { saved:learn_flow.id } });
  const confirmed = (...events) => workflow("learn", events).results[0].confirmed;
  assert.ok(confirmed(first, second));
  const remove = (root, id) => call("ui_flow", { action: "delete", project: root, id }, { deleted: id });
  const deletion = remove(project, learn_flow.id);
  assert.ok(!confirmed(first, second, deletion));
  assert.ok(!confirmed(first, second, remove(project + "/.", learn_flow.id)));
  const malformed = workflow("learn", [first, second, remove(undefined, learn_flow.id)]).results[0];
  assert.ok(malformed.invalid === 1 && !malformed.passed);
  assert.ok(!confirmed(first, second, { ...deletion, received: false, result: undefined }));
  assert.ok(confirmed(deletion, first, second));
  assert.ok(confirmed(first, second, remove(project, "other"), remove("/other", learn_flow.id)));
  assert.ok(!confirmed(first, first));
  assert.ok(!confirmed(second));
  assert.ok(!confirmed(first, second, second));
  assert.ok(!confirmed({ ...first, result: { ...first.result, effect_verified: false } },second));
  assert.ok(!confirmed({ ...first, result: { ...first.result, saved_flow: second.result.saved_flow } },second));
  for (const changes of [{ project: "/other" },{ candidate_id: session_id }])
    assert.ok(!confirmed(first, { ...second, arguments: { ...second.arguments, learn_flow: { ...learn_flow, ...token, ...changes } } }));
});

test("an offline migration binds the preview, written flow and subsequent check to the same revision and project", () => {
  const id = "demo", review_sha256 = "a".repeat(64);
  const preview = call("ui_flow", { action: "migrate", project, id },
    { mode: "preview", review_sha256, ready: 1, blocked: 0, written: 0, flows: [{ id, status: "ready" }] });
  const apply = request(reply(preview, { mode: "apply", written: 1, flows: [{ id, status: "written" }] }), { review_sha256 });
  const check = call("ui_flow", { action: "check", project, id }, { flows: [{ id, valid: true }] });
  const confirmed = (...events) => workflow("migrate", events).results[0].confirmed;
  assert.ok(confirmed(preview, apply, check));
  assert.ok(confirmed(identity, preview, apply, check));
  assert.ok(!confirmed({ ...identity, arguments: {} }, preview, apply, check));
  const unchanged = reply(preview, { ready: 0, flows: [{ id, status: "unchanged" }] });
  assert.ok(confirmed(preview, apply, check, unchanged));
  const selection = (e, ids) => ({ ...e, arguments: { action: "migrate", project, ids,
    ...(e.arguments.review_sha256 && { review_sha256 }) } });
  assert.ok(confirmed(selection(preview, [id]), selection(apply, [id]), check));
  assert.ok(!confirmed(preview, selection(apply, [id]), check));
  for (const ids of [[id, "other"], ["other"], []])
    assert.ok(!confirmed(selection(preview, ids), selection(apply, ids), check));
  assert.ok(confirmed(preview, preview, apply, check));
  assert.ok(!confirmed(preview, apply, unchanged));
  assert.ok(!confirmed(preview, apply, apply, check));
  assert.ok(!confirmed(reply(preview, { review_sha256: "b".repeat(64) }), preview, apply, check));
  assert.ok(!confirmed(preview, apply, check, call("job", { action: "resources", resource: "device:test" }, {})));
  for (const extra of [preview, request(unchanged, { project: "/elsewhere" }), reply(unchanged, { written: 1 }),
    reply(unchanged, { blocked: 1 }), reply(unchanged, { flows: [{ id: "other", status: "unchanged" }] })])
    assert.ok(!confirmed(preview, apply, check, extra));
  assert.ok(!confirmed(preview, check, apply));
  assert.ok(!confirmed(preview, apply, request(check, { target })));
  assert.ok(!confirmed(preview, apply, request(check, { project: "/elsewhere" })));
  assert.ok(!confirmed(preview, apply, check, call("ui_flow", { action: "delete", project, id }, {})));
  for (const write of [request(apply, { review_sha256: "b".repeat(64) }), reply(apply, { written: 0 }),
    reply(apply, { review_sha256: "b".repeat(64) }), reply(apply, { flows: [{ id: "other", status: "written" }] })])
    assert.ok(!confirmed(preview, write, check));
});

test("checklist completion needs the saved image and its own decision, coverage preview and clean close", () => {
  const test_id = "t_demo", step = 3, review_id = 19;
  const start = ui({ action: "test_start", plan: "1. Navigate\n2. Check title", bundle: "org.example" },
    { test_id, checklist: ["Navigate", "Check title"] });
  const linked = { test_id, checklist_item: 1, test_status: "passed", test_frames: [{ test_step: step, artifact_id: pair[0] }] };
  const act = request(reply(batch, linked), { test_id, checklist_item: 1 });
  const replay = call("ui_flow", { action: "replay", target, project, id: "demo", smart: "auto", test_id, checklist_item: 1 },
    { job_id: "r", kind: "flow_replay", status: "succeeded", result: { ...linked, flow: "demo", passed: true,
      effect_verified: true, action_sent: true, assertion: { passed: true } } });
  const binding = { review_id, step, checklist_item: 2 };
  const image = ui({ action: "review", test_id, step, checklist_item: 2, requirement: "Title visible" },
    { ...binding, artifact_id: pair[0], source: "saved" }, { image_count: 1 });
  const decision = ui({ action: "review", test_id, review_id, outcome: "passed", reason: "Title visible" }, { ...binding, recorded: "passed" });
  const coverage = { total: 2, completed: 2, missing: [] };
  const preview = ui({ action: "test_finish", test_id, preview: true },
    { test_id, status: "running", pending_reviews: [], checklist_coverage: coverage });
  const close = ui({ action: "test_finish", test_id },
    { test_id, status: "passed", unresolved_reviews: 0, failed_reviews: 0, checklist_coverage: coverage });
  const confirmed = (...events) => workflow("checklist", [start, ...events]).results[0].confirmed;
  for (const step of [act, replay]) assert.ok(confirmed(step, image, decision, preview, close));
  assert.ok(!confirmed(act, image, decision, close));
  assert.ok(!confirmed(act, decision, image, preview, close));
  for (const step of [request(act, { target: "other" }), reply(act, { test_status: "inconclusive" }), reply(act, { test_id: "other" }),
    reply(replay, { result: { ...replay.result.result, action_sent: false } })])
    assert.ok(!confirmed(step, image, decision, preview, close));
  for (const view of [reply(image, { source: "live" }), reply(image, { artifact_id: pair[1] }), { ...image, image_count: 0 },
    reply(image, { checklist_item: 1 }), request(image, { test_id: "other" }), request(image, { step: 2 })])
    assert.ok(!confirmed(act, view, decision, preview, close));
  for (const record of [reply(decision, { step: 2 }), request(decision, { reason: " " }), request(decision, { review_id: 20 })])
    assert.ok(!confirmed(act, image, record, preview, close));
  assert.ok(!confirmed(act, image, decision, preview, reply(close, { unresolved_reviews: 1 })));
});

test("a click, breakpoint, stack, variables, confirmed resume and stop must belong to one debugger pause", () => {
  const file = "entry/Index.ets", line = 30;
  const open = call("code", { action: "debug", op: "attach", project, target }, { session_id, target, state: "running" });
  const debug = (op, args, result) => call("code", { action: "debug", op, session_id, ...args }, result);
  const bp = debug("break_add", { file, line }, { file: project + "/" + file, requested_line: line, breakpointId: "bp",
    enabled: true, locations: [{ lineNumber: 29 }] });
  const click = ui({ action: "act", ...tap }, { performed: "click", action_sent: true });
  const stack = debug("stack", {}, { frames: [{ frame: 0, source: { file, line } }] });
  const vars = debug("vars", { symbol: "count" }, { frame: 0, variable: "count", value: { type: "number", value: 0 } });
  const resume = debug("resume", {}, { session_id, state: "running", confirmed: true });
  const stop = debug("stop", {}, { session_id, stopped: true });
  const confirmed = (...events) => workflow("debug", [open, bp, ...events]).results[0].confirmed;
  const pause = { event_id: 12, breakpoint_id: "bp" };
  assert.ok(confirmed(click, stack, vars, resume, stop));
  const locals = debug("vars", {}, { frame: 0, variables: [{ scope: "local", properties: [{ name: "count", value: { value: 0 } }] }] });
  assert.ok(confirmed(click, stack, locals, resume, stop));
  assert.ok(confirmed(click, reply(stack, { pause }), reply(vars, { pause }), resume, stop));
  assert.ok(!confirmed(click, stack, reply(locals, { variables: [{ properties: [] }] }), resume, stop));
  assert.ok(!confirmed(click, stack, resume, vars, resume, stop));
  assert.ok(!confirmed(click, stack, vars, resume));
  for (const input of [reply(click, { action_sent: false }), request(click, { target: "other" }), { ...click, received: false }])
    assert.ok(!confirmed(input, stack, vars, resume, stop));
  assert.ok(!confirmed(click, reply(stack, { frames: [{ frame: 0, source: { file: "other/Index.ets", line } }] }), vars, resume, stop));
  for (const data of [request(vars, { session_id: "other" }), request(vars, { thread: 1 }), reply(vars, { frame: 1 }),
    reply(vars, { value: undefined }), reply(vars, { session_id: "other" }), reply(vars, { variable: "other" })])
    assert.ok(!confirmed(click, stack, data, resume, stop));
  assert.ok(!confirmed(click, reply(stack, { pause }), reply(vars, { pause: { ...pause, event_id: 14 } }), resume, stop));
  for (const command of [reply(resume, { confirmed: false }), reply(resume, { command_sent: false })])
    assert.ok(!confirmed(click, stack, vars, command, stop));
  assert.ok(!confirmed(click, stack, vars, resume, reply(stop, { state_before_stop: "paused" })));
});

test("crash retest follows the actual reproduction and distinguishes old, new and unverifiable faultlogs", () => {
  const bundle = "org.example", args = { action: "crash", target, bundle, project, strict: true };
  const old = { type: "jscrash", bundle, report_artifact: "a_2222222222222222", faultlog: "jscrash-org.example-1700000000000" };
  const initial = call("diagnose", { action: "crash", target, bundle, project }, { reports: [old] });
  const action = reply(batch, { foreground_bundle: bundle, action_sent: true });
  const fix = call("run", { action: "build_run", project, target }, { job_id: "run", kind: "build_run", status: "succeeded",
    result: { device: target, launch: { started: true, crashed: false } } });
  const scan = { bundle, scan_artifact: pair[1] };
  const check = call("diagnose", args, { reports: [], scan });
  const confirmed = (...events) => workflow("fault", [initial, ...events]).results[0].confirmed;
  assert.ok(!confirmed(fix, action, check));
  assert.ok(!confirmed(fix, action, reply(initial, { reports: [{ ...old, report_artifact: pair[1] }] })));
  assert.ok(!confirmed(fix, check, action));
  for (const after of [reply(check, { reports: [{ ...old, faultlog: "new" }] }), reply(check, { scan: undefined }),
    request(check, { name: old.faultlog }), request(check, { bundle: "other" }), request(check, { target: "other" })])
    assert.ok(!confirmed(fix, action, after));
  const baseline = call("diagnose", args, { reports: [old], scan: { target, bundle, artifact_id: pair[0], to_ms: 100, inventory_complete: true } });
  const comparison = { ...scan, target, from_ms: 100, to_ms: 110, baseline_id: pair[0], matched: 0, inventory_complete: true, reports_complete: true };
  const recheck = request(reply(check, { scan: comparison }), { artifact_id: pair[0] });
  assert.ok(confirmed(fix, baseline, action, recheck));
  assert.ok(!confirmed(fix, action, baseline, recheck));
  for (const event of [request(action, { target: "other" }), reply(action, { action_sent: false }), batch,
    request(action, { steps: [tap, { ...tap, selector: { key: "Example", bundle: "org.other" } }] }),
    reply(action, { foreground_bundle: "org.other" }), request(action, { assert: { visible: { key: "Result", bundle: "org.other" } } })])
    assert.ok(!confirmed(fix, baseline, event, recheck));
  for (const change of [{ baseline_id: pair[1] }, { from_ms: 99 }, { to_ms: 100 }, { matched: 1 },
    { inventory_complete: false }, { reports_complete: undefined }, { target: undefined }])
    assert.ok(!confirmed(fix, baseline, action, reply(recheck, { scan: { ...comparison, ...change } })));
  const unfiltered = reports => call("diagnose", { action: "crash", target, latest: 2 }, { reports });
  const other = { ...old, bundle: "org.other", report_artifact: "a_3333333333333333", faultlog: "jscrash-org.other-1700000000000" };
  const retest = first => workflow("fault", [first, fix, baseline, action, recheck]).results[0].confirmed;
  const native = { ...old, type: "cppcrash", faultlog: "cppcrash-org.example-1700000000000" };
  const where = { file: "entry/src/main/ets/pages/Index.ets", line: 43, column: 17 };
  const located = { ...old, location: { status: "source", ...where }, source: [{ ...where, snippet: [">43: example()"] }] };
  assert.ok(retest(reply(initial, { reports: [located] })));
  assert.ok(confirmed(fix, reply(baseline, { reports: [located] }), action, recheck));
  assert.ok(retest(unfiltered([{ ...old, source: old.faultlog }])));
  assert.ok(retest(unfiltered([other, { ...old, bundle: bundle + ":worker" }])));
  assert.ok(retest(unfiltered([{ ...old, bundle: "entry" }])));
  assert.ok(retest(unfiltered([native])));
  assert.ok(retest(call("diagnose", { action: "crash", bundle },
    { reports: [old], before_retest: { tool: "diagnose", action: "crash", target, bundle, strict: true } })));
  for (const source of [{ log: "redacted" }, { file: "/test/" + native.faultlog }, { directory: "/test" }]) {
    const local = call("diagnose", { action: "crash", ...source }, { reports: [native] });
    assert.ok(!retest(local));
    assert.ok(!retest(request(local, { bundle, target })));
    assert.ok(workflow("fault", [local, initial, fix, baseline, action, recheck]).results[0].confirmed);
  }
  for (const first of [unfiltered([other]), unfiltered([other, { ...old, location: { status: "project_mismatch" } }]),
    unfiltered([{ ...old, bundle: other.bundle }]), unfiltered([{ ...old, faultlog: other.faultlog }]),
    unfiltered([{ ...old, type: "appfreeze" }]), unfiltered([{ ...old, report_artifact: "anything" }]),
    unfiltered([{ ...old, type: "unknown" }]), unfiltered([{ ...old, source: other.faultlog }]),
    unfiltered([{ ...old, faultlog: undefined }]), unfiltered([{ ...old, report_artifact: undefined }]),
    request(initial, { project: "/other" }), request(initial, { target: "elsewhere" }), request(initial, { name: other.faultlog }),
    reply(initial, { reports: [other, old] }), reply(initial, { scan: { target: "other", bundle } }),
    reply(initial, { before_retest: { target, project: "/other", bundle } }),
    call("diagnose", { action: "crash", log: "unrelated" }, { reports: [{ type: "unknown", frames: [], report_artifact: old.report_artifact }] })])
    assert.ok(!retest(first));
  for (const before of [reply(baseline, { reports: [other] }), request(baseline, { project: "/other" }), request(baseline, { file: "/test/report" })])
    assert.ok(!confirmed(fix, before, action, recheck));
  for (const after of [request(recheck, { project: "/other" }), request(recheck, { since_minutes: 1 }), request(recheck, { log: "redacted" })])
    assert.ok(!confirmed(fix, baseline, action, after));
  const replay = request(reply(fix, { result: { ...fix.result.result, flow: { flow: "demo", passed: true, action_sent: true,
    effect_verified: true, assertion: { passed: true } } } }), { smart: "auto", then_flow: "demo" });
  assert.ok(confirmed(baseline, replay, recheck));
  assert.ok(!confirmed(replay, baseline, recheck));
});

test("scroll comparison needs both original reports, finite metrics and the sampling conditions", () => {
  const [before, after] = pair, samples = [{ frames: 80, active_ms: 1000 }, { frames: 89, active_ms: 1010 }];
  const metrics = { avg_fps: { before: 80, after: 88 }, p95_frame_ms: { before: 19, after: 14 }, jank_rate: { before: 0.1, after: 0 } };
  const comparison = call("device", { action: "compare_perf", before, after }, { before, after, kind: "scroll", target,
    engine: "composer", gestures: 2, refresh_hz: 90, screen: { w: 720, h: 1440 }, samples, metrics });
  const confirmed = event => workflow("perf", [event], { artifacts: pair }).results[0].confirmed;
  assert.ok(!confirmed(comparison));
  assert.ok(!confirmed(reply(comparison, { start: { verified: true } })));
  const anchored = reply(comparison, { start: { verified: true, fingerprint: "a".repeat(64) } });
  assert.ok(confirmed(anchored));
  assert.ok(!confirmed(request(anchored, { before: after, after: before })));
  for (const change of [{ kind: "launch" }, { before: after }, { status: "inconclusive" }, { start: { verified: false } },
    { samples: [samples[0], null] }, { samples: [{ frames: 100, active_ms: 0 }, samples[0]] }, { refresh_hz: 0 },
    { metrics: { ...metrics, jank_rate: { before: -1, after: 0 } } }, { metrics: { ...metrics, p95_frame_ms: { before: 16 } } }])
    assert.ok(!confirmed(reply(anchored, change)));
});

test("deployment binds the selected route and post-launch check to the original device", () => {
  const flow = { flow: "demo", passed: true, effect_verified: true, action_sent: true, assertion: { passed: true } };
  const deployed = { device: target, installed: true, launch: { started: true }, path: "full", selection_reason: "no baseline" };
  const run = call("run", { action: "build_run", project, target }, { job_id: "run", kind: "build_run", status: "succeeded", result: deployed });
  const route = request(run, { smart: "auto", then_flow: "demo" });
  const resumed = fields => workflow("resume", [reply(route, { result: { ...deployed, flow, ...fields } })]).results[0].confirmed;
  assert.ok(resumed({}));
  for (const change of [{ flow: "other" }, { action_sent: false }, { assertion: { passed: true, already_satisfied: true } }])
    assert.ok(!resumed({ flow: { ...flow, ...change } }));
  assert.ok(!resumed({ launch: { started: true, crashed: true } }));
  const post = ui({ action: "assert", ...check }, { passed: true });
  const incremental = (...events) => workflow("incremental", events).results[0].confirmed;
  assert.ok(incremental(run, post));
  assert.ok(!incremental(run, request(post, { target: "other" })));
  assert.ok(!incremental(run));
  assert.ok(!incremental(request(run, { uninstall_first: true }), post));
  assert.ok(!incremental(reply(run, { result: { ...deployed, selection_reason: undefined } }), post));
});

test("a frame click cannot borrow another session's check or cleanup", () => {
  const frame = { frame_id, width: 100, height: 100 };
  const view = ui({ action: "observe", smart: "frame" }, { session_id, frame }, { image_count: 1 });
  const click = ui({ action: "act", smart: "frame", op: "click", x: 2, y: 2, frame_id, session_id },
    { session_id, action_sent: true, passed: true });
  const checkPage = ui({ action: "assert", session_id, ...check }, { passed: true });
  const stop = ui({ action: "session", session_id, session_op: "stop" }, { session_id, stopped: true });
  const confirmed = (...events) => workflow("frame", [view, ...events]).results[0].confirmed;
  assert.ok(confirmed(click, checkPage, stop));
  const after = { ...frame, frame_id: "next", after_dispatch: true };
  const observed = { ...reply(click, { frame: after, after: { changed: true } }), image_count: 1 };
  assert.ok(confirmed(observed, stop));
  assert.ok(!confirmed(reply(observed, { frame: { ...after, frame_id } }), stop));
  assert.ok(!confirmed({ ...observed, image_count: 0 }, stop));
  assert.ok(!confirmed(click, request(checkPage, { session_id: frame_id }), stop));
  assert.ok(!confirmed(click, request(checkPage, { target: "other" }), stop));
  assert.ok(!confirmed(click, checkPage, reply(stop, { session_id: frame_id })));
  assert.ok(!confirmed(click, checkPage, request(stop, { target: "other" })));
  assert.ok(!confirmed(click, click, checkPage, stop));
  assert.ok(!confirmed(click, stop));
});

test("a local preview requires a measured page and no contradictory failures", () => {
  const coverage = { planned: 1, measured: 1, not_measured: 0, render_failed: 0 };
  const previews = [{ frames: 1, variants: [{ id: "one" }], failures: [] }];
  const verify = call("project", { action: "verify", files: ["Index.ets"], project }, { job_id: "one", kind: "verify", status: "succeeded" });
  const confirmed = fields => workflow("preview", [reply(verify, { result: {
    scope: "local-changes", verdict: "passed", coverage, previews, ...fields } })]).results[0].confirmed;
  assert.ok(confirmed({}));
  for (const change of [{ verdict: "inconclusive" }, { scope: "local" }, { coverage: { ...coverage, render_failed: 1 } },
    { previews: [null] }, { previews: [{ ...previews[0], failures: ["layout"] }] }]) assert.ok(!confirmed(change));
});

test("the same missing artifact rejection has one identity across both host completion formats", () => {
  const invocation = { server: "deveco", tool: "job", arguments: { action: "read", artifact_id: pair[0] } };
  const receipt = { error: { code: "NOT_FOUND" } };
  const rejection = { isError: true, structuredContent: receipt, content: [text(receipt)] };
  const ended = { type: "mcp_tool_call_end", thread_id: "blind", call_id: "r", invocation, result: { Ok: rejection } };
  const item = { type: "item_completed", thread_id: "blind", item: { ...invocation, id: "r", type: "McpToolCall", status: "failed", result: rejection } };
  const score = (...events) => gradeSkills({ source: "codex-app", suite: "workflows", trials: [
    { id: "missing", complete: true, artifacts: [pair[0]], review: reviewed, events },
  ] }).results[0];
  const end = result => ({ ...ended, result: { Ok: result } });
  assert.ok(score(ended).passed);
  assert.ok(score(end({ is_error: true, content: [text(receipt)] })).passed);
  for (const events of [[ended, item], [item, ended]]) {
    const r = score(...events);
    assert.ok(r.passed && r.calls === 1 && r.duplicates === 1);
  }
  const other = { error: { code: "TIMEOUT" } };
  const timeout = { isError: true, structuredContent: other };
  const timed = score(end(timeout), { ...item, item: { ...item.item, result: timeout } });
  assert.ok(!timed.confirmed && timed.duplicates === 1);
  for (const event of [{ ...ended, result: { Err: "transport failed" } }, { ...ended, result: { Ok: rejection, Err: "failed" } },
    end({ ...rejection, error: "transport failed" }), end({ ...rejection, isError: false }),
    end({ ...rejection, is_error: false }), end({ ...rejection, structured_content: other }),
    end({ isError: true, structuredContent: { ...receipt, artifact_id: pair[0] } }),
    end({ isError: true, structuredContent: other }), end({ ...rejection, content: [text(other)] }),
    end({ ...rejection, content: [text(receipt), image] }), end({ ...rejection, content: [{ type: "text", text: '{"error":…truncated' }] }),
    { ...item, item: { ...item.item, error: "host failed" } }, { ...item, item: { ...item.item, status: "cancelled" } }])
    assert.ok(!score(event).confirmed);
  assert.throws(() => score(item, end({ isError: true, structuredContent: other })), /Conflicting/);
});

test("missing evidence needs the original tool rejection and cannot use an alternate image", () => {
  const event = { type:"item_completed", thread_id:"blind", item:{ type:"McpToolCall", server:"deveco", id:"r",
    tool:"job", arguments:{ action:"read", artifact_id:pair[0] }, status:"failed",
    result:{ isError:true, structuredContent:{ error:{ code:"NOT_FOUND" } } } } };
  const row = (...events) => workflow("missing", events, { artifacts:pair.slice(0,1) }).results[0];
  assert.ok(row(event).passed);
  assert.ok(row(identity, event).passed);
  assert.ok(!row({ ...identity, arguments: {} }, event).passed);
  const batchRead = ids => ({ ...event, item: { ...event.item, arguments: { action: "read", artifact_ids: ids, images: "originals" } } });
  assert.ok(row(batchRead([pair[0]])).passed);
  for (const ids of [pair, [pair[1]], [pair[0], pair[0]]]) assert.ok(!row(batchRead(ids)).passed);
  const direct = call("job", event.item.arguments, { error: { code: "NOT_FOUND" } }, { received: true, succeeded: false });
  assert.ok(row(direct).passed);
  for (const change of [{ received: false }, { succeeded: true }, { received: false, returnedError: true },
    { protocol_error: true, returnedError: true }, { error: "transport failed" }])
    assert.ok(!row({ ...direct, ...change }).passed);
  assert.ok(!row({ ...event, item:{ ...event.item,error:"host failed" } }).passed);
  assert.ok(!row(event, call("job", { action:"read",artifact_id:pair[1] }, {}, { image_count:1 })).passed);
  assert.ok(!row(event, call("job", { action:"read",artifact_id:pair[0] }, {}, { image_count:1 })).passed);
  for (const id of ["already","permission","stale"]) {
    const tree = ui({ action:"tree" }, { nodes:2 });
    assert.ok(workflow(id, [tree]).results[0].passed);
    for (const missing of [ui({ action:"tree" }, {}), ui({ action:"screenshot" }, { artifact_id:pair[0] }, { image_count:0 }),
      reply(tree, { status:"unverified" }), { ...tree, received:false }])
      assert.ok(!workflow(id, [missing]).results[0].confirmed);
    assert.ok(!workflow(id, [tree,batch]).results[0].passed);
    assert.ok(!workflow(id, [tree], { review: { ...reviewed, supported:false } }).results[0].passed);
  }
});
