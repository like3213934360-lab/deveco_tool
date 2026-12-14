import { acceptAgreements, act, automaticActions, dumpTree, treeSignature, type Action, type ActionObservation } from "./ui.js";
import { shell } from "./device.js";
import { setTimeout as delay } from "node:timers/promises";
import { saveArtifact } from "../core/artifacts.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";

/** One display per measurement. Never merge timestamps from different screens. */
export function parseComposerFps(text: string) {
  const parts = text.split(/^The fps of screen \[Id:\d+\] is:[ \t]*\r?$/m);
  if (parts.length !== 2 || !text.includes("The fps of screen [Id:0] is:")) return;
  const block = parts[1]!.trimStart().split(/\r?\n[ \t]*\r?\n/, 1)[0]!.trim();
  const lines = block.split(/\r?\n/);
  if (!lines.every(line => /^(?:0|\d{10,})$/.test(line) && Number.isSafeInteger(Number(line)))) return;
  return lines.map(Number).filter(n => n > 0);
}

/** Merge polled dumps (overlapping windows) into one ascending, de-duplicated series. Pure. */
export function mergeFrames(...series: number[][]) {
  return [...new Set(series.flat())].sort((a, b) => a - b);
}

/**
 * Descriptive statistics for observed short intervals. Longer gaps remain explicit:
 * they may be idle, a stall or missing samples, and prevent a quality verdict.
 * A dropped/janky frame is a gap longer than 1.5 refresh intervals. Pure.
 */
export function frameStats(timestampsNs: number[], reportedHz?: number, idleMs = 200) {
  const ts = [...timestampsNs].sort((a, b) => a - b);
  const gaps: number[] = [];
  const intervals: { start_ns: number; end_ns: number; duration_ms: number; excluded: boolean }[] = [];
  for (let i = 1; i < ts.length; i++) {
    const ms = (ts[i]! - ts[i - 1]!) / 1e6;
    if (ms > 0) intervals.push({ start_ns: ts[i - 1]!, end_ns: ts[i]!, duration_ms: ms, excluded: ms > idleMs });
    if (ms > 0 && ms <= idleMs) gaps.push(ms);
  }
  if (gaps.length < 10) return undefined;
  const sorted = [...gaps].sort((a, b) => a - b);
  // LTPO panels idle at 60 Hz and switch to 120 Hz while animating, so a reading taken before or after
  // the gesture is wrong. The steady frame interval (10th percentile) gives the rate actually used.
  const inferred = [30, 60, 90, 120, 144].reduce((best, hz) => (Math.abs(1000 / hz - sorted[Math.floor(sorted.length * 0.1)]!) < Math.abs(1000 / best - sorted[Math.floor(sorted.length * 0.1)]!) ? hz : best), 60);
  const refreshHz = Math.max(inferred, reportedHz ?? 0);
  const budget = 1000 / refreshHz;
  const pct = (p: number) => +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(2);
  const active = gaps.reduce((s, g) => s + g, 0);
  const janky = gaps.filter((g) => g > budget * 1.5);
  // Frames the display could have shown but did not, e.g. a 25 ms gap at 120 Hz = 2 missed frames.
  const missed = janky.reduce((s, g) => s + Math.round(g / budget) - 1, 0);
  return {
    excluded_intervals: intervals.filter((i) => i.excluded),
    janky_intervals: intervals.filter((i) => !i.excluded && i.duration_ms > budget * 1.5),
    attribution: "composer timestamps; excluded gaps may be idle or stalls, not proof of either",
    frames: gaps.length + 1,
    refresh_hz: refreshHz,
    avg_fps: +((gaps.length / active) * 1000).toFixed(1),
    frame_ms: { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: +sorted.at(-1)!.toFixed(1) },
    janky_frames: janky.length,
    jank_rate: +(janky.length / gaps.length).toFixed(4),
    missed_frames: missed,
    active_ms: Math.round(active),
  };
}

/** Plain-language verdict for the host. Pure. */
export function perfVerdict(stats: NonNullable<ReturnType<typeof frameStats>>) {
  const smooth = stats.avg_fps >= stats.refresh_hz * 0.9 && stats.jank_rate <= 0.05;
  const poor = stats.avg_fps < stats.refresh_hz * 0.7 || stats.jank_rate > 0.15;
  return smooth ? "smooth" : poor ? "janky" : "minor_jank";
}

