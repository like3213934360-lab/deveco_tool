import crypto from "node:crypto";
import { processIsGone } from "./pid.js";
import { setTimeout as delay } from "node:timers/promises";
import { scheduleCleanup, saveArtifact } from "./artifacts.js";
import { database, writeState } from "./db.js";
import { errorResult, invariant, ToolError } from "./errors.js";
import { jobWaitHint, MAX_WAIT_MS, resourceWaitHint } from "./limits.js";
import { isRecord } from "../mcp.js";

/**
 * Minimal durable task runner (replaces LangGraph):
 * - each step's output is persisted before the next starts;
 * - effect steps record intent before running and a receipt after, so a crash
 *   between the two is detected on restart and never blindly replayed;
 * - a restarted process resumes from the first incomplete step.
 */
type JobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted" | "needs_input";
export interface StepContext<I = any> {
  job_id: string;
  input: I;
  outputs: Record<string, any>;
  signal: AbortSignal;
  log(message: string): void;
}
export interface Step<I = any> {
  id: string;
  /** Mutates external state (install, sign, click). Guarded by intent/receipt records. */
  effect?: boolean;
  /** Even an explicit force-resume must reconcile this effect, never replay it blindly. */
  replay?: false;
  run(ctx: StepContext<I>): Promise<unknown>;
  /** After an interrupted effect: return the observed outcome, or undefined when unknown. */
  reconcile?(ctx: StepContext<I>): Promise<unknown>;
  /** Skip this step (output recorded as null). */
  when?(ctx: StepContext<I>): boolean;
}
interface JobDefinition<I = any> {
  kind: string;
  steps: Step<I>[];
  summarize?(outputs: Record<string, any>, input: I): unknown;
  /** Domain-owned compensation; the runner persists its outcome with the step journal. */
  onFailure?(ctx: StepContext<I>, error: unknown): Promise<void>;
}

interface JobRow {
  id: string; kind: string; key: string | null; status: JobStatus; input: string; step: string | null;
  outputs: string; result: string | null; error: string | null; owner: number | null; created: number; updated: number;
}
type JobState = Pick<JobRow, "id" | "kind" | "status" | "step" | "owner" | "created" | "updated">;
const stateColumns = "id,kind,status,step,owner,created,updated";

const definitions = new Map<string, JobDefinition>();
const running = new Map<string, { controller: AbortController; done: Promise<void> }>();
const launching = new Set<string>();

export function defineJob<I>(definition: JobDefinition<I>) {
  definitions.set(definition.kind, definition as JobDefinition);
  return definition;
}

async function row(id: string): Promise<JobRow> {
  const found = (await database()).prepare("SELECT * FROM jobs WHERE id=?").get(id) as JobRow | undefined;
  invariant(found, "NOT_FOUND", `Job ${id} does not exist`);
  return found;
}
async function update(id: string, fields: Partial<Omit<JobRow, "id">>) {
  const keys = Object.keys(fields);
  await writeState((db) => {
    const now = Date.now();
    db.prepare(`UPDATE jobs SET ${keys.map((k) => `${k}=?`).join(",")},updated=? WHERE id=?`)
      .run(...keys.map((k) => (fields as Record<string, any>)[k] ?? null), now, id);
    if (fields.status && fields.status !== "running" && running.has(id))
      db.prepare("UPDATE job_timing SET finished=? WHERE job_id=? AND finished IS NULL").run(now, id);
  });
}
async function event(id: string, message: string) {
  await writeState((db) => db.prepare("INSERT INTO events(job_id,at,message) VALUES(?,?,?)").run(id, Date.now(), message.slice(0, 2000)));
}

function smartFlowStep(kind: string, input: unknown) {
  if (!isRecord(input) || !input.smart) return;
  if (kind === "flow_replay") return "replay";
  if ((kind === "build_run" || kind === "deploy") && input.then_flow) return "flow";
}

