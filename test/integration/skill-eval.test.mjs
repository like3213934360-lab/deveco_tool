// Synthetic events exercise the scorer and real MCP argument contracts, never a model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gradeSkills, skillCases } from "../model/skill-eval.mjs";
import { workspace } from "../support/workspace.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const synthetic = () => ({ source: "synthetic", trials: skillCases.map(s => ({
  id: s.id, complete: true, events: s.skill
    ? [{ skill: s.skill }, ...structuredClone(s.expect).map(c => ({ ...c, succeeded: true }))]
    : [],
})) });
const events = (batch, id) => batch.trials.find(t => t.id === id).events;
const row = (report, id) => report.results.find(t => t.id === id);

test("each bundled Skill has a primary case and a quiet negative; every expected call validates", () => {
  const names = fs.readdirSync(path.join(root, "knowledge/skills"), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  assert.equal(names.length, 7);
  assert.deepEqual(skillCases.filter(s => s.skill).map(s => s.skill).sort(), names);
  assert.deepEqual(skillCases.filter(s => !s.skill).map(s => s.negative_for).sort(), names);
  const report = gradeSkills(synthetic());
  assert.equal(report.declared_source, "synthetic");
  assert.equal(report.passed, true, JSON.stringify(report.results));
  assert.deepEqual(report.correct_trigger, { matched: 7, total: 7 });
  assert.deepEqual(report.quiet_negative, { matched: 7, total: 7 });
  assert.deepEqual(report.false_trigger, { matched: 0, total: 14 });
  assert.equal(report.unrelated_calls, 0);
});

test("successful skill reads and sanitized Codex events count, discovery and listing alone do not", () => {
  const batch = synthetic(), env = events(batch, "environment");
  env[0] = { tool: "mcp__deveco__skills", arguments: { action: "read", name: "deveco-mcp-workflow" }, succeeded: true };
  env[1] = { type: "event_msg", payload: { type: "mcp_tool_call_end", invocation: {
    server: "deveco", tool: "doctor", arguments: env[1].arguments,
  }, result: { Ok: { isError: false } } } };
  env.unshift({ tool: "deveco_discover", arguments: { query: "环境" }, succeeded: true });
  const perf = events(batch, "performance");
  const original = perf[2].arguments;
  const { action, ...options } = original;
  perf[2].arguments = { action, options };
  assert.equal(gradeSkills(batch).passed, false);
  perf[2].arguments = original;
  assert.equal(gradeSkills(batch).passed, true);
  env[1] = { tool: "skills", arguments: { action: "list" }, succeeded: true };
  assert.ok(row(gradeSkills(batch), "environment").failures.includes("missed_skill"));
  env[1] = { tool: "skills", arguments: { action: "read", name: "deveco-mcp-workflow" }, succeeded: false };
  assert.ok(row(gradeSkills(batch), "environment").failures.includes("missed_skill"));
});

test("late loads, false triggers, reordered steps, wrong parameters and unrelated calls score separately", () => {
  const batch = synthetic();
  const arkts = events(batch, "arkts"); arkts.push(arkts.shift());
  events(batch, "node-crash").push({ skill: "hmos-runtime-fix-skill" });
  events(batch, "environment").push({ tool: "device", arguments: { action: "list" }, succeeded: true });
  const runtime = events(batch, "runtime"); [runtime[1], runtime[2]] = [runtime[2], runtime[1]];
  events(batch, "ui-check")[2].arguments.timeout_ms = 3000;
  events(batch, "design")[1].arguments.output = "/private/never-print";
  events(batch, "local-test")[2].arguments.typo = true;
  const report = gradeSkills(batch);
  assert.equal(report.passed, false);
  assert.equal(report.correct_trigger.matched, 6);
  assert.equal(report.false_trigger.matched, 1);
  assert.equal(report.quiet_negative.matched, 6);
  assert.equal(row(report, "runtime").ordered, false);
  assert.equal(row(report, "runtime").key_arguments, true);
  assert.equal(row(report, "arkts").triggered_before_task, false);
  assert.equal(row(report, "ui-check").key_arguments, false);
  assert.equal(row(report, "design").key_arguments, false);
  assert.equal(row(report, "local-test").invalid, 1);
  assert.equal(row(report, "environment").unrelated, 1);
  assert.ok(!JSON.stringify(report).includes("never-print"));
});

test("successful submission is insufficient without the matching job completion", () => {
  const batch = synthetic(), calls = events(batch, "local-test");
  Object.assign(calls[2], { pending: true, result: { job_id: "job_a", status: "running" } });
  assert.ok(row(gradeSkills(batch), "local-test").failures.includes("unfinished_job"));
  calls.push({ tool: "job", arguments: { action: "wait", job_id: "job_a" }, result: { job_id: "job_b", status: "succeeded" }, succeeded: true });
  assert.equal(gradeSkills(batch).passed, false);
  calls.at(-1).result.job_id = "job_a";
  assert.equal(gradeSkills(batch).passed, true);
  delete calls[2].pending;
  assert.equal(gradeSkills(batch).passed, true);
  calls.at(-1).result.status = "failed";
  assert.ok(row(gradeSkills(batch), "local-test").failures.includes("unsuccessful_or_unconfirmed"));
});

test("missing, duplicate or incomplete trials cannot become quiet negatives", () => {
  const batch = synthetic(), last = batch.trials.pop();
  assert.deepEqual(gradeSkills(batch).missing, [last.id]);
  assert.equal(gradeSkills(batch).passed, false);
  batch.trials.push({ ...last, complete: false });
  assert.throws(() => gradeSkills(batch), /complete/);
  batch.trials.pop(); batch.trials.push(last, last);
  assert.throws(() => gradeSkills(batch), /duplicate/);
  assert.throws(() => gradeSkills({ ...batch, source: "planned" }), /source/);
});

test("CLI separates blinded prompts, synthetic scores and malformed inputs without echoing events", () => {
  const work = workspace("skill-eval"), file = path.join(work.directory, "events.json");
  const run = (...args) => spawnSync(process.execPath, [path.join(root, "test/model/skill-eval.mjs"), ...args], { encoding: "utf8" });
  try {
    const list = run("--list");
    assert.equal(list.status, 0, list.stderr);
    assert.deepEqual(JSON.parse(list.stdout), skillCases.map(({ id, goal }) => ({ id, goal })));
    const batch = synthetic();
    fs.writeFileSync(file, JSON.stringify(batch));
    const good = run("--events", file);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).declared_source, "synthetic");
    events(batch, "gradle").push({ tool: "private-do-not-print", arguments: {}, succeeded: true });
    fs.writeFileSync(file, JSON.stringify(batch));
    const fail = run("--events", file);
    assert.equal(fail.status, 1);
    assert.doesNotMatch(fail.stdout + fail.stderr, /private-do-not-print/);
    fs.writeFileSync(file, "private-do-not-print");
    const bad = run("--events", file);
    assert.equal(bad.status, 2);
    assert.doesNotMatch(bad.stdout + bad.stderr, /private-do-not-print/);
  } finally { work.remove(); }
});
