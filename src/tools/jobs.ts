import { z } from "zod";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { MAX_WAIT_MS, tool } from "../registry.js";

/* Job definitions are registered lazily the first time a job-producing tool runs. */
let jobsReady: Promise<void> | undefined;
function ensureJobs() {
  return (jobsReady ??= import("../jobs.js").then(() => undefined));
}
async function waitResult(id: string, ms: number, signal: AbortSignal) {
  const status = await (await import("../core/jobs.js")).waitJob(id, ms, signal);
  if (status.status === "succeeded" && (status.kind === "ui_frame" || status.kind === "flow_replay" && status.result?.frame)) {
    const { session_id } = status.result;
    try {
      const picture = await (await import("../domains/ui-session.js")).presentJobFrame(session_id, id);
      return { ...status, session_id, phase: status.result.phase, epoch: status.result.epoch, ...picture };
    } catch (e) {
      throw new ToolError("UI_FRAME_STALE", "Video evidence is no longer valid in this process",
        { job_id: id, session_id, cause: errorResult(e),
          ...(status.kind === "flow_replay" && { progress: status.result.progress, effect_verified: status.result.effect_verified }) },
        "Request a new observation only. Do not replay any action.");
    }
  }
  if (status.kind !== "preview" || status.status !== "succeeded" || status.result?.closed === true) return status;
  const frames: { artifact_id?: string }[] = status.result?.frames ?? [];
  if (!frames.length && status.result?.complete === false && status.result.failures?.length) return status;
  const ids = frames.flatMap(f => f.artifact_id ? [f.artifact_id] : []);
  try {
    invariant(frames.at(-1)?.artifact_id, "EVIDENCE_MISSING", "Missing final preview image reference");
    const presentation = status.result.images;
    if (presentation === "overview" || presentation === "originals") {
      if (presentation === "overview" && status.result.comparison) ids.unshift(status.result.comparison.previous_artifact_id);
      const { presentImages } = await import("../domains/gallery.js");
      return { ...status, ...await presentImages(ids, presentation, signal) };
    }
    const { readArtifact } = await import("../core/artifacts.js");
    const result = await readArtifact(ids.at(-1)!, {}, signal);
    invariant("image" in result && result.image, "EVIDENCE_MISSING", "Missing final preview image");
    return { ...status, _image: { data: result.image, mime: result.mime } };
  } catch (error) {
    signal.throwIfAborted();
    throw new ToolError("EVIDENCE_MISSING", "Preview completed but its images could not be presented",
      { job_id: id, session_id: status.result?.session_id, artifact_ids: ids, cause: errorResult(error) },
      "Inspect job status or read the saved frames in smaller groups. Do not repeat the preview.");
  }
}

export async function startAndWait(kind: string, input: unknown, key: string | undefined, wait: number | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  await ensureJobs();
  const { startJob } = await import("../core/jobs.js");
  const { job_id, deduplicated } = await startJob(kind, input, key, signal);
  const status = await waitResult(job_id, wait ?? 1500, signal);
  return deduplicated ? { ...status, deduplicated } : status;
}

