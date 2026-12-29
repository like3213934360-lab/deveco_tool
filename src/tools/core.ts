import { previewFields, validatePreview } from "../domains/preview-input.js";
import { lspOperations, debugContract, debugParameters, debugOps, foregroundGuide } from "../core/action-fields.js";
import { z } from "zod";
import { assertSchema } from "../domains/ui-input.js";
import { errorResult, invariant } from "../core/errors.js";
import { startAndWait } from "./jobs.js";
import { fields, MAX_WAIT_MS, tool } from "../registry.js";

export const doctorTool = tool({
  name: "doctor",
  title: "Environment check",
  readOnly: true,
  description: "SDK/devices/project/logins. video: HOScrcpy. MCP version/build_id offline: server_only=true.",
  schema: z.object({
    project: fields.project.optional(),
    target: fields.target,
    video: z.boolean().optional(),
    server_only: z.boolean().optional().describe("Only the running server version, build_id and Node version. Omit project, target, video and remote. No SDK, HDC or login checks."),
    remote: z.boolean().optional().describe("Check online KB version"),
  }),
  async handler(input, ctx) {
    const { doctor, serverIdentity } = await import("../domains/doctor.js");
    if (input.server_only) {
      invariant(!input.project && !input.target && !input.video && !input.remote, "INVALID_INPUT",
        "Use server_only alone to identify the loaded MCP without environment checks");
      return { server: serverIdentity() };
    }
    const result = await doctor(input, ctx.signal);
    return input.video ? { ...result, video: await (await import("../domains/mirror-device.js")).mirrorDiagnosis() } : result;
  },
});

export const projectTool = tool({
  name: "project",
  focused: "preview: SDK variants/preview_steps. verify files|changed_only+base: verdict/coverage. build: keep preflight on. instrument erases data, instrument_check offline. import_page needs review_sha256.",
  title: "Local preview, verification and builds",
  description: [
    "Layout → preview: local SDK ArkUI page/@Preview. Batch variants (id,page,theme,device), images=overview. preview_steps tap/resize. After edits session=refresh + session_id replays steps.",
    "verify: diagnostics + registered pages locally. Narrow via files or changed_only+base. Check verdict/coverage. Optional plan, output.",
    "info/templates/clean/sync/create(app_name,bundle_name). build restores signing_config. Build already checks edited files: no code check first.",
    "Fullscreen: await setWindowLayoutFullScreen(true) in UIAbility.onWindowStageCreate before loadContent. V2 API 23+: @Env(SystemProperties.WINDOW_AVOID_AREA) vp. Inset once.",
    "test instrument needs allow_data_reset. entries/stop_daemon. export_page: HTML source.viewport, fullscreen + system_bars for window_setup. Inspect without output, export to new dir. Review candidate_page/themes. import_page: plan, review_sha256 applies.",
    "request_key/wait: sync/build/preview/clean/test/verify/export_page/testing start/install/update only.",
  ].join(" "),
  schema: z.object({
    action: z.enum(["info", "templates", "create", "sync", "build", "preview", "clean", "test", "testing", "verify", "entries", "stop_daemon", "export_page", "import_page"]),
    operation: z.enum(["services", "install", "update", "start", "status", "stop", "report"]).optional(),
    service: z.string().optional(),
    task_id: z.string().optional(),
    update_service: z.boolean().optional(),
    project: fields.project.optional(),
    product: fields.product,
    modules: fields.modules,
    ...previewFields,
    execution_mode: z.enum(["module", "project"]).optional(),
    kind: z.enum(["local", "instrument", "instrument_check"]).optional().describe("instrument_check builds and verifies both HAPs without a device. instrument repeats this before reset."),
    scope: z.array(z.string()).min(1).max(100).optional().describe("test: suite[#method]; does not isolate entry imports"),
    coverage: z.boolean().optional(),
    sync: z.boolean().optional().describe("test: explicitly sync dependencies before compiling"),
    target: fields.target,
    timeout_ms: z.number().int().min(1000).max(1800000).optional().describe("test only. Default 600000"),
    allow_data_reset: z.boolean().optional().describe("instrument: required; SDK uninstalls app and erases its data"),
    expected_tests: z.number().int().min(1).optional(),
    plan: z.string().optional().describe("Plan path"),
    review_sha256: z.string().optional(),
    output: z.string().optional().describe("export_page: omit to inspect"),
    files: z.array(z.string().trim().min(1)).min(1).max(200).optional().describe("verify: local changed source paths"),
    changed_only: z.boolean().optional(),
    base: z.string().optional().describe("changed_only Git base ref"),
    baseline_mode: z.enum(["compare", "record"]).optional(),
    allow_commands: z.boolean().optional().describe("Permit reviewed commands"),
    task: z.enum(["assembleHap", "assembleHar", "assembleHsp", "assembleApp", "compileNative"]).optional().describe("build: assembleHap default; compileNative: clangd inputs"),
    mode: z.string().optional().describe("Default debug"),
    signing_config: z.string().min(1).max(128).optional().describe("build: temporary signingConfig selection"),
    debug_line: z.boolean().optional().describe("Hvigor debugLine"),
    clean: z.boolean().optional(),
    preflight: z.boolean().optional().describe("Keep on for builds. Only disable when explicitly requested. Check result.preflight.scope."),
    app_name: z.string().optional(),
    template: z.enum(["empty-ability", "native-cpp"]).optional().describe("Default: empty-ability"),
    bundle_name: z.string().optional(),
    sdk_version: z.string().optional().describe("Default: installed SDK"),
    target_api: z.number().int().optional(),
    compatible_api: z.number().int().optional(),
    device_types: z.array(z.enum(["phone", "tablet", "2in1", "car", "wearable", "tv"])).min(1).optional().describe("Default phone"),
    merge: z.boolean().optional().describe("Keep existing files at create"),
    request_key: fields.requestKey,
    wait: fields.wait,
  }),
  params: {
    testing: ["operation", "service", "plan", "target", "task_id", "update_service", "request_key", "wait"],
    templates: [],
    info: ["project", "product"], entries: ["project", "product"], stop_daemon: ["project", "product"],
    preview: ["project", "product", "modules", ...Object.keys(previewFields), "request_key", "wait"],
    export_page: ["project", "product", "plan", "output", "request_key", "wait"],
    import_page: ["project", "product", "plan", "review_sha256"],
    test: ["project", "product", "kind", "modules", "scope", "coverage", "sync", "target", "timeout_ms", "allow_data_reset", "expected_tests", "request_key", "wait"],
    verify: ["project", "product", "files", "plan", "output", "target", "changed_only", "base", "baseline_mode", "allow_commands", "request_key", "wait"],
    create: ["project", "app_name", "bundle_name", "template", "sdk_version", "target_api", "compatible_api", "device_types", "merge"],
    sync: ["project", "product", "request_key", "wait"],
    build: ["project", "product", "modules", "task", "mode", "signing_config", "debug_line", "clean", "preflight", "request_key", "wait"],
    clean: ["project", "product", "modules", "execution_mode", "wait", "request_key"],
  },
  async handler(input, ctx) {
    if (input.action === "testing") {
      const testing = await import("../domains/testing-console.js");
      const { operation, service, task_id, plan, target, update_service, request_key, wait } = input;
      if (operation === "install" || operation === "update") {
        invariant(service && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(service) && !plan && !target && !task_id && update_service === undefined,
          "INVALID_INPUT", "Testing service maintenance requires one service key");
        return startAndWait("testing_service", { operation, service }, request_key, wait, ctx.signal);
      }
      invariant(service === undefined, "INVALID_INPUT", "service is only used for install or update");
      if (operation === "start") {
        invariant(plan && target && !task_id, "INVALID_INPUT", "Testing start requires a vendor JSON plan and one exact target");
        const selected = await (await import("../domains/device.js")).resolveTarget(target, ctx.signal);
        const params = testing.testingPlan(plan, selected);
        return startAndWait("testing_run", { target: selected, params, update_service }, request_key, wait, ctx.signal);
      }
      invariant(!plan && !target && update_service === undefined && !request_key && wait === undefined, "INVALID_INPUT", "These options apply only to Testing start");
      if (operation === "services" && !task_id) return testing.testingServices(ctx.signal);
      invariant(task_id && (operation === "status" || operation === "stop" || operation === "report"), "INVALID_INPUT", "Choose services, start, or status/stop/report with task_id");
      return testing.testingTask(operation, task_id, ctx.signal);
    }
    const project = await import("../domains/project.js");
    if (input.action === "templates") return { templates: project.projectTemplates, default: project.projectTemplates[0] };
    invariant(input.project, "INVALID_INPUT", "project is required");
    switch (input.action) {
      case "stop_daemon": return (await import("../domains/hotreload.js")).stopDaemon(project.inspectProject(input.project, input.product), ctx.signal);
      case "entries": return (await import("../domains/entries.js")).entryGraph(input.project, input.product);
      case "preview": {
        const { action, request_key, wait, ...options } = input;
        const args = { ...options, project: input.project };
        validatePreview(args);
        const { preparePreview } = await import("../domains/preview.js");
        return startAndWait("preview", await preparePreview(args, ctx.signal), request_key, wait ?? 20000, ctx.signal);
      }
      case "export_page": {
        invariant(input.plan && input.output !== "", "INVALID_INPUT", "export_page requires a design plan");
        const { project, product, plan, output, request_key, wait } = input;
        return startAndWait("export_page", { project, product, plan, output }, request_key, wait, ctx.signal);
      }
      case "import_page": {
        invariant(input.plan && (input.review_sha256 === undefined || /^[a-f0-9]{64}$/.test(input.review_sha256)), "INVALID_INPUT", "import_page requires a plan path and optional preview review_sha256");
        const { importPage } = await import("../domains/page-import.js");
        return importPage(project.inspectProject(input.project, input.product), input.plan, input.review_sha256, ctx.signal);
      }
      case "test":
        invariant(input.kind, "INVALID_INPUT", "test requires kind=local|instrument_check|instrument");
        return startAndWait("project_test", input, input.request_key, input.wait, ctx.signal);
      case "verify": {
        const { prepareVerification } = await import("../domains/verify.js");
        const jobInput = await prepareVerification({ ...input, project: input.project }, ctx.signal);
        return startAndWait("verify", jobInput, input.request_key, input.wait ?? 20000, ctx.signal);
      }
      case "info":
        return project.projectInfo(project.inspectProject(input.project, input.product));
      case "create": {
        invariant(input.app_name && input.bundle_name, "INVALID_INPUT", "create needs app_name and bundle_name");
        return project.createProject({ ...input, project: input.project, app_name: input.app_name, bundle_name: input.bundle_name });
      }
      case "clean":
        return startAndWait("project_clean", input, input.request_key, input.wait, ctx.signal);
      case "sync":
        return startAndWait("sync", { project: input.project, product: input.product }, input.request_key, input.wait, ctx.signal);
      case "build":
        return startAndWait("build", { project: input.project, product: input.product, modules: input.modules, task: input.task, mode: input.mode, signing_config: input.signing_config, debug_line: input.debug_line, clean: input.clean, preflight: input.preflight ?? true }, input.request_key, input.wait, ctx.signal);
    }
  },
});

