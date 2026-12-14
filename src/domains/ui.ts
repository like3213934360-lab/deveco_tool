import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { captureDeviceFile } from "./device-resources.js";
import { screenshot } from "./ui-media.js";
import { withAgent, withGestureAgent, type AgentCall } from "./ui-agent.js";
import { setImmediate as yieldToLoop, setTimeout as delay } from "node:timers/promises";
import { saveArtifact } from "../core/artifacts.js";
import { config, assetRoot } from "../core/config.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { clip } from "../core/files.js";
import { deviceScreen, shell } from "./device.js";

import type { Selector } from "./selectors.js";
export type { Selector } from "./selectors.js";
import { queryNodes } from "./ui-query.js";
import { automaticResult } from "./agreements.js";
export { automaticActions, automaticResult, type AutomaticAction, type AutomaticResult } from "./agreements.js";

/* --------------------------------- tree --------------------------------- */

interface Rect { x1: number; y1: number; x2: number; y2: number }
export interface UiNode {
  attributes?: Readonly<Record<string, unknown>>;
  i: number;
  parent: number | null;
  depth: number;
  id: string | null;
  type: string;
  key: string | null;
  text: string;
  rect: Rect | null;
  clickable: boolean | null;
  enabled: boolean | null;
  visible: boolean | null;
  checked: boolean | null;
  selected: boolean | null;
  focused: boolean | null;
  description?: string;
  scrollable?: boolean | null;
  long_clickable?: boolean | null;
  checkable?: boolean | null;
  bundle: string | null;
  window: string | null;
  page: string | null;
}
function parseRect(value: unknown): Rect | null {
  if (typeof value !== "string") return null;
  const n = value.match(/-?\d+(?:\.\d+)?/g)?.map(Number);
  if (!n || n.length < 4) return null;
  return { x1: Math.min(n[0]!, n[2]!), y1: Math.min(n[1]!, n[3]!), x2: Math.max(n[0]!, n[2]!), y2: Math.max(n[1]!, n[3]!) };
}
const flag = (v: unknown) => (v === true || v === "true" ? true : v === false || v === "false" ? false : null);
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

/** Flatten a uitest dumpLayout JSON tree iteratively (no recursion limits). */
export function flatten(raw: unknown): UiNode[] {
  const nodes: UiNode[] = [];
  const stack: { value: unknown; parent: number | null; depth: number; bundle: string | null; window: string | null }[] =
    [{ value: raw, parent: null, depth: 0, bundle: null, window: null }];
  while (stack.length) {
    const cur = stack.pop()!;
    if (Array.isArray(cur.value)) {
      for (let i = cur.value.length - 1; i >= 0; i--) stack.push({ ...cur, value: cur.value[i] });
      continue;
    }
    invariant(cur.value && typeof cur.value === "object", "UI_DUMP_FAILED", "Invalid layout node");
    const node = cur.value as Record<string, unknown>;
    invariant(node.attributes && typeof node.attributes === "object" && !Array.isArray(node.attributes) &&
      !("$children" in node) && (node.children === undefined || Array.isArray(node.children)),
      "UI_DUMP_FAILED", "Layout nodes require attributes and a valid child list");
    const attrs = node.attributes as Record<string, unknown>;
    const type = String(attrs.type ?? "");
    const bundle = str(attrs.bundleName) ?? cur.bundle;
    const window = str(attrs.hostWindowId ?? attrs.windowId) ?? cur.window;
    const text = [attrs.text, attrs.content, attrs.label, attrs.accessibilityText, attrs.description]
      .find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const index = nodes.length;
    nodes.push({
      attributes: attrs,
      i: index, parent: cur.parent, depth: cur.depth,
      id: str(attrs.id), type, key: str(attrs.key), text: text ?? "",
      rect: parseRect(attrs.bounds),
      clickable: flag(attrs.clickable), enabled: flag(attrs.enabled), visible: flag(attrs.visible),
      checked: flag(attrs.checked), selected: flag(attrs.selected),
      focused: flag(attrs.focused), bundle, window, page: str(attrs.pagePath),
      description: str(attrs.description ?? attrs.accessibilityText) ?? undefined,
      scrollable: flag(attrs.scrollable), long_clickable: flag(attrs.longClickable), checkable: flag(attrs.checkable),
    });
    invariant(nodes.length <= 100000, "UI_TREE_TOO_LARGE", "UI tree exceeds 100000 nodes");
    const children = node.children;
    if (Array.isArray(children))
      for (let i = children.length - 1; i >= 0; i--)
        stack.push({ value: children[i], parent: index, depth: cur.depth + 1, bundle, window });
  }
  invariant(nodes.length > 0, "UI_DUMP_FAILED", "Empty layout");
  return nodes;
}

export function select(nodes: UiNode[], s: Selector): UiNode[] {
  const text = s.text?.toLowerCase();
  const type = s.type?.toLowerCase();
  const mode = s.text_match ?? "contains";
  const scope = s.within ? new Set(subtree(nodes, s.within).map((n) => n.i)) : undefined;
  const candidates = queryNodes(nodes, s);
  const description = s.description?.toLowerCase();
  const matches = (n: UiNode) =>
    (!scope || scope.has(n.i)) &&
    (text === undefined || (mode === "exact" ? n.text.toLowerCase() === text : mode === "prefix" ? n.text.toLowerCase().startsWith(text) : mode === "suffix" ? n.text.toLowerCase().endsWith(text) : n.text.toLowerCase().includes(text))) &&
    (description === undefined || n.description?.toLowerCase().includes(description)) &&
    (s.focused === undefined || n.focused === s.focused) &&
    (s.scrollable === undefined || n.scrollable === s.scrollable) &&
    (s.long_clickable === undefined || n.long_clickable === s.long_clickable) &&
    (s.checkable === undefined || n.checkable === s.checkable) &&
    (s.key === undefined || n.key === s.key) &&
    (type === undefined || n.type.toLowerCase() === type) &&
    (s.id === undefined || n.id === s.id) &&
    (s.bundle === undefined || n.bundle === s.bundle) &&
    (s.clickable === undefined || n.clickable === s.clickable) &&
    (s.checked === undefined || n.checked === s.checked) &&
    (s.selected === undefined || n.selected === s.selected) &&
    (s.enabled === undefined || n.enabled === s.enabled) &&
    n.visible !== false && !!n.rect && n.rect.x2 > n.rect.x1 && n.rect.y2 > n.rect.y1;
  if (s.index === undefined) return candidates.filter(matches);
  const fromEnd = s.index < 0;
  let remaining = fromEnd ? -s.index - 1 : s.index;
  const atIndex = (n: UiNode) => matches(n) && remaining-- === 0;
  const hit = fromEnd ? candidates.findLast(atIndex) : candidates.find(atIndex);
  return hit ? [hit] : [];
}

export function center(node: UiNode) {
  invariant(node.rect, "UI_NO_BOUNDS", "Node has no bounds");
  return { x: Math.round((node.rect.x1 + node.rect.x2) / 2), y: Math.round((node.rect.y1 + node.rect.y2) / 2) };
}

/** Nodes whose component id/key equals `id`, each with its whole subtree (upstream `layout --id`). */
export function subtree(nodes: UiNode[], id: string | number) {
  const matches = (n: UiNode) => typeof id === "number" ? n.i === id : n.id === id || n.key === id;
  const first = nodes.findIndex(matches);
  if (first < 0) return [];
  const result = [nodes[first]!];
  const keep = new Set([nodes[first]!.i]);
  // flatten emits every parent before its children, including after window or bundle filtering.
  for (let i = first + 1; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (!matches(n) && (n.parent === null || !keep.has(n.parent))) continue;
    keep.add(n.i);
    result.push(n);
  }
  return result;
}

// Only keep the digest and the indexes actually displayed to this caller. Never cache a tap point.
interface RefSnapshot { id: string; expires: number; digest: string; shown: Set<number> }
const snapshots = new Map<string, RefSnapshot>();
const REF_TTL = 60_000;
function digest(nodes: UiNode[]) {
  const hash = crypto.createHash("sha256");
  // Flatten normalizes identity, ordering, text, bounds, focus and state across HDC versions.
  for (const { attributes: a, ...node } of nodes) {
    hash.update(JSON.stringify([node, a?.hitTestBehavior, a?.opacity, a?.displayId, a?.zIndex, a?.clip]));
  }
  return hash.digest("hex");
}
export function issueRefs(target: string, nodes: UiNode[]): RefSnapshot {
  const snapshot = { id: crypto.randomBytes(6).toString("base64url"), expires: Date.now() + REF_TTL, digest: digest(nodes), shown: new Set<number>() };
  snapshots.delete(target);
  if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value!);
  snapshots.set(target, snapshot);
  return snapshot;
}
function usable(n: UiNode) {
  const r = n.rect;
  return n.enabled !== false && n.visible !== false && r && r.x2 > r.x1 && r.y2 > r.y1 && r.x1 + r.x2 >= 0 && r.y1 + r.y2 >= 0;
}