/** Start a job. The same `key` with the same input returns the existing job (idempotent). */
export async function startJob<I>(kind: string, input: I, key?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  invariant(definitions.has(kind), "INVALID_INPUT", `Unknown job kind ${kind}`);
  // Snapshot before awaiting the database. Preview samples are execution-only, including
  // per-variant samples. Their canonical digest still binds a request_key to one intent.
  const snapshot = JSON.stringify(input);
  const payload = smartFlowStep(kind, input) ? JSON.stringify(input, (name, value) =>
    (name === "variables" || name === "flow_variables" || name === "grant") && value !== undefined
      ? { sha256: crypto.createHash("sha256").update(canonicalJson(value)).digest("hex") } : value)
    : kind === "preview" ? JSON.stringify(input, (name, value) =>
    name === "data" && value !== undefined
      ? { sha256: crypto.createHash("sha256").update(canonicalJson(value)).digest("hex") } : value) : snapshot;
  const id = `j_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  launching.add(id);
  try {
    const result = await writeState((db) => {
      if (key) {
        const existing = db.prepare("SELECT id,kind,input FROM jobs WHERE key=?").get(key) as { id: string; kind: string; input: string } | undefined;
        if (existing) {
          invariant(existing.kind === kind && jobIntent(existing.input) === jobIntent(payload), "CONFLICT", `request_key ${key} was already used with different input`,
            { job_id: existing.id }, "Use a new request_key for a new intent");
          return { job_id: existing.id, deduplicated: true };
        }
      }
      const now = Date.now();
      db.prepare("INSERT INTO jobs(id,kind,key,status,input,created,updated,owner) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, kind, key ?? null, "queued", payload, now, now, process.pid);
      db.prepare("INSERT INTO job_timing(job_id,attempt,started,prior_ms) VALUES(?,1,?,0)").run(id, now);
      return { job_id: id, deduplicated: false };
    }, signal);
    if (!result.deduplicated) execute(result.job_id, payload === snapshot ? undefined : snapshot);
    return result;
  } finally { launching.delete(id); }
}

function jobIntent(payload: string) {
  const data = JSON.parse(payload);
  if (data && typeof data === "object" && !Array.isArray(data)) {
    delete data.wait;
    delete data.request_key;
  }
  return canonicalJson(data);
}

function canonicalJson(data: unknown) {
  return JSON.stringify(data, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  });
}

function execute(id: string, temporaryInput?: string) {
  invariant(!running.has(id), "CONFLICT", "Job is already running");
  const controller = new AbortController();
  const handle = { controller, done: Promise.resolve() };
  running.set(id, handle);
  const done = (async () => {
    let outputs: Record<string, any> = {};
    let smartStep: ReturnType<typeof smartFlowStep>;
    try {
      const current = await row(id);
      const definition = definitions.get(current.kind);
      invariant(definition, "INTERNAL", `Job kind ${current.kind} is not registered`);
      const input = JSON.parse(temporaryInput ?? current.input);
      smartStep = smartFlowStep(current.kind, input);
      outputs = JSON.parse(current.outputs);
      // A resume claims the job and clears the previous attempt's visible state atomically.
      if (current.status === "queued") await update(id, { status: "running" });
      input._job_id = id;
      if (outputs.target?.target) input.target = outputs.target.target;
      const ctx: StepContext = { job_id: id, input, outputs, signal: controller.signal, log: (message) => {
        void event(id, message).catch((error: unknown) => { controller.abort(error); process.stderr.write(`[jobs] Event persistence failed: ${String(error)}\n`); });
      } };
      const { withOperation } = await import("./operations.js");
      await withOperation(`job:${current.kind}`, input, controller.signal, async () => {
        try {
          for (const step of definition.steps) {
            if (step.id in outputs) continue;
            controller.signal.throwIfAborted();
            if (step.when && !step.when(ctx)) {
              outputs[step.id] = null;
              continue;
            }
            await update(id, { step: step.id });
            await event(id, `step ${step.id} started`);
            let value: unknown;
            if (step.effect) {
              const db = await database();
              const effect = db.prepare("SELECT state,receipt FROM effects WHERE job_id=? AND step=?").get(id, step.id) as { state: string; receipt: string | null } | undefined;
              if (effect?.state === "done") value = JSON.parse(effect.receipt ?? "null");
              else if (effect?.state === "intent") {
                // The previous attempt may or may not have taken effect.
                value = step.reconcile ? await step.reconcile(ctx) : undefined;
                if (value === undefined)
                  throw new ToolError("EFFECT_UNCERTAIN", `Step ${step.id} was interrupted and its outcome is unknown`,
                    { step: step.id }, step.replay === false ? "Inspect external state, then resume to reconcile; force cannot replay this step" : "Inspect the device/project, then call job resume with force=true to run the step again");
              } else {
                await writeState((db) => db.prepare("INSERT OR REPLACE INTO effects(job_id,step,state,updated) VALUES(?,?,?,?)").run(id, step.id, "intent", Date.now()), controller.signal);
                controller.signal.throwIfAborted();
                value = await step.run(ctx);
              }
              await writeState((db) => db.prepare("UPDATE effects SET state='done',receipt=?,updated=? WHERE job_id=? AND step=?")
                .run(JSON.stringify(value ?? null), Date.now(), id, step.id));
            } else value = await step.run(ctx);
            outputs[step.id] = value ?? null;
            await update(id, { outputs: JSON.stringify(outputs) });
            await event(id, `step ${step.id} finished`);
          }
          controller.signal.throwIfAborted();
          const result = definition.summarize ? definition.summarize(outputs, input) : outputs;
          await update(id, { status: "succeeded", step: null, result: await boundedJson(result, id, current.kind) });
        } catch (error) {
          try { await definition.onFailure?.(ctx, error); } catch (compensationError) { error = compensationError; }
          throw error;
        }
      });
    } catch (error) {
      const failure = errorResult(error);
      // Cancellation can arrive during final cleanup or journal writes, after the action returned.
      if (controller.signal.aborted && smartStep && outputs[smartStep]) {
        const { session_id, progress, action_sent, effect_verified } = outputs[smartStep];
        failure.details = { progress, action_sent, ...(smartStep === "replay" ? { session_id, action_completed: true, effect_verified }
          : { launched: true, installed: !!outputs.install, flow_completed: true }), ...failure.details };
      }
      if (smartStep === "replay" && failure.details) {
        const { session_id, progress, failed_step, stopped_at, completed_steps, action_completed, action_sent, effect_verified, cause, next, resource } = failure.details;
        const busy = failure.code === "RESOURCE_BUSY" && isRecord(next) && next.tool === "job";
        const blocking = busy && next.action === "wait"
          && typeof next.job_id === "string" && /^j_[a-z0-9]+$/.test(next.job_id) && next.job_id !== id ? next.job_id : undefined;
        const project = busy && next.action === "resources" && typeof resource === "string"
          && resource.startsWith("project:") && next.resource === resource;
        failure.details = { session_id, progress, failed_step, stopped_at, completed_steps, action_completed, action_sent,
          ...(typeof effect_verified === "boolean" && { effect_verified }),
          ...(blocking && { next: jobWaitHint(blocking) }),
          ...(project && { resource, next: resourceWaitHint(resource) }),
          ...(!!cause && { reason: (cause as { code?: string }).code }) };
      }
      const shutdown = (controller.signal.reason as ToolError | undefined)?.code === "SHUTDOWN";
      const status: JobStatus = shutdown ? "interrupted" : failure.code === "EFFECT_UNCERTAIN" ? "needs_input" : controller.signal.aborted ? "cancelled" : "failed";
      await update(id, { status, error: JSON.stringify(failure), outputs: JSON.stringify(outputs) });
      await event(id, `${status}: ${failure.code} ${failure.message}`);
    } finally {
      if (running.get(id) === handle) running.delete(id);
      scheduleCleanup(1000, "jobs");
    }
  })();
  handle.done = done.catch((error: unknown) => { process.stderr.write(`[jobs] Could not persist terminal state for ${id}: ${String(error)}\n`); });
}

// Apply only at a public boundary. The durable input, step journal and effect receipts must
// retain their original values for deduplication, reconciliation and resume.
function publicField(key: string, value: unknown) {
  if (!key || value === null || value === undefined) return value;
  if (/^(?:flow_?)?variables$/i.test(key)) {
    return typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).map(name => [name, "[redacted]"])) : "[redacted]";
  }
  return /(?:password|passphrase|pwd|secret|private[_-]?key|api[_-]?key|access[_-]?token|refresh[_-]?token|^token|^authorization|^cookies?|^credentials?)$/i.test(key)
    ? "[redacted]" : value;
}

const detailBudget = 64 * 1024;
/** Large results go to an artifact so job rows and responses stay small. */
async function boundedJson(value: unknown, jobId: string, kind: string) {
  const json = JSON.stringify(value ?? null, publicField);
  if (Buffer.byteLength(json) <= detailBudget) return json;
  const artifact = await saveArtifact(json, "application/json", jobId);
  const receipt = { result_artifact: artifact.artifact_id, note: "Result too large; read it with job read" };
  // The CLI exits on the verification verdict. A successful job only means the plan ran.
  if (kind === "verify") {
    const { verdict, scope, evidence, report_artifact } = JSON.parse(json);
    return JSON.stringify({ ...receipt, verdict, scope, evidence, report_artifact });
  }
  if (kind !== "preview") return JSON.stringify(receipt);
  // Keep a bounded index of saved frames. Polling needn't parse the full layout report
  // or write any new evidence, even when the caller wants the final image inline.
  const { frames, session_id, idle_ms, replayable, replayed_steps, comparison, variants, images: presentation } = JSON.parse(json);
  invariant(frames?.at(-1)?.artifact_id, "EVIDENCE_MISSING", "Missing final preview image reference");
  const images = frames.filter((f: { artifact_id?: string }) => f.artifact_id)
    .map(({ variant, step, artifact_id }: Record<string, unknown>) => ({ variant, step, artifact_id }));
  return JSON.stringify({ ...receipt, session_id, idle_ms, replayable, replayed_steps, comparison, variants, images: presentation, frame_count: frames.length, frames: images });
}

// Complete small receipts first, even if an earlier step returned a massive UI tree.
// No new artifacts are written by status polling. The normal result and error retain their evidence.
const receiptKeys = new Set(["project", "target", "install", "cleanup", "compensation", "reachability", "preflight",
  "stamp", "package_files", "source_identity", "error", "errors", "passed", "verdict", "status"]);
function preview(fields: Record<string, unknown>, budget: number, depth = 0) {
  const priority = (key: string) => receiptKeys.has(key) || /artifact(?:_id)?$/.test(key);
  const entries = Object.entries(fields).map(([key, value]) => ({
    key, value, bytes: Buffer.byteLength(JSON.stringify({ [key]: value })),
  })).sort((a, b) => Number(priority(b.key)) - Number(priority(a.key)) || a.bytes - b.bytes);
  let remaining = budget - 2;
  const kept: [string, unknown][] = [];
  for (const [index, { key, value, bytes }] of entries.entries()) {
    // Reserve one omission marker per remaining checkpoint, even when the previous value just fits.
    const available = remaining - (!depth ? Math.min(remaining / 2, 128 * (entries.length - index - 1)) : 0);
    if (bytes <= available) {
      kept.push([key, value]);
      remaining -= bytes;
    } else if (!depth) {
      const summary = value && typeof value === "object" && !Array.isArray(value)
        ? preview(value as Record<string, unknown>, Math.min(available - 128, 4096), 1) : {};
      const marker = { ...summary, detail_omitted: true, bytes };
      const size = Buffer.byteLength(JSON.stringify({ [key]: marker }));
      if (size <= remaining) { kept.push([key, marker]); remaining -= size; }
    }
  }
  return Object.fromEntries(kept);
}

// Single-step jobs return outputs[step] directly. Multi-step summaries also lift or rename
// individual fields. Index only those two levels, comparing the exact public JSON, never hashes.
// A JSON Pointer is local to this response. The result and durable checkpoint remain unchanged.
const shareAt = 4096;
function referenceResult(outputs: Record<string, unknown>, result: unknown) {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const pointers = new Map<string, string>();
  function index(value: unknown, path: string, depth: number) {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) < shareAt) return;
    if (!pointers.has(json)) pointers.set(json, path);
    if (depth < 2 && object(value)) for (const [key, child] of Object.entries(value)) {
      const token = key.replaceAll("~", "~0").replaceAll("/", "~1");
      if (token.length < 256) index(child, `${path}/${token}`, depth + 1);
    }
  }
  index(result, "/result", 0);
  function compact(fields: Record<string, unknown>, depth: number) {
    for (const [key, value] of Object.entries(fields)) {
      if (receiptKeys.has(key) || key === "assert" || object(value) && (value.error || value.passed === false || value.status === "failed")) continue;
      const json = JSON.stringify(value);
      const same_as = pointers.get(json);
      if (same_as) fields[key] = { same_as, bytes: Buffer.byteLength(json) };
      else if (!depth && object(value) && Buffer.byteLength(json) >= shareAt) compact(value, 1);
    }
  }
  compact(outputs, 0);
}

function publicDetail(row: JobRow, result: unknown) {
  const input = JSON.parse(row.input, publicField), outputs = JSON.parse(row.outputs, publicField);
  if (row.kind === "auto_sign") {
    for (const receipt of [outputs.certificate, outputs.profile]) if (receipt?.object) receipt.object = "[redacted]";
  }
  const largeInput = Buffer.byteLength(row.input) > detailBudget || Buffer.byteLength(JSON.stringify(input)) > detailBudget;
  // Avoid a second pass over giant checkpoints. Near the limit, deduplicate before deciding
  // whether anything needs to be omitted (the journal wrapper alone can push a result over).
  const oversize = Buffer.byteLength(row.outputs) > detailBudget * 2;
  const visible = oversize ? preview(outputs, detailBudget) : outputs;
  if (row.status === "succeeded" && row.result && Buffer.byteLength(row.result) >= shareAt) referenceResult(visible, result);
  const largeOutputs = !oversize && Buffer.byteLength(JSON.stringify(visible)) > detailBudget;
  return {
    input: largeInput ? preview(input, detailBudget) : input,
    outputs: largeOutputs ? preview(visible, detailBudget) : visible,
    ...(largeInput || largeOutputs || oversize ? { detail_omitted: { input: largeInput, outputs: largeOutputs || oversize,
      note: "Large checkpoint values omitted from this view. Resume data is unchanged." } } : {}),
  };
}

function isOrphan({ id, owner }: Pick<JobRow, "id" | "owner">) {
  return !running.has(id) && !launching.has(id) && (!owner || owner === process.pid || processIsGone(owner));
}
function interruptJob({ id, owner, updated }: Pick<JobRow, "id" | "owner" | "updated">) {
  return writeState((db) => db.prepare("UPDATE jobs SET status='interrupted',updated=? WHERE id=? AND status IN ('queued','running') AND owner IS ? AND updated=?")
    .run(Date.now(), id, owner, updated));
}

/**
 * A queued/running row that no live process owns belongs to a crashed server: mark it interrupted
 * on first read (startup recovery runs later, off the handshake path, and may not have run yet).
 */
async function settleOrphan(id: string, known?: JobState): Promise<JobState> {
  const current = known ?? (await database()).prepare(`SELECT ${stateColumns} FROM jobs WHERE id=?`).get(id) as JobState | undefined;
  invariant(current, "NOT_FOUND", `Job ${id} does not exist`);
  if ((current.status === "queued" || current.status === "running") && isOrphan(current)) {
    await interruptJob(current);
    return (await database()).prepare(`SELECT ${stateColumns} FROM jobs WHERE id=?`).get(id) as JobState;
  }
  return current;
}

type StatusRow = JobState & Pick<JobRow, "result" | "error">;
type Timing = { started: number | null; finished: number | null; prior_ms: number | null; attempt: number | null };
async function statusRow(id: string, detail: boolean): Promise<(StatusRow | JobRow) & Timing> {
  const columns = detail ? "jobs.*" : stateColumns + ",result,error";
  const current = (await database()).prepare(`SELECT ${columns},started,finished,prior_ms,attempt FROM jobs
    LEFT JOIN job_timing ON jobs.id=job_timing.job_id WHERE jobs.id=?`).get(id) as ((StatusRow | JobRow) & Timing) | undefined;
  invariant(current, "NOT_FOUND", `Job ${id} does not exist`);
  return current;
}

export async function jobStatus(id: string, detail = false) {
  let current = await statusRow(id, detail);
  if (await settleOrphan(id, current) !== current) current = await statusRow(id, detail);
  const events = (await database())
    .prepare("SELECT at,message FROM events WHERE job_id=? ORDER BY id DESC LIMIT ?")
    .all(id, detail ? 50 : 5) as { at: number; message: string }[];
  const result = current.result ? JSON.parse(current.result, publicField) : undefined;
  const live = current.status === "queued" || current.status === "running";
  const now = Date.now(), end = live ? now : current.finished;
  // A killed owner leaves an unknown finish time. Do not count offline recovery waits as work.
  const attemptMs = end !== null && current.started !== null ? Math.max(0, end - current.started) : null;
  const base = {
    job_id: current.id,
    kind: current.kind,
    status: current.status,
    ...(live && { next: jobWaitHint(id) }),
    ...(current.step ? { step: current.step } : {}),
    elapsed_ms: Math.max(0, (live ? now : current.updated) - current.created),
    timing: { attempt: current.attempt, attempt_ms: attemptMs,
      active_ms: attemptMs !== null && current.prior_ms !== null ? current.prior_ms + attemptMs : null },
    ...(current.result ? { result } : {}),
    ...(current.error ? { error: JSON.parse(current.error, publicField) } : {}),
    recent_events: events.reverse().map((e) => e.message),
    ...("outputs" in current ? publicDetail(current, result) : {}),
  };
  if (!live && current.status !== "succeeded" && await liveInput(current)) return { ...base, resume_blocked: liveReason };
  if (current.status === "needs_input" || current.status === "interrupted") {
    if (await transientPreview(current)) return { ...base, resume_blocked: transientReason };
    return { ...base, next: { tool: "job", action: "resume", job_id: id } };
  }
  return base;
}

/** Local jobs notify directly; another server's durable state is checked at most four times/sec. */
export async function waitJob(id: string, ms = 1000, signal?: AbortSignal) {
  const deadline = performance.now() + Math.max(0, Math.min(ms, MAX_WAIT_MS));
  for (;;) {
    signal?.throwIfAborted();
    const current = await settleOrphan(id), remaining = deadline - performance.now();
    if (!["queued", "running"].includes(current.status) || remaining <= 0) break;
    const handle = running.get(id);
    if (!handle) { await delay(Math.min(remaining, 250), undefined, { signal }); continue; }
    const timer = new AbortController();
    try {
      await Promise.race([handle.done, delay(remaining, undefined, { signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal })]);
    } finally { timer.abort(); }
    break;
  }
  return jobStatus(id);
}

export async function cancelJob(id: string) {
  const handle = running.get(id);
  if (handle) {
    handle.controller.abort(new ToolError("CANCELLED", "Cancelled by request"));
    // Cleanup can outlive a host request. Report its actual state while it finishes.
    const status = await waitJob(id, 1000);
    return { ...status, ...(["queued", "running"].includes(status.status) ? { cancellation_requested: true } : {}) };
  } else {
    const current = await settleOrphan(id);
    invariant(!["queued", "running"].includes(current.status), "RESOURCE_BUSY", "Job belongs to another live MCP server; cancellation was not delivered",
      { job_id: id, owner_pid: current.owner }, "Cancel from the owning connection, or wait for completion; do not restart the operation");
    if (["queued", "interrupted", "needs_input"].includes(current.status)) await update(id, { status: "cancelled" });
  }
  return jobStatus(id);
}

const liveReason = "Observation and smart flow jobs cannot replay inputs. Inspect the original session and resume only verified progress.";
async function liveInput(current: JobState) {
  if (current.kind === "ui_frame") return true;
  if (!["flow_replay", "deploy", "build_run"].includes(current.kind)) return false;
  const row = (await database()).prepare("SELECT input FROM jobs WHERE id=?").get(current.id) as { input: string };
  const input = JSON.parse(row.input);
  const step = smartFlowStep(current.kind, input);
  return step === "replay" || step === "flow" &&
    (input.flow_variables !== undefined || current.step === "flow" || current.step === "assert");
}

const transientReason = "Preview samples and live sessions cannot be resumed. Submit a new preview with its original inputs.";
async function transientPreview(current: JobState) {
  if (current.kind !== "preview") return false;
  const row = (await database()).prepare("SELECT input FROM jobs WHERE id=?").get(current.id) as { input: string };
  const input = JSON.parse(row.input);
  return Boolean(input.session || input.data || input.variants?.some((v: { data?: unknown }) => v.data));
}

export async function resumeJob(id: string, force = false) {
  const current = await settleOrphan(id);
  invariant(!running.has(id) && !launching.has(id), "CONFLICT", "Job is already running");
  invariant(["interrupted", "needs_input", "failed"].includes(current.status), "INVALID_INPUT", `Job is ${current.status}; only interrupted, needs_input or failed jobs can resume`);
  invariant(definitions.has(current.kind), "INVALID_INPUT", `Job kind ${current.kind} is not registered`);
  invariant(!await liveInput(current), "INVALID_INPUT", liveReason);
  invariant(!await transientPreview(current), "INVALID_INPUT", transientReason);
  launching.add(id);
  try {
    await writeState((db) => {
      const now = Date.now();
      const claimed = db.prepare("UPDATE jobs SET status='running',owner=?,updated=?,error=NULL,result=NULL,step=NULL WHERE id=? AND status IN ('interrupted','needs_input','failed') AND owner IS ? AND updated=?")
        .run(process.pid, now, id, current.owner, current.updated);
      invariant(claimed.changes === 1 && !running.has(id), "CONFLICT", "Job was claimed or changed by another request");
      db.prepare(`INSERT INTO job_timing(job_id,started) VALUES(?,?)
        ON CONFLICT(job_id) DO UPDATE SET attempt=attempt+1, started=excluded.started, finished=NULL,
          prior_ms=prior_ms+max(0,finished-started)`).run(id, now);
      if (force) for (const step of definitions.get(current.kind)!.steps)
        if (step.replay !== false) db.prepare("DELETE FROM effects WHERE job_id=? AND step=? AND state='intent'").run(id, step.id);
    });
    execute(id);
  } finally { launching.delete(id); }
  return jobStatus(id);
}

export async function listJobs(limit = 20, status?: string) {
  const db = await database();
  const rows = (status
    ? db.prepare(`SELECT ${stateColumns} FROM jobs WHERE status=? ORDER BY updated DESC LIMIT ?`).all(status, limit)
    : db.prepare(`SELECT ${stateColumns} FROM jobs ORDER BY updated DESC LIMIT ?`).all(limit)) as JobState[];
  const settled: JobState[] = [];
  for (const current of rows) settled.push(await settleOrphan(current.id, current));
  return settled.filter((r) => !status || r.status === status)
    .map((r) => ({ job_id: r.id, kind: r.kind, status: r.status, step: r.step, updated: new Date(r.updated).toISOString() }));
}

/** On startup: jobs owned by dead processes become interrupted (never auto-replayed). */
export async function recoverJobs() {
  const db = await database();
  const rows = db.prepare("SELECT id,owner,updated FROM jobs WHERE status IN ('queued','running')").all() as { id: string; owner: number | null; updated: number }[];
  for (const row of rows) if (isOrphan(row)) await interruptJob(row);
}

export async function shutdownJobs() {
  for (const { controller } of running.values()) controller.abort(new ToolError("SHUTDOWN", "Server shutting down"));
  await Promise.all([...running.values()].map((r) => r.done));
}
