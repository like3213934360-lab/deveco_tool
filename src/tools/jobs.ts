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
  if (ms > 0 && ms < 1000 && status.next && "wait" in status.next) {
    return { ...status, hint: `wait=${ms} is ${ms} ms. To wait for completion use the same job_id with wait=${status.next.wait}. It returns as soon as the job finishes.` };
  }
  if (status.status === "succeeded" && (status.kind === "ui_frame" || status.kind === "flow_replay" && status.result?.frame)) {
    const { session_id } = status.result;
    try {
      const picture = await (await import("../domains/ui-session.js")).presentJobFrame(session_id, id);
      return { ...status, session_id, phase: status.result.phase, epoch: status.result.epoch, ...picture };
    } catch (e) {
      throw new ToolError("UI_FRAME_STALE", "Video evidence is no longer valid in this process",
        { job_id: id, session_id, cause: errorResult(e),
          ...(status.kind === "flow_replay" && { action_sent: status.result.action_sent,
            progress: status.result.progress, effect_verified: status.result.effect_verified }) },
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
  focused: "Wait same job_id wait=45000 ms, never resubmit. Check status AND result. Review needs_input/effects before resume. read: artifact_id for text/JSON. artifact_ids for images only [verify job_id], images=originals or changes(2). Exports 24h. Busy: resources with exact resource (device: or project:) wait=20000. release_resource: dead owner only.",
  title: "Jobs",
  description: `read: reuse saved artifacts offline. Optional job_id checks that every artifact belongs to that job. Inspect images already returned by preview. Read text or JSON one artifact_id at a time. Batch remaining image artifact_ids (1-12) for one overview or images=originals. For changes use artifact_ids=[before,after] of equal size with images=changes. Single artifact_id accepts images=originals or overview, crop alone, or text filters line/limit, grep. Artifacts and tracked local exports expire after 24h. wait: 20000 ms (max ${MAX_WAIT_MS}), repeat with the same job_id and wait=45000 while running. Check status and result (verdict/coverage when present). status/list/cancel. resume failed/interrupted/needs_input only after inspection (force=true retries uncertain steps). metrics: RPC time/bytes, HDC, captures/images, RSS and workers. release_idle: close idle workers only. resources: list reservations or wait without replay using the exact resource (device:<connection> or project:<absolute path>) and wait=20000. Snapshot only. Recheck foreground or project version and preview. release_resource(resource,owner_pid): confirmed dead owner only, reconcile effects first.`,
  schema: z.object({
    action: z.enum(["wait", "status", "list", "cancel", "resume", "read", "resources", "release_resource", "metrics", "release_idle"]),
    resource: z.string().optional(),
    owner_pid: z.number().int().positive().optional(),
    job_id: z.string().min(1).optional(),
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
    metrics: [], release_idle: [], resources: ["resource", "wait"], release_resource: ["resource", "owner_pid"],
    wait: ["job_id", "wait"], status: ["job_id", "detail"], list: ["limit", "status"], cancel: ["job_id"],
    resume: ["job_id", "force"], read: ["artifact_id", "artifact_ids", "job_id", "crop", "images", "line", "offset", "limit", "grep"],
  },
  async handler(input, { signal }) {
    if (input.action === "metrics") {
      const { rss, heapUsed } = process.memoryUsage();
      return { ...(await import("../core/metrics.js")).statistics(), server: { pid: process.pid, rss_bytes: rss, heap_used_bytes: heapUsed },
        worker_caches: (await import("../core/sessions.js")).cacheStatus() };
    }
    if (input.action === "release_idle") return (await import("../core/sessions.js")).releaseIdle();
    if (input.action === "resources") {
      if (input.resource !== undefined) return (await import("../core/operations.js")).waitForResource(input.resource, input.wait ?? 20000, signal);
      invariant(input.wait === undefined, "INVALID_INPUT", "Waiting requires resource=device:<exact connection> or project:<absolute path>");
      return (await import("../core/coordination.js")).resourceStatus();
    }
    if (input.action === "release_resource") {
      invariant(input.resource && input.owner_pid, "INVALID_INPUT", "Exact resource and owner_pid required after reconciling side effects");
      return (await import("../core/coordination.js")).releaseResource(input.resource, input.owner_pid);
    }
    if (input.action === "read") {
      const { artifact_id, artifact_ids, job_id, images, crop, line, offset, limit, grep } = input;
      const filtered = line !== undefined || offset !== undefined || limit !== undefined || grep !== undefined;
      if (artifact_ids || crop || images) {
        const ids = artifact_id ? [artifact_id] : artifact_ids;
        invariant(ids && !(artifact_id && artifact_ids), "INVALID_INPUT", "Use either artifact_id or artifact_ids");
        invariant(!filtered, "INVALID_INPUT", "Omit text filters when reading images");
        invariant(!crop || (artifact_id && !images), "INVALID_INPUT", "Use crop with artifact_id alone");
        const { compareImages, gallery } = await import("../domains/gallery.js");
        if (images === "changes") return compareImages(ids, signal, job_id);
        return gallery(ids, images ?? "overview", signal, crop, job_id);
      }
      invariant(artifact_id, "INVALID_INPUT", "artifact_id or artifact_ids is required");
      const { readArtifact } = await import("../core/artifacts.js");
      const result = await readArtifact(artifact_id, { job_id, line, offset, limit, grep }, signal);
      invariant(!filtered || "content" in result, "INVALID_INPUT", "Text filters require a text artifact");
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
