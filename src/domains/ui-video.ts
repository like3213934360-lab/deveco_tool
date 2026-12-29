import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { readDisplays } from "./device.js";
import { ScreenSource } from "./mirror-device.js";
import { MirrorView, type Capture, type ViewControl } from "./mirror-view.js";
import { compactTree, dumpTree, issueRefs, treeSignature, type UiNode } from "./ui.js";
import { focusedWindow, usable } from "./ui-visibility.js";
import { permissionDecision } from "./agreements.js";
import type { BatchStep } from "./ui-input.js";
import type { DeviceClaim } from "./ui-control.js";

export interface ObserveOptions {
  frame_mode?: "latest";
  refs?: boolean;
  limit?: number;
  depth?: number;
  interactive?: boolean;
  bundle?: string;
}
export interface FrameRequest extends ObserveOptions {
  target: string;
  session_id?: string;
  after?: number;
  epoch?: number;
}
export interface ViewerPage {
  signature: string;
  seq?: number;
}

type Display = Awaited<ReturnType<typeof primary>>;
async function primary(target: string, signal: AbortSignal) {
  const display = (await readDisplays(target, signal)).find(d => d.id === 0);
  invariant(display && display.rotation !== null, "UI_SCREEN_UNKNOWN", "Primary display geometry and rotation required");
  const { width, height, rotation, screen_id } = display;
  return { width, height, rotation, screen_id };
}

export function mapPoints(step: BatchStep, image: { width: number; height: number }, screen: { width: number; height: number }) {
  const scale = (n: number | undefined, size: number, physical: number) => {
    invariant(n !== undefined && Number.isInteger(n) && n >= 0 && n < size, "INVALID_INPUT", "Coordinates must be within the returned image");
    return Math.min(physical - 1, Math.floor((n + 0.5) * physical / size));
  };
  const result = { ...step };
  if (step.x !== undefined || step.y !== undefined) {
    result.x = scale(step.x, image.width, screen.width);
    result.y = scale(step.y, image.height, screen.height);
  }
  if (step.x2 !== undefined || step.y2 !== undefined) {
    result.x2 = scale(step.x2, image.width, screen.width);
    result.y2 = scale(step.y2, image.height, screen.height);
  }
  return result;
}

/** A browser tap may address a named button when the same foreground
 * controls were already verified. Never convert a gesture or an icon to a
 * guessed target. The command path reads and compares controls again. */
export function viewerButton(step: BatchStep, nodes: UiNode[], previous?: string): BatchStep | undefined {
  if (step.op !== "click" || step.x === undefined || step.y === undefined || !previous || previous !== treeSignature(nodes)) return;
  const focused = nodes.find(n => n.focused && n.window && !n.covered_by && n.visible !== false);
  if (!focused?.bundle || nodes.some(n => n.visible !== false && /^(?:Dialog|AlertDialog|Popup|Menu|SheetPage|CustomDialog)$/.test(n.type))) return;
  const { x, y } = step;
  const hits = nodes.filter(n => n.clickable && usable(n) && n.rect && n.rect.x1 <= x && x < n.rect.x2 && n.rect.y1 <= y && y < n.rect.y2);
  const button = hits[0];
  if (hits.length !== 1 || button?.type !== "Button" || !button.key || button.window !== focused.window ||
    button.bundle !== focused.bundle || nodes.some(n => n !== button && n.bundle === button.bundle && n.key === button.key)) return;
  return { op: "click", selector: { key: button.key, bundle: button.bundle, type: button.type, state: "actionable" } };
}

interface Binding {
  id: string;
  seq: number;
  epoch: number;
  display: Display;
  width: number;
  height: number;
  issued: number;
  signature: string;
  foreground?: { bundle: string; window: string };
}

export function freshFrame(seq: number, received: { pts: number; at: number } | undefined,
  minSeq: number, after: number, now = Date.now()) {
  return !!received && seq > minSeq && received.pts > after && received.at <= now && now - received.at < 60_000;
}

// Decoder export has no AbortSignal parameter. Stop waiting for late pixels
// on handoff or timeout. Only the caller may turn an export into a binding.
async function capture(view: MirrorView, signal: AbortSignal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([view.capture(), stopped.promise]); }
  finally { signal.removeEventListener("abort", stop); }
}

export class LiveVideo {
  readonly source: ScreenSource;
  readonly view: MirrorView;
  readonly created = performance.now();
  readyMs = 0;
  failure?: unknown;
  binding?: Binding;
  private closed = false;
  private readonly fail: (error: unknown) => void;
  private opened?: Promise<void>;

