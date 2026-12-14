import fs from "node:fs";
import path from "node:path";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { fileSha256, isFile, readJson5, sha256 } from "../core/files.js";
import { component, toolchain } from "../core/toolchain.js";
import { hotIdentity } from "./hotpath.js";
import { scanInputs } from "./input-scan.js";
import { validateComponent, withPreviewComponent, type DataCommand } from "./preview-component.js";
import { scenarios, stepLimit, type PreviewInput } from "./preview-input.js";
import { PreviewSessions } from "./preview-session.js";
import { openPreviewer } from "./previewer.js";
import { compilePreview, externalModuleRoots, normalizeDeviceType, projectFor, selectRunModules, type Module, type Project } from "./project.js";

type Scenario = ReturnType<typeof scenarios>[number];
type Group = { project: Project; mod: Module; items: Scenario[] };
type Renderer = Awaited<ReturnType<typeof openPreviewer>>;
type Frames = Awaited<ReturnType<Renderer["run"]>>;
type Build = { module: string; product: string; target: string; sha256: string; variants: string[]; elapsed_ms: number };
const sessions = new PreviewSessions<Renderer & {
  build: Build; item: Scenario; replayable: boolean; verify(signal: AbortSignal): Promise<void>;
}>();

// Input hashes are scoped to one request or explicitly opened renderer. Hvigor owns the incremental cache.
async function identity(root: string, externalModules: string[], signal: AbortSignal) {
  const snapshot = await scanInputs({ kind: "hot", project: root, externalModules }, signal);
  const sdk = toolchain(), file = component("previewer", sdk);
  return sha256(JSON.stringify([hotIdentity(snapshot), sdk.version, file, fs.statSync(file).mtimeMs]));
}

export async function preparePreview(input: PreviewInput, signal: AbortSignal) {
  if (input.session === "continue" || input.session === "close") return input;
  const products = new Set(scenarios(input).map(item => item.product));
  const roots = [...products].flatMap(product => externalModuleRoots(projectFor({ project: input.project, product }).project));
  return { ...input, identity: await identity(input.project, roots, signal) };
}

function plan(input: PreviewInput, items: Scenario[]) {
  const groups = new Map<string, Group>();
  const models = new Map<string, ReturnType<typeof projectFor>>();
  for (const item of items) {
    const model = JSON.stringify([item.product, item.modules]);
    if (!models.has(model)) models.set(model, projectFor({ project: input.project, product: item.product, modules: item.modules }));
    const { project, modules } = models.get(model)!;
    const selected = selectRunModules(project, { modules, deviceType: item.device }).modules;
    const mod = selected[0];
    invariant(selected.length === 1 && mod, "INVALID_INPUT", "Select one preview entry or feature module", { variant: item.id });
    invariant(mod.deviceTypes.map(normalizeDeviceType).includes(item.device), "DEVICE_MISMATCH", "Undeclared preview device", { variant: item.id });
    invariant(!mod.applicableTargets || item.modules?.[0]?.includes("@"), "INVALID_INPUT", "Choose module@target for preview",
      { variant: item.id, module: mod.name, targets: mod.applicableTargets });
    const key = [project.product, mod.name, mod.target];
    invariant(key.every(s => /^[\w-][\w.-]*$/.test(s)), "PROJECT_INVALID", "Invalid preview build identity");
    const id = JSON.stringify(key);
    if (item.page) invariant(isFile(path.join(mod.root, "src/main/ets", item.page + ".ets")), "INVALID_INPUT", "ArkUI page source not found under src/main/ets", { variant: item.id, page: item.page });
    if (!groups.has(id)) groups.set(id, { project, mod, items: [] });
    groups.get(id)!.items.push(item);
  }
  if (input.component) for (const group of groups.values()) validateComponent(group.mod, input.component, group.items);
  return [...groups.values()];
}

