import { randomUUID } from "node:crypto";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { withOperation } from "../core/operations.js";
import { pool } from "../core/sessions.js";
import { permissionDecision } from "./agreements.js";
import { liveDriver } from "./ui-agent.js";
import { controlId, DeviceClaim } from "./ui-control.js";
import { batchStepSchema, type BatchStep } from "./ui-input.js";
import { uiTasks, type UiTask, type TaskInput, type InputStage } from "./ui-task.js";
import { center, compactTree, consumeRef, dumpTree, invalidate, issueRefs, select, treeSignature, type Selector, type UiNode } from "./ui.js";
import { nextControls, runBatch } from "./uibatch.js";
import type { FrameRequest, LiveVideo } from "./ui-video.js";
import type { ViewControl } from "./mirror-view.js";

/** Evaluate the same control evidence whether a video session already exists or not. */
export async function observeControls(input: FrameRequest, signal: AbortSignal) {
  const { target, refs, limit, depth, interactive, bundle } = input;
  const nodes = await dumpTree(target, signal);
  const controls = nextControls(nodes);
  const blocked = permissionDecision(nodes);
  if (!blocked && (!controls.length || controls.some(c => c.needs_frame))) return;
  return { source: "controls", controls, ...(blocked && { consent_required: true }),
    ...compactTree(nodes, { refs: refs ? issueRefs(target, nodes) : undefined,
      limit: limit ?? 48, depth, interactive: interactive ?? true, bundle }) };
}

// The unfocused SceneBoard clock ticks even while a verified task is paused.
// Disregard only its numeric text for continuation. Frame IDs, gestures,
// controls, focus, layout and ordinary application clocks remain exact.
export function progressSignature(nodes: UiNode[]) {
  const bar = new Set<number>(), clock = new Set<number>();
  return treeSignature(nodes.map(n => {
    if (n.bundle !== "com.ohos.sceneboard" || n.focused !== false) return n;
    if (n.key === "StatusBarBridgeView" || n.parent !== null && bar.has(n.parent)) bar.add(n.i);
    else return n;
    const time = n.type === "Row" && /^\d{1,2},\s*:\s*,\s*\d{2}$/.test(n.text);
    if (time || n.parent !== null && clock.has(n.parent)) clock.add(n.i);
    else return n;
    return n.clickable === false && (time || n.type === "Text" && /^\d{1,2}$/.test(n.text))
      ? { ...n, text: n.text.replace(/\d/g, "#") } : n;
  }));
}

type Owner = "mcp" | "paused" | "switching" | "browser" | "user";
interface Progress {
  stage: InputStage;
  step: number;
  next: number;
  intent: string;
  signature?: string;
  flow?: string;
  expect?: { visible?: Selector; hidden?: Selector };
  before?: UiNode[];
  grantStage?: UiTask["grantStage"];
  resumed?: boolean;
}
interface SessionRequest {
  session_id?: string;
  target?: string;
  session_op?: "status" | "show" | "pause" | "takeover" | "release" | "resume" | "stop";
  interactive?: boolean;
  assert?: { visible?: Selector; hidden?: Selector };
}
type Observation = Awaited<ReturnType<LiveVideo["observe"]>>;
type SmartResult = { passed: boolean; effect_verified?: boolean; observation_error?: unknown; error?: { code: string } };
type RunInput = TaskInput & { assert?: Progress["expect"]; id?: string; variables?: Record<string, string>; project?: string };

const sessions = pool<UiSession>(4);
const valid = (condition: unknown, msg: string) => invariant(condition, "UI_CONTROL_CHANGED", msg, { action_sent: false });

class UiSession implements ViewControl {
  owner: Owner = "mcp";
  epoch = 1;
  private active?: { controller: AbortController; done: Promise<void>; task?: UiTask };
  private closing = false;
  private pending?: Progress;
  private browserBusy = false;
  private viewerPage?: string;
  private minSeq = 0;
  private actionSent = false;
  private reading = false;
  private driver?: ReturnType<typeof liveDriver>;
  private reconnects = 0;
  private releaseUncertain = false;
  private after = 0;
  private lastJob?: { id: string; image: Observation };
  video?: LiveVideo;
  keep = false;

