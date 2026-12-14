import { z } from "zod";
import { invariant } from "../core/errors.js";
import { MAX_WAIT_MS, tool } from "../registry.js";

/* Job definitions are registered lazily the first time a job-producing tool runs. */
let jobsReady: Promise<void> | undefined;
function ensureJobs() {
  return (jobsReady ??= import("../jobs.js").then(() => undefined));
}
async function waitResult(id: string, ms: number, signal: AbortSignal) {
  const status = await (await import("../core/jobs.js")).waitJob(id, ms, signal);
  if (status.kind !== "preview" || status.status !== "succeeded" || status.result?.closed === true) return status;
  const artifact = status.result?.frames?.at(-1);
  invariant(artifact?.artifact_id, "EVIDENCE_MISSING", "Missing final preview image reference");
  const { readArtifact } = await import("../core/artifacts.js");
  const result = await readArtifact(artifact.artifact_id, {}, signal);
  invariant("image" in result && result.image, "EVIDENCE_MISSING", "Missing final preview image");
  return { ...status, _image: { data: result.image, mime: result.mime } };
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
  title: "Jobs",
  description: `metrics: local process call latency, errors and size. resources lists same-host reservations; release_resource(resource,owner_pid): exact owner, confirmed dead; reconcile effects first. wait: default 20000 ms (max ${MAX_WAIT_MS}); repeat while running, never restart. status/list/cancel; resume failed/interrupted/needs_input only after inspection (force=true retries uncertain steps). read: full log/report/image artifacts by artifact_id; line/limit page, grep filters. Artifacts and tracked local exports expire after 24h.`,
  schema: z.object({
    action: z.enum(["wait", "status", "list", "cancel", "resume", "read", "resources", "release_resource", "metrics"]),
    resource: z.string().optional(),
    owner_pid: z.number().int().positive().optional(),
    job_id: z.string().optional(),
    wait: z.number().int().min(0).max(MAX_WAIT_MS).optional(),
    detail: z.boolean().optional(),
    force: z.boolean().optional(),
    status: z.string().optional().describe("list: filter by status"),
    limit: z.number().int().min(1).max(2000).optional(),
    artifact_id: z.string().optional(),
    line: z.number().int().min(0).optional().describe("read: next_line (0-based)"),
    offset: z.number().int().min(0).optional().describe("read: next_offset within line"),
    grep: z.string().optional().describe("read: regex filter, e.g. 'error|ERROR'"),
  }),
  params: {
    metrics: [], resources: [], release_resource: ["resource", "owner_pid"],
    wait: ["job_id", "wait"], status: ["job_id", "detail"], list: ["limit", "status"], cancel: ["job_id"],
    resume: ["job_id", "force"], read: ["artifact_id", "line", "offset", "limit", "grep"],
  },
  async handler(input, { signal }) {
    if (input.action === "metrics") return (await import("../core/metrics.js")).statistics();
    if (input.action === "resources") return (await import("../core/coordination.js")).resourceStatus();
    if (input.action === "release_resource") {
      invariant(input.resource && input.owner_pid, "INVALID_INPUT", "Exact resource and owner_pid required after reconciling side effects");
      return (await import("../core/coordination.js")).releaseResource(input.resource, input.owner_pid);
    }
    await ensureJobs();
    const jobs = await import("../core/jobs.js");
    if (input.action === "list") return { jobs: await jobs.listJobs(input.limit ?? 20, input.status) };
    if (input.action === "read") {
      invariant(input.artifact_id, "INVALID_INPUT", "artifact_id is required");
      const { readArtifact } = await import("../core/artifacts.js");
      const result = await readArtifact(input.artifact_id, { line: input.line, offset: input.offset, limit: input.limit, grep: input.grep }, signal);
      if ("image" in result && result.image) {
        const { image, ...rest } = result;
        return { ...rest, _image: { data: image, mime: result.mime } };
      }
      return result;
    }
    invariant(input.job_id, "INVALID_INPUT", "job_id is required");
    switch (input.action) {
      case "wait": return waitResult(input.job_id, input.wait ?? 20000, signal);
      case "status": return jobs.jobStatus(input.job_id, input.detail);
      case "cancel": return jobs.cancelJob(input.job_id);
      case "resume": return jobs.resumeJob(input.job_id, input.force);
    }
  },
});
