import { invariant } from "../core/errors.js";
import { checkLayout, isScrollContainer, placeholder, type LayoutIssue, type LayoutNode } from "./layout.js";
import type { Viewport } from "./preview-input.js";

type Fields = Record<string, unknown>;
export interface PreviewLayout {
  checked: number; geometry_count: number; anomaly: boolean; unverified: string[];
  geometry?: LayoutIssue[]; review?: LayoutIssue[]; more?: number;
}
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const limit = 8;
const decimal = (value: unknown) => typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(+value) ? +value : NaN;

function bounds(value: unknown) {
  if (value === undefined) return null;
  const parts = typeof value === "string" ? value.split(",", 5).map(decimal) : [];
  invariant(parts.length === 4 && parts.every(Number.isFinite) && parts[2]! >= 0 && parts[3]! >= 0,
    "PREVIEW_TREE_INVALID", "Invalid Previewer rectangle");
  const [x, y, w, h] = parts as [number, number, number, number];
  return { x1: x, y1: y, x2: x + w, y2: y + h };
}

// $ID is assigned by the engine. Text, labels and even developer ids can contain temporary sample data.
function reference(item: Fields) {
  const line = typeof item.$debugLine === "string" &&
    /"\$line"\s*:\s*"((?:[\p{L}\d_-]+\/)+[\p{L}\d_.-]+\.ets\(\d+[:.]\d+\))"/u.exec(item.$debugLine)?.[1];
  return "#" + item.$ID + (line ? " " + line : "");
}

function pixels(value: unknown, density: number) {
  const match = typeof value === "string" && /^(\d+(?:\.\d+)?)(vp|px)$/.exec(value);
  return match ? Number(match[1]) * (match[2] === "vp" ? density : 1) : NaN;
}

function defaultButton(type: unknown, attrs: Fields) {
  return type === "Button" && attrs.enabled === true && attrs.touchable === true &&
    attrs.hitTestBehavior === "HitTestMode.Default" && Array.isArray(attrs.responseRegion) && !attrs.responseRegion.length;
}

// Only the authored .id() survives a rebuild. Never reuse a prior point, engine $ID or label.
export function previewTap(tree: unknown, viewport: Viewport, id: string) {
  if (!record(tree) || tree.$type !== "root" || decimal(tree.width) !== viewport.width || decimal(tree.height) !== viewport.height ||
    !(Math.abs(decimal(tree.$resolution) - viewport.dpi / 160) <= 0.0001)) return "UI_OBSERVATION_FAILED";
  const parents = new Map<Fields, Fields>([[tree, tree]]);
  let target: Fields | undefined;
  // Map iteration includes newly inserted children and keeps the path back to the root.
  for (const node of parents.keys()) {
    if (record(node.$attrs) && node.$attrs.id === id) {
      if (target) return "UI_AMBIGUOUS";
      target = node;
    }
    if (node.$children === undefined) continue;
    if (!Array.isArray(node.$children)) return "UI_OBSERVATION_FAILED";
    for (const child of node.$children) {
      if (!record(child)) return "UI_OBSERVATION_FAILED";
      parents.set(child, node);
    }
  }
  if (!target) return "UI_NOT_FOUND";
  parents.delete(tree);
  if (!record(target.$attrs) || !defaultButton(target.$type, target.$attrs)) return "UI_ACTION_FAILED";
  const rect = bounds(target.$rect);
  if (!rect || rect.x1 < 0 || rect.y1 < 0 || rect.x2 > viewport.width || rect.y2 > viewport.height) return "UI_NO_BOUNDS";
  const x = Math.floor((rect.x1 + rect.x2) / 2), y = Math.floor((rect.y1 + rect.y2) / 2);
  const covers = (r: typeof rect) => x >= r.x1 && y >= r.y1 && x < r.x2 && y < r.y2;
  for (let node = target; node !== tree;) {
    const attrs = node.$attrs, box = bounds(node.$rect);
    if (!box || !covers(box)) return "UI_NO_BOUNDS";
    if (!record(attrs) || attrs.visibility !== "Visibility.Visible" || !(Number(attrs.opacity) > 0) ||
      attrs.enabled !== true || attrs.touchable !== true || attrs.hitTestBehavior !== "HitTestMode.Default") return "UI_ACTION_FAILED";
    const parent = parents.get(node)!;
    parents.delete(node);
    node = parent;
  }
  // Inspector geometry cannot establish stacking order. A second box at the point makes it unsafe.
  for (const node of parents.keys()) {
    const box = bounds(node.$rect);
    if (!box || covers(box)) return "UI_AMBIGUOUS";
  }
  return { x, y };
}