  constructor(readonly id: string, readonly claim: DeviceClaim) {}

  state() { return { owner: this.owner, epoch: this.epoch, busy: this.browserBusy }; }
  status(inFlight = !!this.active) {
    const p = this.pending, running = inFlight && this.active?.task;
    return { session_id: this.id, ...this.state(), phase: this.closing ? "closing" : this.video?.failure ? "disconnected" :
      this.video?.view.stats.drawn ? "live" : this.video ? "starting" : "controls",
      in_flight: inFlight, ...(running && running.started && { executing: {
        step: running.index, stage: running.stage, completed: running.progress,
      } }), reconnects: this.reconnects, ...(this.releaseUncertain && { touch_release: "unconfirmed" }), ...(this.video && { video: this.video.stats() }),
      ...(p && { pending: { step: p.step, stage: p.stage, next: p.next, permission: p.grantStage, reconciled: !!p.resumed } }) };
  }

  private expire() {
    invalidate(this.claim.target);
    this.lastJob = undefined;
    this.viewerPage = undefined;
    if (this.video) this.video.binding = undefined;
  }

  private async use<T>(signal: AbortSignal, work: (controller: AbortController) => Promise<T>) {
    invariant(!this.closing && !this.active && this.owner !== "switching", "RESOURCE_BUSY", "Device control is changing or in use");
    signal.throwIfAborted();
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.active = { controller, done: promise };
    try { return await work(controller); }
    finally { this.active = undefined; resolve(); }
  }

  private reset(reason: string) {
    this.epoch++;
    this.active?.controller.abort(new ToolError("UI_CONTROL_CHANGED", reason));
    this.expire();
    this.video?.view.update();
  }

  async transfer(to: Owner) {
    invariant(!this.closing && this.owner !== "switching", "RESOURCE_BUSY", "Control transfer in progress");
    invariant(to !== "browser" || this.owner !== "user", "RESOURCE_BUSY", "Release phone control first");
    this.keep = true;
    this.owner = "switching";
    this.reset("Control transferred. Inspect progress before resuming.");
    const epoch = this.epoch;
    await this.active?.done;
    valid(epoch === this.epoch && !this.closing, "Control transfer superseded");
    if (this.releaseUncertain) {
      this.owner = "paused";
      this.video?.view.update();
      throw new ToolError("EFFECT_UNCERTAIN", "Touch release unconfirmed. Check the device before taking control.");
    }
    this.owner = to;
    if (to === "browser" && !this.driver) {
      // Starting UITest can itself cause a screen refresh. Finish the
      // handshake before the page accepts a pointer, never after binding it.
      this.browserBusy = true;
      try {
        const timeout = AbortSignal.timeout(16000);
        await this.use(timeout, async controller => {
          const signal = AbortSignal.any([timeout, controller.signal]);
          await this.claim.verify(signal);
          this.driver = liveDriver(this.claim.target);
          await this.claim.run(() => this.driver!.run(signal, async () => signal.throwIfAborted()));
        });
        valid(this.epoch === epoch, "Control transfer superseded");
      } catch (error) {
        if (this.epoch === epoch) this.owner = "paused";
        throw error;
      } finally { this.browserBusy = false; }
    }
    this.video?.view.update();
  }

  async resume(assertion: SessionRequest["assert"], signal: AbortSignal) {
    invariant(this.owner === "paused" && !this.active, "CONFLICT", "Release control before resuming");
    return this.use(signal, controller => this.reconcile(assertion, AbortSignal.any([signal, controller.signal])));
  }

