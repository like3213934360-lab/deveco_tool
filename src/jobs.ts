import path from "node:path";
import { defineJob, type Step, type StepContext } from "./core/jobs.js";
import { invariant, ToolError, errorResult } from "./core/errors.js";
import type { BuildTask } from "./domains/project.js";

/** Project model honouring `modules: ["name@target"]`, and the plain module names. */
async function projectOf(input: { project: string; product?: string; modules?: string[] }) {
  const { projectFor } = await import("./domains/project.js");
  return projectFor(input);
}

/** A single-step job returns its journaled output directly. Step IDs also identify old persisted jobs. */
function singleStepJob<I>(kind: string, id: string, run: Step<I>["run"], policy?: Pick<Step<I>, "effect" | "replay">) {
  defineJob<I>({ kind, steps: [{ id, run, ...policy }], summarize: (outputs) => outputs[id] });
}

const once = { effect: true, replay: false } as const;
singleStepJob<{ operation: "install" | "update"; service: string }>("testing_service", "maintain", async ({ input, signal }) =>
  (await import("./domains/testing-console.js")).maintainTestingService(input.operation, input.service, signal), once);
singleStepJob<{ target: string; params: Record<string, unknown>; update_service?: boolean }>("testing_run", "run", async (ctx) =>
  (await import("./domains/testing-console.js")).runTesting(ctx.input.params, ctx.input.update_service ?? false, ctx), once);
singleStepJob<{ project: string; product?: string; plan: string; output?: string }>("export_page", "export", async ({ input, signal }) => {
  const { project } = await projectOf(input);
  return (await import("./domains/design-export.js")).exportDesign(project, input.plan, input.output, signal, "session");
}, once);
singleStepJob<{ project: string; product?: string; modules?: string[]; execution_mode?: "module" | "project" }>("project_clean", "clean", async (ctx) => {
  const { project, modules } = await projectOf(ctx.input);
  return (await import("./domains/project.js")).cleanProject(project, ctx.signal, modules, ctx.input.execution_mode);
}, once);
singleStepJob<{ target: string; files?: string[]; replace?: boolean; user?: number; install_timeout?: number }>("device_install", "install", async (ctx) => {
  const input = { ...ctx.input } as Record<string, unknown>;
  delete input._job_id;
  (await import("./domains/device-controls.js")).validateControl({ ...input, action: "app", operation: "install" });
  return (await import("./domains/device.js")).install(ctx.input.target, ctx.input.files ?? [], ctx.signal, ctx.input.replace ?? true, ctx.input);
}, once);

const formDomain = () => import("./domains/forms.js");
type UiActInput = Parameters<(typeof import("./tools/core.js"))["uiTool"]["handler"]>[0];
for (const [kind, id] of [["ui_long_press", "press"], ["ui_scroll", "scroll"]] as const) singleStepJob<UiActInput>(kind, id, async ({ input, signal }) =>
  (await import("./tools/core.js")).uiTool.handler(input, { signal, fromJob: true }), once);

type FormJobInput = import("./domains/forms.js").FormInput & { form_action?: string; _form_cleanup_attempted?: boolean };
singleStepJob<FormJobInput>("form_inventory", "inspect", async (ctx) => ctx.input.form_action === "catalog"
  ? (await formDomain()).catalogForms(ctx.input, ctx.signal) : (await formDomain()).inventoryForms(ctx.input, ctx.signal));