  constructor(private readonly claim: DeviceClaim, control: ViewControl, onFailure: () => void) {
    this.source = new ScreenSource(claim.target);
    this.fail = error => {
      if (this.closed || this.failure) return;
      this.failure = error;
      this.binding = undefined;
      this.view.revoke();
      onFailure();
    };
    this.view = new MirrorView(control, () => this.source.key(), this.fail);
  }

  async open(signal: AbortSignal) {
    const source = this.source.start(p => this.view.push(p), this.fail, signal).then(() => { this.readyMs = Math.round(performance.now() - this.created); });
    const both = Promise.allSettled([this.view.open(signal, this.claim.decoderDirectory), source]);
    this.opened = both.then(() => {});
    const results = await both;
    for (const r of results) if (r.status === "rejected") {
      this.failure = r.reason;
      throw r.reason;
    }
    this.check();
    signal.throwIfAborted();
  }

  private check() {
    if (this.failure) throw this.failure;
    invariant(!this.closed, "UI_VIDEO_LOST", "Video session closed");
  }

  async observe(input: ObserveOptions, epoch: number, signal: AbortSignal, options: {
    after?: number; minSeq?: number; timeout: number; nodes?: UiNode[]; actionSent?: boolean; previous?: Binding;
  }) {
    const start = performance.now(), deadline = start + options.timeout;
    const after = options.after ?? 0, minSeq = options.minSeq ?? 0;
    const requests = [0, 550, 1600, 4000, 9000, 19000, 35000, 53000];
    const view = this.view;
    const latest = input.frame_mode === "latest";
    if (latest) {
      invariant(!input.refs, "INVALID_INPUT", "A moving image cannot issue control references");
      this.binding = undefined;
    }
    while (true) {
      this.check();
      signal.throwIfAborted();
      const now = performance.now();
      const meta = view.metadata(view.drawn);
      if (freshFrame(view.drawn, meta, minSeq, after) &&
        (!options.previous || view.drawn === view.latest && Date.now() - meta!.at >= 80)) break;
      invariant(now < deadline, "UI_FRAME_UNAVAILABLE", "No fresh decoded HOScrcpy frame before the observation deadline",
        { ...this.stats(), action_sent: !!options.actionSent }, "Inspect the device or request observation only. Never repeat the input.");
      if (!options.previous && requests.length && now - start >= requests[0]!) { view.requestKey(); requests.shift(); }
      await delay(Math.min(now - start > 1500 ? 100 : 25, deadline - now), undefined, { signal });
    }
    // A supplementary image must be tied to the very same foreground read.
    const observedSeq = view.drawn, target = this.claim.target;
    const [nodes, display, deviceTime] = await this.claim.run(() => Promise.all([
      options.nodes && performance.now() - start < 250 ? options.nodes : dumpTree(target, signal),
      primary(target, signal), this.claim.verify(signal),
    ]));
    // A control picture needs a quiet decoder. A requested moving picture is
    // evidence of one instant only and cannot grant an input capability.
    const settleUntil = performance.now() + 550;
    let exportStart: number, picture: Capture | null;
    while (true) {
      this.check();
      signal.throwIfAborted();
      const candidate = view.drawn;
      if (options.previous) invariant(candidate === observedSeq && view.latest === observedSeq,
        "UI_FRAME_STALE", "Picture changed while verifying foreground", { action_sent: false });
      if (latest || (candidate === view.latest && Date.now() - (view.metadata(candidate)?.at ?? Date.now()) >= 80)) {
        exportStart = performance.now();
        picture = await capture(view, signal);
        this.check();
        signal.throwIfAborted();
        invariant(picture?.image && picture.width && picture.height, "UI_FRAME_UNAVAILABLE", "Decoder did not export a frame",
          { action_sent: !!options.actionSent, phase: "export" });
        if (latest || view.latest === candidate) break;
        // A packet arrived during JPEG export. Only repeat observation, within
        // the original settle budget. Never bind a picture we did not settle.
      }
      invariant(performance.now() < settleUntil, "UI_FRAME_UNAVAILABLE", "No settled frame yet. Observe again without repeating input.",
        { action_sent: !!options.actionSent, phase: "settle", drawn: view.drawn, latest: view.latest },
        "Observe again only. For moving content use ui observe smart=frame frame_mode=latest (read-only). Never repeat the input.");
      await delay(15, undefined, { signal });
    }
    const { seq, width, height, image } = picture;
    const meta = view.metadata(seq);
    invariant(meta && (latest || seq === view.latest && seq === view.drawn) && freshFrame(seq, meta, minSeq, after) && deviceTime - meta.pts < 60_000 && meta.pts - deviceTime < 3000,
      "UI_FRAME_STALE", "The decoder did not confirm a current image from this device", { action_sent: !!options.actionSent });
    invariant(Math.abs(width * display.height - height * display.width) <= 4 * Math.max(display.width, display.height),
      "UI_FRAME_STALE", "Video dimensions do not match the current display", { action_sent: !!options.actionSent });
    const id = latest ? undefined : randomUUID();
    if (id) {
      const focused = focusedWindow(nodes), signature = treeSignature(nodes), previous = options.previous;
      const foreground = focused?.bundle && focused.window && (!input.bundle || input.bundle === focused.bundle)
        ? { bundle: focused.bundle, window: focused.window } : undefined;
      if (previous) {
        invariant(this.binding === previous && previous.epoch === epoch && seq === observedSeq && foreground &&
          foreground.bundle === previous.foreground?.bundle && foreground.window === previous.foreground.window &&
          width === previous.width && height === previous.height && JSON.stringify(display) === JSON.stringify(previous.display) &&
          previous.signature === signature && !permissionDecision(nodes),
          "UI_FRAME_STALE", "Page or controls changed. Inspect the foreground before observing again.", { action_sent: false });
      }
      this.binding = { id, seq, epoch, display, width, height, issued: Date.now(), signature, foreground };
    }
    const { tree, ...summary } = compactTree(nodes, { refs: input.refs ? issueRefs(target, nodes) : undefined,
      interactive: input.interactive ?? true, limit: input.limit ?? 48, bundle: input.bundle, depth: input.depth });
    const frame = { ...(id ? { frame_id: id, gesture: "ui act smart=frame with session_id and frame_id for one authorized gesture in image pixels" }
      : { read_only: true, mode: "latest" }), source: "hoscrcpy", seq, width, height, display, age_ms: Date.now() - meta.at,
      after_dispatch: options.actionSent ? meta.pts > after : undefined, association: "same_device_and_display", controls_matched: "not_pixel_verified",
      export_ms: Math.round(performance.now() - exportStart), image_bytes: Buffer.byteLength(image, "base64") };
    return { frame, elements: tree, nodes: nodes.length, ...summary, _image: { data: image, mime: "image/jpeg" } };
  }

