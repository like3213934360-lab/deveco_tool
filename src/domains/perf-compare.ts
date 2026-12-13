import fs from "node:fs";
import { database } from "../core/db.js";
import { invariant } from "../core/errors.js";

interface Evidence {
  kind: "scroll" | "launch";
  target: string;
  bundle?: string;
  engine: string;
  ability?: string;
  module?: string;
  seconds?: number;
  cold_start_ms?: number;
  verdict?: string;
  gestures?: unknown[];
  screen?: { w: number; h: number };
  reasons?: unknown[];
  stats?: { frames: number; active_ms: number; refresh_hz: number; avg_fps: number; jank_rate: number; frame_ms: { p95: number } };
}

async function readReport(id: string): Promise<Evidence> {
  const row = (await database()).prepare("SELECT file,mime,bytes FROM artifacts WHERE id=? AND created>?").get(id, Date.now() - 86400000) as
    { file: string; mime: string; bytes: number } | undefined;
  invariant(row && fs.existsSync(row.file), "NOT_FOUND", "Performance artifact is missing or expired", { artifact_id: id });
  invariant(row.mime === "application/json" && row.bytes <= 8 * 1024 * 1024 && fs.statSync(row.file).size === row.bytes,
    "INVALID_INPUT", "Expected an unmodified JSON performance artifact up to 8 MiB");
  const raw = await fs.promises.readFile(row.file, "utf8");
  try { return JSON.parse(raw); }
  catch { invariant(false, "INVALID_INPUT", "Malformed performance artifact", { artifact_id: id }); }
}

function delta(before: number | undefined, after: number | undefined, better: "higher" | "lower") {
  invariant(typeof before === "number" && Number.isFinite(before) && before >= 0 &&
    typeof after === "number" && Number.isFinite(after) && after >= 0, "EVIDENCE_MISSING", "Missing or invalid performance metric");
  return { before, after, delta: +(after - before).toFixed(5), change_pct: before ? +((after - before) * 100 / before).toFixed(2) : null, better };
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((k) => [k, item[k]])) : item);
}

export function compareReports(a: Evidence, b: Evidence) {
  invariant(a && b && a.kind === b.kind && ["scroll", "launch"].includes(a.kind), "INVALID_INPUT",
    "Use two live device profile report_artifact IDs or two ui perf diagnostic_artifact IDs from v5");
  invariant(a.target && a.target === b.target && a.engine && a.engine === b.engine && a.bundle === b.bundle, "INVALID_INPUT",
    "Performance runs must use the same device, engine and bundle");
  const common = { kind: a.kind, target: a.target, bundle: a.bundle ?? null, engine: a.engine,
    note: "Delta = after - before. Two observations cannot establish a trend or cause." };
  if (a.kind === "launch") {
    invariant(a.bundle && a.ability && a.ability === b.ability && a.module === b.module && a.seconds && a.seconds === b.seconds,
      "INVALID_INPUT", "Launch ability, module and capture duration must match");
    invariant(a.verdict === "captured" && b.verdict === "captured" && a.cold_start_ms && b.cold_start_ms,
      "EVIDENCE_MISSING", "Both launches need measured cold-start times");
    return { ...common, ability: a.ability, metrics: { cold_start_ms: delta(a.cold_start_ms, b.cold_start_ms, "lower") } };
  }
  invariant(a.stats && b.stats && a.reasons?.length === 0 && b.reasons?.length === 0, "EVIDENCE_MISSING",
    "Both scroll runs need verified gestures and complete composer evidence", { before: a.reasons, after: b.reasons });
  invariant(a.screen && b.screen, "EVIDENCE_MISSING", "Display dimensions were unavailable. Repeat with a readable screen.");
  invariant(a.gestures?.length && canonical(a.gestures) === canonical(b.gestures) && canonical(a.screen) === canonical(b.screen)
    && a.stats.refresh_hz && a.stats.refresh_hz === b.stats.refresh_hz, "INVALID_INPUT",
    "Scroll gesture sequence (including speed and distance), screen and refresh rate must match");
  return { ...common, gestures: a.gestures.length, refresh_hz: a.stats.refresh_hz,
    samples: [a, b].map(run => ({ frames: run.stats!.frames, active_ms: run.stats!.active_ms })), screen: a.screen,
    scope: "Display composer. Verify that both runs showed the same app page.",
    metrics: {
      avg_fps: delta(a.stats.avg_fps, b.stats.avg_fps, "higher"),
      p95_frame_ms: delta(a.stats.frame_ms?.p95, b.stats.frame_ms?.p95, "lower"),
      jank_rate: delta(a.stats.jank_rate, b.stats.jank_rate, "lower"),
    } };
}

export async function compareArtifacts(before: string, after: string) {
  const [a, b] = await Promise.all([readReport(before), readReport(after)]);
  return { before, after, ...compareReports(a, b) };
}
