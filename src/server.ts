import { isArtifactReference } from "./core/artifact-refs.js";
import { errorResult, ToolError } from "./core/errors.js";
import { MAX_WAIT_MS, SYNC_WAIT_MS, toolProfile, version } from "./core/limits.js";
import { isRecord, McpServer } from "./mcp.js";
import type { ToolDef } from "./registry.js";

async function readTools() {
  const [zod, { allTools }, contracts, metrics] = await Promise.all([
    import("zod"), import("./tools/index.js"), import("./tools/contracts.js"), import("./core/metrics.js"),
  ]);
  return { z: zod.z, tools: allTools, contracts, metrics, byName: new Map(allTools.map(tool => [tool.name, tool])) };
}
let loadedTools: ReturnType<typeof readTools> | undefined;
function loadTools() { return loadedTools ??= readTools(); }

// Some hosts repeat this text once per tool. Keep task-specific advice on its own tool.
const instructions = [
  "HarmonyOS/ArkTS. discover query=<goal or tool.action>. doctor for unknown/failing setups. project run code knowledge device ui ui_flow diagnose emulator auth sign skills.",
  "Use absolute project paths. job action=wait, never repeat. Inspect needs_input before resume. DEVICE_AMBIGUOUS/TEAM_AMBIGUOUS: ask the user. Invalid parameters execute nothing. job action=read artifact_id=<id>.",
].join(" ");

/** Every artifact id in a response, wherever it is nested (result, error.details, reports[]...). Pure. */
export function artifactIds(value: unknown, out = new Map<string, string>(), key = "", depth = 0): Map<string, string> {
  if (depth > 6 || value === null || value === undefined) return out;
  if (typeof value === "string") { if (isArtifactReference(value, key) && !out.has(value)) out.set(value, key); return out; }
  if (Array.isArray(value)) { for (const v of value.slice(0, 50)) artifactIds(v, out, key, depth + 1); return out; }
  if (typeof value === "object") for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (k !== "_image") artifactIds(v, out, k, depth + 1);
  return out;
}

/**
 * One line telling the host where the complete content is, for every response carrying an
 * artifact: hosts (especially smaller models) do not reliably connect an id field to job read.
 * Added centrally so no tool can forget it. Undefined when there is nothing to read or the
 * response already is a job read.
 */
export function artifactHint(tool: string, value: unknown, action?: unknown) {
  if (tool === "job" && action === "read") return undefined;
  const refs = artifactIds(value);
  if (!refs.size) return undefined;
  const hints: string[] = [];
  if (isRecord(value)) {
    // Do not ask the model to fetch an image it has just received. A table of
    // saved frames needs one batch-read hint, even when a report accompanies it.
    if (value._image && typeof value.artifact_id === "string") refs.delete(value.artifact_id);
    const result = isRecord(value.result) ? value.result : value;
    const frames = value.kind === "verify" ? result.previews : (tool === "ui" || value.kind === "preview") ? result.frames : undefined;
    if (Array.isArray(frames)) {
      const images = artifactIds(frames);
      if (isRecord(result.comparison)) artifactIds(result.comparison, images);
      for (const id of images.keys()) refs.delete(id);
      if (images.size > 1 || (images.size === 1 && !value._image))
        hints.push("Saved frames: job action=read artifact_ids=[...] for one overview or images=originals. Use artifact_id + crop for detail.");
    }
    if (tool === "ui" && action === "test_step" && typeof value.after_screenshot === "string") {
      refs.delete(value.after_screenshot);
      hints.push(`Review saved image: ui action=review with test_id, step=${value.step} and requirement.`);
    }
  }
  const ids = [...refs];
  if (ids.length) {
    const shown = ids.slice(0, 3).map(([id, field]) => `${field}: job action=read artifact_id=${id}`).join("; ");
    hints.push(`${shown}${ids.length > 3 ? `; +${ids.length - 3} more` : ""}. Text: line/limit, grep.`);
  }
  return hints.join(" ") || undefined;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Structured, bounded response. Errors carry code/category/hint so hosts can self-correct. */
function respond(value: unknown, isError = false) {
  const content: Content[] = [];
  if (value && typeof value === "object" && "_image" in value) {
    type Image = { data: string; mime: string };
    const { _image, ...rest } = value as { _image?: Image | Image[] };
    for (const image of [_image].flat()) if (image) content.push({ type: "image", data: image.data, mimeType: image.mime });
    value = rest;
  }
  content.unshift({ type: "text", text: JSON.stringify(value) });
  return { content, ...(isRecord(value) ? { structuredContent: value } : {}), ...(isError ? { isError: true } : {}) };
}

/** Edit distance, for "did you mean" on misspelled parameters. */
function distance(a: string, b: string) {
  if (b.length > a.length) [a, b] = [b, a];
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
      diagonal = above;
    }
  }
  return row[b.length]!;
}
function closest(name: string, known: string[]) {
  let best: string | undefined, minimum = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const key of known) {
    if (Math.abs(key.length - name.length) >= minimum) continue;
    const edits = distance(name, key);
    if (edits < minimum) { minimum = edits; best = key; }
  }
  return best;
}