  /** Return a new observation, never a substitute authorization for an old gesture. */
  async changedPicture(id: string, epoch: number, signal: AbortSignal, after: number, minSeq: number, step: BatchStep) {
    const previous = this.binding;
    if (!previous?.foreground || previous.id !== id || previous.epoch !== epoch ||
      Date.now() - previous.issued >= 60_000 || this.view.latest <= previous.seq ||
      !freshFrame(previous.seq, this.view.metadata(previous.seq), minSeq, after)) return;
    mapPoints(step, previous, previous.display);
    const budget = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    try {
      const { frame, _image } = await this.observe({}, epoch, budget,
        { after, minSeq: Math.max(previous.seq, minSeq), timeout: 650, previous });
      budget.throwIfAborted();
      return { frame, _image };
    } finally {
      if (this.binding === previous) this.binding = undefined;
    }
  }

  /** Only the control signature can survive handoff. Never pass the input handle. */
  viewerEvidence(epoch: number): ViewerPage | undefined {
    const b = this.binding;
    if (b && b.epoch === epoch && b.seq === this.view.drawn && b.seq === this.view.latest &&
        freshFrame(b.seq, this.view.metadata(b.seq), 0, 0)) return { seq: b.seq, signature: b.signature };
  }

  /** Establish named controls for the first tap only on the frame sampled at takeover. */
  async viewerBaseline(signal: AbortSignal, evidence?: ViewerPage): Promise<ViewerPage | undefined> {
    this.check();
    const seq = this.view.drawn;
    if (seq !== this.view.latest || !freshFrame(seq, this.view.metadata(seq), 0, 0)) return;
    if (evidence?.seq === seq) return evidence;
    const nodes = await dumpTree(this.claim.target, signal);
    this.check();
    if (seq === this.view.latest && seq === this.view.drawn && this.view.metadata(seq))
      return { seq, signature: treeSignature(nodes) };
  }

