import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { recordPart } from "../core/coordination.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import type { RunResult } from "../core/proc.js";
import { fileTransferCompleted, isFile } from "../core/files.js";
import { toolchain } from "../core/toolchain.js";
import { hdc, shell } from "./device.js";
import { cleanupDevice, installForward, localPort, stopAgent } from "./device-resources.js";
import { VideoStream, type VideoPacket } from "./mirror-stream.js";

// Use the screen-only extension and public ScrcpyService protocol. HosRemoteDevice also
// replaces the global agent.so, starts an input daemon and wakes the screen on connect.
const endpoint = "localabstract:scrcpy_grpc_socket";
const socket = "grep -E '@scrcpy_grpc_socket[[:space:]]*$' /proc/net/unix";
export const profile = "-scale 2 -frameRate 120 -bitRate 6291456 -p 5000 -iFrameInterval 2000 -repeatInterval 33";

async function serverLibrary() {
  const tc = toolchain();
  const folder = path.join(tc.content, "plugins/screen-mirroring/lib");
  const jars = tc.kind === "studio" && fs.existsSync(folder) ?
    fs.readdirSync(folder).filter(x => /^hosScrcpy-[\w.-]+\.jar$/i.test(x)) : [];
  invariant(jars.length === 1, "CAPABILITY_UNAVAILABLE", "Video requires one local DevEco Studio HOScrcpy plugin",
    { toolchain: tc.kind, candidates: jars.length });
  const { openPromise } = await import("yauzl");
  const zip = await openPromise(path.join(folder, jars[0]!), { lazyEntries: true, autoClose: false });
  try {
    // Pin the tested Unix socket ABI, not the IDE build, release date or user path.
    for await (const entry of zip.eachEntry()) {
      if (!/^libscrcpy\/libscrcpy_server_unix_6\.8-\d+\.z\.so$/.test(entry.fileName)) continue;
      invariant(entry.uncompressedSize > 0 && entry.uncompressedSize < 8 * 1024 * 1024,
        "UI_VIDEO_INVALID", "Unexpected HOScrcpy library size");
      const pieces: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) pieces.push(chunk);
      const bytes = Buffer.concat(pieces);
      invariant(bytes.length === entry.uncompressedSize && crc32(bytes) === entry.crc32, "UI_VIDEO_INVALID", "Invalid HOScrcpy library");
      return { bytes, plugin: jars[0], extension: path.basename(entry.fileName) };
    }
    throw new ToolError("CAPABILITY_UNAVAILABLE", "HOScrcpy Unix screen extension 6.8 missing");
  } finally { zip.close(); }
}

export function chromePath() {
  // Match Playwright's Chrome channel locations. Do not download a browser
  // or mark an unverified channel name as a component present on this host.
  const locations = process.platform === "darwin" ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
    : process.platform === "linux" ? ["/opt/google/chrome/chrome"]
    : process.platform === "win32" ? [process.env.LOCALAPPDATA, process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"]]
      .flatMap(root => root ? [path.join(root, "Google/Chrome/Application/chrome.exe")] : []) : [];
  const exe = process.env.DEVECO_CHROME || locations.find(isFile);
  invariant(exe && path.isAbsolute(exe) && isFile(exe), "TOOLCHAIN_MISSING",
    "Install Chrome or set DEVECO_CHROME to an existing Chromium executable");
  try { fs.accessSync(exe, fs.constants.X_OK); }
  catch { throw new ToolError("TOOLCHAIN_MISSING", "Chromium path is not executable"); }
  return exe;
}

export async function mirrorDiagnosis() {
  try {
    const { plugin, extension } = await serverLibrary();
    const exe = chromePath();
    return { plugin, extension, browser: exe, hardware: "aarch64 / primary display",
      status: "components_found", note: "Browser launch, WebCodecs, transport and device support checked on first frame." };
  } catch (e) { return { status: "unavailable", error: errorResult(e) }; }
}

/** Only attribute a loader error to the random extension for this attempt.
 * The loader log may also contain private paths and errors from other processes. */
export function verifyVideoStart(r: Pick<RunResult, "code" | "truncated" | "stdout" | "stderr">, remote: string) {
  const stage = "VIDEO_READY";
  if (r.code === 0 && !r.truncated && !r.stderr.trim() && r.stdout.trim() === stage) return;
  const phase = r.stdout.match(/^VIDEO_(SOCKET_NOT_FREE|DAEMON_FAILED|PROBE_FAILED|SOCKET_TIMEOUT|OWNER_UNVERIFIED|CLEANUP_FAILED)\r?$/m)?.[1];
  if (phase === "SOCKET_TIMEOUT" && !r.truncated) {
    for (const line of r.stdout.split(/\r?\n/)) {
      const match = line.match(/MUSL-LDSO:\s+Error loading shared library ([\w.+-]{1,100}\.so):\s+\(needed by ([^)]+)\)\s*$/);
      if (match?.[2] === remote) throw new ToolError("UI_VIDEO_START",
        "The device loader could not load " + match[1] + " for HOScrcpy.",
        { stage, reason: "dependency_unavailable", library: match[1] },
        "Inspect the action receipt. Do not resend input. Use ui tree or ui screenshot for an independent read. A still cannot authorize a frame gesture.");
    }
  }
  throw new ToolError("UI_VIDEO_START", "HOScrcpy device operation not confirmed",
    { stage, reason: phase?.toLowerCase() ?? "unconfirmed", exit_code: r.code, truncated: r.truncated });
}

