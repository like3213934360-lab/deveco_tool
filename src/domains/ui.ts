import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import { setImmediate as yieldToLoop, setTimeout as delay } from "node:timers/promises";
import { artifactDir, commitArtifact, saveArtifact, writeExport } from "../core/artifacts.js";
import { config, assetRoot } from "../core/config.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";
import { clip, fileTransferCompleted } from "../core/files.js";
import { assertConnected, deviceInfo, hdc, shell } from "./device.js";

import type { Selector } from "./selectors.js";
export type { Selector } from "./selectors.js";
import { queryNodes } from "./ui-query.js";
import { automaticResult } from "./agreements.js";
export { automaticActions, automaticResult, type AutomaticAction, type AutomaticResult } from "./agreements.js";

/* --------------------------------- tree --------------------------------- */

export interface Rect { x1: number; y1: number; x2: number; y2: number }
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
    if (!cur.value || typeof cur.value !== "object") continue;
    const node = cur.value as Record<string, unknown>;
    const attrs = (node.attributes ?? node.$attrs ?? {}) as Record<string, unknown>;
    const type = String(node.$type ?? attrs.type ?? "");
    const bundle = str(attrs.bundleName) ?? cur.bundle;
    const window = str(attrs.hostWindowId ?? attrs.windowId) ?? cur.window;
    const text = [attrs.text, attrs.content, attrs.label, attrs.accessibilityText, attrs.description]
      .find((v) => typeof v === "string" && v.trim()) as string | undefined;
    const index = nodes.length;
    nodes.push({
      attributes: attrs,
      i: index, parent: cur.parent, depth: cur.depth,
      id: str(attrs.id ?? node.$ID), type, key: str(attrs.key ?? attrs.id), text: text ?? "",
      rect: parseRect(node.$rect ?? attrs.bounds ?? attrs.rect),
      clickable: flag(attrs.clickable), enabled: flag(attrs.enabled), visible: flag(attrs.visible),
      checked: flag(attrs.checked ?? attrs.isChecked), selected: flag(attrs.selected ?? attrs.isSelected),
      focused: flag(attrs.focused), bundle, window, page: str(attrs.pagePath),
      description: str(attrs.description ?? attrs.accessibilityText) ?? undefined,
      scrollable: flag(attrs.scrollable), long_clickable: flag(attrs.longClickable), checkable: flag(attrs.checkable),
    });
    invariant(nodes.length <= 100000, "UI_TREE_TOO_LARGE", "UI tree exceeds 100000 nodes");
    const children = node.children ?? node.$children;
    if (Array.isArray(children))
      for (let i = children.length - 1; i >= 0; i--)
        stack.push({ value: children[i], parent: index, depth: cur.depth + 1, bundle, window });
  }
  return nodes;
}

export function select(nodes: UiNode[], s: Selector): UiNode[] {
  const text = s.text?.toLowerCase();
  const type = s.type?.toLowerCase();
  const mode = s.text_match ?? (s.exact ? "exact" : "contains");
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
  const nodes = await dumpTree(target, signal, 0);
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

/* ------------------------------ blank screen ------------------------------ */

/** Strict bounded PNG decoder: 8-bit grayscale/RGB/RGBA, non-interlaced. */
export function pngGray(buf: Buffer): { width: number; height: number; gray: Uint8Array } | undefined {
  try {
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
    const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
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
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) gray[i] = channels === 1 ? pixels[i]! : (pixels[i * channels]! * 299 + pixels[i * channels + 1]! * 587 + pixels[i * channels + 2]! * 114) / 1000;
    return { width, height, gray };
  } catch { return undefined; }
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

/** Upstream `run` smoke parity (FAIL_BLANK): one tiny PNG snapshot, decoded in-process. */
export async function blankScreen(target: string, signal?: AbortSignal) {
  const remote = `/data/local/tmp/deveco-blank-${crypto.randomBytes(4).toString("hex")}.png`;
  const local = path.join(artifactDir(), `blank-${crypto.randomBytes(4).toString("hex")}.png`);
  try {
    const known = nativeSizes.get(target);
    const h = known ? Math.round((known.h * 128) / known.w) : 256;
    const shot = await shell(target, ["snapshot_display", "-f", remote, "-t", "png", "-w", "128", "-h", String(h)], signal, 20000);
    if (!/success/i.test(shot.stdout)) return undefined;
    await hdc(["-t", target, "file", "recv", remote, local], signal, 20000, true);
    const image = pngGray(fs.readFileSync(local));
    return image ? blankScore(image) : undefined;
  } catch {
    return undefined; // the smoke check is best-effort; never fail a launch because of it
  } finally {
    fs.rmSync(local, { force: true });
    await shell(target, ["rm", "-f", remote], undefined, 5000).catch(() => {}); // awaited: the host may exit right after this call
  }
}

/** Copy a produced file to a user-chosen absolute path (file, or directory => keep the name). */
function saveCopy(file: string, target: string) {
  invariant(path.isAbsolute(target), "INVALID_INPUT", "save_path must be an absolute path");
  const dest = fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, path.basename(file)) : target;
  return writeExport(dest, (temporary) => fs.promises.copyFile(file, temporary, fs.constants.COPYFILE_EXCL));
}

/* -------------------------------- windows -------------------------------- */

export interface WindowInfo { id: number; name: string; pid: number; display: number; type: number; focused: boolean; bounds?: number[]; visible: boolean }