/** Re-check after the asynchronous read, then consume synchronously so two concurrent callers cannot both tap. */
export async function consumeRef(target: string, ref: string, signal: AbortSignal) {
  const snapshot = snapshots.get(target), match = /^@([\w-]{8})\.(0|[1-9]\d{0,4})$/.exec(ref);
  const index = Number(match?.[2]);
  const hint = "Call ui tree refs=true again and choose a current reference.";
  invariant(snapshot && snapshot.id === match?.[1] && snapshot.shown.has(index) && Date.now() < snapshot.expires,
    "UI_STALE_REF", "Unknown, expired or already consumed UI reference", undefined, hint);
  const nodes = await dumpTree(target, signal);
  const node = nodes[index];
  invariant(snapshots.get(target) === snapshot && Date.now() < snapshot.expires && node?.i === index && usable(node),
    "UI_STALE_REF", "Screen or target changed since the snapshot. No action sent.", undefined, hint);
  snapshots.delete(target);
  return { nodes, node };
}

interface TreeOptions { interactive?: boolean; limit?: number; bundle?: string; depth?: number; refs?: RefSnapshot }

/** Compact tree and filter accounting share one pass; depth always refers to the original tree. */
export function compactTree(nodes: UiNode[], options: TreeOptions = {}) {
  const limit = options.limit ?? 300;
  const lines: string[] = [];
  const filtered = { bundle: 0, depth: 0, geometry: 0, interactive: 0, detail: 0, limit: 0 };
  for (const n of nodes) {
    if (options.bundle && n.bundle !== options.bundle) { filtered.bundle++; continue; }
    // devecocli semantics: 0 = unlimited, 1 = root only, 2 = root + children (node depth is 0-based).
    if (options.depth && n.depth >= options.depth) { filtered.depth++; continue; }
    if (!n.rect || n.visible === false) { filtered.geometry++; continue; }
    const interesting = n.text || n.key || n.clickable || /Button|Input|TextArea|Toggle|Checkbox|Radio|Slider|Search|Select|Tab/i.test(n.type);
    if (options.interactive && !interesting) { filtered.interactive++; continue; }
    if (!interesting && !options.interactive && n.depth > 3 && !n.text) { filtered.detail++; continue; }
    if (lines.length >= limit) { filtered.limit++; continue; }
    const r = n.rect;
    const attrs = [
      n.key ? `key=${n.key}` : "",
      n.text ? `"${n.text.slice(0, 60)}"` : "",
      n.clickable ? "clickable" : "",
      n.checked ? "checked" : "",
      n.selected ? "selected" : "",
      n.enabled === false ? "disabled" : "",
      n.focused ? "focused" : "",
    ].filter(Boolean).join(" ");
    if (options.refs) {
      const ref = usable(n) ? `@${options.refs.id}.${n.i}` : "-";
      if (ref !== "-") options.refs.shown.add(n.i);
      lines.push(`${ref} ${n.type} ${attrs}`.trimEnd().replace(/[\r\n]/g, " "));
    } else lines.push(`${"  ".repeat(Math.min(n.depth, 12))}#${n.i} ${n.type} [${r.x1},${r.y1},${r.x2},${r.y2}] ${attrs}`.trimEnd());
  }
  const shown = lines.length;
  if (filtered.limit) lines.push(`… ${filtered.limit} more matching nodes; filter with ui find`);
  const hint = shown || !nodes.length ? undefined : [
    "No nodes remain after filtering.",
    filtered.interactive ? "Use interactive=false to include unlabelled containers." : "",
    filtered.depth ? "Increase depth or use depth=0; depth=1 includes roots only." : "",
    filtered.bundle ? "Check the requested bundle against the current window." : "",
    filtered.geometry ? "Nodes without bounds or marked invisible are excluded." : "",
  ].filter(Boolean).join(" ");
  return { tree: lines.join("\n"), ...(options.refs ? { snapshot: options.refs.id, ref_ttl_ms: REF_TTL, single_use: true } : {}), shown_nodes: shown, filtered_nodes: filtered, truncated: filtered.limit > 0, ...(hint ? { hint } : {}) };
}

/** Text-only rendering for flow/session records; uses the same filters as ui tree. */
export function compact(nodes: UiNode[], options: TreeOptions = {}) {
  return compactTree(nodes, options).tree;
}

/* -------------------------------- windows -------------------------------- */

export interface WindowInfo { id: number; name: string; pid: number; display: number; type: number; focused: boolean; bounds?: number[]; visible: boolean }

