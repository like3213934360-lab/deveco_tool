import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { saveArtifact } from "../core/artifacts.js";
import { invariant, ToolError } from "../core/errors.js";
import { isFile, readJson5 } from "../core/files.js";
import { killTree, spawnManaged, watchClose } from "../core/proc.js";
import { component } from "../core/toolchain.js";
import { localPort } from "./device-resources.js";
import { compilePreview, projectFor, selectRunModules } from "./project.js";

type Viewport = { width: number; height: number; dpi: number };
type Step = { op: "tap"; x: number; y: number } | ({ op: "resize" } & Viewport);
export interface PreviewInput {
  project: string; product?: string; modules?: string[]; page: string; viewport?: Viewport; preview_steps?: Step[];
}

const initial = { width: 540, height: 1080, dpi: 240 };

export function validatePreview(input: PreviewInput) {
  invariant(input.modules === undefined || input.modules.length === 1, "INVALID_INPUT", "Select one preview module");
  let size = input.viewport ?? initial;
  for (const step of input.preview_steps ?? []) {
    if (step.op === "tap") {
      invariant(step.x < size.width && step.y < size.height, "INVALID_INPUT", "Preview tap is outside the current viewport", { step, size });
    } else {
      invariant(step.width !== size.width || step.height !== size.height, "INVALID_INPUT", "Resize must change the viewport dimensions");
      size = step;
    }
  }
}

export async function previewPage(input: PreviewInput, signal: AbortSignal, jobId: string) {
  const { project, modules } = projectFor(input);
  const selected = selectRunModules(project, { modules, deviceType: "phone" }).modules;
  const mod = selected[0];
  invariant(selected.length === 1 && mod, "INVALID_INPUT", "Choose one phone entry or feature module with modules");
  const page = input.page;
  invariant([project.product, mod.name, mod.target].every(s => /^[\w-][\w.-]*$/.test(s)), "PROJECT_INVALID", "Invalid preview build identity");
  invariant(isFile(path.join(mod.root, "src/main/ets", page + ".ets")), "INVALID_INPUT", "ArkUI page source not found under src/main/ets", { page });
  const file = component("previewer");
  const build = await compilePreview(project, mod, signal, jobId);
  const root = path.join(mod.root, "build", project.product, "intermediates");
  const ets = path.join(root, "loader_out", mod.target, "ets"), res = path.join(root, "res", mod.target);
  const loader = path.join(root, "loader", mod.target, "loader.json");
  const manifest = path.join(res, "module.json");
  invariant([loader, manifest, path.join(ets, "modules.abc"), path.join(res, "resources.index")].every(isFile),
    "BUILD_FAILED", "Compiled ArkUI preview inputs are incomplete", { log_artifact: build.log_artifact });
  const { app, module } = readJson5(manifest) as { app?: { bundleName?: string }; module?: { name?: string; pages?: string } };
  const profile = /^\$profile:([\w-]+)$/.exec(module?.pages ?? "")?.[1];
  invariant(app?.bundleName && module?.name === mod.name && profile, "PROJECT_INVALID", "Preview needs a Stage module with a pages profile");
  const routes = readJson5(path.join(res, "resources/base/profile", profile + ".json")).src;
  invariant(Array.isArray(routes) && routes.includes(page), "INVALID_INPUT", "Page is not registered in the compiled module", { page });
  const args = ["-j", ets, "-arp", res, "-ljPath", loader, "-url", page, "-bn", app.bundleName];
  const frames = await render(file, args, input, signal, jobId);
  return { page, module: mod.name, product: project.product, source: "sdk_previewer", build_ms: build.elapsed_ms, frames };
}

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

