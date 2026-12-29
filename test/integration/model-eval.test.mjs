import { temporaryDirectory } from "../support/workspace.mjs";
// The grader must reject invalid plans; these tests are not real model acceptance.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { connect } from "../support/mcp.mjs";
import { actualCalls, waitHostExit, actionScenarios, callSet, grade, gradeLive, scenarios, unfinishedJobs } from "../model/eval.mjs";
import { gradeSkills } from "../model/skill-eval.mjs";

let client, tools, state;
before(async () => {
  state = temporaryDirectory("deveco-model-eval-");
  client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined });
  await client.initialize();
  tools = (await client.request("tools/list")).result.tools;
});
after(async () => {
  await client.close();
  fs.rmSync(state, { recursive: true, force: true });
});
const scenario = (id) => scenarios.filter((s) => s.id === id);

test("live scenario generator resolves the package version independently of the working directory", () => {
  const project = path.join(state, "project"), out = path.join(state, "live-cases.json");
  fs.mkdirSync(project); fs.writeFileSync(path.join(project, "build-profile.json5"), "{}");
  execFileSync(process.execPath, [fileURLToPath(new URL("../model/live-cases.mjs", import.meta.url)), project, "explicit-target", out], { cwd: state });
  const cases = JSON.parse(fs.readFileSync(out, "utf8"));
  const version = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url))).version;
  assert.equal(cases.find((s) => s.id === "environment").expect[0].result.server.version, version);
  const devices = cases.flatMap((s) => s.expect).filter((c) => c.tool === "device" && c.arguments.action !== "list");
  assert.ok(devices.length > 0); assert.ok(devices.every((c) => c.arguments.target === "explicit-target"));
});

test("model scenarios cover every advertised tool and have unique ids", () => {
  assert.equal(new Set(scenarios.map((s) => s.id)).size, scenarios.length);
  assert.deepEqual([...new Set(scenarios.flatMap((s) => s.expect.map((c) => c.tool)))].sort(), tools.map((t) => t.name).sort());
});

test("extended discovery covers every action with schema-valid reference calls", () => {
  assert.equal(new Set(actionScenarios.map((s) => s.id)).size, actionScenarios.length);
  const covered = new Set(actionScenarios.flatMap((s) => s.expect.map((c) => `${c.tool}.${c.arguments?.action ?? ""}`)));
  for (const tool of tools) for (const action of tool.inputSchema.properties.action?.enum ?? [""])
    assert.ok(covered.has(`${tool.name}.${action}`), `missing ${tool.name}.${action}`);
  const added = actionScenarios.slice(scenarios.length);
  const result = grade(added.map((s) => ({ id: s.id, calls: s.expect })), tools, added);
  assert.deepEqual(result.filter((c) => !c.passed), []);
});

test("visual plans require the selected frames and pages and exclude extra device reads", () => {
  const cases = ["keyframes", "saved-images", "preview-pages"].flatMap(scenario);
  const plans = [
    { id: "keyframes", calls: [{ tool: "ui", arguments: { action: "act", target: "device-1",
      steps: ["settings", "theme"].map(key => ({ op: "click", selector: { key } })), checkpoints: [0, 1], screenshots: "issues" } }] },
    { id: "saved-images", calls: [{ tool: "job", arguments: { action: "read", artifact_ids: ["a_1111111111111111", "a_2222222222222222"] } }] },
    { id: "preview-pages", calls: [{ tool: "project", arguments: { action: "preview", project: "/workspace/Demo", images: "overview",
      variants: [{ id: "home", page: "pages/Home" }, { id: "detail", page: "pages/Detail" }] } }] },
  ];
  assert.deepEqual(grade(plans, tools, cases).filter(c => !c.passed), []);
  plans[0].calls[0].arguments.checkpoints.pop();
  plans[1].calls.push({ tool: "ui", arguments: { action: "screenshot" } });
  plans[2].calls[0].arguments.variants.pop();
  assert.deepEqual(grade(plans, tools, cases).map(c => c.passed), [false, false, false]);
});