const wantSchema = z.object({
  uri: z.string().max(4096).optional(),
  action: z.string().max(256).optional(),
  parameters: z.record(z.string(), z.union([z.string().max(4096), z.number().int(), z.boolean()])).optional(),
}).strict().optional();

export const runTool = tool({
  name: "run",
  focused: "build_run auto: path,selection_reason. deploy packages. Both: smart=auto + reviewed then_flow or assert. launch(project,target): no wait/restart. restart: patch only. uninstall erases data.",
  title: "Deploy and launch",
  description: [
    "build_run: check edited files, build/install/launch/crash; no code check first. Restores signing_config.",
    "run_mode=auto: first build_run on the same device deploys. A second automatic full deploy within two hours can record a baseline. Check path, selection_reason and baseline.recorded. Later runs may patch or only relaunch. run_mode=full always builds and installs.",
    "then_flow=<id>: replay after launch; assert then verifies the final screen. Check ui_flow show before reuse. Use smart=auto only with then_flow and/or assert. deploy uses latest packages.",
    "launch: project/product/target/module/ability/want only; stop/uninstall: project/product/target. wait/request_key: build_run/deploy only. hot_reload=true saves baseline after successful launch. patch HQF: restart=auto keeps PID only for verified inline onClick literals. reset_patch restores baseline, keeps data, checks patch=0.",
  ].join(" "),
  schema: z.object({
    action: z.enum(["build_run", "deploy", "launch", "stop", "uninstall", "patch", "reset_patch"]),
    project: fields.project,
    product: fields.product,
    modules: fields.modules,
    target: fields.target,
    mode: z.string().optional(),
    signing_config: z.string().min(1).max(128).optional().describe("Temporary signingConfig; full build"),
    debug_line: z.boolean().optional().describe("Hvigor debugLine; inherited by patches"),
    module: z.string().optional().describe("Launch module (default entry)"),
    ability: z.string().optional().describe("Launch ability (default module mainElement)"),
    want: wantSchema.describe("launch: URI/action and typed Want parameters"),
    assert: assertSchema.optional(),
    files: z.array(z.string().min(1)).min(1).max(500).optional().describe("patch: code/rawfile/resfile, omit for auto-detection"),
    restart: z.union([z.boolean(), z.literal("auto")]).optional().describe("patch: relaunch after patching (default false), or auto for verified click-handler edits"),
    hot_reload: z.boolean().optional().describe("Save a manual baseline for patch. Omit for automatic build_run selection."),
    hot_reload_module: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(16)]).optional(),
    skip_build: z.boolean().optional().describe("build_run: latest packages without building (=deploy)"),
    uninstall_first: z.boolean().optional().describe("build_run/deploy: uninstall first (erases app data)"),
    run_mode: z.enum(["auto", "full"]).optional().describe("build_run only"),
    then_flow: z.string().optional().describe("build_run/deploy: flow failure fails the job after launch"),
    smart: z.literal("auto").optional().describe("Guard then_flow and assert. Never accept prompts automatically."),
    flow_variables: z.record(z.string(), z.string()).optional().describe("then_flow: fill required variables from ui_flow show"),
    request_key: fields.requestKey,
    wait: fields.wait,
  }),
  params: {
    build_run: ["project", "product", "modules", "target", "mode", "signing_config", "debug_line", "run_mode", "module", "ability", "assert", "hot_reload", "hot_reload_module", "skip_build", "uninstall_first", "then_flow", "flow_variables", "smart", "request_key", "wait"],
    deploy: ["project", "product", "modules", "target", "module", "ability", "assert", "hot_reload", "hot_reload_module", "uninstall_first", "then_flow", "flow_variables", "smart", "request_key", "wait"],
    patch: ["project", "product", "target", "module", "files", "restart"],
    reset_patch: ["project", "product", "target", "module"],
    launch: ["project", "product", "target", "module", "ability", "want"],
    stop: ["project", "product", "target"],
    uninstall: ["project", "product", "target"],
  },
  async handler(input, ctx) {
    if (input.action === "build_run" || input.action === "deploy") {
      invariant(!input.hot_reload_module || input.hot_reload, "INVALID_INPUT", "hot_reload_module requires hot_reload=true");
      if (Array.isArray(input.hot_reload_module)) invariant(new Set(input.hot_reload_module).size === input.hot_reload_module.length,
        "INVALID_INPUT", "hot_reload_module must contain distinct names");
      invariant(!input.signing_config || !input.skip_build, "INVALID_INPUT", "signing_config cannot be used with skip_build");
      invariant(!input.debug_line || !input.skip_build, "INVALID_INPUT", "debug_line requires a build and cannot be used with skip_build");
      invariant(input.then_flow || !input.flow_variables, "INVALID_INPUT", "flow_variables requires then_flow");
      invariant(!input.smart || input.then_flow || input.assert, "INVALID_INPUT", "smart requires then_flow or assert");
      if (input.assert) (await import("../domains/ui-query.js")).validateSelector((input.assert.visible ?? input.assert.hidden)!);
      const revision = input.then_flow && (await import("../domains/flows.js")).prepareReplay(input.project, input.then_flow, input.flow_variables);
      return startAndWait(input.action === "build_run" && input.skip_build ? "deploy" : input.action,
        revision ? { ...input, _flow_hash: revision } : input, input.request_key, input.wait ?? 3000, ctx.signal);
    }
    const { inspectProject, deviceAbility, runnableDeviceTypes } = await import("../domains/project.js");
    const device = await import("../domains/device.js");
    const project = inspectProject(input.project, input.product);
    if (input.action === "patch" || input.action === "reset_patch") {
      const { applyHotReload, resetHotReload, hotReloadSelection } = await import("../domains/hotreload.js");
      // Recheck the pinned module and device after obtaining both locks.
      const { module, target } = await hotReloadSelection(project, input.module, input.target, ctx.signal);
      if (input.action === "reset_patch") return resetHotReload(project, module, target, ctx.signal);
      return applyHotReload(project, module, ctx.signal, () => {}, { target, files: input.files, restart: input.restart });
    }
    const target = await device.resolveTarget(input.target, ctx.signal, runnableDeviceTypes(project));
    invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing in AppScope/app.json5");
    if (input.action === "stop") { await device.forceStop(target, project.bundleName, ctx.signal); return { stopped: project.bundleName }; }
    if (input.action === "uninstall") return device.uninstall(target, project.bundleName, ctx.signal);
    const main = await deviceAbility(project, target, ctx.signal, input.module, input.ability);
    const launched = await device.launchAndCheck(target, project.bundleName, main.ability, main.module, ctx.signal, 3000, input.want);
    return device.requireLaunch(launched, target, project.bundleName, project.root, ctx.signal);
  },
});

