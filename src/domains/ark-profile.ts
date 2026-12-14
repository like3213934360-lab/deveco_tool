import { saveArtifact } from "../core/artifacts.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";

interface Frame { functionName: string; url: string; lineNumber: number; columnNumber: number }
interface Node { id: number; hitCount: number; callFrame: Frame; children: number[] }
interface Profile { tid: number; startTime: number; endTime: number; nodes: Node[]; samples: number[]; timeDeltas: number[] }

function valid(condition: unknown, reason: string): asserts condition {
  invariant(condition, "INVALID_INPUT", "Invalid ArkTS CPU profile: " + reason);
}
const integer = (value: number) => Number.isSafeInteger(value) && value >= 0;

function category(frame: Frame) {
  if (/^\((root|idle|program)\)$/i.test(frame.functionName)) return "unattributed";
  if (/\((NAPI|BUILTIN|ARKUI_ENGINE|RUNTIME|GC)\)$/i.test(frame.functionName) ||
      /(?:^|\/)foundation\/arkui\/|^\/(system|vendor|product)\//.test(frame.url)) return "runtime";
  return /\.(?:ets|ts|js|mjs)$/i.test(frame.url) && frame.lineNumber >= 0 ? "script" : "unattributed";
}

/** The recorded sample sequence and the node counters can disagree. Preserve both observations. */
export function arkProfile(input: string | object, limit: number, signal: AbortSignal) {
  let data: Profile;
  try { data = typeof input === "string" ? JSON.parse(input) : input as Profile; }
  catch { throw new ToolError("INVALID_INPUT", "Cannot parse CPU profile JSON. Check that profiling stopped and the entire file was transferred."); }
  valid(data && integer(data.tid) && integer(data.startTime) && integer(data.endTime) && data.endTime > data.startTime, "expected tid and start/end times in microseconds");
  const { nodes, samples, timeDeltas } = data;
  valid(Array.isArray(nodes) && nodes.length && Array.isArray(samples) && samples.length &&
    Array.isArray(timeDeltas) && timeDeltas.length === samples.length, "expected nodes and one time delta per sample");

  const tree = new Map<number, Node>(), children = new Set<number>(), hits = new Map<number, number>();
  for (const node of nodes) {
    signal.throwIfAborted();
    valid(node && integer(node.id) && !tree.has(node.id) && integer(node.hitCount) && Array.isArray(node.children), "invalid or duplicate node");
    const f = node.callFrame;
    valid(f && typeof f.functionName === "string" && typeof f.url === "string" &&
      Number.isSafeInteger(f.lineNumber) && f.lineNumber >= -1 && Number.isSafeInteger(f.columnNumber) && f.columnNumber >= -1, "invalid call frame");
    tree.set(node.id, node);
    for (const child of node.children) {
      valid(integer(child) && !children.has(child), "invalid or repeated child");
      children.add(child);
    }
  }
  let interval = 0;
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i]!, delta = timeDeltas[i]!;
    valid(tree.has(id) && integer(delta) && Number.isSafeInteger(interval + delta), "unknown sample or invalid delta");
    interval += delta;
    hits.set(id, (hits.get(id) ?? 0) + 1);
  }
  const roots = nodes.filter(n => !children.has(n.id));
  valid(roots.length === 1, "expected a single root");
  type Site = { file: string; line: number; column: number; function: string; samples: number; direct: number };
  const sites = new Map<string, Site>(), pending: { node: Node; site?: Site }[] = [{ node: roots[0]! }];
  const counts = { script: 0, runtime: 0, unattributed: 0 };
  const differences: { node: number; reported: number; observed: number }[] = [];
  let linked = 0, visited = 0, mismatches = 0;
  // Carry the nearest script frame down each edge once, even for a long recursive stack.
  while (pending.length) {
    signal.throwIfAborted();
    let { node, site } = pending.pop()!;
    visited++;
    const f = node.callFrame, kind = category(f), count = hits.get(node.id) ?? 0;
    counts[kind] += count;
    if (node.hitCount !== count) {
      mismatches++;
      if (differences.length < 5) differences.push({ node: node.id, reported: node.hitCount, observed: count });
    }
    if (kind === "script") {
      const key = JSON.stringify([f.url, f.lineNumber, f.columnNumber, f.functionName]);
      site = sites.get(key) ?? { file: f.url, line: f.lineNumber, column: f.columnNumber, function: f.functionName, samples: 0, direct: 0 };
      site.direct += count;
      sites.set(key, site);
    }
    if (site && kind !== "unattributed") { site.samples += count; linked += count; }
    for (const id of node.children) {
      const child = tree.get(id);
      valid(child, "missing child node");
      pending.push({ node: child, site });
    }
  }
  valid(visited === nodes.length, "unreachable node or cycle");
  const ranked = [...sites.values()].filter(s => s.samples > 0).sort((a, b) => b.samples - a.samples || b.direct - a.direct || a.file.localeCompare(b.file) || a.line - b.line);
  return {
    format: "arkts_cpu_profile", thread_id: data.tid, sample_count: samples.length, duration_ms: (data.endTime - data.startTime) / 1000,
    sample_interval_total_ms: interval / 1000, timing_consistent: interval === data.endTime - data.startTime,
    cpu_time_ms: null, leaf_samples: counts, linked_samples: linked,
    hit_counts: { mismatched_nodes: mismatches, examples: differences },
    hotspot_count: ranked.length, hotspots: ranked.slice(0, limit),
    note: "Counts use samples, not hitCount or CPU time. Each linked sample counts once at the nearest script location. Direct hits exclude runtime descendants. Locations are as recorded.",
  };
}