defineJob<FormJobInput>({
  kind: "form_check",
  steps: [
    { id: "reachability", run: async (ctx) => (await formDomain()).formReachability(ctx.input, ctx.signal) },
    { id: "before", run: async (ctx) => (await formDomain()).inventoryForms(ctx.input, ctx.signal) },
    { id: "attach", ...once, run: async (ctx) => (await formDomain()).attachForm(ctx.input, ctx.outputs.before, ctx.signal) },
    { id: "inspect", run: async (ctx) => (await formDomain()).inspectForm(ctx.input, ctx.outputs.attach, ctx.signal) },
    { id: "flow", ...once, when: (ctx) => !!ctx.input.then_flow, run: async (ctx) => {
      const { replayFlow } = await import("./domains/flows.js");
      const result = await replayFlow(ctx.input.project!, ctx.input.then_flow!, ctx.input.target, {}, { attach: true }, ctx.signal, ctx.log);
      invariant(result.passed, "ASSERTION_FAILED", "Project-owned card flow failed", result);
      return result;
    } },
    { id: "cleanup", ...once, run: async (ctx) => {
      ctx.input._form_cleanup_attempted = true;
      return (await formDomain()).removeForm(ctx.input, ctx.outputs.attach, AbortSignal.timeout(90000));
    } },
  ],
  onFailure: async (ctx, error) => {
    if ((error as { code?: string })?.code === "EFFECT_UNCERTAIN") return;
    if (ctx.outputs.attach && !ctx.outputs.cleanup && !ctx.input._form_cleanup_attempted) {
      ctx.input._form_cleanup_attempted = true;
      try { ctx.outputs.cleanup = await (await formDomain()).removeForm(ctx.input, ctx.outputs.attach, AbortSignal.timeout(90000)); }
      catch (cleanup) {
        const { ToolError, errorResult } = await import("./core/errors.js");
        throw new ToolError("FORM_CLEANUP_FAILED", "Card job failed and owned cleanup failed once", { original: errorResult(error), cleanup: errorResult(cleanup), instance: ctx.outputs.attach.instance });
      }
    }
  },
  summarize: (o) => ({ ...o.inspect, reachability: o.reachability, project_assertions: o.flow, cleanup: o.cleanup, scope: "desktop-attachment-evidence", business_correctness: "not-judged" }),
});
defineJob<FormJobInput & { form_cases: { target?: string; emulator?: { device_type: string; os_version: string }; form_index: number }[] }>({
  kind: "form_matrix",
  steps: [{ id: "cases", ...once, async run(ctx) {
    const { startJob, waitJob, cancelJob, jobStatus } = await import("./core/jobs.js");
    const { withResources } = await import("./core/operations.js");
    const { ToolError, errorResult } = await import("./core/errors.js");
    const cleanupFailed = (code: unknown) => code === "FORM_CLEANUP_FAILED" || code === "EMULATOR_CLEANUP_FAILED";
    const runChild = async (kind: string, input: Record<string, unknown>, key: string) => {
      const { job_id } = await startJob(kind, input, key, ctx.signal);
      try {
        let result;
        do { result = await waitJob(job_id, 1000); ctx.signal.throwIfAborted(); } while (["queued", "running"].includes(result.status));
        return { ...result, detail: await jobStatus(job_id, true) };
      } catch (error) {
        const cancelled = await cancelJob(job_id);
        if (cleanupFailed(cancelled.error?.code)) throw new ToolError(cancelled.error.code, cancelled.error.message, { job_id, cleanup: cancelled.error });
        throw error;
      }
    };
    const results = [];
    for (const [index, selected] of ctx.input.form_cases.entries()) {
      ctx.signal.throwIfAborted();
      const exercise = (target: string) => runChild("form_check", { project: ctx.input.project, product: ctx.input.product, bundle: ctx.input.bundle,
        max_pages: ctx.input.max_pages, then_flow: ctx.input.then_flow, form_index: selected.form_index, target }, `${ctx.job_id}:form:${index}`);
      try {
        const result = selected.emulator ? await withResources(["emulator:manager"], "form-matrix-emulator", async () => {
          const { withOwnedEmulator } = await import("./domains/layout.js");
          return withOwnedEmulator({ ...selected.emulator!, owner: ctx.job_id, purpose: `card_${index}` }, ctx.signal, async ({ target }) => {
            const deployed = await runChild("build_run", { project: ctx.input.project, product: ctx.input.product, target, run_mode: "full" }, `${ctx.job_id}:deploy:${index}`);
            invariant(deployed.status === "succeeded", "BUILD_FAILED", "Disposable card target was not deployed", deployed);
            return exercise(target);
          });
        }) : await exercise(selected.target!);
        results.push({ ...selected, job_id: result.job_id, status: result.status, result: result.result, error: result.error,
          reachability: "outputs" in result.detail ? result.detail.outputs.reachability : undefined });
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        results.push({ ...selected, status: "failed", error: errorResult(error) });
      }
      if (cleanupFailed(results.at(-1)?.error?.code)) {
        results.push(...ctx.input.form_cases.slice(index + 1).map((entry) => ({ ...entry, status: "not_run", error: { code: "EVIDENCE_MISSING", message: "An earlier case left uncertain cleanup; reconcile it before continuing" } })));
        break;
      }
    }
    return results;
  } }],
  summarize: (o) => ({ cases: o.cases, scope: "explicit-targets-and-previews", business_correctness: "not-judged" }),
});

interface BuildInput { project: string; product?: string; modules?: string[]; task?: BuildTask; mode?: string; signing_config?: string; clean?: boolean; preflight?: boolean; debug_line?: boolean }

singleStepJob<{ project: string; product?: string }>("sync", "sync", async (ctx) => {
  const { inspectProject, syncProject } = await import("./domains/project.js");
  return syncProject(inspectProject(ctx.input.project, ctx.input.product), ctx.signal, true, ctx.job_id);
});

singleStepJob<{ project: string; product?: string; language: "arkts" | "cpp" | "all" }>("lsp_resync", "resync", async (ctx) => {
  const { project, product, language } = ctx.input;
  return (await import("./domains/code.js")).resyncLsp(project, language, product, ctx.signal, ctx.job_id);
});

