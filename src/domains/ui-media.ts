import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { artifactDir, commitArtifact, writeExport } from "../core/artifacts.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { fileTransferCompleted } from "../core/files.js";
import { cleanupDevice, captureDeviceFile } from "./device-resources.js";
import { deviceScreen, hdc, shell } from "./device.js";
import { jpegSize, pngSize } from "./image-size.js";

/** Strict bounded PNG decoder: 8-bit grayscale/RGB/RGBA, non-interlaced. */
export function pngPixels(buf: Buffer) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return undefined;
  let offset = 8, width = 0, height = 0, colorType = 0, depth = 0;
  let ended = false, dataEnded = false;
  const idat: Buffer[] = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) return undefined;
    const type = buf.toString("latin1", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (!/^[A-Za-z]{4}$/.test(type) || zlib.crc32(buf.subarray(offset + 4, offset + 8 + length)) !== buf.readUInt32BE(offset + 8 + length)) return undefined;
    if (offset === 8 && type !== "IHDR") return undefined;
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) return undefined;
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]!; colorType = data[9]!;
      if (data[10] || data[11] || data[12]) return undefined;
    } else if (type === "IDAT") { if (dataEnded) return undefined; idat.push(data); }
    else if (type === "IEND") { if (length || !idat.length) return undefined; ended = true; offset += 12; break; }
    else {
      if (idat.length) dataEnded = true;
      if (type === "PLTE") { if (idat.length || colorType === 0 || !length || length % 3 || length > 768) return undefined; }
      else if (type[0] === type[0]!.toUpperCase()) return undefined;
    }
    offset += 12 + length;
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (!ended || offset !== buf.length || !channels || depth !== 8 || !width || !height || width * height > 4_000_000) return undefined;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  let raw: Buffer;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected }); }
  catch (error) {
    if (/^(Z_|ERR_BUFFER_TOO_LARGE$)/.test((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  if (raw.length !== expected) return undefined;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) return undefined;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y ? pixels.subarray((y - 1) * stride, y * stride) : undefined;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? out[i - channels]! : 0, b = prev ? prev[i]! : 0, c = prev && i >= channels ? prev[i - channels]! : 0;
      const x = line[i]!;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = b;
      else if (filter === 3) predictor = (a + b) >> 1;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[i] = (x + predictor) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

export function pngGray(buf: Buffer) {
  const decoded = pngPixels(buf);
  if (!decoded) return undefined;
  const { width, height, channels, pixels } = decoded;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) gray[i] = channels === 1 ? pixels[i]! : (pixels[i * channels]! * 299 + pixels[i * channels + 1]! * 587 + pixels[i * channels + 2]! * 114) / 1000;
  return { width, height, gray };
}

/** A screen is blank when, ignoring status/navigation bars, ≥99.8% of pixels match the dominant shade. */
export function blankScore(image: { width: number; height: number; gray: Uint8Array }) {
  const top = Math.floor(image.height * 0.06), bottom = Math.floor(image.height * 0.96);
  const hist = new Uint32Array(256);
  for (let y = top; y < bottom; y++) for (let x = 0; x < image.width; x++) hist[image.gray[y * image.width + x]!]!++;
  const total = (bottom - top) * image.width;
  let peak = 0;
  for (let v = 0; v < 256; v++) if (hist[v]! > hist[peak]!) peak = v;
  let near = 0;
  for (let v = Math.max(0, peak - 6); v <= Math.min(255, peak + 6); v++) near += hist[v]!;
  const uniform = near / total;
  return { uniform: Math.round(uniform * 10000) / 10000, blank: uniform >= 0.998 };
}

/** Copy a produced file to a user-chosen absolute path (file, or directory => keep the name). */
function saveCopy(file: string, target: string) {
  invariant(path.isAbsolute(target), "INVALID_INPUT", "save_path must be an absolute path");
  const dest = fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, path.basename(file)) : target;
  return writeExport(dest, (temporary) => fs.promises.copyFile(file, temporary, fs.constants.COPYFILE_EXCL));
}

type ScreenshotOptions = { format?: "jpeg" | "png"; width?: number; display?: number; save_path?: string; measuredScreen?: { width: number; height: number } };
type Screenshot = { artifact_id: string; bytes: number; mime: string; saved?: string };

async function finalizedScreenshot(file: string, format: "jpeg" | "png", signal?: AbortSignal) {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    const png = format === "png";
    if (size < (png ? 45 : 16)) return false;
    const head = Buffer.alloc(png ? 33 : 3), tail = Buffer.alloc(png ? 12 : 2);
    const [start, end] = await Promise.all([handle.read(head, 0, head.length, 0), handle.read(tail, 0, tail.length, size - tail.length)]);
    signal?.throwIfAborted();
    if (start.bytesRead !== head.length || end.bytesRead !== tail.length) return false;
    return png ? !!pngSize(head) && tail.toString("hex") === "0000000049454e44ae426082"
      : head.toString("hex") === "ffd8ff" && tail.toString("hex") === "ffd9";
  } finally { await handle.close(); }
}