export const codeTool = tool({
  name: "code",
  focused: "query: query=symbol OR text=nonblank literal. module|file|files[]. include_code excerpts. Full file: host read-only. lsp/debug need op. debug: attach(project,target) no wait/skip_build. start may deploy. status alone lists sessions. session_id: break_add, stack, vars, break_remove(query=breakpointId), resume, stop.",
  title: "Code checks & LSP",
  readOnly: false,
  openWorld: false,
  description: [
    "map: modules/paths/outline. query: query for one symbol/resource or text for a nonblank source expression or literal. Scope with module, file or files. Read whole files with the host's read-only viewer. impact lists importers/tests/flows. check: static files. For affected pages use project verify.",
    "origin: source candidates/Git blame. lint, api_scan, api_versions: compiler is the final judge. action=lsp requires op: status for indexing. lsp_restart resync=true.",
    "debug: start(project, module/ability); attach(project or bundle, target, optional pid), no wait/skip_build. Use session_id for break_add, stack, vars, resume, stop. cpu_profile: running main thread. output_path: NDJSON. break_add: file/line.",
  ].join(" "),
  schema: z.object({
    action: z.enum(["map", "query", "impact", "check", "lint", "api_scan", "api_versions", "lsp", "lsp_restart", "origin", "debug"]),
    project: fields.project.optional(),
    files: z.array(z.string()).max(200).optional().describe("query: 1-200 exact file paths, omit module and file. impact/check/api_scan/lsp diagnostics: check uses files, not file. Max 20 native files."),
    fix: z.boolean().optional(),
    product: fields.product,
    op: z.enum([...lspOperations, "start", ...debugOps]).optional(),
    direction: z.enum(["incoming", "outgoing"]).optional(),
    file: z.string().optional().describe("map/query: module/path. lint/lsp: one file (except workspace_symbols or status)"),
    symbol: z.string().optional(),
    line: z.number().int().min(1).optional().describe("1-based line (hint when symbol is given)"),
    column: z.number().int().min(1).optional().describe("1-based column (only without symbol)"),
    key: z.string().optional(),
    text: z.string().optional(),
    query: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
    include_code: z.boolean().optional().describe("query: declarations, resource values or literal source excerpts"),
    language: z.enum(["arkts", "cpp", "all"]).optional().describe("lsp: default by extension; lsp_restart: default all servers"),
    resync: z.boolean().optional(),
    wait: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
    modules: fields.modules,
    output_path: z.string().optional(),
    config_path: z.string().optional().describe("lint rules, default code-linter.json5"),
    incremental: z.boolean().optional().describe("lint: only uncommitted files"),
    from: z.string().optional(),
    to: z.string().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    target: fields.target,
    bundle: z.string().optional(),
    pid: z.number().int().min(1).max(2147483647).optional(),
    module: z.string().optional().describe("query: exact module name for this product from code.map, omit file and files. debug: declared module."),
    ability: z.string().optional(),
    session_id: z.string().optional(),
    frame: z.number().int().min(0).max(1000).optional(),
    thread: z.number().int().min(0).max(2147483647).optional(),
    seconds: z.number().int().min(1).max(10).optional().describe("cpu_profile: 1-10s, default 2"),
    skip_build: z.boolean().optional(),
    stop_at_entry: z.boolean().optional(),
    hit_count: z.string().min(1).max(9).optional(),
    disabled: z.boolean().optional(),
    all: z.boolean().optional(),
    break_kind: z.enum(["breakpoint", "logpoint", "all"]).optional(),
    log_level: z.enum(["debug", "info", "warn", "error"]).optional(),
    log_expression: z.string().optional(),
  }).superRefine((input, ctx) => {
    if (input.action === "debug") {
      const contract = debugContract(input.op);
      if (!contract) return ctx.addIssue({ code: "custom", path: ["op"], message: "Choose a code.debug op" });
      const extra = Object.keys(input).filter(key => key !== "action" && !contract.fields.includes(key));
      if (extra.length) ctx.addIssue({ code: "custom", path: [extra[0]!],
        message: "debug " + input.op + " does not use " + extra.join(", ") + ". Accepted: " + contract.fields.join(", ") });
      for (const field of contract.required) if (!input[field as keyof typeof input])
        ctx.addIssue({ code: "custom", path: [field], message: "debug " + input.op + " requires " + field });
      if (input.break_kind !== undefined && input.op === "break_remove" && !input.all)
        ctx.addIssue({ code: "custom", path: ["break_kind"], message: "break_remove with break_kind requires all=true" });
      if (input.op === "attach" && !input.project && (!input.bundle || input.product !== undefined || input.module !== undefined))
        ctx.addIssue({ code: "custom", path: ["project"], message: "Attach requires project or bundle. Pass product or module only with project" });
      if (input.op === "cpu_profile" && input.thread)
        ctx.addIssue({ code: "custom", path: ["thread"], message: "CPU profiling only supports the main thread. Omit thread or pass 0" });
      if (input.op === "status" && input.thread !== undefined && !input.session_id)
        ctx.addIssue({ code: "custom", path: ["session_id"], message: "Select a session before selecting its thread" });
      return;
    }
    if (input.action !== "api_scan") return;
    if (input.files && input.modules) ctx.addIssue({ code: "custom", message: "Pass API scan files or modules, not both" });
    if (input.files && (!input.files.length || input.files.some(f => !/\.(ets|c|cpp)$/.test(f))))
      ctx.addIssue({ code: "custom", path: ["files"], message: "API scan needs one or more .ets, .c or .cpp files" });
    if (input.modules && !input.modules.length)
      ctx.addIssue({ code: "custom", path: ["modules"], message: "API scan needs one or more modules" });
  }),
  params: {
    map: ["project", "product", "file", "query", "limit", "offset"],
    query: ["project", "product", "module", "file", "files", "query", "text", "limit", "offset", "include_code"],
    impact: ["project", "product", "files", "limit", "offset"],
    origin: ["project", "key", "text", "file", "line"],
    check: ["project", "files", "fix", "product"],
    lint: ["project", "file", "fix", "product", "config_path", "incremental", "output_path"],
    api_scan: ["project", "from", "to", "files", "modules", "output_path"],
    api_versions: ["project"],
    lsp: ["project", "op", "file", "files", "symbol", "line", "column", "query", "language", "limit", "direction", "product"],
    lsp_restart: ["project", "language", "resync", "product", "wait"],
    debug: debugParameters,
  },
  async handler(input, ctx) {
    if (input.action === "origin") { invariant(input.project, "INVALID_INPUT", "origin requires project"); return (await import("../domains/origin.js")).sourceOrigin(input.project, input, ctx.signal); }
    if (input.action === "debug") {
      if (input.op === "start") {
        const { project, product, target, module, modules, ability, bundle, output_path, skip_build, stop_at_entry } = input;
        return startAndWait("ark_debug_start", { project, product, target, module, modules, ability, bundle, output_path, skip_build, stop_at_entry }, undefined, input.wait, ctx.signal);
      }
      const { arkDebug, debugOps } = await import("../domains/ark-debug.js");
      const op = debugOps.find((action) => action === input.op);
      invariant(op, "INVALID_INPUT", "Pass an ArkTS debug operation");
      const project = op === "attach" && input.project
        ? (await import("../domains/project.js")).inspectProject(input.project, input.product) : undefined;
      return arkDebug({ ...input, op }, input.target, project, ctx.signal);
    }
    if (input.action === "map" || input.action === "query" || input.action === "impact") {
      invariant(input.project, "INVALID_INPUT", "Pass project");
      return (await import("../domains/codebase.js")).inspectCode(input.action, input.project, input, ctx.signal);
    }
    const code = await import("../domains/code.js");
    if (input.action === "api_versions") return { versions: code.apiVersions() };
    invariant(input.project, "INVALID_INPUT", "project is required");
    const project = input.project;
    switch (input.action) {
      case "check": {
        const cpp = input.files?.filter((f) => /\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+|ixx|inl|inc|tpp)$/i.test(f)) ?? [];
        if (cpp.length) {
          invariant(!input.fix, "INVALID_INPUT", "fix=true is only supported for ArkTS/TypeScript checks");
          invariant(cpp.length <= 20, "INVALID_INPUT", "Check accepts at most 20 native files per call");
          if (cpp.length === input.files!.length) return code.cppCheck(project, cpp, ctx.signal);
          const native = new Set(cpp);
          const arkts = await code.arktsCheck(project, input.files!.filter((file) => !native.has(file)), ctx.signal, false, { product: input.product });
          const c_cpp = await code.cppCheck(project, cpp, ctx.signal);
          return { errors: arkts.errors + c_cpp.errors, warnings: arkts.warnings + c_cpp.warnings, arkts, c_cpp };
        }
        return code.arktsCheck(project, input.files, ctx.signal, input.fix ?? false, { product: input.product });
      }
      case "lint":
        return code.codeLinter(project, { path: input.file, fix: input.fix, product: input.product, config_path: input.config_path, incremental: input.incremental, output_path: input.output_path }, ctx.signal);
      case "api_scan":
        return code.apiScan(project, { from: input.from, to: input.to, files: input.files, modules: input.modules, output_path: input.output_path }, ctx.signal);
      case "lsp_restart":
        if (input.resync) {
          invariant(!input.product || input.language === "arkts", "INVALID_INPUT", "product is supported only for ArkTS resync");
          return startAndWait("lsp_resync", { project, language: input.language ?? "all", product: input.product }, undefined, input.wait, ctx.signal);
        }
        invariant(input.wait === undefined && input.product === undefined, "INVALID_INPUT", "wait and product require resync=true");
        return code.restartLsp(project, input.language ?? "all");
      case "lsp":
        {
          if (input.op === "status") {
            invariant(Object.keys(input).every(k => ["action", "project", "product", "language", "op"].includes(k)), "INVALID_INPUT", "LSP status accepts project, product and language");
            return code.lspStatus(project, input.language, input.product);
          }
          const op = lspOperations.find((operation) => operation === input.op);
          invariant(op, "INVALID_INPUT", "Pass an LSP operation");
          return code.lsp({ project, product: input.product, action: op, file: input.file, files: input.files, symbol: input.symbol, line: input.line, column: input.column, query: input.query, language: input.language === "all" ? undefined : input.language, limit: input.limit, direction: input.direction }, ctx.signal);
        }
    }
  },
});