const preflightStep = {
  id: "preflight",
  when: (ctx: { input: BuildInput }) => ctx.input.preflight !== false,
  async run(ctx: { input: BuildInput; signal: AbortSignal; log(m: string): void }) {
    const { arktsCheck } = await import("./domains/code.js");
    const { changedSources, rememberSources, sourceIdentity } = await import("./domains/preflight.js");
    const { parseModuleSpecs } = await import("./domains/project.js");
    const { toolchain } = await import("./core/toolchain.js");
    const selection = { product: ctx.input.product, modules: ctx.input.modules, targets: parseModuleSpecs(ctx.input.modules).targets };
    // Advisory only: the static checker is a fast approximation and can be wrong on real projects
    // (unknown HDS containers, unusual formatting). hvigor is the compiler of record, so findings are
    // reported alongside the build instead of blocking it.
    try {
      // Only the .ets/.ts files edited since the last preflight (LingDong: 0.4 s vs 4-22 s for all 1,659).
      const scope = await changedSources(ctx.input.project, 200, selection, toolchain(), ctx.signal);
      const source_identity = sourceIdentity(scope.snapshot);
      if (scope.files && !scope.files.length) return { errors: 0, warnings: 0, scope: "unchanged", files: 0, source_identity };
      const result = await arktsCheck(ctx.input.project, scope.files, ctx.signal, false,
        { product: selection.product, targets: selection.targets }, false);
      // Issues are capped at 50: when errors were cut off, some failing files are unknown, so keep the old baseline.
      const failing = result.issues.filter((i) => i.severity === "error").map((i) => i.file);
      if (failing.length >= result.errors) await rememberSources(ctx.input.project, scope.snapshot, failing);
      if (result.errors) ctx.log(`preflight: ${result.errors} possible error(s); building anyway (hvigor decides)`);
      return {
        errors: result.errors, warnings: result.warnings, scope: scope.files ? "changed" : "project", files: scope.files?.length ?? result.files,
        diagnostic_scope: result.scope, report_artifact: result.report_artifact, source_identity,
        ...(result.errors ? { issues: result.issues.slice(0, 10) } : {}),
      };
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`preflight unavailable: ${(error as Error).message}`);
      return { skipped: true };
    }
  },
};

/** A resumed build must not reuse findings from code the caller has since repaired. */
async function buildWithPreflight<T extends object>(ctx: StepContext<BuildInput>, compile: () => Promise<T>) {
  if (ctx.input.preflight === false || !ctx.outputs.preflight || ctx.outputs.preflight.skipped) return compile();
  const { scanInputs } = await import("./domains/input-scan.js");
  const { parseModuleSpecs } = await import("./domains/project.js");
  const { toolchain } = await import("./core/toolchain.js");
  const selection = { product: ctx.input.product, modules: ctx.input.modules, targets: parseModuleSpecs(ctx.input.modules).targets };
  const sdk = toolchain();
  const identity = () => scanInputs({ kind: "identity", project: ctx.input.project, selection, sdk }, ctx.signal);
  let before = await identity();
  if (ctx.outputs.preflight.source_identity !== before) {
    ctx.log(`preflight source changed or unverified; refreshing findings${ctx.outputs.preflight.report_artifact ? ` from ${ctx.outputs.preflight.report_artifact}` : ""}`);
    ctx.outputs.preflight = await preflightStep.run(ctx);
    before = await identity();
  }
  const built = await compile();
  // Edits during the compiler run also prevent a same-source comparison.
  return { ...built, source_identity: before === await identity() ? before : null };
}

const buildStep = {
  id: "build",
  async run(ctx: StepContext<BuildInput>) {
    return buildWithPreflight(ctx, async () => {
      const { buildProject } = await import("./domains/project.js");
      const { buildFailureHints } = await import("./domains/diagnose.js");
      try {
        const { project, modules } = await projectOf(ctx.input);
        return await buildProject(project, { ...ctx.input, modules }, ctx.signal, ctx.job_id);
      } catch (error) {
        const details = (error as { details?: { diagnostics?: { code?: string; message: string }[] } }).details;
        if (details?.diagnostics) Object.assign(details, { hints: buildFailureHints(details.diagnostics) });
        throw error;
      }
    });
  },
};

/** Equal inputs establish identity, but a build receipt does not establish diagnostic coverage. */
export function settlePreflight(preflight: any, buildSucceeded: boolean, builtIdentity?: string | null) {
  if (!preflight?.errors || !buildSucceeded) return preflight;
  const sourceMatch = !!preflight.source_identity && preflight.source_identity === builtIdentity;
  return { ...preflight, source_match: sourceMatch, note: sourceMatch
    ? "The SDK build passed its requested task. The build receipt does not establish which static findings it covered; report_artifact retains the original diagnostics."
    : "The static findings could not be matched to the compiled source snapshot; report_artifact retains the original diagnostics." };
}

defineJob<BuildInput>({
  kind: "build",
  steps: [preflightStep, buildStep],
  summarize: (o) => ({ ...o.build, preflight: settlePreflight(o.preflight, true, o.build.source_identity) }),
});

interface RunInput extends BuildInput {
  target?: string; module?: string; ability?: string; hot_reload?: boolean; hot_reload_module?: string | string[]; skip_build?: boolean; uninstall_first?: boolean;
  assert?: { visible?: Record<string, unknown>; hidden?: Record<string, unknown>; timeout_ms?: number };
  /** ui_flow id replayed right after launch (lands on the page being worked on) */
  then_flow?: string; flow_variables?: Record<string, string>;
  /** auto (default): quick-fix the running app when provably equivalent; full: always build + install */
  run_mode?: "auto" | "full";
}

/* ---------------------------- auto hot reload ---------------------------- */

