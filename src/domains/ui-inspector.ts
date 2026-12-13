// ArkUI hidumper format and field mappings adapted from DevEco CLI 1c0955d.
// Copyright (c) 2026 Huawei Device Co., Ltd. SPDX-License-Identifier: Apache-2.0
// Modified to validate a flat, paginatable tree and leave device debug settings untouched.
import { invariant } from "../core/errors.js";
import { shell } from "./device.js";
import { listWindows, type WindowInfo } from "./ui.js";

type Source = { file: string; line: number; column: number; packageName: string };
interface InspectorNode {
  index: number;
  parent: number | null;
  depth: number;
  type: string;
  childCount: number;
  id?: string;
  debugLine?: Source | string;
  accessibilityOptions?: Record<string, string | boolean>;
  [field: string]: string | number | boolean | Source | Record<string, string | boolean> | null | undefined;
}

function source(value: string): Source | string {
  try {
    const raw = JSON.parse(value);
    if (typeof raw?.$line === "string" && typeof raw.$packageName === "string") {
      const m = /^(.+)\((\d+)[.:](\d+)\)$/.exec(raw.$line);
      if (m && Number.isSafeInteger(+m[2]!) && Number.isSafeInteger(+m[3]!))
        return { file: m[1]!, line: +m[2]!, column: +m[3]!, packageName: raw.$packageName };
    }
  } catch { /* Older systems can return plain text. Keep it as evidence. */ }
  return value;
}

const fields = new Map(Object.entries({
  compid: "id", text: "text", hint: "hint", accessibilityText: "accessibilityText",
  accessibilityLevel: "accessibilityLevel", accessibilityRole: "accessibilityRole",
  accessibilityCustomRole: "accessibilityCustomRole", accessbilityCustomRole: "accessibilityCustomRole",
  debugLine: "debugLine", ID: "accessibilityId", top: "top", left: "left", width: "width", height: "height",
  childTree: "childTree", visible: "visible", clickable: "clickable", longclickable: "longClickable",
  checkable: "checkable", scrollable: "scrollable", checked: "checked",
  accessibilityGroup: "accessibilityGroup", accessibilitySelected: "accessibilitySelected",
}));
const numeric = new Set(["ID", "top", "left", "width", "height", "childTree"]);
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
  for (const line of raw.split(/\r?\n/)) {
    const content = line.trimStart(), indent = line.length - content.length;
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
    const field = /^(?:\|\s*)?([a-zA-Z]\w*)\s*:\s?(.*)$/.exec(content);
    if (!field || (!content.startsWith("|") && indent <= current.indent)) { warning = true; continue; }
    const key = field[1]!, value = field[2]!, dest = fields.get(key);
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
export function inspectorWindow(windows: WindowInfo[], options: InspectorOptions) {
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
  const has_debug_line = nodes.some(n => typeof n.debugLine === "object");
  return {
    bundle, geometry_unit: "px", has_debug_line, total_nodes: nodes.length, matched_nodes: filtered.length, nodes: page,
    ...(offset + page.length < filtered.length ? { next_offset: offset + page.length } : {}),
    ...(warning ? { warning: "Unsupported, duplicate or multiline fields detected. Some values may be incomplete." } : {}),
    ...(!has_debug_line ? { hint: "No structured source positions in this dump. Check that the app was built with debug_line and the device supports it." } : {}),
  };
}

export async function inspectWindow(target: string, options: InspectorOptions, signal: AbortSignal) {
  const readWindow = async () => inspectorWindow(await listWindows(target, true, signal), options);
  const win = await readWindow();
  const result = await shell(target, ["hidumper", "-s", "WindowManagerService", "-a", `-w ${win.id} -inspector`], signal, 30000);
  invariant(!/unknown option\s*:?[^\r\n]*-inspector\b/i.test(result.stdout + "\n" + result.stderr),
    "CAPABILITY_UNAVAILABLE", "Device does not support ArkUI inspector", undefined, "Use ui tree for accessibility nodes.");
  invariant(result.code === 0 && !result.truncated, "DEVICE_OUTPUT_INVALID", "Inspector failed or its output was truncated", { exit_code: result.code, truncated: result.truncated });
  const page = inspectorPage(result.stdout, options);
  const current = await readWindow();
  invariant(current.id === win.id && current.pid === win.pid && current.display === win.display,
    "EVIDENCE_MISSING", "Window changed during inspection. Retry on a stable screen.");
  return { window: win.id, display: win.display, pid: win.pid, ...page };
}
