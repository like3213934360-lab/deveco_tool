import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { connect, waitJob } from "../support/mcp.mjs";
import { workspace } from "../support/workspace.mjs";

// Many optional previews of the same affected page have a large impact index even
// when the Previewer is unavailable. The explicit command is the only required check.
test("verification keeps its verdict and evidence through MCP and CLI result limits", async t => {
  const { directory, remove } = workspace("verify-results");
  let client;
  t.after(async () => { try { await client?.close(); } finally { remove(); } });
  const project = path.join(directory, "p"), config = path.join(directory, "config.json");
  const clt = path.join(directory, "clt"), env = { DEVECO_STATE_DIR: path.join(directory, "state"),
    DEVECO_COORDINATION_DIR: path.join(directory, "coordination"), DEVECO_CONFIG: config };
  fs.mkdirSync(clt);
  fs.writeFileSync(config, JSON.stringify({ clt }));
  const prefix = "entry/src/main/ets/" + "组件".repeat(24) + "/";
  const shared = prefix + "共享".repeat(20) + ".ets", page = prefix + "页面".repeat(20) + ".ets";
  const write = (name, value) => {
    const file = path.join(project, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  write("AppScope/app.json5", { app: { bundleName: "com.devecomcp.verify" } });
  write("build-profile.json5", { app: { products: [{ name: "default" }] }, modules: [{ name: "entry", srcPath: "entry" }] });
  write("entry/src/main/module.json5", { module: { name: "entry", type: "entry", deviceTypes: ["phone"] } });
  write(shared, "export const value = 1;");
  write(page, 'import { value } from "./' + path.basename(shared, ".ets") + '";');
  const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
  git("init", "-q"); git("add", ".");
  const base = git("write-tree");
  write(shared, "export const value = 2;");
  client = connect(env);
  await client.initialize();
  const call = async (tool, args) => {
    const response = await client.call(tool, args);
    assert.equal(response.isError, false, JSON.stringify(response.data));
    return response.data;
  };
  const plan = path.join(directory, "plan.json");
  const checks = [{ id: "required", type: "command", affects: [shared], command: { file: process.execPath, args: ["-e", 'console.log(JSON.stringify({verdict:"passed"}))'] } },
    ...Array.from({ length: 98 }, (_, i) => ({ id: "preview-case-".repeat(4) + i, type: "preview", affects: [page], required: false, options: { page: "pages/Index" } }))];
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks }));
  const output = path.join(directory, "mcp");
  const value = await waitJob(call, await call("project", { action: "verify", project, plan, output, changed_only: true, base, allow_commands: true, wait: 0 }));
  assert.equal(value.status, "succeeded", JSON.stringify(value.error));
  const status = await call("job", { action: "status", job_id: value.job_id });
  assert.deepEqual(status.result, value.result);
  const full = await call("job", { action: "read", artifact_id: value.result.result_artifact });
  assert.ok(Buffer.byteLength(full.content) > 64 * 1024);
  const complete = JSON.parse(full.content);
  assert.equal(complete.impact.length, 98);
  assert.equal(complete.verdict, "passed");
  assert.equal(complete.report_artifact, value.result.report_artifact);
  const cliOut = path.join(directory, "cli");
  const cli = spawnSync(process.execPath, ["bin/deveco-mcp.mjs", "verify", "--project", project, "--plan", plan, "--out", cliOut,
    "--changed-only", "--base", base, "--allow-commands"], { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000 });
  assert.equal(cli.status, 0, cli.stderr);
  for (const [result, dir] of [[value.result, output], [JSON.parse(cli.stdout).result, cliOut]]) {
    assert.ok(result.result_artifact && result.report_artifact);
    assert.equal(result.verdict, "passed");
    assert.equal(result.scope, "changed-only");
    assert.equal(result.evidence.directory, dir);
    assert.ok(fs.existsSync(result.evidence.manifest));
    const report = JSON.parse(fs.readFileSync(path.join(dir, "report.json"), "utf8"));
    assert.equal(report.verdict, result.verdict);
    assert.equal(report.scope, result.scope);
  }
});
