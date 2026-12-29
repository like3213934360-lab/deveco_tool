import { temporaryDirectory } from "../support/workspace.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { connect } from "../support/mcp.mjs";
import { promptMetrics } from "../support/prompts.mjs";

const state = temporaryDirectory("deveco-test-");
process.on("exit", () => { try { fs.rmSync(state, { recursive: true, force: true }); } catch { /* Windows: file still locked */ } }); // tests leave nothing behind
const env = { DEVECO_STATE_DIR: state, DEVECO_CONFIG: undefined };

async function clientFor(t, options = env) {
  const client = connect(options);
  t.after(() => client.close());
  await client.initialize();
  return client;
}

test("handshake, tools/list and schema validation", async (t) => {
  const client = connect(env);
  t.after(() => client.close());
  const init = await client.initialize();
  assert.equal(init.result.serverInfo.name, "deveco-mcp");
  assert.match(init.result.instructions, /HarmonyOS/);
  const list = await client.request("tools/list");
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["doctor", "project", "run", "job", "code", "device", "ui", "ui_flow", "diagnose", "knowledge", "skills", "auth", "sign", "emulator", "discover"]);
  for (const tool of list.result.tools) assert.equal(tool.inputSchema.type, "object");
  const logFields = list.result.tools.find(t => t.name === 'device').inputSchema.properties;
  assert.match(logFields.from.description, /5m\/30s\/1h/);
  assert.match(logFields.to.description, /1m/);
  assert.doesNotMatch(logFields.from.description + logFields.to.description, /\dm ago/);
  // Keep both direct and expanded host prompts bounded.
  const metrics = promptMetrics(init.result.instructions, list.result.tools);
  assert.ok(metrics.tools_list_bytes <= 44 * 1024, `tools/list: ${metrics.tools_list_bytes} bytes > 44 KB`);
  assert.ok(metrics.repeated_instructions_bytes <= 52 * 1024, JSON.stringify(metrics));
  assert.ok(metrics.instructions_chars <= 2048, `instructions: ${metrics.instructions_chars} characters > 2048`);
  assert.ok(metrics.longest_description_chars <= 2048, `description: ${metrics.longest_description_chars} characters > 2048`);
  assert.doesNotMatch(JSON.stringify(list.result), /9007199254740991/, "no +/-2^53 integer bounds");
  // Over-long sync waits are capped instead of outliving the host's request timeout.
  const capped = await client.call("ui", { action: "assert", timeout_ms: 70000, visible: { text: "x" }, target: "none" });
  assert.ok(capped.data.notes?.some((n) => /timeout_ms=70000 capped at 52000/.test(n)), JSON.stringify(capped.data).slice(0, 200));
  const steps = await client.call("ui", { action: "act", target: "none", steps: [{ op: "click", x: 1, y: 1, timeout_ms: 60000 }, { op: "click", x: 1, y: 1, timeout_ms: 60000 }] });
  assert.ok(steps.data.notes?.some((n) => /2 steps had timeout_ms above 52000/.test(n)), JSON.stringify(steps.data).slice(0, 200));
  // The host is told where the complete content of summarised responses lives.
  assert.match(init.result.instructions, /job action=read artifact_id=<id>/);
  const bad = await client.call("project", { action: "nope" });
  assert.equal(bad.isError, true);
  assert.equal(bad.data.error.code, "INVALID_INPUT");
  assert.equal(bad.data.error.category, "input");
  const unknown = await client.request("tools/call", { name: "missing", arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.equal(unknown.result, undefined);
  const ping = await client.request("ping");
  assert.deepEqual(ping.result, {});
});

test("tools/list annotations cover every action and external interaction", async (t) => {
  const client = await clientFor(t);
  const list = await client.request("tools/list");
  const readOnly = new Set(["doctor", "diagnose", "discover"]);
  const closedWorld = new Set(["code", "diagnose", "discover"]);
  for (const tool of list.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, readOnly.has(tool.name), `${tool.name}: include optional write actions`);
    assert.equal(tool.annotations.openWorldHint, !closedWorld.has(tool.name), `${tool.name}: include services, devices and other external interactions`);
  }
});

test("arguments: unknown/misplaced parameters are refused, long waits are capped", async (t) => {
  const client = await clientFor(t);
  const typo = await client.call("job", { action: "list", limit: 1, wiat: 5 });
  assert.equal(typo.data.error.code, "INVALID_INPUT");
  assert.equal(typo.data.error.details.did_you_mean.wiat, "wait");
  const misplaced = await client.call("knowledge", { action: "rollback", version: "1.0.0" });
  assert.equal(misplaced.data.error.code, "INVALID_INPUT");
  assert.deepEqual(misplaced.data.error.details.not_used, ["version"]);
  const device = (await client.request("tools/list")).result.tools.find((t) => t.name === "device");
  assert.equal(Object.hasOwn(device.inputSchema.properties, "shared"), false);
  const retired = await client.call("device", { action: "app", operation: "install", files: ["/owned/app.hap"], shared: ["/owned/system.hsp"] });
  assert.equal(retired.data.error.code, "INVALID_INPUT");
  assert.deepEqual(retired.data.error.details.unknown, ["shared"]);
  const capped = await client.call("job", { action: "list", limit: 1 });
  assert.equal(capped.isError, false);
  // wait above the cap is clamped (not rejected) and noted; job_id missing is the only error here
  const waited = await client.call("job", { action: "wait", job_id: "j_none", wait: 600000 });
  assert.equal(waited.data.error.code, "NOT_FOUND");
});

test("knowledge updates use the shared wait field and reject ignored or retired parameters", async (t) => {
  const directory = path.join(state, "knowledge-update");
  const client = await clientFor(t, { ...env, DEVECO_STATE_DIR: directory });
  const file = path.join(directory, "not-installed.tgz");
  const update = args => client.call("knowledge", { action: "update", file, ...args });
  const discovery = await client.call("discover", { query: "knowledge.update", limit: 1 });
  const [match] = discovery.data.matches;
  assert.equal(match.id, "knowledge.update");
  assert.equal(match.inputSchema.properties.wait.minimum, 0);
  assert.ok(!Object.hasOwn(match.inputSchema.properties, "limit"));
  for (const args of [{ limit: 100 }, { check: true, wait: 0 }, { check: true, force: true }]) {
    const rejected = await update(args);
    assert.equal(rejected.data.error.code, "INVALID_INPUT");
    assert.equal(rejected.data.job_id, undefined);
  }
  const { data: started } = await update({ wait: 0 });
  assert.ok(started.job_id);
  const result = await client.call("job", { action: "wait", job_id: started.job_id, wait: 5000 });
  assert.equal(result.data.status, "failed");
  assert.equal(result.data.error.code, "INVALID_INPUT");
});