/**
 * Arguments are checked before the schema: an unknown or misplaced parameter must never be ignored
 * (it silently ran with defaults before, e.g. rollback with version=...). `wait` above the cap is
 * clamped instead of rejected, because hosts routinely ask for long waits.
 */
export function checkArguments(tool: ToolDef, raw: unknown) {
  if (!isRecord(raw)) throw new ToolError("INVALID_INPUT", "Tool arguments must be an object");
  const args = { ...raw };
  const notes: string[] = [];
  const shape = (tool.schema as unknown as { shape?: Record<string, unknown> }).shape ?? {};
  const known = Object.keys(shape);
  const unknown = Object.keys(args).filter((k) => !known.includes(k));
  if (unknown.length)
    throw new ToolError("INVALID_INPUT", `Unknown parameter(s) for ${tool.name}: ${unknown.join(", ")}`,
      { unknown, did_you_mean: Object.fromEntries(unknown.map((u) => [u, closest(u, known) ?? null])), accepted: known },
      "Nothing was executed. Use the parameter names listed in accepted and call again");
  const action = typeof args.action === "string" ? args.action : undefined;
  const allowed = action && tool.params && Object.hasOwn(tool.params, action) && tool.params[action];
  if (allowed) {
    const misplaced = Object.keys(args).filter((k) => k !== "action" && args[k] !== undefined && !allowed.includes(k));
    if (misplaced.length)
      throw new ToolError("INVALID_INPUT", `${tool.name} action=${action} does not use: ${misplaced.join(", ")}`,
        { not_used: misplaced, accepted_for_action: allowed },
        "Nothing was executed. Remove these parameters (they belong to other actions) and call again");
  }
  for (const key of ["wait"]) {
    if (typeof args[key] === "number" && (args[key] as number) > MAX_WAIT_MS) {
      notes.push(`${key}=${args[key]} capped at ${MAX_WAIT_MS} ms; if the job is still running, call job action=wait again`);
      args[key] = MAX_WAIT_MS;
    }
  }
  // Synchronous waits (ui assert/test_step timeout_ms, per-step timeout_ms) run inside one request:
  // above the cap the host's request timeout fires first and it gets nothing back.
  const capTimeout = (obj: Record<string, unknown>, where: string) => {
    if (typeof obj.timeout_ms === "number" && obj.timeout_ms > SYNC_WAIT_MS) {
      notes.push(`${where}timeout_ms=${obj.timeout_ms} capped at ${SYNC_WAIT_MS} ms (one call must finish before the host's request timeout)`);
      obj.timeout_ms = SYNC_WAIT_MS;
    }
  };
  // Only UI waits run synchronously. A background project's task deadline (or run's
  // post-deploy assertion) is independent of the tools/call response deadline.
  if (tool.name === "ui") {
    capTimeout(args, "");
    if (isRecord(args.assert)) { args.assert = { ...args.assert }; capTimeout(args.assert as Record<string, unknown>, "assert."); }
  }
  if (tool.name === "ui" && Array.isArray(args.steps)) {
    const before = notes.length;
    args.steps = (args.steps as unknown[]).map((s, i) => {
      if (!s || typeof s !== "object") return s;
      const copy = { ...(s as Record<string, unknown>) };
      capTimeout(copy, `steps[${i}].`);
      return copy;
    });
    // One note for the batch, not one per step.
    if (notes.length - before > 1) notes.splice(before, notes.length - before, `${notes.length - before} steps had timeout_ms above ${SYNC_WAIT_MS} ms and were capped; the whole call is limited to ${SYNC_WAIT_MS} ms`);
  }
  return { args, notes };
}

/** Shared validated dispatch for MCP and the headless verifier; no transport or shell indirection. */
export async function validateTool(name: string, input: Record<string, unknown>) {
  const { z, byName } = await loadTools();
  const definition = byName.get(name);
  if (!definition) throw new ToolError("INVALID_INPUT", `Unknown tool: ${name}`);
  const { args } = checkArguments(definition, input);
  const parsed = definition.schema.safeParse(args);
  if (!parsed.success) throw new ToolError("INVALID_INPUT", z.prettifyError(parsed.error));
  return { definition, data: parsed.data as Record<string, unknown> };
}
export async function invokeTool(name: string, input: Record<string, unknown>, signal: AbortSignal) {
  const { definition, data } = await validateTool(name, input);
  const { withOperation } = await import("./core/operations.js");
  return withOperation(name, data, signal, () => definition.handler(data, { signal }));
}