async function compiledPages(project: Project, mod: Module, items: Scenario[], componentPage?: string) {
  const root = path.join(mod.root, "build", project.product, "intermediates");
  const ets = path.join(root, "loader_out", mod.target, "ets"), res = path.join(root, "res", mod.target);
  const loader = path.join(root, "loader", mod.target, "loader.json"), manifest = path.join(res, "module.json");
  const inputs = [path.join(ets, "modules.abc"), path.join(res, "resources.index"), loader, manifest];
  invariant(inputs.every(f => isFile(f) && fs.statSync(f).size > 0), "BUILD_FAILED", "Compiled ArkUI preview inputs are incomplete");
  const config = readJson5(loader);
  invariant(config.moduleName === mod.name && typeof config.projectRootPath === "string" &&
    fs.realpathSync(config.projectRootPath) === fs.realpathSync(project.root),
  "BUILD_FAILED", "Preview loader does not belong to the selected project and module");
  const { app, module } = readJson5(manifest) as {
    app?: { bundleName?: string }; module?: { name?: string; pages?: string; deviceTypes?: string[] };
  };
  const profile = /^\$profile:([\w-]+)$/.exec(module?.pages ?? "")?.[1];
  invariant(app?.bundleName && module?.name === mod.name && profile, "PROJECT_INVALID", "Preview needs a Stage module with a pages profile");
  const devices = module.deviceTypes?.map(normalizeDeviceType);
  for (const item of items) invariant(devices?.includes(item.device), "DEVICE_MISMATCH", "Compiled module does not support preview device",
    { variant: item.id, device: item.device, devices });
  const route = path.join(res, "resources/base/profile", profile + ".json");
  const routes = readJson5(route).src;
  for (const item of items) {
    const page = item.page ?? componentPage;
    invariant(Array.isArray(routes) && routes.includes(page), "INVALID_INPUT", "Page is not registered in the compiled module", { variant: item.id, page });
  }
  const args = ["-j", ets, "-arp", res, "-ljPath", loader, "-bn", app.bundleName];
  const fingerprint = async () => {
    const files = [...inputs, route];
    invariant(files.every(isFile), "PREVIEW_STALE", "Preview build files are missing. Start a new preview.");
    return sha256((await Promise.all(files.map(fileSha256))).join(""));
  };
  return { args, fingerprint, digest: await fingerprint() };
}

function result(input: PreviewInput, builds: Build[], items: Scenario[], frames: Frames) {
  return { source: "sdk_previewer", page: input.page, component: input.component, images: input.images,
    build_count: builds.length, build_ms: builds.reduce((sum, b) => sum + b.elapsed_ms, 0), builds,
    variants: items.map(({ id, device, theme, page }) => ({ id, device, theme, page })), frames };
}