/** Parse the `hidumper -s WindowManagerService -a -a` window table. */
export function parseWindows(raw: string): WindowInfo[] {
  const lines = raw.split("\n");
  const header = lines.findIndex((l) => l.trimStart().startsWith("WindowName"));
  const focus = Number(/^[ \t]*Focus window:[ \t]*(-?\d+)[ \t]*\r?$/m.exec(raw)?.[1]);
  const displayFocus = new Map([...raw.matchAll(/^\s*DisplayId:\s*(\d+)\s+WindowId:\s*(-?\d+)\s*$/gm)]
    .map(([, display, id]) => [Number(display), Number(id)]));
  invariant(header >= 0 && (Number.isInteger(focus) || displayFocus.size), "DEVICE_OUTPUT_INVALID", "Incomplete window inventory");
  const out: WindowInfo[] = [];
  let visible = true;
  for (const line of lines.slice(header + 1)) {
    const t = line.trim();
    if (/^-{5,}$/.test(t)) { visible = false; continue; } // below the separator: hidden windows
    if (/^(Focus window|All Focus|Total window|DisplayId:)/.test(t)) break;
    if (t.startsWith("WindowName")) { visible = true; continue; }
    if (!t || /^(?:-+)?ScreenGroup/.test(t)) continue;
    const tok = t.split(/\s+/);
    invariant(tok.length >= 5, "DEVICE_OUTPUT_INVALID", "Incomplete WindowManager row");
    const [name, display, pid, id, type] = [tok[0]!, Number(tok[1]), Number(tok[2]), Number(tok[3]), Number(tok[4])];
    invariant([display, pid, id, type].every(Number.isSafeInteger), "DEVICE_OUTPUT_INVALID", "Invalid WindowManager row");
    const rect = /\[\s*(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(t);
    out.push({ id, name, pid, display, type, focused: id === (displayFocus.get(display) ?? focus), visible, ...(rect ? { bounds: rect.slice(1, 5).map(Number) } : {}) });
  }
  return out;
}

export async function listWindows(target: string, all = false, signal?: AbortSignal, timeoutMs = 15000) {
  const dump = await shell(target, ["hidumper", "-s", "WindowManagerService", "-a", "-a"], signal, timeoutMs);
  invariant(dump.code === 0 && !dump.truncated && !dump.stderr.trim(), "DEVICE_OUTPUT_INVALID", "Window table unavailable or truncated");
  const windows = parseWindows(dump.stdout);
  // Type 1 = application main window (upstream convention); system windows are 2000+.
  return all ? windows : windows.filter((w) => w.type < 2000 || w.focused);
}

/** Inspect the launched process's focused window with the same geometry rules as DevEco CLI. */
export async function launchOverlap(target: string, pid: number, bundle: string, table: string, signal: AbortSignal) {
  const windows = parseWindows(table).filter(w => w.pid === pid && w.focused && w.visible);
  if (windows.length !== 1) return { status: "inconclusive", reason: "no unique focused window for the launched process" };
  const win = windows[0]!;
  const nodes = await dumpTree(target, signal, { window: win.id, display: win.display });
  const own = nodes.filter(n => n.window === String(win.id) && n.bundle === bundle);
  if (!own.length || own.length > 512 || own.some(n => n.depth > 64))
    return { status: "inconclusive", reason: "window identity missing or layout exceeds analysis budget", nodes: own.length };
  type Tree = { attributes: UiNode["attributes"]; children: Tree[] };
  const roots: Tree[] = [], byId = new Map<number, Tree>();
  for (const n of own) {
    const item: Tree = { attributes: n.attributes, children: [] };
    (byId.get(n.parent ?? -1)?.children ?? roots).push(item);
    byId.set(n.i, item);
  }
  const { analyzeOverlap } = await import(pathToFileURL(path.join(assetRoot, "resources/vendor/smoke-overlap.mjs")).href);
  const analysis: { noBounds: boolean; hits: { confidence: number }[] } = analyzeOverlap(roots.length === 1 ? roots[0] : { children: roots });
  if (analysis.noBounds) return { status: "inconclusive", reason: "window has no geometry" };
  // Geometry alone cannot establish who receives a tap. Retain the ranked evidence even on a pass.
  const warnings = analysis.hits.filter(hit => hit.confidence < 1).length;
  return { status: analysis.hits.some(hit => hit.confidence >= 1) ? "failed" : "passed", window: win.id, display: win.display, hits: analysis.hits,
    ...(warnings ? { warnings, hint: "Possible occlusion. Verify the intended control with ui act and an explicit ui assert before treating it as blocked." } : {}) };
}

/** One bounded query after an absent match, never on each poll or a successful visible match. */
async function missingUiContext(target: string, scope: { window?: number; bundle?: string; display?: number }, signal?: AbortSignal) {
  const windows = await listWindows(target, true, signal, 3000), visible = windows.filter((w) => w.visible);
  const requested = windows.find((w) => w.id === scope.window);
  const selectedDisplay = scope.display ?? requested?.display;
  const focused = visible.find((w) => w.focused && (selectedDisplay === undefined || w.display === selectedDisplay));
  // OpenHarmony wm_common.h WindowType: KEYGUARD=2110, DESKTOP=2001. Names vary by host.
  const display = selectedDisplay ?? focused?.display;
  const keyguard = visible.find((w) => w.type === 2110 && (display === undefined || w.display === display));
  const status = keyguard ? "lockscreen_visible" : focused?.type === 2001 ? "desktop"
    : focused ? focused.type < 2000 ? "application" : "system_window" : "no_focused_window";
  return { ui_context: { status, source: "WindowManagerService", focused_window: focused ?? null,
    visible_app_windows: visible.filter((w) => w.type < 2000).length,
    ...(keyguard ? { lockscreen_window: keyguard.id } : {}),
    ...(scope.window !== undefined ? { requested_window_visible: visible.some((w) => w.id === scope.window) } : {}),
  }, hint: keyguard ? "The lock screen is visible. Unlock the device before checking app controls; a passcode cannot be unlocked remotely."
    : focused?.type === 2001 ? "The desktop is focused. For app controls, launch/select the intended app; desktop selectors remain valid."
    : "No selector match in the queried tree. Check the window/bundle scope with ui observe; absence alone does not verify the app state." };
}

/* ------------------------------- snapshots ------------------------------- */

export async function dumpTree(target: string, signal?: AbortSignal, scope: { window?: number; bundle?: string; display?: number; all_windows?: boolean } = {}): Promise<UiNode[]> {
  signal?.throwIfAborted();
  if (scope.all_windows) {
    // Every window on every display (upstream --all-windows): one unmerged dump per display.
    invariant(scope.window === undefined && scope.display === undefined, "INVALID_INPUT", "all_windows excludes window and display");
    const displays = [...new Set((await listWindows(target, true, signal)).map((w) => w.display))];
    const all: UiNode[] = [];
    invariant(displays.length, "EVIDENCE_MISSING", "No displays were identified for the all-windows layout");
    for (const d of displays) {
      const part = await dumpRaw(target, ["-i", "-d", String(d)], signal);
      all.push(...part.map((n) => ({ ...n, i: n.i + all.length, parent: n.parent === null ? null : n.parent + all.length })));
    }
    return all;
  }
  const scoped = scope.window !== undefined || scope.bundle !== undefined || scope.display !== undefined;
  const extra: string[] = [];
  if (scope.window !== undefined) extra.push("-w", String(scope.window));
  else if (scope.bundle !== undefined) {
    invariant(/^[\w][\w.]*$/.test(scope.bundle), "INVALID_INPUT", "Invalid bundle name");
    extra.push("-b", scope.bundle);
  }
  if (scope.display !== undefined) extra.push("-d", String(scope.display));
  const nodes = await dumpRaw(target, extra, signal);
  if (scope.window !== undefined && scope.bundle) {
    const owned = nodes.filter((n) => n.bundle === scope.bundle);
    invariant(owned.length, "EVIDENCE_MISSING", "The requested window does not contain a tree from the selected bundle");
    return owned;
  }
  if (!scoped) {
    const pending = snapshots.get(target);
    if (pending && (Date.now() >= pending.expires || pending.digest !== digest(nodes))) snapshots.delete(target);
  }
  return nodes;
}

function decodeLayout(json: string) {
  try { return flatten(JSON.parse(json)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new ToolError("UI_DUMP_FAILED", "Invalid layout JSON");
    throw error;
  }
}

async function dumpRaw(target: string, extra: string[], signal?: AbortSignal, input?: { command: string; confirmed: boolean }): Promise<UiNode[]> {
  const remote = `/data/local/tmp/deveco-layout-${crypto.randomBytes(4).toString("hex")}.json`;
  invariant(extra.every(arg => /^[\w.-]+$/.test(arg)), "INVALID_INPUT", "Invalid dump scope");
  const create = 'uitest dumpLayout -p "$p" ' + extra.join(" ") + ' >/dev/null';
  const raw = await captureDeviceFile(target, { kind: "LAYOUT", remote, create, input }, signal);
  return decodeLayout(raw.toString("utf8"));
}

export function invalidate(target: string) {
  snapshots.delete(target);
}

/* -------------------------------- actions -------------------------------- */

export type Action = { window?: number; display?: number } & (
  | { action: "click" | "double_click"; x: number; y: number }
  | { action: "long_click"; x: number; y: number; durationMs?: number }
  | { action: "swipe" | "drag" | "fling"; x: number; y: number; x2: number; y2: number; speed?: number; to?: Selector }
  | { action: "scroll"; direction: "up" | "down" | "left" | "right"; speed?: number; selector?: Selector }
  | { action: "scroll_start" | "scroll_end" | "scroll_find"; selector: Selector; to?: Selector; direction?: "up" | "down" | "left" | "right"; speed?: number; scrollOffset?: number; timeoutMs?: number }
  | { action: "key"; key: string }
  | { action: "input"; x: number; y: number; text: string; append?: boolean; selector?: Selector }
  | { action: "clear_text"; x?: number; y?: number; selector?: Selector }
  | { action: "type"; text: string }
  | { action: "keys"; keys: string[] }
  | { action: "mouse_click" | "mouse_double_click" | "mouse_long_click"; x: number; y: number; button?: "left" | "right" | "middle"; keys?: string[] }
  | { action: "mouse_move"; x: number; y: number }
  | { action: "mouse_scroll"; x: number; y: number; direction: "up" | "down"; ticks?: number; keys?: string[] }
  | { action: "mouse_drag"; x: number; y: number; x2: number; y2: number; speed?: number }
  | { action: "pinch" | "rotate"; x?: number; y?: number; selector?: Selector; scale?: number; degrees?: number; radius?: number; speed?: number });

export const windowActions = new Set(["click", "double_click", "long_click", "input", "type", "clear_text", "swipe", "drag", "fling", "scroll", "pinch", "rotate"]);

const keyAliases: Record<string, string> = { back: "Back", home: "Home", power: "Power", enter: "2054", delete: "2055", backspace: "2055", tab: "2049", menu: "2067", volume_up: "16", volume_down: "17" };
export function singleKey(key: string) {
  const code = keyAliases[key.toLowerCase()] ?? key;
  return typeof code === "string" && /^(Back|Home|Power|\d{1,5})$/.test(code) ? code : undefined;
}

/** Keys usable in chords (OpenHarmony KeyCode values). */
const chordKeys: Record<string, number> = {
  ctrl: 2072, ctrl_left: 2072, ctrl_right: 2073, shift: 2047, shift_left: 2047, shift_right: 2048, alt: 2045, alt_left: 2045, alt_right: 2046,
  meta: 2076, win: 2076, enter: 2054, tab: 2049, space: 2050, esc: 2070, escape: 2070, delete: 2055, backspace: 2055, forward_delete: 2071,
  up: 2012, down: 2013, left: 2014, right: 2015, home: 2081, end: 2082, page_up: 2068, page_down: 2069,
  ...Object.fromEntries("abcdefghijklmnopqrstuvwxyz".split("").map((c, i) => [c, 2017 + i])),
  ...Object.fromEntries("0123456789".split("").map((c, i) => [c, 2000 + i])),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, 2090 + i])),
};
export function chordCodes(keys: string[]): number[] {
  invariant(keys.length >= 1 && keys.length <= 3, "INVALID_INPUT", "keys: 1 to 3 keys, e.g. [\"ctrl\", \"c\"]");
  return keys.map((k) => {
    const code = /^\d{1,5}$/.test(k) ? Number(k) : chordKeys[k.toLowerCase()];
    invariant(typeof code === "number", "INVALID_INPUT", `Unknown key ${k}`, { keys: Object.keys(chordKeys).slice(0, 40) });
    return code;
  });
}

/**
 * hdc joins shell arguments with spaces, so text is shipped base64-encoded and decoded on the device
 * (same approach as deveco-cli): spaces, quotes, `$` and newlines arrive intact.
 */
export function deviceText(text: string) {
  return `"$(printf '%s' '${Buffer.from(text, "utf8").toString("base64")}' | base64 -d)"`;
}

function uiInput(a: Action): string[] {
  switch (a.action) {
    case "click": return ["click", String(a.x), String(a.y)];
    case "double_click": return ["doubleClick", String(a.x), String(a.y)];
    case "long_click": return ["longClick", String(a.x), String(a.y)];
    case "swipe": return ["swipe", String(a.x), String(a.y), String(a.x2), String(a.y2), String(a.speed ?? 600)];
    case "drag": return ["drag", String(a.x), String(a.y), String(a.x2), String(a.y2), String(a.speed ?? 600)];
    case "fling": return ["fling", String(a.x), String(a.y), String(a.x2), String(a.y2), String(a.speed ?? 600)];
    case "scroll": return ["dircFling", String({ left: 0, right: 1, up: 2, down: 3 }[a.direction]), String(a.speed ?? 600)];
    case "key": {
      const key = singleKey(a.key);
      invariant(key, "INVALID_INPUT", `Unknown key ${a.key}`, { aliases: Object.keys(keyAliases) });
      return ["keyEvent", key];
    }
    case "type": return ["text", deviceText(a.text)];
    case "input": return ["inputText", String(a.x), String(a.y), deviceText(a.text)];
    case "keys": return ["keyEvent", ...chordCodes(a.keys).map(String)];
    default: throw new ToolError("INVALID_INPUT", `${a.action} is not a uiInput action`);
  }
}