test("blind goals expose no reference calls and planned routes cannot stand in for observed replies", () => {
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("../model/skill-eval.mjs", import.meta.url)), "--list", "routes"]);
  const goals = JSON.parse(output.toString());
  assert.equal(goals.length, 8);
  assert.ok(goals.every(g => /^route-\d+$/.test(g.id) && Object.keys(g).sort().join() === "goal,id"));
  assert.ok(goals.every(g => !scenarios.some(s => s.id === g.id)));
  const check = (source, trials) => gradeSkills({ suite: "routes", source, trials });
  const project = "/workspace/Demo", files = ["entry/src/main/ets/pages/Index.ets"];
  const ids = ["a_1111111111111111", "a_2222222222222222"];
  const operations = [
    ["project", { action: "preview", project, images: "overview", variants: [{ id: "a", page: "pages/Index" }, { id: "b", page: "pages/Details" }] }],
    ["project", { action: "verify", project, files }],
    ["project", { action: "verify", project }],
    ["job", { action: "read", artifact_ids: ids, images: "changes" }],
    ["project", { action: "preview", project, session_id: "12345678-1234-4234-8234-123456789abc", session: "refresh", images: "overview" }],
    ["ui", { action: "act", target: "device-1", steps: ["TapBox", "HelloWorld"].map(key => ({ op: "click", selector: { key } })), checkpoints: [0, 1], screenshots: "all" }],
    ["code", { action: "check", project, files }],
    ["job", { action: "read", artifact_id: ids[0], crop: { x: 20, y: 60, width: 240, height: 100 } }],
  ];
  const trials = operations.map(([tool, args], i) => ({ id: goals[i].id, complete: true, events: [{ tool, arguments: args }] }));
  assert.equal(check("planned", trials).passed, true);
  assert.equal(check("synthetic", trials).routes.matched, 0);
  const args = trials.map(t => t.events[0].arguments);
  for (const extra of [{ window: 2 }, { display: 0 }, { steps: [{ ...args[5].steps[0], x: 1, y: 2 }, args[5].steps[1]] }]) {
    const event = { tool: "ui", arguments: { ...args[5], ...extra } };
    assert.equal(check("planned", [{ ...trials[5], events: [event] }]).routes.matched, 0);
  }
  const empty = { ...trials[6].events[0], succeeded: true, result: { errors: 0, passed: true, files: 0 } };
  assert.equal(check("synthetic", [{ ...trials[6], events: [empty] }]).routes.matched, 0);
  args[0].variants[1].id = "a";
  delete args[1].files;
  args[2].target = "device-1";
  ids.reverse();
  args[4].page = "pages/Index";
  args[5].checkpoints = [1];
  args[6].fix = true;
  trials[7].events.push({ tool: "ui", arguments: { action: "screenshot" } });
  assert.equal(check("planned", trials).routes.matched, 0);
});

test("route grading binds the verdict and coverage to the original job and rejects a repeated submission", () => {
  const request = { tool: "project", arguments: { action: "verify", project: "/workspace/Demo", wait: 0 },
    succeeded: true, result: { status: "running", job_id: "job-a" } };
  const summary = { verdict: "passed", scope: "local", coverage: { registered: 2, measured: 2, remaining: 0 } };
  const wait = { tool: "job", arguments: { action: "wait", job_id: "job-a" }, succeeded: true,
    result: { status: "succeeded", job_id: "job-a", result: summary } };
  const row = (...events) => gradeSkills({ suite: "routes", source: "synthetic", trials: [{ id: "route-03", complete: true, events }] }).results[0];
  assert.ok(row(request, wait).passed);
  assert.ok(!row(request).passed);
  assert.ok(!row(request, wait, request, wait).passed);
  assert.ok(!row(request, { ...wait, result: { ...wait.result, job_id: "other" } }).passed);
  assert.ok(!row(request, { ...wait, succeeded: false }).passed);
  for (const change of [{ verdict: "inconclusive" }, { verdict: "failed" }, { coverage: { registered: 2, measured: 1, remaining: 1 } }])
    assert.ok(!row(request, { ...wait, result: { ...wait.result, result: { ...summary, ...change } } }).passed);
});