  private async reconcile(assertion: SessionRequest["assert"], signal: AbortSignal) {
    invariant(!this.releaseUncertain, "EFFECT_UNCERTAIN", "Touch release unconfirmed. Reconcile the device first.");
    const epoch = this.epoch;
    const pending = this.pending;
    await this.claim.verify(signal);
    await this.closeDriver();
    const nodes = await this.claim.run(() => dumpTree(this.claim.target, signal));
    valid(this.owner === "paused" && epoch === this.epoch, "Control changed while verifying progress");
    invariant(!permissionDecision(nodes), "UI_PERMISSION_BLOCKED", "Resolve consent manually before resuming. No input sent.");
    const uncertain = pending && pending.stage !== "not_sent" && pending.stage !== "verified";
    const proof = uncertain && pending?.expect || assertion;
    if (uncertain || proof) {
      const selector = proof?.visible ?? proof?.hidden;
      const identifying = selector && (selector.text || selector.id || selector.key || selector.description || selector.xpath || selector.regex);
      const hits = selector ? select(nodes, selector) : [];
      const before = selector && pending?.before ? select(pending.before, selector) : undefined;
      const changed = !uncertain || before && (proof?.visible ? !before.length : before.some(hit => !hit.covered_by));
      invariant(identifying && changed && (proof?.visible ? hits.length === 1 && !hits[0]!.covered_by : !hits.length &&
        !!selector.bundle && nodes.some(n => n.bundle === selector.bundle && n.focused && !n.covered_by)),
        "EFFECT_UNCERTAIN", "A matching independent assertion is required before continuing. No input was repeated.");
    }
    if (pending) {
      invariant(uncertain || !pending.signature || pending.signature === progressSignature(nodes) || proof,
        "UI_STALE_REF", "The page changed. Verify the expected state before resuming.");
      if (uncertain) pending.next = Math.max(pending.next, pending.step + 1);
      pending.resumed = true;
      pending.signature = progressSignature(nodes);
    }
    signal.throwIfAborted();
    this.epoch++;
    this.expire();
    this.owner = "mcp";
    this.video?.view.update();
    return { ...this.status(false), inputs_replayed: 0 };
  }

  private async closeDriver() {
    if (!this.driver) return;
    await this.claim.run(() => this.driver!.close());
    this.driver = undefined;
  }

  private disconnected() {
    if (this.closing) return;
    if (this.reading && this.owner === "mcp") {
      this.epoch++;
      this.expire();
      return;
    }
    this.owner = "paused";
    this.reset("Video disconnected");
  }

  private async startVideo(signal: AbortSignal) {
    const { LiveVideo } = await import("./ui-video.js");
    this.after = Math.max(this.after, await this.claim.verify(signal));
    this.video = new LiveVideo(this.claim, this, () => this.disconnected());
    await this.claim.run(() => this.video!.open(signal));
    return this.video;
  }

  async controls(input: FrameRequest, signal: AbortSignal) {
    return this.use(signal, async controller => {
      const budget = AbortSignal.any([signal, controller.signal]);
      const result = await this.claim.run(() => observeControls(input, budget));
      budget.throwIfAborted();
      return result && { ...this.status(false), ...result };
    });
  }