type Protocol = (method: string, signal: AbortSignal) => Promise<Record<string, unknown>>;

/** Keep the profiler transaction inside one debugger lease. A failed observation cannot retry user input. */
export async function profileOperation<T>(rpc: Protocol, pid: number, run: () => Promise<T>, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  let outcome: { value: T } | undefined, failed: unknown, started = false, profile: unknown;
  const cleanup = [];
  // Finish each control request even if the caller cancels. Otherwise a late start acknowledgement
  // could leave the VM sampling after this request returns.
  await rpc("Profiler.enable", AbortSignal.timeout(3000));
  try {
    signal.throwIfAborted();
    await rpc("Profiler.start", AbortSignal.timeout(3000));
    started = true;
    signal.throwIfAborted();
    outcome = { value: await run() };
  } catch (error) {
    failed = error;
  } finally {
    if (started) {
      try { profile = (await rpc("Profiler.stop", AbortSignal.timeout(5000))).profile; }
      catch (error) { cleanup.push(errorResult(error)); }
    }
    try { await rpc("Profiler.disable", AbortSignal.timeout(3000)); }
    catch (error) { cleanup.push(errorResult(error)); }
  }
  if (!outcome && !cleanup.length) throw failed;
  try {
    invariant(!cleanup.length, "DEVICE_CLEANUP_FAILED", "ArkTS profiler cleanup failed. Inspect the session before continuing.",
      { cleanup, ...(failed !== undefined && { operation: errorResult(failed) }) });
    signal.throwIfAborted();
    invariant(profile && typeof profile === "object", "EVIDENCE_MISSING", "VM did not return a CPU profile");
    const text = JSON.stringify(profile);
    invariant(Buffer.byteLength(text) <= 4_000_000, "EVIDENCE_MISSING", "Profile exceeds 4 MB. Capture a shorter operation.");
    const report = arkProfile(profile, limit, signal);
    invariant(report.thread_id === pid, "EVIDENCE_MISSING", "The profile is not from the selected main thread", { expected: pid, actual: report.thread_id });
    const artifact = await saveArtifact(text, "application/json");
    return { ...outcome!, cpu_profile: { ...report, report_artifact: artifact.artifact_id } };
  } catch (error) {
    if (!outcome) throw error;
    signal.throwIfAborted();
    return { ...outcome, cpu_error: errorResult(error) };
  }
}
