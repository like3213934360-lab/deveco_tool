import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";

const temporary = workspace("flows"), out = temporary.directory;
process.env.DEVECO_STATE_DIR = out;
process.env.DEVECO_COORDINATION_DIR = path.join(out, "coordination");
const bundle = path.join(out, "flows.mjs");
const flows = await importFixture(bundle, {
  stdin: { contents: `
    export * from "./src/domains/flows.ts";
    export { closeDatabase, kvGet, kvSet } from "./src/core/db.ts";
    export { stopCleanup } from "./src/core/artifacts.ts";
    export { closeCoordination, resourceStatus } from "./src/core/coordination.ts";
    export { withOperation } from "./src/core/operations.ts";
    export { invokeTool } from "./src/server.ts";
  `, resolveDir: process.cwd() },
  plugins: [{ name: "offline-target", setup(build) {
    build.onResolve({ filter: /\/device\.js$/ }, ({ importer }) =>
      path.basename(importer) === "operations.ts" ? { path: "target", namespace: "offline" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
      contents: 'export function resolveTarget(target) { if (!target) throw Error("Unexpected device lookup"); return target; }',
    }));
  } }],
});
after(async () => { await flows.stopCleanup(); await flows.closeCoordination(); flows.closeDatabase(); temporary.remove(); });

const loginFlow = {
  version: 2,
  id: "login-flow",
  name: "Login",
  app: { bundleName: "com.example.app", module: "entry", ability: "EntryAbility" },
  start: { mode: "restart" },
  variables: { user: { required: true, secret: false }, password: { required: true, secret: true } },
  steps: [
    { id: "s1", action: "tap", timeoutMs: 30000, selector: { text: "登录", text_match: "exact", clickable: true } },
    { id: "s2", action: "input", selector: { key: "username" }, value: "${user}" },
    { id: "s3", action: "input", selector: { key: "password" }, value: "${password}", fragile: false },
    { id: "s4", action: "dircFling", direction: 3, velocity: 600, scope: { display_id: 0, window_type: "app" } },
    { id: "s5", action: "waitVisible", selector: { text: "欢迎" } },
  ],
  assert: { visible: { text: "首页", text_match: "contains" }, timeoutMs: 5000 },
};

test("a live build permits flow inspection but excludes writers before any device action", async () => {
  const project = fs.mkdtempSync(path.join(out, "building-"));
  const { id } = loginFlow, target = "offline-target", signal = AbortSignal.timeout(5000);
  await flows.writeFlow(project, loginFlow);
  const flow = input => flows.invokeTool("ui_flow", { project, ...input }, signal);
  const acquired = Promise.withResolvers(), release = Promise.withResolvers();
  const build = flows.withOperation("job:build", { project }, signal, async () => {
    acquired.resolve();
    await release.promise;
  });
  try {
    await Promise.race([acquired.promise, build]);
    const held = await flows.resourceStatus();
    assert.ok(held.some(r => r.operation === "job:build" && r.owner_alive && r.resource.startsWith("project:")));
    assert.deepEqual((await flow({ action: "list" })).flows.map(f => f.id), [id]);
    assert.deepEqual(await flow({ action: "show", id }), loginFlow);
    assert.equal((await flow({ action: "check", id })).flows[0].valid, true);
    await flows.withOperation("ui_flow", { action: "check", project, id, target }, signal, async () => {
      assert.ok((await flows.resourceStatus()).some(r => r.resource === "device:" + target));
    });
    const busy = e => {
      assert.equal(e.code, "RESOURCE_BUSY");
      assert.equal(e.details.operation, "job:build");
      assert.equal(e.details.owner_alive, true);
      assert.match(e.hint, /job:build/);
      assert.doesNotMatch(e.hint, /release_resource/);
      return true;
    };
    await assert.rejects(flow({ action: "delete", id }), busy);
    for (const [name, input] of [
      ["ui_flow", { action: "record", project, id }],
      ["ui_flow", { action: "stop", project, discard: true }],
      ["job:flow_replay", { project, id, repair: false }],
      ["job:flow_replay", { project, id, repair: true }],
      ["ui", { action: "act", steps: [{ op: "click", selector: { key: "Login" } }], assert: loginFlow.assert, save_flow: { project, id } }],
    ]) {
      await assert.rejects(flows.withOperation(name, { target, ...input }, signal,
        () => assert.fail("The device handler must not run while the project is reserved")), busy);
    }
    assert.deepEqual(await flows.resourceStatus(), held);
    assert.deepEqual(flows.readFlow(project, id), loginFlow);
  } finally {
    release.resolve();
    await build;
  }
  assert.deepEqual(await flow({ action: "delete", id }), { deleted: id });
  assert.deepEqual(await flows.resourceStatus(), []);
});