// Only shorten lists with well-defined detail semantics. Never hide errors, assertion results,
// continuation handles or side effects. Re-read a job, never repeat an operation for more detail.
function summarize(value: unknown) {
  if (!isRecord(value)) return value;
  const out = { ...value };
  const omitted: Record<string,number> = {};
  if (Array.isArray(out.checks) && isRecord(out.server)) {
    out.checks = out.checks.map(check => isRecord(check) && check.ok === true && !check.fix ? { name: check.name, ok: true } : check);
  }
  // Never slice pages after execution: the handler's next_offset must match the rows returned.
  for (const key of ["recent_events", "diagnostics"]) {
    const list = out[key];
    if (!Array.isArray(list) || list.length <= 5 || "next_offset" in out || "next" in out) continue;
    omitted[key] = list.length - 5;
    out[key] = key === "recent_events" ? list.slice(-5) : list.slice(0,5);
  }
  if (typeof out.job_id === "string") {
    if (isRecord(out.result)) out.result = summarize(out.result);
    for (const key of ["detail", "input", "outputs"]) if (out[key] !== undefined) {
      delete out[key];
      omitted[key] = 1;
    }
  }
  return Object.keys(omitted).length ? { ...out, summary_omitted: omitted } : out;
}

export async function serve(generation?: URL) {
  const profile = toolProfile();
  let listed: unknown[] | undefined;

  const server = new McpServer({ name: "deveco-mcp", version }, { tools: {}, resources: {}, prompts: {} }, instructions);
  server.on("tools/list", async () => {
    if (!listed) {
      listed = generation
        ? JSON.parse((await import("node:fs")).readFileSync(new URL(`tools-${profile}.json`, generation), "utf8"))
        : (await import("./tools/index.js")).toolList(profile);
      // Warm validators once after the reply. The first real call awaits exactly the same promise.
      if (generation) setImmediate(() => {
        if (!stopping) void loadTools().catch(error => process.stderr.write(`[tools] Load failed: ${error.message}\n`));
      });
    }
    return { tools: listed };
  });
  server.on("tools/call", async (params, signal) => {
    // Malformed MCP envelopes and unknown tools are protocol errors. Valid tool arguments
    // retain the actionable structured errors below (unknown fields, schemas, execution).
    if (typeof params.name !== "string" || !params.name.trim()
      || (params.arguments !== undefined && !isRecord(params.arguments)))
      throw new ToolError("INVALID_INPUT", "tools/call requires a nonempty name and object arguments");
    const started = performance.now();
    const { z, byName, contracts, metrics } = await loadTools();
    const name = params.name;
    const tool = byName.get(name);
    if (!tool) throw new ToolError("INVALID_INPUT", `Unknown tool: ${name}`);
    const raw = params.arguments ?? {};
    const activity = metrics.counters();
    const finish = (value: unknown, code?: string) => {
      const response = respond(value, !!code);
      const bytes = response.content.reduce((n,c) => n + Buffer.byteLength(c.type === "text" ? c.text : c.data), 0);
      activity.images_returned = response.content.filter(c => c.type === "image").length;
      metrics.record(tool, raw, started, bytes, code, activity);
      return response;
    };
    let notes: string[] = [];
    try {
      const { args: input, view } = contracts.requestView(name, raw);
      const actionId = typeof input.action === "string" ? name + "." + input.action : name;
      if (["code.query", "code.map", "code.impact", "ui.inspector", "ui.tree", "ui.observe", "ui.test_start", "ui.test_step", "job.list"].includes(actionId)
          && input.limit === undefined && (view === "summary" || view === "full")) {
        input.limit = view === "summary" ? 5 : name === "ui" ? 400 : 100;
      }
      const checked = checkArguments(tool, input);
      const args = checked.args;
      notes = checked.notes;
      const parsed = tool.schema.safeParse(args);
      if (!parsed.success) throw new ToolError("INVALID_INPUT", z.prettifyError(parsed.error), undefined, "Fix the listed fields and call again");
      const { withOperation } = await import("./core/operations.js");
      const result = await metrics.measured.run(activity, async () => {
        const input = parsed.data as Record<string, unknown>;
        const value = await withOperation(name, input, signal, () => tool.handler(parsed.data, { signal }));
        // Start the independent observation only after the input operation releases the device.
        if (name !== "ui" || !isRecord(value) || !value.prepare_frame) return value;
        const { prepare_frame: _, ...receipt } = value;
        try {
          const { startAndWait } = await import("./tools/jobs.js");
          const read = input.action === "observe";
          const wait = read && typeof input.wait === "number" ? input.wait : 6000;
          const observation = await startAndWait("ui_frame", {
            target: input.target, session_id: receipt.session_id, epoch: receipt.epoch,
            ...(read && { bundle: input.bundle, depth: input.depth, limit: input.limit, interactive: input.interactive, refs: input.refs }),
          }, read && typeof input.request_key === "string" ? input.request_key : undefined,
          Math.max(0, Math.min(wait, Math.floor(52000 - (performance.now() - started)))), signal);
          return { ...receipt, ...observation, ...("error" in observation && observation.error && {
            observation_error: observation.error, hint: "Keep the action receipt. Repeat only observation."
          }) };
        } catch (e) {
          return { ...receipt, observation_error: errorResult(e), hint: "Inspect the action receipt. Do not repeat input." };
        }
      });
      const read = artifactHint(name, result, (params.arguments as Record<string, unknown> | undefined)?.action);
      const extra = { ...(notes.length ? { notes } : {}), ...(read ? { read_full: read } : {}) };
      const payload = view === "summary" && !(name === "job" && raw.action === "read") ? summarize(result) : result;
      return finish(Object.keys(extra).length && isRecord(payload) ? { ...payload, ...extra } : payload);
    } catch (error) {
      const err = errorResult(error);
      const read = artifactHint(name, err, (params.arguments as Record<string, unknown> | undefined)?.action);
      const help = err.code === "INVALID_INPUT" && name !== "discover"
        ? { discover: { query: typeof raw.action === "string" && Object.hasOwn(tool.params ?? {}, raw.action) ? name + "." + raw.action : name } }
        : {};
      return finish({ error: err, ...help, ...(notes.length ? { notes } : {}), ...(read ? { read_full: read } : {}) }, err.code);
    }
  });
  server.on("resources/list", async () => {
    const { listResources } = await import("./domains/resources.js");
    return { resources: await listResources() };
  });
  server.on("resources/templates/list", async () => ({ resourceTemplates: [] }));
  server.on("resources/read", async (params) => {
    if (typeof params.uri !== "string" || !params.uri.trim()) throw new ToolError("INVALID_INPUT", "resources/read requires a nonempty uri");
    const { readResource } = await import("./domains/resources.js");
    return { contents: [await readResource(params.uri)] };
  });
  server.on("prompts/list", async () => {
    const { listPrompts } = await import("./domains/resources.js");
    return { prompts: listPrompts() };
  });
  server.on("prompts/get", async (params) => {
    if (typeof params.name !== "string" || !params.name.trim()
      || (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))))
      throw new ToolError("INVALID_INPUT", "prompts/get requires a name and object arguments");
    const { getPrompt } = await import("./domains/resources.js");
    return getPrompt(params.name, (params.arguments ?? {}) as Record<string, unknown>);
  });

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const [{ shutdownJobs }, { closeAllSessions }, { killAll }, { closeDatabase }, { closeCoordination }, { stopCleanup }] = await Promise.all([
      import("./core/jobs.js"), import("./core/sessions.js"), import("./core/proc.js"), import("./core/db.js"), import("./core/coordination.js"), import("./core/artifacts.js"),
    ]);
    const draining = Promise.allSettled([shutdownJobs(), closeAllSessions()]);
    const settled = await Promise.race([draining, new Promise<undefined>(r => setTimeout(() => r(undefined), 15000))]);
    if (!settled) process.stderr.write("[shutdown] Cleanup deadline exceeded, inspect outstanding reservations.\n");
    else for (const result of settled) if (result.status === "rejected")
      process.stderr.write(`[shutdown] Cleanup failed: ${result.reason.message}\n`);
    killAll();
    await stopCleanup().catch((error) => process.stderr.write(`[retention] Shutdown: ${error.message}\n`));
    await closeCoordination();
    closeDatabase();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.start(() => void shutdown());
  // Mark jobs from dead processes as interrupted, and schedule retention off the handshake path.
  setTimeout(() => void import("./core/jobs.js").then((m) => m.recoverJobs())
    .catch((error) => process.stderr.write(`[jobs] Recovery failed: ${error.message}\n`)), 2000).unref();
  // A next-turn import competes with the host's immediate tools/list for zod and SQLite.
  setTimeout(() => void import("./core/artifacts.js").then((m) => { if (!stopping) m.scheduleCleanup(); })
    .catch((error) => process.stderr.write(`[retention] Startup failed: ${error.message}\n`)), 100).unref();
}