async function render(file: string, args: string[], input: PreviewInput, signal: AbortSignal, jobId: string) {
  const id = "ark" + crypto.randomBytes(12).toString("hex"), sid = crypto.randomBytes(16).toString("hex");
  const port = await localPort(), trace = id + "_trace";
  const control = net.createServer(), traces = net.createServer();
  const peers = new Set<net.Socket>();
  const failure = new AbortController();
  const stop = AbortSignal.any([failure.signal, signal]);
  const fail = (cause: unknown) => failure.abort(cause instanceof ToolError ? cause :
    new ToolError("PREVIEW_FAILED", cause instanceof Error ? cause.message : String(cause)));
  let command: net.Socket | undefined, images: WebSocket | undefined;
  let frame: ReturnType<typeof previewFrame> | undefined, changed = 0;
  let pending: string | undefined;
  let announced = false, listening = false;
  const receive = (text: string) => {
    const message = JSON.parse(text);
    if (message.MessageType === "imageWebsocket") {
      invariant(!announced && String(message.args?.port) === String(port), "PREVIEW_FAILED", "Unexpected Previewer image endpoint");
      announced = true;
    } else if (pending && message.command === pending) {
      invariant(message.result === true, "PREVIEW_FAILED", "SDK rejected " + pending);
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
        if (buffer.length > 1024 * 1024) { fail("Oversized Previewer reply"); peer.destroy(); return; }
        const messages = buffer.split("\0");
        buffer = messages.pop()!;
        try { for (const message of messages) { stop.throwIfAborted(); receive(message); } }
        catch (error) { fail(error); }
      });
    });
  }
  // A command receipt does not prove that a new frame has arrived. Ignore transient resize frames.
  const until = async (ready: () => boolean, description: string) => {
    const start = performance.now();
    while (!ready()) {
      stop.throwIfAborted();
      invariant(performance.now() - start < 6000, "PREVIEW_TIMEOUT", "No " + description + " within 6 seconds", { announced, listening });
      await delay(15, undefined, { signal: stop });
    }
    stop.throwIfAborted();
  };
  const send = async (name: string, params: Record<string, number>) => {
    stop.throwIfAborted();
    invariant(command?.writable, "PREVIEW_FAILED", "Previewer command socket unavailable");
    pending = name;
    command.write(JSON.stringify({ version: "1.0.1", type: name === "ResolutionSwitch" ? "set" : "action", command: name, args: params }) + "\0");
    await until(() => !pending, name + " receipt");
  };
  let viewport = input.viewport ?? initial;
  let previous: Buffer | undefined;
  let started = performance.now();
  const capture = async (op: string) => {
    await until(() => !!frame && frame.width === viewport.width && frame.height === viewport.height && performance.now() - changed >= 150,
      "settled " + op + " frame");
    const captured = frame!.jpeg;
    const artifact = await saveArtifact(captured, "image/jpeg", jobId);
    stop.throwIfAborted();
    const pixels = previous && { jpeg_changed: !previous.equals(captured) };
    previous = captured;
    return { op, ...viewport, ...artifact, ...pixels, elapsed_ms: Math.round(performance.now() - started) };
  };
  const { width, height, dpi } = viewport;
  const size = [String(width), String(height)];
  args.push("-s", id, "-ts", trace, "-lws", String(port), "-sid", sid,
    "-device", "phone", "-shape", "rect", "-or", ...size, "-cr", ...size, "-sd", String(dpi),
    "-pm", "Stage", "-av", "ACE_2_0", "-cm", "light", "-o", width > height ? "landscape" : "portrait",
    "-refresh", "full", "-cpm", "false", "-sm", "dynamic");
  let child: ReturnType<typeof spawnManaged> | undefined, close: ReturnType<typeof watchClose> | undefined;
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
      output.setEncoding("utf8").on("data", data => {
        const part = tail + data;
        const error = /\[FATAL\]|\[Engine Log\]Error message:[^\n]*/.exec(part);
        if (error) fail(error[0].slice(0, 300));
        if (part.includes("Engine Websocket protocol init")) listening = true;
        tail = part.slice(-40);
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
        if (!frame || !frame.jpeg.equals(next.jpeg)) changed = performance.now();
        frame = next;
      } catch (error) { fail(error); }
    });
    const frames = [await capture("initial")];
    for (const step of input.preview_steps ?? []) {
      started = performance.now();
      if (step.op === "tap") {
        const point = { x: step.x, y: step.y };
        await send("MousePress", point);
        frame = undefined;
        await send("MouseRelease", point);
      } else {
        viewport = { width: step.width, height: step.height, dpi: step.dpi };
        frame = undefined;
        await send("ResolutionSwitch", { originWidth: step.width, originHeight: step.height, width: step.width, height: step.height, screenDensity: step.dpi });
      }
      frames.push(await capture(step.op));
    }
    stop.throwIfAborted();
    return frames;
  } catch (error) {
    stop.throwIfAborted();
    throw error;
  } finally {
    images?.terminate();
    for (const peer of peers) peer.destroy();
    control.close(); traces.close();
    if (child && close) {
      let cleanup: ToolError | undefined;
      killTree(child, "SIGTERM", error => { cleanup = error; });
      await close(800);
      if (cleanup) throw cleanup;
    }
  }
}

