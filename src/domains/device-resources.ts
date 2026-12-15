import { count } from "../core/metrics.js";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { artifactDir } from "../core/artifacts.js";
import { clip, fileTransferCompleted } from "../core/files.js";
import net from "node:net";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { hdc, shell } from "./device.js";

export type LayoutInput = { command: string; confirmed: boolean; settle?: boolean };
type Layout = { kind: "LAYOUT"; input?: LayoutInput };
type Shot = { kind: "SHOT"; local: string; receipt: string };
type Capture = { remote: string; create: string };
const inlineLimit = 2560 * 1024; // Includes headroom for base64 in HDC's 4 MiB buffer.

/** Open then unlink before streaming. A blocked network cannot strand that file. */
function captureCommand(spec: Capture & (Shot | Layout)) {
  const { remote, create, kind } = spec;
  invariant(/^\/data\/local\/tmp\/deveco-[\w.-]+$/.test(remote), "INVALID_INPUT", "Invalid capture path");
  const input = spec.kind === "LAYOUT" ? spec.input : undefined;
  return [
    `(command -v base64${kind === "LAYOUT" ? " && command -v gzip" : ""}${input?.settle ? " && command -v sleep" : ""}) >/dev/null && set -o pipefail || { echo CAPTURE_UNAVAILABLE; exit 1; }`,
    ...(input ? [`reply=$(${input.command} 2>&1) && [ "$reply" = "No Error" ] || { echo INPUT_REJECTED; echo "$reply"; exit 1; }; echo INPUT_DONE`] : []),
    ...(input?.settle ? ["sleep 0.25 || exit 1"] : []),
    "p=" + remote,
    'trap \'rm -f "$p"\' EXIT',
    create + " || exit 1",
    'n=$(wc -c <"$p") || exit 1',
    `if [ "$n" -gt ${inlineLimit} ]; then trap - EXIT && echo ${kind}_FILE "$n"; exit; fi`,
    `exec 3<"$p" && rm -f "$p" && trap - EXIT && echo ${kind}_BYTES "$n" && ` +
      (kind === "LAYOUT" ? "{ gzip -1c | base64; }" : "base64") + ` <&3 && echo ${kind}_DONE`,
  ].join("; ");
}