  /** A viewer already decoded this picture. Bind it without exporting another JPEG. */
  async bindViewer(seq: number, epoch: number, signal: AbortSignal, after: number, minSeq: number, step: BatchStep, previous?: ViewerPage) {
    this.check();
    // The viewer can draw before our private decoder. Wait only for this same frame, never a replacement.
    if (step.op === "type" || step.op === "key") {
      const until = performance.now() + 250;
      while (this.view.latest === seq && this.view.drawn < seq && performance.now() < until) {
        await delay(15, undefined, { signal });
        this.check();
      }
    }
    const size = this.view.dimensions, meta = this.view.metadata(seq);
    invariant(size && meta && this.view.latest === seq && this.view.drawn === seq && freshFrame(seq, meta, minSeq, after),
      "UI_FRAME_STALE", "Viewer picture changed or expired", { action_sent: false });
    const target = this.claim.target;
    const [nodes, display, now] = await this.claim.run(() => Promise.all([
      dumpTree(target, signal), primary(target, signal), this.claim.verify(signal),
    ]));
    this.check();
    invariant(freshFrame(seq, this.view.metadata(seq), minSeq, after) && now - meta.pts < 60_000 && meta.pts - now < 3000 &&
      Math.abs(size.width * display.height - size.height * display.width) <= 4 * Math.max(display.width, display.height),
      "UI_FRAME_STALE", "Viewer picture changed or expired", { action_sent: false });
    // A caret can blink during the tree read. Focus and named controls
    // are revalidated as controls. Only an unchanged frame authorizes pixels.
    if (step.op === "type" || step.op === "key") return { id: undefined, nodes, step };
    const button = viewerButton(mapPoints(step, size, display), nodes,
      previous?.seq === undefined || previous.seq === seq ? previous?.signature : undefined);
    if (button) return { id: undefined, nodes, step: button };
    invariant(this.view.latest === seq && this.view.drawn === seq, "UI_FRAME_STALE",
      "Viewer picture changed during gesture", { action_sent: false });
    const id = randomUUID();
    this.binding = { id, seq, epoch, display, ...size, issued: Date.now(), signature: treeSignature(nodes) };
    return { id, nodes, step };
  }

  /** The decoder may lose its reference while the transport verifies the phone. */
  async verifyInput(signal: AbortSignal, epoch: number, frameId?: string, viewerSeq?: number) {
    const time = await this.claim.verify(signal);
    if (frameId) this.requireFrame(frameId, epoch);
    else if (viewerSeq !== undefined) {
      this.check();
      invariant(freshFrame(viewerSeq, this.view.metadata(viewerSeq), 0, 0),
        "UI_FRAME_STALE", "Viewer picture expired before input", { action_sent: false });
    }
    return time;
  }

  requireFrame(id: string | undefined, epoch: number) {
    this.check();
    const binding = this.binding;
    let reason: string;
    if (!binding || binding.id !== id) reason = "invalid_id";
    else if (binding.epoch !== epoch) reason = "control_changed";
    else if (binding.seq !== this.view.latest || binding.seq !== this.view.drawn) reason = "picture_changed";
    else if (Date.now() - binding.issued >= 60_000 || !freshFrame(binding.seq, this.view.metadata(binding.seq), 0, 0)) reason = "expired";
    else return binding;
    const timing = binding && binding.id === id && binding.epoch === epoch ? {
      observed_seq: binding.seq, drawn_seq: this.view.drawn, latest_seq: this.view.latest,
      binding_age_ms: Math.max(0, Date.now() - binding.issued),
    } : undefined;
    throw new ToolError("UI_FRAME_STALE", "Image changed, expired or was already used. Observe again.",
      { action_sent: false, reason, ...timing }, "Use ui observe smart=frame in this session. Discard old coordinates. If the picture keeps changing, use ui find with the same session_id to verify a unique control or stop. Never guess an index.");
  }

  async validate(frame: Binding, nodes: UiNode[], signal: AbortSignal) {
    const display = await primary(this.claim.target, signal);
    this.requireFrame(frame.id, frame.epoch);
    invariant(JSON.stringify(display) === JSON.stringify(frame.display) && treeSignature(nodes) === frame.signature,
      "UI_FRAME_STALE", "Window, orientation or controls changed", { action_sent: false });
  }

  stats() { return { ready_ms: this.readyMs, ...this.view.stats, retained_bytes: this.view.queueBytes, viewers: this.view.viewers }; }

  async close() {
    this.closed = true;
    this.binding = undefined;
    await this.opened;
    const results = await Promise.allSettled([this.claim.run(() => this.source.close()), this.view.close()]);
    const errors = results.flatMap(r => r.status === "rejected" ? [errorResult(r.reason)] : []);
    if (errors.length) throw new ToolError("DEVICE_CLEANUP_FAILED", "Video cleanup incomplete", { errors });
  }
}