export class ScreenSource {
  private readonly name = "deveco-view-" + randomBytes(12).toString("hex") + ".z.so";
  private readonly remote = "/data/local/tmp/" + this.name;
  private readonly startCommand = "uitest start-daemon singleness --extension-name " + this.name + " " + profile;
  private sent = false;
  private started = false;
  private forward?: { local: number; endpoint: string };
  private stream?: VideoStream;

  constructor(private readonly target: string) {}

  async start(consume: (p: VideoPacket) => void, failure: (e: unknown) => void, signal: AbortSignal) {
    const target = this.target;
    const { bytes } = await serverLibrary();
    const available = await shell(target, [[
      '[ "$(uname -m)" = aarch64 ] || { echo UNSUPPORTED_ABI; exit 1; }',
      socket + ' >/dev/null; [ "$?" = 1 ] || { echo VIDEO_SOCKET_BUSY; exit 1; }',
      '[ -z "$(pidof xdevice_scrcpy)" ] && echo AVAILABLE',
    ].join("; ")], signal, 6500);
    invariant(available.code === 0 && !available.truncated && !available.stderr.trim() && available.stdout.trim() === "AVAILABLE",
      "CAPABILITY_UNAVAILABLE", "HOScrcpy device operation not confirmed",
      { stage: "AVAILABLE", output: (available.stderr || available.stdout).trim().slice(-180) });
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "deveco-view-"));
    try {
      const file = path.join(folder, this.name);
      fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
      await recordPart("screen", this.name);
      this.sent = true;
      const sent = await hdc(["-t", target, "file", "send", file, this.remote], signal, 12000);
      invariant(fileTransferCompleted(sent), "UI_VIDEO_START", "HOScrcpy transfer not confirmed");
    } finally { fs.rmSync(folder, { force: true, recursive: true }); }
    signal.throwIfAborted();
    this.started = true;
    // Complete the ownership handshake even on cancellation. Never connect to an existing daemon.
    const timeout = `echo VIDEO_SOCKET_TIMEOUT; hilog -t core -T MUSL-LDSO -z 100 | grep -F '${this.remote})'; exit 4`;
    const ready = await shell(target, [[
      socket + ' >/dev/null; [ "$?" = 1 ] || { echo VIDEO_SOCKET_NOT_FREE; exit 1; }',
      this.startCommand + " || { echo VIDEO_DAEMON_FAILED; exit 2; }", "i=0",
      `until ${socket} >/dev/null; do [ "$?" = 1 ] || { echo VIDEO_PROBE_FAILED; exit 3; }; i=$((i+1)); [ "$i" -lt 45 ] || { ${timeout}; }; sleep 0.06; done`,
      `ps -A -o ARGS | grep -Fx '${this.startCommand}' >/dev/null || { echo VIDEO_OWNER_UNVERIFIED; exit 5; }`,
      "rm -f " + this.remote + " || { echo VIDEO_CLEANUP_FAILED; exit 6; }", "echo VIDEO_READY",
    ].join("; ")], undefined, 6500);
    verifyVideoStart(ready, this.remote);
    this.sent = false;
    const local = await localPort();
    await installForward(target, local, endpoint, signal, "UI_VIDEO_START");
    this.forward = { local, endpoint };
    await recordPart("screen", this.name, this.forward);
    signal.throwIfAborted();
    this.stream = new VideoStream(local, failure);
    this.stream.start(consume);
  }

  async key() {
    invariant(this.stream, "UI_VIDEO_LOST", "Video stream unavailable");
    return this.stream.requestKey();
  }

  async close() {
    const errors = [];
    if (this.stream) {
      try { await this.stream.close(); } catch (e) { errors.push(errorResult(e)); }
      this.stream = undefined;
    }
    if (this.started) try {
      await stopAgent(this.target, this.name, profile);
      this.started = false;
    } catch (e) { errors.push(errorResult(e)); }
    if (this.sent || this.forward) try {
      await cleanupDevice(this.target, { files: this.sent ? [this.remote] : undefined, port: this.forward,
        released: key => {
          if (key === "files") this.sent = false;
          if (key === "port") this.forward = undefined;
        },
      });
    } catch (e) { errors.push(errorResult(e)); }
    if (errors.length) throw new ToolError("DEVICE_CLEANUP_FAILED", "HOScrcpy shutdown incomplete",
      { extension: this.name, cleanup: errors });
    await recordPart("screen");
  }
}
