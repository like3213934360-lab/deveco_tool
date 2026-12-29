import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { saveArtifact, withCommandLog } from "../core/artifacts.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { run } from "../core/proc.js";
import { sha256 } from "../core/files.js";
import { sdkInfo } from "../core/toolchain.js";
import { buildInfo } from "../core/config.js";
import { aggregate, exportEvidence, sourceIdentity, type CheckResult, type Verdict } from "./evidence.js";
import { baselineName, combineMeasurements, qualityBaseline, diagnosticKeys, type Measurement } from "./quality.js";
import { inspectProject, externalModuleRoots } from "./project.js";
import { analyzeApp, analyzerOptions } from "./appanalyzer.js";
import { readRoutes, verifyTemporaryRoute } from "./temporary-route.js";
import { scenarios, variantLimit, validatePreview, type PreviewInput } from "./preview-input.js";
import type { LayoutIssue } from "./layout.js";

const commandSchema = z.object({ file: z.string().min(1), args: z.array(z.string()).default([]), cwd: z.string().default("."), timeout_ms: z.number().int().min(100).max(600000).default(30000) }).strict();
const checkLimit = 100;
export const planSchema = z.object({
  schema: z.literal(1),
  prepare: commandSchema.optional(), cleanup: commandSchema.optional(),
  checks: z.array(z.object({
    id: z.string().regex(/^[\w.-]{1,80}$/),
    type: z.enum(["build", "deploy", "test", "preview", "flow", "assert", "visual", "perf", "layout", "crash", "diagnostics", "lint", "api_scan", "launch", "command", "entries", "form", "appanalyzer", "deeplink", "profile"]),
    required: z.boolean().default(true), options: z.record(z.string(), z.unknown()).default({}),
    affects: z.array(z.string().min(1)).default([]),
    baseline: z.string().regex(baselineName).optional(),
    tolerance_percent: z.number().min(0).max(100).default(0),
    max: z.record(z.string(), z.number().finite()).default({}),
    repeats: z.number().int().min(1).max(10).default(1),
    command: commandSchema.optional(),
  }).strict()).min(1).max(checkLimit),
}).strict().superRefine((p, ctx) => {
  if (!p.checks.some((c) => c.required)) ctx.addIssue({ code: "custom", message: "At least one required acceptance check is needed" });
  const ids = p.checks.map((c) => c.id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "Check ids must be unique" });
  if (ids.some((id) => ["prepare", "cleanup", "change-coverage", "source-integrity"].includes(id))) ctx.addIssue({ code: "custom", message: "Check ids cannot use reserved report identities" });
  for (const c of p.checks) if ((c.type === "command") !== !!c.command) ctx.addIssue({ code: "custom", message: `Only command checks require command: ${c.id}` });
  if (p.prepare && !p.cleanup) ctx.addIssue({ code: "custom", message: "prepare requires a cleanup command, also run after prepare fails" });
});
type Plan = z.infer<typeof planSchema>;
type Check = Plan["checks"][number];
interface VerifyRequest { project: string; product?: string; plan?: string; output?: string; files?: string[]; target?: string; changed_only?: boolean; base?: string; baseline_mode?: "compare" | "record"; allow_commands?: boolean }
export interface VerifyInput extends VerifyRequest { selection_sha256: string }
const destinations: Record<string, [string, string]> = { build: ["project", "build"], deploy: ["run", "deploy"], test: ["project", "test"], preview: ["project", "preview"], flow: ["ui_flow", "replay"], assert: ["ui", "assert"], visual: ["ui", "visual"], perf: ["ui", "perf"], layout: ["ui", "layout"], crash: ["diagnose", "crash"], diagnostics: ["code", "check"], lint: ["code", "lint"], api_scan: ["code", "api_scan"], launch: ["run", "launch"], entries: ["project", "entries"], form: ["ui", "form"], profile: ["device", "profile"] };
const deviceTypes = new Set(["deploy", "flow", "assert", "visual", "perf", "layout", "crash", "launch", "form", "appanalyzer", "deeplink", "profile"]);
const installationEvidence = new Set(["flow", "assert", "visual", "perf", "layout", "crash", "form", "appanalyzer", "profile"]);
export function checkNeedsDevice(check: Check) {
  if (check.type === "visual") return check.options.candidate_image === undefined;
  return deviceTypes.has(check.type) || (check.type === "test" && check.options.kind === "instrument");
}
function matches(c: Check, file: string) {
  return c.affects.some((prefix) => prefix === "*" || file === prefix || file.startsWith(prefix.replace(/\/$/, "") + "/"));
}
export function selectChanged(checks: Check[], files: string[]) {
  return { selected: checks.filter((c) => files.some((f) => matches(c, f))), uncovered: files.filter((f) => !checks.some((c) => c.required && matches(c, f))) };
}
async function changedFiles(input: VerifyRequest, signal: AbortSignal) {
  invariant(input.base && !input.base.startsWith("-"), "INVALID_INPUT", "changed_only requires an explicit Git base ref");
  const git = (args: string[]) => run({ file: "git", args, cwd: input.project }, { signal });
  const [diff, untracked] = await Promise.all([
    git(["diff", "--name-only", "--relative", "--no-renames", "-z", input.base, "--", "."]),
    git(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  invariant(!diff.truncated && !untracked.truncated, "EVIDENCE_MISSING", "Changed-file listing was truncated");
  return [...new Set((diff.stdout + untracked.stdout).split("\0").filter(Boolean))].sort();
}
async function localSelection(input: VerifyRequest, signal: AbortSignal) {
  invariant(!input.target && !input.allow_commands && !input.baseline_mode,
    "INVALID_INPUT", "Targets, commands and baselines require an explicit verification plan");
  invariant(!input.files || !input.changed_only, "INVALID_INPUT", "Select files or changed_only, not both");
  const changed = input.changed_only ? await changedFiles(input, signal) : input.files;
  invariant(!changed || changed.length, "EVIDENCE_MISSING", "No changed sources selected for local verification");
  const project = inspectProject(fs.realpathSync(input.project), input.product);
  const { localPages } = await import("./codebase.js");
  const { registered, variants, unmeasured, impact } = await localPages(project, changed, signal);
  const files = changed?.filter(f => /\.(?:ets|ts|c|cc|cpp|cxx|h|hh|hpp|hxx|inl|inc|tpp)$/i.test(f));
  invariant(!files || (files.length <= 200 && files.filter(f => !/\.(ets|ts)$/i.test(f)).length <= 20),
    "INVALID_INPUT", "Local diagnostics support up to 200 changed sources, including 20 native files. Narrow the selection");
  const checks: z.input<typeof planSchema>["checks"] = [
    { id: "diagnostics", type: "diagnostics", options: files?.length ? { files } : {} },
  ];
  // Keep compatible pages together. A 12-page boundary in another module must not split this build.
  for (const group of Map.groupBy(variants, v => v.module).values()) {
    for (let i = 0; i < group.length; i += variantLimit) {
      checks.push({ id: "preview-" + checks.length, type: "preview", options: { isolate: true, variants: group.slice(i, i + variantLimit) } });
    }
  }
  invariant(checks.length <= checkLimit, "INVALID_INPUT", "Local verification exceeds the check limit. Narrow the selection",
    { planned: variants.length, checks: checks.length, limit: checkLimit, measured: 0 });
  const plan = planSchema.parse({ schema: 1, checks });
  const local = { registered, planned: variants.length, unmeasured,
    scope: "Registered pages only. Static imports cannot establish dynamic routes or unresolved dependencies." };
  const digest = sha256(JSON.stringify(plan));
  return { plan, local, file: undefined, sha256: digest, selected: plan.checks, changed, impact, uncovered: [], blocked: false,
    needsDevice: false, selection_sha256: sha256(JSON.stringify([digest, local, changed, impact])) };
}

async function selection(input: VerifyRequest, signal: AbortSignal) {
  invariant(input.base === undefined || input.changed_only, "INVALID_INPUT", "base requires changed_only=true");
  if (input.plan === undefined) return localSelection(input, signal);
  invariant(input.plan.trim() && !input.files, "INVALID_INPUT", "Supply a nonempty plan path. files only applies without a plan");
  const file = path.resolve(input.project, input.plan);
  const raw = fs.readFileSync(file, "utf8"), plan = planSchema.parse(JSON.parse(raw));
  const changed = input.changed_only ? await changedFiles(input, signal) : undefined;
  const { selected: direct, uncovered } = changed ? selectChanged(plan.checks, changed) : { selected: plan.checks, uncovered: [] };
  const blocked = !!uncovered.length || !direct.length;
  // Static importers can only add explicitly mapped local previews. They cannot cover an
  // unmapped change, remove required work, launch commands or reserve a device.
  const candidates = plan.checks.filter(c => c.type === "preview" && c.affects.length && !direct.includes(c));
  const impact: { id: string; file: string; via: string; distance: number }[] = [];
  if (changed && !blocked && candidates.length) {
    const { changedImporters } = await import("./codebase.js");
    const importers = await changedImporters(input.project, input.product, changed, signal);
    for (const c of candidates) {
      const importer = importers.find(({ file }) => matches(c, file));
      if (importer) impact.push({ id: c.id, ...importer });
    }
  }
  const selected = impact.length ? plan.checks.filter(c => direct.includes(c) || impact.some(i => i.id === c.id)) : direct;
  const digest = sha256(raw);
  return { file, plan, local: undefined, sha256: digest, changed, selected, uncovered, blocked, impact, needsDevice: !blocked && selected.some(checkNeedsDevice),
    selection_sha256: changed ? sha256(JSON.stringify([digest, changed, impact])) : digest };
}

/** Pin both the authorized plan and its changed paths before choosing a device. */
export async function prepareVerification(input: VerifyRequest, signal: AbortSignal): Promise<VerifyInput> {
  const { needsDevice, selection_sha256 } = await selection(input, signal);
  const target = needsDevice ? await (await import("./device.js")).resolveTarget(input.target, signal) : undefined;
  return { ...input, target, selection_sha256 };
}
function callInput(check: Check, input: VerifyInput, bundle: string | undefined) {
  const [tool, action] = destinations[check.type]!;
  invariant(!["project", "target", "product", "action", "request_key", "wait"].some((k) => k in check.options), "INVALID_INPUT", "Plan options cannot override execution identity", { check: check.id });
  if (check.type === "lint" || check.type === "api_scan") {
    invariant(check.options.fix !== true && check.options.output_path === undefined, "INVALID_INPUT", "Verification collects lint and API evidence without source fixes or external report paths", { check: check.id });
  }
  const args: Record<string, unknown> = { ...check.options, action };
  if (["project", "run", "code", "ui_flow", "diagnose"].includes(tool) || ["visual", "layout", "form", "profile"].includes(check.type)) args.project = input.project;
  if ((["project", "run"].includes(tool) || ["diagnostics", "lint", "form", "profile"].includes(check.type)) && input.product) args.product = input.product;
  if (checkNeedsDevice(check)) args.target = input.target;
  if (["perf", "layout", "crash", "profile"].includes(check.type)) args.bundle ??= bundle;
  if (check.type === "profile") invariant(args.local === undefined && args.capture === undefined, "INVALID_INPUT", "Verification profile checks measure the selected device");
  if (check.type === "visual" && args.reference_image === undefined) { args.require_baseline = input.baseline_mode !== "record"; args.update = input.baseline_mode === "record"; }
  if (check.type === "preview") {
    invariant(!["session", "session_id", "images"].some(k => k in args), "INVALID_INPUT", "Verification needs a fresh preview without sessions or inline images");
    args.wait = 0;
  }
  if (check.type === "diagnostics") invariant(!args.fix, "INVALID_INPUT", "Verification diagnostics cannot fix sources");
  if (check.type === "crash") args.strict = true;
  if (check.type === "crash") invariant(args.since_minutes && !args.log && !args.name, "INVALID_INPUT", "Crash checks need a since_minutes window, not pasted logs or a selected report");
  if (check.type === "layout") { args.strict_targets ??= true; args.min_target_vp ??= 48; }
  if (check.type === "layout") invariant(!args.forms, "INVALID_INPUT", "Use separate plans for emulator form-factor jobs; verify owns one explicitly resolved target");
  if (check.type === "form") {
    invariant((!args.form_action || args.form_action === "exercise") && !args.form_cases, "INVALID_INPUT", "Form checks exercise one preview on the plan's selected device");
    args.form_action = "exercise";
  }
  return { tool, args };
}
async function dispatch(tool: string, args: Record<string, unknown>, signal: AbortSignal, onJob?: (id: string) => void): Promise<any> {
  const { invokeTool } = await import("../server.js");
  let result: any = await invokeTool(tool, args, signal);
  if (!result?.job_id) return result;
  onJob?.(result.job_id);
  const { waitJob, cancelJob } = await import("../core/jobs.js");
  let cancelled: ReturnType<typeof cancelJob> | undefined;
  const cancel = () => { cancelled = cancelJob(result.job_id); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (["running", "queued"].includes(result.status)) { signal.throwIfAborted(); result = await waitJob(result.job_id, 1000); }
    invariant(result.status === "succeeded", result.error?.code ?? "CHECK_FAILED", "Verification sub-job did not complete", { job: result });
    let value = result.result;
    if (value?.result_artifact) {
      const { database } = await import("../core/db.js");
      const row = (await database()).prepare("SELECT file FROM artifacts WHERE id=?").get(value.result_artifact) as { file: string } | undefined;
      invariant(row, "EVIDENCE_MISSING", "Sub-job result artifact missing");
      value = JSON.parse(fs.readFileSync(row.file, "utf8"));
    }
    return { ...value, job_id: result.job_id };
  } finally { signal.removeEventListener("abort", cancel); if (signal.aborted) await (cancelled ?? cancelJob(result.job_id)); }
}
async function command(cmd: z.infer<typeof commandSchema>, root: string, signal: AbortSignal) {
  const cwd = fs.realpathSync(path.resolve(root, cmd.cwd)), relative = path.relative(fs.realpathSync(root), cwd);
  invariant(relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)), "INVALID_INPUT", "Command cwd must remain within the project");
  try {
    return await withCommandLog(async log => {
      const result = await run({ file: cmd.file, args: cmd.args, cwd }, { signal, timeoutMs: cmd.timeout_ms, allowFailure: true, logFile: log.file });
      const receipt = { exit_code: result.code, command_sha256: sha256(JSON.stringify(cmd)) };
      if (result.code !== 0) return { ...receipt, verdict: "failed" as const };
      invariant(!result.truncated, "EVIDENCE_MISSING", "Command output was truncated", receipt);
      const output = JSON.parse(result.stdout);
      invariant(["passed", "failed", "blocked", "inconclusive"].includes(output.verdict), "EVIDENCE_MISSING", "Command must output a JSON object with verdict; exit zero is not sufficient", receipt);
      return { ...output, ...receipt };
    });
  } catch (error) {
    const cause = errorResult(error);
    if (cause.code === "CANCELLED") throw error;
    throw new ToolError("COMMAND_FAILED", "Project command did not produce usable evidence", { error: cause, log_artifact: cause.details?.log_artifact });
  }
}
type Render = Extract<Awaited<ReturnType<typeof import("./preview.js").previewPage>>, { frames: unknown }>;
type PreviewLocation = {
  module: string; target: string; source: string; rule: LayoutIssue["rule"];
  kind: "geometry" | "review"; frames: { variant: string; step: number; screenshot: string }[];
};

/** Retain the original frame evidence and index only SDK-reported source locations. */
function previewSummary(check: Check, input: VerifyInput, result: Render & { job_id?: string }) {
  const expected = scenarios({ ...check.options, project: input.project, product: input.product });
  const failures = "failures" in result ? result.failures ?? [] : [];
  const failed = new Set(failures.map(f => f.id));
  invariant(failed.size === failures.length && expected.length === result.variants.length + failed.size &&
    expected.every(item => failed.has(item.id) !== result.variants.some(v => v.id === item.id)),
    "EVIDENCE_MISSING", "Preview results must account for each requested variant once");
  const locations = new Map<string, PreviewLocation>();
  let index = 0;
  for (const item of expected) {
    if (failed.has(item.id)) continue;
    const build = result.builds.find(b => b.variants.includes(item.id));
    invariant(build, "EVIDENCE_MISSING", "Missing preview build", { variant: item.id });
    for (let step = 0; step <= item.steps.length; step++) {
      const frame = result.frames[index++];
      invariant(frame?.variant === item.id && frame.step === step && frame.layout, "EVIDENCE_MISSING", "Missing preview frame", { variant: item.id, step });
      const { layout, artifact_id } = frame;
      if (step === item.steps.length || layout.anomaly || check.options.screenshots === "all")
        invariant(artifact_id, "EVIDENCE_MISSING", "Missing preview image", { variant: item.id, step });
      for (const kind of ["geometry", "review"] as const) for (const issue of layout[kind] ?? []) {
        const source = issue.element.match(/ (\S+\.ets\(\d+[:.]\d+\))$/)?.[1];
        if (!source || !artifact_id) continue;
        const { module, target } = build;
        const key = JSON.stringify([module, target, source, kind, issue.rule]);
        if (!locations.has(key)) locations.set(key, { module, target, source, kind, rule: issue.rule, frames: [] });
        const entry = locations.get(key)!;
        if (entry.frames.at(-1)?.step !== step || entry.frames.at(-1)?.variant !== item.id) entry.frames.push({ variant: item.id, step, screenshot: artifact_id });
      }
    }
  }
  invariant(index === result.frames.length, "EVIDENCE_MISSING", "Unexpected preview frame count");
  const screenshots = result.frames.flatMap(f => f.artifact_id ? [f.artifact_id] : []);
  // Images belong to the preview sub-job. The verification job owns the JSON report.
  const read = screenshots.length && screenshots.length <= 12
    ? { tool: "job", action: "read", job_id: result.job_id, ...(screenshots.length === 1
      ? { artifact_id: screenshots[0], images: "originals" } : { artifact_ids: screenshots }) }
    : undefined;
  return { check: check.id, scope: "measured_geometry", frames: index, builds: result.build_count, variants: result.variants,
    failures: failures.map(({ id, page, error }) => ({ id, page, code: error.code })),
    job_id: result.job_id, screenshots, read, locations: [...locations.values()] };
}

function reportOptions(c: Check) {
  return c.type === "deeplink" || c.type === "preview" ? { sha256: sha256(JSON.stringify(c.options)) } : c.options;
}

export function judge(type: string, result: any): Verdict {
  if (["test", "command", "appanalyzer", "deeplink"].includes(type)) return result.verdict;
  if (type === "preview") {
    if (result.complete === false || result.failures?.length) return "failed";
    const frames: Render["frames"] = result.frames;
    if (!frames?.length) return "inconclusive";
    if (frames.some(f => f.layout.geometry_count > 0)) return "failed";
    return frames.some(f => !f.layout.checked || f.layout.anomaly) ? "inconclusive" : "passed";
  }
  if (type === "build") return result.success === true ? "passed" : "failed";
  if (type === "flow") {
    if (result.passed === false || result.assertion?.passed === false) return "failed";
    return result.passed === true && result.effect_verified === true && result.assertion?.passed === true &&
      !result.assertion.already_satisfied ? "passed" : "inconclusive";
  }
  if (type === "deploy") {
    if (result.crashed || result.launch?.crashed || result.launch?.started === false || result.launch?.smoke?.startsWith("FAIL_")) return "failed";
    const flow = result.flow ? judge("flow", result.flow) : "passed";
    return flow !== "passed" ? flow : result.launch?.smoke === "INCONCLUSIVE" ? "inconclusive" : "passed";
  }
  if (type === "launch") return result.started === true && result.smoke === "INCONCLUSIVE" ? "inconclusive" : result.started === true && result.smoke === "PASS" ? "passed" : "failed";
  if (type === "entries") return result.issues?.length ? "failed" : result.entries?.length ? "passed" : "inconclusive";
  if (type === "form") return result.attachment_verified !== true || result.cleanup?.removed !== true || result.cleanup?.preexisting_preserved !== true || result.project_assertions?.passed === false ? "failed"
    : result.project_assertions?.passed === true ? "passed" : "inconclusive";
  if (type === "diagnostics") return result.errors ? "failed" : "passed";
  if (type === "lint" || type === "api_scan") {
    if (result.exit_code !== 0) return "failed";
    if (!result.report_artifact || !Number.isSafeInteger(type === "lint" ? result.total : result.findings)) return "inconclusive";
    return (type === "lint" ? result.counts?.error : result.findings) ? "failed" : "passed";
  }
  if (type === "visual") return ["created", "updated"].includes(result.baseline) ? "recorded" : result.same === true && !result.global_shift ? "passed" : "failed";
  if (type === "perf") return result.source !== "composer" || result.verdict === "inconclusive" || result.sampling?.status !== "overlapping" || result.excluded_intervals?.length || result.activity_verified !== true ? "inconclusive" : "passed";
  if (type === "profile") return result.verdict === "captured" ? "passed" : "inconclusive";
  if (type === "crash") return result.reports?.length ? "failed" : "passed";
  if (type === "layout" && (result.density_source === "assumed" || result.bar_check?.status === "unavailable")) return "inconclusive";
  return result.passed === true ? "passed" : "failed";
}
function measurements(type: string, result: any, elapsed: number): Measurement {
  const lower = (value: number) => ({ value, direction: "lower" as const });
  if (type === "build") return { metrics: { build_ms: lower(result.elapsed_ms), warnings: lower(result.warnings ?? 0), package_bytes: lower((result.artifacts ?? []).reduce((n: number, a: any) => n + a.bytes, 0)) } };
  if (type === "preview") return { metrics: { build_ms: lower(result.build_ms), build_count: lower(result.build_count), preview_ms: lower(elapsed) } };
  if (type === "launch") return { metrics: { launch_check_ms: lower(elapsed) } };
  if (type === "perf" && result.frame_ms) return { metrics: { p95_ms: lower(result.frame_ms.p95), jank_rate: lower(result.jank_rate), fps: { value: result.avg_fps, direction: "higher" } } };
  if (type === "profile" && typeof result.cold_start_ms === "number") return { metrics: { cold_start_ms: lower(result.cold_start_ms) } };
  if (type === "diagnostics") return { metrics: { warnings: lower(result.warnings), errors: lower(result.errors) }, diagnostics: diagnosticKeys(result.issues ?? []) };
  if (type === "lint") return { metrics: { warnings: lower((result.counts?.warning ?? 0) + (result.counts?.warn ?? 0)), errors: lower(result.counts?.error ?? 0), findings: lower(result.total) } };
  if (type === "api_scan") return { metrics: { findings: lower(result.findings) } };
  if (type === "command" && result.metrics) return { metrics: Object.fromEntries(Object.entries(result.metrics).map(([k, v]) => { invariant(typeof v === "number" && Number.isFinite(v), "EVIDENCE_MISSING", "Command metrics must be finite numbers"); return [k, lower(v)]; })) };
  return { metrics: {} };
}

/** A finite composition of existing capabilities. Every required check keeps its independent verdict. */
export async function runVerification(input: VerifyInput, signal: AbortSignal, jobId?: string) {
  const project = inspectProject(input.project, input.product);
  const external = input.plan === undefined ? [] : externalModuleRoots(project);
  const identity = await sourceIdentity(project.root, external);
  const loaded = await selection(input, signal);
  const { plan, selected, changed, uncovered, blocked, local } = loaded;
  invariant(loaded.selection_sha256 === input.selection_sha256 && loaded.needsDevice === !!input.target,
    "CONFLICT", "Verification plan or changed paths differ from the submitted selection");
  const { validateTool } = await import("../server.js");
  if (input.output !== undefined) {
    invariant(path.isAbsolute(input.output) && !fs.existsSync(input.output), "INVALID_INPUT", "output must be a new absolute evidence directory");
    const relative = path.relative(project.root, input.output);
    invariant(relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || relative.startsWith(`.arkpilot${path.sep}`), "INVALID_INPUT", "Evidence must be outside source files or under .arkpilot");
  }
  invariant(input.allow_commands || (!plan.prepare && !plan.cleanup && !plan.checks.some((c) => c.command)), "INVALID_INPUT", "Project commands require allow_commands=true; review the plan first");
  for (const c of plan.checks) {
    if (c.type === "appanalyzer") analyzerOptions.parse(c.options);
    else if (c.type === "deeplink") readRoutes(c.options);
    else if (c.type !== "command") {
      const call = callInput(c, input, project.bundleName);
      const { data } = await validateTool(call.tool, call.args);
      if (c.type === "preview") {
        const args = data as PreviewInput;
        validatePreview(args);
        invariant(args.variants?.every(v => !v.product || v.product === project.product) ?? true, "INVALID_INPUT", "Preview variants must use the plan product");
      }
    }
  }
  const sdk = sdkInfo();
  const device = input.target ? await (await import("./device.js")).deviceInfo(input.target, signal) : undefined;
  let installation: string | undefined, deployed = false;
  const verifyInstallation = async () => {
    const { installStamp } = await import("./device.js");
    invariant(installation && await installStamp(input.target!, project.bundleName!, signal) === installation,
      "EVIDENCE_MISSING", "The deployed app installation changed or cannot be verified", { bundle: project.bundleName });
  };
  const results: CheckResult[] = [];
  const previews: ReturnType<typeof previewSummary>[] = [];
  let previewIdentity: string | undefined;
  if (blocked) results.push({ id: "change-coverage", type: "selection", required: true, verdict: "blocked", elapsed_ms: 0, detail: { uncovered, changed, reason: selected.length ? "Changed paths need explicit required-check mappings" : "No checks selected; this is not a full acceptance pass" } });
  const appendCommand = async (id: string, cmd: z.infer<typeof commandSchema>, sig: AbortSignal) => {
    const start = Date.now();
    try { const detail = await command(cmd, project.root, sig); results.push({ id, type: "command", required: true, verdict: detail.verdict, elapsed_ms: Date.now() - start, detail }); }
    catch (e) { results.push({ id, type: "command", required: true, verdict: "failed", elapsed_ms: Date.now() - start, detail: errorResult(e) }); }
  };
  try {
    if (!blocked && plan.prepare) await appendCommand("prepare", plan.prepare, signal);
    const checks = results.some((r) => r.verdict !== "passed") ? [] : selected;
    for (const c of checks) {
      const started = Date.now();
      if (signal.aborted) { results.push({ id: c.id, type: c.type, required: c.required, verdict: "not_run", elapsed_ms: 0, detail: "Cancelled" }); continue; }
      const samples: unknown[] = [];
      try {
        const metrics: Measurement[] = [], verdicts: Verdict[] = [];
        for (let i = 0; i < c.repeats; i++) {
          const at = Date.now();
          const bindInstallation = deployed && checkNeedsDevice(c) && installationEvidence.has(c.type);
          if (c.type === "deploy" && project.bundleName) { deployed = true; installation = undefined; }
          if (bindInstallation) await verifyInstallation();
          if (c.type === "launch") await dispatch("run", { action: "stop", project: input.project, product: project.product, target: input.target }, signal);
          let result;
          if (c.command) result = await command(c.command, project.root, signal);
          else if (c.type === "appanalyzer") {
            invariant(input.target && project.bundleName, "INVALID_INPUT", "AppAnalyzer requires a selected device and an application bundle");
            result = await analyzeApp({ root: project.root, bundleName: project.bundleName }, input.target, c.options, signal, jobId);
          } else if (c.type === "deeplink") {
            invariant(input.target, "INVALID_INPUT", "Temporary routes require a selected device");
            const { module } = readRoutes(c.options);
            const deploy = async (remember: (id: string) => void) => {
              const args = { action: "build_run", project: project.root, product: project.product, target: input.target, ...(module ? { module, modules: [module] } : {}), debug_line: true, run_mode: "full", wait: 0 };
              await dispatch("run", args, signal, remember);
            };
            result = await verifyTemporaryRoute(project, input.target, c.options, deploy, signal);
          }
          else {
            const call = callInput(c, input, project.bundleName);
            result = await dispatch(call.tool, call.args, signal);
          }
          if (c.type === "deploy") {
            installation = result.installed?.stamp;
            if (project.bundleName && !installation || c.options.then_flow && !result.flow) verdicts.push("inconclusive");
          }
          if (bindInstallation) {
            await verifyInstallation();
            result = { ...result, installation };
          }
          // Static check summaries truncate issues; baselines must consume the full report.
          if (c.type === "diagnostics" && result.report_artifact) {
            const { database } = await import("../core/db.js");
            const row = (await database()).prepare("SELECT file FROM artifacts WHERE id=?").get(result.report_artifact) as { file: string } | undefined;
            invariant(row, "EVIDENCE_MISSING", "Full diagnostic report missing");
            const full = JSON.parse(fs.readFileSync(row.file, "utf8")); result.issues = full.issues ?? full;
          }
          if (c.type === "preview") {
            previewIdentity ??= result.input_sha256;
            invariant(previewIdentity && result.input_sha256 === previewIdentity, "PREVIEW_STALE",
              "Preview inputs changed between checks", { check: c.id, job_id: result.job_id });
            previews.push(previewSummary(c, input, result));
          }
          samples.push(result); verdicts.push(judge(c.type, result)); metrics.push(measurements(c.type, result, Date.now() - at));
        }
        const { measurement: measured, partial } = combineMeasurements(metrics);
        const missing = [...new Set([...Object.keys(c.max).filter((k) => !measured.metrics[k]), ...partial])];
        const exceeded = Object.entries(c.max).filter(([k, max]) => measured.metrics[k] && measured.metrics[k]!.value > max);
        if (missing.length) verdicts.push("inconclusive");
        if (exceeded.length) verdicts.push("failed");
        if (["perf", "launch", "profile"].includes(c.type) && !c.baseline && !Object.keys(c.max).length) verdicts.push("inconclusive");
        let baseline;
        if (c.baseline && !verdicts.some((v) => v === "failed" || v === "inconclusive")) {
          baseline = await qualityBaseline(project.root, c.baseline, { sdk, device, type: c.type, options: reportOptions(c), command_sha256: c.command ? sha256(JSON.stringify(c.command)) : undefined, repeats: c.repeats, product: project.product, measurement: "median-v1" }, measured, input.baseline_mode ?? "compare", c.tolerance_percent);
          verdicts.push(baseline.verdict);
        }
        results.push({ id: c.id, type: c.type, required: c.required, verdict: aggregate(verdicts.map((verdict) => ({ required: true, verdict }))), elapsed_ms: Date.now() - started, detail: { samples, measurement: measured, baseline, exceeded, missing_metrics: missing } });
      } catch (e) {
        const error = errorResult(e), blocked = ["environment", "input"].includes(error.category) || /BASELINE_|RESOURCE_BUSY|EVIDENCE_|TEST_REPORT_/.test(error.code);
        results.push({ id: c.id, type: c.type, required: c.required, verdict: blocked ? "blocked" : "failed", elapsed_ms: Date.now() - started,
          detail: { ...error, samples, requested_samples: c.repeats, completed_samples: samples.length } });
      }
    }
  } finally {
    // Independent bounded signal: cancellation must not cancel cleanup as well.
    if (!blocked && plan.cleanup) await appendCommand("cleanup", plan.cleanup, AbortSignal.timeout(plan.cleanup.timeout_ms + 5000));
  }
  for (const c of plan.checks) if (!results.some((r) => r.id === c.id)) results.push({ id: c.id, type: c.type, required: (!input.changed_only || selected.includes(c)) && c.required, verdict: "not_run", elapsed_ms: 0, detail: "Not selected or preparation blocked" });
  const measured = previews.reduce((n, p) => n + p.variants.length, 0);
  const render_failed = previews.reduce((n, p) => n + p.failures.length, 0);
  if (local && (!local.planned || local.unmeasured.length || measured !== local.planned)) {
    results.push({ id: "preview-coverage", type: "selection", required: true, verdict: "inconclusive", elapsed_ms: 0,
      detail: { reason: local.planned ? "Incomplete local preview coverage" : "No registered page matched", ...local, measured } });
  }
  const after = await sourceIdentity(project.root, external);
  const changed_files: string[] = [];
  if (identity.sha256 !== after.sha256) {
    const before = new Map(identity.files.map(f => [f.file, f.sha256]));
    for (const f of after.files) {
      if (before.get(f.file) !== f.sha256) changed_files.push(f.file);
      before.delete(f.file);
    }
    for (const removed of before.keys()) changed_files.push(removed);
  }
  results.push({ id: "source-integrity", type: "integrity", required: true, verdict: identity.sha256 === after.sha256 ? "passed" : "failed", elapsed_ms: 0, detail: { before: identity.sha256, after: after.sha256, changed_files } });
  const definition = { ...plan, checks: plan.checks.map(c => ({ ...c, options: reportOptions(c) })) };
  const summary = { ...(local && { coverage: { ...local, measured, render_failed, not_measured: local.planned - measured - render_failed, remaining: local.planned - measured } }), ...(loaded.impact.length && { impact: loaded.impact }), ...(previews.length && { previews }) };
  const report = { schema: 1, verdict: aggregate(results), scope: local ? changed ? "local-changes" : "local" : input.changed_only ? "changed-only" : "full-plan", changed, ...summary, base: input.base, project: project.root, bundle: project.bundleName, sdk, device, build: buildInfo, plan: { file: loaded.file, sha256: loaded.sha256, definition }, source: identity, audit: await (await import("../core/operations.js")).currentAudit(), results, created_at: new Date().toISOString() };
  const exported = input.output ? await exportEvidence(input.output, report) : undefined;
  return { verdict: report.verdict, scope: report.scope, ...summary, checks: results.map(({ detail: _d, ...r }) => r), evidence: exported, report_artifact: (await saveArtifact(JSON.stringify(report), "application/json", jobId)).artifact_id };
}