/** Parse the `hidumper -s WindowManagerService -a -a` window table. */
export function parseWindows(raw: string): WindowInfo[] {
  const lines = raw.split("\n");
  const header = lines.findIndex((l) => l.trimStart().startsWith("WindowName"));
  if (header < 0) return [];
  const focus = Number(/Focus window:\s*(\d+)/.exec(raw)?.[1]);
  const displayFocus = new Map([...raw.matchAll(/^\s*DisplayId:\s*(\d+)\s+WindowId:\s*(-?\d+)\s*$/gm)]
    .map(([, display, id]) => [Number(display), Number(id)]));
  const out: WindowInfo[] = [];
  let visible = true;
  for (const line of lines.slice(header + 1)) {
    const t = line.trim();
    if (/^-{5,}$/.test(t)) { visible = false; continue; } // below the separator: hidden windows
    if (/^(Focus window|All Focus|Total window)/.test(t)) break;
    if (t.startsWith("WindowName")) { visible = true; continue; }
    if (!t || /^(?:-+)?ScreenGroup/.test(t)) continue;
    const tok = t.split(/\s+/);
    if (tok.length < 5) continue;
    const [name, display, pid, id, type] = [tok[0]!, Number(tok[1]), Number(tok[2]), Number(tok[3]), Number(tok[4])];
    if (![display, pid, id, type].every(Number.isFinite)) continue;
    const rect = /\[\s*(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(t);
    out.push({ id, name, pid, display, type, focused: id === (displayFocus.get(display) ?? focus), visible, ...(rect ? { bounds: rect.slice(1, 5).map(Number) } : {}) });
  }
  return out;
}

export async function listWindows(target: string, all = false, signal?: AbortSignal) {
  const dump = await shell(target, ["hidumper", "-s", "WindowManagerService", "-a", "-a"], signal, 15000);
  invariant(dump.code === 0 && !dump.truncated, "DEVICE_OUTPUT_INVALID", "Window table unavailable or truncated");
  const windows = parseWindows(dump.stdout);
  // Type 1 = application main window (upstream convention); system windows are 2000+.
  return all ? windows : windows.filter((w) => w.type < 2000 || w.focused);
}

/** Inspect the launched process's focused window with the same geometry rules as DevEco CLI. */
export async function launchOverlap(target: string, pid: number, bundle: string, signal: AbortSignal) {
  try {
    const windows = (await listWindows(target, true, signal)).filter(w => w.pid === pid && w.focused && w.visible);
    if (windows.length !== 1) return { status: "inconclusive", reason: "no unique focused window for the launched process" };
    const win = windows[0]!;
    const nodes = await dumpTree(target, signal, 0, { window: win.id, display: win.display });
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
  } catch (error) {
    signal.throwIfAborted();
    return { status: "inconclusive", error: errorResult(error) };
  }
}

/** One bounded query after an absent match, never on each poll or a successful visible match. */
async function missingUiContext(target: string, scope: { window?: number; bundle?: string; display?: number }, signal?: AbortSignal) {
  try {
    const dump = await shell(target, ["hidumper", "-s", "WindowManagerService", "-a", "-a"], signal, 3000);
    invariant(dump.code === 0 && !dump.truncated && /^\s*WindowName\s/m.test(dump.stdout) && /Focus window:\s*-?\d+/.test(dump.stdout),
      "DEVICE_OUTPUT_INVALID", "Window context is unavailable or incomplete");
    const windows = parseWindows(dump.stdout), visible = windows.filter((w) => w.visible);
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
  } catch (error) {
    signal?.throwIfAborted();
    return { ui_context: { status: "unavailable", error: errorResult(error) },
      hint: "No selector match; window context could not be verified. Inspect ui observe and the context error before changing the selector." };
  }
}

/* ------------------------------- snapshots ------------------------------- */

const cache = new Map<string, { at: number; nodes: UiNode[] }>();
const nativeSizes = new Map<string, { w: number; h: number }>();

export async function dumpTree(target: string, signal?: AbortSignal, maxAgeMs = 0, scope: { window?: number; bundle?: string; display?: number; all_windows?: boolean } = {}): Promise<UiNode[]> {
  signal?.throwIfAborted();
  if (scope.all_windows) {
    // Every window on every display (upstream --all-windows): one unmerged dump per display.
    invariant(scope.window === undefined && scope.display === undefined, "INVALID_INPUT", "all_windows excludes window and display");
    const displays = [...new Set((await listWindows(target, true, signal)).map((w) => w.display))];
    const all: UiNode[] = [];
    for (const d of displays.length ? displays : [0]) {
      const part = await dumpRaw(target, ["-i", "-d", String(d)], signal);
      all.push(...part.map((n) => ({ ...n, i: n.i + all.length, parent: n.parent === null ? null : n.parent + all.length })));
    }
    return all;
  }
  const scoped = scope.window !== undefined || scope.bundle !== undefined || scope.display !== undefined;
  const hit = cache.get(target);
  if (!scoped && maxAgeMs > 0 && hit && Date.now() - hit.at <= maxAgeMs) return hit.nodes;
  const extra: string[] = [];
  if (scope.window !== undefined) extra.push("-w", String(scope.window));
  else if (scope.bundle && /^[\w.]+$/.test(scope.bundle)) extra.push("-b", scope.bundle);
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
    cache.set(target, { at: Date.now(), nodes });
  }
  return nodes;
}

async function dumpRaw(target: string, extra: string[], signal?: AbortSignal): Promise<UiNode[]> {
  const remote = `/data/local/tmp/deveco-layout-${crypto.randomBytes(4).toString("hex")}.json`;
  const local = path.join(artifactDir(), `layout-${crypto.randomBytes(4).toString("hex")}.json`);
  try {
    const args = ["uitest", "dumpLayout", "-p", remote, ...extra];
    const dump = await shell(target, args, signal, 30000);
    if (/fail|error/i.test(dump.stdout) && !/DumpLayout saved/i.test(dump.stdout)) {
      await assertConnected(target, signal);
      throw new ToolError("UI_DUMP_FAILED", `uitest dumpLayout failed: ${dump.stdout.trim().slice(0, 300)}`, undefined, "Make sure the screen is on and unlocked");
    }
    const transfer = await hdc(["-t", target, "file", "recv", remote, local], signal, 30000, true);
    signal?.throwIfAborted();
    if (!fileTransferCompleted(transfer) || !fs.existsSync(local)) { await assertConnected(target, signal); throw new ToolError("UI_DUMP_FAILED", "Layout file transfer failed"); }
    return flatten(JSON.parse(fs.readFileSync(local, "utf8")));
  } finally {
    fs.rmSync(local, { force: true });
    await shell(target, ["rm", "-f", remote], undefined, 5000).catch(() => {}); // awaited: the host may exit right after this call
  }
}
export function invalidate(target: string) {
  snapshots.delete(target);
  cache.delete(target);
}

type ScreenshotOptions = { format?: "jpeg" | "png"; width?: number; display?: number; save_path?: string; measuredScreen?: { width: number; height: number } };
type Screenshot = { artifact_id: string; bytes: number; mime: string; saved?: string };

async function finalizedScreenshot(file: string, format: "jpeg" | "png", signal?: AbortSignal) {
  const handle = await fs.promises.open(file, "r");
  try {
    const { size } = await handle.stat();
    const png = format === "png";
    if (size < (png ? 45 : 16)) return false;
    const head = Buffer.alloc(png ? 24 : 3), tail = Buffer.alloc(png ? 12 : 2);
    const [start, end] = await Promise.all([handle.read(head, 0, head.length, 0), handle.read(tail, 0, tail.length, size - tail.length)]);
    signal?.throwIfAborted();
    if (start.bytesRead !== head.length || end.bytesRead !== tail.length) return false;
    return png ? head.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452"
      && head.readUInt32BE(16) > 0 && head.readUInt32BE(20) > 0 && tail.toString("hex") === "0000000049454e44ae426082"
      : head.toString("hex") === "ffd8ff" && tail.toString("hex") === "ffd9";
  } finally { await handle.close(); }
}

export function screenshot(target: string, options: ScreenshotOptions & { artifactOnly: true }, signal?: AbortSignal): Promise<Screenshot>;
export function screenshot(target: string, options?: ScreenshotOptions, signal?: AbortSignal): Promise<Screenshot & { data: string }>;
export async function screenshot(target: string, options: ScreenshotOptions & { artifactOnly?: boolean } = {}, signal?: AbortSignal) {
  const format = options.format ?? "jpeg";
  const remote = `/data/local/tmp/deveco-shot-${crypto.randomBytes(4).toString("hex")}.${format}`;
  const mime = format === "png" ? "image/png" : "image/jpeg";
  const id = `a_${crypto.randomBytes(8).toString("hex")}`;
  const local = path.join(artifactDir(), `${id}.${format === "png" ? "png" : "jpg"}`);
  const capture = async (args: string[]) => {
    const result = await shell(target, args, signal, 30000);
    if (result.code !== 0 || !/success/i.test(result.stdout) || /\[Fail\]|\bfailed\b/i.test(result.stdout + result.stderr)) {
      await assertConnected(target, signal);
      throw new ToolError("SCREENSHOT_FAILED", "snapshot_display did not confirm a screenshot", { output: clip(result.stdout + result.stderr, 300) },
        "Check whether the selected display is awake and unlocked");
    }
    return result;
  };
  let committed = false;
  try {
    const args = ["snapshot_display", "-f", remote, "-t", format, ...(options.display !== undefined ? ["-i", String(options.display)] : [])];
    // Downscale on-device: bytes drive token cost; ~1080px wide keeps text legible.
    // The native size is cached per device so a single capture is usually enough.
    const width = options.width ?? 1080;
    const screenKey = options.display ? `${target}/${options.display}` : target;
    // A fresh matrix measurement supersedes the previous fold state's aspect ratio.
    const known = options.measuredScreen ? { w: options.measuredScreen.width, h: options.measuredScreen.height } : nativeSizes.get(screenKey);
    if (known && known.w > width) args.push("-w", String(width), "-h", String(Math.round((known.h * width) / known.w)));
    const probe = await capture(args);
    const native = /process:[^\n]*?width:\s*(\d+)[^\n]*?height:\s*(\d+)/i.exec(probe.stdout) ?? /width:\s*(\d+)[^\n]*?height:\s*(\d+)/i.exec(probe.stdout);
    if (native) {
      const size = { w: Number(native[1]), h: Number(native[2]) };
      nativeSizes.set(screenKey, size);
      if (!known && size.w > width)
        await capture([...args, "-w", String(width), "-h", String(Math.round((size.h * width) / size.w))]);
    }
    const transfer = await hdc(["-t", target, "file", "recv", remote, local], signal, 30000, true);
    if (!fileTransferCompleted(transfer) || !fs.existsSync(local)) {
      await assertConnected(target, signal);
      throw new ToolError("SCREENSHOT_FAILED", "Screenshot transfer failed", { output: clip(transfer.stdout + transfer.stderr, 300) });
    }
    invariant(await finalizedScreenshot(local, format, signal), "SCREENSHOT_FAILED", `Screenshot is not a finalized ${format.toUpperCase()} file`);
    const data = options.artifactOnly ? undefined : await fs.promises.readFile(local, { signal });
    const saved = options.save_path ? await saveCopy(local, options.save_path) : undefined;
    const artifact = await commitArtifact(id, local, mime);
    committed = true;
    return { artifact_id: artifact.artifact_id, bytes: artifact.bytes, mime, ...(data ? { data: data.toString("base64") } : {}), ...(saved ? { saved } : {}) };
  } finally {
    if (!committed) fs.rmSync(local, { force: true });
    await shell(target, ["rm", "-f", remote], undefined, 5000).catch(() => {}); // awaited: the host may exit right after this call
  }
}

/* -------------------------------- actions -------------------------------- */

export type Action = { window?: number; display?: number } & (
  | { action: "click" | "double_click"; x: number; y: number }
  | { action: "long_click"; x: number; y: number; durationMs?: number }
  | { action: "swipe" | "drag" | "fling"; x: number; y: number; x2: number; y2: number; speed?: number; to?: Selector }
  | { action: "scroll"; direction: "up" | "down" | "left" | "right"; speed?: number; selector?: Selector }
  | { action: "scroll_start" | "scroll_end" | "scroll_find"; selector: Selector; to?: Selector; direction?: "up" | "down" | "left" | "right"; speed?: number; scrollOffset?: number; timeoutMs?: number }
  | { action: "key"; key: string }
  | { action: "input"; x: number; y: number; text: string; append?: boolean }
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
    invariant(code !== undefined, "INVALID_INPUT", `Unknown key ${k}`, { keys: Object.keys(chordKeys).slice(0, 40) });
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
      const key = keyAliases[a.key.toLowerCase()] ?? a.key;
      invariant(/^(Back|Home|Power|\d{1,5})$/.test(key), "INVALID_INPUT", `Unknown key ${a.key}`, { aliases: Object.keys(keyAliases) });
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

const uiInputOk = (out: string, code: number | null) => code === 0 && (!out || /No Error|success/i.test(out));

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
    capture("layout", async () => json(await dumpTree(target, captureSignal, 0, layoutScope))),
    capture("windows", () => json(windows)),
    capture("installed_bundle", async () => json(await appControl(target, { operation: "info", bundle }, captureSignal))),
    capture("app_log", async () => json(await hilog(target, { bundle, lines: 200 }, captureSignal))),
  ]);
  signal.throwIfAborted();
  const result = { target, bundle, ...layoutScope, captures, status: captures.every(c => c.artifact_id) ? "complete" : "partial" };
  return { ...result, manifest_artifact: await json(result) };
}