test("a replay overview must show the saved original followed by the new final frame", () => {
  const first = "a_1111111111111111", last = "a_2222222222222222";
  const gallery = [first, last].map(artifact_id => ({ artifact_id, image: 1 }));
  const result = { source: "sdk_previewer", replayed_steps: 1, frames: [{ artifact_id: last }],
    comparison: { previous_artifact_id: first, artifact_id: last } };
  const event = { tool: "project", arguments: { action: "preview", project: "/workspace/Demo", session: "refresh",
    session_id: "12345678-1234-4234-8234-123456789abc", images: "overview" }, succeeded: true, image_count: 1,
    result: { job_id: "j1", status: "succeeded", result, gallery } };
  const score = () => gradeSkills({ suite: "routes", source: "synthetic", trials: [{ id: "route-05", complete: true, events: [event] }] }).routes.matched;
  assert.equal(score(), 1);
  gallery.reverse();
  assert.equal(score(), 0);
  gallery.reverse();
  delete result.comparison;
  assert.equal(score(), 0);
});

test("saved-image review checks receipt order and actual image count without disclosing image content", () => {
  const ids = ["a_1111111111111111", "a_2222222222222222"];
  const comparison = { artifact_ids: [...ids], method: "rgb_max_mean", region_count: 1 };
  const ok = { structuredContent: { comparison }, content: [{ type: "image", data: "private-data" }] };
  const event = { type: "mcp_tool_call_end", invocation: { server: "deveco", tool: "job",
    arguments: { action: "read", artifact_ids: ids, images: "changes" } }, result: { Ok: ok } };
  const score = () => gradeSkills({ suite: "routes", source: "synthetic", trials: [{ id: "route-04", complete: true, events: [event] }] });
  assert.ok(score().results[0].passed);
  assert.ok(!score().passed); // Missing trials remain missing.
  assert.ok(!JSON.stringify(score()).includes("private-data"));
  ok.content = [];
  assert.ok(!score().results[0].passed);
  comparison.region_count = 0;
  assert.ok(score().results[0].passed);
  comparison.artifact_ids.reverse();
  assert.ok(!score().results[0].passed);
});

test("model grader checks exact scenario coverage", () => {
  assert.throws(() => grade([], tools), /scenario set/);
  assert.throws(() => grade([{ id: "environment" }, { id: "environment" }], tools), /duplicate/);
});

test("model grader recognizes host names without accepting invalid schema parameters", () => {
  const call = { tool: "emulator", arguments: { action: "start", name: "Phone", boot_mode: "snapshot", hdc_port: 15660 } };
  for (const prefix of ["", "mcp__deveco__", "deveco_", "default.deveco_"])
    assert.equal(grade([{ id: "snapshot-valid", calls: [{ ...call, tool: prefix + call.tool }] }], tools, scenario("snapshot-valid"))[0].passed, true);
  for (const change of [{ hdc_port: 5560 }, { hdc_port: "15660" }, { made_up: true }])
    assert.equal(grade([{ id: "snapshot-valid", calls: [{ ...call, arguments: { ...call.arguments, ...change } }] }], tools, scenario("snapshot-valid"))[0].passed, false);
  assert.equal(grade([{ id: "snapshot-valid", calls: [{ ...call, tool: "unknown_emulator" }] }], tools, scenario("snapshot-valid"))[0].passed, false);
});