export const deviceTool = tool({
  name: "device",
  focused: foregroundGuide + " log=HiLog. shell read-only. sqlite: write for edits. profile start/heap. compare_perf before,after IDs. memory offline.",
  title: "Devices/logs/files",
  description: foregroundGuide + " Compare applications[].bundle in the result. list/info: devices. capabilities: live probes. action=log: HiLog; shell: one read-only command, no pipes/redirects. file: exists/delete only. action=sqlite: write=true to mutate; databases: RDBs; fixture: owned table. scenario: testing; trace: hitrace; profile: cold-start or capture=snapshot|allocation on a running bundle; compare_perf: profile/ui perf artifact IDs; profiler: info/status/clear_cache; memory: offline CLT (trace=htrace, tshandle=ZIP, jsleak=heap snapshot). app/font/clipboard/screen/system: operation. send/recv: files. location: coordinates/GPX. network_sim: start/stop, presets briefly enables and restores. playback: session_id/bundle; seek s.",
  schema: z.object({
    action: z.enum(["list", "info", "capabilities", "log", "shell", "sqlite", "send", "recv", "databases", "scenario", "fixture", "trace", "profile", "profiler", "compare_perf", "memory", "app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback"]),
    operation: z.enum(["background", "clear_data", "grant", "revoke", "prepare", "inspect", "cleanup", "list", "presets", "info", "foreground", "start", "stop", "uninstall", "install", "clear_cache", "exists", "delete", "read", "write", "clear", "size", "rotation", "rotate", "rotation_lock", "sleeptime", "viewmode", "wake", "sleep", "status", "time", "timezone", "unlock", "control_center", "notification_center", "set", "enable", "disable", "play", "pause", "next", "previous", "forward", "rewind", "seek"]).optional(),
    cpu: z.boolean().optional().describe("Cold launch: false for trace only, true requires CPU samples"),
    capture: z.enum(["snapshot", "allocation"]).optional().describe("ArkTS heap (API 24+) or nativeheap (API 26+, seconds=2..30)"),
    before: z.string().min(1).optional().describe("report_artifact or diagnostic_artifact"),
    after: z.string().min(1).optional().describe("matching second artifact ID"),
    ability: z.string().optional(),
    want: wantSchema,
    files: z.array(z.string()).min(1).max(64).optional().describe("HAP/HSP paths"),
    replace: z.boolean().optional().describe("default true"),
    user: z.number().int().min(0).optional().describe("OS user ID"),
    install_timeout: z.number().int().min(180).max(600).optional().describe("wait s"),
    text: z.string().max(16384).optional().describe("write text"),
    latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
    altitude: z.number().min(-10000).max(10000).optional(), speed: z.number().min(0).optional(), bearing: z.number().min(0).max(360).optional(),
    interval: z.number().int().min(1).max(3600).optional().describe("GPS interval s"),
    scenario_id: z.number().int().min(1).max(8).optional().describe("preset ID"),
    up_bandwidth: z.number().positive().optional(), down_bandwidth: z.number().positive().optional(),
    up_latency: z.number().int().min(0).optional(), down_latency: z.number().int().min(0).optional(),
    up_drop: z.number().min(0).max(1).optional(), down_drop: z.number().min(0).max(1).optional(),
    session_id: z.string().min(1).max(256).optional(), position_seconds: z.number().min(0).max(Number.MAX_SAFE_INTEGER / 1000).optional(),
    value: z.union([z.string().max(256), z.number().int(), z.boolean()]).optional().describe("Set value; omit=query"),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    wait: fields.wait,
    request_key: fields.requestKey,
    permission: z.string().optional(),
    allow_data_reset: z.boolean().optional(),
    fixture_id: z.string().optional(),
    rows: z.array(z.record(z.string(), z.string())).min(1).max(500).optional(),
    seconds: z.number().int().min(1).max(30).optional(),
    categories: z.array(z.string()).min(1).max(10).optional(),
    memory: z.object({
      kind: z.enum(["trace", "tshandle", "jsleak"]),
      inputs: z.array(z.string().min(1)).max(64).describe("Local capture paths; jsleak takes one"),
      category: z.enum(["nativeheap", "mmap", "dma", "ashmem", "fd", "thread"]).optional(),
      scope: z.enum(["app-only", "system-only", "app-and-system", "mixed"]).optional(),
      top_n: z.number().int().positive().max(2147483647).optional(),
      parse_only: z.boolean().optional(),
      format: z.enum(["html", "json"]).optional(),
      mode: z.enum(["all", "property-tag", "top-chain"]).optional(),
      leaklist: z.string().min(1).optional(),
      so_dir: z.string().min(1).optional(),
      sourcemap: z.string().min(1).optional(),
      namecache: z.string().min(1).optional(),
      baseline: z.string().min(1).optional().describe("jsleak: compare with earlier snapshot (HTML)"),
    }).strict().optional(),
    db: z.string().optional().describe("db path or RDB name + bundle"),
    expected_schema: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Compare a listed db schema SHA-256"),
    module: z.string().optional().describe("owning module"),
    sql: z.string().max(20000).optional().describe("SQL or .tables/.schema"),
    write: z.boolean().optional(),
    target: fields.target,
    bundle: z.string().optional().describe("log: app process; sqlite: debuggable app owning db"),
    grep: z.string().optional().describe("regex"),
    level: z.enum(["D", "I", "W", "E", "F"]).optional().describe("min level"),
    lines: z.number().int().min(1).max(20000).optional(),
    clear: z.boolean().optional(),
    from: z.string().optional().describe("log: snapshot age 5m/30s/1h, max 180d"),
    to: z.string().optional().describe("log: end age, e.g. 1m"),
    follow: z.boolean().optional().describe("log: stream without from/to"),
    cursor: z.string().optional().describe("previous cursor"),
    wait_ms: z.number().int().min(0).max(30000).optional().describe("poll wait ms (5000)"),
    command: z.string().optional(),
    name: z.string().max(256).optional().describe("font name"),
    local: z.string().optional(),
    remote: z.string().optional(),
    project: z.string().trim().min(1).optional().describe("log/profile: project root"),
    product: fields.product,
  }),
  params: {
    list: [], info: ["target"], capabilities: ["target"],
    app: ["target", "operation", "bundle", "ability", "module", "want", "allow_data_reset", "files", "replace", "user", "install_timeout", "offset", "limit", "wait", "request_key"],
    font: ["target", "operation", "local", "name"],
    location: ["target", "operation", "local", "latitude", "longitude", "altitude", "speed", "bearing", "interval"],
    network_sim: ["target", "operation", "scenario_id", "name", "up_bandwidth", "down_bandwidth", "up_latency", "down_latency", "up_drop", "down_drop"],
    playback: ["target", "operation", "session_id", "bundle", "position_seconds"],
    file: ["target", "operation", "remote"], clipboard: ["target", "operation", "text"],
    screen: ["target", "operation", "value"], system: ["target", "operation", "value"],
    databases: ["target", "bundle", "module", "db", "expected_schema"], scenario: ["target", "operation", "bundle", "permission", "allow_data_reset"],
    fixture: ["target", "operation", "db", "bundle", "module", "fixture_id", "rows"], trace: ["target", "seconds", "categories"],
    memory: ["memory", "wait", "request_key"],
    compare_perf: ["before", "after"], profiler: ["operation"],
    profile: ["capture", "cpu", "target", "bundle", "ability", "module", "project", "product", "seconds", "local", "limit", "wait", "request_key"],
    log: ["target", "bundle", "grep", "level", "lines", "clear", "from", "to", "follow", "cursor", "wait_ms", "project"],
    shell: ["target", "command"], sqlite: ["target", "db", "module", "sql", "write", "bundle", "lines"],
    send: ["target", "local", "remote"], recv: ["target", "local", "remote"],
  },
  async handler(input, ctx) {
    if (input.action === "compare_perf") {
      invariant(input.before && input.after && input.before !== input.after, "INVALID_INPUT", "Pass two distinct before/after performance artifact IDs");
      return (await import("../domains/perf-compare.js")).compareArtifacts(input.before, input.after);
    }
    if (input.action === "profiler") {
      const operation = input.operation ?? "info";
      invariant(operation === "info" || operation === "status" || operation === "clear_cache", "INVALID_INPUT", "Use profiler operation=info, status or clear_cache");
      return (await import("../domains/profiler.js")).profilerInfo(operation);
    }
    if (input.action === "memory") {
      invariant(input.memory, "INVALID_INPUT", "Pass memory.kind and memory.inputs");
      return startAndWait("memory_profile", input.memory, input.request_key, input.wait, ctx.signal);
    }
    const device = await import("../domains/device.js");
    if (["app", "file", "clipboard", "screen", "system", "font", "location", "network_sim", "playback"].includes(input.action)) {
      const controls = await import("../domains/device-controls.js");
      controls.validateControl(input);
      if (input.action === "app" && input.operation === "install") {
        device.validatePackages(input.files ?? [], { install_timeout: input.install_timeout });
        return startAndWait("device_install", input, input.request_key, input.wait, ctx.signal);
      }
      const target = await device.resolveTarget(input.target, ctx.signal);
      switch (input.action) {
        case "app": return controls.appControl(target, { ...input, operation: input.operation! }, ctx.signal);
        case "font": return controls.fontControl(target, { operation: input.operation!, local: input.local, name: input.name }, ctx.signal);
        case "location": return (await import("../domains/device-media-location.js")).locationMock(target, input, ctx.signal);
        case "playback": return (await import("../domains/device-media-location.js")).playback(target, input, ctx.signal);
        case "network_sim": return (await import("../domains/network-simulation.js")).networkSimulation(target, input, ctx.signal);
        case "file": return controls.deviceFile(target, input.operation!, input.remote!, ctx.signal);
        case "clipboard": return controls.clipboard(target, input.operation!, input.text, ctx.signal);
        case "screen": return controls.screenControl(target, input.operation!, input.value, ctx.signal);
        case "system": return controls.systemControl(target, input.operation!, input.value as string | undefined, ctx.signal);
      }
    }
    if (input.action === "list") {
      const targets = await device.listTargets(ctx.signal);
      return { devices: await Promise.all(targets.map((t) => device.deviceInfo(t, ctx.signal).catch((error: unknown) => {
        ctx.signal.throwIfAborted();
        return { target: t, error: errorResult(error) };
      }))) };
    }
    if (input.action === "log" && input.clear)
      invariant(Object.keys(input).every(k => ["action", "target", "clear"].includes(k)), "INVALID_INPUT", "Clearing the log cannot be combined with filters or a read");
    if (input.action === "shell") {
      invariant(input.command, "INVALID_INPUT", "command is required");
      device.readonlyShellArgs(input.command);
    }
    if (input.action === "sqlite") {
      invariant(input.db && input.sql, "INVALID_INPUT", "db and sql are required");
      if (!input.db.startsWith("/") && input.db !== ":memory:") {
        invariant(input.bundle, "INVALID_INPUT", "A relative db name needs bundle");
        device.appDatabasePath(input.bundle, input.db, input.module);
      }
    }
    if (input.action === "profile") {
      if (input.capture) {
        invariant(input.local === undefined && input.ability === undefined && input.module === undefined && input.project === undefined &&
          input.product === undefined && input.cpu === undefined && input.limit === undefined, "INVALID_INPUT", "Memory capture uses a running bundle, target and optional allocation seconds");
        const capture = await import("../domains/memory-capture.js");
        capture.validateCapture(input.capture, input.bundle, input.seconds);
        const target = await device.resolveTarget(input.target, ctx.signal);
        return startAndWait("device_profile", { target, capture: input.capture, bundle: input.bundle, seconds: input.seconds }, input.request_key, input.wait ?? 15000, ctx.signal);
      }
      if (input.local !== undefined) {
        invariant(input.target === undefined && input.cpu === undefined && input.module === undefined && input.seconds === undefined && input.wait === undefined && input.request_key === undefined,
          "INVALID_INPUT", "Offline profile analysis uses local (and optional bundle/ability/project/product/limit) without live device options");
        return (await import("../domains/profiler.js")).analyzeTraceFile(input.local, { bundle: input.bundle, ability: input.ability, project: input.project, product: input.product, limit: input.limit ?? 10 }, ctx.signal);
      }
      invariant(input.bundle || input.project, "INVALID_INPUT", "profile requires bundle, project, or local");
      invariant(input.seconds === undefined || (input.seconds >= 2 && input.seconds <= 30), "INVALID_INPUT", "profile seconds must be in 2..30");
      if (input.project) (await import("../domains/project.js")).inspectProject(input.project, input.product);
      const target = await device.resolveTarget(input.target, ctx.signal);
      return startAndWait("device_profile", { target, bundle: input.bundle, ability: input.ability, module: input.module, project: input.project, product: input.product, cpu: input.cpu, seconds: input.seconds ?? 6, limit: input.limit ?? 10 }, input.request_key, input.wait ?? 15000, ctx.signal);
    }
    const logProject = input.action === "log" && input.project ? await (await import("../domains/diagnose.js")).projectModel(input.project) : undefined;
    const target = await device.resolveTarget(input.target, ctx.signal);
    switch (input.action) {
      case "info": return device.deviceInfo(target, ctx.signal);
      case "capabilities": return (await import("../domains/capabilities.js")).deviceCapabilities(target, ctx.signal);
      case "log": {
        if (input.clear) return device.clearLog(target, ctx.signal);
        const log = await device.hilog(target, { lines: input.lines, bundle: input.bundle, grep: input.grep, level: input.level, from: input.from, to: input.to, follow: input.follow, cursor: input.cursor, wait_ms: input.wait_ms }, ctx.signal);
        if (!logProject || !log.errors.length) return log;
        const { locate } = await import("../domains/sourcemap.js");
        const source = locate(log.errors.join("\n"), logProject);
        return source.length ? { ...log, source } : log;
      }
      case "shell": invariant(input.command, "INVALID_INPUT", "command is required"); return device.readonlyShell(target, input.command, ctx.signal);
      case "databases": { invariant(input.bundle, "INVALID_INPUT", "bundle required"); return (await import("../domains/scenario.js")).databases(target, input.bundle, input, ctx.signal); }
      case "scenario": {
        invariant(input.operation && ["background", "clear_data", "grant", "revoke"].includes(input.operation), "INVALID_INPUT", "scenario operation must be background|clear_data|grant|revoke");
        return (await import("../domains/scenario.js")).systemScenario(target, { ...input, operation: input.operation as "background" | "clear_data" | "grant" | "revoke" }, ctx.signal);
      }
      case "fixture": {
        invariant(input.operation && ["prepare", "inspect", "cleanup"].includes(input.operation), "INVALID_INPUT", "fixture operation must be prepare|inspect|cleanup");
        return (await import("../domains/scenario.js")).fixture(target, { ...input, operation: input.operation as "prepare" | "inspect" | "cleanup" }, ctx.signal);
      }
      case "trace": return (await import("../domains/scenario.js")).captureTrace(target, input.seconds ?? 5, input.categories ?? ["ace", "app", "sched"], ctx.signal);
      case "sqlite": {
        invariant(input.db && input.sql, "INVALID_INPUT", "db and sql are required");
        const db = input.db.startsWith("/") || input.db === ":memory:" ? input.db
          : (invariant(input.bundle, "INVALID_INPUT", "A relative db name needs bundle"), device.appDatabasePath(input.bundle!, input.db, input.module));
        return { db, ...(await device.sqlite(target, db, input.sql, { write: input.write, limit: input.lines }, ctx.signal)) };
      }
      case "send": invariant(input.local && input.remote, "INVALID_INPUT", "local and remote are required"); return device.sendFile(target, input.local, input.remote, ctx.signal);
      case "recv": invariant(input.local && input.remote, "INVALID_INPUT", "local and remote are required"); return device.recvFile(target, input.remote, input.local, ctx.signal);
    }
  },
});