/** Iterating = a previous full deploy of this project to this device within this window. */
const ITERATING_MS = 2 * 3600 * 1000;
/** Test hosts and CI can disable the automatic quick-fix path entirely (DEVECO_AUTO_HOT=0). */
const autoHotEnabled = () => process.env.DEVECO_AUTO_HOT !== "0";
// Release/other build modes are never quick-fixed: only debug builds were baselined.
const autoMode = (input: RunInput) => autoHotEnabled() && input.run_mode !== "full" && !input.signing_config && !input.debug_line && !input.hot_reload && !input.uninstall_first && !input.skip_build && (!input.mode || input.mode === "debug");
const wentHot = (ctx: { outputs: Record<string, any> }) => ctx.outputs.hot?.path === "hot_reload";
const relaunchOnly = (ctx: { outputs: Record<string, any> }) => ctx.outputs.hot?.path === "relaunch";
/** Wrap a deploy step so it is skipped when the quick fix already updated the app (or nothing changed). */
function unlessHot(step: Step<RunInput>): Step<RunInput> {
  // An unchanged project still relaunches (the caller asked to run it), but neither builds nor installs.
  const skip = (ctx: { outputs: Record<string, any> }) => wentHot(ctx) || (relaunchOnly(ctx) && step.id !== "launch");
  return { ...step, when: (ctx) => !skip(ctx) && (step.when ? step.when(ctx) : true) };
}

async function hotContext(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal }) {
  const { externalModuleRoots, projectFor } = await import("./domains/project.js");
  const { stateDir } = await import("./core/config.js");
  const hp = await import("./domains/hotpath.js");
  const { project } = await projectFor(ctx.input);
  const target = ctx.outputs.target.target as string;
  const entryName = (ctx.outputs.select.modules as string[]).find((n) => project.modules.find((m) => m.name === n)?.type === "entry");
  const module = project.modules.find((m) => m.name === (ctx.input.module ?? entryName));
  const modules = project.modules.filter((m) => (ctx.outputs.select.modules as string[]).includes(m.name))
    .map(({ name, target }) => ({ name, target }));
  const file = hp.stateFile(stateDir(), project.root, target);
  return { hp, project, target, module, modules, file, externalModules: externalModuleRoots(project) };
}

const hotStep = {
  id: "hot",
  when: (ctx: { input: RunInput }) => autoMode(ctx.input),
  async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal; log(m: string): void }) {
    const { hp, project, target, module, modules, file, externalModules } = await hotContext(ctx);
    const state = hp.readState(file);
    if (!module || !project.bundleName) return { path: "full", fallback_reason: "no entry module to quick-fix" };
    if (!state?.install || !state.build_identity)
      return { path: "full", fallback_reason: "no quick-fix baseline yet (recorded from the second deploy on)" };
    const { installStamp, pidOf } = await import("./domains/device.js");
    const [install, pid] = await Promise.all([installStamp(target, project.bundleName, ctx.signal), pidOf(target, project.bundleName, ctx.signal)]);
    const { scanInputs } = await import("./domains/input-scan.js");
    let observed;
    try {
      observed = await scanInputs({ kind: "hot", project: project.root, externalModules }, ctx.signal);
    } catch (error) {
      ctx.signal.throwIfAborted();
      return { path: "full", fallback_reason: `Build input identity is unverified: ${String(error)}` };
    }
    const decision = hp.decideHot(state, { target, install, running: !!pid, ...observed, product: project.product, module: module.name, moduleTarget: module.target, modules, moduleRel: path.relative(project.root, module.root).replaceAll("\\", "/") });
    if (!decision.hot && decision.unchanged) {
      // Same code, same installed copy: skip build + install; the launch step restarts it (fresh state).
      return { path: "relaunch", note: "No changes since the last deploy: relaunched the installed app" };
    }
    if (!decision.hot) return { path: "full", fallback_reason: decision.reason };
    const started = Date.now();
    try {
      const { applyHotReload } = await import("./domains/hotreload.js");
      const { mainAbility } = await import("./domains/project.js");
      // restart: build_run means "a freshly launched app with the new code" — a page whose build() already
      // ran would otherwise keep showing the old UI (seen in the e2e gesture page test).
      const ability = ctx.input.ability ?? mainAbility(project, module.name).ability;
      const applied = await applyHotReload(project, module.name, ctx.signal, ctx.log, { target: ctx.outputs.target.target, files: decision.files.map((f) => path.join(project.root, f)), restart: true, ability });
      await hp.writeState(file, { ...state!, sources: observed.sources });
      if (applied.launch && !applied.launch.started) {
        // The patched code crashes on startup: same diagnosis as a normal deploy.
        const { crashSummary } = await import("./domains/diagnose.js");
        const crash = applied.launch.crashed ? await crashSummary(target, project.bundleName, applied.launch.new_crash_logs, ctx.input.project, ctx.signal) : undefined;
        invariant(false, "LAUNCH_FAILED", applied.launch.crashed ? "App crashed on startup after the quick fix" : "App process is not running after the quick fix",
          { path: "hot_reload", files: applied.files, ...applied.launch, ...(crash ? { crash } : {}) },
          crash?.source?.length ? `Fix ${crash.source[0]!.file}:${crash.source[0]!.line} (see crash.source), then build_run again` : applied.launch.crashed ? "Run diagnose action=crash to see the crash report" : applied.launch.hint);
      }
      return { path: "hot_reload", files: applied.files, elapsed_ms: Date.now() - started, ...(applied.launch ? { launch: applied.launch } : {}) };
    } catch (error) {
      // The new code itself crashes: a full deploy would crash the same way. Report it.
      if ((error as { code?: string }).code === "LAUNCH_FAILED") throw error;
      // Anything the quick fix cannot do (compile error, unsupported change, device refused) -> real deploy.
      ctx.log(`hot reload failed, deploying normally: ${(error as Error).message}`);
      await hp.writeState(file, { ...state!, install: "" }); // the next deploy re-records a baseline
      return { path: "full", fallback_reason: `quick fix failed: ${(error as Error).message.slice(0, 200)}` };
    }
  },
};