export async function previewPage(input: PreviewInput & { identity?: string }, signal: AbortSignal, jobId: string) {
  const saveAll = input.screenshots === "all";
  if (input.session === "close") {
    await sessions.close(input.session_id!, input.project);
    return { closed: true, session_id: input.session_id };
  }
  if (input.session === "continue") return sessions.continue(input.session_id!, input.project, async live => {
    invariant(live.item.product === input.product, "CONFLICT", "Preview product changed");
    await live.verify(signal);
    const steps = input.preview_steps ?? [];
    const frames = await live.run(steps, saveAll, jobId, signal);
    await live.verify(signal);
    if (live.replayable && live.item.steps.length + steps.length <= stepLimit) live.item.steps.push(...steps);
    else live.replayable = false;
    return { ...result({ ...input, page: live.item.page }, [], [live.item], frames), build_sha256: live.build.sha256,
      session_id: input.session_id, idle_ms: sessions.idleMs, replayable: live.replayable };
  });

  // Explicit refresh consumes the old renderer. Only the bounded page inputs survive,
  // never its mutable state or frames. Queued preview jobs hold the project lock.
  const replay = input.session === "refresh" ? await sessions.continue(input.session_id!, input.project,
    async ({ item, build, replayable, lastImage }) => ({ item, build, replayable, before: lastImage() })) : undefined;
  if (replay) {
    invariant(replay.item.product === input.product, "CONFLICT", "Preview product changed");
    invariant(replay.replayable, "INVALID_INPUT", "Preview history exceeds the replay limit", { limit: stepLimit });
    await sessions.close(input.session_id!, input.project);
  }
  const items = replay ? [replay.item] : scenarios(input), groups = plan(input, items);
  if (replay) {
    const { project, mod } = groups[0]!;
    invariant(project.product === replay.build.product && mod.name === replay.build.module && mod.target === replay.build.target,
      "CONFLICT", "Preview build selection changed. Start a new preview.");
  }
  const roots = [...new Set(groups.flatMap(g => externalModuleRoots(g.project)))];
  const verifySource = async (signal: AbortSignal) => {
    invariant(input.identity === await identity(input.project, roots, signal), "PREVIEW_STALE",
      "Preview inputs changed. Run a new preview to compile the current source.");
  };
  await verifySource(signal);
  const file = component("previewer"), builds: Build[] = [], completed = new Map<string, Frames>();
  const failures: { id: string; page?: string; error: ReturnType<typeof errorResult> }[] = [];
  let session_id: string | undefined, comparison: { previous_artifact_id: string; artifact_id: string; jpeg_changed: boolean } | undefined;
  for (const group of groups) {
    const started = new Set<string>();
    let variant: string | undefined;
    const execute = async (project: Project, mod: Module, componentPage?: string, command?: (data?: Scenario["data"]) => DataCommand | undefined) => {
      const compiled = await compilePreview(project, mod, signal, jobId);
      await verifySource(signal);
      const { args, fingerprint, digest } = await compiledPages(project, mod, group.items, componentPage);
      const build = { module: mod.name, product: project.product, target: mod.target, sha256: digest,
        variants: group.items.map(v => v.id), elapsed_ms: compiled.elapsed_ms };
      builds.push(build);
      const verify = async (signal: AbortSignal) => {
        await verifySource(signal);
        invariant(await fingerprint() === digest, "PREVIEW_STALE", "Preview build changed. Start a new preview.");
      };
      const start = (item: Scenario, signal: AbortSignal) =>
        openPreviewer(file, [...args, "-url", (item.page ?? componentPage)!], item, signal, command?.(item.data));
      if (input.session === "open" || replay) {
        const item = group.items[0]!;
        session_id = await sessions.open(input.project, async () => ({
          ...await start(item, signal), verify, build, item, replayable: true,
        }), async (renderer, id) => {
          const frames = await renderer.run(item.steps, saveAll, jobId, signal);
          await verify(signal);
          if (replay) {
            const after = renderer.lastImage();
            comparison = { previous_artifact_id: replay.before.id, artifact_id: after.id, jpeg_changed: replay.before.digest !== after.digest };
          }
          completed.set(item.id, frames);
          return id;
        });
        return;
      }
      // A pair shares only read-only build files. Isolation keeps independent renderers
      // running. Source changes, cancellation and cleanup errors always stop the batch.
      const cancel = new AbortController(), stop = AbortSignal.any([cancel.signal, signal]);
      for (let i = 0; i < group.items.length; i += 2) {
        const pair = group.items.slice(i, i + 2);
        const runs = await Promise.allSettled(pair.map(async item => {
          started.add(item.id);
          try {
            const renderer = await start(item, stop);
            try { return await renderer.run(item.steps, saveAll, jobId, stop); }
            finally { await renderer.close(); }
          } catch (error) {
            const isolated = input.isolate && error instanceof ToolError && /^PREVIEW_(FAILED|TIMEOUT|TREE_INVALID|FRAME_INVALID)$/.test(error.code);
            if (!stop.aborted && !isolated) { variant = item.id; cancel.abort(error); }
            throw error;
          }
        }));
        for (const run of runs)
          if (run.status === "rejected" && run.reason instanceof ToolError && /CLEANUP_FAILED$/.test(run.reason.code)) throw run.reason;
        signal.throwIfAborted();
        if (!stop.aborted) await verify(signal);
        for (const [j, run] of runs.entries()) {
          const item = pair[j]!;
          if (run.status === "fulfilled") completed.set(item.id, run.value);
          else if (!stop.aborted) failures.push({ id: item.id, page: item.page, error: errorResult(run.reason) });
        }
        stop.throwIfAborted();
      }
    };
    try {
      if (input.component) await withPreviewComponent(group.project, group.mod, input.component, signal, execute);
      else await execute(group.project, group.mod);
    } catch (error) {
      if (!input.variants || !(error instanceof ToolError)) throw error;
      throw new ToolError(error.code, error.message, { variant, ...error.details, failed_group: group.items.map(i => i.id),
        completed: [...completed].map(([id, frames]) => ({ id, artifact_id: frames.at(-1)?.artifact_id })),
        cancelled: [...started].filter(id => !completed.has(id) && id !== variant),
        not_run: items.filter(i => !started.has(i.id) && !completed.has(i.id)).map(i => i.id) }, error.hint);
    }
  }
  const measured = items.filter(item => completed.has(item.id));
  return { ...result(input, builds, measured, measured.flatMap(item => completed.get(item.id)!)), input_sha256: input.identity,
    ...(input.isolate && { complete: failures.length === 0, verdict: failures.length ? "failed" : "rendered", failures }),
    ...(session_id && { session_id, idle_ms: sessions.idleMs, replayable: true }),
    ...(replay && { page: replay.item.page, replayed_steps: replay.item.steps.length, comparison }) };
}