/** Mouse actions go through the uitest agent (Driver.mouse*), as uiInput has no mouse commands. */
function mouseRequest(a: Extract<Action, { action: `mouse_${string}` }>): { api: string; args: unknown[] } {
  const point = (x: number, y: number) => ({ x, y });
  const mods = (a as { keys?: string[] }).keys ? chordCodes((a as { keys: string[] }).keys) : [];
  invariant(mods.length <= 2, "INVALID_INPUT", "Mouse actions take at most 2 modifier keys");
  switch (a.action) {
    case "mouse_click": case "mouse_double_click": case "mouse_long_click": {
      const api = { mouse_click: "Driver.mouseClick", mouse_double_click: "Driver.mouseDoubleClick", mouse_long_click: "Driver.mouseLongClick" }[a.action];
      return { api, args: [point(a.x, a.y), { left: 0, right: 1, middle: 2 }[a.button ?? "left"], ...mods] };
    }
    case "mouse_move": return { api: "Driver.mouseMoveTo", args: [point(a.x, a.y)] };
    case "mouse_scroll": return { api: "Driver.mouseScroll", args: [point(a.x, a.y), a.direction === "down", a.ticks ?? 3, mods[0] ?? 0, mods[1] ?? 0, 20] };
    case "mouse_drag": return { api: "Driver.mouseDrag", args: [point(a.x, a.y), point(a.x2, a.y2), a.speed ?? 600] };
  }
}

function requireInput(result: Awaited<ReturnType<typeof shell>>) {
  invariant(result.code === 0 && !result.truncated && !result.stderr && result.stdout.trim() === "No Error",
    "UI_ACTION_FAILED", "Missing uiInput success receipt", { outcome: "unknown", output: clip(result.stdout || result.stderr, 300) },
    "Inspect the UI before repeating this action");
}

export async function visibleWindow(target: string, id: number, display?: number, signal?: AbortSignal) {
  const windows = await listWindows(target, true, signal);
  const match = windows.find(w => w.id === id);
  invariant(match?.visible, "UI_NOT_FOUND", `Window ${id} is unavailable`);
  invariant(display === undefined || match.display === display, "CONFLICT", "The window belongs to another display", { window: id, display: match.display });
  return match;
}

export async function diagnoseScreen(target: string, bundle: string, scope: { window?: number; display?: number }, signal: AbortSignal) {
  invariant(/^[A-Za-z0-9_.]+$/.test(bundle), "INVALID_INPUT", "diagnose requires a bundle name");
  const { hilog, pidOf } = await import("./device.js");
  const captureSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
  const [windows, pid] = await Promise.all([listWindows(target, true, captureSignal), pidOf(target, bundle, captureSignal)]);
  const owned = windows.filter(w => w.visible && w.pid === pid && (scope.display === undefined || scope.display === w.display));
  const matches = scope.window === undefined ? owned : owned.filter(w => w.id === scope.window);
  const focused = matches.filter(w => w.focused);
  const window = matches.length === 1 ? matches[0] : focused.length === 1 ? focused[0] : undefined;
  invariant(window, matches.length ? "UI_AMBIGUOUS" : "UI_NOT_FOUND", "Select a visible window of the requested bundle", { windows: matches.map(w => w.id) });
  const { appControl } = await import("./device-controls.js");
  const layoutScope = { window: window.id, display: window.display };
  const capture = async (name: string, read: () => Promise<string>) => {
    const started_at = new Date().toISOString();
    try { return { name, started_at, artifact_id: await read(), completed_at: new Date().toISOString() }; }
    catch (error) { return { name, started_at, error: errorResult(error), completed_at: new Date().toISOString() }; }
  };
  const json = async (data: unknown) => (await saveArtifact(JSON.stringify(data), "application/json")).artifact_id;
  const captures = await Promise.all([
    capture("screenshot", async () => (await screenshot(target, { display: window.display, format: "png", artifactOnly: true }, captureSignal)).artifact_id),
    capture("layout", async () => json(await dumpTree(target, captureSignal, layoutScope))),
    capture("windows", () => json(windows)),
    capture("installed_bundle", async () => json(await appControl(target, { operation: "info", bundle }, captureSignal))),
    capture("app_log", async () => json(await hilog(target, { bundle, lines: 200 }, captureSignal))),
  ]);
  signal.throwIfAborted();
  const result = { target, bundle, ...layoutScope, captures, status: captures.every(c => c.artifact_id) ? "complete" : "partial" };
  return { ...result, manifest_artifact: await json(result) };
}

async function requireActionWindow(target: string, id: number, signal?: AbortSignal, options: { allowUnfocused?: boolean; display?: number } = {}) {
  const match = await visibleWindow(target, id, options.display, signal);
  invariant(match.bounds && match.bounds[2]! > 0 && match.bounds[3]! > 0, "EVIDENCE_MISSING", `Window ${id} has no input bounds`);
  invariant(match.focused || options.allowUnfocused, "CONFLICT", `Window ${id} must have focus before sending keyboard input`);
  return { display: match.display, bounds: match.bounds, focused: match.focused };
}

/** The merged, filtered UiTest tree reports the exposed bounds and owning window on a display. */
function checkExposedGesture(nodes: UiNode[], window: number, points: number[][]) {
  invariant(points.length, "CONFLICT", "Input to an unfocused window needs an exposed point");
  const id = String(window), visible = nodes.filter(n => n.window && n.visible !== false && n.rect && n.rect.x2 > n.rect.x1 && n.rect.y2 > n.rect.y1);
  const inside = (p: number[], r: Rect) => p[0]! >= r.x1 && p[0]! < r.x2 && p[1]! >= r.y1 && p[1]! < r.y2;
  const xs = points.map(p => p[0]!), ys = points.map(p => p[1]!);
  const blocked = visible.some(n => n.window !== id && n.attributes?.hitTestBehavior !== "HitTestMode.None" &&
    n.rect!.x1 <= Math.max(...xs) && n.rect!.x2 > Math.min(...xs) && n.rect!.y1 <= Math.max(...ys) && n.rect!.y2 > Math.min(...ys));
  invariant(!blocked && points.every(p => visible.some(n => n.window === id && inside(p, n.rect!))),
    "CONFLICT", "UiTest cannot confirm the gesture is exposed in the requested window", { window });
}

async function timedLongClick(target: string, x: number, y: number, duration: number, signal?: AbortSignal) {
  invariant(Number.isSafeInteger(x) && Number.isSafeInteger(y), "INVALID_INPUT", "Long press coordinates must be integers");
  signal?.throwIfAborted();
  const dir = `/data/local/tmp/deveco-press-${crypto.randomBytes(12).toString("hex")}`;
  const marker = `${dir}/pid`;
  // read_stat uses shell built-ins: some device images have no awk. Strip the PID and parenthesized comm before taking field 22.
  const readStat = `read_stat() {
  IFS= read -r stat_line < "/proc/$1/stat" || return 1
  set -- \${stat_line##*) }
  printf '%s\\n' "\${20}"
}`;
  // Keep the sleep in a shell we own. The uinput binary can run with privileges the HDC shell cannot signal.
  const command = `${readStat}
stamp=$(read_stat "$$") && [ -n "$stamp" ] && printf '%s %s\\n' "$$" "$stamp" > ${marker} || exit 1
sleeper=''
trap 'if [ -n "$sleeper" ]; then kill "$sleeper" 2>/dev/null; fi; exit 1' TERM
uinput -T -d ${x} ${y} || exit 1
sleep ${(duration / 1000).toFixed(3)} &
sleeper=$!
wait "$sleeper" && uinput -T -u ${x} ${y}`;
  let active = false;
  let preserveReceipt = false;
  try {
    const setup = await shell(target, [`mkdir ${dir} && printf 'ready\\n'`], signal, 5000);
    invariant(setup.code === 0 && setup.stdout.trim() === "ready", "UI_ACTION_FAILED", "Could not reserve the remote press process");
    active = true;
    const result = await shell(target, [command], signal, duration + 6000);
    const lines = result.stdout.split(/\r?\n/), down = lines.indexOf(`touch down ${x} ${y}`), up = lines.indexOf(`touch up ${x} ${y}`);
    active = down >= 0 && up < down;
    invariant(result.code === 0 && down >= 0 && up > down && result.elapsedMs >= duration,
      "UI_ACTION_FAILED", "Timed long press was rejected or ended early", { output: clip(result.stdout + result.stderr, 300) });
  } catch (error) {
    if (active) {
      try {
        // A cancelled HDC client can leave the sleep running. Stop its owner before sending UP.
        const stop = `${readStat}
if ! rmdir ${dir} 2>/dev/null && [ -d ${dir} ]; then
  read pid stamp < ${marker} || exit 1
  case "$pid$stamp" in ''|*[!0-9]*) exit 1;; esac
  [ "$pid" -gt 1 ] && [ -n "$stamp" ] || exit 1
  if [ "$(read_stat "$pid" 2>/dev/null)" = "$stamp" ]; then
    kill "$pid" || exit 1
  fi
fi
uinput -T -u ${x} ${y}`;
        const release = await shell(target, [stop], undefined, 4000);
        invariant(release.code === 0 && release.stdout.split(/\r?\n/).includes(`touch up ${x} ${y}`),
          "UI_ACTION_FAILED", "Could not stop the remote press and confirm touch release", { output: clip(release.stdout + release.stderr, 250) });
      } catch (cleanup) {
        preserveReceipt = true;
        throw new ToolError("EFFECT_UNCERTAIN", "Interrupted press could still be active", { path: dir, cause: errorResult(error), cleanup: errorResult(cleanup) });
      }
    }
    throw error;
  } finally {
    if (!preserveReceipt) {
      const cleaned = await shell(target, [`rm -rf ${dir} && printf 'removed\\n'`], undefined, 4000);
      invariant(cleaned.code === 0 && cleaned.stdout.trim() === "removed", "DEVICE_CLEANUP_FAILED", "Could not remove the remote press receipt", { path: dir });
    }
  }
}