test("retired form size selection is absent and rejected before any form job", async (t) => {
  const client = await clientFor(t);
  const list = await client.request("tools/list");
  const ui = list.result.tools.find((tool) => tool.name === "ui");
  assert.equal(JSON.stringify(ui.inputSchema).includes("form_size"), false, "Retired size selection must be absent from both form schemas");
  for (const input of [
    { action: "form", form_action: "exercise", bundle: "com.example.cards", target: "none", form_index: 0, form_size: "2*2" },
    { action: "form", form_action: "matrix", bundle: "com.example.cards", form_cases: [{ target: "none", form_index: 0, form_size: "2*2" }] },
  ]) {
    const result = await client.call("ui", input);
    assert.equal(result.isError, true);
    assert.equal(result.data.error.code, "INVALID_INPUT");
    assert.equal(result.data.job_id, undefined);
  }
});

test("skills are exposed as tools, resources and prompts", async (t) => {
  const client = await clientFor(t);
  const skills = await client.call("skills", { action: "list" });
  assert.deepEqual(skills.data.skills.map((s) => s.name).sort(), ["deveco-mcp-workflow", "hmos-arkui-develop-skill", "hmos-design-to-arkui", "hmos-performance", "hmos-runtime-fix-skill", "hmos-test-design", "hmos-ui-verification"]);
  for (const { name } of skills.data.skills) {
    const guide = await client.call("skills", { action: "read", name });
    assert.equal(guide.isError, false, name);
    assert.doesNotMatch(guide.data.content, /\boptions[.=]|`options`|填 options\b/, name);
  }
  const card = await client.call("skills", { action: "read", name: "hmos-arkui-develop-skill", reference: "quick-apis/_index.md" });
  assert.match(card.data.content, /ArkUI API/);
  const escape = await client.call("skills", { action: "read", name: "hmos-arkui-develop-skill", reference: "../../../package.json" });
  assert.equal(escape.isError, true);
  const resources = await client.request("resources/list");
  assert.ok(resources.result.resources.some((r) => r.uri === "deveco://skills/hmos-arkui-develop-skill"));
  const read = await client.request("resources/read", { uri: "deveco://skills/hmos-arkui-develop-skill" });
  assert.match(read.result.contents[0].text, /ArkTS/);
  const prompts = await client.request("prompts/list");
  assert.ok(prompts.result.prompts.some((p) => p.name === "fix-build"));
  const prompt = await client.request("prompts/get", { name: "fix-build", arguments: { project: "/p" } });
  assert.match(prompt.result.messages[0].content.text, /\/p/);
  // 1.3 guidance: the build re-checks edited files itself; a startup crash already carries its source.
  assert.doesNotMatch(prompt.result.messages[0].content.text, /then use code action=check/);
  const crash = (await client.request("prompts/get", { name: "debug-crash", arguments: { project: "/p" } })).result.messages[0].content.text;
  assert.match(crash, /crash\.source/);
  assert.match(crash, /diagnose action=crash project=\/p/);
  const analyze = await client.request("prompts/get", { name: "analyze", arguments: { request: "Review /faults" } });
  assert.match(analyze.result.messages[0].content.text, /Review \/faults/);
  assert.match(analyze.result.messages[0].content.text, /diagnose action=crash report=true hilog=true/);
});

test("Skill removal protects local edits and unlinks copies without deleting their targets", async (t) => {
  const client = await clientFor(t);
  const directory = fs.mkdtempSync(path.join(state, "skill-removal-"));
  const name = "deveco-mcp-workflow", target = path.join(directory, name);
  const exportSkill = () => client.call("skills", { action: "export", names: [name], path: directory });
  const uninstall = (force) => client.call("skills", { action: "uninstall", path: directory, name, ...(force ? { force } : {}) });
  assert.equal((await exportSkill()).isError, false);
  assert.equal((await uninstall()).data.removed, name);
  assert.equal(fs.existsSync(target), false);

  assert.equal((await exportSkill()).isError, false);
  const reference = path.join(target, "custom-notes.md");
  assert.deepEqual((await exportSkill()).data.unchanged, [name]);
  fs.writeFileSync(reference, "User edits");
  assert.equal((await exportSkill()).data.error.code, "CONFLICT");
  const init = await client.call("skills", {action:"init", host:"deveco", path:directory, force:true});
  assert.equal(init.data.error.code, "CONFLICT");
  assert.deepEqual(fs.readdirSync(directory), [name]);
  const refused = await uninstall();
  assert.equal(refused.data.error.code, "CONFLICT");
  assert.equal(fs.readFileSync(reference, "utf8"), "User edits");
  assert.equal((await uninstall(true)).data.removed, name);
  assert.equal(fs.existsSync(target), false);

  const local = path.join(directory, "owned-skill-files");
  fs.mkdirSync(local); fs.writeFileSync(path.join(local, "SKILL.md"), "User skill");
  fs.symlinkSync(local, target, "junction");
  assert.equal((await exportSkill()).data.error.code, "CONFLICT");
  const unlinked = await uninstall();
  assert.equal(unlinked.isError, false); assert.equal(unlinked.data.link_only, true);
  assert.equal(fs.readFileSync(path.join(local, "SKILL.md"), "utf8"), "User skill");
});