export const jobTool = tool({
  name: "job",
  focused: "wait(job_id), never resubmit. Inspect needs_input and effects before resume. read artifact_id(s), line/limit, grep, images=changes. Exports expire in 24h. metrics, release_idle. release_resource only for confirmed dead owner.",
  title: "Jobs",
  description: `read: reuse saved artifacts offline. artifact_ids for one overview (≤12), images=changes for [before,after] of equal size. Single artifact_id + crop or line/limit, grep. Artifacts and tracked local exports expire after 24h. wait: 20000 ms (max ${MAX_WAIT_MS}), repeat while running. status/list/cancel. resume failed/interrupted/needs_input only after inspection (force=true retries uncertain steps). metrics: RPC time/bytes, HDC, captures/images, RSS and workers. release_idle: close idle workers only. resources: reservations. release_resource(resource,owner_pid): confirmed dead owner only, reconcile effects first.`,
  schema: z.object({
    action: z.enum(["wait", "status", "list", "cancel", "resume", "read", "resources", "release_resource", "metrics", "release_idle"]),
    resource: z.string().optional(),
    owner_pid: z.number().int().positive().optional(),
    job_id: z.string().optional(),
    wait: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
    detail: z.boolean().optional(),
    force: z.boolean().optional(),
    status: z.string().optional().describe("list: filter by status"),
    limit: z.number().int().min(1).max(2000).optional(),
    artifact_id: z.string().min(1).optional(),
    artifact_ids: z.array(z.string().min(1)).min(1).max(12).optional(),
    images: z.enum(["overview", "originals", "changes"]).optional(),
    crop: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive() }).optional(),
    line: z.number().int().min(0).optional().describe("read: next_line (0-based)"),
    offset: z.number().int().min(0).optional().describe("read: next_offset within line"),
    grep: z.string().optional().describe("read: regex filter, e.g. 'error|ERROR'"),
  }),
  params: {
    metrics: [], release_idle: [], resources: [], release_resource: ["resource", "owner_pid"],
    wait: ["job_id", "wait"], status: ["job_id", "detail"], list: ["limit", "status"], cancel: ["job_id"],
    resume: ["job_id", "force"], read: ["artifact_id", "artifact_ids", "crop", "images", "line", "offset", "limit", "grep"],
  },
  async handler(input, { signal }) {
    if (input.action === "metrics") {
      const { rss, heapUsed } = process.memoryUsage();
      return { ...(await import("../core/metrics.js")).statistics(), server: { pid: process.pid, rss_bytes: rss, heap_used_bytes: heapUsed },
        worker_caches: (await import("../core/sessions.js")).cacheStatus() };
    }
    if (input.action === "release_idle") return (await import("../core/sessions.js")).releaseIdle();
    if (input.action === "resources") return (await import("../core/coordination.js")).resourceStatus();
    if (input.action === "release_resource") {
      invariant(input.resource && input.owner_pid, "INVALID_INPUT", "Exact resource and owner_pid required after reconciling side effects");
      return (await import("../core/coordination.js")).releaseResource(input.resource, input.owner_pid);
    }
    if (input.action === "read") {
      if (input.artifact_ids || input.crop || input.images) {
        invariant(input.line === undefined && input.offset === undefined && input.grep === undefined && input.limit === undefined &&
          (input.artifact_ids ? !input.artifact_id && !input.crop : input.artifact_id && input.crop && !input.images),
          "INVALID_INPUT", "Use artifact_ids with optional images, or artifact_id with crop. Omit text filters.");
        const { compareImages, gallery } = await import("../domains/gallery.js");
        if (input.images === "changes") return compareImages(input.artifact_ids!, signal);
        return gallery(input.artifact_ids ?? [input.artifact_id!], input.images ?? "overview", signal, input.crop);
      }
      invariant(input.artifact_id, "INVALID_INPUT", "artifact_id or artifact_ids is required");
      const { readArtifact } = await import("../core/artifacts.js");
      const result = await readArtifact(input.artifact_id, { line: input.line, offset: input.offset, limit: input.limit, grep: input.grep }, signal);
      if ("image" in result && result.image) {
        const { image, ...rest } = result;
        return { ...rest, _image: { data: image, mime: result.mime } };
      }
      return result;
    }
    await ensureJobs();
    const jobs = await import("../core/jobs.js");
    if (input.action === "list") return { jobs: await jobs.listJobs(input.limit ?? 20, input.status) };
    invariant(input.job_id, "INVALID_INPUT", "job_id is required");
    switch (input.action) {
      case "wait": return waitResult(input.job_id, input.wait ?? 20000, signal);
      case "status": return jobs.jobStatus(input.job_id, input.detail);
      case "cancel": return jobs.cancelJob(input.job_id);
      case "resume": return jobs.resumeJob(input.job_id, input.force);
    }
  },
});