/** After a full deploy in auto mode: record the quick-fix baseline once the user is iterating. */
const baselineStep = {
  id: "baseline",
  when: (ctx: { input: RunInput; outputs: Record<string, any> }) => autoMode(ctx.input) && !wentHot(ctx) && !relaunchOnly(ctx),
  async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal; log(m: string): void }) {
    try {
      const { hp, project, target, module, modules, file } = await hotContext(ctx);
      if (!module || !project.bundleName || !["entry", "feature"].includes(module.type)) return { recorded: false };
      const previous = hp.readState(file);
      const iterating = !!previous?.last_full && Date.now() - previous.last_full < ITERATING_MS;
      const base = { product: project.product, moduleTarget: module.target, module: module.name, modules, moduleRoot: module.root, target, last_full: Date.now() };
      const issue = ctx.outputs.build?.hot_input_issue ?? ctx.outputs.shared_package?.hot_input_issue;
      if (issue) {
        await hp.writeState(file, { ...base, install: "", sources: {}, inputs: {} });
        return { recorded: false, error: issue };
      }
      if (!iterating) {
        // First deploy: remember it; the baseline compile is only paid when a second deploy follows.
        await hp.writeState(file, { ...base, install: "", sources: {}, inputs: {} });
        return { recorded: false, note: "next build_run records the quick-fix baseline" };
      }
      const started = Date.now();
      const { recordBaseline } = await import("./domains/hotreload.js");
      // Invalidate the previous shortcut before attempting a baseline for a new installation.
      await hp.writeState(file, { ...base, install: "", sources: {}, inputs: {} });
      const receipt = await recordBaseline(project, module.name, project.bundleName, target, ctx.signal, ctx.outputs.install?.package_files, { installed: ctx.outputs.install?.stamp });
      await hp.writeState(file, { ...base, install: receipt.install, build_identity: receipt.identity, ...receipt.snapshot });
      return { recorded: true, elapsed_ms: Date.now() - started, note: "later build_run calls quick-fix code changes of this module in seconds" };
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`baseline not recorded: ${(error as Error).message}`);
      return { recorded: false, error: (error as Error).message.slice(0, 200) };
    }
  },
};

/** After launch: walk a saved flow to the target page (attach: the app was just started). */
const flowStep = {
  id: "flow",
  effect: true, replay: false as const,
  when: (ctx: { input: RunInput }) => !!ctx.input.then_flow,
  async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal; log(m: string): void }) {
    const { replayFlow } = await import("./domains/flows.js");
    const { deviceInfo } = await import("./domains/device.js");
    const target = ctx.outputs.target.target as string;
    const screen = ctx.outputs.target.screen ?? (await deviceInfo(target, ctx.signal).catch(() => undefined))?.screen;
    try {
      return await replayFlow(ctx.input.project, ctx.input.then_flow!, target, ctx.input.flow_variables ?? {},
        { attach: true, screen: screen ? { w: screen.width, h: screen.height } : undefined }, ctx.signal, ctx.log);
    } catch (error) {
      // The app is installed and running: a flow that no longer matches the UI must not fail the deploy.
      const e = error as { code?: string; message: string; details?: unknown };
      return { flow: ctx.input.then_flow, passed: false, error: { code: e.code, message: e.message, details: e.details },
        hint: "The app is deployed; the flow did not reach its page. Inspect with ui observe, then update the flow (ui act steps + save_flow)" };
    }
  },
};

/** Validate an explicitly requested baseline before changing the installed app. Recheck on job resume. */
async function deploymentInputs(ctx: Pick<StepContext<RunInput>, "input" | "outputs" | "signal">) {
  const issue = ctx.outputs.build?.hot_input_issue ?? ctx.outputs.shared_package?.hot_input_issue;
  invariant(!ctx.input.hot_reload || !issue, "BASELINE_INCOMPATIBLE", "Build inputs could not be verified before installation",
    { reason: issue, installed: false }, "Resolve the reported input and rebuild, or deploy without hot_reload");
  const { buildOutputs } = await import("./domains/project.js");
  const { project } = await projectOf(ctx.input);
  // Only packages of the selected modules: never ship the watch HAP to a phone (or vice versa).
  const selected = project.modules.filter((m) => (ctx.outputs.select.modules as string[]).includes(m.name));
  const haps = ctx.outputs.build?.artifacts?.length
    ? (ctx.outputs.build.artifacts as { path: string; module?: string; sha256: string }[]).filter((a) => !a.module || selected.some((m) => m.name === a.module))
    : await buildOutputs(project, "assembleHap", selected.filter((m) => m.type !== "shared"));
  invariant(haps.length, "NOT_FOUND", `No built package for ${selected.map((m) => m.name).join(", ")}`, undefined,
    "Use run action=build_run, or project action=build modules=[...] first");
  // HSPs are only needed when this app actually has shared modules; ship the ones built for this product.
  const hsp = await buildOutputs(project, "assembleHsp", project.modules.filter((m) => m.type === "shared"));
  for (const name of [ctx.input.hot_reload_module ?? []].flat()) invariant([...haps, ...hsp].some((p) => p.module === name),
    "NOT_FOUND", `No package from this build for hot_reload_module ${name}`);
  const paths = [...new Set([...haps.map((p: { path: string }) => p.path), ...hsp.map((p) => p.path)])];
  const unsigned = paths.filter((p) => /-unsigned\.h[as]p$/.test(p));
  const { fileSha256 } = await import("./core/files.js");
  const package_files = ctx.input.hot_reload || ctx.input.debug_line || autoMode(ctx.input) ? await Promise.all(paths.map(async (path) => {
    const artifact = [...haps, ...hsp].find((p) => p.path === path)!;
    const sha256 = await fileSha256(path);
    invariant(sha256 === artifact.sha256, "CONFLICT", "Package changed before deployment", { path });
    return { path, module: artifact.module, sha256 };
  })) : undefined;
  if (ctx.input.hot_reload) {
    const hp = await import("./domains/hotpath.js");
    const identity = hp.hotIdentity(await hp.scanHotProject(project, ctx.signal));
    invariant(package_files?.every((pkg) => hp.matchesBuiltPackage(pkg, identity)), "BASELINE_INCOMPATIBLE",
      "The current inputs do not match every package receipt. Installation skipped", { installed: false },
      "Use run action=build_run hot_reload=true to build a fresh baseline");
  }
  return { project, paths, package_files, unsigned };
}