export function captureDeviceFile(target: string, spec: Capture & Layout, signal?: AbortSignal): Promise<Buffer>;
export function captureDeviceFile(target: string, spec: Capture & Shot, signal?: AbortSignal): Promise<void>;
export async function captureDeviceFile(target: string, spec: Capture & (Layout | Shot), signal?: AbortSignal): Promise<Buffer | void> {
  const command = captureCommand(spec);
  const { kind, remote } = spec;
  count(kind === "LAYOUT" ? "tree_captures" : "screenshot_captures");
  const code = kind === "LAYOUT" ? "UI_DUMP_FAILED" : "SCREENSHOT_FAILED";
  let removed = false, failure: unknown;
  try {
    const result = await shell(target, [command], signal, 30000);
    let body = result.stdout.trimEnd();
    if (body === "CAPTURE_UNAVAILABLE") {
      removed = true;
      throw new ToolError("CAPABILITY_UNAVAILABLE", "Device lacks the requested capture tools");
    }
    if (spec.kind === "LAYOUT" && spec.input) {
      spec.input.confirmed = /^INPUT_DONE(?:\r?\n|$)/.test(body);
      removed = /^INPUT_REJECTED\b/.test(body);
      invariant(spec.input.confirmed, "UI_ACTION_FAILED", "Missing uiInput success receipt",
        { outcome: removed ? "rejected" : "unknown", output: clip(body || result.stderr, 300) }, "Inspect the UI before repeating this action");
      body = body.replace(/^INPUT_DONE\s*/, "");
    }
    removed = body.endsWith(`${kind}_DONE`);
    signal?.throwIfAborted();
    invariant(result.code === 0 && !result.truncated && !result.stderr.trim(), code, result.stderr ? `Device capture failed: ${clip(result.stderr, 300)}` : "Incomplete device capture",
      { code: result.code, error: clip(result.stderr, 300) });
    if (spec.kind === "SHOT") {
      const end = body.indexOf("\nSHOT_");
      const metadata = body.slice(0, end).trimEnd();
      const line = metadata.slice(metadata.lastIndexOf("\n") + 1);
      invariant(end > 0 && !/error|fail|denied/i.test(metadata) && line.startsWith(spec.receipt)
        && /^ width: [1-9]\d*, height: [1-9]\d*$/.test(line.slice(spec.receipt.length)),
        code, "snapshot_display did not confirm the requested screenshot");
      body = body.slice(end + 1);
    }
    const file = new RegExp(`^${kind}_FILE (\\d+)$`).exec(body);
    if (file) {
      const local = spec.kind === "SHOT" ? spec.local : path.join(artifactDir(), path.basename(remote));
      try {
        const transfer = await hdc(["-t", target, "file", "recv", remote, local], signal, 30000, true);
        signal?.throwIfAborted();
        invariant(fileTransferCompleted(transfer) && fs.statSync(local, { throwIfNoEntry: false })?.size === Number(file[1]),
          code, "Device file transfer was incomplete", { output: clip(transfer.stdout + transfer.stderr, 300) });
        if (spec.kind === "LAYOUT") return fs.readFileSync(local);
        return;
      } finally { if (spec.kind === "LAYOUT") fs.rmSync(local, { force: true }); }
    }
    const header = new RegExp(`^${kind}_BYTES (\\d+)\\r?\\n`).exec(body);
    invariant(removed && header && Number(header[1]) > 0 && Number(header[1]) <= inlineLimit, code, "Missing capture size or completion receipt");
    const data = body.slice(header[0].length, -`${kind}_DONE`.length).replace(/[\r\n]/g, "");
    const bytes = Buffer.from(data, "base64");
    invariant(bytes.toString("base64") === data, code, "Invalid capture encoding");
    if (spec.kind === "LAYOUT") {
      let json;
      try { json = gunzipSync(bytes, { maxOutputLength: Number(header[1]) }); }
      catch { throw new ToolError(code, "Invalid compressed UI layout"); }
      invariant(json.length === Number(header[1]), code, "Incomplete UI layout");
      return json;
    }
    invariant(bytes.length === Number(header[1]), code, "Incomplete screenshot");
    await fs.promises.writeFile(spec.local, bytes, { signal, flag: "wx" });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (!removed) await cleanupDevice(target, { files: [remote] }, failure);
  }
}