export async function requireActionWindow(target: string, id: number, signal?: AbortSignal, options: { allowUnfocused?: boolean; display?: number } = {}) {
  const match = await visibleWindow(target, id, options.display, signal);
  invariant(match.bounds && match.bounds[2]! > 0 && match.bounds[3]! > 0, "EVIDENCE_MISSING", `Window ${id} has no input bounds`);
  invariant(match.focused || options.allowUnfocused, "CONFLICT", `Window ${id} must have focus before sending keyboard input`);
  return { display: match.display, bounds: match.bounds, focused: match.focused };
}

/** The merged, filtered UiTest tree reports the exposed bounds and owning window on a display. */
export function checkExposedGesture(nodes: UiNode[], window: number, points: number[][]) {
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
  return resolveAgreements(initial ?? await dumpTree(target, signal, 1500, { display }), {
    settleMs, agreements, onboarding,
    read: async () => { await new Promise((r) => setTimeout(r, 500)); invalidate(target); return dumpTree(target, signal, 0, { display }); },
    click: async (node) => {
      const point = center(node);
      const r = await shell(target, ["uitest", "uiInput", "click", String(point.x), String(point.y), ...(display === undefined ? [] : [String(display)])], signal, 15000);
      invariant(uiInputOk((r.stdout + r.stderr).trim(), r.code), "UI_ACTION_FAILED", "Automatic UI click failed");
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

/** One caller-owned, same-action observation. Never serialize the raw tree in a tool result. */
export interface ActionObservation { window?: number; display?: number; nodes?: UiNode[] }

export async function act(target: string, a: Action, signal?: AbortSignal, exactSnapshot = false, observation?: ActionObservation) {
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
  const scroll = a.action === "scroll" && a.selector ? a : undefined;
  let before: string | undefined;
  if (scroll) {
    const nodes = await dumpTree(target, signal, 0, { window: scoped, display: displayScope }), matches = select(nodes, scroll.selector!);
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
    if (!inputWindow.focused) checkExposedGesture(await dumpTree(target, signal, 0, { display: inputWindow.display }), scoped, points);
  }
  // A reference authorizes this one interaction on exactly the observed screen.
  const consent = exactSnapshot ? { accepted: [] as { text: string; kind: string }[] } : await acceptAgreements(target, signal, undefined, 0, displayScope);
  const completed = async (result: { performed: string; method?: string }) => {
    try {
      // Input preparation can have repopulated the cache before the final key or paste.
      invalidate(target);
      const settled = exactSnapshot ? undefined : await acceptAgreements(target, signal, undefined, 1000, displayScope);
      if (settled) consent.accepted.push(...settled.accepted);
      // Automatic setup observes a whole display. A window-specific result needs its own dump.
      let nodes = scoped === undefined ? settled?.nodes : undefined;
      let motion;
      if (scroll) {
        nodes ??= await dumpTree(target, signal, 0, { window: scoped, display: displayScope });
        const matches = select(nodes, scroll.selector!), node = matches.length === 1 ? matches[0] : undefined;
        motion = { selector: scroll.selector, status: !node ? "target_unresolved" : treeSignature(subtree(nodes, node.i)) !== before ? "changed" : "unchanged",
          scope: "selected-subtree", note: "Visible subtree change is evidence of motion, not proof of business correctness" };
      }
      signal?.throwIfAborted();
      if (nodes && observation && !exactSnapshot && scoped === observation.window && displayScope === observation.display) observation.nodes = nodes;
      return { ...result, ...(scroll ? { performed: "scroll", method: "bounded-swipe", motion } : {}), ...automaticResult(consent.accepted) };
    } catch (error) {
      throw new ToolError("UI_OBSERVATION_FAILED", "Action completed but its subsequent UI observation failed", {
        action_completed: true, performed: scroll ? "scroll" : result.performed, ...automaticResult(consent.accepted), observation_error: errorResult(error),
      }, "Inspect the UI before repeating this action");
    }
  };
  invalidate(target);
  if (a.action === "clear_text" || a.action === "input" && (!a.append || inputWindow)) {
    const clear = a.action === "clear_text" || !a.append;
    invariant((a.x === undefined) === (a.y === undefined), "INVALID_INPUT", "Clearing needs both x,y or neither");
    const focus = a.x !== undefined ? [["click", String(a.x), String(a.y), ...(inputWindow ? [String(inputWindow.display)] : [])]] : [];
    const secondary = inputWindow && inputWindow.display !== 0;
    const clearKeys = clear && !secondary ? [["keyEvent", "2072", "2017"], ["keyEvent", "2055"]] : [];
    for (const args of [...focus, ...clearKeys]) {
      const r = await shell(target, ["uitest", "uiInput", ...args], signal, 15000);
      invariant(uiInputOk((r.stdout + r.stderr).trim(), r.code), "UI_ACTION_FAILED", `Preparing the input field failed: ${r.stdout.trim()}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (args[0] === "click") {
        const setup = await acceptAgreements(target, signal, undefined, 1000, displayScope);
        consent.accepted.push(...setup.accepted);
        if (scoped !== undefined) await requireActionWindow(target, scoped, signal, { display: displayScope });
        if (setup.accepted.length && scoped !== undefined) {
          invariant(a.action === "clear_text" && a.selector, "UI_OBSERVATION_FAILED", "Input setup changed the UI. Select the field again");
          const nodes = await dumpTree(target, signal, 0, { window: scoped, display: displayScope });
          const field = requireMatch(select(nodes, a.selector), a.selector);
          if (!field.focused) {
            const point = center(field);
            const click = await shell(target, ["uitest", "uiInput", "click", String(point.x), String(point.y), String(inputWindow!.display)], signal, 15000);
            invariant(uiInputOk((click.stdout + click.stderr).trim(), click.code), "UI_ACTION_FAILED", "Cannot return focus to the requested field");
            await requireActionWindow(target, scoped, signal, { display: displayScope });
          }
        }
      }
    }
    if (clear && secondary) await withAgent(target, signal, async (call, driver) => {
      await call("Driver.triggerCombineKeys", driver, [2072, 2017, 0, inputWindow.display]);
      await call("Driver.triggerKey", driver, [2055, inputWindow.display]);
    });
  }
  if (a.action === "clear_text") return completed({ performed: a.action });
  if (a.action === "long_click" && a.durationMs !== undefined) {
    await timedLongClick(target, a.x, a.y, a.durationMs, signal);
    return { ...await completed({ performed: a.action, method: "uinput" }), duration_ms: a.durationMs };
  }
  if (a.action === "pinch" || a.action === "rotate") {
    await twoFingerGesture(target, a, inputWindow, signal);
    return completed({ performed: a.action, method: "uitest-agent" });
  }
  if (a.action === "scroll_start" || a.action === "scroll_end" || a.action === "scroll_find") {
    const match = a.to ? scrollTarget(a.to) : undefined;
    if (a.to && !match) {
      const element = await layoutScroll(target, a, a.to, signal);
      return { ...await completed({ performed: a.action, method: "uitest-layout" }), scroll_match: describe(element) };
    }
    await nativeScroll(target, a, match, signal);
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
      const { listDisplays } = await import("./displays.js");
      const display = (await listDisplays(target, true, signal)).displays.find(d => d.id === displayScope);
      invariant(display, "EVIDENCE_MISSING", "Cannot determine target display bounds");
      const size = a.direction === "left" || a.direction === "right" ? display.width : display.height;
      args.push(String(Math.max(1, Math.floor(size / 200))));
    }
    args.push(String(displayScope));
  }
  const result = await shell(target, [["uitest", "uiInput", ...args].join(" ")], signal, 30000);
  const out = (result.stdout + result.stderr).trim();
  invariant(uiInputOk(out, result.code), "UI_ACTION_FAILED", `uiInput ${a.action} failed: ${out.slice(0, 300)}`);
  return completed({ performed: a.action });
}

/** Stable signature of what is on screen (type, text, bounds of labelled/interactive nodes). */
export function treeSignature(nodes: UiNode[]) {
  const parts = nodes.filter((n) => n.text || n.clickable || n.key).map((n) => `${n.type}|${n.text}|${n.rect ? Object.values(n.rect).join(",") : ""}|${n.checked ?? ""}|${n.selected ?? ""}`);
  return crypto.createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/* ------------------------- non-ASCII text via uitest agent ------------------------- */

type AgentCall = (api: string, self: string, args: unknown[]) => Promise<unknown>;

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
  const { key, text, type, description, exact, text_match: match } = selector;
  invariant(selector.index === undefined, "INVALID_INPUT", "scroll_find to does not support index");
  invariant(text !== undefined || (exact === undefined && match === undefined), "INVALID_INPUT", "Text matching options require text");
  if (selector.xpath !== undefined || selector.regex !== undefined || selector.regex_flags !== undefined || selector.within || selector.id || selector.bundle) {
    select([], selector);
    return undefined;
  }
  const filters: { api: string; args: (string | number | boolean)[] }[] = [];
  if (key) filters.push({ api: "On.id", args: [key, 0] });
  if (type) filters.push({ api: "On.type", args: [type, 0] });
  if (text) filters.push({ api: "On.text", args: [text, { exact: 0, contains: 1, prefix: 2, suffix: 3 }[match ?? (exact ? "exact" : "contains")]] });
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
      const output = (result.stdout + result.stderr).trim();
      invariant(uiInputOk(output, result.code), "UI_ACTION_FAILED", `uiInput swipe failed: ${clip(output, 300)}`);
      sent++;
      await delay(500, undefined, { signal: budget });
    }
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) throw new ToolError("TIMEOUT", `Layout scroll exceeded ${milliseconds} ms`,
      { timeout_ms: milliseconds, action_completed: false, gesture_attempted: gestureAttempted, gestures: sent });
    throw error;
  }
}

async function nativeScroll(target: string, action: ContainerScroll, match: ReturnType<typeof scrollTarget>, signal?: AbortSignal) {
  const node = await resolveOne(target, action.selector, signal);
  invariant(node.scrollable && node.rect, "INVALID_INPUT", "The selected container must be visible and scrollable");
  const vertical = action.direction !== "left" && action.direction !== "right";
  const span = vertical ? node.rect.y2 - node.rect.y1 : node.rect.x2 - node.rect.x1;
  invariant(action.scrollOffset === undefined || action.scrollOffset * 2 < span, "UI_NO_BOUNDS", "Scroll offset leaves no room to scroll inside the container");
  let gestureAttempted = false;
  const budget = action.timeoutMs ?? nativeScrollBudget(action.action)!;
  const expires = performance.now() + budget;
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
  for (let attempt = 0; ; attempt++) {
    try {
      await withGestureAgent(target, action.action, perform, signal, Math.max(1, Math.ceil(expires - performance.now())));
      return;
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      if (error.code === "TIMEOUT")
        throw new ToolError("TIMEOUT", `UITest ${action.action} exceeded ${budget} ms`, { ...error.details, timeout_ms: budget, gesture_attempted: gestureAttempted },
          gestureAttempted ? "Observe the device before issuing another action; the native scroll may still be in progress" : undefined);
      // Reconnect once during selector binding. A scroll request may never be repeated after dispatch.
      if (attempt || gestureAttempted || signal?.aborted || performance.now() >= expires
        || !["UI_AGENT_CONNECTION", "UI_AGENT_CLOSED"].includes(error.code)) throw error;
    }
  }
}

async function withGestureAgent(target: string, action: string, perform: (call: AgentCall, driver: string, refs: string[], mark: () => void) => Promise<void>, signal?: AbortSignal, budgetMs = 22000) {
  const timeout = AbortSignal.timeout(budgetMs);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let injected = false;
  try {
    await withAgent(target, budget, async (call, driver) => {
      const refs = [driver];
      const clean = () => call("BackendObjectsCleaner", "", [...new Set(refs)]);
      try {
        await perform(call, driver, refs, () => { injected = true; });
      } catch (error) {
        // Object IDs are session-local. Closing the socket ends the session and a new connection can reuse the same IDs.
        const disconnected = error instanceof ToolError && ["UI_AGENT_CONNECTION", "UI_AGENT_CLOSED", "UI_AGENT_TIMEOUT"].includes(error.code);
        if (!budget.aborted && !disconnected) {
          try { await clean(); }
          catch (cleanup) {
            throw new ToolError("UI_AGENT_FAILED", "Could not release the gesture's UITest objects",
              { action_completed: injected, performed: action, cause: errorResult(error), cleanup: errorResult(cleanup) });
          }
        }
        throw error;
      }
      await clean();
    }, budgetMs);
  } catch (error) {
    if (injected) throw new ToolError("UI_OBSERVATION_FAILED", "Gesture completed before the connection failed",
      { action_completed: true, performed: action, cause: errorResult(error) });
    if (timeout.aborted && !signal?.aborted) throw new ToolError("TIMEOUT", `UITest ${action} exceeded ${budgetMs} ms`,
      { timeout_ms: budgetMs, action_completed: false });
    throw error;
  }
}

async function twoFingerGesture(target: string, action: Extract<Action, { action: "pinch" | "rotate" }>,
  window: Awaited<ReturnType<typeof requireActionWindow>> | undefined, signal?: AbortSignal) {
  const display = window?.display;
  const node = action.selector && (window
    ? requireMatch(select(await dumpTree(target, signal, 0, { window: action.window, display }), action.selector), action.selector)
    : await resolveOne(target, action.selector, signal));
  const screen = display === undefined ? (await deviceInfo(target, signal)).screen
    : (await (await import("./displays.js")).listDisplays(target, true, signal)).displays.find(d => d.id === display);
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
  if (window && !window.focused) checkExposedGesture(await dumpTree(target, signal, 0, { display }), action.window!, points.flat().map(({ x, y }) => [x, y]));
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

/** Connect to the uitest hypium agent (starting it if needed), create a Driver, run fn, clean up. */
async function withAgent(target: string, signal: AbortSignal | undefined, fn: (call: AgentCall, driver: string) => Promise<void>, rpcMs?: number) {
  const machine = (await shell(target, ["uname", "-m"], signal)).stdout.trim();
  const unix = machine !== "x86_64";
  const asset = unix ? "uitest_agent_v1.2.2.so" : "uitest_agent_v1.1.9.x86_64.so";
  const endpoint = unix ? "localabstract:uitest_socket" : "tcp:8012";
  const ready = async () => unix
    ? /@uitest_socket\s*$/m.test((await shell(target, ["cat", "/proc/net/unix"], signal)).stdout)
    : /[:.]8012\s+.*LISTEN/.test((await shell(target, ["netstat", "-an"], signal)).stdout);
  let remote: string | undefined;
  let forward: string | undefined;
  let socket: net.Socket | undefined;
  try {
    if (!(await ready())) {
      const name = `deveco-agent-${crypto.randomBytes(4).toString("hex")}.so`;
      remote = `/data/local/tmp/${name}`;
      await hdc(["-t", target, "file", "send", path.join(assetRoot, "resources/native/hypium", asset), remote], signal, 30000);
      await shell(target, ["uitest", "start-daemon", "singleness", "--extension-name", name], signal);
      const deadline = Date.now() + 5000;
      while (!(await ready())) {
        invariant(Date.now() < deadline, "UI_AGENT_START", "UiTest agent did not become ready");
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    const port = await new Promise<number>((resolve, reject) => {
      const server = net.createServer().listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
      });
      server.once("error", reject);
    });
    forward = `tcp:${port}`;
    await hdc(["-t", target, "fport", forward, endpoint], signal, 10000);
    socket = net.createConnection({ host: "127.0.0.1", port, ...(signal ? { signal } : {}) });
    // Keep resets between sequential calls from becoming unhandled process errors.
    socket.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      const connected = () => { socket!.off("error", failed); resolve(); };
      const failed = (error: Error) => { socket!.off("connect", connected); socket!.off("error", failed); reject(error); };
      socket!.once("connect", connected); socket!.once("error", failed);
    });
    const active = socket;
    const driver = await agentRpc(active, "Driver.create", "", [], signal);
    invariant(typeof driver === "string", "UI_AGENT_FAILED", "Invalid driver reference");
    await fn((api, self, args) => agentRpc(active, api, self, args, signal, rpcMs), driver);
  } finally {
    socket?.destroy();
    if (forward) await hdc(["-t", target, "fport", "rm", forward, endpoint], undefined, 5000, true).catch(() => {});
    if (remote) await shell(target, ["rm", "-f", remote], undefined, 5000).catch(() => {}); // awaited: the host may exit right after this call
  }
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

export function agentRpc(socket: net.Socket, api: string, self: string, args: unknown[], signal?: AbortSignal, timeoutMs = 15000): Promise<unknown> {
  signal?.throwIfAborted();
  if (socket.destroyed) return Promise.reject(new ToolError("UI_AGENT_CLOSED", "UiTest agent connection is closed; action was not sent"));
  return new Promise((resolve, reject) => {
    let raw = "";
    let settled = false;
    const decoder = new StringDecoder("utf8");
    const timer = setTimeout(() => done(new ToolError("UI_AGENT_TIMEOUT", "UiTest agent timed out")), timeoutMs);
    const done = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", failed);
      socket.off("close", closed);
      signal?.removeEventListener("abort", aborted);
      error ? reject(error) : resolve(value);
    };
    const failed = (error: Error) => done(new ToolError("UI_AGENT_CONNECTION", `UiTest agent ${api} disconnected; outcome is unknown`, { cause: error.message }, "Inspect the UI before another action; sent actions are never replayed automatically"));
    const closed = () => failed(new Error("socket closed"));
    const aborted = () => { done(new ToolError("CANCELLED", "UiTest agent call cancelled; sent action outcome may be unknown")); socket.destroy(); };
    const onData = (chunk: Buffer) => {
      raw += decoder.write(chunk);
      try {
        const reply = JSON.parse(raw) as { result?: unknown; exception?: unknown };
        if (reply.exception) done(new ToolError("UI_AGENT_FAILED", `${api} failed: ${JSON.stringify(reply.exception).slice(0, 300)}`));
        else done(undefined, reply.result);
      } catch { /* wait for more */ }
    };
    socket.on("data", onData);
    socket.once("error", failed);
    socket.once("close", closed);
    signal?.addEventListener("abort", aborted, { once: true });
    socket.write(JSON.stringify({ module: "com.ohos.devicetest.hypiumApiHelper", method: "callHypiumApi", params: { api, this: self, args, message_type: "hypium" }, request_id: crypto.randomUUID() }), (error) => { if (error) failed(error); });
  });
}

/* ------------------------------ assertions ------------------------------ */

async function observeUntil(target: string, selector: Selector, satisfied: (matches: UiNode[]) => boolean, timeoutMs: number,
  caller: AbortSignal | undefined, scope: { window?: number; bundle?: string; display?: number }, autoAccept = false) {
  const accepted: { text: string; kind: string }[] = [];
  const deadline = performance.now() + timeoutMs;
  const budget = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = caller && budget ? AbortSignal.any([caller, budget]) : caller ?? budget;
  const timeout = () => new ToolError("TIMEOUT", `UI observation exceeded ${timeoutMs} ms`);
  try {
    for (;;) {
      signal?.throwIfAborted();
      let nodes = await dumpTree(target, signal, 0, scope);
      signal?.throwIfAborted();
      if (autoAccept) {
        const consent = await acceptAgreements(target, signal, nodes, 0, scope.display);
        nodes = consent.nodes ?? nodes;
        accepted.push(...consent.accepted);
      }
      const matches = select(nodes, selector), done = satisfied(matches);
      const remaining = deadline - performance.now();
      signal?.throwIfAborted();
      if (budget && remaining <= 0) throw timeout();
      if (done || remaining <= 400) {
        const context = done || matches.length ? {} : await missingUiContext(target, scope, signal);
        if (!done && budget) await delay(Math.max(0, deadline - performance.now()), undefined, { signal: caller });
        return { matches, accepted, context };
      }
      await delay(400, undefined, { signal });
    }
  } catch (error) {
    caller?.throwIfAborted();
    if (budget?.aborted && !(error instanceof ToolError && error.code === "PROCESS_CLEANUP_FAILED")) throw timeout();
    throw error;
  }
}

export async function waitFor(target: string, selector: Selector, state: "visible" | "hidden", timeoutMs: number, signal?: AbortSignal, autoAccept = false, scope: { window?: number; bundle?: string; display?: number } = {}) {
  const satisfied = (matches: UiNode[]) => state === "visible" ? matches.length > 0 : matches.length === 0;
  const { matches, accepted, context } = await observeUntil(target, selector, satisfied, timeoutMs, signal, scope, autoAccept);
  return { passed: satisfied(matches), state, matches: matches.slice(0, 3).map(describe), ...automaticResult(accepted), ...context };
}

interface FindOptions { window?: number; bundle?: string; display?: number; timeout_ms?: number; limit?: number; offset?: number }

function matchPage(matches: UiNode[], offset: number, limit: number) {
  return { count: matches.length, matches: matches.slice(offset, offset + limit).map(describe),
    next_offset: offset + limit < matches.length ? offset + limit : null };
}

export async function findElements(target: string, selector: Selector, options: FindOptions, signal: AbortSignal) {
  const { matches, context } = await observeUntil(target, selector, (matches) => matches.length > 0, options.timeout_ms ?? 0, signal, options);
  return { ...matchPage(matches, options.offset ?? 0, options.limit ?? 20), timed_out: !matches.length && !!options.timeout_ms,
    scope: { window: options.window, bundle: options.bundle, display: options.display }, ...context };
}

export async function findOnSnapshot(target: string, selectors: Selector[], options: FindOptions, signal: AbortSignal) {
  const scope = { window: options.window, bundle: options.bundle, display: options.display };
  const nodes = await dumpTree(target, signal, 0, scope);
  const results = [];
  for (const selector of selectors) {
    await yieldToLoop(undefined, { signal });
    results.push(matchPage(select(nodes, selector), options.offset ?? 0, options.limit ?? 1));
  }
  const context = results.some(row => !row.count) ? await missingUiContext(target, scope, signal) : {};
  return { results, scope, ...context };
}

export function describe(n: UiNode) {
  return { node: n.i, type: n.type, text: n.text || undefined, key: n.key ?? undefined, bounds: n.rect ? [n.rect.x1, n.rect.y1, n.rect.x2, n.rect.y2] : undefined, clickable: n.clickable ?? undefined };
}

/**
 * One node for a selector, the same rule for ui act and act steps: a single match, the single
 * clickable one, an explicit index, or - when every match carries the same label (a section title
 * repeated on a card, a tab label and its column) - the top-most. Undefined when still ambiguous. Pure.
 */
export function pickMatch(matches: UiNode[], selector: Selector) {
  if (matches.length === 1 || selector.index !== undefined) return matches[0];
  const clickable = matches.filter((m) => m.clickable);
  if (clickable.length === 1) return clickable[0];
  if (matches.length > 1 && matches.every((m) => m.text === matches[0]!.text))
    return matches.reduce((best, node) => (node.rect!.y1 - best.rect!.y1 || node.rect!.x1 - best.rect!.x1) < 0 ? node : best);
  return undefined;
}

/** Resolve a selector to exactly one node (or explain ambiguity). */
export async function resolveOne(target: string, selector: Selector, signal?: AbortSignal) {
  const cached = cache.get(target)?.nodes;
  const nodes = await dumpTree(target, signal, 1500);
  let matches = select(nodes, selector);
  if (!matches.length && nodes === cached) {
    if (cache.get(target)?.nodes === cached) invalidate(target);
    matches = select(await dumpTree(target, signal), selector);
  }
  return requireMatch(matches, selector);
}

export function requireMatch(matches: UiNode[], selector: Selector) {
  invariant(matches.length > 0, "UI_NOT_FOUND", "No element matches the selector", { selector },
    "Call ui observe to see current elements; the page may still be loading");
  const hit = pickMatch(matches, selector);
  if (!hit) throw new ToolError("UI_AMBIGUOUS", `${matches.length} elements match; refine selector or pass index`, { candidates: matches.slice(0, 8).map(describe) });
  return hit;
}

export async function saveTree(nodes: UiNode[]) {
  return saveArtifact(JSON.stringify(nodes), "application/json");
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
  const result = await shell(target, ["param", "get", "ohos.qemu.hvd.name"], signal, 8000);
  invariant(result.code === 0, "UI_RECORD_FAILED", "Cannot identify recording target", { output: result.stdout + result.stderr });
  const name = result.stdout.trim();
  if (!name || /not found|not exist|invalid|fail|error/i.test(name)) {
    invariant(!/^(?:127\.0\.0\.1|localhost|\[::1\]):/.test(target), "UI_RECORD_FAILED", "Emulator identity is unavailable; recording was not toggled");
    return { kind: "device", id: target };
  }
  const { run } = await import("../core/proc.js");
  const { toolCommand } = await import("../core/toolchain.js");
  const listed = await run(toolCommand("emulator", ["-list", "-details"]), { signal, timeoutMs: 30000 });
  let entries: { name?: string; uuid?: string }[];
  try { entries = JSON.parse(listed.stdout); }
  catch { throw new ToolError("UI_RECORD_FAILED", "Cannot read emulator UUID; recording was not toggled", { output: listed.stdout + listed.stderr }); }
  invariant(Array.isArray(entries), "UI_RECORD_FAILED", "Emulator identity list is invalid");
  const matches = entries.filter((e) => e.name === name && e.uuid);
  invariant(matches.length === 1, "UI_RECORD_FAILED", "Cannot uniquely identify the emulator instance", { target, name });
  return { kind: "emulator", id: matches[0]!.uuid!, name };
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

export async function stopRecording(target: string, options: { discard?: boolean; external?: boolean; save_path?: string } = {}, signal?: AbortSignal) {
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
  let failure: unknown;
  try {
    const exported = await shell(target, ["mediatool", "recv", uri, staging], signal, 120000);
    invariant(exported.code === 0 && exported.stdout.includes(staging) && !/\[FAIL\]|\berror\b/i.test(exported.stdout + exported.stderr), "UI_RECORD_FAILED", `Export failed: ${(exported.stdout + exported.stderr).trim().slice(0, 400)}`,
      { file: current.name, uri }, "Session retained; no video recovered. An unreadable or empty source is not proof that media export is unsupported. Inspect recorder/media logs before retrying; discard=true explicitly releases the receipt");
    await hdc(["-t", target, "file", "recv", staging, local], signal, 120000);
    invariant(await mp4Video(local, signal), "UI_RECORD_FAILED", "Export is not a finalized MP4 video; recording session retained");
  } catch (error) {
    failure = error;
  }
  try {
    const cleaned = await shell(target, ["rm", "-f", staging], undefined, 5000); // cleanup must survive caller cancellation
    invariant(cleaned.code === 0 && !/fail|error|denied/i.test(cleaned.stdout + cleaned.stderr), "UI_RECORD_FAILED", "Cannot remove recording staging file", { staging, output: cleaned.stdout + cleaned.stderr });
  } catch (error) {
    failure = failure ? new ToolError("UI_RECORD_FAILED", "Recording export and staging cleanup both failed; session retained", { export: errorResult(failure), cleanup: errorResult(error), staging }) : error;
  }
  if (failure) { fs.rmSync(local, { force: true }); throw failure; }
  const copy = options.save_path ? await saveCopy(local, options.save_path) : undefined;
  const artifact = await commitArtifact(id, local, "video/mp4");
  await setSession(target, undefined, current.name);
  return { saved: copy ?? local, bytes: artifact.bytes, seconds: Math.round((Date.now() - current.started) / 1000), artifact_id: artifact.artifact_id };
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

/** Container sanity check; codec playback is verified separately on the target environment. */
export async function mp4Video(file: string, signal?: AbortSignal) {
  const handle = await fs.promises.open(file, "r");
  try {
    const header = Buffer.allocUnsafe(16), metadata = Buffer.allocUnsafe(65536);
    const { size: length } = await handle.stat();
    let format = false, samples = false, video = false;
    const read = async (buf: Buffer, size: number, offset: number) => {
      let total = 0;
      while (total < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buf, total, size - total, offset + total);
        if (!bytesRead) return false;
        total += bytesRead;
      }
      return true;
    };
    for (let offset = 0; offset < length;) {
      if (length - offset < 8 || !await read(header, Math.min(16, length - offset), offset)) return false;
      let size = header.readUInt32BE(0), headerBytes = 8;
      if (size === 1) {
        if (length - offset < 16) return false;
        const extended = header.readBigUInt64BE(8);
        if (extended > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        size = Number(extended); headerBytes = 16;
      }
      if (size === 0) size = length - offset;
      if (size < headerBytes || size > length - offset) return false;
      const end = offset + size, type = header.toString("ascii", 4, 8);
      if (type === "ftyp") format = true;
      if (type === "mdat" && size > headerBytes) samples = true;
      if (type === "moov" && !video) {
        for (let pos = offset + headerBytes; end - pos >= 4;) {
          const n = Math.min(metadata.length, end - pos);
          if (!await read(metadata, n, pos)) return false;
          if (metadata.subarray(0, n).includes("vide")) { video = true; break; }
          if (pos + n === end) break;
          pos += n - 3; // A video handler marker may straddle chunks.
        }
      }
      offset = end;
    }
    signal?.throwIfAborted();
    return format && samples && video && (await handle.stat()).size === length;
  } finally { await handle.close(); }
}
