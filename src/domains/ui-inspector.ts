// ArkUI hidumper format and field mappings adapted from DevEco CLI 1c0955d.
// Copyright (c) 2026 Huawei Device Co., Ltd. SPDX-License-Identifier: Apache-2.0
// Modified to validate a flat, paginatable tree and leave device debug settings untouched.
import { invariant, ToolError } from "../core/errors.js";
import { shell } from "./device.js";
import { markCovers } from "./ui-visibility.js";
import { listWindows, parseWindows, type Selector, type UiNode, type WindowInfo } from "./ui.js";

export type Source = { file: string; line: number; column: number; packageName: string };
interface InspectorNode {
  index: number;
  parent: number | null;
  depth: number;
  type: string;
  childCount: number;
  id?: string;
  debugLine?: Source;
  accessibilityOptions?: Record<string, string | boolean>;
  [field: string]: string | number | boolean | Source | Record<string, string | boolean> | null | undefined;
}

function source(value: string): Source {
  let raw;
  try { raw = JSON.parse(value); }
  catch { throw new ToolError("DEVICE_OUTPUT_INVALID", "Invalid inspector debugLine JSON"); }
  const match = typeof raw?.$line === "string" && /^(.+)\((\d+)[.:](\d+)\)$/.exec(raw.$line);
  invariant(match && Number.isSafeInteger(+match[2]!) && Number.isSafeInteger(+match[3]!) &&
    typeof raw.$packageName === "string", "DEVICE_OUTPUT_INVALID", "Invalid inspector source location");
  return { file: match[1]!, line: +match[2]!, column: +match[3]!, packageName: raw.$packageName };
}

const fields = new Map(Object.entries({
  compid: "id", text: "text", hint: "hint", accessibilityText: "accessibilityText",
  accessibilityLevel: "accessibilityLevel", accessibilityRole: "accessibilityRole",
  accessibilityCustomRole: "accessibilityCustomRole",
  debugLine: "debugLine", ID: "accessibilityId", top: "top", left: "left", width: "width", height: "height",
  childTree: "childTree", visible: "visible", clickable: "clickable", longclickable: "longClickable",
  checkable: "checkable", scrollable: "scrollable", checked: "checked",
  accessibilityGroup: "accessibilityGroup", accessibilitySelected: "accessibilitySelected",
}));
const numeric = new Set(["ID", "top", "left", "width", "height", "childTree"]);
// API 26 prints newlines in these values literally. A bare line belongs to the
// value only when the next field resumes the expected layout at the same indent.
const continuationEnd = new Map([["hint", "childTree"], ["text", "accessibilityText"], ["accessibilityText", "accessibilityGroup"]]);
const attribute = /^(?:\|\s*)?([a-zA-Z]\w*)\s*:\s?(.*)$/;
const flags = new Set(["visible", "clickable", "longclickable", "checkable", "scrollable", "checked", "accessibilityGroup", "accessibilitySelected"]);

const optionKeys = new Set(["accessibilityTextPreferred", "stateControllerByType", "stateControllerByInspector",
  "actionControllerByType", "actionControllerByInspector"]);
interface Frame {
  node: InspectorNode; indent: number; remaining: number; seen: Set<string>;
  options?: { indent: number; sameIndent?: boolean };
}

