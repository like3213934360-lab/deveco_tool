import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "../core/config.js";
import { invariant, ToolError } from "../core/errors.js";
import { permissionDecision, type TaskGrant } from "./agreements.js";
import type { Action, UiNode } from "./ui.js";
import { focusedWindow, foregroundLayers } from "./ui-visibility.js";

export type InputStage = "not_sent" | "sent_unconfirmed" | "acknowledged" | "verified";
export interface TaskInput {
  session_id?: string;
  frame_id?: string;
  ref?: string;
  smart?: "auto" | "frame";
  manual_setup?: boolean;
  grant?: TaskGrant;
}
export interface UiTask {
  target: string;
  input: TaskInput;
  check(): void;
  verifyDevice(inline: boolean): Promise<number>;
  checkFrame(nodes: UiNode[]): Promise<void>;
  signal: AbortSignal;
  started?: boolean;
  touchInFlight?: boolean;
  index: number;
  resumeAt: number;
  stage: InputStage;
  grantStage?: "sent_unconfirmed" | "acknowledged";
  readOnly?: boolean;
  recordedPoints?: boolean;
  referenced?: UiNode[];
  nodes?: UiNode[];
  expect?: { visible?: import("./ui.js").Selector; hidden?: import("./ui.js").Selector };
  before?: UiNode[];
  dispatchTime?: number;
  commandStartedAt?: number;
  flowHash?: string;
  flowOrigin?: boolean[];
  recordedBundle?: string;
  flowBundle?: string;
  resumeHash?: string;
  progress: number;
}

export const uiTasks = new AsyncLocalStorage<UiTask>();
export const task = () => uiTasks.getStore();

export function nextStep(index: number) {
  const t = task();
  if (!t) return;
  t.started = true;
  t.index = index;
  t.before = undefined;
  t.touchInFlight = false;
  t.recordedBundle = undefined;
  t.expect = undefined;
  t.stage = "not_sent";
  t.check();
}

export function completedStep(nodes: UiNode[] | undefined, verified = false) {
  const t = task();
  if (!t) return;
  if (verified) t.stage = "verified";
  else if (t.stage === "sent_unconfirmed") t.stage = "acknowledged";
  t.progress = t.index + 1;
  t.nodes = nodes;
}

export function checkPrompt(nodes: UiNode[]) {
  const t = task();
  if (!t) return;
  t.check();
  t.nodes = nodes;
  const mayGrant = !t.readOnly && !t.input.ref && !t.input.frame_id && !t.recordedPoints && !t.input.manual_setup &&
    !t.grantStage && config().auto_accept_ui_agreements;
  const decision = permissionDecision(nodes, mayGrant ? t.input.grant : undefined);
  if (!decision) return;
  if (decision.allowed) return decision.node;
  throw new ToolError("UI_PERMISSION_BLOCKED", "Permission or consent requires explicit task authorization",
    { reason: decision.reason, action_sent: false, window: decision.window }, "Inspect the prompt. Confirm app, permission and scope with the user.");
}

/** Guard at the actual dispatch point, including secondary focus/clear/paste operations. */
export async function sending(target: string, inline = false, permission?: () => Promise<void>) {
  const t = task();
  if (!t) return;
  invariant(t.target === target, "CONFLICT", "UI task belongs to another device");
  t.check();
  const deviceTime = await t.verifyDevice(inline);
  t.check();
  if (permission) {
    // Permission prompts are independent effects. Authorizing the prompt must
    // never advance the task step that follows it.
    await permission();
    t.check();
    t.grantStage = "sent_unconfirmed";
  } else {
    t.stage = "sent_unconfirmed";
  }
  t.dispatchTime = deviceTime;
  t.commandStartedAt = Date.now();
}

export function preflightPoints(nodes: UiNode[], action: Action,
  gesture?: { anchor?: UiNode; points: { x: number; y: number }[] }) {
  const t = task();
  if (!t) return;
  t.check();
  const prompt = permissionDecision(nodes);
  invariant(!prompt, "UI_PERMISSION_BLOCKED", "Never issue raw input through a consent prompt", { action_sent: false });
  const focused = focusedWindow(nodes);
  if (t.flowBundle) invariant(focused?.bundle === t.flowBundle, "UI_OCCLUDED",
    "Flow input requires the expected foreground app", { action_sent: false });
  if (t.recordedBundle) {
    invariant(focused?.bundle === t.recordedBundle && !nodes.some(n => n.visible !== false && !n.covered_by &&
      /^(?:Dialog|AlertDialog|Popup|Menu|SheetPage|CustomDialog)$/.test(n.type)), "UI_OCCLUDED",
      "Recorded input requires the original foreground app without an overlay", { action_sent: false });
  }
  if (action.action === "type" || action.action === "clear_text" && action.x === undefined) {
    invariant(nodes.filter(n => n.focused && !n.covered_by && n.visible !== false && /^(TextInput|TextArea|Search)$/.test(n.type)).length === 1,
      "UI_NOT_ACTIONABLE", "Smart text input needs one focused editor", { action_sent: false });
  }
  if (gesture) invariant(focused?.bundle && gesture.anchor?.window === focused.window && gesture.anchor.bundle === focused.bundle,
    "UI_OCCLUDED", "Multi-touch requires the original foreground window", { action_sent: false });
  const points = gesture?.points ?? ("x" in action && action.x !== undefined && action.y !== undefined
    ? [{ x: action.x, y: action.y }, ...("x2" in action ? [{ x: action.x2, y: action.y2 }] : [])] : []);
  if (!points.length) return;
  if ((t.input.frame_id || gesture) && nodes.some(n => n.window === focused?.window && n.visible !== false &&
    /^(?:Dialog|AlertDialog|Popup|Menu|SheetPage|CustomDialog)$/.test(n.type))) {
    throw new ToolError("UI_OCCLUDED", gesture ? "Inspect the modal before using multi-touch" :
      "Choose a control inside the modal instead of an image coordinate", { action_sent: false });
  }
  const layers = foregroundLayers(nodes);
  for (const { x, y } of points) {
    const contains = (n: UiNode) => n.rect && n.rect.x1 <= x && x < n.rect.x2 && n.rect.y1 <= y && y < n.rect.y2;
    const cover = layers.find(n => n.window !== focused?.window && contains(n));
    invariant(!cover && focused && nodes.some(n => n.window === focused.window && n.visible !== false && !n.covered_by && contains(n)),
      "UI_OCCLUDED", "Target outside the exposed foreground window", { action_sent: false, window: cover?.window });
  }
}