test("native flow files load, list and preserve selectors and step metadata", async (t) => {
  const project = fs.mkdtempSync(path.join(out, "proj-"));
  fs.mkdirSync(path.join(project, ".arkpilot/flows"), { recursive: true });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), JSON.stringify(loginFlow));
  fs.writeFileSync(path.join(project, ".arkpilot/flows/broken.json"), "{not json");
  const list = flows.matchFlows(project).flows;
  const login = list.find((f) => f.id === "login-flow");
  assert.equal(login.steps, 5);
  assert.deepEqual(login.variables, ["user", "password"]);
  assert.equal(login.has_assert, true);
  assert.ok(list.find((f) => f.id === "broken").invalid);
  t.mock.method(fs, "readdirSync", () => assert.fail("Opening a single flow must not recurse through matchFlows"));
  const flow = flows.readFlow(project, "login-flow");
  await flows.writeFlow(project, flow);
  const again = JSON.parse(fs.readFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), "utf8"));
  assert.deepEqual(again, loginFlow);
});

test("health check and list pagination agree even on invalid and out of order files", async () => {
  const project = fs.mkdtempSync(path.join(out, "pages-"));
  for (const id of ["zz", "a2", "a-1", "a_1"]) await flows.writeFlow(project, { ...loginFlow, id });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/incomplete.json"), "{");
  const signal = new AbortController().signal;
  const ids = [], errors = [];
  let offset = 0;
  do {
    const page = await flows.checkFlows(project, { limit: 2, offset }, signal);
    const list = flows.matchFlows(project, undefined, 2, undefined, offset);
    assert.deepEqual(page.flows.map(f => f.id), list.flows.map(f => f.id));
    assert.equal(page.next_offset, list.next_offset);
    assert.equal(page.total, 5);
    ids.push(...page.flows.map(f => f.id));
    errors.push(...page.flows.filter(f => !f.valid).map(f => f.id));
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.deepEqual(ids, ["a-1", "a2", "a_1", "incomplete", "zz"]);
  assert.deepEqual(errors, ["incomplete"]);
  await assert.rejects(flows.checkFlows(project, { id: "a2", offset: 1 }, signal), { code: "INVALID_INPUT" });
});

test("health checks parse v2 exact selectors without rewriting files or disclosing input values", async () => {
  const project = fs.mkdtempSync(path.join(out, "health-"));
  const dir=path.join(project, ".arkpilot/flows");
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,"login-flow.json");
  const flow=structuredClone(loginFlow);
  flow.requires=[{hidden:{text:"Offline",exact:false}}];
  flow.steps[0].selector={text:"Login",exact:true};
  flow.steps[0].expect={visible:{text:"Next",exact:true}};
  flow.steps[1].selector={xpath:"(//TextInput)[last()]"};
  const raw=JSON.stringify(flow);
  fs.writeFileSync(file,raw);
  const check=()=>flows.checkFlows(project,{id:flow.id,variables:{user:"private-value"}},new AbortController().signal);
  const result=await check();
  assert.equal(result.invalid,0);
  assert.deepEqual(result.flows[0].missing,["password"]);
  assert.equal(result.flows[0].converted_exact,3);
  assert.equal(flows.readFlow(project,flow.id).requires[0].hidden.text_match,"contains");
  assert.equal(result.flows[0].warnings[0].code,"POSITIONAL_SELECTOR");
  assert.doesNotMatch(JSON.stringify(result),/private-value/);
  assert.deepEqual(flows.readFlow(project,flow.id).steps[0].selector,{text:"Login",text_match:"exact"});
  assert.equal(fs.readFileSync(file,"utf8"),raw);
  for(const selector of [{text:"x",exact:true,text_match:"contains"},{exact:true},{text:"x",exact:"true"},{regex:{text:"["}}]){
    flow.steps[0].selector=selector;fs.writeFileSync(file,JSON.stringify(flow));
    assert.equal((await check()).invalid,1);
  }
});

test("invalid flows cannot silently press Back, wipe text, or scroll down", async () => {
  const project = path.join(out, "invalid-inputs");
  const file = path.join(project, ".arkpilot/flows/invalid-inputs.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const invalid of [{ version: 1 }, { version: undefined },
    ...[{ action: "key" }, { action: "key", keys: ["Back"] }, { action: "dircFling" },
      { action: "dircFling", direction: 5 }, { action: "tap" }, { action: "focusInput" },
      { action: "input", selector: { id: "field" }, value: "${unbound}" },
      { action: "tap", point: { xPercent: -1, yPercent: 10 } }, { action: "key", key: "not-a-key" },
      { action: "waitHidden", selector: { key: "gone" }, alternates: [{ key: "unrelated" }] },
      { action: "waitVisible", selector: { key: "ready" }, timeoutMs: 4294967296 },
      { action: "key", key: "Back", timeout_ms: 300 },
      { action: "tap", selector: { key: "ok" }, point: { xPercent: 5, yPercent: 4 } },
      { action: "drag", selector: { id: "start" }, endSelector: { id: "end" },
        gesture: { fromXPercent: 10, fromYPercent: 20, toXPercent: 80, toYPercent: 90 } }].map(step => ({ steps: [{ id: "broken", ...step }] }))]) {
    fs.writeFileSync(file, JSON.stringify({ ...loginFlow, id: "invalid-inputs", ...invalid }));
    await assert.rejects(flows.replayFlow(project, "invalid-inputs", "missing-device", {}, {}, AbortSignal.timeout(1000), () => {}),
      { code: "FLOW_INVALID" });
  }
});

