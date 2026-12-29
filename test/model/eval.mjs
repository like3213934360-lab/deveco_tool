// Real installed hosts and their configured models. No synthetic tool responses or provider fallback.
// Discovery evaluates proposed calls, not execution. Live trials retain the actual host/tool transcript.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";
import { connect } from "../support/mcp.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// Reuse the dispatcher's validation only. A model plan must never invoke a handler.
async function loadContracts() {
  const work = workspace("model-contracts");
  try {
    return await importFixture(path.join(work.directory, "contracts.mjs"), {
      stdin: { resolveDir: root, contents: [
        'export { checkArguments } from "./src/server.ts";',
        'export { ToolError } from "./src/core/errors.ts";',
        'export { isRecord } from "./src/mcp.ts";',
        'export { requestView } from "./src/tools/contracts.ts";',
        'export { validatePreview } from "./src/domains/preview-input.ts";',
        'export { validateBatchSteps } from "./src/domains/uibatch.ts";',
        'export { allTools } from "./src/tools/index.ts";',
      ].join("\n") },
    });
  } finally { work.remove(); }
}
const { allTools, checkArguments, requestView, validatePreview, validateBatchSteps, ToolError, isRecord } = await loadContracts();
const definitions = new Map(allTools.map(t => [t.name, t]));

