import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { saveArtifact } from "../core/artifacts.js";
import { sha256 } from "../core/files.js";
import { invariant, ToolError } from "../core/errors.js";
import { killTree, spawnManaged, watchClose } from "../core/proc.js";
import { localPort } from "./device-resources.js";
import { checkPreviewLayout, previewTap } from "./preview-layout.js";
import { validateSteps, type Viewport, type Steps } from "./preview-input.js";
import type { DataCommand } from "./preview-component.js";

// The SDK sends full frames with a 40-byte network-order header, followed by one JPEG.
export function previewFrame(raw: Buffer) {
  invariant(raw.length > 44 && raw.readUInt32BE(0) === 0x12345678 &&
    raw.readUInt32BE(4) === raw.readUInt32BE(12) && raw.readUInt32BE(8) === raw.readUInt32BE(16) &&
    raw.readUIntBE(40, 3) === 0xffd8ff && raw.readUInt16BE(raw.length - 2) === 0xffd9,
  "PREVIEW_FRAME_INVALID", "Invalid SDK Previewer frame");
  const width = raw.readUInt32BE(4), height = raw.readUInt32BE(8), jpeg = raw.subarray(40);
  // Check JPEG segment boundaries and the encoded size independently of the SDK envelope.
  let dimensions = false;
  for (let at = 2; at + 4 < jpeg.length && jpeg[at] === 0xff;) {
    const marker = jpeg[at + 1], length = jpeg.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end >= jpeg.length - 2) break;
    if (marker === 0xc0 || marker === 0xc2) {
      dimensions = length >= 11 && width > 0 && height > 0 && jpeg.readUInt16BE(at + 5) === height && jpeg.readUInt16BE(at + 7) === width;
    }
    if (marker === 0xda && length >= 8 && dimensions) return { width, height, jpeg };
    at = end;
  }
  throw new ToolError("PREVIEW_FRAME_INVALID", "Incomplete JPEG or wrong preview dimensions");
}

function pipe(name: string) {
  return process.platform === "win32" ? "\\\\.\\pipe\\" + name : "/tmp/" + name;
}

type FrameSize = Pick<Viewport, "width" | "height">;
export function previewFrameWait(viewport: FrameSize, frame: FrameSize | undefined, quietMs: number) {
  if (!frame) return "no_frame";
  if (frame.width !== viewport.width || frame.height !== viewport.height) return "viewport_mismatch";
  if (!(quietMs >= 150)) return "frame_not_quiet";
}

export function previewSyncWait(sameFrame: boolean, sameTree: boolean, unverified: string[]) {
  if (!sameFrame) return "frame_changed";
  if (!sameTree) return "tree_changed";
  if (unverified.includes("pending_render")) return "pending_render";
}

/** One observation includes both inspector receipts. Each new top-level wait gets its own budget. */
export function previewWait(signal: () => AbortSignal, timeout: (phase: string) => ToolError) {
  let phase = "start", deadline = Infinity;
  const check = () => {
    signal().throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw timeout(phase);
    return remaining;
  };
  const pause = async (ms: number) => {
    const stop = signal();
    try { await delay(Math.min(ms, check()), undefined, { signal: stop }); }
    catch (error) { stop.throwIfAborted(); throw error; } // Preserve the renderer failure behind AbortError.
  };
  const until = async <T>(read: () => T | Promise<T>, description: string) => {
    const parent = phase, prior = deadline;
    phase = description;
    deadline = Math.min(prior, performance.now() + 6000);
    try {
      for (;;) {
        check();
        const value = await read();
        check();
        if (value) return value;
        await pause(10);
      }
    } finally { phase = parent; deadline = prior; }
  };
  return { until, pause, check, get phase() { return phase; } };
}