/** Validate the entire tree before filtering. A truncated subtree must never appear complete. */
export function parseInspector(raw: string) {
  const nodes: InspectorNode[] = [];
  const stack: Frame[] = [];
  let bundle: string | undefined, warning = false;
  const close = () => {
    const entry = stack.pop()!;
    invariant(entry.remaining === 0, "DEVICE_OUTPUT_INVALID", "Incomplete inspector tree", { index: entry.node.index, missing_children: entry.remaining });
  };
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!, content = line.trimStart(), indent = line.length - content.length;
    if (!content) continue;
    if (content.startsWith("|->")) {
      const header = content.slice(3).trim(), marker = header.lastIndexOf("childSize:");
      const type = header.slice(0, marker).trimEnd(), count = header.slice(marker + "childSize:".length);
      invariant(type && marker > 0 && /\s/.test(header[marker - 1]!) && /^\d+$/.test(count) && Number.isSafeInteger(Number(count)),
        "DEVICE_OUTPUT_INVALID", "Malformed inspector node");
      invariant(nodes.length < 100000, "UI_TREE_TOO_LARGE", "Inspector tree exceeds 100000 nodes");
      while (stack.length && stack.at(-1)!.indent >= indent) close();
      const parent = stack.at(-1);
      invariant(parent || !nodes.length, "DEVICE_OUTPUT_INVALID", "Unexpected second root in inspector dump");
      if (parent) invariant(parent.remaining-- > 0, "DEVICE_OUTPUT_INVALID", "Inspector returned extra children");
      const node: InspectorNode = { index: nodes.length, parent: parent?.node.index ?? null, depth: stack.length + 1, type, childCount: Number(count) };
      nodes.push(node);
      stack.push({ node, indent, remaining: node.childCount, seen: new Set() });
      continue;
    }
    const current = stack.at(-1);
    if (!current) {
      const name = /^bundleName\s*:\s*(\S+)/i.exec(content)?.[1];
      if (name) {
        invariant(!bundle || bundle === name, "DEVICE_OUTPUT_INVALID", "Conflicting inspector bundle headers");
        bundle = name;
      }
      continue;
    }
    const field = attribute.exec(content);
    if (!field || (!content.startsWith("|") && indent <= current.indent)) { warning = true; continue; }
    const key = field[1]!, dest = fields.get(key);
    let value = field[2]!;
    const end = continuationEnd.get(key);
    if (end && indent > 0 && !content.startsWith("|")) {
      let next = i + 1;
      while (next < lines.length && !/^[\s|]/.test(lines[next]!) && !attribute.test(lines[next]!)) next++;
      const resume = lines[next];
      if (next > i + 1 && resume && resume.length - resume.trimStart().length === indent &&
          attribute.exec(resume.trimStart())?.[1] === end) {
        value += "\n" + lines.slice(i + 1, next).join("\n");
        i = next - 1;
      }
    }
    if (key === "accessibilityOptions") {
      if (current.node.accessibilityOptions) { warning = true; continue; }
      current.node.accessibilityOptions = {};
      current.options = { indent };
      continue;
    }
    // SDK versions print options either as siblings or as a nested block.
    const options = current.options;
    if (!dest && options && indent >= options.indent) {
      options.sameIndent ??= indent === options.indent;
      if (indent > options.indent || options.sameIndent || optionKeys.has(key)) {
        const map = current.node.accessibilityOptions!;
        if (Object.hasOwn(map, key) || ["prototype", "constructor"].includes(key)) warning = true;
        else if (key !== "accessibilityTextPreferred") map[key] = value;
        else if (/^(?:true|false|0|1)$/.test(value.trim())) map[key] = ["true", "1"].includes(value.trim());
        else warning = true;
        continue;
      }
    }
    current.options = undefined;
    if (!dest) continue;
    if (current.seen.has(dest) || (dest === "id" && current.seen.has("text"))) { warning = true; continue; }
    current.seen.add(dest);
    if (!value) continue;
    if (key === "debugLine") current.node.debugLine = source(value);
    else if (numeric.has(key)) {
      if (value.trim() && Number.isFinite(Number(value))) current.node[dest] = Number(value);
      else warning = true;
    } else if (flags.has(key)) {
      if (/^(?:true|false|0|1)$/.test(value.trim())) current.node[dest] = ["true", "1"].includes(value.trim());
      else warning = true;
    } else current.node[dest] = value;
  }
  while (stack.length) close();
  invariant(nodes.length, "EVIDENCE_MISSING", "No inspector nodes returned", undefined,
    "Check the foreground app and ArkUI debug support. Device settings were left unchanged. Use ui tree for accessibility nodes.");
  return { nodes, bundle, warning };
}

interface InspectorOptions { window?: number; display?: number; bundle?: string; node?: string; depth?: number; offset?: number; limit?: number }
function inspectorWindow(windows: WindowInfo[], options: InspectorOptions) {
  const matches = windows.filter(w => w.visible && (options.display === undefined || options.display === w.display)
    && (options.window === undefined ? w.focused : w.id === options.window));
  invariant(matches.length === 1, matches.length ? "WINDOW_AMBIGUOUS" : "EVIDENCE_MISSING",
    "Inspector needs one visible window", { matches: matches.map(w => ({ window: w.id, display: w.display })) },
    "Call ui windows and pass a window and display.");
  return matches[0]!;
}