/**
 * Device first, then the modules that belong on it (phone vs watch entry), then build/install only those.
 * In auto mode a provable code-only change is quick-fixed instead (hot step) and the deploy steps are skipped.
 */
const runSteps = (build: boolean): Step<RunInput>[] => {
  const steps = baseRunSteps(build).map((s) => (["uninstall", "install", "launch"].includes(s.id) ? unlessHot(s) : s));
  const at = steps.findIndex((s) => s.id === "launch");
  return [...steps.slice(0, at + 1), ...(build ? [baselineStep as Step<RunInput>] : []), ...steps.slice(at + 1)];
};
const baseRunSteps = (build: boolean): Step<RunInput>[] => [
  {
    id: "target",
    async run(ctx: { input: RunInput; signal: AbortSignal }) {
      const { resolveTarget, deviceInfo, shell } = await import("./domains/device.js");
      const { inspectProject, runnableDeviceTypes } = await import("./domains/project.js");
      const types = (() => { try { return runnableDeviceTypes(inspectProject(ctx.input.project, ctx.input.product)); } catch { return undefined; } })();
      const target = await resolveTarget(ctx.input.target, ctx.signal, types);
      const info = await deviceInfo(target, ctx.signal).catch(() => ({ target }));
      const deviceType = (await shell(target, ["param", "get", "const.product.devicetype"], ctx.signal, 10000).catch(() => undefined))?.stdout.trim();
      return { ...info, target, device_type: deviceType && !/fail|error/i.test(deviceType) ? deviceType : undefined };
    },
  },
  {
    id: "select",
    async run(ctx: { input: RunInput; outputs: Record<string, any> }) {
      const { selectRunModules, localModuleDependencies } = await import("./domains/project.js");
      const { project, modules: names } = await projectOf(ctx.input);
      const explicit = names?.length ? names : ctx.input.module ? [ctx.input.module] : undefined;
      const { modules, reason } = selectRunModules(project, { modules: explicit, deviceType: ctx.outputs.target.device_type });
      const roots = new Set(modules);
      if (ctx.input.hot_reload_module) {
        const { patchableModule } = await import("./domains/hotreload.js");
        for (const name of [ctx.input.hot_reload_module].flat()) {
          const patched = project.modules.find((m) => m.name === name);
          invariant(patched && patchableModule(patched), "INVALID_INPUT", "hot_reload_module must name an entry, feature or shared module in this product", { module: name });
          invariant(patched.type === "shared" || modules.includes(patched), "INVALID_INPUT", "hot_reload_module must be included in the deployment", { module: name });
          roots.add(patched);
        }
      }
      const shared = build && project.modules.some((m) => m.type === "shared")
        ? [...roots, ...localModuleDependencies(project, [...roots], ["har", "shared"])].filter((m) => m.type === "shared").map((m) => m.name) : [];
      return { modules: modules.map((m) => m.name), reason, device_type: ctx.outputs.target.device_type ?? null, shared };
    },
  },
  ...(build ? [hotStep as Step<RunInput>, unlessHot(preflightStep as Step<RunInput>), unlessHot({
    ...buildStep,
    async run(ctx: StepContext<RunInput>) {
      return buildWithPreflight(ctx, async () => {
        const { buildProject } = await import("./domains/project.js");
        const { project } = await projectOf(ctx.input);
        // Build only the selected modules (hvigor pulls in their HAR/HSP dependencies itself).
        const input = { ...ctx.input, modules: ctx.outputs.select.modules };
        if (!ctx.input.hot_reload) return buildProject(project, input, ctx.signal, ctx.job_id).catch(async (error) => {
          const { buildFailureHints } = await import("./domains/diagnose.js");
          const details = (error as { details?: { diagnostics?: { code?: string; message: string }[] } }).details;
          if (details?.diagnostics) Object.assign(details, { hints: buildFailureHints(details.diagnostics) });
          throw error;
        });
        return buildProject(project, input, ctx.signal, ctx.job_id);
      });
    },
  }), unlessHot({
    id: "shared_package",
    when: ({ outputs }) => !!outputs.select.shared?.length,
    async run(ctx) {
      const { buildProject } = await import("./domains/project.js");
      const { project } = await projectOf(ctx.input);
      // assembleHap compiles HSP dependencies but does not necessarily package them.
      return buildProject(project, { ...ctx.input, task: "assembleHsp", modules: ctx.outputs.select.shared }, ctx.signal, ctx.job_id);
    },
  })] : []),
  {
    // `devecocli run --uninstall`: remove the installed app first (clean data / signature change).
    id: "uninstall",
    ...once,
    when: (ctx: { input: RunInput }) => !!ctx.input.uninstall_first,
    async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal }) {
      const { inspectProject } = await import("./domains/project.js");
      const { uninstall } = await import("./domains/device.js");
      const project = inspectProject(ctx.input.project, ctx.input.product);
      invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing");
      if (ctx.input.hot_reload) await deploymentInputs(ctx);
      return uninstall(ctx.outputs.target.target, project.bundleName, ctx.signal);
    },
  },
  {
    id: "install",
    ...once,
    async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal }) {
      const { install, installStamp } = await import("./domains/device.js");
      const { project, paths, package_files, unsigned } = await deploymentInputs(ctx);
      const installed = await install(ctx.outputs.target.target, paths, ctx.signal);
      const stamp = project.bundleName ? await installStamp(ctx.outputs.target.target, project.bundleName, ctx.signal) : undefined;
      return { ...installed, packages: paths.map((p) => p.split(/[\\/]/).pop()), package_files, stamp, ...(unsigned.length ? { unsigned: unsigned.length } : {}) };
    },

  },
  {
    id: "launch",
    async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal }) {
      const { mainAbility } = await import("./domains/project.js");
      const { launchAndCheck } = await import("./domains/device.js");
      const { project } = await projectOf(ctx.input);
      invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing");
      const entry = (ctx.outputs.select?.modules as string[] | undefined)?.find((n) => project.modules.find((m) => m.name === n)?.type === "entry");
      const main = mainAbility(project, ctx.input.module ?? entry);
      const result = await launchAndCheck(ctx.outputs.target.target, project.bundleName, ctx.input.ability ?? main.ability, main.module, ctx.signal);
      if (!result.started) {
        // Diagnose right here: crash kind, message, the project's own frames with code, likely causes.
        const { crashSummary } = await import("./domains/diagnose.js");
        const crash = result.crashed ? await crashSummary(ctx.outputs.target.target, project.bundleName, result.new_crash_logs, ctx.input.project, ctx.signal) : undefined;
        invariant(false, "LAUNCH_FAILED", result.crashed ? "App crashed on startup" : "App process is not running after launch", { ...result, ...(crash ? { crash } : {}) },
          crash?.source?.length ? `Fix ${crash.source[0]!.file}:${crash.source[0]!.line} (see crash.source), then build_run again` : result.crashed ? "Run diagnose action=crash to see the crash report" : result.hint);
      }
      if (ctx.input.hot_reload) {
        const { recordBaseline } = await import("./domains/hotreload.js");
        try {
          await recordBaseline(project, ctx.input.hot_reload_module ?? main.module, project.bundleName, ctx.outputs.target.target, ctx.signal, ctx.outputs.install?.package_files,
            { installed: ctx.outputs.install?.stamp, debugLine: ctx.input.debug_line, launch: { module: main.module, ability: ctx.input.ability ?? main.ability } });
        } catch (error) {
          ctx.signal.throwIfAborted();
          const failure = errorResult(error);
          throw new ToolError(failure.code, failure.message, { ...failure.details, installed: true, launched: true, baseline: false },
            failure.hint ?? "App installed and launched. Fix the reported issue before using hot reload.");
        }
      }
      return result;
    },
  },
  flowStep,
  {
    id: "assert",
    when: (ctx: { input: RunInput }) => !!ctx.input.assert,
    async run(ctx: { input: RunInput; outputs: Record<string, any>; signal: AbortSignal }) {
      const { waitFor } = await import("./domains/ui.js");
      const a = ctx.input.assert!;
      const selector = (a.visible ?? a.hidden) as import("./domains/ui.js").Selector;
      const verdict = await waitFor(ctx.outputs.target.target, selector, a.visible ? "visible" : "hidden", a.timeout_ms ?? 8000, ctx.signal, true);
      invariant(verdict.passed, "ASSERTION_FAILED", "UI assertion failed after launch", verdict, "Inspect with ui observe");
      return verdict;
    },
  },
];