export async function openPreviewer(file: string, args: string[],
  input: { id: string; device: string; theme: string; viewport: Viewport }, signal: AbortSignal, data?: DataCommand) {
  const started = performance.now();
  const id = "ark" + crypto.randomBytes(12).toString("hex"), sid = crypto.randomBytes(16).toString("hex");
  const port = await localPort(), trace = id + "_trace";
  const control = net.createServer(), traces = net.createServer();
  const peers = new Set<net.Socket>();
  const failure = new AbortController();
  let stop = AbortSignal.any([failure.signal, signal]);
  let exception: string | undefined, missing: string | undefined;
  const waits = previewWait(() => stop, timeout);
  const details = () => ({ variant: input.id, phase: waits.phase, ...(exception && { exception }), ...(missing && { native_module: missing }) });
  const hint = () => missing || exception
    ? "The reported module or exception is a clue. Isolate the page in SDK Previewer and compare on the intended device before attributing the failure."
    : undefined;
  const fail = (cause: unknown) => failure.abort(cause instanceof ToolError ? cause :
    new ToolError("PREVIEW_FAILED", cause instanceof Error ? cause.message : String(cause), details(), hint()));
  let command: net.Socket | undefined, images: WebSocket | undefined;
  let frame: ReturnType<typeof previewFrame> | undefined, changed = 0;
  let pending: string | undefined, tree: string | undefined;
  let ready = false;
  let announced = false, listening = false;
  let viewport = input.viewport, syncWait: ReturnType<typeof previewSyncWait>, frameCount = 0;
  const frameWait = () => previewFrameWait(viewport, frame, performance.now() - changed);
  const receive = (text: string) => {
    const message = JSON.parse(text);
    if (message.MessageType === "imageWebsocket") {
      invariant(!announced && String(message.args?.port) === String(port), "PREVIEW_FAILED", "Unexpected Previewer image endpoint");
      announced = true;
    } else if (pending && message.command === pending) {
      if (pending === "inspector") {
        invariant(typeof message.result === "string", "PREVIEW_TREE_INVALID", "Expected a serialized inspector tree");
        tree = message.result;
      } else invariant(message.result === true, "PREVIEW_FAILED", "SDK rejected " + pending);
      pending = undefined;
    }
  };
  for (const listener of [control, traces]) {
    listener.maxConnections = 1;
    listener.on("error", fail).on("connection", peer => {
      peers.add(peer);
      peer.on("error", fail);
      if (listener === traces) { peer.resume(); return; }
      if (command) { fail("Duplicate Previewer connection"); return; }
      command = peer;
      peer.on("close", () => fail("Previewer command stream closed"));
      let buffer = "";
      peer.setEncoding("utf8").on("data", data => {
        buffer += data;
        if (buffer.length > 16 * 1024 * 1024) { fail("Oversized Previewer reply"); peer.destroy(); return; }
        const messages = buffer.split("\0");
        buffer = messages.pop()!;
        try { for (const message of messages) { stop.throwIfAborted(); receive(message); } }
        catch (error) { fail(error instanceof SyntaxError ? "Malformed Previewer reply" : error); }
      });
    });
  }
  function timeout(description: string) {
    const reason = !announced ? "endpoint_not_announced" : !listening ? "listener_not_ready"
      : pending || description.endsWith(" receipt") ? "command_receipt"
      : data && !ready && description === "component data acknowledgement" ? "component_acknowledgement"
      : frameWait() ?? syncWait ?? "observation_pending";
    return new ToolError("PREVIEW_TIMEOUT", "No " + description + " within 6 seconds",
      { ...details(), reason, announced, listening, pending, viewport, session_frames: frameCount,
        ...(frame && { frame: { width: frame.width, height: frame.height, quiet_ms: Math.floor(performance.now() - changed) } }) }, hint());
  }
  const { until } = waits;
  const send = async (name: string, params: Record<string, unknown> = {}) => {
    waits.check();
    invariant(command?.writable, "PREVIEW_FAILED", "Previewer command socket unavailable");
    pending = name;
    command.write(JSON.stringify({ version: "1.0.1", type: name === "ResolutionSwitch" ? "set" : "action", command: name, args: params }) + "\0");
    await until(() => !pending, name + " receipt");
  };
  let previous: Buffer | undefined, lastId: string | undefined;
  function lastImage() {
    invariant(previous && lastId, "EVIDENCE_MISSING", "No saved final preview image");
    return { id: lastId, digest: sha256(previous) };
  }
  const settled = () => !frameWait();
  const observe = (op: string) => {
    syncWait = undefined;
    return until(async () => {
      if (!settled()) return;
      // The SDK also pushes unsolicited trees without request ids. Require two matching
      // observations bracketing a quiet image interval, never reuse a cached tree.
      const captured = frame!.jpeg, stamp = changed;
      await send("inspector");
      const first = tree;
      await send("inspector");
      const sameFrame = stamp === changed && settled(), sameTree = first === tree;
      let root: unknown;
      try { root = JSON.parse(tree!); }
      catch { throw new ToolError("PREVIEW_TREE_INVALID", "Invalid inspector JSON"); }
      tree = undefined;
      const layout = checkPreviewLayout(root, viewport, sameFrame && sameTree);
      // A virtualized list can still be laying out rows after the image stops changing.
      syncWait = previewSyncWait(sameFrame, sameTree, layout.unverified);
      if (syncWait) {
        await waits.pause(80);
        return;
      }
      return { captured, layout, root, stamp };
    }, "settled " + op + " frame");
  };
  type Observation = Awaited<ReturnType<typeof observe>>;
  const capture = async ({ captured, layout }: Observation, op: string, step: number, start: number, save: boolean, jobId: string) => {
    const artifact = save || layout.anomaly ? await saveArtifact(captured, "image/jpeg", jobId) : undefined;
    stop.throwIfAborted();
    const pixels = previous && { jpeg_changed: !previous.equals(captured) };
    previous = captured;
    lastId = artifact?.artifact_id;
    return { variant: input.id, step, op, ...viewport, ...artifact, ...pixels, layout, elapsed_ms: Math.round(performance.now() - start) };
  };
  const run = async (steps: Steps, saveAll: boolean, jobId: string, request: AbortSignal) => {
    stop = AbortSignal.any([failure.signal, request]);
    stop.throwIfAborted();
    validateSteps(steps, viewport);
    const frames = [];
    let current: Observation | undefined;
    if (!previous || !steps.length) {
      const op = previous ? "current" : "initial", start = previous ? performance.now() : started;
      current = await observe(op);
      frames.push(await capture(current, op, 0, start, saveAll || !steps.length, jobId));
    }
    for (const [i, step] of steps.entries()) {
      const start = performance.now();
      if (step.op === "tap") {
        let point: { x: number; y: number };
        if ("id" in step) {
          // A continued session needs a fresh observation. Never persist an inspector tree across calls.
          if (current?.stamp !== changed) current = await observe("target");
          const target = previewTap(current.root, viewport, step.id);
          if (typeof target === "string") {
            const artifact_id = current.captured === previous && lastId ? lastId :
              (await saveArtifact(current.captured, "image/jpeg", jobId)).artifact_id;
            throw new ToolError(target, "Preview tap requires one visible, enabled, unobstructed Button with the requested id",
              { variant: input.id, step: i + 1, action_completed: false, artifact_id });
          }
          point = target;
        } else point = { x: step.x, y: step.y };
        await send("MousePress", point);
        frame = undefined;
        await send("MouseRelease", point);
      } else {
        viewport = { width: step.width, height: step.height, dpi: step.dpi };
        frame = undefined;
        await send("ResolutionSwitch", { originWidth: step.width, originHeight: step.height, width: step.width, height: step.height, screenDensity: step.dpi });
      }
      current = await observe(step.op);
      frames.push(await capture(current, step.op, i + 1, start, saveAll || i + 1 === steps.length, jobId));
    }
    return frames;
  };
  const { width, height, dpi } = viewport;
  const size = [String(width), String(height)];
  args.push("-s", id, "-ts", trace, "-lws", String(port), "-sid", sid,
    "-device", input.device, "-shape", "rect", "-or", ...size, "-cr", ...size, "-sd", String(dpi),
    "-pm", "Stage", "-av", "ACE_2_0", "-cm", input.theme, "-o", width > height ? "landscape" : "portrait",
    "-refresh", "full", "-cpm", "false", "-sm", "dynamic");
  let child: ReturnType<typeof spawnManaged> | undefined, close: ReturnType<typeof watchClose> | undefined;
  const dispose = async () => {
    // On macOS the SDK can close its channels before the child exit event. Signalling
    // that exiting process group can fail with EPERM. Still await the bounded close.
    const exiting = command?.destroyed || images?.readyState === WebSocket.CLOSED || child?.exitCode != null || child?.signalCode != null;
    images?.terminate();
    for (const peer of peers) peer.destroy();
    control.close(); traces.close();
    if (child && close) {
      let cleanup: ToolError | undefined;
      if (!exiting) killTree(child, "SIGTERM", error => { cleanup = error; });
      await close(800);
      if (cleanup) throw cleanup;
    }
  };
  try {
    stop.throwIfAborted();
    for (const [server, name] of [[control, id + "_commandPipe"], [traces, trace]] as const) {
      server.listen(pipe(name));
      await once(server, "listening", { signal: stop });
      if (process.platform !== "win32") fs.chmodSync(pipe(name), 0o600);
    }
    child = spawnManaged({ file, args, cwd: path.dirname(file) });
    close = watchClose(child, "PREVIEW_CLEANUP_FAILED");
    child.on("error", fail).once("exit", (code, reason) => fail("Previewer exited " + (reason ?? code)));
    for (const output of [child.stdout!, child.stderr!]) {
      let tail = "";
      output.setEncoding("utf8").on("data", chunk => {
        const part = tail + chunk;
        // SDKs can abort and close IPC without sending an engine error. Keep only fixed
        // exception forms and native module identifiers, never app logs or sample text.
        if (!data) {
          for (const match of part.matchAll(/(?:Throw error: |TypeError: )(Cannot read property [\w$]{1,100} of (?:undefined|null)|undefined is not callable|[\w$]{1,100} is not a function)/g))
            exception = match[1];
          const native = /load \.\/module\/[\w./-]*\/([\w-]{1,100})\.abc failed/.exec(part);
          if (native) missing = native[1];
        }
        if (/\[FATAL\]|\[Engine Log\]Error message:/.test(part))
          fail(data ? "Preview component failed while using temporary data" : "SDK Previewer reported an engine error");
        if (part.includes("MCP_PREVIEW_DATA_READY")) ready = true;
        if (part.includes("Engine Websocket protocol init")) listening = true;
        tail = part.slice(-240);
      });
    }
    // The port announcement precedes bind. Connect once, after the SDK initializes the protocol.
    await until(() => announced && listening, "Previewer listener");
    images = new WebSocket("ws://127.0.0.1:" + port + "/" + sid, { maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
    images.on("error", fail).on("close", () => fail("Previewer image stream closed"));
    images.on("message", (raw, binary) => {
      try {
        invariant(binary && Buffer.isBuffer(raw), "PREVIEW_FRAME_INVALID", "Expected a binary preview frame");
        const next = previewFrame(raw);
        frameCount++;
        if (!frame || !frame.jpeg.equals(next.jpeg)) changed = performance.now();
        frame = next;
      } catch (error) { fail(error); }
    });
    if (data) {
      await until(settled, "component input");
      frame = undefined;
      await send("KeyPress", data);
      await until(() => ready, "component data acknowledgement");
    }
    return { run, lastImage, close: dispose, failure: failure.signal };
  } catch (error) {
    const cause = stop.aborted ? stop.reason : error;
    await dispose();
    throw cause;
  }
}