test("documented action boundaries reject cross-action fields before execution", async (t) => {
  const client = await clientFor(t);
  for (const [name, args, rejected, accepted] of [
    ["project", { action: "info", project: state, wait: 1000 }, "wait", "product"],
    ["run", { action: "launch", project: state, wait: 1000 }, "wait", "ability"],
    ["run", { action: "stop", project: state, assert: {} }, "assert", "target"],
    ["code", { action: "check", project: state, file: "Index.ets" }, "file", "files"],
    ["ui", { action: "tree", grep: "Title|Back" }, "grep", "limit"],
    ["ui", { action: "tree", max_chars: 1200 }, "max_chars", "offset"],
    ["ui", { action: "test_step", test_id: "none", assert: { visible: { text: "Hi" } } }, "assert", "visible"],
    ["ui", { action: "review", test_id: "none", visible: { text: "Hi" } }, "visible", "requirement"],
    ["ui", { action: "test_start", plan: "Hello", wait: 1000 }, "wait", "plan"],
    ["ui_flow", { action: "show", project: state, id: "none", variables: {} }, "variables", "id"],
    ["auth", { action: "teams", provider: "developer" }, "provider", undefined],
    ["sign", { action: "verify", file: "missing.hap", wait: 1000 }, "wait", "file"],
  ]) {
    const result = await client.call(name, args);
    assert.equal(result.isError, true, `${name}.${args.action}`);
    assert.equal(result.data.error.code, "INVALID_INPUT");
    assert.deepEqual(result.data.error.details.not_used, [rejected]);
    if (name === "ui" && args.action === "tree") {
      assert.match(result.data.error.hint, /limit and offset.*ui find with selector\.regex\.text/);
    }
    const allowed = result.data.error.details.accepted_for_action;
    if (accepted) assert.ok(allowed.includes(accepted), `${name}.${args.action}: ${accepted}`);
    else assert.deepEqual(allowed, []);
    assert.match(result.data.error.hint, /Nothing was executed/);
  }
});

test("invalid source and device operations fail before SDK or device resolution", async (t) => {
  const client = await clientFor(t);
  for (const fields of [{ op: "cpu_profile", seconds: 0 }, { op: "cpu_profile", seconds: 11 }, { op: "status", seconds: 1 }]) {
    const invalid = await client.call("code", { action: "debug", ...fields });
    assert.equal(invalid.data.error.code, "INVALID_INPUT");
  }
  const single = await client.call("ui", { action: "act", op: "click", x: 2, y: 2, cpu_session: "unknown" });
  assert.equal(single.data.error.code, "INVALID_INPUT");
  const mixed = await client.call("code", { action: "check", project: state, files: ["Native.cpp", "Index.ets"], fix: true });
  assert.equal(mixed.isError, true);
  assert.equal(mixed.data.error.code, "INVALID_INPUT");
  assert.match(mixed.data.error.message, /fix=true is only supported for ArkTS\/TypeScript/);
  const sqlite = await client.call("device", { action: "sqlite", target: "missing-device", bundle: "com.example.app", db: "app.db", sql: ".tables" });
  assert.equal(sqlite.isError, true);
  assert.equal(sqlite.data.error.code, "INVALID_INPUT");
  assert.match(sqlite.data.error.hint, /module\.json5/);
  for (const command of ["ifconfig wlan0 down", "date -s 20261015", "mount -o remount,rw /", "hilog -w start"]) {
    const shell = await client.call("device", { action: "shell", target: "missing-device", command });
    assert.equal(shell.isError, true, command);
    assert.equal(shell.data.error.code, "INVALID_INPUT", command);
    assert.match(shell.data.error.message, /Unsupported read-only command form/);
  }
  assert.deepEqual((await client.call("job", { action: "list" })).data.jobs, []);
});

test("assertion combinations fail before device resolution or job creation", async (t) => {
  const client = await clientFor(t);
  const visible = { text: "Ready" }, hidden = { text: "Error" };
  for (const [name, args] of [
    ["run", { action: "build_run", project: state, assert: {} }],
    ["run", { action: "deploy", project: state, assert: { visible, hidden } }],
    ["ui_flow", { action: "stop", project: state, assert: {} }],
    ["ui", { action: "assert", visible, hidden }],
    ["ui", { action: "test_step", test_id: "none", visible, hidden }],
    ["ui", { action: "act", op: "click", x: 1, y: 1, assert: { visible } }],
    ["ui", { action: "act", op: "click", x: 1, y: 1, selectors: [visible] }],
    ["ui", { action: "act", steps: [{ op: "click", x: 1, y: 1 }], assert: {} }],
  ]) {
    const result = await client.call(name, args);
    assert.equal(result.isError, true, `${name}.${args.action}`);
    assert.equal(result.data.error.code, "INVALID_INPUT");
    assert.match(result.data.error.message, /exactly one visible or hidden|assert\/save_flow\/selectors require steps/);
  }
  assert.deepEqual((await client.call("job", { action: "list" })).data.jobs, []);
});

test("project info and create errors are structured", async (t) => {
  const client = await clientFor(t);
  const missing = await client.call("project", { action: "info", project: state });
  assert.equal(missing.isError, true);
  assert.equal(missing.data.error.code, "PROJECT_INVALID");
  assert.ok(missing.data.error.hint);
});

test("diagnose crash from pasted jscrash text matches the pattern library", async (t) => {
  const client = await clientFor(t);
  const log = [
    "Module name:com.example.demo",
    "Error name:TypeError",
    "Error message:Cannot read property name of undefined",
    "Stacktrace:",
    "    at onClick (entry/src/main/ets/pages/Index.ets:25:13)",
  ].join("\n");
  const result = await client.call("diagnose", { action: "crash", log });
  assert.equal(result.isError, false, JSON.stringify(result.data));
  const report = result.data.reports[0];
  assert.equal(report.kind, "TypeError");
  assert.equal(report.bundle, "com.example.demo");
  assert.ok(report.app_frames[0].includes("Index.ets"));
  assert.ok(report.candidates.length > 0, "should match Cannot read property pattern");
});

