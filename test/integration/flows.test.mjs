import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { workspace } from "../support/workspace.mjs";

const temporary = workspace("flows"), out = temporary.directory;
process.env.DEVECO_STATE_DIR = out;
const bundle = path.join(out, "flows.mjs");
await build({ stdin: { contents: `export * from ${JSON.stringify(path.resolve("src/domains/flows.ts"))};export {closeDatabase} from ${JSON.stringify(path.resolve("src/core/db.ts"))};export {stopCleanup} from ${JSON.stringify(path.resolve("src/core/artifacts.ts"))};`, resolveDir: process.cwd() }, outfile: bundle, bundle: true, format: "esm", platform: "node", packages: "external", logLevel: "error" });
const flows = await import(`${pathToFileURL(bundle).href}?t=${Date.now()}`);
after(async () => { await flows.stopCleanup(); flows.closeDatabase(); temporary.remove(); });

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

test("native flow files load, list and preserve selectors and step metadata", () => {
  const project = fs.mkdtempSync(path.join(out, "proj-"));
  fs.mkdirSync(path.join(project, ".arkpilot/flows"), { recursive: true });
  fs.writeFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), JSON.stringify(loginFlow));
  fs.writeFileSync(path.join(project, ".arkpilot/flows/broken.json"), "{not json");
  const list = flows.listFlows(project);
  const login = list.find((f) => f.id === "login-flow");
  assert.equal(login.steps, 5);
  assert.deepEqual(login.variables, ["user", "password"]);
  assert.equal(login.has_assert, true);
  assert.ok(list.find((f) => f.id === "broken").invalid);
  const flow = flows.readFlow(project, "login-flow");
  flows.writeFlow(project, flow);
  const again = JSON.parse(fs.readFileSync(path.join(project, ".arkpilot/flows/login-flow.json"), "utf8"));
  assert.deepEqual(again, loginFlow);
});

test("all persisted selector positions enforce the native UI contract before replay", async () => {
  const project = path.join(out, "selectors");
  const file = path.join(project, ".arkpilot/flows/selectors.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const advanced = { xpath: "//Button", regex: { text: "S.*" }, regex_flags: "i", text_match: "prefix", within: "form", index: -1, description: "Save", focused: true };
  const slots = [
    s => ({ steps: [{ id: "s1", action: "tap", selector: s }] }),
    s => ({ steps: [{ id: "s1", action: "drag", endSelector: s }] }),
    s => ({ steps: [{ id: "s1", action: "tap", alternates: [s] }] }),
    s => ({ assert: { visible: s } }), s => ({ assert: { hidden: s } }), s => ({ assert: { alternates: [s] } }),
  ];
  for (const slot of slots) {
    const flow = { ...loginFlow, id: "selectors", ...slot(advanced) };
    flows.writeFlow(project, flow);
    assert.deepEqual(await flows.showFlow(project, flow.id), flow);
    for (const [key, value] of Object.entries({ textMode: "exact", node_id: "go", bundle_name: "b", clickableOnly: true, onScreenOnly: true, limit: 2 })) {
      const raw = JSON.stringify({ ...flow, ...slot({ ...advanced, [key]: value }) });
      fs.writeFileSync(file, raw);
      assert.ok(flows.listFlows(project)[0].invalid.includes(key), key);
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
  await flows.recordStep("offline-target", { action: "input", x: 10, y: 10, text: "secret-input" }, { id: "field" }, async () => assert.fail("selector recording needs no display size"));
  const click = { action: "click", x: 5, y: 10 };
  await assert.rejects(flows.recordStep("offline-target", click, undefined, async () => {
    throw new DOMException("Cancelled", "AbortError");
  }), { name: "AbortError" });
  const scoped = await flows.recordStep("offline-target", { ...click, window: 18, display: 2 }, undefined, async () => assert.fail("window-scoped input cannot be replayed"));
  assert.equal(scoped.recorded_step, null);
  assert.equal((await flows.listDrafts(other)).length, 0);
  const list = await flows.listDrafts(project); assert.equal(list[0].target, "offline-target");
  const shown = await flows.showFlow(project, "draft"); assert.equal(shown.status, "draft"); assert.doesNotMatch(JSON.stringify(shown), /secret-input/);
  // A newly loaded domain reads the persisted draft instead of an in-memory singleton.
  const reconnected = await import(`${pathToFileURL(bundle).href}?reconnect=1`);
  try {
    assert.equal((await reconnected.showFlow(project, "draft")).status, "draft");
    await assert.rejects(reconnected.stopRecording("offline-target", { project: other, discard: true }), (e) => e.code === "INVALID_INPUT");
    await assert.rejects(reconnected.stopRecording("offline-target", { project }), (e) => e.code === "INVALID_INPUT");
    assert.equal((await reconnected.stopRecording("offline-target", { project, discard: true })).discarded, "draft");
    assert.equal((await flows.listDrafts(project)).length, 0);
  } finally { await reconnected.stopCleanup(); reconnected.closeDatabase(); }
});

test("recorded focus typing uses required secret variables and never stores literal input in a saved flow", () => {
  const flow = structuredClone(loginFlow), values = {};
  const step = flows.makeStep(flow, values, { action: "type", text: "private-password" });
  assert.equal(step.action, "focusInput");
  const name = step.value.slice(2, -1);
  assert.deepEqual(flow.variables[name], { required: true, secret: true });
  assert.equal(values[name], "private-password");
  assert.doesNotMatch(JSON.stringify({ ...flow, steps: [step] }), /private-password/);
});

test("recording never saves an unlocatable coordinate action when the display is unavailable", () => {
  for (const action of ["click", "double_click", "long_click", "input", "clear_text", "swipe", "drag", "fling"]) {
    const flow = structuredClone(loginFlow), before = structuredClone(flow), values = {};
    const input = { action, x: 20, y: 30, x2: 70, y2: 80, text: "private" };
    assert.equal(flows.makeStep(flow, values, input, undefined, undefined), undefined, action);
    assert.deepEqual(flow, before);
    assert.deepEqual(values, {});
  }
  const drag = { action: "drag", x: 20, y: 30, x2: 70, y2: 80, to: { id: "end" } };
  const step = flows.makeStep(structuredClone(loginFlow), {}, drag, { id: "start" }, undefined);
  assert.deepEqual([step.selector, step.endSelector], [{ id: "start" }, { id: "end" }]);
});

test("flow search ranks labels, steps and assertions, discloses invalid files and never indexes input values", () => {
  const project = path.join(out, "search");
  flows.writeFlow(project, { ...loginFlow, steps: [...loginFlow.steps, { id: "s6", action: "input", value: "NeverIndexThis" }] });
  flows.writeFlow(project, { ...loginFlow, id: "home", name: "打开首页", steps: [], start: { mode: "attach" } });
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