// Measure this display once before capture. Fold, resize and rotation can change its aspect ratio.
async function capture(target: string, local: string, options: ScreenshotOptions & { height?: number }, signal?: AbortSignal) {
  const format = options.format ?? "jpeg", display = options.display ?? 0;
  const remote = `/data/local/tmp/deveco-shot-${crypto.randomBytes(8).toString("hex")}.${format}`;
  const args = ["snapshot_display", "-f", remote, "-t", format];
  const width = options.width ?? 1080;
  const screen = options.height ? undefined : options.measuredScreen ?? (await deviceScreen(target, signal, display)).screen;
  const height = options.height ?? (screen && screen.width > width ? Math.round(screen.height * width / screen.width) : undefined);
  if (height) args.push("-w", String(width), "-h", String(height));
  if (options.display !== undefined) args.push("-i", String(display));
  const receipt = `success: snapshot display ${display} , write to ${remote} as ${format},`;
  await captureDeviceFile(target, { kind: "SHOT", remote, create: args.join(" "), receipt, local }, signal);
  invariant(await finalizedScreenshot(local, format, signal), "SCREENSHOT_FAILED", `Screenshot is not a finalized ${format.toUpperCase()} file`);
}

export async function grayShot(target: string, width: number, height: number, signal?: AbortSignal, display?: number) {
  const file = path.join(artifactDir(), crypto.randomUUID() + ".png");
  try {
    await capture(target, file, { format: "png", width, height, display }, signal);
    const image = pngGray(await fs.promises.readFile(file, { signal }));
    invariant(image && image.width === width && image.height === height, "SCREENSHOT_FAILED", "Cannot decode screenshot at the requested size");
    return image;
  } finally { fs.rmSync(file, { force: true }); }
}

export async function blankScreen(target: string, signal?: AbortSignal) {
  return blankScore(await grayShot(target, 128, 256, signal));
}

export function screenshot(target: string, options: ScreenshotOptions & { artifactOnly: true }, signal?: AbortSignal): Promise<Screenshot>;
export function screenshot(target: string, options?: ScreenshotOptions, signal?: AbortSignal): Promise<Screenshot & { data: string; image_size: { width: number; height: number } }>;
export async function screenshot(target: string, options: ScreenshotOptions & { artifactOnly?: boolean } = {}, signal?: AbortSignal) {
  const format = options.format ?? "jpeg";
  const mime = format === "png" ? "image/png" : "image/jpeg";
  const id = `a_${crypto.randomBytes(8).toString("hex")}`;
  const local = path.join(artifactDir(), `${id}.${format === "png" ? "png" : "jpg"}`);
  let committed = false;
  try {
    await capture(target, local, options, signal);
    const data = options.artifactOnly ? undefined : await fs.promises.readFile(local, { signal });
    const image_size = data && (format === "png" ? pngSize(data) : jpegSize(data));
    invariant(!data || image_size, "SCREENSHOT_FAILED", "Cannot verify the encoded screenshot dimensions");
    const saved = options.save_path ? await saveCopy(local, options.save_path) : undefined;
    const artifact = await commitArtifact(id, local, mime);
    committed = true;
    return { artifact_id: artifact.artifact_id, bytes: artifact.bytes, mime,
      ...(data ? { data: data.toString("base64"), image_size } : {}), ...(saved ? { saved } : {}) };
  } finally {
    if (!committed) fs.rmSync(local, { force: true });
  }
}