const runSummary = (o: Record<string, any>) => ({
  device: o.target?.target, modules: o.select?.modules, module_selection: o.select?.reason,
  ...(o.hot ? { path: o.hot.path, ...(o.hot.fallback_reason ? { fallback_reason: o.hot.fallback_reason } : {}), ...(o.hot.note ? { note: o.hot.note } : {}), ...(o.hot.path === "hot_reload" ? { hot_reload: { files: o.hot.files, elapsed_ms: o.hot.elapsed_ms, note: "Quick-fixed the installed app (no rebuild/reinstall) and relaunched it with the new code" } } : {}) } : {}),
  ...(o.baseline?.recorded || o.baseline?.error ? { baseline: o.baseline } : {}), build: o.build ? {
    artifacts: [...(o.build.artifacts ?? []), ...(o.shared_package?.artifacts ?? [])].map((a: { path: string }) => a.path),
    elapsed_ms: o.build.elapsed_ms + (o.shared_package?.elapsed_ms ?? 0), warnings: o.build.warnings,
    ...(o.build.device_compat ? { device_compat: o.build.device_compat } : {}),
  } : undefined,
  installed: o.install, launch: o.hot?.launch ?? o.launch, ...(o.flow ? { flow: o.flow } : {}), assert: o.assert ?? undefined,
  ...(o.preflight ? { preflight: settlePreflight(o.preflight, !!o.build, o.build?.source_identity) } : {}),
});
defineJob<RunInput>({ kind: "build_run", steps: runSteps(true), summarize: runSummary });
defineJob<RunInput>({ kind: "deploy", steps: runSteps(false), summarize: runSummary });