export function inspectorPage(raw: string, options: InspectorOptions) {
  const { nodes, bundle, warning } = parseInspector(raw);
  invariant(!options.bundle || options.bundle === bundle, "EVIDENCE_MISSING", "Inspector bundle does not match the selected app", { expected: options.bundle, observed: bundle });
  const filtered = nodes.filter(n => (!options.depth || n.depth <= options.depth) && (options.node === undefined || options.node === n.id));
  const offset = options.offset ?? 0, page = filtered.slice(offset, offset + (options.limit ?? 80));
  const has_debug_line = nodes.some(n => n.debugLine !== undefined);
  return {
    bundle, geometry_unit: "px", has_debug_line, total_nodes: nodes.length, matched_nodes: filtered.length, nodes: page,
    ...(offset + page.length < filtered.length ? { next_offset: offset + page.length } : {}),
    ...(warning ? { warning: "Unsupported, duplicate or multiline fields detected. Some values may be incomplete." } : {}),
    ...(!has_debug_line ? { hint: "No structured source positions in this dump. Check that the app was built with debug_line and the device supports it." } : {}),
  };
}

const windowsCommand = "hidumper -s WindowManagerService -a -a && echo WINDOWS_DONE";
function windowTable(text: string) {
  const receipt = text.split(/\r?\nWINDOWS_DONE(?:\r?\n|$)/);
  invariant(receipt.length === 2 && !receipt[1]!.trim(), "DEVICE_OUTPUT_INVALID", "Missing or ambiguous window receipt");
  return parseWindows(receipt[0]!);
}

/** One command reads the component tree followed by a new foreground ownership receipt. */
async function inspectedTree(target: string, win: WindowInfo, identify: (windows: WindowInfo[]) => WindowInfo | undefined, signal?: AbortSignal) {
  const result = await shell(target, [`hidumper -s WindowManagerService -a "-w ${win.id} -inspector" && echo INSPECTION_DONE && ${windowsCommand}`], signal);
  signal?.throwIfAborted();
  invariant(!/unknown option\s*:?[^\r\n]*-inspector\b/i.test(result.stdout + "\n" + result.stderr),
    "CAPABILITY_UNAVAILABLE", "Device does not support ArkUI inspector", undefined, "Use ui tree for accessibility nodes.");
  const parts = result.stdout.split(/\r?\nINSPECTION_DONE\r?\n/);
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && parts.length === 2, "DEVICE_OUTPUT_INVALID",
    "Inspector failed or its output was truncated", { exit_code: result.code, truncated: result.truncated });
  const current = identify(windowTable(parts[1]!));
  invariant(current && current.id === win.id && current.type === win.type && current.pid === win.pid && current.display === win.display &&
    current.bounds?.join() === win.bounds?.join(), "EVIDENCE_MISSING", "Window changed during inspection");
  return parts[0]!;
}

export async function inspectWindow(target: string, options: InspectorOptions, signal: AbortSignal) {
  const identify = (windows: WindowInfo[]) => inspectorWindow(windows, options);
  const win = identify(await listWindows(target, true, signal));
  const page = inspectorPage(await inspectedTree(target, win, identify, signal), options);
  return { window: win.id, display: win.display, pid: win.pid, ...page };
}

/** Use geometry and debug lines from a single, ownership-checked inspector dump. */
export async function inspectLayout(target: string, options: InspectorOptions & { min_target_vp?: number; strict_targets?: boolean; text_checks?: boolean; bar_checks?: boolean }, signal: AbortSignal) {
  const identify = (windows: WindowInfo[]) => inspectorWindow(windows, options);
  const windows = await listWindows(target, true, signal);
  const win = identify(windows);
  invariant(win.bounds && win.bounds[0] === 0 && win.bounds[1] === 0 && win.bounds[2]! > 0 && win.bounds[3]! > 0,
    "EVIDENCE_MISSING", "Source layout requires an origin-aligned window with measured bounds");
  const tree = parseInspector(await inspectedTree(target, win, identify, signal));
  invariant(!tree.warning && tree.bundle && (!options.bundle || tree.bundle === options.bundle),
    "EVIDENCE_MISSING", "Incomplete inspector attributes or unexpected application");
  const { checkLayout, barEvidence } = await import("./layout.js");
  const { deviceScreen } = await import("./device.js");
  const { screen, density } = await deviceScreen(target, signal, win.display);
  const hidden = new Set<number>();
  let unmeasured = 0;
  const nodes = tree.nodes.map(n => {
    if (n.visible === false || n.parent !== null && hidden.has(n.parent)) hidden.add(n.index);
    const { left, top, width, height } = n;
    const rect = typeof left === "number" && typeof top === "number" && typeof width === "number" && typeof height === "number" && width >= 0 && height >= 0
      ? { x1: left, y1: top, x2: left + width, y2: top + height } : null;
    if (!hidden.has(n.index) && (n.text || n.clickable) && (!rect || n.visible !== true)) unmeasured++;
    return { i: n.index, type: n.type, parent: n.parent, key: n.id ?? null, clickable: n.clickable === true,
      visible: n.visible === true && !hidden.has(n.index), text: typeof n.text === "string" ? n.text : "", source: n.debugLine, rect };
  });
  markCovers(nodes);
  const bars = options.bar_checks ? barEvidence(windows, screen, { display: win.display, window: win.id }, nodes, "inspector") : undefined;
  const report = checkLayout(nodes, { w: win.bounds[2]!, h: win.bounds[3]! }, { bars, density, text_checks: options.text_checks, strict_targets: options.strict_targets, min_target_vp: options.min_target_vp });
  return { window: win.id, display: win.display, bundle: tree.bundle, reader: "inspector", unmeasured,
    has_debug_line: nodes.some(n => n.source), ...report, passed: report.passed && !unmeasured };
}