  async observe(input: FrameRequest, signal: AbortSignal, job?: string) {
    valid(input.epoch === undefined || input.epoch === this.epoch, "Old observation request");
    return this.use(signal, async controller => {
      const budget = AbortSignal.any([signal, controller.signal]);
      const hadVideo = !!this.video;
      this.reading = true;
      try {
        for (let attempt = 0;; attempt++) {
          budget.throwIfAborted();
          if (this.video?.failure) {
            this.expire();
            await this.claim.verify(budget);
            await this.closeDriver();
            await this.video.close();
            this.video = undefined;
            this.minSeq = 0;
            this.reconnects++;
          }
          try {
            const video = this.video ?? await this.startVideo(budget);
            const result = await video.observe(input, this.epoch, budget, {
              timeout: job ? 67_000 : 2200, after: this.after, minSeq: this.minSeq, actionSent: this.actionSent,
            });
            budget.throwIfAborted();
            this.keep = true;
            this.lastJob = job ? { id: job, image: result } : undefined;
            return { ...this.status(false), ...result };
          } catch (e) {
            // Only a read may reconnect. Never re-enter perform() or replay a command.
            const code = (this.video?.failure as { code?: string })?.code;
            if (!job || attempt || !code || !["UI_VIDEO_LOST", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(code)) throw e;
          }
        }
      } catch (error) {
        if (!hadVideo && !this.actionSent && !this.pending && this.owner === "mcp") this.keep = false;
        throw error;
      } finally {
        this.reading = false;
      }
    });
  }

  jobImage(job: string) {
    invariant(this.lastJob?.id === job && this.video, "UI_FRAME_STALE", "Observation expired, session closed or owned by another process");
    this.video.requireFrame(this.lastJob.image.frame.frame_id, this.epoch);
    return this.lastJob.image;
  }

  async perform<T extends SmartResult>(input: RunInput, steps: BatchStep[], signal: AbortSignal,
    work: (steps: BatchStep[]) => Promise<T>, browser?: () => boolean, observed?: UiNode[]) {
    const target = this.claim.target, owner = browser ? "browser" : "mcp";
    invariant(this.owner === owner && !this.closing, "RESOURCE_BUSY", "Task does not own control", this.status());
    invariant(!this.releaseUncertain && !this.video?.failure, "UI_CONTROL_CHANGED", "Verify device and video before issuing input");
    const intent = sha256(JSON.stringify([steps, input.assert, input.id, input.variables, input.project, input.ref, input.manual_setup]));
    const pending = this.pending;
    if (!browser && pending) {
      invariant(pending.resumed && pending.intent === intent, "CONFLICT",
        "Resume only the same verified plan, or stop this session before starting a new task", this.status());
    }
    return this.use(signal, async controller => {
      const epoch = this.epoch, scoped = AbortSignal.any([controller.signal, signal]);
      const check = () => {
        scoped.throwIfAborted();
        valid(!this.closing && this.epoch === epoch && this.owner === owner && (!browser || browser()), "Control expired");
      };
      check();
      const resumeAt = browser ? 0 : pending?.next ?? 0;
      const frame = input.frame_id && !resumeAt ? this.video?.requireFrame(input.frame_id, epoch) : undefined;
      const coords = steps.slice(resumeAt).filter(step => step.x !== undefined || step.y !== undefined || step.x2 !== undefined || step.y2 !== undefined);
      invariant(!coords.length && (!input.frame_id || resumeAt) || frame && steps.length === 1 && (browser || coords.length === 1),
        "UI_FRAME_REQUIRED", "Use one image-relative gesture with its current session_id and frame_id; observe smart=frame first", { action_sent: false });
      if (frame) {
        const { mapPoints } = await import("./ui-video.js");
        steps = [mapPoints(steps[0]!, frame, frame.display)];
      }
      // Explicit post-action pictures need the stream listening *before* the
      // transition. A stationary display may otherwise wait for a minute tick.
      // Resolve selectors and check consent only after this setup, never across it.
      const startBeforeInput = !this.video && input.smart === "frame" && !input.ref &&
        (input.id || steps.slice(resumeAt).some(s => s.op !== "wait"));
      if (startBeforeInput) {
        try { await this.startVideo(scoped); }
        catch (e) {
          const error = errorResult(e);
          throw new ToolError(error.code, error.message, { ...error.details, action_sent: false }, error.hint);
        }
        check();
      }
      const video = this.video;
      const referenced = input.ref && !resumeAt ? await this.claim.run(() => consumeRef(target, input.ref!, scoped)) : undefined;
      if (referenced) steps = [{ ...steps[0]!, ...center(referenced.node) }];
      let prior = video?.view.latest ?? 0;
      const current: UiTask = {
        input, target, check, signal: scoped, stage: "not_sent", index: resumeAt, progress: resumeAt,
        readOnly: steps.slice(resumeAt).every(s => s.op === "wait"),
        referenced: referenced?.nodes ?? (frame ? observed : undefined), resumeAt, resumeHash: browser ? undefined : pending?.flow, grantStage: browser ? undefined : pending?.grantStage,
        verifyDevice: async inline => {
          // A shell command verifies the device in the same request. With video,
          // also take a device-clock fence to reject delayed pre-action packets.
          if (inline && !video) return 0;
          const time = await this.claim.verify(scoped);
          if (frame && current.dispatchTime === undefined) video!.requireFrame(frame.id, epoch);
          // Decoder packets may arrive while the driver is starting or a
          // selector is waiting. Fence at the last actual send, not at entry.
          prior = video?.view.latest ?? 0;
          return time;
        },
        checkFrame: async nodes => {
          if (frame) await video!.validate(frame, nodes, scoped);
          if (browser && !frame) {
            invariant(observed && nodes.some(n => n.focused && n.window && n.bundle && !n.covered_by) &&
              treeSignature(observed) === treeSignature(nodes), "UI_FRAME_STALE",
            "Viewer focus or controls changed before input", { action_sent: false });
          }
          if (!browser && pending?.signature && current.dispatchTime === undefined)
            invariant(pending.signature === progressSignature(nodes), "UI_STALE_REF", "Page changed after reconciliation");
        },
      };
      this.active!.task = current;
      const receipt = () => ({ stage: current.stage, completed: current.progress, step: current.index,
        permission: current.grantStage, command_started_at: current.commandStartedAt });
      const pause = () => {
        this.keep = true;
        // A timeout or lost RPC during a gesture cannot be treated as a finger-up receipt.
        if (current.touchInFlight && current.stage === "sent_unconfirmed") this.releaseUncertain = true;
        if (!browser) {
          // An incompatible flow must not replace the previous hash or cursor.
          if (pending && current.dispatchTime === undefined && current.progress === resumeAt) {
            pending.resumed = false;
          } else this.pending = { stage: current.stage, step: current.index, next: current.progress,
            intent, flow: current.flowHash, before: current.before, grantStage: current.grantStage,
            signature: current.nodes && progressSignature(current.nodes),
            expect: current.expect ?? (current.index === steps.length - 1 ? input.assert : undefined) };
        }
        if (this.owner === owner) this.owner = "paused";
        this.video?.view.update();
      };
      let result: T;
      try {
        const perform = () => uiTasks.run(current, () => work(steps));
        if (video && !input.ref && steps.some(step => step.op !== "wait")) this.driver ??= liveDriver(target);
        result = await this.claim.run(() => this.driver ? this.driver.run(scoped, perform) : perform());
        if (!browser && result.passed) this.pending = undefined;
        if (!result.passed && (current.progress || current.dispatchTime !== undefined || pending)) pause();
      } catch (e) {
        if (current.dispatchTime !== undefined || current.progress || pending) pause();
        if (e instanceof ToolError && (e.code === "UI_DEVICE_CHANGED" || e.code === "DEVICE_UNAVAILABLE")) {
          this.owner = "paused";
          this.reset("Original connection lost");
        }
        if (this.keep) {
          const cause = errorResult(e);
          throw new ToolError(cause.code, cause.message, { ...cause.details, ...this.status(), progress: receipt() }, cause.hint);
        }
        throw e;
      } finally {
        if (current.dispatchTime !== undefined) {
          this.actionSent = true;
          this.after = current.dispatchTime;
          this.minSeq = prior;
          this.expire();
        }
      }
      if (browser && result.passed && current.nodes && !scoped.aborted) this.viewerPage = treeSignature(current.nodes);
      const controls = current.nodes && nextControls(current.nodes);
      const evidence = { progress: receipt(), ...(controls && { controls }) };
      const wantFrame = result.passed && (input.smart === "frame" ||
        input.smart === "auto" && !result.effect_verified && controls &&
        (controls.some(c => c.needs_frame) || !controls.length && current.nodes?.some(n => n.focused && n.window && !n.covered_by)));
      if (!wantFrame || browser || scoped.aborted) return { ...result, ...evidence, ...(this.keep && this.status(false)) };
      this.keep = true;
      if (!video || input.id || startBeforeInput) return { ...result, ...evidence, ...this.status(false), prepare_frame: true };
      try {
        const observation = await video.observe({}, epoch, scoped, { timeout: 1700, nodes: current.nodes,
          after: this.after, minSeq: this.minSeq, actionSent: this.actionSent });
        check();
        return { ...result, ...evidence, ...this.status(false), frame: observation.frame, _image: observation._image };
      } catch (e) {
        return { ...result, ...evidence, ...this.status(false), observation_error: errorResult(e),
          hint: "Inspect progress. Request only a new observation, never repeat the input." };
      }
    });
  }

  async handle(event: string, seq: number, step: unknown, active: () => boolean) {
    return sessions.use(this.id, undefined, async () => {
      valid(active(), "Viewer expired");
      if (event === "stop") return sessions.close(this.id);
      if (event === "release" || event === "pause") {
        valid(this.owner === (event === "release" ? "browser" : "mcp"), "Only the current controller can release or pause");
        return this.transfer("paused");
      }
      if (event === "takeover") return this.transfer("browser");
      invariant(event === "act" && this.owner === "browser" && !this.browserBusy && this.video,
        "RESOURCE_BUSY", "Browser input unavailable");
      const parsed = batchStepSchema.safeParse(step);
      invariant(parsed.success && ["click", "long_click", "swipe", "drag", "key", "type"].includes(parsed.data.op)
        && !parsed.data.selector && !parsed.data.to && !parsed.data.keys && (parsed.data.op !== "key" || parsed.data.key === "back")
        && (parsed.data.duration_ms ?? 0) <= 5000, "INVALID_INPUT", "Invalid browser gesture");
      const video = this.video, target = this.claim.target;
      this.browserBusy = true;
      this.video.view.update();
      try {
        const signal = AbortSignal.timeout(18000);
        await withOperation("browser", { target, session_id: this.id, action: parsed.data.op }, signal, async () => {
          valid(active() && this.owner === "browser", "Page expired");
          invariant(video.view.latest === seq, "UI_FRAME_STALE", "Viewer picture changed", { action_sent: false });
          const frame = await video.bindViewer(seq, this.epoch, signal, this.after, this.minSeq, parsed.data, this.viewerPage);
          valid(active(), "Page changed during gesture");
          const result = await this.perform({ smart: "auto", frame_id: frame.id,
            manual_setup: true }, [frame.step], signal, steps => runBatch(target, steps, { manualSetup: true }, signal), active, frame.nodes);
          if (!result.passed) throw new ToolError(result.error?.code ?? "UI_ACTION_FAILED", "Browser input failed",
            { action_sent: result.progress.command_started_at !== undefined });
        });
      } finally { this.browserBusy = false; }
    });
  }

  lost() {
    if (this.owner === "browser" || this.owner === "switching") {
      this.owner = "paused";
      this.reset("Browser closed");
    }
  }

  async close() {
    this.closing = true;
    this.reset("Session closed");
    await this.active?.done;
    const errors = [];
    const releases = await Promise.allSettled([this.closeDriver(), this.video?.close()]);
    for (const release of releases) if (release.status === "rejected") errors.push(errorResult(release.reason));
    // Keep both ownership proofs until every capture resource has been released.
    if (!errors.length) try { await this.claim.close(); } catch (e) { errors.push(errorResult(e)); }
    if (errors.length) throw new ToolError("DEVICE_CLEANUP_FAILED", "Session cleanup incomplete", { session_id: this.id, errors });
  }
}

async function useSession<T>(target: string, session: string | undefined, signal: AbortSignal, work: (s: UiSession) => Promise<T>) {
  const id = session ?? randomUUID();
  // Register first. If the phone disappears during ownership setup, stop
  // can still retry cleanup through the returned session ID after reconnect.
  const create = async () => new UiSession(id, new DeviceClaim(target, id));
  return sessions.use(id, session ? undefined : create, async s => {
    invariant(s.claim.target === target, "CONFLICT", "Session belongs to a different connection");
    let failure: unknown, result: T | undefined;
    try {
      if (!session) await s.claim.open(signal);
      return result = await work(s);
    }
    catch (e) { failure = e; throw e; }
    finally {
      if (!s.keep) try { await sessions.close(id); }
      catch (cleanup) {
        throw new ToolError("DEVICE_CLEANUP_FAILED", "Smart task cleanup incomplete", { session_id: id,
          ...(failure ? { original: errorResult(failure) } : { completed: !!result }), cleanup: errorResult(cleanup) });
      }
    }
  });
}

export async function smartRun<T extends SmartResult>(target: string, input: RunInput, steps: BatchStep[],
  signal: AbortSignal, work: (steps: BatchStep[]) => Promise<T>) {
  return useSession(target, input.session_id, signal, s => s.perform(input, steps, signal, work));
}

export async function observeLive(input: FrameRequest, signal: AbortSignal, job?: string) {
  return useSession(input.target, input.session_id, signal, s => s.observe(input, signal, job));
}

/** A slow read must run only after the outer operation has released the
 * device. Reconnecting cannot re-enter an input path or revive an old epoch. */
export async function observeSession(input: FrameRequest & { session_id: string }, signal: AbortSignal, queued: boolean, auto: boolean) {
  return sessions.use(input.session_id, undefined, async s => {
    invariant(s.claim.target === input.target, "CONFLICT", "Session belongs to a different connection");
    if (auto) {
      const controls = await s.controls(input, signal);
      if (controls) return controls;
    }
    const state = s.status();
    const queue = () => ({ session_id: s.id, epoch: s.epoch, prepare_frame: true as const });
    if (queued || state.phase === "disconnected" || state.phase === "controls") return queue();
    if (state.phase === "closing") throw new ToolError("RESOURCE_BUSY", "Control session is closing");
    try { return await s.observe(input, signal); }
    catch (e) {
      const code = (e as { code?: string }).code;
      if (code === "UI_FRAME_UNAVAILABLE" || s.video?.failure && code === "UI_VIDEO_LOST") return queue();
      throw e;
    }
  });
}

export async function presentJobFrame(id: string, job: string) {
  return sessions.use(id, undefined, async s => s.jobImage(job));
}

export async function controlSession(input: SessionRequest, signal: AbortSignal) {
  const id = input.session_id ?? (input.session_op === "status" && input.target && controlId(input.target));
  invariant(id, "INVALID_INPUT", "session_id required");
  return sessions.use(id, undefined, async s => {
    invariant(!input.target || s.claim.target === input.target, "CONFLICT", "Session belongs to a different connection");
    switch (input.session_op) {
      case "stop": {
        await sessions.close(id);
        const { touch_release } = s.status(false);
        return { session_id: id, stopped: true, ...(touch_release && { touch_release,
          hint: "Session closed. Check the physical device for a held touch before sending another input." }) };
      }
      case "resume": return s.resume(input.assert, signal);
      case "show": {
        invariant(s.video && !s.video.failure, "UI_FRAME_REQUIRED", "Use observe smart=frame first");
        invariant(!input.interactive || !s.video.view.interactive, "RESOURCE_BUSY", "An interactive viewer is already open");
        return { ...s.status(), url: s.video.view.ticket(input.interactive ? "interactive" : "viewer"),
          access: input.interactive ? "takeover_available" : "view_only", expires_in_ms: 60000, opened_by_server: false };
      }
      case "release":
      case "pause": await s.transfer("paused"); break;
      case "takeover": await s.transfer("user"); break;
    }
    return s.status();
  });
}
