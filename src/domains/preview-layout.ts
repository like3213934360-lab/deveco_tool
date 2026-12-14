import { invariant } from "../core/errors.js";
import { checkLayout, isScrollContainer, type LayoutIssue, type LayoutNode } from "./layout.js";
import type { Viewport } from "./preview-input.js";

type Fields = Record<string, unknown>;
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

// Previewer clamps $rect to the display and emits zero for inactive or fully off-screen nodes.
// Measured boxes can establish geometry but cannot prove which pixels or gestures reached a user.
export function checkPreviewLayout(tree: unknown, viewport: Viewport, synchronized: boolean) {
  const unavailable = (reason: string) => ({ checked: 0, anomaly: true, unverified: [reason] });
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
  let more = 0;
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
      const button = type === "Button" && attrs.enabled === true && attrs.touchable === true &&
        attrs.hitTestBehavior === "HitTestMode.Default" && Array.isArray(attrs.responseRegion) && !attrs.responseRegion.length;
      const i = nodes.length, key = reference(item);
      stack.push({ branch: item, parent: i, scroll: scroll || isScrollContainer(type) });
      const empty = rect && (rect.x1 === rect.x2 || rect.y1 === rect.y2);
      nodes.push({ i, type, parent, key, visible: !(scroll && empty), text, rect, clickable: button });
      if (!rect || scroll || empty || !(text || button)) continue;
      // An explicit size larger than the box at a screen edge can also be intentional flex shrinking.
      const { x1, y1, x2, y2 } = rect;
      if (((x1 === 0 || x2 === width) && pixels(attrs.width, density) > x2 - x1 + 2) ||
          ((y1 === 0 || y2 === height) && pixels(attrs.height, density) > y2 - y1 + 2)) {
        if (review.length < limit) review.push({ rule: "offscreen", element: type + " " + key, bounds: [x1, y1, x2, y2],
          detail: "Visible edge box smaller than specified size" });
        else more++;
      }
    }
  }
  if (!nodes.length) return unavailable("no_nodes");
  const result = checkLayout(nodes, { w: width, h: height }, { density, limit });
  const geometry = result.issues.filter(issue => issue.rule !== "collapsed");
  review.unshift(...result.issues.filter(issue => issue.rule === "collapsed"));
  if ("more" in result) more += result.more ?? 0;
  more += review.splice(limit - geometry.length).length;
  if (!result.checked) unverified.add("no_measurable_controls");
  return { checked: result.checked, anomaly: !!(review.length || geometry.length), unverified: [...unverified],
    ...(geometry.length && { geometry }), ...(review.length && { review }), ...(more && { more }) };
}