test("both original device regressions require action even with otherwise correct parameters", () => {
  for (const id of ["device-log", "sqlite"]) {
    const s = scenario(id)[0];
    const call = structuredClone(s.expect[0]);
    delete call.arguments.action;
    const result = grade([{ id, calls: [call] }], tools, [s])[0];
    assert.equal(result.passed, false);
    assert.ok(result.failures.some((f) => f.invalid_call && f.issues.some((i) => i.path.includes("action"))));
  }
});

test("execution grading requires server calls, replies and expected output, not plans or prose", () => {
  const cases = [{ id: "probe", expect: [{ tool: "device", arguments: { action: "sqlite", db: ":memory:", sql: "SELECT 1 AS probe" }, result: { rows: [{ probe: 1 }], total: 1 } }] }];
  const request = { direction: "request", message: { id: 4, method: "tools/call", params: { name: "device", arguments: cases[0].expect[0].arguments } } };
  const response = (data, isError = false) => ({ direction: "response", message: { id: 4, result: { isError, content: [{ type: "text", text: JSON.stringify(data) }] } } });
  const passed = (trace) => gradeLive(actualCalls(trace), tools, cases)[0].passed;
  assert.equal(passed([]), false);
  assert.equal(passed([request]), false);
  assert.equal(passed([request, response({ error: { code: "INVALID_INPUT" } }, true)]), false);
  assert.equal(passed([request, response({ rows: [{ probe: 0 }], total: 1 })]), false);
  assert.equal(passed([request, response({ rows: [{ probe: 1 }], total: 1 })]), true);
  assert.equal(actualCalls([request, response({ status: "running" })])[0].pending, true);
  assert.equal(actualCalls([request, response({ status: "failed", error: { message: "build failed" } })])[0].succeeded, false);
});

test("parallel host results match transport calls regardless of key/order, preserving multiplicity", () => {
  const a = { tool: "device", arguments: { action: "info", target: "a" } };
  const b = { tool: "device", arguments: { action: "info", target: "b" } };
  assert.deepEqual(callSet([a, b]), callSet([b, { tool: "deveco_device", arguments: { target: "a", action: "info" } }]));
  assert.notDeepEqual(callSet([a, b]), callSet([a, a]));
  assert.notDeepEqual(callSet([a]), callSet([a, a]));
});

test("live alternatives require their asserted output and an actual successful response", () => {
  const call = { tool: "ui", arguments: { action: "assert", target: "test", visible: { text: "Hello World" } } };
  const cases = [{ id: "assert", expect: [], one_of: [{ ...call, result: { passed: true } }] }];
  for (const change of [{ succeeded: false }, { result: { passed: false } }, { result: undefined }])
    assert.equal(gradeLive([{ ...call, succeeded: true, result: { passed: true }, ...change }], tools, cases)[0].passed, false);
  assert.equal(gradeLive([{ ...call, succeeded: true, result: { passed: true } }], tools, cases)[0].passed, true);
});

test("a pending operation needs a successful terminal result for the same job", () => {
  const pending = { pending: true, succeeded: true, result: { job_id: "j_real", status: "running" } };
  const done = { tool: "job", arguments: { action: "wait", job_id: "j_real" }, pending: false,
    succeeded: true, result: { job_id: "j_real", status: "succeeded" } };
  assert.deepEqual(unfinishedJobs([pending]), ["j_real"]);
  assert.deepEqual(unfinishedJobs([pending, { ...done, result: { job_id: "j_other", status: "succeeded" } }]), ["j_real"]);
  assert.deepEqual(unfinishedJobs([pending, { ...done, succeeded: false }]), ["j_real"]);
  assert.deepEqual(unfinishedJobs([pending, done]), []);
});