export async function localPort() {
  const reservation = net.createServer();
  await new Promise<void>((resolve, reject) => reservation.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = reservation.address() as net.AddressInfo;
  await new Promise<void>((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  return port;
}

export async function installForward(target: string, port: number, remote: string, signal: AbortSignal | undefined, code: string) {
  signal?.throwIfAborted();
  // Finish receiving the ownership receipt even on cancellation, so cleanup can remove exactly this forward.
  const result = await hdc(["-t", target, "fport", `tcp:${port}`, remote], undefined, 5000, true);
  invariant(result.code === 0 && !result.truncated && /Forwardport result:OK\b/.test(result.stdout) && !/fail|error/i.test(result.stdout + result.stderr),
    code, "HDC did not confirm port forwarding", { port, remote, output: (result.stdout + result.stderr).slice(-300) });
}

export async function removeForward(target: string, port: number, remote: string) {
  const local = `tcp:${port}`, result = await hdc(["-t", target, "fport", "rm", local, remote], undefined, 4000, true);
  invariant(result.code === 0 && !result.truncated && /Remove forward ruler success\b/.test(result.stdout)
    && !/fail|error/i.test(result.stdout + result.stderr), "DEVICE_CLEANUP_FAILED", "HDC did not confirm forward removal",
    { port, remote, output: (result.stdout + result.stderr).slice(-300) });
}

interface OwnedResources {
  files?: string[];
  port?: { local: number; endpoint: string };
  trace?: boolean;
  agent?: string;
  completed?: number;
  released?: (key: "port" | "files" | "agent") => void;
}

// Only this operation's random extension may be stopped. Recheck the full command before
// signalling a PID and require an acknowledgement even on HDC builds that exit zero on shell errors.
export async function stopAgent(target: string, name: string, profile?: string) {
  const valid = profile === undefined ? /^deveco-agent-[a-f0-9]{16}\.so$/.test(name)
    : /^deveco-view-[a-f0-9]{24}\.z\.so$/.test(name) && /^(?:-[A-Za-z]+ \d+)(?: -[A-Za-z]+ \d+)*$/.test(profile);
  invariant(valid, "INVALID_INPUT", "Invalid UITest extension or profile");
  const expected = "uitest start-daemon singleness --extension-name " + name + (profile ? " " + profile : "");
  const command = [
    "rows=$(ps -A -o PID,ARGS) || exit 10",
    "pid=$(printf '%s\\n' \"$rows\" | sed -n 's/^ *\\([0-9][0-9]*\\)  *" + expected.replaceAll(".", "[.]") + "$/\\1/p') || exit 11",
    'case "$pid" in "") echo AGENT_CLOSED; exit 0;; *[!0-9]*) exit 12;; esac',
    'cmd=$(ps -p "$pid" -o ARGS) || exit 13',
    "cmd=$(printf '%s\\n' \"$cmd\" | sed -n '2p') || exit 13",
    '[ "$cmd" = "' + expected + '" ] || exit 14',
    'kill -9 "$pid" || exit 15',
    'i=0',
    'while [ -d "/proc/$pid" ]; do i=$((i+1)); [ "$i" -le 40 ] || exit 16; sleep 0.05; done',
    'echo AGENT_CLOSED',
  ].join("; ");
  const result = await shell(target, [command], undefined, 6000);
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && result.stdout.trim() === "AGENT_CLOSED",
    "DEVICE_CLEANUP_FAILED", "Could not confirm UITest agent exit", { name, output: (result.stdout + result.stderr).slice(-400) });
}

/** Release every owned resource even after cancellation. Keep both the operation and cleanup errors. */
export async function cleanupDevice(target: string, { files, port, trace, agent, completed, released }: OwnedResources, failure?: unknown) {
  const errors = [];
  if (trace) try {
    const result = await shell(target, ["hitrace", "--trace_finish_nodump"], undefined, 10000);
    invariant(result.code === 0 && !result.truncated && !/fail|error|denied/i.test(result.stdout + result.stderr),
      "DEVICE_CLEANUP_FAILED", "Could not stop the trace", { output: (result.stdout + result.stderr).slice(-400) });
  } catch (error) { errors.push(errorResult(error)); }
  // The client socket is closed. Start both independent releases before either can time out.
  if (port || agent) {
    const releases = await Promise.allSettled([port && removeForward(target, port.local, port.endpoint), agent && stopAgent(target, agent)]);
    for (const [index, result] of releases.entries()) {
      if (result.status === "rejected") errors.push(errorResult(result.reason));
      else released?.(index ? "agent" : "port");
    }
  }
  if (files?.length) try {
    invariant(files.every(file => /^\/data\/local\/tmp\/\w[\w.-]*$/.test(file)), "INVALID_INPUT", "Invalid device staging path");
    const result = await shell(target, ["rm", "-f", ...files], undefined, 10000);
    invariant(result.code === 0 && !result.truncated && !(result.stdout + result.stderr).trim(),
      "DEVICE_CLEANUP_FAILED", "Cannot confirm device staging file removal", { output: (result.stdout + result.stderr).slice(-400) });
    released?.("files");
  } catch (error) { errors.push(errorResult(error)); }
  if (errors.length) throw new ToolError("DEVICE_CLEANUP_FAILED", "Device staging cleanup incomplete",
    { files, port, trace, agent, completed, cleanup: errors, ...(completed && !failure ? { action_completed: true } : {}), ...(failure ? { original: errorResult(failure) } : {}) });
}