export const diagnoseTool = tool({
  name: "diagnose",
  title: "Crash & failure diagnosis",
  readOnly: true,
  openWorld: false,
  focused: "crash: latest=1..5. Retest: strict=true+bundle before. Add artifact_id=scan.artifact_id on same target, omit name/since_minutes. stack: limit. symbolize: ELF/build_id/pc. build: diagnostics only.",
  description: "crash: fault logs; report=true for HTML. For regression, strict=true + bundle before the path, then pass scan.artifact_id on the same target and bundle with strict=true. stack: sampled text or ArkTS CPU profile JSON. symbolize: ELF, build_id, hex pc. build: fix hints, diagnostics only (no project).",
  schema: z.object({
    action: z.enum(["crash", "stack", "symbolize", "build"]),
    target: fields.target,
    bundle: z.string().optional().describe("crash: only reports of this app"),
    log: z.string().max(4_000_000).optional().describe("Pasted report"),
    file: z.string().min(1).optional().describe("Absolute path. symbolize: ELF binary. crash/stack: UTF-8 up to 4 MB"),
    artifact_id: z.string().regex(/^a_[a-f0-9]{16}$/).optional().describe("stack: sample report. crash: prior scan.artifact_id + strict and bundle. Omit name and since_minutes."),
    directory: z.string().min(1).optional().describe("Fault logs; filter by name/latest"),
    hilog: z.boolean().optional().describe("Extract embedded HiLog"),
    report: z.boolean().optional(),
    name: z.string().optional().describe("crash: exact faultlog file name"),
    latest: z.number().int().min(1).max(5).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    build_id: z.string().optional(),
    pc: z.array(z.string()).min(1).max(40).optional(),
    since_minutes: z.number().int().min(1).max(10080).optional().describe("crash: only reports from the last N minutes (device clock)"),
    strict: z.boolean().optional().describe("crash: require readable inventory; empty scan is an explicit result"),
    diagnostics: z.array(z.object({ code: z.string().optional(), message: z.string() })).max(100).optional(),
    project: z.string().trim().min(1).optional().describe("crash/stack: project for source positions"),
  }),
  params: { crash: ["target", "bundle", "log", "file", "directory", "hilog", "report", "name", "latest", "since_minutes", "project", "strict", "artifact_id"], stack: ["file", "artifact_id", "project", "limit"], symbolize: ["file", "build_id", "pc"], build: ["diagnostics"] },
  async handler(input, ctx) {
    const diagnose = await import("../domains/diagnose.js");
    if (input.action === "build") return { hints: diagnose.buildFailureHints(input.diagnostics ?? []) };
    if (input.action === "symbolize") {
      invariant(input.file && input.build_id && input.pc?.length, "INVALID_INPUT", "file, build_id and pc are required");
      return diagnose.symbolize(input.file, input.build_id, input.pc, ctx.signal);
    }
    if (input.action === "stack") {
      invariant(!!input.file !== !!input.artifact_id, "INVALID_INPUT", "Pass exactly one sample file or artifact_id");
      return diagnose.diagnoseStack(input, ctx.signal);
    }
    let target: string | undefined;
    const local = input.directory !== undefined || input.file !== undefined || input.log !== undefined;
    if (input.artifact_id) invariant(!local && input.strict && input.bundle && input.name === undefined && !input.since_minutes,
      "INVALID_INPUT", "Crash comparison requires a live strict scan with the original bundle. Omit name and since_minutes.");
    invariant([input.directory, input.file, input.log].filter((v) => v !== undefined).length <= 1, "INVALID_INPUT", "Pass one of log, file, or directory");
    if (local) {
      invariant(![input.target, input.bundle, input.since_minutes, input.strict].some((v) => v !== undefined), "INVALID_INPUT", "Local reports do not take device filters");
      invariant(input.directory !== undefined || (input.name === undefined && input.latest === undefined), "INVALID_INPUT", "Only directory accepts name or latest for local reports");
      invariant(input.log === undefined || input.log.trim(), "INVALID_INPUT", "log is empty");
    } else target = await (await import("../domains/device.js")).resolveTarget(input.target, ctx.signal);
    return diagnose.diagnoseCrash(input, target, ctx.signal);
  },
});