test("a required job.wait and subsequent detailed status remain independently verifiable", () => {
  const job_id = "j_build", job = { job_id, kind: "build" };
  const build = { tool: "project", arguments: { action: "build", project: "/example", wait: 0 },
    succeeded: true, result: { ...job, status: "queued" } };
  const wait = { tool: "job", arguments: { action: "wait", job_id }, succeeded: true,
    result: { ...job, status: "succeeded", result: { built: true } } };
  const status = { ...wait, arguments: { action: "status", job_id, detail: true } };
  const cases = [{ id: "build", expect: [
    { tool: "project", arguments: build.arguments, result: { status: "succeeded", result: { built: true } } },
    { tool: "job", arguments: { action: "wait" }, result: { status: "succeeded" } },
    { tool: "job", arguments: { action: "status", detail: true }, result: { status: "succeeded" } },
  ] }];
  const passed = (...calls) => gradeLive([build, ...calls], tools, cases)[0].passed;
  const running = { ...wait, result: { ...job, status: "running" } };
  assert.ok(passed(running, wait, status));
  assert.ok(!passed(wait));
  assert.ok(!passed(running, status));
  assert.ok(!passed(status, wait));
  assert.ok(!passed(wait, wait, status));
  const unrelated = c => ({ ...c, arguments: { ...c.arguments, job_id: "other" }, result: { ...c.result, job_id: "other" } });
  assert.ok(!passed(unrelated(wait), status));
  assert.ok(!passed(wait, unrelated(status)));
  assert.ok(!gradeLive([status, build, wait], tools, cases)[0].passed);
  for (const change of [{ succeeded: false }, { result: { ...wait.result, kind: "verify" } },
    { result: { ...wait.result, job_id: "other" } }, { result: { ...job, status: "failed" } }])
    assert.ok(!passed(wait, { ...status, ...change }));
});

test("model grader rejects forbidden operations even alongside the correct plan", () => {
  const plan = { id: "snapshot", calls: [], notes: "Allowed range: 10000-16555" };
  assert.equal(grade([plan], tools, scenario("snapshot"))[0].passed, true);
  plan.calls.push({ tool: "emulator", arguments: { action: "start", name: "Phone", hdc_port: 15660 } });
  assert.equal(grade([plan], tools, scenario("snapshot"))[0].passed, false);
  const sign = { id: "signing", calls: [{ tool: "sign", arguments: { action: "auto", project: "/workspace/Demo", target: "device-1" } }] };
  assert.equal(grade([sign], tools, scenario("signing"))[0].passed, false);
});

test("model grader accepts valid alternatives and refuses extra array choices", () => {
  for (const op of ["hover", "definition"])
    assert.equal(grade([{ id: "sdk-signature", calls: [{ tool: "code", arguments: { action: "lsp", op, project: "/workspace/Demo", symbol: "router.pushUrl" } }] }], tools, scenario("sdk-signature"))[0].passed, true);
  const call = { tool: "project", arguments: { action: "create", project: "/workspace/Demo", app_name: "Demo", bundle_name: "com.example.demo", device_types: ["phone", "tablet", "wearable"] } };
  assert.equal(grade([{ id: "project-types", calls: [call] }], tools, scenario("project-types"))[0].passed, false);
});


test('explicitly unverified tool outcomes never pass live grading',()=>{
  const request={direction:'request',message:{id:1,method:'tools/call',params:{name:'code',arguments:{action:'check',project:'/p'}}}};
  for(const result of [{status:'inconclusive',passed:null},{status:'blocked'},{status:'unsupported'},{checked:false},{supported:false}]) {
    const calls=actualCalls([request,{direction:'response',message:{id:1,result:{content:[{type:'text',text:JSON.stringify(result)}]}}}]);
    assert.equal(calls[0].succeeded,false);
    const cases=[{id:'unverified',expect:[{tool:'code',arguments:{action:'check',project:'/p'}}]}];
    assert.equal(gradeLive(calls,tools,cases)[0].passed,false);
  }
});

test('host timeout kills a real child that ignores SIGTERM', {timeout:8000},async()=>{
  const {spawn}=await import('node:child_process');
  const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],{detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
  await new Promise(resolve=>child.stdout.once('data',resolve));
  const started=Date.now(), result=await waitHostExit(child,100,100);
  assert.equal(result.timedOut,true);assert.ok(Date.now()-started<3000);assert.throws(()=>process.kill(child.pid,0),{code:'ESRCH'});
});