// Previewer clamps $rect to the display and emits zero for inactive or fully off-screen nodes.
// Measured boxes can establish geometry but cannot prove which pixels or gestures reached a user.
export function checkPreviewLayout(tree: unknown, viewport: Viewport, synchronized: boolean): PreviewLayout {
  const unavailable = (reason: string) => ({ checked: 0, geometry_count: 0, anomaly: true, unverified: [reason] });
  if (!synchronized) return unavailable("frame_sync");
  invariant(record(tree) && tree.$type === "root", "PREVIEW_TREE_INVALID", "Unexpected Previewer inspector root");
  const { width, height, dpi } = viewport;
  if (decimal(tree.width) !== width || decimal(tree.height) !== height) return unavailable("viewport_mismatch");
  const density = decimal(tree.$resolution);
  if (Number.isFinite(density) && Math.abs(density - dpi / 160) > 0.0001) return unavailable("density_mismatch");
  const unverified = new Set(["unclipped_bounds", "hit_regions", "glyph_clipping"]);
  if (!(density > 0)) unverified.add("density");
  const nodes: LayoutNode[] = [];
  const review: LayoutIssue[] = [];
  let collapsed = 0, reviewCount = 0;
  function flag(issue: LayoutIssue) {
    reviewCount++;
    if (review.length < limit) review.push(issue);
  }
  const stack = [{ branch: tree, parent: null as number | null, scroll: false }];
  while (stack.length) {
    const { branch, parent, scroll } = stack.pop()!;
    const children = branch.$children;
    if (children === undefined) continue;
    invariant(Array.isArray(children), "PREVIEW_TREE_INVALID", "Invalid Previewer child list");
    for (const item of children) {
      invariant(record(item) && typeof item.$type === "string" && Number.isSafeInteger(item.$ID),
        "PREVIEW_TREE_INVALID", "Invalid Previewer node");
      const type = item.$type, attrs = record(item.$attrs) ? item.$attrs : {};
      if (attrs.visibility === "Visibility.Hidden" || attrs.visibility === "Visibility.None" || attrs.opacity === 0) continue;
      if (attrs.isLayoutDirtyMarked || attrs.isRenderDirtyMarked || attrs.isFirstBuilding || attrs.hasPendingRequest)
        return unavailable("pending_render");
      const rect = bounds(item.$rect);
      const visible = attrs.visibility === "Visibility.Visible";
      if (!rect || !visible) unverified.add("incomplete_nodes");
      if (!visible) continue;
      const text = type === "Text" && typeof attrs.content === "string" && !!attrs.content.trim();
      const button = defaultButton(type, attrs);
      const i = nodes.length, key = reference(item);
      stack.push({ branch: item, parent: i, scroll: scroll || isScrollContainer(type) });
      const empty = rect && (rect.x1 === rect.x2 || rect.y1 === rect.y2);
      // A zero Previewer box is inconclusive. Keep it out of both clipping and geometry sampling.
      if (rect && empty && text && !scroll) {
        collapsed++;
        flag({ rule: "collapsed", element: type + " " + key, bounds: [rect.x1, rect.y1, rect.x2, rect.y2] });
      }
      nodes.push({ i, type, parent, key, visible: !(empty && (scroll || text)), text, rect, clickable: button });
      if (rect && !empty && text) {
        const problem = placeholder(attrs.content as string);
        if (problem) flag({ rule: "placeholder", element: type + " " + key, bounds: [rect.x1, rect.y1, rect.x2, rect.y2], detail: problem });
      }
      if (!rect || scroll || empty || !(text || button)) continue;
      // An explicit size larger than the box at a screen edge can also be intentional flex shrinking.
      const { x1, y1, x2, y2 } = rect;
      if (((x1 === 0 || x2 === width) && pixels(attrs.width, density) > x2 - x1 + 2) ||
          ((y1 === 0 || y2 === height) && pixels(attrs.height, density) > y2 - y1 + 2)) {
        flag({ rule: "offscreen", element: type + " " + key, bounds: [x1, y1, x2, y2],
          detail: "Visible edge box smaller than specified size" });
      }
    }
  }
  if (!nodes.length) return unavailable("no_nodes");
  const result = checkLayout(nodes, { w: width, h: height }, { density, limit });
  const geometry = result.issues, geometry_count = Object.values(result.counts).reduce((sum, count) => sum + count, 0);
  const checked = result.checked + collapsed;
  review.length = Math.min(review.length, limit - geometry.length);
  const more = geometry_count + reviewCount - geometry.length - review.length;
  if (!checked) unverified.add("no_measurable_controls");
  return { checked, geometry_count, anomaly: !!(reviewCount || geometry_count), unverified: [...unverified],
    ...(geometry.length && { geometry }), ...(review.length && { review }), ...(more && { more }) };
}