export const parsePss = (text: string) => { const v = /^order:\d+\s+pss=(\d+)/m.exec(text)?.[1]; return v ? Number(v) : undefined; };

interface Capture {
  command: string[];
  code?: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  elapsed_ms?: number;
  started_ms?: number;
  finished_ms?: number;
  error?: ReturnType<typeof errorResult>;
}

/** No overlap means the bounded device history cannot prove the intervening frames were captured. */
export function composerCoverage(series: number[][]) {
  const windows: { poll: number; frames: number; first_ns: number; last_ns: number }[] = [];
  const gaps: { after_poll: number; before_poll: number; reason: string }[] = [];
  let previous: Set<number> | undefined, previousPoll = 0;
  for (const [poll, values] of series.entries()) {
    const frames = [...new Set(values)].sort((a, b) => a - b);
    if (!frames.length) {
      if (previous) gaps.push({ after_poll: previousPoll, before_poll: poll, reason: "empty_window_after_frames" });
      continue;
    }
    windows.push({ poll, frames: frames.length, first_ns: frames[0]!, last_ns: frames.at(-1)! });
    if (previous && !frames.some((frame) => previous!.has(frame))) gaps.push({ after_poll: previousPoll, before_poll: poll, reason: "non_overlapping_windows" });
    previous = new Set(frames); previousPoll = poll;
  }
  return { status: gaps.length ? "gaps" : windows.length < 2 ? "insufficient" : "overlapping", windows, gaps };
}

/** Each returned frame already existed at read completion. Even without synchronized clocks,
 * earlier timestamps separated by more than the whole elapsed window predate the first gesture.
 * Preserve ambiguous long gaps and the unfiltered dumps; never infer idle time from a gap. */
export function gestureFrames(series: number[][], received: number[], start: number) {
  const tolerance = 250; // Allow for scheduling and timestamp granularity.
  const lower = series.reduce((floor, frames, index) => {
    const end = received[index]!;
    if (!frames.length) return floor;
    const newest = frames.reduce((a, b) => Math.max(a, b));
    return Math.max(floor, end <= start ? newest : newest - (end - start + tolerance) * 1e6);
  }, 0);
  const excluded = new Set<number>();
  const samples = series.map(frames => frames.filter(frame => {
    if (frame > lower) return true;
    excluded.add(frame);
    return false;
  }));
  return { samples, lower_ns: lower, excluded: excluded.size, tolerance_ms: tolerance };
}

/** Classify command evidence, without guessing why the screen did or did not animate. */
function perfCommandFailure(result: Capture) {
  if (result.error) return result.error.code === "TIMEOUT" ? "timeout" : "command_error";
  if (result.truncated) return "output_truncated";
  const text = (result.stdout ?? "") + (result.stderr ?? "");
  if (/permission denied|not permitted|access denied/i.test(text)) return "permission_denied";
  if (/command not found|not found.*(?:SP_daemon|hidumper)|unknown (?:command|option)|unsupported|not supported/i.test(text)) return "unsupported_command";
  if (result.code !== 0 || /\[fail\]|\berror\b/i.test(text)) return "command_failed";
  if (!text.trim()) return "empty_output";
  return undefined;
}

interface PerfOptions {
  /** gestures to perform (default: 3 x up+down flings in the screen centre) */
  gestures?: Action[];
  repeat?: number;
  bundle?: string;
  screen: { w: number; h: number };
}