singleStepJob<Parameters<typeof import("./domains/ark-debug.js").startArkDebug>[0]>("ark_debug_start", "start", async (ctx) =>
  (await import("./domains/ark-debug.js")).startArkDebug(ctx.input, ctx.signal, ctx.job_id), once);

singleStepJob<{ project: string; target?: string; id: string; variables: Record<string, string>; repair: boolean; snapshot?: boolean }>("flow_replay", "replay", async (ctx) => {
  const { resolveTarget, deviceInfo } = await import("./domains/device.js");
  const { replayFlow } = await import("./domains/flows.js");
  const target = await resolveTarget(ctx.input.target, ctx.signal);
  const info = await deviceInfo(target, ctx.signal);
  const screen = info.screen ? { w: info.screen.width, h: info.screen.height } : undefined;
  const result = await replayFlow(ctx.input.project, ctx.input.id, target, ctx.input.variables, { repair: ctx.input.repair, screen }, ctx.signal, ctx.log);
  if (!ctx.input.snapshot) return result;
  // The page the flow proved it reached, compared with how it looked last time.
  const { visualCheck } = await import("./domains/visual.js");
  const visual = await visualCheck(target, { project: ctx.input.project, name: `flow-${ctx.input.id}` }, { model: info.model ?? info.name ?? target, size: screen }, ctx.signal)
    .catch((e: Error) => ({ error: e.message }));
  return { ...result, visual };
}, once);

singleStepJob<import("./domains/layout.js").LayoutInput>("layout_check", "check", async (ctx) =>
  (await import("./domains/layout.js")).layoutCheck(ctx.input, ctx.signal, ctx.log, ctx.job_id));

singleStepJob<{ version?: string; source?: string; force?: boolean }>("kb_update", "update", async (ctx) =>
  (await import("./domains/knowledge.js")).update(ctx.input, ctx.signal));

// Each remote mutation has its own durable intent/receipt. Import the signing domain lazily.
const autoDomain = () => import("./domains/sign-auto.js");
defineJob<import("./domains/sign-auto.js").AutoInput>({
  kind: "auto_sign",
  steps: [
    { id: "prepare", run: async (ctx) => (await autoDomain()).prepare(ctx) },
    { id: "certificate", ...once, run: async (ctx) => (await autoDomain()).certificate(ctx), reconcile: async (ctx) => (await autoDomain()).reconcileCertificate(ctx) },
    { id: "devices", when: (ctx) => ctx.input.type !== "release", run: async (ctx) => (await autoDomain()).devices(ctx) },
    { id: "profile", ...once, run: async (ctx) => (await autoDomain()).profile(ctx) },
    { id: "material", run: async (ctx) => (await autoDomain()).material(ctx) },
    { id: "commit", ...once, run: async (ctx) => (await autoDomain()).commit(ctx), reconcile: async (ctx) => (await autoDomain()).reconcileCommit(ctx) },
    { id: "release", run: async (ctx) => (await autoDomain()).release(ctx) },
  ],
  onFailure: async (ctx, error) => (await autoDomain()).compensate(ctx, error),
  summarize: (o) => o.commit,
});

// Test and verify effects are never blindly replayed after an interrupted SDK/device action.
singleStepJob<import("./domains/project-test.js").ProjectTestInput>("project_test", "tests", async (ctx) =>
  (await import("./domains/project-test.js")).runProjectTests(ctx.input, ctx.signal, ctx.job_id), once);
singleStepJob<import("./domains/memory-profiler.js").MemoryProfileOptions>("memory_profile", "analyze", async (ctx) =>
  (await import("./domains/memory-profiler.js")).analyzeMemory(ctx.input, ctx.signal, ctx.job_id));
singleStepJob<import("./domains/profiler.js").ProfileOptions & { target?: string; capture?: import("./domains/memory-capture.js").CaptureKind }>("device_profile", "profile", async (ctx) => {
  const target = ctx.input.target ?? await (await import("./domains/device.js")).resolveTarget(ctx.input.target, ctx.signal);
  if (ctx.input.capture) return (await import("./domains/memory-capture.js")).captureMemory(target, ctx.input.capture, ctx.input.bundle, ctx.input.seconds, ctx.signal, ctx.job_id);
  return (await import("./domains/profiler.js")).profileColdStart(target, ctx.input, ctx.signal, ctx.job_id);
}, once);
singleStepJob<import("./domains/verify.js").VerifyInput>("verify", "verify", async (ctx) =>
  (await import("./domains/verify.js")).runVerification(ctx.input, ctx.signal, ctx.job_id), once);