/** Shared by actions, batches and flows; observation alone stays read-only. */
export async function acceptAgreements(target: string, signal?: AbortSignal, initial?: UiNode[], settleMs = 0, display?: number) {
  const { auto_accept_ui_agreements: agreements, auto_complete_ui_onboarding: onboarding } = config();
  if (!agreements && !onboarding) return { nodes: initial, accepted: [] as { text: string; kind: string }[] };
  const { resolveAgreements } = await import("./agreements.js");
  // The first post-input read is part of the settling period, even over a slow transport.
  const started = performance.now();
  if (!initial && settleMs) await delay(Math.min(250, settleMs), undefined, { signal });
  const nodes = initial ?? await dumpTree(target, signal, { display });
  return resolveAgreements(nodes, {
    settleMs: Math.max(0, settleMs - (performance.now() - started)), agreements, onboarding,
    read: async () => { await delay(500, undefined, { signal }); invalidate(target); return dumpTree(target, signal, { display }); },
    click: async (node) => {
      const point = center(node);
      const r = await shell(target, ["uitest", "uiInput", "click", String(point.x), String(point.y), ...(display === undefined ? [] : [String(display)])], signal, 15000);
      requireInput(r);
      invalidate(target);
    },
  }, signal);
}

export function scrollGesture(rect: Rect, direction: "up" | "down" | "left" | "right", speed?: number): Action {
  const w = rect.x2 - rect.x1, h = rect.y2 - rect.y1;
  invariant(w >= 10 && h >= 10, "UI_NO_BOUNDS", "Scroll target is too small for a bounded gesture");
  const horizontal = direction === "left" || direction === "right", reverse = direction === "down" || direction === "right";
  const start = reverse ? .2 : .8, end = reverse ? .8 : .2;
  return { action: "swipe", x: Math.round(rect.x1 + w * (horizontal ? start : .5)), y: Math.round(rect.y1 + h * (horizontal ? .5 : start)),
    x2: Math.round(rect.x1 + w * (horizontal ? end : .5)), y2: Math.round(rect.y1 + h * (horizontal ? .5 : end)), speed };
}

async function clearFocusedText(target: string, display: number | undefined, signal?: AbortSignal) {
  const [ctrl, keyA, backspace] = chordCodes(["ctrl", "a", "backspace"]);
  if (display) return withAgent(target, signal, async (call, driver) => {
    await call("Driver.triggerCombineKeys", driver, [ctrl, keyA, 0, display]);
    await call("Driver.triggerKey", driver, [backspace, display]);
  });

  // Keep Ctrl+A and Backspace in one keyboard invocation, including the selection delay.
  const command = `uinput -K -d ${ctrl} -d ${keyA} -u ${keyA} -u ${ctrl} -i 250 -d ${backspace} -u ${backspace}`;
  const result = await shell(target, [command], signal, 15000);
  const expected = [keyA, ctrl, backspace].map(code => `you raised the key ${code}`).join("\n");
  invariant(result.code === 0 && !result.truncated && !result.stderr && result.stdout.trim().replaceAll("\r\n", "\n") === expected,
    "UI_ACTION_FAILED", "Text selection and deletion were not confirmed",
    { outcome: "unknown", output: clip(result.stdout || result.stderr, 300) }, "Check the focused field before retrying");
}

// The root and ancestor containers can be focused too. Only reuse an unambiguous
// text field from the same observation that supplied the requested point.
function sameFocusedEditor(nodes: UiNode[] | undefined, field: Extract<Action, { action: "input" | "clear_text" }>) {
  if (!nodes || !field.selector) return false;
  const editors = nodes.filter(n => n.focused && (n.type === "TextInput" || n.type === "TextArea"));
  const node = editors[0];
  if (editors.length !== 1 || !node?.rect || node.visible === false || node.enabled === false) return false;
  const hits = select(nodes, field.selector);
  const point = center(node);
  return hits.length === 1 && hits[0] === node && point.x === field.x && point.y === field.y;
}

/** One caller-owned, same-action observation. Never serialize the raw tree in a tool result. */
export interface ActionObservation { window?: number; display?: number; nodes?: UiNode[] }