export const knowledgeTool = tool({
  name: "knowledge",
  focused: "ArkTS/ArkUI/@kit: search/read. Confirm via SDK code lsp and build. source=cloud sends query only, needs CodeGenie auth.",
  title: "Knowledge",
  readOnly: false,
  description: [
    "Before answering ArkTS/ArkUI/@kit API questions use knowledge action=search/read. For exact signatures use code action=lsp op=hover/definition against the project SDK. Offline docs/rules/errors/crashes.",
    "search: Chinese/English; read: id+section; rollback/catalog: no parameters; status/update: check.",
    "source=cloud: only query; CodeGenie auth; official(local_doc)/official_other_platform/unverified. Full answer: full_artifact via job read. SDK declarations and a successful build win, then official docs; unverified excerpts never define the API.",
  ].join(" "),
  schema: z.object({
    action: z.enum(["search", "read", "catalog", "status", "update", "rollback"]),
    project: fields.project.optional(),
    product: fields.product,
    query: z.string().optional(),
    id: z.string().optional(),
    section: z.string().optional(),
    catalog: z.enum(["all", "harmonyos-guides", "harmonyos-references", "best-practices", "harmonyos-faqs", "harmonyos-releases", "harmonyos-roadmap", "rules", "errors", "runtime", "skills"]).optional(),
    kind: z.enum(["all", "docs", "rules"]).optional().describe("docs = official docs, rules = ArkTS rules/cases/patterns"),
    source: z.enum(["local", "cloud"]).optional(),
    match: z.enum(["all_terms", "any_term"]).optional().describe("Local search requires all terms by default"),
    offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(40000).optional().describe("search: results; read: characters"),
    wait: fields.wait,
    check: z.boolean().optional().describe("status: default true (online), false = offline; update: true = check only"),
    version: z.string().optional().describe("update: specific version"),
    file: z.string().optional().describe("update: local .tgz pack or 'upstream' to build Huawei's latest docs"),
    force: z.boolean().optional().describe("update only"),
  }),
  params: {
    search: ["project", "product", "query", "catalog", "kind", "source", "match", "limit", "offset"],
    read: ["project", "product", "id", "offset", "limit", "section"],
    catalog: [], status: ["check"], update: ["check", "version", "file", "force", "wait"], rollback: [],
  },
  async handler(input, ctx) {
    const kb = await import("../domains/knowledge.js");
    const contextualize = async (result: unknown) => {
      if (!input.project) return result;
      const p = (await import("../domains/project.js")).inspectProject(input.project, input.product);
      return { result, project_api: { compile: p.compileSdk, compatible: p.compatibleSdk, target: p.targetSdk, product: p.product }, document_version_filter: "unknown: knowledge pack lacks per-section since/deprecated metadata", guidance: "Compile SDK determines available declarations; compatible SDK sets minimum runtime. Check SDK @since with code lsp hover and guard newer APIs; documents are not silently discarded using compatibleSdkVersion." };
    };
    switch (input.action) {
      case "search":
        invariant(input.query, "INVALID_INPUT", "query is required");
        if (input.source === "cloud") {
          invariant(![input.project, input.product, input.catalog, input.kind, input.match, input.limit, input.offset].some(v => v !== undefined),
            "INVALID_INPUT", "Cloud search only accepts query and source");
          return kb.cloudSearch(input.query, ctx.signal);
        }
        return contextualize(await kb.search(input.query, { catalog: input.catalog, kind: input.kind, match: input.match, limit: input.limit, offset: input.offset }));
      case "read":
        invariant(input.id, "INVALID_INPUT", "id is required");
        return contextualize(await kb.read(input.id, { offset: input.offset, limit: input.limit, section: input.section }));
      case "catalog": return kb.catalog();
      case "status": return kb.status(input.check ?? true, ctx.signal);
      case "update":
        if (input.check) {
          invariant(input.force === undefined && input.wait === undefined, "INVALID_INPUT", "A check does not start a job. Omit force and wait.");
          return kb.status(true, ctx.signal, { source: input.file, version: input.version });
        }
        return startAndWait("kb_update", { version: input.version, source: input.file, force: input.force }, undefined, input.wait, ctx.signal);
      case "rollback": return kb.rollback();
    }
  },
});