// Visible component queries only. Accessibility IDs, actions and absence assertions require UITest.
function supportsInspector(selector: Selector) {
  return !!(selector.key || selector.text || selector.regex?.text || selector.regex?.key) &&
    Object.keys(selector).every(key => ["bundle","key","text","text_match","type","clickable","regex","regex_flags","xpath"].includes(key)) &&
    Object.keys(selector.regex ?? {}).every(key => ["text","key","type","bundle"].includes(key)) &&
    (!selector.xpath || /^\/\/(?:\*|[\w.-]+)(?:\[@(?:key|text|type|clickable|bundle)(?:=(?:'[^']*'|"[^"]*"))?\])*$/.test(selector.xpath));
}

export async function visibleReader(target: string, selectors: Selector[], bundle: string, signal?: AbortSignal) {
  if (!selectors.every(s => supportsInspector(s) && (!s.bundle || s.bundle === bundle))) return;
  invariant(/^[\w][\w.]*$/.test(bundle), "INVALID_INPUT", "Invalid UI bundle");
  const result = await shell(target, [`param get const.ohos.apiversion && { pidof ${bundle} || [ "$?" = 1 ] && echo; } && ${windowsCommand}`], signal);
  signal?.throwIfAborted();
  const [api, pids] = result.stdout.split(/\r?\n/).map(line => line.trim());
  invariant(result.code === 0 && !result.truncated && !result.stderr.trim() && api && /^\d+$/.test(api) &&
    pids !== undefined && (!pids || /^[1-9]\d*(?:\s+[1-9]\d*)*$/.test(pids)), "DEVICE_OUTPUT_INVALID", "Invalid inspector preflight");
  const identify = (windows: WindowInfo[]) => {
    const own = windows.filter(w => w.visible && w.display === 0 && String(w.pid) === pids);
    const win = own[0];
    if (own.length !== 1 || !win?.focused || win.type !== 1 || !win.bounds ||
      win.bounds[0] !== 0 || win.bounds[1] !== 0 || windows.some(w => w.visible && w.type === 2110)) return;
    return win;
  };
  const win = identify(windowTable(result.stdout));
  if (+api < 26 || !win?.bounds) return;
  const [, , width, height] = win.bounds;
  invariant(width && height && width > 0 && height > 0, "DEVICE_OUTPUT_INVALID", "Invalid window dimensions");
  return async () => {
    const raw = await inspectedTree(target, win, identify, signal);
    const tree = parseInspector(raw);
    invariant(tree.bundle === bundle, "EVIDENCE_MISSING", "Inspector returned a different application");
    invariant(!tree.warning, "DEVICE_OUTPUT_INVALID", "Incomplete ArkUI component attributes");
    const nodes: UiNode[] = [];
    for (const n of tree.nodes) {
      const { left, top, width: w, height: h } = n;
      const rect = typeof left === "number" && typeof top === "number" && typeof w === "number" && typeof h === "number"
        ? { x1: Math.max(0, left), y1: Math.max(0, top), x2: Math.min(width, left + w), y2: Math.min(height, top + h) } : null;
      nodes.push({ i: n.index, parent: n.parent, depth: n.depth, id: null, type: n.type, key: n.id ?? null,
        text: typeof n.text === "string" ? n.text : "", rect, clickable: typeof n.clickable === "boolean" ? n.clickable : null,
        visible: n.visible === true && (n.parent === null || nodes[n.parent]?.visible !== false),
        enabled: null, checked: null, selected: null, focused: null, page: null, bundle, window: String(win.id) });
    }
    return markCovers(nodes);
  };
}