/* ------------------------------ screen recording ------------------------------ */
// The system screen recorder is toggled via its service ability (same protocol as deveco-cli):
// start with a CustomizedFileName, stop by toggling again, then export via mediatool.
const RECORDER_BUNDLE = "com.huawei.hmos.screenrecorder";
const RECORDER = ["-b", RECORDER_BUNDLE, "-a", `${RECORDER_BUNDLE}.ServiceExtAbility`];
interface RecordingIdentity { kind: "device" | "emulator"; id: string; name?: string }
interface Recording { name: string; started: number; recorder?: string; stopping?: boolean; identity?: RecordingIdentity }

// A loopback HDC key is a transport address, not the identity of an emulator instance.
async function recordingIdentity(target: string, signal?: AbortSignal): Promise<RecordingIdentity> {
  const { emulatorForTarget } = await import("./emulator.js");
  const instance = await emulatorForTarget(target, signal);
  if (instance) return { kind: "emulator", ...instance };
  invariant(!/^(?:127\.0\.0\.1|localhost|\[::1\]):/.test(target), "UI_RECORD_FAILED", "Emulator identity is unavailable; recording was not toggled");
  return { kind: "device", id: target };
}
function sameRecordingIdentity(saved: RecordingIdentity | undefined, actual: RecordingIdentity) {
  return !!saved && saved.kind === actual.kind && saved.id === actual.id;
}

/** List complete pending and archived receipts without resolving or contacting any device. */
export async function recordingReceipts(target?: string) {
  const { kvEntries } = await import("../core/db.js");
  const pending = (await kvEntries("screenrecord:")).map(({ key, value }) => ({ target: key.slice("screenrecord:".length), receipt: JSON.parse(value) as Recording, raw: value }));
  const archived = (await kvEntries("screenrecord-archive:")).map(({ key, value }) => ({ receipt_id: key.slice("screenrecord-archive:".length), ...JSON.parse(value) }));
  return { pending: pending.filter((r) => !target || r.target === target), archived: archived.filter((r) => !target || r.target === target), note: "Offline receipts only; no recorder or video state is verified" };
}

/** Atomically preserve an exact receipt and release its transport slot, without device I/O. */
export async function archiveRecording(target: string, expectedFile: string, reason?: string) {
  const { writeState } = await import("../core/db.js");
  const key = `screenrecord:${target}`;
  const receipt_id = crypto.randomUUID();
  return writeState((db) => {
    const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
    invariant(row, "NOT_FOUND", "No pending receipt at this target");
    invariant((JSON.parse(row.value) as Recording).name === expectedFile, "CONFLICT", "Receipt changed; list record_receipts and confirm its name");
    const archived = { target, raw: row.value, receipt: JSON.parse(row.value), archived_at: new Date().toISOString(), reason };
    db.prepare("INSERT INTO kv(key,value) VALUES(?,?)").run(`screenrecord-archive:${receipt_id}`, JSON.stringify(archived));
    db.prepare("DELETE FROM kv WHERE key=? AND value=?").run(key, row.value);
    return { receipt_id, ...archived, note: "Receipt archived offline; no device recording was stopped and no video was deleted" };
  });
}

/** Restore only into an empty slot. This never rebinds identity or toggles a recorder. */
export async function restoreRecording(receiptId: string) {
  const { writeState } = await import("../core/db.js");
  const key = `screenrecord-archive:${receiptId}`;
  return writeState((db) => {
    const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
    invariant(row, "NOT_FOUND", "Archived recording receipt not found");
    const archived = JSON.parse(row.value) as { target: string; raw: string };
    const restored = db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING").run(`screenrecord:${archived.target}`, archived.raw);
    invariant(restored.changes === 1, "CONFLICT", "Target already has a pending receipt; archive was retained");
    db.prepare("DELETE FROM kv WHERE key=? AND value=?").run(key, row.value);
    return { restored: true, target: archived.target, receipt: JSON.parse(archived.raw), note: "Restored offline. Identity must match before record_stop; legacy unbound receipts cannot be used to toggle a device" };
  });
}