export async function act(target: string, a: Action, signal?: AbortSignal, exactSnapshot = false, observation?: ActionObservation, untilVisible?: Selector) {
  const prepared = observation?.nodes;
  if (observation) delete observation.nodes;
  invariant(a.window === undefined || windowActions.has(a.action), "INVALID_INPUT", `${a.action} cannot be scoped to a window`);
  invariant(a.display === undefined || a.window !== undefined, "INVALID_INPUT", "A display-scoped action requires a window");
  const scoped = a.window;
  const gesture = a.action === "pinch" || a.action === "rotate";
  invariant(!gesture || scoped === undefined || "selector" in a && a.selector, "INVALID_INPUT", "Window-scoped pinch and rotate require a selector");
  const inputWindow = scoped === undefined ? undefined : await requireActionWindow(target, scoped, signal,
    { allowUnfocused: gesture || ("x" in a && a.x !== undefined), display: a.display });
  const displayScope = inputWindow ? inputWindow.display : undefined;
  invariant(!inputWindow?.display || a.action !== "long_click" || a.durationMs === undefined, "CAPABILITY_UNAVAILABLE",
    "Custom press duration is unavailable on a secondary display; omit duration_ms to use its default");
  // Only the current caller can supply a display it already checked. Refs authorize one exact interaction.
  const consent = exactSnapshot || prepared ? { nodes: prepared, accepted: [] as { text: string; kind: string }[] }
    : await acceptAgreements(target, signal, undefined, 0, displayScope);
  const initial = scoped === undefined ? consent.nodes : undefined;
  const scroll = a.action === "scroll" && a.selector ? a : undefined;
  let before: string | undefined;
  if (scroll) {
    const nodes = initial ?? await dumpTree(target, signal, { window: scoped, display: displayScope }), matches = select(nodes, scroll.selector!);
    invariant(matches.length === 1, matches.length ? "UI_AMBIGUOUS" : "UI_NOT_FOUND", "Scroll requires exactly one visible target", { selector: scroll.selector, matches: matches.length });
    const node = matches[0]!;
    before = treeSignature(subtree(nodes, node.i));
    a = { ...scrollGesture(node.rect!, scroll.direction, scroll.speed), window: scoped, display: displayScope };
  }
  if (scoped !== undefined && inputWindow && !gesture) {
    const [left, top, width, height] = inputWindow.bounds;
    const points = "x" in a && a.x !== undefined ? [[a.x, a.y!]] : [];
    if ("x2" in a) points.push([a.x2, a.y2]);
    invariant(points.every(([x, y]) => x! >= left! && x! < left! + width! && y! >= top! && y! < top! + height!),
      "UI_NO_BOUNDS", `Gesture points must be inside window ${scoped}`, { bounds: inputWindow.bounds });
    if (!inputWindow.focused) checkExposedGesture(await dumpTree(target, signal, { display: inputWindow.display }), scoped, points);
  }
  const completed = async (result: { performed: string; method?: string }, command?: string) => {
    const input = command ? { command, confirmed: false } : undefined;
    try {
      invalidate(target);
      // UiTest waits for idle on dump. Count that read towards the setup window.
      const start = performance.now();
      const next = input ? await dumpRaw(target, [], signal, input) : undefined;
      // A newly visible explicit goal ends speculative polling. Still process prompts on that
      // frame and evaluate the caller's actual wait/assert on the resulting observation.
      const arrived = initial && next && untilVisible && !untilVisible.xpath && !untilVisible.regex
        && select(next, untilVisible).length && !select(initial, untilVisible).length;
      const settle = arrived ? 0 : a.action === "mouse_move" ? 250 : 1000;
      const settled = exactSnapshot ? undefined : await acceptAgreements(target, signal, next,
        Math.max(0, settle - (performance.now() - start)), displayScope);
      if (settled) consent.accepted.push(...settled.accepted);
      // Automatic setup observes a whole display. A window-specific result needs its own dump.
      let nodes = scoped === undefined ? settled?.nodes : undefined;
      let motion;
      if (scroll) {
        nodes ??= await dumpTree(target, signal, { window: scoped, display: displayScope });
        const matches = select(nodes, scroll.selector!), node = matches.length === 1 ? matches[0] : undefined;
        motion = { selector: scroll.selector, status: !node ? "target_unresolved" : treeSignature(subtree(nodes, node.i)) !== before ? "changed" : "unchanged",
          scope: "selected-subtree", note: "Visible subtree change is evidence of motion, not proof of business correctness" };
      }
      signal?.throwIfAborted();
      if (nodes && observation && !exactSnapshot && scoped === observation.window && displayScope === observation.display) observation.nodes = nodes;
      return { ...result, ...(scroll ? { performed: "scroll", method: "bounded-swipe", motion } : {}), ...automaticResult(consent.accepted) };
    } catch (error) {
      if (input && !input.confirmed) throw error;
      throw new ToolError("UI_OBSERVATION_FAILED", "Action completed but its subsequent UI observation failed", {
        action_completed: true, performed: scroll ? "scroll" : result.performed, ...automaticResult(consent.accepted), observation_error: errorResult(error),
      }, "Inspect the UI before repeating this action");
    }
  };
  invalidate(target);
  if (a.action === "clear_text" || a.action === "input" && (!a.append || inputWindow)) {
    const clear = a.action === "clear_text" || !a.append;
    invariant((a.x === undefined) === (a.y === undefined), "INVALID_INPUT", "Clearing needs both x,y or neither");
    if (a.x !== undefined && !(clear && sameFocusedEditor(initial, a))) {
      const focus = ["uitest", "uiInput", "click", String(a.x), String(a.y), ...(inputWindow ? [String(inputWindow.display)] : [])];
      requireInput(await shell(target, focus, signal, 15000));
      const setup = await acceptAgreements(target, signal, undefined, 1000, displayScope);
      consent.accepted.push(...setup.accepted);
      if (scoped !== undefined) await requireActionWindow(target, scoped, signal, { display: displayScope });
      if (setup.accepted.length) {
        const nodes = scoped === undefined ? setup.nodes : await dumpTree(target, signal, { window: scoped, display: displayScope });
        invariant(sameFocusedEditor(nodes, a), "UI_OBSERVATION_FAILED", "Input focus changed during setup. Select the field again",
          { action_completed: false, focus_clicked: true, ...automaticResult(setup.accepted) });
      }
      // With automatic checks disabled there was no post-click observation.
      if (!setup.nodes) await delay(250, undefined, { signal });
    }
    if (clear) await clearFocusedText(target, displayScope, signal);
  }
  if (a.action === "clear_text") return completed({ performed: a.action });
  if (a.action === "long_click" && a.durationMs !== undefined) {
    await timedLongClick(target, a.x, a.y, a.durationMs, signal);
    return { ...await completed({ performed: a.action, method: "uinput" }), duration_ms: a.durationMs };
  }
  if (a.action === "pinch" || a.action === "rotate") {
    await twoFingerGesture(target, a, inputWindow, signal, initial);
    return completed({ performed: a.action, method: "uitest-agent" });
  }
  if (a.action === "scroll_start" || a.action === "scroll_end" || a.action === "scroll_find") {
    const match = a.to ? scrollTarget(a.to) : undefined;
    if (a.to && !match) {
      const element = await layoutScroll(target, a, a.to, signal);
      return { ...await completed({ performed: a.action, method: "uitest-layout" }), scroll_match: describe(element) };
    }
    await nativeScroll(target, a, match, signal, initial);
    return completed({ performed: a.action, method: "uitest-agent" });
  }
  if (a.action === "input" && /[^\x20-\x7e]|['"`]/.test(a.text)) {
    // uitest inputText drops non-ASCII (Chinese) text, and typed quotes go through the IME's smart
    // punctuation (' -> ‘’); the hypium agent pastes the exact text instead.
    const text = a.text, point = { x: a.x, y: a.y, ...(displayScope !== undefined ? { displayId: displayScope } : {}) };
    await withAgent(target, signal, async (call, driver) => { await call("Driver.inputText", driver, [point, text, { paste: true }]); });
    return completed({ performed: a.action, method: "uitest-agent-paste" });
  }
  if (a.action.startsWith("mouse_")) {
    const request = mouseRequest(a as Extract<Action, { action: `mouse_${string}` }>);
    await withAgent(target, signal, async (call, driver) => { await call(request.api, driver, request.args); });
    return completed({ performed: a.action, method: "uitest-agent" });
  }
  // One command string: hdc passes it to the device shell as-is, so deviceText()'s $(...) expands there.
  const args = uiInput(a);
  if (displayScope !== undefined && displayScope !== 0) {
    // For non-primary displays UiTest needs the step length before the display ID.
    if (a.action === "fling") args.push(String(Math.max(1, Math.floor(Math.hypot(a.x2 - a.x, a.y2 - a.y) / 50))));
    if (a.action === "scroll") {
      const { screen: display } = await deviceScreen(target, signal, displayScope);
      const size = a.direction === "left" || a.direction === "right" ? display.width : display.height;
      args.push(String(Math.max(1, Math.floor(size / 200))));
    }
    args.push(String(displayScope));
  }
  const command = ["uitest", "uiInput", ...args].join(" ");
  if (!exactSnapshot && scoped === undefined &&
    (config().auto_accept_ui_agreements || config().auto_complete_ui_onboarding)) return completed({ performed: a.action }, command);
  requireInput(await shell(target, [command], signal, 30000));
  return completed({ performed: a.action });
}

/** Stable signature of what is on screen (type, text, bounds of labelled/interactive nodes). */
export function treeSignature(nodes: UiNode[]) {
  const parts = nodes.filter((n) => n.text || n.clickable || n.key).map((n) => `${n.type}|${n.text}|${n.rect ? Object.values(n.rect).join(",") : ""}|${n.checked ?? ""}|${n.selected ?? ""}`);
  return crypto.createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/* ------------------------- native scrolling ------------------------- */

const nativeScrollFlags = {
  focused: "focused", scrollable: "scrollable", long_clickable: "longClickable", checkable: "checkable",
  clickable: "clickable", checked: "checked", selected: "selected", enabled: "enabled",
} as const;

export function nativeScrollBudget(operation?: string) {
  if (operation === "scroll_find") return 38000;
  if (operation === "scroll_start" || operation === "scroll_end") return 22000;
  return undefined;
}

export function scrollTarget(selector: Selector) {
  const { key, text, type, description, text_match: match } = selector;
  invariant(selector.index === undefined, "INVALID_INPUT", "scroll_find to does not support index");
  invariant(text !== undefined || match === undefined, "INVALID_INPUT", "Text matching options require text");
  if (selector.xpath !== undefined || selector.regex !== undefined || selector.regex_flags !== undefined || selector.within || selector.id || selector.bundle) {
    select([], selector);
    return undefined;
  }
  const filters: { api: string; args: (string | number | boolean)[] }[] = [];
  if (key) filters.push({ api: "On.id", args: [key, 0] });
  if (type) filters.push({ api: "On.type", args: [type, 0] });
  if (text) filters.push({ api: "On.text", args: [text, { exact: 0, contains: 1, prefix: 2, suffix: 3 }[match ?? "contains"]] });
  if (description) filters.push({ api: "On.description", args: [description, 1] });
  for (const field of Object.keys(nativeScrollFlags) as (keyof typeof nativeScrollFlags)[]) {
    const state = selector[field];
    if (state !== undefined) filters.push({ api: `On.${nativeScrollFlags[field]}`, args: [state] });
  }
  invariant(filters.length, "INVALID_INPUT", "scroll_find to needs at least one matcher");
  return filters;
}

type ContainerScroll = Extract<Action, { action: "scroll_start" | "scroll_end" | "scroll_find" }>;

async function layoutScroll(target: string, action: ContainerScroll, selector: Selector, signal?: AbortSignal) {
  const milliseconds = action.timeoutMs ?? nativeScrollBudget(action.action)!;
  const deadline = AbortSignal.timeout(milliseconds);
  const budget = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const direction = action.direction ?? "down";
  const horizontal = direction === "left" || direction === "right";
  const forward = direction === "down" || direction === "right";
  const visited = new Set<string>();
  let sent = 0, gestureAttempted = false;
  try {
    for (;;) {
      const tree = await dumpTree(target, budget);
      const container = requireMatch(select(tree, action.selector), action.selector);
      invariant(container.scrollable && container.rect, "INVALID_INPUT", "The selected container must be visible and scrollable");
      const { x1, x2, y1, y2 } = container.rect;
      const range = horizontal ? x2 - x1 : y2 - y1;
      const offset = action.scrollOffset ?? Math.floor(range * 0.2);
      invariant(range - 2 * offset >= 10, "UI_NO_BOUNDS", "Scroll offset leaves no room to scroll inside the container");
      const viewport = subtree(tree, container.i).filter((node) => node.i !== container.i && node.visible !== false
        && node.rect && Math.min(x2, node.rect.x2) > Math.max(x1, node.rect.x1) && Math.min(y2, node.rect.y2) > Math.max(y1, node.rect.y1));
      const visible = new Set(viewport.map((node) => node.i));
      const match = select(tree, selector).find((node) => visible.has(node.i));
      if (match) return match;
      // Ignore transient accessibility IDs and small elastic movement when the gesture hits an edge.
      const signature = crypto.createHash("sha256").update(JSON.stringify(viewport.map((node) => [node.key, node.type, node.text, node.description, node.checked, node.selected,
        horizontal ? Math.round((node.rect!.x1 - x1) / 8) : Math.round((node.rect!.y1 - y1) / 8)]))).digest("hex");
      invariant(!visited.has(signature), "UI_NOT_FOUND", "The scroll viewport repeated before the target was found", { selector, gestures: sent });
      visited.add(signature);
      const start = (horizontal ? x1 : y1) + Math.max(1, offset), end = (horizontal ? x2 : y2) - Math.max(1, offset);
      const middle = Math.round(horizontal ? (y1 + y2) / 2 : (x1 + x2) / 2);
      const points = forward ? [end, start] : [start, end];
      const args = horizontal ? [points[0], middle, points[1], middle] : [middle, points[0], middle, points[1]];
      gestureAttempted = true;
      const result = await shell(target, ["uitest", "uiInput", "swipe", ...args.map(String), String(action.speed ?? 600)], budget, 30000);
      requireInput(result);
      sent++;
      await delay(500, undefined, { signal: budget });
    }
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw new ToolError("TIMEOUT", `Layout scroll exceeded ${milliseconds} ms`,
      { timeout_ms: milliseconds, action_completed: false, gesture_attempted: gestureAttempted, gestures: sent });
    throw error;
  }
}

async function nativeScroll(target: string, action: ContainerScroll, match: ReturnType<typeof scrollTarget>, signal?: AbortSignal, initial?: UiNode[]) {
  const node = await resolveOne(target, action.selector, signal, initial);
  invariant(node.scrollable && node.rect, "INVALID_INPUT", "The selected container must be visible and scrollable");
  const vertical = action.direction !== "left" && action.direction !== "right";
  const span = vertical ? node.rect.y2 - node.rect.y1 : node.rect.x2 - node.rect.x1;
  invariant(action.scrollOffset === undefined || action.scrollOffset * 2 < span, "UI_NO_BOUNDS", "Scroll offset leaves no room to scroll inside the container");
  let gestureAttempted = false;
  const budget = action.timeoutMs ?? nativeScrollBudget(action.action)!;
  const perform = async (call: AgentCall, driver: string, refs: string[], mark: () => void) => {
    const filter = await call(node.key ? "On.id" : "On.type", "On#seed", [node.key || node.type, 0]);
    invariant(typeof filter === "string", "UI_AGENT_FAILED", "Invalid container selector reference");
    refs.unshift(filter);
    const candidates = await call("Driver.findComponents", driver, [filter]);
    invariant(Array.isArray(candidates) && candidates.every((ref) => typeof ref === "string"), "UI_AGENT_FAILED", "Invalid scroll container references");
    refs.unshift(...candidates);
    invariant(candidates.length <= 40, "UI_AMBIGUOUS", "Too many matching native containers; select a container with a unique key");
    const matches: string[] = [];
    for (const ref of candidates) {
      const b = await call("Component.getBounds", ref, []) as { left?: number; top?: number; right?: number; bottom?: number } | null;
      if (b?.left === node.rect!.x1 && b?.top === node.rect!.y1 && b?.right === node.rect!.x2 && b?.bottom === node.rect!.y2) matches.push(ref);
    }
    invariant(matches.length === 1, matches.length ? "UI_AMBIGUOUS" : "UI_NOT_FOUND", "The native container could not be bound to the current layout");
    if (match) {
      let query = "On#seed";
      for (const field of match) {
        const next = await call(field.api, query, field.args);
        invariant(typeof next === "string", "UI_AGENT_FAILED", "Invalid scroll target reference");
        if (!refs.includes(next)) refs.unshift(next);
        query = next;
      }
      const args = action.scrollOffset === undefined ? [query, vertical] : [query, vertical, action.scrollOffset];
      gestureAttempted = true;
      const found = await call("Component.scrollSearch", matches[0]!, args);
      invariant(typeof found === "string", "UI_NOT_FOUND", "UITest reached the end of the search without finding the target", { selector: action.to, scrolled: true });
      refs.unshift(found);
    } else {
      gestureAttempted = true;
      await call(action.action === "scroll_start" ? "Component.scrollToTop" : "Component.scrollToBottom", matches[0]!, [action.speed ?? 1500]);
    }
    mark();
  };
  try {
    await withGestureAgent(target, action.action, perform, signal, budget);
  } catch (error) {
    if (error instanceof ToolError && error.code === "TIMEOUT")
      throw new ToolError("TIMEOUT", `UITest ${action.action} exceeded ${budget} ms`, { ...error.details, timeout_ms: budget, gesture_attempted: gestureAttempted },
        gestureAttempted ? "Observe the device before issuing another action; the native scroll may still be in progress" : undefined);
    throw error;
  }
}

async function twoFingerGesture(target: string, action: Extract<Action, { action: "pinch" | "rotate" }>,
  window: Awaited<ReturnType<typeof requireActionWindow>> | undefined, signal?: AbortSignal, initial?: UiNode[]) {
  const display = window?.display;
  const node = action.selector && (window
    ? requireMatch(select(await dumpTree(target, signal, { window: action.window, display }), action.selector), action.selector)
    : await resolveOne(target, action.selector, signal, initial));
  const { screen } = await deviceScreen(target, signal, display);
  invariant(screen && screen.width > 0 && screen.height > 0, "EVIDENCE_MISSING", "Gesture screen bounds are unavailable");
  const bounds = node && node.rect ? { ...node.rect } : { x1: 0, y1: 0, x2: screen.width, y2: screen.height };
  if (window) {
    const [left, top, width, height] = window.bounds;
    bounds.x1 = Math.max(bounds.x1, left!); bounds.y1 = Math.max(bounds.y1, top!);
    bounds.x2 = Math.min(bounds.x2, left! + width!); bounds.y2 = Math.min(bounds.y2, top! + height!);
  }
  const x = action.x ?? Math.round((bounds.x1 + bounds.x2) / 2), y = action.y ?? Math.round((bounds.y1 + bounds.y2) / 2);
  const available = Math.min(x - Math.max(0, bounds.x1), Math.min(screen.width, bounds.x2) - x - 1,
    y - Math.max(0, bounds.y1), Math.min(screen.height, bounds.y2) - y - 1);
  const radius = action.radius ?? Math.floor(Math.min(800, available * 0.8));
  invariant(radius >= 10 && radius <= available, "UI_NO_BOUNDS", "Gesture radius does not fit inside the target");
  const scale = action.scale ?? 1, radians = (action.degrees ?? 0) * Math.PI / 180;
  const start = radius / Math.max(scale, 1), end = start * scale;
  const distance = action.action === "pinch" ? Math.abs(end - start) : radius * Math.abs(radians);
  const speed = action.speed ?? 600;
  invariant(distance <= speed * 10, "INVALID_INPUT", "Gesture exceeds the input time budget; increase speed or reduce radius");
  const steps = Math.max(3, Math.ceil(distance / 45) + 1);
  const points = [0, 1].map(finger => Array.from({ length: steps }, (_, step) => {
    const progress = step / (steps - 1);
    const theta = finger * Math.PI + progress * radians, distance = start + (end - start) * progress;
    return { x: Math.round(x + distance * Math.cos(theta)), y: Math.round(y + distance * Math.sin(theta)),
      ...(display === undefined ? {} : { displayId: display }) };
  }));
  if (window && !window.focused) checkExposedGesture(await dumpTree(target, signal, { display }), action.window!, points.flat().map(({ x, y }) => [x, y]));
  await withGestureAgent(target, action.action, async (call, driver, refs, mark) => {
    const matrix = await call("PointerMatrix.create", "PointerMatrix#seed", [2, steps]);
    invariant(typeof matrix === "string", "UI_AGENT_FAILED", "Invalid pointer matrix reference");
    refs.unshift(matrix);
    for (const finger of [0, 1]) for (let step = 0; step < steps; step++) {
      await call("PointerMatrix.setPoint", matrix, [finger, step, points[finger]![step]]);
    }
    invariant(await call("Driver.injectMultiPointerAction", driver, [matrix, speed]) === true,
      "UI_ACTION_FAILED", "UITest did not confirm multi-pointer injection");
    mark();
  }, signal);
}

/** Observe asynchronous rotation after one setter; never resend the mutation. */
export async function settledRotation(read: () => Promise<unknown>, expected: number | undefined, signal: AbortSignal, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal.throwIfAborted();
    const rotation = await read();
    invariant(typeof rotation === "number" && [0, 1, 2, 3].includes(rotation), "DEVICE_OUTPUT_INVALID", "UITest returned an invalid rotation", { rotation });
    if (expected === undefined || rotation === expected || Date.now() >= deadline) return rotation;
    await delay(Math.min(100, Math.max(0, deadline - Date.now())), undefined, { signal });
  }
}

/** Reuses the existing short-lived UITest connection; no resident client or polling loop. */
export async function displayControl(target: string, operation: string, value: string | number | boolean | undefined, signal: AbortSignal) {
  invariant(operation !== "rotate" || typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 3,
    "INVALID_INPUT", "rotate value must be 0,1,2,3 (0/90/180/270 degrees)");
  invariant(operation !== "rotation_lock" || typeof value === "boolean", "INVALID_INPUT", "rotation_lock requires boolean value");
  let rotation: unknown;
  await withAgent(target, signal, async (call, driver) => {
    if (operation === "rotate") await call("Driver.setDisplayRotation", driver, [value]);
    if (operation === "rotation_lock") await call("Driver.setDisplayRotationEnabled", driver, [!value]);
    rotation = await settledRotation(() => call("Driver.getDisplayRotation", driver, []), operation === "rotate" ? value as number : undefined, signal);
  });
  invariant(typeof rotation === "number" && [0, 1, 2, 3].includes(rotation), "DEVICE_OUTPUT_INVALID", "UITest returned an invalid rotation", { rotation });
  invalidate(target);
  return { target, rotation, ...(operation === "rotate" ? { verified: rotation === value, rotation_lock_side_effect: "UITest may disable rotation lock; restore it explicitly if needed" } : operation === "rotation_lock" ? { command_confirmed: true, state_verified: false, locked_requested: value } : {}) };
}

/* ------------------------------ assertions ------------------------------ */

type UiScope = { window?: number; bundle?: string; display?: number };
type AutomaticActions = { text: string; kind: string }[];

/** One deadline covers each read, including a second endpoint or explicitly allowed alternates. */
async function observeUntil<T>(target: string, timeoutMs: number, caller: AbortSignal | undefined,
  probe: (nodes: UiNode[]) => { done: boolean; value: T; diagnose?: boolean },
  { scope = {}, autoAccept, observation, visible, accepted = [] }: {
    scope?: UiScope; autoAccept?: boolean; observation?: ActionObservation; visible?: Selector; accepted?: AutomaticActions;
  }) {
  let initial = observation?.nodes;
  const deadline = performance.now() + timeoutMs;
  const budget = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = caller && budget ? AbortSignal.any([caller, budget]) : caller ?? budget;
  const timeout = () => new ToolError("TIMEOUT", `UI observation exceeded ${timeoutMs} ms`);
  try {
    const bundle = scope.bundle ?? visible?.bundle;
    const inspect = visible && !autoAccept && !observation && bundle && scope.window === undefined && scope.display === undefined
      ? await (await import("./ui-inspector.js")).visibleReader(target, [visible], bundle, signal) : undefined;
    for (;;) {
      signal?.throwIfAborted();
      const started = performance.now();
      if (observation) delete observation.nodes;
      let nodes = initial ?? await (inspect ? inspect() : dumpTree(target, signal, scope));
      initial = undefined;
      signal?.throwIfAborted();
      if (autoAccept) {
        const consent = await acceptAgreements(target, signal, nodes, 0, scope.display);
        nodes = consent.nodes ?? nodes;
        accepted.push(...consent.accepted);
      }
      if (observation) observation.nodes = nodes;
      const { done, value, diagnose } = probe(nodes);
      const elapsed = performance.now() - started, remaining = deadline - performance.now();
      signal?.throwIfAborted();
      if (budget && remaining <= 0) throw timeout();
      // Space poll starts, not completions. Slow native reads already cover the interval.
      const pause = Math.max(0, 400 - elapsed);
      if (done || remaining <= pause + elapsed) {
        const context = diagnose ? await missingUiContext(target, scope, signal) : {};
        if (!done && budget) await delay(Math.max(0, deadline - performance.now()), undefined, { signal: caller });
        return { value, accepted, context: { ...context, ...(inspect ? { source: "arkui_inspector" } : {}) } };
      }
      if (pause) await delay(pause, undefined, { signal });
    }
  } catch (error) {
    if (error instanceof ToolError && error.code.endsWith("_CLEANUP_FAILED")) throw error;
    caller?.throwIfAborted();
    if (budget?.aborted) throw timeout();
    throw error;
  }
}

function firstMatches(nodes: UiNode[], selectors: Selector[]) {
  for (const [index, selector] of selectors.entries()) {
    const matches = select(nodes, selector);
    if (matches.length) return { matches, index };
  }
  return { matches: [] as UiNode[], index: 0 };
}

interface WaitOptions {
  autoAccept?: boolean;
  scope?: UiScope;
  observation?: ActionObservation;
  alternates?: Selector[];
}

function observeMatches(target: string, selector: Selector, state: "visible" | "hidden", timeoutMs: number,
  signal: AbortSignal | undefined, { scope = {}, autoAccept, observation, alternates }: WaitOptions, inspect = false) {
  invariant(!scope.bundle || !selector.bundle || selector.bundle === scope.bundle, "INVALID_INPUT", "Conflicting selector and query bundles");
  const candidates = [selector, ...(alternates ?? [])];
  return observeUntil(target, timeoutMs, signal, (nodes) => {
    const { matches, index } = firstMatches(nodes, candidates);
    const done = (matches.length > 0) === (state === "visible");
    return { done, value: { matches, passed: done, index }, diagnose: !done && !matches.length };
  }, { scope, autoAccept, observation, visible: inspect && state === "visible" && candidates.length === 1 ? selector : undefined });
}

export async function resolveActionTargets(target: string, frame: ActionObservation, accepted: AutomaticActions,
  selectors: Selector[], to: Selector | undefined, timeoutMs: number, signal: AbortSignal) {
  const { value } = await observeUntil(target, timeoutMs, signal, (nodes) => {
    const { matches, index } = firstMatches(nodes, selectors);
    const hit = matches.length ? requireMatch(matches, selectors[index]!) : undefined;
    const ends = to && select(nodes, to);
    const end = to && ends?.length ? requireMatch(ends, to) : undefined;
    return { done: (!selectors.length || !!hit) && (!to || !!end), value: { hit, index, end } };
  }, { autoAccept: true, observation: frame, accepted });
  const missing = !value.hit && selectors.length ? selectors[0] : !value.end ? to : undefined;
  invariant(!missing, "UI_NOT_FOUND", "No element matches the selector", { selector: missing });
  return value;
}

export async function waitFor(target: string, selector: Selector, state: "visible" | "hidden", timeoutMs: number, signal?: AbortSignal, options: WaitOptions = {}) {
  const { value: { matches, passed, index }, accepted, context } = await observeMatches(target, selector, state, timeoutMs, signal, options, true);
  return { passed, state, matches: matches.slice(0, 3).map(describe), ...(index && { alternate: index }), ...automaticResult(accepted), ...context };
}

interface FindOptions extends UiScope { timeout_ms?: number; limit?: number; offset?: number }

function matchPage(matches: UiNode[], offset: number, limit: number) {
  return { count: matches.length, matches: matches.slice(offset, offset + limit).map(describe),
    next_offset: offset + limit < matches.length ? offset + limit : null };
}

export async function findElements(target: string, selector: Selector, options: FindOptions, signal: AbortSignal) {
  const { value: { matches }, context } = await observeMatches(target, selector, "visible", options.timeout_ms ?? 0, signal, { scope: options }, !!selector.key);
  return { ...matchPage(matches, options.offset ?? 0, options.limit ?? 20), timed_out: !matches.length && !!options.timeout_ms,
    scope: { window: options.window, bundle: options.bundle, display: options.display }, ...context };
}

export async function findOnSnapshot(target: string, selectors: Selector[], options: FindOptions, signal: AbortSignal) {
  const scope = { window: options.window, bundle: options.bundle, display: options.display };
  const bundle = scope.bundle ?? selectors[0]?.bundle;
  const inspect = bundle && scope.window === undefined && scope.display === undefined &&
    selectors.every(s => s.key && (s.bundle ?? scope.bundle) === bundle)
    ? await (await import("./ui-inspector.js")).visibleReader(target, selectors, bundle, signal) : undefined;
  const nodes = await (inspect ? inspect() : dumpTree(target, signal, scope));
  const results = await findOnNodes(nodes, selectors, signal, options);
  const context = results.some(row => !row.count) ? await missingUiContext(target, scope, signal) : {};
  return { results, scope, ...context, ...(inspect ? { source: "arkui_inspector" } : {}) };
}

export async function findOnNodes(nodes: UiNode[], selectors: Selector[], signal: AbortSignal, options: FindOptions = {}) {
  const results = [];
  for (const selector of selectors) {
    await yieldToLoop(undefined, { signal });
    results.push(matchPage(select(nodes, selector), options.offset ?? 0, options.limit ?? 1));
  }
  return results;
}

export function describe(n: UiNode) {
  return { node: n.i, type: n.type, text: n.text || undefined, key: n.key ?? undefined, bounds: n.rect ? [n.rect.x1, n.rect.y1, n.rect.x2, n.rect.y2] : undefined, clickable: n.clickable ?? undefined };
}

/** Index selection already happens in select(). Never guess from clickability or screen order. */
export async function resolveOne(target: string, selector: Selector, signal?: AbortSignal, nodes?: UiNode[]) {
  return requireMatch(select(nodes ?? await dumpTree(target, signal), selector), selector);
}

export function requireMatch(matches: UiNode[], selector: Selector) {
  invariant(matches.length > 0, "UI_NOT_FOUND", "No element matches the selector", { selector },
    "Call ui observe to see current elements; the page may still be loading");
  if (matches.length > 1) throw new ToolError("UI_AMBIGUOUS", `${matches.length} elements match; refine selector or pass index`, { candidates: matches.slice(0, 8).map(describe) });
  return matches[0]!;
}

export async function saveTree(nodes: UiNode[]) {
  return saveArtifact(JSON.stringify(nodes), "application/json");
}