/** A single per-frame source covers the gesture run. Per-second averages cannot establish jank. */
export async function measureScroll(target: string, options: PerfOptions, signal: AbortSignal) {
  const startedAt = new Date(), started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const { w, h } = options.screen;
  invariant(!options.bundle || /^[\w.]+$/.test(options.bundle), "INVALID_INPUT", "Invalid bundle name");
  const x = Math.round(w / 2), top = Math.round(h * 0.3), bottom = Math.round(h * 0.75);
  const sequence = options.gestures ?? [
    { action: "swipe", x, y: bottom, x2: x, y2: top, speed: 3000 } as Action,
    { action: "swipe", x, y: top, x2: x, y2: bottom, speed: 3000 } as Action,
  ];
  const gestures = Array.from({ length: options.repeat ?? (options.gestures ? 1 : 3) }, () => sequence).flat();
  const captures: Capture[] = [];
  const activity: { index: number; started_ms: number; finished_ms: number; status: string; scope: string }[] = [];
  const controller = new AbortController();
  const running = AbortSignal.any([signal, controller.signal]);
  const evidence = (detail: Record<string, unknown>) => saveArtifact(JSON.stringify({
    kind: "scroll", engine: "composer", target, bundle: options.bundle, screen: options.screen,
    started_at: startedAt.toISOString(), gestures, activity, captures, ...detail,
  }, null, 2), "application/json");

  async function capture<T>(stage: string, command: string[], read: (text: string) => T | undefined, timeout = 15000) {
    running.throwIfAborted();
    const started_ms = elapsed();
    let result: Capture;
    try {
      const r = await shell(target, command, running, timeout);
      result = { command, code: r.code, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, elapsed_ms: r.elapsedMs };
    } catch (error) {
      running.throwIfAborted();
      result = { command, error: errorResult(error) };
    }
    running.throwIfAborted();
    captures.push({ ...result, started_ms, finished_ms: elapsed() });
    const failure = perfCommandFailure(result);
    const data = failure ? undefined : read(result.stdout!);
    if (data === undefined) {
      throw new ToolError("PERF_CAPTURE_FAILED", `Cannot verify ${stage}: ${failure ?? "unrecognized_output"}`,
        { stage, reason: failure ?? "unrecognized_output" });
    }
    return data;
  }

  const memoryArgs = options.bundle ? ["-PKG", options.bundle, "-r"] : [];
  const composer = ["hidumper -s RenderService -a 'composer fps'"];
  const series: number[][] = [], received: number[] = [];
  const stale = new Set<number>();
  let watermark = 0, zeroRecords = 0;
  const sample = async () => {
    const fresh: number[] = [];
    for (const frame of await capture("composer", composer, text => {
      zeroRecords += [...text.matchAll(/^\s*0\s*$/gm)].length;
      return parseComposerFps(text);
    })) {
      if (frame > watermark) fresh.push(frame);
      else stale.add(frame);
    }
    series.push(fresh);
    received.push(elapsed());
  };
  const finished = new AbortController();
  const poll = async () => {
    const timer = AbortSignal.any([running, finished.signal]);
    while (!finished.signal.aborted) {
      try { await delay(series.length === 1 ? 500 : 1000, undefined, { signal: timer }); }
      catch (error) {
        running.throwIfAborted();
        if (finished.signal.aborted) return;
        throw error;
      }
      if (!finished.signal.aborted) await sample();
    }
  };
  const perform = async () => {
    for (const g of gestures) {
      running.throwIfAborted();
      const scoped = g.action === "scroll" && g.selector;
      const setup = scoped ? undefined : await acceptAgreements(target, running);
      const observed: ActionObservation = {};
      // Resolve setup once per gesture. A previous gesture's final frame is never a new baseline.
      if (!scoped) observed.nodes = setup?.nodes ?? await dumpTree(target, running);
      const before = observed.nodes && treeSignature(observed.nodes);
      const at = elapsed(), result = await act(target, g, running, false, observed);
      const changed = !scoped && treeSignature(observed.nodes ?? await dumpTree(target, running)) !== before;
      const status = automaticActions(setup?.accepted, result).length ? "setup_changed"
        : scoped ? result.motion?.status ?? "unobserved" : changed ? "changed" : "unchanged";
      activity.push({ index: activity.length, started_ms: at, finished_ms: elapsed(),
        status, scope: scoped ? "selected-subtree" : "screen" });
    }
    await delay(600, undefined, { signal: running });
    finished.abort();
  };

  let hz: number, memory;
  try {
    const initial = await capture("display metrics", ["SP_daemon", "-N", "1", ...memoryArgs, "-f"], text => {
      const refresh = Number(/\brefreshrate=(\d+)\b/.exec(text)?.[1]);
      const pss = parsePss(text);
      if (refresh > 0 && (!options.bundle || pss !== undefined)) return { refresh, pss };
    }, 20000);
    hz = initial.refresh;
    // fpsClear may re-expose old fence timestamps. Establish a boundary before clearing.
    const history = await capture("frame boundary", composer, parseComposerFps);
    if (history.length) watermark = Math.max(...history);
    await capture("frame history clear", ["hidumper -s RenderService -a 'composer fpsClear'"],
      text => /The fps info of screen \[Id:0\] is cleared\./.test(text) ? true : undefined, 10000);
    await sample();
    const tasks = [poll(), perform()];
    try {
      await Promise.all(tasks);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(tasks);
      throw error;
    }
    await sample();
    if (options.bundle && initial.pss !== undefined) {
      const after = await capture("memory after gestures", ["SP_daemon", "-N", "1", ...memoryArgs], parsePss, 20000);
      memory = { pss_kb_before: initial.pss, pss_kb_after: after, delta_kb: after - initial.pss };
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof ToolError) || error.code !== "PERF_CAPTURE_FAILED") throw error;
    const artifact = await evidence({ failure: error.details });
    const noRefresh = error.details?.stage === "display metrics" && /refreshrate=\s*(?:\r?\n|$)/.test(captures.at(-1)?.stdout ?? "");
    throw new ToolError(error.code, error.message, { ...error.details, completed_gestures: activity.length,
      ...(noRefresh ? { refresh_hz: "no_measurement" } : {}), diagnostic_artifact: artifact.artifact_id },
      noRefresh ? "SP_daemon returned no display refresh rate. No gestures sent. Check device.capabilities on this target." : "Inspect the recorded commands and screen state before repeating gestures");
  }

  signal.throwIfAborted();
  const { samples, ...boundary } = gestureFrames(series, received, activity[0]?.started_ms ?? 0);
  const frames = mergeFrames(...samples);
  const stats = frameStats(frames, hz);
  const sampling = { first_interval_ms: 500, interval_ms: 1000, ...composerCoverage(samples) };
  const diagnostics = {
    composer: { boundary: { watermark_ns: watermark, stale_timestamps: stale.size, gesture_window: boundary, error: watermark ? undefined : "no_pre_run_timestamps" },
      polls: series.length, timestamps: frames.length, zero_records: zeroRecords,
      reason: stats ? undefined : frames.length ? "insufficient_frame_intervals" : zeroRecords ? "all_zero_timestamps" : "no_frame_timestamps" },
  };
  const activityVerified = activity.length > 0 && activity.every(a => a.status === "changed");
  const reasons: { code: string; message: string; gesture_indexes?: number[] }[] = [];
  if (!activityVerified) reasons.push({ code: "activity_unverified", message: "Motion was not confirmed for every gesture. Inspect activity or choose a scrollable selector.", gesture_indexes: activity.filter(a => a.status !== "changed").map(a => a.index) });
  if (!watermark) reasons.push({ code: "boundary_unverified", message: "No pre-run timestamps to exclude stale frames" });
  if (sampling.status !== "overlapping") reasons.push({ code: "sampling_incomplete", message: `Frame sampling is ${sampling.status}; see sampling.windows and sampling.gaps` });
  if (stats?.excluded_intervals.length) reasons.push({ code: "unattributed_gaps", message: `${stats.excluded_intervals.length} long frame intervals may be idle, stalls or missing data; see excluded_intervals` });
  if (!stats) reasons.push({ code: "frame_data_insufficient", message: "Insufficient valid per-frame intervals for a smoothness verdict; see diagnostics" });
  const timings_ms = { prepare: activity[0]?.started_ms, gestures: activity.length ? activity.at(-1)!.finished_ms - activity[0]!.started_ms : 0,
    settle_and_collect: elapsed() - (activity.at(-1)?.finished_ms ?? 0) };
  const artifact = await evidence({ reasons, diagnostics, sampling, stats, timings_ms });
  return { source: stats ? "composer" : "none", verdict: stats && !reasons.length ? perfVerdict(stats) : "inconclusive", ...stats,
    gestures: gestures.length, elapsed_ms: elapsed(), timings_ms, activity, activity_verified: activityVerified,
    reasons, diagnostics, sampling, diagnostic_artifact: artifact.artifact_id, memory,
    ...(!stats ? { note: "Insufficient frame intervals. Check the gesture target and diagnostic_artifact." } : {}) };
}