test("replay and deployment require every referenced variable and reject misspelled names without exposing values", async () => {
  const project = path.join(out, "variable-uses");
  const flow = structuredClone(loginFlow);
  flow.variables.user.required = false;
  await flows.writeFlow(project, flow);
  const values = { password: "private-password", usr: "private-name" };
  const rejected = error => {
    assert.equal(error.code, "INVALID_INPUT");
    assert.deepEqual(error.details.missing, ["user"]);
    assert.deepEqual(error.details.unknown, ["usr"]);
    assert.doesNotMatch(JSON.stringify(error), /private-/);
    return true;
  };
  assert.throws(() => flows.requireFlowVariables(flow, values), rejected);
  await assert.rejects(flows.replayFlow(project, flow.id, "missing-device", values, {}, AbortSignal.timeout(1000), () => {}), rejected);
  assert.doesNotThrow(() => flows.requireFlowVariables(flow, { user: "", password: "" }));
});

test("all persisted selector positions enforce the native UI contract before replay", async () => {
  const project = path.join(out, "selectors");
  const file = path.join(project, ".arkpilot/flows/selectors.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const advanced = { xpath: "//Button", regex: { text: "S.*" }, regex_flags: "i", text_match: "prefix", within: "form", index: -1, description: "Save", focused: true };
  const slots = [
    s => ({ steps: [{ id: "s1", action: "tap", selector: s }] }),
    s => ({ steps: [{ id: "s1", action: "drag", selector: { id: "start" }, endSelector: s }] }),
    s => ({ steps: [{ id: "s1", action: "tap", selector: { id: "start" }, alternates: [s] }] }),
    s => ({ assert: { visible: s } }), s => ({ assert: { hidden: s } }), s => ({ assert: { visible: { id: "end" }, alternates: [s] } }),
  ];
  for (const slot of slots) {
    const flow = { ...loginFlow, id: "selectors", ...slot(advanced) };
    await flows.writeFlow(project, flow);
    assert.deepEqual(await flows.showFlow(project, flow.id), flow);
    for (const [key, value] of Object.entries({ textMode: "exact", node_id: "go", bundle_name: "b", clickableOnly: true, onScreenOnly: true, limit: 2 })) {
      const raw = JSON.stringify({ ...flow, ...slot({ ...advanced, [key]: value }) });
      fs.writeFileSync(file, raw);
      assert.ok(flows.matchFlows(project).flows[0].invalid.includes(key), key);
      await assert.rejects(flows.replayFlow(project, flow.id, "missing-device", {}, {}, AbortSignal.timeout(1000), () => {}),
        error => error.code === "FLOW_INVALID" && error.message.includes(key));
      assert.equal(fs.readFileSync(file, "utf8"), raw);
    }
  }
});

test("draft discovery survives reconnect, isolates project/target and hides input secrets", async () => {
  const project = path.join(out, "draft-project"), other = path.join(out, "other-project");
  const app = loginFlow.app;
  await flows.startRecording(project, "offline-target", "draft", "Draft", app);
  const prepare = (op) => flows.prepareRecording("offline-target", [{ op }], false);
  await flows.recordActions(await prepare("input"), [{ action: { action: "input", x: 10, y: 10, text: "secret-input", append: true }, selector: { id: "field" } }], async () => assert.fail("selector recording needs no display size"));
  const click = { action: "click", x: 5, y: 10 };
  await assert.rejects(flows.recordActions(await prepare("click"), [{ action: click }], async () => {
    throw new DOMException("Cancelled", "AbortError");
  }), { name: "AbortError" });
  await assert.rejects(flows.prepareRecording("offline-target", [{ op: "click" }], false, true), { code: "INVALID_INPUT" });
  const persisted = await flows.kvGet("recording:offline-target");
  assert.doesNotMatch(persisted, /secret-input|"values"/);
  assert.equal(JSON.parse(persisted).flow.steps[0].append, true);
  assert.equal((await flows.listDrafts(other)).length, 0);
  const list = await flows.listDrafts(project); assert.equal(list[0].target, "offline-target");
  const shown = await flows.showFlow(project, "draft"); assert.equal(shown.status, "draft"); assert.doesNotMatch(JSON.stringify(shown), /secret-input/);
  // A newly loaded domain reads the persisted draft instead of an in-memory singleton.
  const reconnected = await import(`${pathToFileURL(bundle).href}?reconnect=1`);
  try {
    assert.equal((await reconnected.showFlow(project, "draft")).status, "draft");
    await assert.rejects(reconnected.stopRecording("offline-target", { discard: true }), { code: "INVALID_INPUT" });
    await assert.rejects(reconnected.stopRecording("offline-target", { project: other, discard: true }), (e) => e.code === "INVALID_INPUT");
    await assert.rejects(reconnected.stopRecording("offline-target", { project }), (e) => e.code === "INVALID_INPUT");
    assert.equal((await reconnected.stopRecording("offline-target", { project, discard: true })).discarded, "draft");
    assert.equal((await flows.listDrafts(project)).length, 0);
  } finally { await reconnected.stopCleanup(); reconnected.closeDatabase(); }
});

test("obsolete drafts cannot be used or expose values, and only their owner can discard them", async () => {
  const project = path.join(out, "obsolete-draft"), target = "retired", key = "recording:" + target;
  const raw = JSON.stringify({ project, target, flow: loginFlow, started: Date.now(), values: { user: "secret-typed-text" } });
  await flows.kvSet(key, raw);
  for (const read of [
    () => flows.prepareRecording(target, [{ op: "click" }], false),
    () => flows.showFlow(project, loginFlow.id),
    () => flows.stopRecording(target, { project, assert: loginFlow.assert }),
  ]) {
    await assert.rejects(read(), e => e.code === "FLOW_INVALID" && !JSON.stringify(e).includes("secret-typed-text"));
    assert.equal(await flows.kvGet(key), raw);
  }
  await assert.rejects(flows.stopRecording(target, { project: out, discard: true }), { code: "INVALID_INPUT" });
  assert.equal((await flows.stopRecording(target, { project, discard: true })).discarded, loginFlow.id);
  assert.equal(await flows.kvGet(key), undefined);
});

test("recorded focus typing uses required secret variables and never stores literal input in a saved flow", () => {
  const flow = structuredClone(loginFlow);
  const step = flows.makeStep(flow, { action: "type", text: "private-password" });
  assert.equal(step.action, "focusInput");
  const name = step.value.slice(2, -1);
  assert.deepEqual(flow.variables[name], { required: true, secret: true });
  assert.doesNotMatch(JSON.stringify({ ...flow, steps: [step] }), /private-password/);
});

test("recording never saves an unlocatable coordinate action when the display is unavailable", () => {
  for (const action of ["click", "double_click", "long_click", "input", "clear_text", "swipe", "drag", "fling"]) {
    const flow = structuredClone(loginFlow), before = structuredClone(flow);
    const input = { action, x: 20, y: 30, x2: 70, y2: 80, text: "private" };
    assert.equal(flows.makeStep(flow, input, undefined, undefined), undefined, action);
    assert.deepEqual(flow, before);
  }
  const drag = { action: "drag", x: 20, y: 30, x2: 70, y2: 80, to: { id: "end" } };
  const step = flows.makeStep(structuredClone(loginFlow), drag, { id: "start" }, undefined);
  assert.deepEqual([step.selector, step.endSelector], [{ id: "start" }, { id: "end" }]);
  assert.equal(flows.recordsCoordinates(drag, step.selector), false);
  assert.equal(flows.recordsCoordinates(drag), true);
});

test("flow recording preflights every step before recording and retains selector waits", async () => {
  const ready = { key: "Ready" }, steps = [{ op: "click", selector: ready }];
  for (const invalid of [{ op: "mouse_move" }, { op: "key", keys: ["Back"] }, { op: "wait", ms: 100 }]) {
    await assert.rejects(flows.prepareRecording("offline", [...steps, invalid], true), e => e.code === "INVALID_INPUT" && e.details.index === 1);
  }
  await flows.prepareRecording("offline", [...steps, { op: "wait", selector: ready }], true);
  const action = { action: "swipe", x: 1, y: 1, x2: 3, y2: 4, speed: 700, to: { key: "End" } };
  await flows.saveExecutedFlow(out, "selector-wait", "ready", loginFlow.app, [
    { action, selector: ready },
    { action: { action: "wait" }, selector: ready, timeoutMs: 1800 },
  ], { visible: ready });
  const saved = flows.readFlow(out, "selector-wait");
  assert.equal(saved.steps[0].velocity, 700);
  assert.equal(saved.steps[0].gesture, undefined);
  assert.deepEqual(saved.steps[1], { id: "s2", action: "waitVisible", selector: ready, timeoutMs: 1800 });
});

test("flow search ranks labels, steps and assertions, discloses invalid files and never indexes input values", async () => {
  const project = path.join(out, "search");
  await flows.writeFlow(project, { ...loginFlow, steps: [...loginFlow.steps, { id: "s6", action: "input", selector: { key: "comment" }, value: "NeverIndexThis" }] });
  await flows.writeFlow(project, { ...loginFlow, id: "home", name: "打开首页", steps: [], start: { mode: "attach" } });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/invalid.json"), "{");
  const result = flows.matchFlows(project, "首页", 1);
  assert.equal(result.total, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.invalid_ids, ["invalid"]);
  assert.equal(result.flows[0].id, "home");
  assert.equal(result.flows[0].start, "attach");
  assert.deepEqual(result.flows[0].match.fields, ["name", "assert"]);
  const match = flows.matchFlows(project, "登录");
  assert.equal(match.flows[0].start, "restart");
  assert.deepEqual(match.flows[0].match.fields, ["steps"]);
  assert.equal(flows.matchFlows(project, "NeverIndexThis").total, 0);
  assert.equal(flows.matchFlows(project, "登录", 5, "another.app").total, 0);
  assert.ok(!JSON.stringify(match).includes("NeverIndexThis"));
});
