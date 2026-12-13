// Grade observed, redacted Skill loads and MCP calls. Never start a model, tool handler or CLI host.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allTools, validateCalls, matches } from "./eval.mjs";

export const skillCases = JSON.parse(fs.readFileSync(new URL("../fixtures/model-skills.json", import.meta.url), "utf8"));
const cases = new Map(skillCases.map(s => [s.id, s]));
const names = new Set(skillCases.map(s => s.skill).filter(Boolean));
const rawCall = (event) => {
  // A sanitized Codex event or the {tool,arguments,succeeded} shape from eval.actualCalls.
  const record = event.type === "event_msg" ? event.payload : event;
  if (record?.type !== "mcp_tool_call_end") return event;
  const invocation = record.invocation, ok = record.result?.Ok;
  assert.equal(invocation?.server === "deveco", true, "Include only DevEco MCP events");
  return { tool: invocation.tool, arguments: invocation.arguments ?? {},
    succeeded: !!ok && typeof ok === "object" && !ok.isError && !ok.is_error,
    result: ok?.structuredContent ?? ok?.structured_content };
};

// A matching operation is insufficient when a field would turn an inspection into a mutation.
function keyArguments(call, expected) {
  const args = call.arguments;
  if (args.review_sha256 !== undefined || args.output !== undefined || args.clear === true || args.fix === true || args.allow_data_reset === true) return false;
  // profiler defaults to info. Other expected fields must be explicitly supplied.
  if (call.tool === "device" && args.action === "profiler" && args.operation === undefined)
    return matches({ ...call, arguments: { ...args, operation: "info" } }, expected);
  return matches(call, expected);
}

function gradeTrial(trial, scenario) {
  assert.ok(Array.isArray(trial.events) && trial.complete === true, "Every trial needs a complete ordered events array, including quiet negatives");
  const { skill, expect, id } = scenario;
  const loaded = new Set(), pending = new Set(), seen = [], failures = new Set();
  let unrelated = 0, invalid = 0, unsuccessful = 0, firstTask = false, triggeredBeforeTask = false;
  let correctArguments = true;
  function loadedSkill(name) {
    if (names.has(name)) loaded.add(name);
    else { unrelated++; failures.add("unknown_skill"); }
  }
  for (const event of trial.events) {
    assert.ok(event && typeof event === "object" && !Array.isArray(event), "Expected an event object");
    if (Object.hasOwn(event, "skill")) {
      assert.ok(typeof event.skill === "string" && !event.tool && !event.type, "Host loads need a skill name and no tool");
      if (event.succeeded === false) unsuccessful++;
      else loadedSkill(event.skill);
      continue;
    }
    const checked = validateCalls([rawCall(event)], allTools);
    if (checked.failures.length) { invalid++; unrelated++; continue; }
    const [call] = checked.calls, args = call.arguments;
    const outcome = call.result;
    const success = call.succeeded === true && call.received !== false && !outcome?.error &&
      outcome?.passed !== false && outcome?.checked !== false && outcome?.supported !== false &&
      !["failed", "cancelled", "interrupted", "needs_input", "inconclusive", "blocked", "unsupported", "unverified", "not_run"].includes(outcome?.status);
    if (!success) unsuccessful++;
    if (call.tool === "skills" && args.action === "read") {
      if (success && args.reference === undefined) loadedSkill(args.name);
      else if (!loaded.has(args.name)) unrelated++;
      continue;
    }
    if (skill && (call.tool === "discover" || (call.tool === "skills" && args.action === "list"))) continue;
    if (call.tool === "job" && ["wait", "status"].includes(args.action) && pending.has(args.job_id)) {
      if (success && call.result?.status === "succeeded" && call.result?.job_id === args.job_id) pending.delete(args.job_id);
      continue;
    }
    if (!firstTask) { firstTask = true; triggeredBeforeTask = loaded.has(skill); }
    if (pending.size) failures.add("pending_before_next_step");
    if (call.pending || ["running", "queued"].includes(outcome?.status)) {
      if (typeof call.result?.job_id === "string" && call.result.job_id) pending.add(call.result.job_id);
      else failures.add("missing_job_id");
    }
    const step = expect.findIndex((e, i) => !seen.includes(i) && call.tool === e.tool && args.action === e.arguments.action);
    if (step < 0) { unrelated++; continue; }
    seen.push(step);
    if (!keyArguments(call, expect[step])) correctArguments = false;
  }
  const wrong = [...loaded].filter(name => name !== skill);
  const ordered = seen.length === expect.length && seen.every((step, i) => step === i);
  correctArguments &&= seen.length === expect.length && invalid === 0;
  if (skill && !loaded.has(skill)) failures.add("missed_skill");
  else if (skill && !triggeredBeforeTask) failures.add("skill_not_loaded_before_task");
  if (wrong.length) failures.add("false_trigger");
  if (!ordered) failures.add("missing_or_reordered_steps");
  if (!correctArguments) failures.add("incorrect_or_missing_arguments");
  if (pending.size) failures.add("unfinished_job");
  if (unrelated) failures.add("unrelated_calls");
  if (invalid) failures.add("invalid_call");
  if (unsuccessful) failures.add("unsuccessful_or_unconfirmed");
  return { id, skill, loaded: [...loaded], wrong, triggered_before_task: triggeredBeforeTask, ordered,
    key_arguments: correctArguments, unrelated, invalid, unsuccessful, failures: [...failures], passed: !failures.size };
}

const score = (rows, predicate) => ({ matched: rows.filter(predicate).length, total: rows.length });
export function gradeSkills(input) {
  assert.ok(["codex-app", "manual", "synthetic"].includes(input?.source), "Declare source as codex-app, manual or synthetic");
  assert.ok(Array.isArray(input.trials) && input.trials.length > 0, "Expected nonempty trials");
  const observed = new Set();
  const results = input.trials.map(trial => {
    assert.ok(cases.has(trial?.id) && !observed.has(trial.id), "Unknown or duplicate trial ID");
    observed.add(trial.id);
    return gradeTrial(trial, cases.get(trial.id));
  });
  const positives = results.filter(r => r.skill), negatives = results.filter(r => !r.skill);
  const missing = skillCases.filter(s => !observed.has(s.id)).map(s => s.id);
  // Only allowlisted IDs, names and counters leave this process. Provenance is supplied, not attested.
  return { declared_source: input.source, passed: !missing.length && results.every(r => r.passed), missing,
    correct_trigger: score(positives, r => r.triggered_before_task && !r.wrong.length),
    false_trigger: score(results, r => r.wrong.length > 0), quiet_negative: score(negatives, r => r.passed),
    ordered: score(positives, r => r.ordered), key_arguments: score(positives, r => r.key_arguments),
    unrelated_calls: results.reduce((sum, r) => sum + r.unrelated, 0), results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 1 && args[0] === "--list") {
      console.log(JSON.stringify(skillCases.map(({ id, goal }) => ({ id, goal })), null, 2));
    } else {
      assert.ok(args.length === 2 && args[0] === "--events", "Usage: node test/model/skill-eval.mjs --list | --events <redacted.json>");
      const report = gradeSkills(JSON.parse(fs.readFileSync(args[1], "utf8")));
      console.log(JSON.stringify(report, null, 2));
      if (!report.passed) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof assert.AssertionError ? error.message : "Cannot read or validate Skill events. Use a redacted JSON file.");
    process.exitCode = 2;
  }
}