test("diagnose a local fault log without a device, rejecting invalid inputs", async (t) => {
  const client = await clientFor(t);
  for (const [name, text, type, kind] of [
    ["jscrash-com.example.app-123.log", "Module name:com.example.app\nError name:TypeError\nError message:bad\nStacktrace:\n    at click (entry/src/main/ets/pages/Index.ets:25:13)", "jscrash", "TypeError"],
    ["cppcrash-com.example.app-123.log", "Signal: SIGSEGV\nFault thread info:\nTid:1\n#00 pc 123 /app/libentry.so", "cppcrash", "SIGSEGV"],
    ["appfreeze-com.example.app-123.log", "Reason: THREAD_BLOCK_6S\nTid:1\n#00 pc 123 /app/libentry.so", "appfreeze", "THREAD_BLOCK_6S"],
  ]) {
    const file = path.join(state, name); fs.writeFileSync(file, text);
    const result = await client.call("diagnose", { action: "crash", file });
    assert.equal(result.isError, false, JSON.stringify(result.data));
    assert.equal(result.data.reports[0].type, type); assert.equal(result.data.reports[0].kind, kind);
    assert.ok(result.data.reports[0].report_artifact);
  }
  const project = fs.mkdtempSync(path.join(state, "invalid-project-"));
  for (const [tool, args] of [
    ["diagnose", { action: "crash", file: path.join(state, "jscrash-com.example.app-123.log") }],
    ["device", { action: "log", target: "missing-device" }],
  ]) {
    const invalid = await client.call(tool, { ...args, project });
    assert.equal(invalid.isError, true, tool);
    assert.equal(invalid.data.error.code, "PROJECT_INVALID", tool);
  }
  const file = path.join(state, "bad.log");
  for (const content of ["", Buffer.from([0xff]), Buffer.alloc(4_000_001)]) {
    fs.writeFileSync(file, content);
    const result = await client.call("diagnose", { action: "crash", file });
    assert.equal(result.data.error.code, "INVALID_INPUT");
  }
  for (const args of [{ file: state }, { file: "relative.log" }, { file, log: "text" }, { file, target: "device" }, { file, strict: false }]) {
    const result = await client.call("diagnose", { action: "crash", ...args });
    assert.equal(result.data.error.code, "INVALID_INPUT");
  }
  const missing = await client.call("diagnose", { action: "crash", file: path.join(state, "missing.log") });
  assert.equal(missing.data.error.code, "NOT_FOUND");

  const directory = fs.mkdtempSync(path.join(state, "faultlogs-"));
  const newer = "jscrash-com.example.app-1700000000001.log", older = "cppcrash-com.example.app-1700000000000.log";
  fs.writeFileSync(path.join(directory, newer), "Error name:TypeError\r\nError message:<script>alert(1)</script>\r\nHiLog:\r\nI App: detail\r\n");
  fs.writeFileSync(path.join(directory, older), "Signal: SIGSEGV");
  fs.symlinkSync(newer, path.join(directory, "jscrash-com.example.app-1700000000002.log"));
  fs.writeFileSync(path.join(directory, "README.txt"), "unrelated");
  const listed = await client.call("diagnose", { action: "crash", directory, latest: 2, hilog: true, report: true });
  assert.equal(listed.isError, false, JSON.stringify(listed.data));
  assert.deepEqual(listed.data.reports.map((r) => r.source), [newer, older]);
  const [first, second] = listed.data.reports;
  assert.equal(first.hilog.status, "extracted"); assert.equal(second.hilog.status, "absent");
  const hilog = await client.call("job", { action: "read", artifact_id: first.hilog.hilog_artifact });
  assert.equal(hilog.isError, false); assert.match(JSON.stringify(hilog.data), /I App: detail/);
  assert.doesNotMatch(JSON.stringify(hilog.data), /Error name:/);
  const html = await client.call("job", { action: "read", artifact_id: listed.data.dfx_artifact, limit: 100 });
  assert.equal(html.isError, false);
  assert.match(JSON.stringify(html.data), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(JSON.stringify(html.data), /<script>/);
  assert.match(JSON.stringify(html.data), /Observed and extracted evidence/);
  assert.match(JSON.stringify(html.data), /Candidate causes from the pattern library/);
  const selected = await client.call("diagnose", { action: "crash", directory, name: older });
  assert.deepEqual(selected.data.reports.map((r) => r.source), [older]);
  for (const args of [{ directory: "." }, { directory, file }, { directory, target: "device" }]) {
    assert.equal((await client.call("diagnose", { action: "crash", ...args })).data.error.code, "INVALID_INPUT");
  }
  const escaped = await client.call("diagnose", { action: "crash", directory, name: "../bad.log" });
  assert.equal(escaped.data.error.code, "NOT_FOUND");
});

test("diagnose groups sampled stacks without counting submitter or system frames", async (t) => {
  const client = await clientFor(t);
  const file = path.join(state, "sample-stacks.log");
  fs.writeFileSync(file, [
    "#Basic Statistical", "StaticsDuration: 10000 ms", "CpuTime: 5000 ms", "#CpuFreq Usage", "cpu0 Usage 12.34%",
    "#ThreadInfos Tid: 100", "Timestamp: 2026-09-01 12:00:01.000", "#00 pc 1234 /app/libworker.so(run+4)", "#01 pc 5678 /app/libentry.so(main+16)",
    "SnapshotTime: 2026-09-01 12:00:02.000", "#00 pc 1234 /system/lib/libc.so(poll+4)", "#01 pc 5678 /app/libentry.so(main+16)(0123456789abcdef)",
    "Timestamp: 2026-09-01 12:00:03.000", "#00 pc 1234 /app/libgraphics.so(draw+4)",
    "SubmitterStacktrace:", "#00 pc 1234 /app/libcollector.so(capture+4)",
  ].join("\n"));
  const result = await client.call("diagnose", { action: "stack", file, limit: 1 });
  assert.equal(result.isError, false, JSON.stringify(result.data));
  const { snapshot_count, duration_ms, cpu_time_ms, cpu_usage_percent, hotspots, hotspot_count, report_artifact } = result.data;
  assert.equal(snapshot_count, 3); assert.equal(hotspot_count, 2); assert.equal(hotspots.length, 1);
  assert.equal(duration_ms, 10000); assert.equal(cpu_time_ms, 5000); assert.deepEqual(cpu_usage_percent, { 0: 12.34 });
  assert.equal(hotspots[0].parent, "/app/libentry.so(main+16)"); assert.equal(hotspots[0].count, 2);
  assert.deepEqual(hotspots[0].examples.map((example) => example.calls), [["/app/libentry.so(main+16)", "/app/libworker.so(run+4)"], ["/app/libentry.so(main+16)"]]);
  assert.ok(report_artifact);
  fs.writeFileSync(file, "Signal: SIGSEGV");
  assert.equal((await client.call("diagnose", { action: "stack", file })).data.error.code, "INVALID_INPUT");
});

test("diagnose reads ArkTS CPU profiles and separates script frames from runtime and unattributed samples", async (t) => {
  const client = await clientFor(t), file = path.join(state, "profile.json");
  const frame = (id, functionName, url, hitCount, children) => ({
    id, callFrame: { functionName, url, lineNumber: url ? 7 : -1, columnNumber: url ? 6 : -1 }, hitCount, children,
  });
  const source = "entry/src/main/ets/Main.ets";
  const nodes = [
    frame(1, "(root)", "", 0, [2, 3, 5]), frame(2, "(program)", "", 1, []),
    frame(3, "render", source, 2, [4, 6]), frame(4, "(ARKUI_ENGINE)", source, 2, []),
    frame(5, "render", source, 1, []), frame(6, "getValue", "other.ets", 1, []),
  ];
  const data = { tid: 77, startTime: 50, endTime: 3550, nodes, samples: [2, 2, 3, 4, 4, 5, 6], timeDeltas: Array(7).fill(500) };
  const analyze = (changes) => {
    fs.writeFileSync(file, typeof changes === "string" ? changes : JSON.stringify({ ...data, ...changes }));
    return client.call("diagnose", { action: "stack", file, limit: 1 });
  };
  const result = await analyze({});
  assert.equal(result.isError, false, JSON.stringify(result.data));
  const d = result.data;
  assert.equal(d.format, "arkts_cpu_profile"); assert.equal(d.thread_id, 77);
  assert.equal(d.sample_count, 7); assert.equal(d.duration_ms, 3.5); assert.equal(d.cpu_time_ms, null);
  assert.equal(d.timing_consistent, true); assert.equal(d.linked_samples, 5); assert.equal(d.hotspot_count, 2);
  assert.deepEqual(d.leaf_samples, { script: 3, runtime: 2, unattributed: 2 });
  assert.deepEqual(d.hotspots, [{ file: source, line: 7, column: 6, function: "render", samples: 4, direct: 2 }]);
  assert.equal(d.hit_counts.mismatched_nodes, 2); assert.ok(d.report_artifact);
  const fromSaved = await client.call("diagnose", { action: "stack", artifact_id: d.report_artifact });
  assert.equal(fromSaved.data.report_artifact, d.report_artifact);
  assert.deepEqual(fromSaved.data.hotspots[0], d.hotspots[0]); assert.equal(fromSaved.data.hotspots.length, 2);
  assert.equal((await client.call("diagnose", { action: "stack", file, artifact_id: d.report_artifact })).data.error.code, "INVALID_INPUT");
  assert.equal((await analyze({ endTime: 4050 })).data.timing_consistent, false);
  for (const changes of ["", "{", "{}", { samples: [] }, { nodes: [...nodes, nodes[0]] },
    { nodes: nodes.slice(0, 5) }, { nodes: [...nodes, frame(7, "cycle", "", 0, [7])] },
    { nodes: nodes.map(n => n.id === 3 ? { ...n, children: [2, 4, 6] } : n) },
    { samples: [9], timeDeltas: [1] }, { timeDeltas: [] }, { samples: [1], timeDeltas: [-1] }]) {
    const invalid = await analyze(changes);
    assert.equal(invalid.isError, true);
    assert.equal(invalid.data.error.code, "INVALID_INPUT");
  }
});

test("recording receipt tools are offline and preserve legacy bytes", async (t) => {
  const client = await clientFor(t);
  const listed = await client.call("ui", { action: "record_receipts", target: "offline:5555" });
  assert.equal(listed.isError, false); assert.deepEqual(listed.data.pending, []);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "state.db"));
  const raw = JSON.stringify({ name: "legacy.mp4", started: 1, unknown: { keep: true } });
  try {
    // This fixture writes beside the running server's cleanup, using the same bounded lock wait.
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO kv(key,value) VALUES(?,?)").run("screenrecord:offline:5555", raw);
  } finally { db.close(); }
  const archive = await client.call("ui", { action: "record_archive", target: "offline:5555", name: "legacy.mp4", reason: "old instance" });
  assert.equal(archive.isError, false); assert.equal(archive.data.raw, raw);
  const restored = await client.call("ui", { action: "record_restore", receipt_id: archive.data.receipt_id });
  assert.equal(restored.isError, false); assert.equal(restored.data.restored, true);
  const again = await client.call("ui", { action: "record_receipts", target: "offline:5555" });
  assert.equal(again.data.pending[0].raw, raw);
});