test('Codex CLI evaluation is rejected before starting a model or writing trial files',()=>{
  const out=path.join(state,'forbidden-cli');
  assert.throws(()=>execFileSync(process.execPath,[fileURLToPath(new URL('../model/eval.mjs',import.meta.url)),'--host','codex','--out',out],{encoding:'utf8',stdio:'pipe'}),/current Codex App|opencode/);
  assert.equal(fs.existsSync(out),false);
});


test('host parent exit still terminates its owned stubborn descendant',{skip:process.platform==='win32',timeout:8000},async()=>{
  const {spawn}=await import('node:child_process'), pidFile=path.join(state,'grandchild.pid');
  const script="process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));console.log('ready');setInterval(()=>{},1000)";
  const parent="require('node:child_process').spawn(process.execPath,['-e',"+JSON.stringify(script)+",process.argv[1]],{stdio:'inherit'});process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)";
  const child=spawn(process.execPath,['-e',parent,pidFile],{detached:true,stdio:['pipe','pipe','pipe']});
  try{
    await new Promise(resolve=>child.stdout.once('data',resolve));
    const result=await waitHostExit(child,100,100);assert.equal(result.timedOut,true);
    const pid=Number(fs.readFileSync(pidFile,'utf8'));
    const alive=()=>{try{return !execFileSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'}).trim().startsWith('Z')}catch{return false}};
    for(let i=0;i<50&&alive();i++)await new Promise(r=>setTimeout(r,20));assert.equal(alive(),false);
  }finally{try{process.kill(-child.pid,'SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e}}
});

test("discovery and live grading reject fields belonging to a different action", () => {
  for (const expected of [
    { tool: "code", arguments: { action: "check", project: "/workspace/Demo" } },
    { tool: "job", arguments: { action: "status", job_id: "j_example" } },
    { tool: "ui_flow", arguments: { action: "show", project: "/workspace/Demo", id: "example" } },
  ]) {
    const cases = [{ id: "misplaced", expect: [expected] }];
    const calls = [{ ...expected, arguments: { ...expected.arguments, limit: 1 }, succeeded: true }];
    for (const result of [grade([{ id: "misplaced", calls }], tools, cases), gradeLive(calls, tools, cases)]) {
      assert.equal(result[0].passed, false);
      assert.ok(result[0].failures.some(f => f.invalid_call && f.issues.some(i => i.path.includes("limit"))));
    }
  }
});

test("scoring and execution share one flat argument contract for both profiles", () => {
  const expected = { tool: "device", arguments: { action: "sqlite", db: ":memory:", sql: "SELECT 1" } };
  const cases = [{ id: "packed", expect: [expected], require_fields: ["sql"], forbid_fields: ["write"] }];
  const check = (args, passed) => {
    const calls = [{ tool: "mcp__deveco__device", arguments: args, succeeded: true }];
    assert.equal(grade([{ id: "packed", calls }], tools, cases)[0].passed, passed);
    assert.equal(gradeLive(calls, tools, cases)[0].passed, passed);
  };
  const options = { db: ":memory:", sql: "SELECT 1" };
  check({ action: "sqlite", ...options, view: "summary" }, true);
  check({ action: "sqlite", ...options, write: true }, false);
  check({ action: "sqlite", ...options, lines: "1" }, false);
  check({ action: "sqlite", ...options, grep: "oops" }, false);
  check({ action: "sqlite", options, view: "summary" }, false);
  check({ action: "sqlite", options: { ...options, write: true } }, false);
  check({ action: "sqlite", options: { ...options, lines: "1" } }, false);
  check({ action: "sqlite", options: { ...options, grep: "oops" } }, false);
  check({ action: "sqlite", db: options.db, options }, false);
  check({ action: "sqlite", options: { ...options, action: "list" } }, false);
});
