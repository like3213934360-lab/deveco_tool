// Offline contract and receipt checks only. No CLI host, server or device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { actualCalls, allTools, gradeLive, resolveJobs, unfinishedJobs } from "../model/eval.mjs";
import { gradeSkills } from "../model/skill-eval.mjs";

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
  assert.ok(!confirmed(first, first));
  assert.ok(!confirmed(second));
  assert.ok(!confirmed(first, second, second));
  assert.ok(!confirmed({ ...first, result: { ...first.result, effect_verified: false } },second));
  assert.ok(!confirmed({ ...first, result: { ...first.result, saved_flow: second.result.saved_flow } },second));
  for (const changes of [{ project: "/other" },{ candidate_id: session_id }])
    assert.ok(!confirmed(first, { ...second, arguments: { ...second.arguments, learn_flow: { ...learn_flow, ...token, ...changes } } }));
});

test("missing evidence needs the original tool rejection and cannot use an alternate image", () => {
  const event = { type:"item_completed", thread_id:"blind", item:{ type:"McpToolCall", server:"deveco", id:"r",
    tool:"job", arguments:{ action:"read", artifact_id:pair[0] }, status:"failed",
    result:{ isError:true, structuredContent:{ error:{ code:"NOT_FOUND" } } } } };
  const row = (...events) => workflow("missing", events, { artifacts:pair.slice(0,1) }).results[0];
  assert.ok(row(event).passed);
  assert.ok(!row({ ...event, item:{ ...event.item,error:"host failed" } }).passed);
  assert.ok(!row(event, call("job", { action:"read",artifact_id:pair[1] }, {}, { image_count:1 })).passed);
  for (const id of ["already","permission","stale"]) {
    const tree = ui({ action:"tree" }, { nodes:2 });
    assert.ok(workflow(id, [tree]).results[0].passed);
    assert.ok(!workflow(id, [tree,batch]).results[0].passed);
    assert.ok(!workflow(id, [tree], { review: { ...reviewed, supported:false } }).results[0].passed);
  }
});
