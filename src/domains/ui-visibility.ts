import { invariant } from "../core/errors.js";
import type { UiNode } from "./ui.js";

export type Cover = { node: number; type: string; extent: "full" | "center" };
type Item = Pick<UiNode, "i" | "parent" | "rect" | "type" | "visible" | "clickable"> &
  Partial<Pick<UiNode, "window" | "bundle" | "attributes" | "covered_by">>;
const modal = /^(SheetPage|SheetWrapper|Dialog|AlertDialog|CustomDialog|ActionSheet|Menu|Popup)$/;

/** Both SDK readers emit preorder. A later modal can intercept an earlier sibling's
 * tap, never a child of its own. A transparent wrapper only blocks input. */
export function markCovers<T extends Item>(nodes: T[]): T[] {
  if (!nodes.some(n => modal.test(n.type))) return nodes;
  const layers = new Map<string, Item[]>(), last = new Map<number, number>();
  for (let j = nodes.length - 1; j >= 0; j--) {
    const node = nodes[j]!, r = node.rect;
    const end = last.get(node.i) ?? node.i;
    if (node.parent !== null && !last.has(node.parent)) last.set(node.parent, end);
    if (!r || r.x2 <= r.x1 || r.y2 <= r.y1 || node.visible === false) continue;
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
