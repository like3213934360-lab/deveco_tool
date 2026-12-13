import { temporaryDirectory } from "../test/support/workspace.mjs";
// Measure handshake latency, tools/list, idle CPU and RSS of the MCP server.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { connect } from "../test/support/mcp.mjs";
import { promptMetrics } from "../test/support/prompts.mjs";

const { values: { project, file } } = parseArgs({ options: { project: { type: "string" }, file: { type: "string" } } });
if (!!project !== !!file || project && !path.isAbsolute(project)) throw new Error("Pass --project <absolute project> and --file <ArkTS file> together");
const cpuSeconds = (s) => s.split(":").reduce((total, part) => total * 60 + Number(part), 0);
function processTree(root) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,rss=,time="], { encoding: "utf8" }).trim().split("\n").map((line) => {
    const [pid, parent, rss, time] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), rss: Number(rss), time };
  });
  const selected = rows.filter(({ pid }) => pid === root);
  if (!selected.length) throw new Error("Benchmarked MCP exited before process sampling");
  for (const row of selected) selected.push(...rows.filter(({ parent }) => parent === row.pid));
  return selected;
}

const state = temporaryDirectory("deveco-bench-");
const env = { DEVECO_STATE_DIR: state, DEVECO_COORDINATION_DIR: path.join(state, "coordination") };
const samples = [];
let client;
let report, prompts, treeCpu;
try {
  for (let i = 0; i < 5; i++) {
    client = connect(env);
    await client.initialize();
    samples.push(performance.now() - client.started);
    await client.close();
  }
  client = connect(env);
  const init = await client.initialize();
  const t = performance.now();
  const list = await client.request("tools/list");
  const listMs = performance.now() - t;
  prompts = promptMetrics(init.result.instructions, list.result.tools);
  const searchTimes = [];
  let throughFirstSearch;
  for (let i = 0; i <= 30; i++) {
    const started = performance.now();
    const found = await client.call("discover", { query: "快速滑动掉帧" });
    if (!i) throughFirstSearch = performance.now() - client.started;
    searchTimes.push(performance.now() - started);
    if (found.isError || found.data.matches[0]?.id !== "ui.perf") throw new Error("Missing scroll discovery result");
  }
  const coldSearch = searchTimes.shift();
  searchTimes.sort((a, b) => a - b);
  if (project && file) {
    const check = await client.call("code", { action: "check", project, files: [file] });
    if (check.isError || check.data.files !== 1) throw new Error(`Unable to benchmark ArkTS checking: ${JSON.stringify(check.data)}`);
    const symbols = await client.call("code", { action: "lsp", op: "symbols", project, file });
    if (symbols.isError || !Array.isArray(symbols.data.symbols)) throw new Error(`Unable to benchmark the SDK language service: ${JSON.stringify(symbols.data)}`);
  }
  // Startup schedules job recovery (2 s) and begins deadline-based output retention.
  // Measure idle after those and their background compilation/GC settle; counting them in the idle
  // window measures startup CPU instead. Keep the 10 s observation window.
  await new Promise((r) => setTimeout(r, 15000));
  const before = processTree(client.child.pid);
  await new Promise((r) => setTimeout(r, 10000));
  const after = processTree(client.child.pid);
  const [parent] = after, cpuBefore = before[0].time, cpuAfter = parent.time;
  treeCpu = after.reduce((total, p) => total + cpuSeconds(p.time) - cpuSeconds(before.find(({ pid }) => pid === p.pid)?.time ?? "0"), 0);
  if (project && after.length < 3) throw new Error("The benchmark did not observe both SDK processes");
  const sorted = samples.sort((a, b) => a - b);
  report = {
    handshake_ms: { median: Math.round(sorted[2]), min: Math.round(sorted[0]), max: Math.round(sorted[4]) },
    ...prompts, tools_list_ms: Number(listMs.toFixed(2)),
    startup_through_first_discover_ms: Number(throughFirstSearch.toFixed(2)),
    discover_ms: { first: Number(coldSearch.toFixed(2)), warm_median: Number(searchTimes[14].toFixed(2)), warm_p95: Number(searchTimes[28].toFixed(2)) },
    idle_cpu_10s: { before: cpuBefore, after: cpuAfter, changed: cpuBefore !== cpuAfter },
    idle_rss_mb: Math.round(parent.rss / 1024),
    idle_process_tree: { processes: after.length, rss_mib: Math.round(after.reduce((sum, child) => sum + child.rss, 0) / 1024), cpu_seconds: Number(treeCpu.toFixed(3)) },
  };
} finally {
  try { await client?.close(); }
  finally { fs.rmSync(state, { recursive: true, force: true }); }
}
console.log(JSON.stringify(report, null, 2));
// RSS: 70 MB baseline budget + user-authorized 20% growth (2026-10-10) = 84 MB.
// Default focused profile: tools/list <= 44 KiB, with repeated instructions <= 52 KiB,
// matching integration/server.test.mjs. Latency/RSS/CPU budgets stay unchanged. cputime has 10 ms
// resolution, so allow one tick of drift over 10 s idle.
// Claude Code currently truncates each instruction/description at 2048 characters by default.
// Check that boundary; report repeated-prefix cost rather than deleting necessary guidance to fit it.
const budget = [
  [report.handshake_ms.median < 150, `handshake ${report.handshake_ms.median} ms >= 150`],
  [project || report.idle_rss_mb <= 84, `idle RSS ${report.idle_rss_mb} MB > 84`],
  [prompts.tools_list_bytes <= 44 * 1024, `tools/list ${prompts.tools_list_bytes} bytes > 44 KiB`],
  [prompts.repeated_instructions_bytes <= 52 * 1024, `repeated instructions ${prompts.repeated_instructions_bytes} bytes > 52 KiB`],
  [prompts.instructions_chars <= 2048, `instructions ${prompts.instructions_chars} characters > 2048`],
  [prompts.longest_description_chars <= 2048, `tool description ${prompts.longest_description_chars} characters > 2048`],
  [project || treeCpu <= 0.011, `idle process tree CPU ${treeCpu.toFixed(3)} s > 0.011 s`],
].filter(([ok]) => !ok).map(([, msg]) => msg);
if (budget.length) { console.error(`budget exceeded: ${budget.join("; ")}`); process.exitCode = 1; }