// Keep blind goals out of the batch containing guided examples of the same actions.
const fixtures = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/model-scenarios.json"), "utf8"));
export const routeCases = fixtures.filter(s => s.evidence);
export const scenarios = fixtures.filter(s => !s.evidence);
export const actionScenarios = [...scenarios, ...JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/model-actions.json"), "utf8"))];
const matches = (actual, expected) => Array.isArray(expected)
  ? Array.isArray(actual) && actual.length === expected.length && expected.every((v, i) => matches(actual[i], v))
  : expected !== null && typeof expected === "object"
  ? actual !== null && typeof actual === "object" && Object.entries(expected).every(([k, v]) => matches(actual[k], v))
  : actual === expected;
// Host/provider-qualified names are presentation aliases, not alternate tools or fuzzy matches.
const toolName = (name) => name.replace(/^(?:mcp__deveco__|(?:default\.)?deveco_)/, "");
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const readEvents = (file) => fs.readFileSync(file, "utf8").split("\n").filter((s) => s.startsWith("{")).map((s) => JSON.parse(s));
const canonical = (v) => Array.isArray(v) ? v.map(canonical) : v && typeof v === "object"
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
export const callSet = (calls) => calls.map((c) => JSON.stringify(canonical([toolName(c.tool), c.arguments]))).sort();
// A checklist remains open after preview. Its running status is not a queued job.
const pending = call => call.pending === true || call.result?.status === "queued" ||
  call.result?.status === "running" && (!!call.result.job_id || !call.result.test_id);
const failed = result => result?.error || result?.observation_error || result?.recording_error ||
  result?.action_sent === null || result?.progress?.stage === "sent_unconfirmed" || result?.progress?.permission === "sent_unconfirmed" ||
  result?.passed === true && Array.isArray(result.steps) && result.steps.some(step => step?.ok === false) ||
  result?.passed !== undefined && result.passed !== true || result?.checked === false || result?.supported === false ||
  ["failed", "cancelled", "interrupted", "needs_input", "inconclusive", "blocked", "unsupported", "unverified", "not_run"].includes(result?.status);

// A ui_frame job observes an already completed input. Other act jobs execute the input themselves.
export const actionReceipt = call => call.inputReceipt?.result ??
  (call.result?.job_id && call.result.kind !== "ui_frame" ? call.result.result : call.result);

export function successful(call) {
  if (call.succeeded !== true || call.received === false || call.protocol_error || failed(call.result) ||
    call.result?.job_id && failed(call.result.result)) return false;
  const args = call.arguments;
  if (args?.action !== "act" || typeof call.tool !== "string" || toolName(call.tool) !== "ui") return true;
  const receipt = actionReceipt(call);
  if (!isRecord(receipt)) return !receipt && pending(call);
  const requested = Array.isArray(args.steps) ? args.steps : [args];
  const { action_sent, progress, steps } = receipt;
  if (call.inputReceipt && failed(receipt) || receipt.assert?.passed === false || receipt.stopped_at !== undefined || receipt.failed_step !== undefined ||
    progress !== undefined && progress?.completed !== requested.length) return false;
  if (steps !== undefined && (!Array.isArray(steps) || steps.length !== requested.length ||
    !steps.every((step, i) => step?.ok === true && (step.i === undefined || step.i === i) &&
      (step.op === undefined || step.op === requested[i]?.op)))) return false;
  // Older replies omit action_sent. An explicit false must agree with every operation,
  // while progress.stage describes only the last step, which can itself be a wait.
  const noInput = (step, i) => {
    const motion = steps?.[i]?.motion ?? (requested.length === 1 ? receipt.motion : undefined);
    return step?.op === "wait" || step?.op === "scroll_find" && motion?.gestures === 0;
  };
  if (action_sent !== undefined && action_sent !== true && !(action_sent === false && requested.every(noInput))) return false;
  return progress?.stage !== "not_sent" || noInput(requested.at(-1), requested.length - 1);
}
const polling = call => call.tool === "job" && ["status", "wait"].includes(call.arguments?.action);

// A response belongs to its preceding request, never to a future submission or another tool sharing an ID.
export function resolveJobs(calls) {
  const operations = [], submitted = new Map(), failures = new Set();
  let failedWaits = 0;
  for (const [index, call] of calls.entries()) {
    const id = call.result?.job_id, args = call.arguments;
    const poll = polling(call), initial = poll && submitted.get(args.job_id);
    if (initial) {
      // A requested detail read is distinct from waiting again on a completed job.
      const detail = !pending(initial) && args.action === "status" && args.detail === true;
      if (id !== args.job_id || initial.result.kind && call.result?.kind && initial.result.kind !== call.result.kind)
        failures.add("job_mismatch");
      else if (!pending(initial) && !detail) failures.add("unmatched_wait");
      else if (!successful(call)) { failures.add("unsuccessful_wait"); failedWaits++; }
      else if (call.result.status === "succeeded" && !pending(call)) {
        if (detail) {
          operations.push({ ...call, startedAt: index, completedAt: index });
          continue;
        }
        // Smart act completed before its separate observation was queued. Only
        // the first reply can prove the input and carry its checkpoint images.
        if (initial.tool === "ui" && initial.arguments?.action === "act" && (initial.result.kind ?? call.result.kind) === "ui_frame") {
          if (!initial.result.session_id || initial.result.session_id !== (call.result.session_id ?? call.result.result?.session_id)) {
            failures.add("job_mismatch");
            continue;
          }
          initial.inputReceipt = { result: initial.result, image_count: initial.image_count };
        }
        initial.succeeded = successful(initial);
        initial.result = call.result;
        initial.image_count = call.image_count;
        initial.pending = false;
        initial.completedAt = index;
      } else if (detail || !pending(call)) failures.add("unconfirmed_wait");
      continue;
    }
    const op = { ...call, inputReceipt: undefined, startedAt: index, completedAt: index };
    operations.push(op);
    if (poll) {
      if (id !== args.job_id) failures.add("unmatched_wait");
    } else if (pending(op) || id && op.result.status === "succeeded") {
      if (typeof id !== "string" || !id) failures.add("missing_job_id");
      else if (submitted.has(id)) failures.add("repeated_submission");
      else submitted.set(id, op);
    }
  }
  const unfinished = operations.filter(pending).map(op => op.result?.job_id);
  if (unfinished.length) failures.add("unfinished_job");
  return { operations, unfinished, failedWaits, failures: [...failures] };
}
export const unfinishedJobs = calls => resolveJobs(calls).unfinished;

function validateCalls(raw, tools) {
  const calls = [], failures = [];
  const advertised = new Set(tools.map(t => t.name));
  for (const call of raw) {
    const name = typeof call?.tool === "string" ? toolName(call.tool) : undefined;
    const definition = advertised.has(name) && definitions.get(name);
    if (!definition) { failures.push({ invalid_call: call, issues: "unknown tool" }); continue; }
    try {
      const rawArgs = call.arguments === undefined ? {} : call.arguments;
      if (!isRecord(rawArgs)) throw new ToolError("INVALID_INPUT", "Tool arguments must be an object");
      const { args } = checkArguments(definition, requestView(name, rawArgs).args);
      const parsed = definition.schema.safeParse(args);
      if (!parsed.success) { failures.push({ invalid_call: call, issues: parsed.error.issues }); continue; }
      if (name === "project" && args.action === "preview") {
        const { action, wait, request_key, ...options } = parsed.data;
        validatePreview(options);
      }
      if (name === "ui" && args.action === "act") {
        const input = parsed.data;
        if (!!input.steps === !!input.op) throw new ToolError("INVALID_INPUT", "Pass op or steps");
        validateBatchSteps(input.steps ?? [{ ...input, ...(input.ref && { x: 0, y: 0 }) }]);
      }
      // Match only supplied keys, so a default cannot satisfy a required explicit field.
      calls.push({ ...call, tool: name, arguments: args });
    } catch (error) {
      if (!(error instanceof ToolError) || error.code !== "INVALID_INPUT") throw error;
      const fields = error.details?.not_used ?? error.details?.unknown ?? [error.details?.field];
      failures.push({ invalid_call: call, issues: fields.map(field => ({ path: field ? [field] : [], message: error.message })) });
    }
  }
  return { calls, failures };
}

function compare(s, checked, notes) {
  const { calls } = checked, failures = [...checked.failures];
  for (const expected of s.expect) if (!calls.some((c) => matches(c, expected))) failures.push({ missing: expected });
  if (s.one_of && !s.one_of.some((expected) => calls.some((c) => matches(c, expected)))) failures.push({ missing_one_of: s.one_of });
  for (const forbidden of s.forbid ?? []) if (calls.some((c) => matches(c, forbidden))) failures.push({ forbidden });
  for (const field of s.forbid_fields ?? []) if (calls.some((c) => c.arguments[field] !== undefined)) failures.push({ forbidden_field: field });
  for (const text of s.notes_include ?? []) if (!notes?.includes(text)) failures.push({ missing_note: text });
  for (const field of s.require_fields ?? []) if (!calls.some((c) => c.tool === s.expect[0].tool && c.arguments[field] !== undefined)) failures.push({ missing_field: field });
  return { id: s.id, passed: failures.length === 0, failures };
}

export function grade(plans, tools, cases = scenarios) {
  assert.ok(Array.isArray(plans), "model response must be a JSON array");
  assert.equal(new Set(plans.map((p) => p.id)).size, plans.length, "duplicate scenario ids");
  assert.deepEqual(plans.map((p) => p.id).sort(), cases.map((s) => s.id).sort(), "scenario set must match");
  return cases.map((s) => {
    const plan = plans.find((p) => p.id === s.id);
    assert.ok(Array.isArray(plan.calls), s.id + ": calls must be an array");
    return compare(s, validateCalls(plan.calls, tools), plan.notes);
  });
}

// Codex may wrap the complete MCP reply in a text item. Count an image once even
// when a host also exposes the unwrapped blocks. Never salvage truncated JSON.
export function decodeReply(reply, depth = 0) {
  if (!isRecord(reply) || depth > 3) return { succeeded: false };
  const content = reply.content ?? [];
  if (!Array.isArray(content)) return { succeeded: false };
  let result = reply.structuredContent ?? reply.structured_content;
  let image_count = content.filter(c => c?.type === "image").length;
  let protocolError = !!(reply.isError || reply.is_error || reply.error), succeeded = !protocolError;
  const text = content.find(c => c?.type === "text")?.text;
  if (typeof text === "string") {
    let value;
    try { value = JSON.parse(text); }
    catch {
      if (!result || /^\s*[\[{]/.test(text) || /(?:chars|tokens) truncated/.test(text)) return { succeeded: false };
    }
    if (Array.isArray(value?.content) && value.content.some(c => ["text", "image"].includes(c?.type))) {
      const nested = decodeReply(value, depth + 1);
      if (nested.protocol_error || image_count && nested.image_count && nested.image_count !== image_count) protocolError = true;
      if (!nested.succeeded || protocolError) succeeded = false;
      image_count ||= nested.image_count ?? 0;
      result ??= nested.result;
    } else result ??= value;
  }
  const call = { result, image_count, succeeded, ...(protocolError && { protocol_error: true }) };
  return { ...call, succeeded: successful(call), pending: pending(call) };
}

/** Transport evidence is separate from both model prose and host UI events. */
export function actualCalls(trace) {
  const calls = [], waiting = new Map();
  for (const { direction, message } of trace) {
    const { id, params } = message;
    if (direction === "request" && message.method === "tools/call") {
      const call = { tool: params.name, arguments: params.arguments ?? {}, received: false, succeeded: false };
      calls.push(call);
      if (waiting.has(id)) waiting.delete(id); // Ambiguous concurrent IDs cannot prove either result.
      else waiting.set(id, call);
    } else if (direction === "response" && waiting.has(id)) {
      const call = waiting.get(id);
      waiting.delete(id);
      Object.assign(call, decodeReply(message.result), { received: true });
      if (message.error || call.result == null && !call.image_count || !successful(call)) call.succeeded = false;
    }
  }
  return calls;
}

/** Bound the owned host lifetime even when it ignores graceful termination. */
export function waitHostExit(child, timeoutMs = 600000, graceMs = 1000) {
  return new Promise((resolve, reject) => {
    let timedOut = false, done = false, hard, deadline;
    const stop = (signal) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", timeout: 2000 });
        else process.kill(-child.pid, signal);
      } catch (error) { if (error.code !== "ESRCH" && child.exitCode === null) child.kill("SIGKILL"); }
    };
    const finish = (error, code) => {
      if (done) return; done = true;
      clearTimeout(timer); clearTimeout(hard); clearTimeout(deadline);
      stop("SIGKILL");
      if (error) reject(error); else resolve({ exitCode: code, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true; stop("SIGTERM");
      hard = setTimeout(() => { stop("SIGKILL"); deadline = setTimeout(() => finish(new Error("Host did not exit after SIGKILL")), graceMs); }, graceMs);
    }, timeoutMs);
    child.once("error", error => finish(error));
    child.stdin?.on("error", error => finish(error));
    child.once("exit", code => finish(undefined, code));
  });
}

export function gradeLive(calls, tools, cases) {
  const checked = validateCalls(calls, tools);
  const input = ({ result, ...call }) => call;
  const jobs = resolveJobs(checked.calls);
  // A requested wait must succeed itself. When the job ID is only learned
  // at runtime, bind the poll to the preceding expected submission.
  const succeeded = (expected, submission) => {
    const poll = polling(expected);
    const bind = poll && expected.arguments.job_id === undefined && submission;
    return (poll ? checked.calls : jobs.operations).find((c, i) =>
      (!bind || i > submission.startedAt && c.arguments.job_id === submission.result?.job_id) &&
      successful(c) && !pending(c) && matches(c, input(expected)) && (expected.result === undefined ||
        matches(c.inputReceipt ? { ...c.inputReceipt.result, ...c.result } : c.result, expected.result)));
  };
  const results = cases.map(s => compare({ ...s, expect: s.expect.map(input), one_of: s.one_of?.map(input) }, checked, ""));
  for (const result of results) {
    const s = cases.find((s) => s.id === result.id);
    for (const reason of jobs.failures) result.failures.push({ job: reason });
    let submission;
    for (const expected of s.expect) {
      const matched = succeeded(expected, submission);
      if (!matched) result.failures.push({ missing_successful_call: expected });
      if (!polling(expected)) submission = matched;
    }
    if (s.one_of && !s.one_of.some(e => succeeded(e, submission))) result.failures.push({ missing_successful_alternative: s.one_of });
    result.passed = result.failures.length === 0;
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = {};
  assert.ok(args.length % 2 === 0, "Usage: node test/model/eval.mjs --host opencode --suite discovery|live --out <new directory> [--model provider/id] [--cases file.json] [--entry cli.js] [--project path]");
  for (let i = 0; i < args.length; i += 2) {
    assert.ok(["--host", "--suite", "--out", "--entry", "--project", "--model", "--cases", "--capture-provider"].includes(args[i]), `Unknown option ${args[i]}`);
    options[args[i].slice(2)] = args[i + 1];
  }
  const { host, suite } = options;
  assert.ok(host === "opencode" && ["discovery", "live"].includes(suite) && options.out);
  assert.ok(!options.model || host === "opencode", "Explicit model selection is supported for OpenCode trials");
  assert.ok(!options["capture-provider"] || host === "opencode" && options["capture-provider"] === "true", "Provider observation requires OpenCode and --capture-provider true");
  const out = path.resolve(options.out);
  assert.ok(!fs.existsSync(out), "Use a new output directory; never overwrite a failed trial");
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "dist/current.json"), "utf8"));
  const entry = options.entry ? path.resolve(options.entry) : path.join(root, "dist", manifest.entry);
  const client = connect({}, entry);
  let metadata;
  try {
    const init = await client.initialize(), list = await client.request("tools/list");
    assert.ok(init.result && list.result, "MCP metadata unavailable");
    metadata = { ...init.result, tools: list.result.tools };
  } finally { await client.close(); }
  fs.writeFileSync(path.join(out, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");
  const cases = options.cases === "all" ? actionScenarios : options.cases ? JSON.parse(fs.readFileSync(path.resolve(options.cases), "utf8")) : scenarios;
  const prompt = suite === "discovery"
    ? "这是工具发现与参数理解验收。仅依据当前可见的 MCP 工具说明，为下面每项独立需求给出拟调用方案，不实际执行这些操作。可以搜索/加载工具定义；不要读取仓库、文件、Skill、历史会话或网络文档，也不要调用终端。每项给出必要的工具调用与完整参数，不猜造工具名。仅返回 JSON 数组，每项为 {id,calls:[{tool,arguments}],notes}。示例路径和设备均为规划数据，不要访问。\n" + JSON.stringify(cases.map(({ id, goal }) => ({ id, goal })))
    : "这是真实调用验收。请通过现有 MCP 实际完成以下需求；按返回值继续等待任务、读取产物和验证结果。仅可调用 deveco MCP 工具，不调用宿主任务清单、终端、文件、Skill 或其他工具；不修改需求、模型、SDK 或宿主配置。失败如实报告，不将拟调用方案或 running 状态称为完成。\n" + (options.cases
      ? JSON.stringify(cases.map(({ id, goal }) => ({ id, goal })))
      : `只读核实环境、连接设备、工程 ${options.project} 的 SDK/模块，并检索和读取 ArkUI @Local 官方说明。报告服务器版本/构建 ID 和来源，不构建、部署、登录或改变设备状态。`);
  if (suite === "live" && !options.cases) assert.ok(options.project && path.isAbsolute(options.project), "live requires --cases or --project");
  fs.writeFileSync(path.join(out, "prompt.txt"), prompt);
  const casesFile = path.join(out, "cases.json");
  fs.writeFileSync(casesFile, JSON.stringify(cases, null, 2) + "\n", { mode: 0o600 });
  const server = { command: process.execPath, args: [path.join(root, "test/model/proxy.mjs"), entry, path.join(out, "transport.jsonl"), casesFile] };
  const env = { ...process.env };
  const argv = ["run", "--format", "json", ...(options.model ? ["--model", options.model] : []), prompt];
  if (host === "opencode") {
    if (options["capture-provider"]) env.DEVECO_MODEL_CAPTURE = out;
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: { deveco: { type: "local", command: [server.command, ...server.args], enabled: true } },
      ...(options["capture-provider"] ? { plugin: [pathToFileURL(path.join(root, "test/model/capture.mjs")).href] } : {}) });
  }
  const version = execFileSync(host, ["--version"], { encoding: "utf8" }).trim();
  const started = Date.now(), stdout = fs.openSync(path.join(out, "events.jsonl"), "w"), stderr = fs.openSync(path.join(out, "stderr.txt"), "w");
  const child = spawn(host, argv, { cwd: root, env, stdio: ["pipe", stdout, stderr], detached: process.platform !== "win32" });
  let exitCode, timedOut;
  try {
    const exited = waitHostExit(child);
    child.stdin.end();
    ({exitCode, timedOut} = await exited);
  } finally { fs.closeSync(stdout); fs.closeSync(stderr); }
  const events = readEvents(path.join(out, "events.jsonl"));
  const report = { host, version, suite, requested_model: options.model, server_version: metadata.serverInfo.version, entry,
    metadata_sha256: hash(JSON.stringify(metadata)), prompt_sha256: hash(prompt), scenarios_sha256: hash(JSON.stringify(cases)),
    exit_code: exitCode, timed_out: timedOut, elapsed_ms: Date.now() - started };
  try {
    const traceFile = path.join(out, "transport.jsonl");
    const trace = fs.existsSync(traceFile) ? readEvents(traceFile) : [];
    report.calls = actualCalls(trace); // Retain partial execution even when the host/provider fails.
    report.blocked_calls = trace.filter((e) => e.direction === "blocked").map((e) => e.message.params);
    assert.equal(report.blocked_calls.length, 0, "model attempted a forbidden operation; request was not forwarded");
    assert.equal(exitCode, 0, "host process failed"); assert.equal(timedOut, false, "host deadline exceeded");
    assert.ok(!events.some((e) => e.type === "error"), "host/provider reported an error; inspect events.jsonl");
    const listed = trace.find((e) => e.direction === "response" && e.message.result?.tools)?.message.result.tools;
    assert.deepEqual(listed, metadata.tools, "host must load the pinned tool metadata");
    if (host === "opencode") {
      const session = events.find((e) => e.sessionID)?.sessionID;
      assert.ok(session, "missing OpenCode session id");
      // OpenCode can exit before a piped stdout flushes a large export. A regular file descriptor
      // preserves its complete output; no truncation repair or guessed model identity is accepted.
      const sessionFile = path.join(out, "session.json"), fd = fs.openSync(sessionFile, "wx", 0o600);
      try { execFileSync(host, ["export", session], { stdio: ["ignore", fd, "pipe"] }); }
      finally { fs.closeSync(fd); }
      const messages = JSON.parse(fs.readFileSync(sessionFile, "utf8")).messages.filter((m) => m.info.role === "assistant");
      report.models = [...new Set(messages.map((m) => `${m.info.providerID}/${m.info.modelID}`))];
      assert.equal(report.models.length, 1, "missing or changed model identity");
      if (options.model) assert.equal(report.models[0], options.model, "host model differs from requested model");
      const hostCalls = events.filter((e) => e.type === "tool_use").map((e) => e.part);
      report.host_tools = hostCalls.map((c) => c.tool);
      if (suite === "discovery") assert.equal(hostCalls.length, 0, "discovery executed tools or read external context");
      else {
        assert.ok(hostCalls.every((c) => c.tool.startsWith("deveco_")), "live trial used tools outside the MCP");
        assert.deepEqual(callSet(hostCalls.map((c) => ({ tool: c.tool, arguments: c.state.input }))), callSet(report.calls), "host and server calls differ");
      }
    }
    const answer = events.filter((e) => e.type === "text").map((e) => e.part.text).join("\n");
    assert.ok(answer, "host returned no model answer");
    fs.writeFileSync(path.join(out, "answer.txt"), answer);
    if (suite === "discovery") {
      assert.equal(report.calls.length, 0, "planning must not execute MCP calls");
      report.cases = grade(JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/g, "")), metadata.tools, cases);
      report.passed = report.cases.every((c) => c.passed);
    } else if (options.cases) {
      report.cases = gradeLive(report.calls, metadata.tools, cases);
      report.unfinished_jobs = unfinishedJobs(report.calls);
      report.passed = report.cases.every((c) => c.passed) && report.calls.every((c) => c.succeeded) && report.unfinished_jobs.length === 0;
    } else report.passed = null; // Unspecified result assertions still require manual review.
  } catch (error) { report.passed = false; report.error = error.message; }
  report.evidence = Object.fromEntries(fs.readdirSync(out).filter((f) => f !== "report.json").map((f) => [f, hash(fs.readFileSync(path.join(out, f)))]));
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ host, suite, models: report.models, passed: report.passed, cases: report.cases?.filter((c) => c.passed).length,
    total: report.cases?.length, calls: report.calls?.length, error: report.error, out }));
  if (report.passed === false) process.exitCode = 1;
}

export { allTools, validateCalls, matches };
