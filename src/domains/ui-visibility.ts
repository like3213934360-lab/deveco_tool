import { invariant } from "../core/errors.js";
import type { UiNode } from "./ui.js";

export type Cover = { node: number; type: string; extent: "full" | "center" };
type Item = Pick<UiNode, "i" | "parent" | "rect" | "type" | "visible" | "clickable"> &
  Partial<Pick<UiNode, "window" | "bundle" | "attributes" | "covered_by" | "depth" | "enabled" | "focused">>;
const modal = /^(SheetPage|SheetWrapper|Dialog|AlertDialog|CustomDialog|ActionSheet|Menu|Popup)$/;

export function focusedWindow(nodes?: UiNode[]) {
  return nodes?.find(n => n.focused && n.window && n.visible !== false && !n.covered_by);
}

/** Both SDK readers emit preorder. A later modal can intercept an earlier sibling's
 * tap, never a child of its own. A transparent wrapper only blocks input. */
export function foregroundLayers<T extends Item>(nodes: T[]) {
  const layers = new Map<string, T>();
  const keyboards = new Map<string, T>();
  for (const node of nodes) {
    if (!node.window || node.visible === false || !node.rect || node.rect.x2 <= node.rect.x1 || node.rect.y2 <= node.rect.y1) continue;
    if (/inputmethod/i.test(node.bundle ?? "")) {
      // IME roots can be full-screen and transparent above the keyboard. Bound
      // the blocking region by actual interactive descendants, never that root.
      if (node.clickable && node.enabled !== false) {
        const prior = keyboards.get(node.window);
        if (!prior) keyboards.set(node.window, { ...node, type: "InputMethod", rect: { ...node.rect } });
        else {
          const r = prior.rect!;
          r.x1 = Math.min(r.x1, node.rect.x1); r.y1 = Math.min(r.y1, node.rect.y1);
          r.x2 = Math.max(r.x2, node.rect.x2); r.y2 = Math.max(r.y2, node.rect.y2);
        }
      }
      continue;
    }
    const system = /(?:permissionmanager|permissiondialog|notificationdialog|usb(?:dialog|manager)|securitydialog)/i.test(node.bundle ?? "");
    const active = node.focused === true || node.attributes?.focused === true || node.attributes?.focused === "true";
    if (!system && !(active && /^(root|WindowScene|Dialog|AlertDialog|Popup)$/i.test(node.type))) continue;
    const prev = layers.get(node.window);
    if (!prev) layers.set(node.window, node);
  }
  return [...layers.values(), ...keyboards.values()];
}

export function markCovers<T extends Item>(nodes: T[]): T[] {
  const foreground = foregroundLayers(nodes);
  if (!foreground.length && !nodes.some(n => modal.test(n.type))) return nodes;
  const layers = new Map<string, Item[]>(), last = new Map<number, number>();
  for (let j = nodes.length - 1; j >= 0; j--) {
    const node = nodes[j]!, r = node.rect;
    const end = last.get(node.i) ?? node.i;
    if (node.parent !== null && !last.has(node.parent)) last.set(node.parent, end);
    if (!r || r.x2 <= r.x1 || r.y2 <= r.y1 || node.visible === false) continue;
    // A system dialog or keyboard can be in a separate tree. Never infer window
    // stacking from dump order, especially for split-screen and multiple displays.
    if (node.window && !foreground.some(n => n.window === node.window && !/^root$/i.test(n.type))) {
      for (const layer of foreground) {
        if (layer.window === node.window || layer.attributes?.displayId !== node.attributes?.displayId) continue;
        if (/^root$/i.test(layer.type) && !/permission|dialog|usb|inputmethod/i.test(layer.bundle ?? "") &&
            foreground.some(n => n.window === node.window)) continue;
        const b = layer.rect!, x = (r.x1 + r.x2) / 2, y = (r.y1 + r.y2) / 2;
        if (x < b.x1 || y < b.y1 || x >= b.x2 || y >= b.y2) continue;
        node.covered_by = { node: layer.i, type: layer.type, extent:
          b.x1 <= r.x1 && b.x2 >= r.x2 && b.y1 <= r.y1 && b.y2 >= r.y2 ? "full" : "center" };
        break;
      }
    }
    const key = node.window || node.bundle || "";
    const list = layers.get(key);
    if (list) {
      const x = (r.x1 + r.x2) / 2, y = (r.y1 + r.y2) / 2;
      for (const layer of list) {
        if (layer.i <= end || layer.bundle && node.bundle && layer.bundle !== node.bundle) continue;
        const b = layer.rect!;
        if (b.x1 > x || x >= b.x2 || b.y1 > y || y >= b.y2) continue;
        const full = layer.type !== "SheetWrapper" && b.x1 <= r.x1 && b.y1 <= r.y1 && b.x2 >= r.x2 && b.y2 >= r.y2;
        node.covered_by = { node: layer.i, type: layer.type, extent: full ? "full" : "center" };
        break;
      }
    }
    if (!modal.test(node.type) || node.attributes?.hitTestBehavior === "HitTestMode.None" ||
        Number(node.attributes?.opacity ?? 1) === 0 || node.type === "SheetWrapper" && !node.clickable) continue;
    if (!list) layers.set(key, [node]);
    else list.push(node);
  }
  return nodes;
}

/** Preserve the recorded on-screen check. UITest emits display IDs on ancestors and
 * the first bounded node of a window defines its viewport. Index once per query. */
export function onScreenNodes(nodes: UiNode[]) {
  const displays = new Map<number, string | undefined>();
  const screens = new Map<string, NonNullable<UiNode["rect"]>>();
  const result = new Set<number>();
  for (const node of nodes) {
    const raw = node.attributes?.displayId;
    const display = raw == null ? displays.get(node.parent ?? -1) : String(raw);
    displays.set(node.i, display);
    const rect = node.rect;
    if (!node.window || !rect) continue;
    const group = JSON.stringify([node.bundle, display, node.window]);
    const screen = screens.get(group) ?? rect;
    screens.set(group, screen);
    if (rect.x2 > screen.x1 && rect.x1 < screen.x2 && rect.y2 > screen.y1 && rect.y1 < screen.y2) result.add(node.i);
  }
  return result;
}

export function usable(n: UiNode) {
  const r = n.rect;
  return !n.covered_by && n.enabled !== false && n.visible !== false && !!r &&
    r.x2 > r.x1 && r.y2 > r.y1 && r.x1 + r.x2 >= 0 && r.y1 + r.y2 >= 0;
}

export function requireUsable(n: UiNode) {
  invariant(!n.covered_by, "UI_OCCLUDED", "A modal overlaps the intended gesture point",
    { node: n.i, covered_by: n.covered_by, action_sent: false }, "Inspect the overlay before choosing a control. No input sent.");
  invariant(usable(n), "UI_NOT_ACTIONABLE", "Control is hidden, disabled or has no usable bounds",
    { node: n.i, enabled: n.enabled, visible: n.visible, action_sent: false });
}