// Session state lives in SQLite so a restarted server can still stop/retrieve a recording.
async function session(target: string): Promise<Recording | undefined> {
  const { kvGet } = await import("../core/db.js");
  const raw = await kvGet(`screenrecord:${target}`);
  return raw ? (JSON.parse(raw) as Recording) : undefined;
}
async function setSession(target: string, value: Recording | undefined, expectedName?: string) {
  const { kvSet, writeState } = await import("../core/db.js");
  if (value && expectedName) {
    const updated = await writeState((db) => db.prepare("UPDATE kv SET value=? WHERE key=? AND json_extract(value,'$.name')=?")
      .run(JSON.stringify(value), `screenrecord:${target}`, expectedName));
    invariant(updated.changes === 1, "CONFLICT", "Recording receipt changed during start; it was not overwritten");
  } else if (value) await kvSet(`screenrecord:${target}`, JSON.stringify(value));
  else await writeState((db) => db.prepare("DELETE FROM kv WHERE key=? AND json_extract(value,'$.name')=?").run(`screenrecord:${target}`, expectedName!));
}

/** Parse an identified service instance; an empty/error/truncated dump is never idle evidence. */
export function recorderInstance(output: string, activeOnly = false) {
  invariant(/ExtensionRecords|AbilityRecord ID/.test(output) && !/\[(?:Fail|E\d+)\]|\berror\b/i.test(output), "UI_RECORD_FAILED", "Cannot read recorder state", { output: output.slice(0, 500) });
  const blocks: string[][] = [];
  for (const line of output.split(/\r?\n/)) {
    if (/^\s*uri \[/.test(line)) {
      invariant(/^\s*uri \[[^\]]+\]\s*$/.test(line), "UI_RECORD_FAILED", "Truncated recorder state");
      blocks.push([line]);
    } else blocks.at(-1)?.push(line);
  }
  invariant(blocks.length > 0 || !/AbilityRecord ID/.test(output), "UI_RECORD_FAILED", "Recorder dump is missing its URI blocks");
  const instances = [];
  for (const lines of blocks) {
    const block = lines.join("\n");
    const uri = /uri \[([^\]]+)\]/.exec(block)![1]!.split("/").filter(Boolean);
    const id = /AbilityRecord ID\s*[#:]\s*(\d+)/.exec(block)?.[1];
    const started = /start time \[(\d+)\]/.exec(block)?.[1];
    invariant(id && started && /state #\w+/.test(block), "UI_RECORD_FAILED", "Incomplete recorder instance identity");
    if (uri[0] !== RECORDER_BUNDLE || !["ServiceExtAbility", `${RECORDER_BUNDLE}.ServiceExtAbility`].includes(uri.at(-1)!)) continue;
    instances.push({ id: `${id}:${started}`, active: /state #ACTIVE\b/.test(block) });
  }
  invariant(instances.length <= 1, "CONFLICT", "Multiple screen recorder instances; state is ambiguous");
  return instances[0] && (!activeOnly || instances[0].active) ? instances[0].id : undefined;
}
async function recorderActive(target: string, signal?: AbortSignal, activeOnly = false) {
  const dump = await shell(target, ["aa", "dump", "-e"], signal, 15000);
  invariant(dump.code === 0, "UI_RECORD_FAILED", "Cannot query recorder state", { output: dump.stdout + dump.stderr });
  return recorderInstance(dump.stdout + dump.stderr, activeOnly);
}
/** Service disappearance allows export; only the exported MP4 proves finalization. */
async function waitRecorderIdle(target: string, timeoutMs: number, signal?: AbortSignal, expected?: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const active = await recorderActive(target, signal);
    if (!active) return true;
    invariant(!expected || active === expected, "CONFLICT", "A different recorder instance is running; it was not stopped");
    await delay(500, undefined, { signal });
  }
  return false;
}

export async function recordingStatus(target: string, signal?: AbortSignal) {
  const current = await session(target);
  const identity = await recordingIdentity(target, signal);
  if (current && !sameRecordingIdentity(current.identity, identity)) return {
    status: "identity_mismatch", file: current.name, saved_identity: current.identity, actual_identity: identity,
    note: "Pending receipt belongs to another or unknown identity. Use record_receipts then record_archive offline; no recorder was queried or toggled",
  };
  const active = await recorderActive(target, signal);
  const status = active ? (current?.recorder === active ? "recording" : "busy") : "idle";
  return {
    status,
    ...(current ? { file: current.name, seconds: Math.round((Date.now() - current.started) / 1000) } : {}),
    note: status === "busy" ? "Recorder ownership is unknown or external; this server will not toggle it"
      : status === "recording" ? "Recorder service active; encoded video is unverified until record_stop retrieves and validates the MP4"
      : current ? "Recorder service ended; video is unverified until record_stop retrieves and validates the MP4" : undefined,
  };
}

export async function startRecording(target: string, signal?: AbortSignal) {
  invariant(!(await session(target)), "CONFLICT", "This server already owns a recording or pending export", undefined, "Use record_stop on the same identity, or record_receipts then record_archive offline to preserve and release the receipt");
  const identity = await recordingIdentity(target, signal);
  invariant(await waitRecorderIdle(target, 6000, signal), "CONFLICT", "Screen recorder is busy", undefined, "Stop an external recording explicitly with record_stop external=true");
  const name = `devecomcp-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.mp4`;
  const current: Recording = { name, started: Date.now(), identity };
  // Persist intent before the toggle, so interruption cannot lose the pending recording.
  const { writeState } = await import("../core/db.js");
  const claimed = await writeState((db) => db.prepare("INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING")
    .run(`screenrecord:${target}`, JSON.stringify(current)), signal);
  invariant(claimed.changes === 1, "CONFLICT", "Another recording session already owns this target");
  const result = await shell(target, ["aa", "start", ...RECORDER, "--ps", "CustomizedFileName", name], signal, 15000);
  invariant(result.code === 0 && /success/i.test(result.stdout) && !/fail|error/i.test(result.stdout + result.stderr), "UI_RECORD_FAILED", `Screen recorder start was not confirmed: ${(result.stdout + result.stderr).trim().slice(0, 200)}`,
    undefined, /10106102|screen is locked/i.test(result.stdout)
      ? "The device screen is locked (with a passcode it cannot be unlocked remotely): ask the user to unlock the device, then retry"
      : "Screen recording needs a real device with the system recorder (not available on some emulators)");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const recorder = await recorderActive(target, signal, true);
    if (recorder) {
      await setSession(target, { ...current, recorder }, current.name);
      return { recording: true, file: name, note: "Recorder service active; encoded video is unverified until record_stop retrieves and validates the MP4" };
    }
    await delay(250, undefined, { signal });
  }
  throw new ToolError("UI_RECORD_FAILED", "Start command was accepted but no recorder service appeared; session retained", { file: name },
    "Inspect device recorder logs and consent/setup UI. No video is verified; do not blindly repeat record_start");
}

// Restrict evidence to this filename, recorder process and request. Never return raw log lines.
export function recorderFailure(output: string, file: string) {
  let request: { pid: string; at: number } | undefined;
  for (const line of output.split(/\r?\n/)) {
    const row = /^(\d+\.\d+)\s+(\d+)\s+\d+\s+\w\s+\w+\/com\.huawei\.hmos\.screenrecorder\/\[ScreenRecorder\]:\s+(.*)$/.exec(line);
    if (!row) continue;
    const [, time, pid, message] = row;
    const start = /onRequest with fileName:\s*(.*)$/.exec(message!);
    if (start) {
      request = start[1] === file ? { pid: pid!, at: Number(time) } : undefined;
      continue;
    }
    if (!request || request.pid !== pid || Number(time) < request.at || Number(time) - request.at > 30) continue;
    const failed = /AvScreenCaptureRecorder startRecording, error code:\s*(-?\d+), message:\s*StartRecording AVRecorder Prepare failed\.?$/.exec(message!);
    if (failed) return { phase: "prepare", platform_code: failed[1], source: "ScreenRecorder" };
  }
}

async function explainExportFailure(target: string, file: string, signal?: AbortSignal) {
  try {
    const logs = await shell(target, ["hilog", "-T", "[ScreenRecorder]", "-v", "epoch", "-z", "256"], signal, 5000);
    if (logs.code || logs.truncated || logs.stderr) return { status: "unavailable", exit_code: logs.code };
    const match = recorderFailure(logs.stdout, file);
    return match ? { status: "matched", ...match } : { status: "no_match" };
  } catch (error) {
    signal?.throwIfAborted();
    return { status: "unavailable", error: errorResult(error).code };
  }
}

export async function stopRecording(target: string, options: { discard?: boolean; external?: boolean; save_path?: string } = {}, signal?: AbortSignal) {
  const stopRequested = Date.now();
  const current = await session(target);
  if (current) {
    const identity = await recordingIdentity(target, signal);
    invariant(sameRecordingIdentity(current.identity, identity), "CONFLICT", "Recording target identity does not match the saved receipt; recorder was not toggled", { saved_identity: current.identity, actual_identity: identity, file: current.name }, "List record_receipts and archive the old receipt offline; do not stop a reused emulator port");
  }
  const active = await recorderActive(target, signal);
  if (!current) {
    invariant(options.external, "NOT_FOUND", "No recording started by this server on this device", undefined,
      active ? "A foreign recording is running: pass external=true to stop it (its file is not downloaded)" : undefined);
    if (active) await shell(target, ["aa", "start", ...RECORDER], signal, 15000);
    invariant(!active || await waitRecorderIdle(target, 10000, signal, active), "UI_RECORD_FAILED", "External recorder did not stop");
    return { stopped: !!active, downloaded: false, idle: true };
  }
  invariant(!active || active === current.recorder, "CONFLICT", "Active recorder does not match the saved session; it was not stopped", { file: current.name });
  if (active && !current.stopping) {
    const { writeState } = await import("../core/db.js");
    const updated = await writeState((db) => db.prepare("UPDATE kv SET value=? WHERE key=? AND value=?")
      .run(JSON.stringify({ ...current, stopping: true }), `screenrecord:${target}`, JSON.stringify(current)), signal);
    invariant(updated.changes === 1, "CONFLICT", "Recording session changed during stop");
    await shell(target, ["aa", "start", ...RECORDER], signal, 15000);
  }
  invariant(await waitRecorderIdle(target, 10000, signal, current.recorder), "UI_RECORD_FAILED", "Recorder has not stopped; session retained, stop toggle will not be repeated");
  if (options.discard) { await setSession(target, undefined, current.name); return { stopped: true, discarded: current.name, note: "Any media file remains in the device gallery" }; }
  const idle = Date.now();
  // The file appears in the media library after the recorder finalizes it.
  let uri: string | undefined;
  for (let i = 0; i < 20 && !uri; i++) {
    await delay(500, undefined, { signal });
    const query = await shell(target, ["mediatool", "query", current.name, "-u"], signal, 10000);
    invariant(query.code === 0, "UI_RECORD_FAILED", "Media query failed", { output: query.stdout + query.stderr });
    uri = recordingUri(query.stdout + query.stderr);
  }
  invariant(uri, "UI_RECORD_FAILED", "Recording was not found in the media library");
  const id = `a_${crypto.randomBytes(8).toString("hex")}`;
  const staging = `/data/local/tmp/${id}-${current.name}`;
  const local = path.join(artifactDir(), `${id}.mp4`);
  let failure: unknown, video: Awaited<ReturnType<typeof mp4Video>>;
  const found = Date.now();
  let exportedAt = 0, transferred = 0;
  try {
    const exported = await shell(target, ["mediatool", "recv", uri, staging], signal, 120000);
    const output = exported.stdout + exported.stderr;
    if (exported.code !== 0 || !exported.stdout.includes(staging) || /\[FAIL\]|\berror\b/i.test(output)) {
      const recorder = await explainExportFailure(target, current.name, signal);
      const reason = "platform_code" in recorder ? `Recorder preparation failed (${recorder.platform_code}). ` : "";
      throw new ToolError("UI_RECORD_FAILED", `${reason}Export failed: ${output.trim().slice(0, 400)}`,
        { file: current.name, uri, recorder }, "Session retained; no video recovered. An unreadable source alone cannot establish recorder support. Inspect the recorder evidence before retrying; discard=true explicitly releases the receipt");
    }
    exportedAt = Date.now();
    const transfer = await hdc(["-t", target, "file", "recv", staging, local], signal, 120000, true);
    invariant(fileTransferCompleted(transfer), "UI_RECORD_FAILED", "Recording transfer was not confirmed; session retained");
    transferred = Date.now();
    video = await mp4Video(local, signal);
    invariant(video, "UI_RECORD_FAILED", "Missing finalized MP4 video track or duration; recording session retained");
  } catch (error) {
    failure = error;
  }
  try {
    await cleanupDevice(target, { files: [staging] });
  } catch (error) {
    failure = failure ? new ToolError("UI_RECORD_FAILED", "Recording export and staging cleanup both failed; session retained", { export: errorResult(failure), cleanup: errorResult(error), staging }) : error;
  }
  if (failure) { fs.rmSync(local, { force: true }); throw failure; }
  const copy = options.save_path ? await saveCopy(local, options.save_path) : undefined;
  const artifact = await commitArtifact(id, local, "video/mp4");
  await setSession(target, undefined, current.name);
  return { saved: copy ?? local, bytes: artifact.bytes, seconds: video!.seconds, artifact_id: artifact.artifact_id,
    timings_ms: { session_before_stop: stopRequested - current.started, stop: idle - stopRequested, lookup: found - idle,
      export: exportedAt - found, transfer: transferred - exportedAt, finalize: Date.now() - transferred } };
}

/** A filename must resolve to exactly one media entry; never select the first ambiguous URI. */
export function recordingUri(output: string) {
  const count = /find\s+(\d+)\s+result/i.exec(output)?.[1];
  invariant(count !== undefined && !/\[FAIL\]|\berror\b/i.test(output), "UI_RECORD_FAILED", "Cannot parse media lookup", { output: output.slice(0, 500) });
  const uris = [...output.matchAll(/"(file:\/\/[^"]+)"/g)].map((m) => m[1]!);
  invariant(Number(count) <= 1 && uris.length <= 1, "CONFLICT", "Recording filename matches multiple media entries");
  invariant(Number(count) === uris.length, "UI_RECORD_FAILED", "Incomplete media lookup");
  return uris[0];
}

/** Read a finalized video track's media time. Skip media payloads, including extended-size boxes. */
export async function mp4Video(file: string, signal?: AbortSignal) {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size: length } = await handle.stat();
    const bytes = Buffer.allocUnsafe(32);
    let budget = 4096, format = false, samples = false, seconds: number | undefined;
    const read = async (offset: number, size: number) => {
      for (let n = 0; n < size;) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, n, size - n, offset + n);
        if (!bytesRead) return false;
        n += bytesRead;
      }
      return true;
    };
    async function scan(start: number, end: number, parent: "file" | "moov" | "trak" | "mdia"): Promise<boolean> {
      let handler: string | undefined, duration: number | undefined;
      for (let offset = start; offset < end;) {
        if (--budget < 0 || end - offset < 8 || !await read(offset, 8)) return false;
        const type = bytes.toString("latin1", 4, 8);
        let size = bytes.readUInt32BE(), header = 8;
        if (size === 1) {
          if (end - offset < 16 || !await read(offset + 8, 8)) return false;
          size = Number(bytes.readBigUInt64BE());
          header = 16;
        } else if (size === 0) size = end - offset;
        if (!Number.isSafeInteger(size) || size < header || size > end - offset) return false;
        const body = offset + header, available = size - header;
        if (parent === "file" && type === "ftyp" && available >= 4) format = true;
        if (parent === "file" && type === "mdat" && available) samples = true;
        if ((parent === "file" && type === "moov") || (parent === "moov" && type === "trak") || (parent === "trak" && type === "mdia")) {
          if (!await scan(body, offset + size, type)) return false;
        } else if (parent === "mdia" && type === "hdlr") {
          if (handler || available < 12 || !await read(body, 12)) return false;
          handler = bytes.toString("latin1", 8, 12);
        } else if (parent === "mdia" && type === "mdhd") {
          if (duration !== undefined || available < 20 || !await read(body, Math.min(32, available))) return false;
          const v = bytes[0];
          if (v !== 0 && v !== 1 || v === 1 && available < 32) return false;
          const scale = bytes.readUInt32BE(v ? 20 : 12);
          const ticks = v ? Number(bytes.readBigUInt64BE(24)) : bytes.readUInt32BE(16);
          duration = scale && Number.isSafeInteger(ticks) && (v || ticks !== 0xffffffff) ? ticks / scale : 0;
        }
        offset += size;
      }
      if (handler === "vide") {
        if (!duration || seconds !== undefined) return false;
        seconds = duration;
      }
      return true;
    }
    const valid = await scan(0, length, "file");
    signal?.throwIfAborted();
    return valid && format && samples && seconds && (await handle.stat()).size === length ? { seconds } : undefined;
  } finally { await handle.close(); }
}