export const skillsTool = tool({
  name: "skills",
  title: "Skills",
  readOnly: false,
  focused: "read(name) built-in without installation. compare(host=codex,scope=project,project) or path. Updates user-managed.",
  description: "Skill placement and updates are user-managed. list() and read(name) access built-ins. read accepts only name and optional reference, never project or scope. Read local .agents/skills files directly. compare: read-only with host=codex,scope=project,project or absolute path. export: SKILL.md. install_mcp: host registration. init: export+install_mcp. search/install/uninstall: market.",
  schema: z.object({
    action: z.enum(["list", "read", "compare", "export", "install_mcp", "init", "search", "install", "uninstall"]),
    name: z.string().optional(),
    reference: z.string().optional().describe("read: references/ file, e.g. quick-apis/01-layout.md (see list)"),
    host: z.string().optional().describe("cursor/claude/codex/opencode/trae-cn/codebuddy/qoder/pi: skills+MCP; deveco/atomcode/dsh: skills only"),
    force: z.boolean().optional().describe("uninstall: remove edits; init/install_mcp: overwrite"),
    path: z.string().optional().describe("compare/export/install/uninstall/init: absolute skills directory overrides host/scope"),
    scope: z.enum(["user", "project"]).optional().describe("read: no scope/project. Default user. scope=project needs project"),
    project: z.string().optional(),
    names: z.array(z.string()).optional().describe("export: skill names (not name); default all"),
    query: z.string().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  params: {
    list: [], read: ["name", "reference"], compare: ["host", "scope", "project", "path", "names"],
    export: ["host", "scope", "project", "names", "path"],
    install_mcp: ["host", "scope", "project", "force"],
    init: ["host", "scope", "project", "force", "path"],
    search: ["query", "limit"],
    install: ["name", "host", "scope", "project", "path"],
    uninstall: ["name", "host", "scope", "project", "path", "force"],
  },
  async handler(input, ctx) {
    const skills = await import("../domains/skills.js");
    switch (input.action) {
      case "list": return { skills: skills.listSkills(), note: "Also available as MCP resources deveco://skills/<name>" };
      case "read": invariant(input.name, "INVALID_INPUT", "name is required"); return skills.readSkill(input.name, input.reference);
      case "compare": return skills.compareSkills(input.host, input.scope ?? "user", input.project, input.names, input.path);
      case "export": invariant(input.host || input.path, "INVALID_INPUT", "host or path is required"); return skills.exportSkills(input.host, input.scope ?? "user", input.project, input.names, input.path);
      case "install_mcp": {
        invariant(input.host, "INVALID_INPUT", "host is required");
        const { installMcp } = await import("../domains/hostconfig.js");
        return installMcp(input.host, { scope: input.scope, project: input.project, force: input.force });
      }
      case "init": invariant(input.host, "INVALID_INPUT", "host is required"); return skills.initHost(input.host, { scope: input.scope, project: input.project, force: input.force, dir: input.path });
      case "search": invariant(input.query, "INVALID_INPUT", "query is required"); return skills.marketSearch(input.query, ctx.signal, input.limit);
      case "install": invariant(input.name && (input.host || input.path), "INVALID_INPUT", "name and host (or path) are required"); return skills.marketInstall(input.name, input.host, input.scope ?? "user", ctx.signal, input.project, input.path);
      case "uninstall": invariant(input.name && (input.host || input.path), "INVALID_INPUT", "name and host (or path) are required"); return skills.uninstallSkill(input.name, input.host, input.scope ?? "user", input.project, input.path, input.force);
    }
  },
});

export const authTool = tool({
  name: "auth",
  title: "Huawei login",
  focused: "codegenie: cloud docs. developer: signing. Login needs login_pending=false, logged_in=true, no error. logout cancels login and deletes credentials.",
  description: "codegenie: cloud knowledge; developer: signing certs/profiles/devices. login: Huawei URL, finish in browser. Poll status: login_pending=false, logged_in=true, no error. logged_in alone may be an old session. logout cancels login and deletes credentials. teams: developer.",
  schema: z.object({
    action: z.enum(["login", "status", "logout", "teams"]),
    provider: z.enum(["developer", "codegenie"]).optional().describe("login/logout: default codegenie; status: omitted=both; teams: no parameters"),
    region: z.enum(["cn", "global", "hk", "mo"]).optional().describe("Login region (default cn)"),
    open_browser: z.boolean().optional(),
  }),
  params: {
    login: ["provider", "region", "open_browser"], status: ["provider"], logout: ["provider"],
    teams: [],
  },
  async handler(input, ctx) {
    const auth = await import("../domains/auth.js");
    const provider = input.provider ?? "codegenie";
    switch (input.action) {
      case "login": return auth.login(provider, input.open_browser ?? true, input.region);
      case "status": return input.provider ? auth.status(provider) : { providers: await Promise.all((["developer", "codegenie"] as const).map((p) => auth.status(p))) };
      case "logout": return auth.logout(provider);
      case "teams": return auth.teams(ctx.signal);
    }
  },
});
