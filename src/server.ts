import { isArtifactReference } from "./core/artifact-refs.js";
import { errorResult, ToolError } from "./core/errors.js";
import { MAX_WAIT_MS, SYNC_WAIT_MS, version } from "./core/limits.js";
import { isRecord, McpServer } from "./mcp.js";
import type { ToolDef } from "./registry.js";

let loadedTools: Promise<{ z: typeof import("zod").z; tools: ToolDef[]; byName: Map<string, ToolDef> }> | undefined;
function loadTools() {
  return loadedTools ??= Promise.all([import("zod"), import("./tools/index.js")]).then(([zodMod, toolsMod]) => ({
    z: zodMod.z,
    tools: toolsMod.allTools,
    byName: new Map(toolsMod.allTools.map((tool) => [tool.name, tool])),
  }));
}

// Some hosts defer tool definitions; others repeat these instructions for every tool. Keep a
// discoverable capability index here, with call details on each tool and shared rules in both places.
const instructions = [
  "HarmonyOS/ArkTS development tools. Discover by task: doctor environment; project create/sync/build; run deploy/launch; code SDK APIs/checks/LSP; knowledge docs; device logs/files/SQLite; ui interaction/tests/layout/scroll performance/recording; ui_flow record/replay; diagnose crashes; emulator lifecycle/boot modes/sensors; hot_reload patches; auth logins/teams; sign packages/certificates; skills user-managed skills/host setup; job wait/resume/read full artifacts.",
  "Use doctor for unknown/failing environments. Pass absolute project paths. Before answering ArkTS/ArkUI/@kit API questions, use knowledge action=search/read; exact signatures: code action=lsp op=hover/definition against the project SDK. Conflicts: project SDK declarations and a successful build > official docs > community hints, never an API contract.",
  "Fullscreen: await setWindowLayoutFullScreen(true) in UIAbility.onWindowStageCreate before loadContent. V2 API 23+: @Env(SystemProperties.WINDOW_AVOID_AREA) in vp. Inset foreground once.",
  "project build and run build_run already check edited files; no code check first. For running jobs use job action=wait, never repeat the operation. Inspect needs_input before resume; DEVICE_AMBIGUOUS/TEAM_AMBIGUOUS: ask the user, never choose silently. Invalid parameters execute nothing; follow the error.",
  "UI actions handle recognizable consent and setup/tours automatically, preserving selected defaults. If blocked, observe current controls before continuing, never retry blindly. Repeated page visits: ui_flow list/show first, reuse a matching flow. For new paths use ui act steps=[...]; after reports changes. Verify with ui assert, not screenshots alone. Save reusable paths with save_flow+assert; run then_flow replays after deploy; inspect flow.passed.",
  "Responses are summaries. Read any returned artifact id with job action=read artifact_id=<id>; line/limit page, grep filters. Artifacts and tracked local exports expire after 24h. Skill placement and updates are user-managed; no automatic distribution or synchronization.",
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
  const ids = [...artifactIds(value)];
  if (!ids.length) return undefined;
  const shown = ids.slice(0, 3).map(([id, field]) => `${field}: job action=read artifact_id=${id}`).join("; ");
  return `Complete content (summarised above) - ${shown}${ids.length > 3 ? `; +${ids.length - 3} more` : ""}. Page with line/limit, filter with grep`;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Structured, bounded response. Errors carry code/category/hint so hosts can self-correct. */
function respond(value: unknown, isError = false) {
  const content: Content[] = [];
  if (value && typeof value === "object" && "_image" in value) {
    const { _image, ...rest } = value as { _image?: { data: string; mime: string } };
    if (_image) content.push({ type: "image", data: _image.data, mimeType: _image.mime });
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
  const allowed = action && tool.params?.[action];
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

/**
 * tools/list goes into every host's model context: drop JSON Schema noise that carries no meaning
 * for the model (zod's int() emits +/-2^53 bounds on every integer). Validation is unaffected: the
 * server validates with the zod schema, not with this JSON. Pure.
 */
export function compactSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if ((k === "minimum" && v === Number.MIN_SAFE_INTEGER) || (k === "maximum" && v === Number.MAX_SAFE_INTEGER)) continue;
    out[k] = compactSchema(v);
  }
  // Some provider tool parsers inspect only a top-level argument's type before decoding it.
  // Keep the full reference and repeat its declared type; never infer or coerce tool input.
  const definitions = out.$defs as Record<string, { type?: string }> | undefined;
  if (definitions && out.properties) for (const field of Object.values(out.properties as Record<string, Record<string, unknown>>)) {
    if (typeof field.$ref === "string" && field.$ref.startsWith("#/$defs/")) {
      const type = definitions[field.$ref.slice(8)]?.type;
      if (type && field.type === undefined) field.type = type;
    }
  }
  return out;
}

/** Told once per process: the state database was found corrupted and recreated. */
async function recoveryNote() {
  const { takeRecoveryNote } = await import("./core/db.js");
  return takeRecoveryNote();
}

export async function serve() {
  let listed: unknown[] | undefined; // JSON Schemas are built on first tools/list, not at startup

  const server = new McpServer({ name: "deveco-mcp", version }, { tools: {}, resources: {}, prompts: {} }, instructions);
  server.on("tools/list", async () => {
    const { z, tools } = await loadTools();
    listed ??= tools.map((tool) => {
      const { $schema: _s, ...schema } = z.toJSONSchema(tool.schema, { io: "input" }) as Record<string, unknown>;
      return {
        name: tool.name, title: tool.title, description: tool.description,
        inputSchema: { ...(compactSchema(schema) as object), type: "object" },
        annotations: { readOnlyHint: tool.readOnly ?? false, openWorldHint: tool.openWorld ?? true },
      };
    });
    return { tools: listed };
  });
  server.on("tools/call", async (params, signal) => {
    // Malformed MCP envelopes and unknown tools are protocol errors. Valid tool arguments
    // retain the actionable structured errors below (unknown fields, schemas, execution).
    if (typeof params.name !== "string" || !params.name.trim()
      || (params.arguments !== undefined && !isRecord(params.arguments)))
      throw new ToolError("INVALID_INPUT", "tools/call requires a nonempty name and object arguments");
    const { z, byName } = await loadTools();
    const name = params.name;
    const tool = byName.get(name);
    if (!tool) throw new ToolError("INVALID_INPUT", `Unknown tool: ${name}`);
    let notes: string[] = [];
    try {
      const checked = checkArguments(tool, params.arguments ?? {});
      const args = checked.args;
      notes = checked.notes;
      const parsed = tool.schema.safeParse(args);
      if (!parsed.success) throw new ToolError("INVALID_INPUT", z.prettifyError(parsed.error), undefined, "Fix the listed fields and call again");
      const { withOperation } = await import("./core/operations.js");
      const result = await withOperation(name, parsed.data as Record<string, unknown>, signal, () => tool.handler(parsed.data, { signal }));
      const recovery = await recoveryNote();
      if (recovery) notes.push(recovery);
      const read = artifactHint(name, result, (params.arguments as Record<string, unknown> | undefined)?.action);
      const extra = { ...(notes.length ? { notes } : {}), ...(read ? { read_full: read } : {}) };
      return respond(Object.keys(extra).length && result && typeof result === "object" && !Array.isArray(result) ? { ...(result as object), ...extra } : result);
    } catch (error) {
      const recovery = await recoveryNote();
      if (recovery) notes.push(recovery);
      const err = errorResult(error);
      const read = artifactHint(name, err, (params.arguments as Record<string, unknown> | undefined)?.action);
      return respond({ error: err, ...(notes.length ? { notes } : {}), ...(read ? { read_full: read } : {}) }, true);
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
      import("./core/jobs.js"), import("./core/sessions.js"), import("./core/proc.js"), import("./core/db.js"), import("./core/operations.js"), import("./core/artifacts.js"),
    ]);
    await Promise.race([Promise.all([shutdownJobs(), closeAllSessions()]), new Promise((r) => setTimeout(r, 3000))])
      .catch((error) => process.stderr.write(`[shutdown] Cleanup failed: ${error.message}\n`));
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
  setImmediate(() => void import("./core/artifacts.js").then((m) => { if (!stopping) m.scheduleCleanup(); })
    .catch((error) => process.stderr.write(`[retention] Startup failed: ${error.message}\n`))).unref();
}