test("an MCP request still responds while another request is waiting for a state writer", async (t) => {
  const client = await clientFor(t);
  assert.equal((await client.call("ui", { action: "record_receipts" })).isError, false);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "state.db"));
  const target = "locked-receipt", raw = JSON.stringify({ name: "locked.mp4", started: 1 });
  db.exec("PRAGMA busy_timeout=5000");
  db.prepare("INSERT INTO kv(key,value) VALUES(?,?)").run(`screenrecord:${target}`, raw);
  db.exec("BEGIN IMMEDIATE");
  try {
    const archived = client.call("ui", { action: "record_archive", target, name: "locked.mp4" });
    let completed = false;
    void archived.then(() => { completed = true; }, () => { completed = true; });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual((await client.request("ping", {}, 900)).result, {});
      assert.equal(completed, false);
      assert.ok(db.prepare("SELECT value FROM kv WHERE key=?").get(`screenrecord:${target}`));
    } finally { db.exec("ROLLBACK"); }
    const result = await archived;
    assert.equal(result.isError, false);
    assert.equal(result.data.raw, raw);
    const list = await client.call("ui", { action: "record_receipts", target });
    assert.deepEqual(list.data.pending, []);
    assert.equal(list.data.archived.filter((receipt) => receipt.target === target).length, 1);
  } finally { db.close(); }
});

test("MCP cancellation before durable enqueue never starts project cleanup", async (t) => {
  const client = await clientFor(t);
  assert.equal((await client.call("job", { action: "list" })).isError, false);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(state, "state.db"));
  const input = { action: "clean", project: path.join(state, "disposable-clean-project"), request_key: "cancel-before-enqueue", wait: 0 };
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      await assert.rejects(client.call("project", input, 150), /timed out/);
      assert.deepEqual((await client.request("ping", {}, 1000)).result, {});
      assert.equal(db.prepare("SELECT id FROM jobs WHERE key=?").get(input.request_key), undefined);
    } finally { db.exec("ROLLBACK"); }
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(db.prepare("SELECT id FROM jobs WHERE key=?").get(input.request_key), undefined);
    const control = await client.call("project", { ...input, request_key: "normal-clean-enqueue" });
    assert.ok(control.data.job_id);
    const retry = await client.call("project", { ...input, request_key: "normal-clean-enqueue", wait: 100 });
    assert.equal(retry.data.job_id, control.data.job_id);
    assert.equal(retry.data.deduplicated, true);
  } finally { db.close(); }
});

test("entry graph exposes declared main/device scope and callable product-specific handles with declaration locations", async () => {
  const project = path.join(state, "entry-graph"), client = connect(env);
  const write = (file, text) => { const full = path.join(project, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
  write("build-profile.json5", JSON.stringify({ app: { products: [{ name: "default" }, { name: "release" }] }, modules: ["phone", "watch"].map((name) => ({ name, srcPath: name, targets: [{ name: "default", applyToProducts: ["release"] }] })) }));
  write("AppScope/app.json5", JSON.stringify({ app: { bundleName: "com.example.graph" } }));
  write("phone/src/main/module.json5", [
    '{ module: { name: "phone", type: "entry",',
    '  mainElement: "EntryAbility", deviceTypes: ["phone", "tablet", "2in1"],',
    '  // "name": "EntryAbility" is only a comment',
    '  /* name: "EntryAbility" is also a comment */',
    '  description: \'{"name":"EntryAbility"}\',',
    '  abilities: [',
    '    { "name": "EntryAbility", exported: true, metadata: [{name:"ohos.ability.shortcuts",resource:"$profile:cards"}] },',
    '    { name /* property comment */ : \'MatrixAbility\', exported: true }',
    '  ],',
    '  extensionAbilities: [{ name: "CardService", type: "form", metadata: [{ name: "ohos.extension.form", resource: "$profile:cards" }] }]',
    '} }',
  ].join("\r\n"));
  write("watch/src/main/module.json5", [
    "{ module: { name: 'watch', type: 'entry', mainElement: 'WatchAbility', deviceTypes: ['wearable'],",
    "  abilities: [{ 'name':",
    "    'Watch\\u0041bility', exported: true }]",
    "} }",
  ].join("\n"));
  write("phone/src/main/resources/base/profile/cards.json", [
    '{ description: "Tile", forms: [',
    '  { name: "Tile", src: "./ets/Tile.ets", supportDimensions: ["2*2"], defaultDimension: "2*2", formConfigAbility: "ability://EntryAbility" }',
    '], shortcuts: [',
    '  { shortcutId: "open", wants: [{ bundleName: "com.example.graph", abilityName: "EntryAbility" }] }',
    '] }',
  ].join("\n"));
  // The resource path filter must not try to parse unrelated JSON assets.
  write("phone/src/main/resources/rawfile/large.json", "not JSON: forms: ignored");
  try {
    await client.initialize();
    const call = async () => {
      const result = await client.call("project", { action: "entries", project, product: "release" });
      assert.equal(result.isError, false, JSON.stringify(result.data)); return result.data;
    };
    const graph = await call();
    assert.equal(graph.scope, "declared-configuration"); assert.equal(graph.product, "release");
    assert.deepEqual(graph.issues, []); assert.equal(graph.entries.length, 6);
    assert.match(graph.runtime, /not installation or launch receipts/);
    for (const item of graph.entries) {
      assert.equal(item.runtime_verified, false);
      assert.deepEqual(item.device_types, item.module === "phone" ? ["phone", "tablet", "2in1"] : ["wearable"]);
      assert.equal(item.source.precision, "declaration-candidate");
    }
    const find = (name) => graph.entries.find((e) => e.name === name || e.shortcutId === name);
    for (const [name, line, main] of [["EntryAbility", 7, true], ["MatrixAbility", 8, false], ["WatchAbility", 2, true]]) {
      const item = find(name);
      assert.equal(item.main, main); assert.equal(item.source.line, line);
      assert.deepEqual(item.launch, { tool: "run", action: "launch", project, product: "release", module: item.module, ability: name });
    }
    assert.equal(find("CardService").main, false); assert.equal(find("CardService").launch, null);
    assert.equal(find("Tile").source.line, 2); assert.equal(find("Tile").validation, "passed");
    assert.equal(find("Tile").config_ability_resolution.status, "declared-in-module");
    assert.deepEqual(find("Tile").referenced_by, [{ kind: "form", owner: "CardService", resource: "$profile:cards" }]);
    assert.equal(find("open").source.line, 4);
    assert.equal((await client.call("project", { action: "entries", project })).data.entries.length, 0, "The handles must preserve the selected non-default product");
    write("phone/src/main/resources/base/profile/cards.json", JSON.stringify({ forms: [
      { src: "./ets/Tile.ets", supportDimensions: ["2*2"], defaultDimension: "2*2" },
      { name: "BadSize", src: "./ets/Tile.ets", supportDimensions: ["2*2"], defaultDimension: "4*4" },
      { name: "OtherModule", src: "./ets/Tile.ets", supportDimensions: ["2*2"], defaultDimension: "2*2", formConfigAbility: "WatchAbility" },
    ] }));
    const invalid = await call();
    assert.deepEqual(invalid.issues.map((i) => i.problems), [["name/src/supportDimensions missing"], ["defaultDimension is not supported"]]);
    const unnamed = invalid.entries.find((e) => e.kind === "form" && !e.name);
    assert.equal(unnamed.source.line, null); assert.equal(unnamed.source.precision, "unresolved");
    assert.equal(invalid.entries.find((e) => e.name === "OtherModule").config_ability_resolution.status, "unresolved");
    // Orphans, including malformed profiles, must never become entries or fail this graph.
    write("phone/src/main/resources/base/profile/orphan.json", "invalid JSON");
    const manifest = JSON.parse(JSON.stringify({ module: { name: "phone-runtime", type: "entry", deviceTypes: ["phone"], abilities: [
      { name: "Private", exported: false }, { name: "ImplicitPrivate" }, { name: "Public", exported: true },
    ], extensionAbilities: [
      { name: "First", metadata: [{ name: "ohos.extension.form", resource: "$profile:cards" }] },
      { name: "Second", metadata: [{ name: "ohos.extension.form", resource: "$profile:cards" }] },
      { name: "Missing", metadata: [{ name: "ohos.extension.form", resource: "$profile:absent" }] },
    ] } }));
    write("phone/src/main/module.json5", JSON.stringify(manifest));
    const referenced = await call();
    const privateEntry = referenced.entries.find((e) => e.name === "Private"), publicEntry = referenced.entries.find((e) => e.name === "Public");
    assert.equal(referenced.entries.find((e) => e.name === "ImplicitPrivate").launch, null);
    assert.equal(privateEntry.launch, null); assert.equal(privateEntry.external_launch, "restricted");
    assert.equal(publicEntry.launch.ability, "Public"); assert.deepEqual(publicEntry.skills, []);
    assert.equal(publicEntry.module_name, "phone-runtime");
    assert.equal(referenced.entries.find((e) => e.name === "OtherModule").referenced_by.length, 2);
    assert.ok(referenced.issues.some((e) => e.owner === "Missing" && e.resource === "$profile:absent"));
    assert.equal(referenced.entries.some((e) => e.kind === "shortcut"), false, "Shortcut arrays also require metadata references");
  } finally { await client.close(); fs.rmSync(project, { recursive: true, force: true }); }
});

test("entry graph handles independent project layouts, duplicate names and invalid configuration", async (t) => {
  const project = path.join(state, "generic entries"), client = connect(env);
  const write = (file, text) => { const full = path.join(project, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
  write("build-profile.json5", JSON.stringify({ app: { products: [{ name: "tablet" }, { name: "watch" }] }, modules: [
    { name: "client-build", srcPath: "products/平板", targets: [{ name: "preview", applyToProducts: ["tablet"] }] },
    { name: "service-build", srcPath: "features/service", targets: [{ name: "default", applyToProducts: ["tablet"] }] },
    { name: "library", srcPath: "commons/library" },
  ] }));
  write("AppScope/app.json5", '{ app: { bundleName: "com.example.generic" } }');
  const manifestFile = "products/平板/src/main/module.json5";
  const manifest = [
    "{ module: { name: 'installed_module', type: 'entry', deviceTypes: ['tablet'], mainElement: 'Open',",
    "  metadata: [{ name: 'Open', value: 'unrelated' }],",
    "  abilities: [{",
    "    'na\\u006de': 'Open', exported: true, metadata: [{ name: 'Second' }, { name: 'ohos.ability.shortcuts', resource: '$profile:forms' }]",
    "  }, {",
    "    name: 'Second', exported: false",
    "  }], extensionAbilities: [{ name: 'Cards', type: 'form', metadata: [{ name: 'ohos.extension.form', resource: '$profile:forms' }] }]",
    "} }",
  ];
  write("features/service/src/main/module.json5", "{ module: { name: 'service', type: 'feature', mainElement: 'Worker', extensionAbilities: [{ name: 'Worker', type: 'workScheduler', exported: false }] } }");
  write("commons/library/src/main/module.json5", "{ module: { name: 'library', type: 'har', deviceTypes: ['tablet'] } }");
  const profileFile = "products/平板/src/main/resources/base/profile/forms.json";
  const profile = [
    '{ metadata: [{ name: "Tile", shortcutId: "open" }],',
    '  "fo\\u0072ms": [{',
    '    name: "Tile", src: "./ets/Tile.ets", supportDimensions: ["2*2"], defaultDimension: "2*2", formConfigAbility: "ability://Open"',
    '  }], shortcuts: [{',
    '    shortcutId: "open", wants: [{ bundleName: "com.example.generic", moduleName: "installed_module", abilityName: "Open" }]',
    '  }] }',
  ].join("\n");
  write(profileFile, profile);
  write("products/平板/src/main/resources/dark/profile/forms.json", '{ forms: [{ name: "Tile", src: "./ets/DarkTile.ets", supportDimensions: ["2*2"], defaultDimension: "2*2" }] }');
  try {
    await client.initialize();
    const call = (product = "tablet") => client.call("project", { action: "entries", project, product });
    for (const [label, newline] of [["LF", "\n"], ["CRLF", "\r\n"], ["CR", "\r"], ["JSON5 line separator", "\u2028"]]) await t.test(label, async () => {
      write(manifestFile, manifest.join(newline));
      const result = await call(); assert.equal(result.isError, false, JSON.stringify(result.data));
      const { entries, issues } = result.data;
      assert.deepEqual(issues, []); assert.equal(entries.length, 7);
      assert.equal(entries.some((entry) => entry.module === "library"), false);
      const open = entries.find((entry) => entry.kind === "ability" && entry.name === "Open");
      assert.equal(open.main, true); assert.equal(open.source.line, 4); assert.deepEqual(open.device_types, ["tablet"]);
      assert.deepEqual(open.launch, { tool: "run", action: "launch", project, product: "tablet", module: "client-build", ability: "Open" });
      const second = entries.find((entry) => entry.name === "Second");
      assert.equal(second.main, false); assert.equal(second.exported, false); assert.equal(second.source.line, 6); assert.equal(second.launch, null); assert.equal(second.external_launch, "restricted");
      const worker = entries.find((entry) => entry.name === "Worker");
      assert.equal(worker.main, true); assert.equal(worker.launch, null); assert.deepEqual(worker.device_types, []);
      const forms = entries.filter((entry) => entry.kind === "form");
      assert.equal(forms.length, 2); assert.equal(new Set(forms.map((entry) => entry.source.file)).size, 2);
      assert.equal(forms.find((entry) => entry.source.file === path.normalize(profileFile)).source.line, 3);
      assert.equal(entries.find((entry) => entry.kind === "shortcut").source.line, 5);
      assert.ok(entries.every((entry) => entry.runtime_verified === false));
    });
    await t.test("product selection is explicit and does not leak excluded modules", async () => {
      assert.deepEqual((await call("watch")).data.entries, []);
      assert.equal((await client.call("project", { action: "entries", project })).data.error.code, "PRODUCT_AMBIGUOUS");
      assert.equal((await call("missing")).data.error.code, "PRODUCT_AMBIGUOUS");
    });
    for (const [label, file, data, field] of [
      ["missing module", manifestFile, {}, "module"],
      ["null ability", manifestFile, { module: { abilities: [null] } }, "module.abilities.0"],
      ["object abilities", manifestFile, { module: { abilities: { name: "Bad" } } }, "module.abilities"],
      ["unnamed ability", manifestFile, { module: { abilities: [{}] } }, "module.abilities.0.name"],
      ["null forms", profileFile, { forms: null }, "forms"],
      ["null form", profileFile, { forms: [null] }, "forms.0"],
      ["string dimensions", profileFile, { forms: [{ supportDimensions: "2*2" }] }, "forms.0.supportDimensions"],
      ["object shortcuts", profileFile, { shortcuts: {} }, "shortcuts"],
    ]) await t.test(label, async () => {
      write(manifestFile, manifest.join("\n")); write(profileFile, profile); write(file, JSON.stringify(data));
      const result = await call();
      assert.equal(result.isError, true); assert.equal(result.data.error.code, "PROJECT_INVALID");
      assert.equal(result.data.error.category, "project");
      assert.equal(result.data.error.details.file, path.join(project, file));
      assert.ok(result.data.error.details.issues.some((issue) => issue.path === field));
      assert.match(result.data.error.hint, /configuration fields/);
    });
  } finally { await client.close(); fs.rmSync(project, { recursive: true, force: true }); }
});

test("device action=profile routes offline profiler_cli, validates inputs, and verifies profile gates", async (t) => {
  const work = fs.mkdtempSync(path.join(state, "prof-int-"));
  const cltRoot = path.join(work, "clt");
  const cfgPath = path.join(work, "config.json");
  const tracePath = path.join(work, "sample.insight");
  const jarPath = path.join(cltRoot, "profiler/lib/profiler-cli-1.4.0-all.jar");
  const propPath = path.join(cltRoot, "profiler/lib/conf/cli.properties");
  const javaBin = path.join(cltRoot, "tool/jre/bin", process.platform === "win32" ? "java.exe" : "java");
  fs.mkdirSync(path.dirname(propPath), { recursive: true });
  fs.mkdirSync(path.dirname(javaBin), { recursive: true });
  fs.writeFileSync(jarPath, "jar");
  fs.writeFileSync(path.join(cltRoot, "version.txt"), "# Version: 26.1.0.428");
  fs.writeFileSync(propPath, "cli.mode=local\n");
  fs.writeFileSync(path.join(cltRoot, "tool/jre/release"), 'JAVA_VERSION="24.0.2"\n');
  fs.writeFileSync(tracePath, "dummy-insight-bytes");
  fs.writeFileSync(cfgPath, JSON.stringify({ profiler_clt: cltRoot }));

  const client = connect({ DEVECO_STATE_DIR: state, DEVECO_CONFIG: cfgPath });
  t.after(async () => {
    await client.close();
    fs.rmSync(work, { recursive: true, force: true });
  });
  await client.initialize();

  const missingArgs = await client.call("device", { action: "profile" });
  assert.equal(missingArgs.isError, true);
  assert.equal(missingArgs.data.error.code, "INVALID_INPUT");

  const missingFile = await client.call("device", { action: "profile", local: path.join(work, "absent.htrace") });
  assert.equal(missingFile.isError, true);
  assert.equal(missingFile.data.error.code, "INVALID_INPUT");

  if (process.platform !== "win32") {
    fs.writeFileSync(javaBin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (!args.includes("--sun-misc-unsafe-memory-access=allow") || !args.includes("--enable-native-access=ALL-UNNAMED")) process.exit(2);
if (!args.some((a) => a.startsWith("-Dcli.config="))) process.exit(3);
const cmd = args.slice(args.indexOf("-jar") + 2);
if (cmd[0] === "performance" && cmd[1] === "scene-reconstruction") {
  console.log(JSON.stringify({ code: 0, message: "ok", data: { scenes: [{ bundle: "com.example.app", pid: 4321, start: 1000000000, end: 1185000000 }] } }));
} else if (cmd[0] === "performance" && cmd[1] === "launch-phases") {
  if (!cmd.includes("--start") || !cmd.includes("--end")) process.exit(5);
  console.log(JSON.stringify({ code: 0, message: "ok", data: { phases: [{ name: "Application Launching", duration_ms: 40 }] } }));
} else if (cmd[0] === "analyze" && cmd[1] === "high-cost-function") {
  if (!cmd.includes("--pid") || !cmd.includes("--top")) process.exit(6);
  console.log(JSON.stringify({ hotspots: [{ symbol: "initApp", self_ms: 42.5 }] }));
} else if (cmd[0] === "performance" && cmd[1] === "hitch-time") {
  console.log(JSON.stringify({ hitch_time_ms: 5 }));
} else {
  process.exit(4);
}
`);
    fs.chmodSync(javaBin, 0o755);
    const prof = await client.call("device", { action: "profile", local: tracePath, bundle: "com.example.app" });
    assert.equal(prof.isError, false, JSON.stringify(prof.data));
    assert.equal(prof.data.engine, "profiler_cli");
    assert.equal(prof.data.verdict, "captured");
    assert.equal(prof.data.pid, 4321);
    assert.equal(prof.data.cold_start_ms, 185);
    assert.deepEqual(prof.data.high_cost_functions, { hotspots: [{ symbol: "initApp", self_ms: 42.5 }] });
    assert.deepEqual(prof.data.hitch_time, { hitch_time_ms: 5 });
    assert.ok(prof.data.launch_phases);
    assert.ok(prof.data.report_artifact);
    const report = await client.call("job", { action: "read", artifact_id: prof.data.report_artifact });
    assert.equal(report.isError, false);
    assert.equal(JSON.parse(report.data.content).engine, "profiler_cli");
    const plain = path.join(work, "sample.htrace");
    fs.writeFileSync(plain, "trace");
    const recorded = await client.call("device", { action: "profile", local: plain, bundle: "com.example.app" });
    assert.equal(recorded.data.cold_start_ms, 185);
    assert.equal(recorded.data.high_cost_functions, undefined, "a plain trace does not contain CPU samples");
    const standalone = path.join(work, "standalone.data");
    fs.writeFileSync(standalone, "data");
    assert.equal((await client.call("device", { action: "profile", local: standalone })).data.error.code, "INVALID_INPUT");
  }
});

test("ui_flow rejects retired selectors before replay resolves a device", async (t) => {
  const client = await clientFor(t);
  const project = path.join(state, "flow-format"), id = "saved", dir = path.join(project, ".arkpilot/flows");
  fs.mkdirSync(dir, { recursive: true });
  const raw = JSON.stringify({ id, name: id, app: { bundleName: "demo", module: "entry", ability: "Main" },
    steps: [{ id: "s1", action: "tap", selector: { node_id: "submit" } }] });
  const file = path.join(dir, id + ".json");
  fs.writeFileSync(file, raw);
  const shown = await client.call("ui_flow", { action: "show", project, id });
  assert.equal(shown.data.error.code, "FLOW_INVALID");
  const replay = await client.call("ui_flow", { action: "replay", project, id, target: "absent-target", wait: 0 });
  assert.equal(replay.data.error.code, "FLOW_INVALID");
  assert.match(replay.data.error.message, /node_id/);
  assert.equal(replay.data.job_id, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), raw);
});
