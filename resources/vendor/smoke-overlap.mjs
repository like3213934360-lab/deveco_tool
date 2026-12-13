// Copyright (c) 2026 Huawei Device Co., Ltd. SPDX-License-Identifier: Apache-2.0
// DevEco CLI 1c0955d. Modified for deveco-mcp: bundle only analyzeOverlap and its dependencies as an ES2022 module.
// packages/cli/src/ui/layout/parsers.ts
function normalizeHitTestBehavior(raw) {
  if (!raw || raw === "HitTestMode.Default") {
    return void 0;
  }
  return raw.startsWith("HitTestMode.") ? raw.slice("HitTestMode.".length) : raw;
}
function parseNullableBool(value) {
  if (value === null || value === void 0 || value === "") {
    return void 0;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return void 0;
}
function parseBounds(raw) {
  if (typeof raw !== "string") {
    return void 0;
  }
  const nums = raw.match(/-?\d+/g);
  if (!nums || nums.length < 4) {
    return void 0;
  }
  return [Number(nums[0]), Number(nums[1]), Number(nums[2]), Number(nums[3])];
}

// packages/cli/src/smoke/checkers/overlap-analyzer.ts
var CANVAS_TOUCH_CONFIDENCE = 0.5;
var EMPTY_BOX_CONFIDENCE = 0.7;
var CONTENT_COVER_CONFIDENCE = 0.9;
var BUILTIN_TYPES = /* @__PURE__ */ new Set([
  "Blank",
  "Button",
  "Checkbox",
  "Column",
  "Divider",
  "Flex",
  "Grid",
  "GridCol",
  "GridRow",
  "Image",
  "List",
  "LoadingProgress",
  "Navigation",
  "NavDestination",
  "Progress",
  "Radio",
  "RelativeContainer",
  "Row",
  "Scroll",
  "Search",
  "Slider",
  "Span",
  "Stack",
  "Swiper",
  "TabContent",
  "Tabs",
  "Text",
  "TextArea",
  "TextInput",
  "Toggle"
]);
var PAINTED_TYPES = /* @__PURE__ */ new Set([
  "Canvas",
  "Circle",
  "Ellipse",
  "Image",
  "Path",
  "Rect",
  "Shape",
  "XComponent"
]);
var OverlapAnalyzer = class {
  analyze(raw) {
    const tree = LayoutTree.from(raw);
    if (!tree.hasBounds()) {
      return { hits: [], noBounds: true };
    }
    return { hits: new OverlapFinder(tree).find(), noBounds: false };
  }
};
function analyzeOverlap(raw) {
  return new OverlapAnalyzer().analyze(raw);
}
var OverlapReport = class _OverlapReport {
  constructor(hits = []) {
    this.hits = hits;
  }
  static REASON_LIMIT = 3;
  static CANVAS_TOUCH_NOTE = "The layout tree does not show whether Canvas registers onTouch. Read the source to check onTouch and the cover hitTestBehavior before treating this as a real occlusion.";
  format() {
    return this.groups().slice(0, _OverlapReport.REASON_LIMIT).map((group) => this.reasonLine(group)).join("\n");
  }
  conclusion(hit) {
    const cover = hit.cover;
    const name = this.coverTitle(cover);
    const who = this.affectedLabel(hit);
    const pct = this.percent(hit.coverRatio);
    if (this.isCanvasHint(hit)) {
      return this.uncertainCanvas(
        who,
        this.coverPhrase(cover, pct, hit.confidence),
        ""
      );
    }
    const facts = [
      cover.id ? `id=${cover.id}` : "no id",
      `hitTest=${this.hitTestLabel(cover)}`
    ];
    if (hit.emptyBox) {
      facts.push("no visible content in the overlap");
    }
    const side = hit.direction ? ` (${hit.direction})` : "";
    const advice = hit.emptyBox ? "Yield the covered controls with margin/offset, or set hitTestBehavior(HitTestMode.None) on this empty box" : "Move the cover bounds off the covered controls with margin/offset";
    return `cover "${name}" (${facts.join(", ")}) covers ${who} ${pct}%${side}. ${advice} confidence=${hit.confidence}.`;
  }
  /** Bare Canvas hints stay below an empty-box warning. */
  isCanvasHint(hit) {
    return hit.confidence < EMPTY_BOX_CONFIDENCE;
  }
  groups() {
    const groups = [];
    const indexByKey = /* @__PURE__ */ new Map();
    for (const hit of this.hits) {
      const key = this.coveredKey(hit);
      const index = indexByKey.get(key);
      if (index === void 0) {
        indexByKey.set(key, groups.length);
        groups.push([hit]);
      } else {
        groups[index].push(hit);
      }
    }
    return groups;
  }
  coveredKey(hit) {
    const covered = hit.covered;
    const key = covered.id ? `id:${covered.id}` : covered.path ? `path:${covered.path}` : `type:${covered.type ?? ""}:${covered.text ?? ""}`;
    return `${key}:confidence:${hit.confidence}`;
  }
  reasonLine(group) {
    const first = group[0];
    if (this.isCanvasHint(first)) {
      return this.possibleCoverLine(group);
    }
    if (group.length === 1) {
      return first.conclusion ?? this.legacyLine(first);
    }
    return this.coverGroupLine(group);
  }
  possibleCoverLine(group) {
    const pcts = group.map((hit) => this.percent(hit.coverRatio));
    const samePct = pcts.every((pct) => pct === pcts[0]);
    const covers = group.map(
      (hit, index) => this.coverPhrase(
        hit.cover,
        samePct ? void 0 : pcts[index],
        hit.confidence
      )
    ).join(", ");
    const leadingPct = samePct ? ` ${pcts[0]}%` : "";
    return this.uncertainCanvas(
      this.affectedLabel(group[0]),
      covers,
      leadingPct
    );
  }
  /** Same control and tier: several covers share one confidence. */
  coverGroupLine(group) {
    const covers = group.map(
      (hit) => `"${this.coverTitle(hit.cover)}" ${this.percent(hit.coverRatio)}% (confidence=${hit.confidence})`
    ).join(", ");
    return `${this.affectedLabel(group[0])} is covered by ${covers}.`;
  }
  uncertainCanvas(who, covers, leadingPct) {
    return `${who} may be covered${leadingPct} by ${covers}. ` + _OverlapReport.CANVAS_TOUCH_NOTE;
  }
  coverPhrase(cover, pct, confidence) {
    const name = this.coverTitle(cover);
    const facts = [`hitTest=${this.hitTestLabel(cover)}`];
    if (pct !== void 0) {
      facts.push(`${pct}%`);
    }
    if (confidence !== void 0) {
      facts.push(`confidence=${confidence}`);
    }
    return `"${name}" (${facts.join(", ")})`;
  }
  coverTitle(cover) {
    return cover.path || this.nodeLabel(cover);
  }
  hitTestLabel(cover) {
    return cover.hitTest ?? "Default";
  }
  legacyLine(hit) {
    return `${this.nodeLabel(hit.covered)} is ${this.percent(hit.coverRatio)}% covered by ${this.nodeLabel(hit.cover)}`;
  }
  affectedLabel(hit) {
    const ids = hit.affectedIds ?? [];
    if (ids.length > 0) {
      return ids.map((id) => this.labelForAffectedId(hit, id)).join(", ");
    }
    const covered = hit.covered;
    const name = covered.id || covered.path || covered.type || "node";
    return this.quoteText(name, covered.text);
  }
  labelForAffectedId(hit, id) {
    const covered = hit.covered;
    const named = covered.id === id && covered.type ? `${covered.type}#${id}` : id;
    return covered.id === id && covered.text ? `${named} "${covered.text}"` : named;
  }
  nodeLabel(node) {
    let name = "node";
    if (node.type && node.id) {
      name = `${node.type}#${node.id}`;
    } else if (node.type) {
      name = node.type;
    } else if (node.id) {
      name = `#${node.id}`;
    }
    return this.quoteText(name, node.text);
  }
  quoteText(name, text) {
    return text ? `${name} "${text}"` : name;
  }
  percent(ratio) {
    return Math.round(ratio * 100);
  }
};
var OverlapFinder = class _OverlapFinder {
  constructor(tree) {
    this.tree = tree;
  }
  static COVER_RATIO = 0.6;
  static MAX_HITS = 5;
  static OVERLAY_WINDOW_RATIO = 0.85;
  static OVERLAY_MIN_TARGETS = 3;
  report = new OverlapReport();
  paintedRects = /* @__PURE__ */ new Map();
  find() {
    const kept = this.collapseSameRegion(this.dropOverlays(this.collect()));
    kept.sort((a, b) => b.ratio - a.ratio);
    const limited = this.limitHits(kept);
    const idsByCover = this.affectedIds(limited);
    return limited.map(
      (draft) => this.toHit(draft, idsByCover.get(draft.cover) ?? [])
    );
  }
  /**
   * Keep the strongest evidence before the report cap: visible content, then
   * empty boxes, then canvas hints. Within a tier the highest ratio wins.
   */
  limitHits(sorted) {
    const tiers = [[], [], []];
    for (const hit of sorted) {
      tiers[this.tierOf(hit.confidence)].push(hit);
    }
    const kept = [];
    for (const tier of tiers) {
      const room = _OverlapFinder.MAX_HITS - kept.length;
      if (room <= 0) {
        break;
      }
      kept.push(...tier.slice(0, room));
    }
    return kept;
  }
  tierOf(confidence) {
    if (confidence >= CONTENT_COVER_CONFIDENCE) {
      return 0;
    }
    return confidence >= EMPTY_BOX_CONFIDENCE ? 1 : 2;
  }
  collect() {
    const drafts = [];
    for (let targetIndex = 0; targetIndex < this.tree.length; targetIndex++) {
      const target = this.tree.at(targetIndex);
      if (!target.isOcclusionTarget()) {
        continue;
      }
      const bareTouchSurface = target.isBareCanvas();
      for (let coverIndex = 0; coverIndex < this.tree.length; coverIndex++) {
        const draft = this.match(targetIndex, coverIndex, bareTouchSurface);
        if (draft) {
          drafts.push(draft);
        }
      }
    }
    return drafts;
  }
  match(targetIndex, coverIndex, bareTouchSurface) {
    const pair = this.overlapPair(targetIndex, coverIndex);
    if (!pair) {
      return void 0;
    }
    const { target, cover, overlap } = pair;
    if (this.childrenFillCanvas(
      cover,
      target.visibleArea,
      overlap,
      bareTouchSurface
    )) {
      return void 0;
    }
    const ratio = overlap.area() / target.visibleArea;
    const overlapArea = overlap.area();
    const paintedArea = this.paintedOverlapArea(cover, overlap);
    return {
      target: targetIndex,
      cover: coverIndex,
      ratio,
      overlap,
      emptyBox: paintedArea / overlapArea < _OverlapFinder.COVER_RATIO,
      confidence: this.confidenceFor(
        bareTouchSurface,
        paintedArea,
        overlapArea
      )
    };
  }
  overlapPair(targetIndex, coverIndex) {
    if (coverIndex === targetIndex) {
      return void 0;
    }
    const target = this.tree.at(targetIndex);
    const cover = this.tree.at(coverIndex);
    if (!target.visible || !cover.visible || !cover.inComparison || !cover.intercepts) {
      return void 0;
    }
    if (!this.tree.paintsAbove(coverIndex, targetIndex)) {
      return void 0;
    }
    const overlap = target.visible.intersect(cover.visible);
    if (!overlap || !overlap.isSubstantial()) {
      return void 0;
    }
    if (overlap.area() / target.visibleArea < _OverlapFinder.COVER_RATIO) {
      return void 0;
    }
    return { target, cover, overlap };
  }
  confidenceFor(bareTouchSurface, paintedArea, overlapArea) {
    if (bareTouchSurface) {
      return CANVAS_TOUCH_CONFIDENCE;
    }
    return paintedArea / overlapArea < _OverlapFinder.COVER_RATIO ? EMPTY_BOX_CONFIDENCE : CONTENT_COVER_CONFIDENCE;
  }
  childrenFillCanvas(cover, targetArea, overlap, bareTouchSurface) {
    if (!bareTouchSurface || !cover.contentBounds) {
      return false;
    }
    return this.emptyCoverRatio(cover, targetArea, overlap) < _OverlapFinder.COVER_RATIO;
  }
  /** Canvas exemption keeps its original descendant-geometry ratio. */
  emptyCoverRatio(cover, targetArea, overlap) {
    if (targetArea <= 0) {
      return 0;
    }
    const content = cover.contentBounds?.intersect(overlap)?.area() ?? 0;
    return Math.max(0, overlap.area() - content) / targetArea;
  }
  /**
   * Nested wrappers often cover the same region of one target. Group by
   * target and region first, then keep one representative per ancestor chain:
   * the stronger confidence, and the deepest node on a tie.
   */
  collapseSameRegion(drafts) {
    const dropped = /* @__PURE__ */ new Set();
    for (const group of this.groupByRegion(drafts).values()) {
      this.dropOutrankedAncestors(drafts, group, dropped);
    }
    if (dropped.size === 0) {
      return drafts;
    }
    return drafts.filter((_, index) => !dropped.has(index));
  }
  groupByRegion(drafts) {
    const groups = /* @__PURE__ */ new Map();
    for (let i = 0; i < drafts.length; i++) {
      const draft = drafts[i];
      const key = `${draft.target}:${draft.overlap.key()}`;
      const group = groups.get(key);
      if (group) {
        group.push(i);
      } else {
        groups.set(key, [i]);
      }
    }
    return groups;
  }
  dropOutrankedAncestors(drafts, group, dropped) {
    if (group.length < 2) {
      return;
    }
    const byCover = /* @__PURE__ */ new Map();
    for (const index of group) {
      byCover.set(drafts[index].cover, index);
    }
    for (const index of group) {
      let cursor = this.tree.at(drafts[index].cover).parent;
      while (cursor >= 0) {
        const ancestor = byCover.get(cursor);
        if (ancestor !== void 0) {
          dropped.add(
            drafts[index].confidence >= drafts[ancestor].confidence ? ancestor : index
          );
        }
        cursor = this.tree.at(cursor).parent;
      }
    }
  }
  paintedOverlapArea(cover, overlap) {
    if (cover.paintsOwnPixels()) {
      return overlap.area();
    }
    if (!cover.paintedBounds) {
      return 0;
    }
    const clipped = [];
    for (const rect of this.rectsFor(cover)) {
      const hit = rect.intersect(overlap);
      if (hit) {
        clipped.push(hit);
      }
    }
    return Bounds.unionArea(clipped);
  }
  rectsFor(cover) {
    const cached = this.paintedRects.get(cover.nodeIndex);
    if (cached) {
      return cached;
    }
    const rects = this.tree.paintedRects(cover.nodeIndex);
    this.paintedRects.set(cover.nodeIndex, rects);
    return rects;
  }
  dropOverlays(drafts) {
    const dropped = /* @__PURE__ */ new Set([
      ...this.fullscreenCovers(drafts),
      ...this.canvasModalCovers(drafts)
    ]);
    if (dropped.size === 0) {
      return drafts;
    }
    return drafts.filter((hit) => !dropped.has(hit.cover));
  }
  fullscreenCovers(drafts) {
    const overlay = /* @__PURE__ */ new Set();
    const winArea = this.tree.windowArea();
    if (winArea <= 0 || drafts.length === 0) {
      return overlay;
    }
    const counts = /* @__PURE__ */ new Map();
    for (const hit of drafts) {
      counts.set(hit.cover, (counts.get(hit.cover) ?? 0) + 1);
    }
    for (const [index, count] of counts) {
      const node = this.tree.at(index);
      if (count >= _OverlapFinder.OVERLAY_MIN_TARGETS && node.visibleArea >= winArea * _OverlapFinder.OVERLAY_WINDOW_RATIO) {
        overlay.add(index);
      }
    }
    return overlay;
  }
  /**
   * A full-screen modal over a game canvas. The dialog exemption needs three
   * event targets, and a page with one Canvas never qualifies. Drop the cover
   * only when it owns a clickable control and every target is a bare Canvas.
   */
  canvasModalCovers(drafts) {
    const overlay = /* @__PURE__ */ new Set();
    const winArea = this.tree.windowArea();
    if (winArea <= 0 || drafts.length === 0) {
      return overlay;
    }
    const byCover = /* @__PURE__ */ new Map();
    for (const hit of drafts) {
      const list = byCover.get(hit.cover) ?? [];
      list.push(hit);
      byCover.set(hit.cover, list);
    }
    const minArea = winArea * _OverlapFinder.OVERLAY_WINDOW_RATIO;
    for (const [index, hits] of byCover) {
      const cover = this.tree.at(index);
      if (cover.visibleArea < minArea || !cover.hasInteractiveDescendant) {
        continue;
      }
      if (hits.every((hit) => this.tree.at(hit.target).isBareCanvas())) {
        overlay.add(index);
      }
    }
    return overlay;
  }
  affectedIds(drafts) {
    const idsByCover = /* @__PURE__ */ new Map();
    for (const draft of drafts) {
      const id = this.tree.at(draft.target).id;
      if (!id) {
        continue;
      }
      const list = idsByCover.get(draft.cover) ?? [];
      if (!list.includes(id)) {
        list.push(id);
      }
      idsByCover.set(draft.cover, list);
    }
    return idsByCover;
  }
  toHit(draft, ids) {
    const target = this.tree.at(draft.target);
    const cover = this.tree.at(draft.cover);
    const hit = {
      covered: target.toRef(),
      cover: cover.toRef(),
      coverRatio: draft.ratio,
      overlap: draft.overlap.toTuple(),
      direction: draft.overlap.directionToward(
        target.visible ?? draft.overlap,
        cover.bounds ?? draft.overlap
      ),
      emptyBox: draft.emptyBox,
      affectedIds: ids,
      confidence: draft.confidence
    };
    hit.conclusion = this.report.conclusion(hit);
    return hit;
  }
};
var LayoutTree = class _LayoutTree {
  constructor(nodes) {
    this.nodes = nodes;
  }
  children = [];
  static from(raw) {
    const tree = new _LayoutTree(_LayoutTree.flatten(raw));
    tree.decorate();
    return tree;
  }
  get length() {
    return this.nodes.length;
  }
  at(index) {
    return this.nodes[index];
  }
  /** Visible rects painted by descendants, not by the node itself. */
  paintedRects(index) {
    const rects = [];
    const stack = [...this.children[index]];
    while (stack.length > 0) {
      const child = stack.pop();
      const node = this.at(child);
      if (node.visible && node.visibleArea > 0 && node.paintsOwnPixels()) {
        rects.push(node.visible);
      }
      for (const grand of this.children[child]) {
        stack.push(grand);
      }
    }
    return rects;
  }
  hasBounds() {
    return this.nodes.some((node) => node.bounds);
  }
  windowArea() {
    const root = this.nodes[0];
    if (root?.bounds) {
      return root.bounds.area();
    }
    let box = null;
    for (const node of this.nodes) {
      if (!node.bounds) {
        continue;
      }
      box = box ? box.union(node.bounds) : node.bounds;
    }
    return box?.area() ?? 0;
  }
  /** Cover is painted later, and neither node contains the other. */
  paintsAbove(above, below) {
    const coverLine = this.lineageFromRoot(above);
    const targetLine = this.lineageFromRoot(below);
    let depth = 0;
    while (depth < coverLine.length && depth < targetLine.length && coverLine[depth] === targetLine[depth]) {
      depth++;
    }
    if (depth >= coverLine.length || depth >= targetLine.length) {
      return false;
    }
    return this.at(coverLine[depth]).stacksAbove(this.at(targetLine[depth]));
  }
  decorate() {
    const children = this.childLists();
    this.children = children;
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      const located = this.locate(i);
      const descendants = this.collectDescendants(children, i);
      node.path = located.path;
      node.ancestors = located.ancestors;
      node.contentBounds = descendants.contentBounds;
      node.paintedBounds = descendants.paintedBounds;
      node.descendantIds = descendants.ids;
      node.descendantTypes = descendants.types;
      node.hasInteractiveDescendant = descendants.interactive;
      if (!node.text && descendants.text) {
        node.text = descendants.text;
      }
    }
  }
  childLists() {
    const children = this.nodes.map(() => []);
    for (let i = 0; i < this.nodes.length; i++) {
      const parent = this.nodes[i].parent;
      if (parent >= 0) {
        children[parent].push(i);
      }
    }
    return children;
  }
  locate(index) {
    const segments = this.lineageFromRoot(index).map(
      (nodeIndex, depth) => this.at(nodeIndex).segment(depth === 0)
    );
    return {
      path: segments.join("/"),
      ancestors: segments.slice(0, -1)
    };
  }
  collectDescendants(children, index) {
    const ids = [];
    const types = [];
    let contentBounds = null;
    let paintedBounds = null;
    let interactive = false;
    let text;
    const stack = [...children[index]];
    while (stack.length > 0) {
      const child = stack.pop();
      const node = this.at(child);
      if (node.bounds) {
        contentBounds = contentBounds ? contentBounds.union(node.bounds) : node.bounds;
      }
      if (node.visible && node.visibleArea > 0 && node.paintsOwnPixels()) {
        paintedBounds = paintedBounds ? paintedBounds.union(node.visible) : node.visible;
      }
      if (node.id) {
        LayoutNode.pushCapped(ids, node.id);
      }
      if (node.type && !BUILTIN_TYPES.has(node.type)) {
        LayoutNode.pushCapped(types, node.type);
      }
      if (node.hasEvent || node.type === "Button") {
        interactive = true;
      }
      if (!text && node.text) {
        text = node.text;
      }
      for (const grand of children[child]) {
        stack.push(grand);
      }
    }
    return { contentBounds, paintedBounds, ids, types, interactive, text };
  }
  lineageFromRoot(index) {
    const leafToRoot = [];
    let cursor = index;
    while (cursor >= 0) {
      leafToRoot.push(cursor);
      cursor = this.at(cursor).parent;
    }
    leafToRoot.reverse();
    return leafToRoot;
  }
  static flatten(raw) {
    const out = [];
    _LayoutTree.visit(raw, -1, 0, null, out);
    return out;
  }
  static visit(raw, parent, childIndex, ancestorClip, out) {
    const attrs = raw.attributes ?? {};
    const bounds = Bounds.fromDump(parseBounds(attrs.bounds));
    const index = out.length;
    const node = LayoutNode.fromAttrs(
      attrs,
      parent,
      childIndex,
      bounds,
      Bounds.clip(bounds, ancestorClip)
    );
    node.nodeIndex = index;
    out.push(node);
    const children = raw.children ?? [];
    const childClip = Bounds.clipChildren(attrs, bounds, ancestorClip);
    for (let i = 0; i < children.length; i++) {
      _LayoutTree.visit(children[i], index, i, childClip, out);
    }
  }
};
var LayoutNode = class _LayoutNode {
  constructor(parent, childIndex, zIndex, bounds, visible, ownArea, visibleArea, id, type, text, hasEvent, intercepts, inComparison, hitTest, opacity, shown, backgroundColor) {
    this.parent = parent;
    this.childIndex = childIndex;
    this.zIndex = zIndex;
    this.bounds = bounds;
    this.visible = visible;
    this.ownArea = ownArea;
    this.visibleArea = visibleArea;
    this.id = id;
    this.type = type;
    this.hasEvent = hasEvent;
    this.intercepts = intercepts;
    this.inComparison = inComparison;
    this.hitTest = hitTest;
    this.opacity = opacity;
    this.shown = shown;
    this.backgroundColor = backgroundColor;
    this.ownText = text;
    this.text = text;
  }
  static MIN_TARGET_SIDE = 8;
  static MIN_VISIBLE_AREA_RATIO = 0.05;
  static TEXT_LIMIT = 20;
  static DESCENDANT_NOTE_LIMIT = 8;
  path = "";
  ancestors = [];
  nodeIndex = -1;
  contentBounds = null;
  /** Union of the bounds actually painted by descendants. */
  paintedBounds = null;
  descendantIds = [];
  descendantTypes = [];
  /** A descendant is a Button or has clickable / longClickable / checkable / scrollable. */
  hasInteractiveDescendant = false;
  text;
  ownText;
  static fromAttrs(attrs, parent, childIndex, bounds, visible) {
    const hit = normalizeHitTestBehavior(asString(attrs.hitTestBehavior));
    const transparent = hit === "Transparent";
    const ownArea = bounds?.area() ?? 0;
    const visibleArea = visible?.area() ?? 0;
    return new _LayoutNode(
      parent,
      childIndex,
      _LayoutNode.parseZ(attrs.zIndex),
      bounds,
      visible,
      ownArea,
      visibleArea,
      attrs.id || void 0,
      attrs.type || void 0,
      _LayoutNode.clipText(attrs.originalText || attrs.text),
      _LayoutNode.hasEvent(attrs),
      !transparent && hit !== "None",
      bounds !== null && !transparent && ownArea > 0 && visibleArea / ownArea >= _LayoutNode.MIN_VISIBLE_AREA_RATIO,
      hit ?? "Default",
      asString(attrs.opacity),
      asString(attrs.visible),
      asString(attrs.backgroundColor)
    );
  }
  static pushCapped(list, value) {
    if (list.length < _LayoutNode.DESCENDANT_NOTE_LIMIT && !list.includes(value)) {
      list.push(value);
    }
  }
  /**
   * Whether this node itself draws pixels. Inherited text does not count;
   * opacity 0 draws nothing. Descendants are tracked separately.
   */
  paintsOwnPixels() {
    if (this.isFullyTransparent()) {
      return false;
    }
    if (this.ownText) {
      return true;
    }
    if (_LayoutNode.isOpaqueColor(this.backgroundColor)) {
      return true;
    }
    return PAINTED_TYPES.has(this.type ?? "");
  }
  isFullyTransparent() {
    if (!this.opacity) {
      return false;
    }
    const opacity = Number(this.opacity);
    return Number.isFinite(opacity) && opacity <= 0;
  }
  isOcclusionTarget() {
    if (!this.inComparison || !this.visible) {
      return false;
    }
    if (!this.hasEvent && !this.isCanvas()) {
      return false;
    }
    return this.visible.shortSide() >= _LayoutNode.MIN_TARGET_SIDE;
  }
  /** Dump does not mark Canvas.onTouch, so a plain Canvas is still a touch target. */
  isBareCanvas() {
    return this.isCanvas() && !this.hasEvent;
  }
  stacksAbove(other) {
    if (this.zIndex !== other.zIndex) {
      return this.zIndex > other.zIndex;
    }
    return this.childIndex > other.childIndex;
  }
  segment(isRoot) {
    const type = this.type ?? "node";
    if (this.id) {
      return `${type}#${this.id}`;
    }
    if (isRoot) {
      return type;
    }
    return `${type}[${this.childIndex}]`;
  }
  toRef() {
    const bounds = this.bounds ?? Bounds.empty();
    return {
      id: this.id,
      type: this.type,
      text: this.text,
      path: this.path,
      ancestors: this.ancestors,
      bounds: bounds.toTuple(),
      contentBounds: this.contentBounds?.toTuple(),
      hitTest: this.hitTest,
      opacity: this.opacity,
      visible: this.shown,
      backgroundColor: this.backgroundColor,
      descendantIds: this.descendantIds,
      descendantTypes: this.descendantTypes
    };
  }
  isCanvas() {
    return this.type === "Canvas";
  }
  static isOpaqueColor(raw) {
    if (!raw) {
      return false;
    }
    const color = raw.trim().toLowerCase();
    return color !== "transparent" && color !== "#00000000" && color !== "#0000";
  }
  static hasEvent(attrs) {
    return parseNullableBool(attrs.clickable) === true || parseNullableBool(attrs.longClickable) === true || parseNullableBool(attrs.checkable) === true || parseNullableBool(attrs.scrollable) === true;
  }
  static parseZ(raw) {
    if (typeof raw !== "string" || raw === "") {
      return 0;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  static clipText(raw) {
    if (!raw) {
      return void 0;
    }
    return raw.length > _LayoutNode.TEXT_LIMIT ? raw.slice(0, _LayoutNode.TEXT_LIMIT) : raw;
  }
};
var Bounds = class _Bounds {
  constructor(left, top, right, bottom) {
    this.left = left;
    this.top = top;
    this.right = right;
    this.bottom = bottom;
  }
  static MIN_INTERSECTION_PX = 4;
  static FLUSH_PX = 4;
  static BAND_LOW = 0.35;
  static BAND_HIGH = 0.65;
  static fromDump(raw) {
    if (!raw) {
      return null;
    }
    return new _Bounds(raw[0], raw[1], raw[2], raw[3]);
  }
  static empty() {
    return new _Bounds(0, 0, 0, 0);
  }
  static clip(bounds, clip) {
    if (!bounds || !clip) {
      return bounds;
    }
    return bounds.intersect(clip);
  }
  static clipChildren(attrs, bounds, ancestorClip) {
    if (parseNullableBool(attrs.clip) !== true || !bounds) {
      return ancestorClip;
    }
    if (!ancestorClip) {
      return bounds;
    }
    return ancestorClip.intersect(bounds) ?? _Bounds.empty();
  }
  area() {
    const width = this.width();
    const height = this.height();
    return width > 0 && height > 0 ? width * height : 0;
  }
  shortSide() {
    return Math.min(this.width(), this.height());
  }
  isSubstantial() {
    return this.width() >= _Bounds.MIN_INTERSECTION_PX && this.height() >= _Bounds.MIN_INTERSECTION_PX;
  }
  intersect(other) {
    const left = Math.max(this.left, other.left);
    const top = Math.max(this.top, other.top);
    const right = Math.min(this.right, other.right);
    const bottom = Math.min(this.bottom, other.bottom);
    if (right <= left || bottom <= top) {
      return null;
    }
    return new _Bounds(left, top, right, bottom);
  }
  union(other) {
    return new _Bounds(
      Math.min(this.left, other.left),
      Math.min(this.top, other.top),
      Math.max(this.right, other.right),
      Math.max(this.bottom, other.bottom)
    );
  }
  /** Area covered by at least one rect; overlaps count once. */
  static unionArea(rects) {
    if (rects.length <= 1) {
      return rects[0]?.area() ?? 0;
    }
    const xs = [...new Set(rects.flatMap((rect) => [rect.left, rect.right]))];
    xs.sort((a, b) => a - b);
    let area = 0;
    for (let i = 0; i + 1 < xs.length; i++) {
      const left = xs[i];
      const right = xs[i + 1];
      if (right <= left) {
        continue;
      }
      const spans = rects.filter((rect) => rect.left < right && rect.right > left).map((rect) => [rect.top, rect.bottom]);
      area += (right - left) * _Bounds.unionLength(spans);
    }
    return area;
  }
  static unionLength(spans) {
    if (spans.length === 0) {
      return 0;
    }
    spans.sort((a, b) => a[0] - b[0]);
    let total = 0;
    let start = spans[0][0];
    let end = spans[0][1];
    for (let i = 1; i < spans.length; i++) {
      const [nextStart, nextEnd] = spans[i];
      if (nextStart > end) {
        total += end - start;
        start = nextStart;
        end = nextEnd;
      } else if (nextEnd > end) {
        end = nextEnd;
      }
    }
    return total + end - start;
  }
  toTuple() {
    return [this.left, this.top, this.right, this.bottom];
  }
  key() {
    return `${this.left},${this.top},${this.right},${this.bottom}`;
  }
  directionToward(covered, cover) {
    if (this.flush(cover.bottom, covered.bottom) && cover.top < covered.top - _Bounds.FLUSH_PX) {
      return "bottom";
    }
    if (this.flush(cover.top, covered.top) && cover.bottom > covered.bottom + _Bounds.FLUSH_PX) {
      return "top";
    }
    const vertical = this.spanRatio(
      this.top,
      this.bottom,
      covered.top,
      covered.bottom
    );
    if (vertical >= _Bounds.BAND_HIGH) {
      return "bottom";
    }
    if (vertical <= _Bounds.BAND_LOW) {
      return "top";
    }
    const horizontal = this.spanRatio(
      this.left,
      this.right,
      covered.left,
      covered.right
    );
    if (horizontal >= _Bounds.BAND_HIGH) {
      return "right";
    }
    if (horizontal <= _Bounds.BAND_LOW) {
      return "left";
    }
    return "center";
  }
  width() {
    return this.right - this.left;
  }
  height() {
    return this.bottom - this.top;
  }
  flush(a, b) {
    return Math.abs(a - b) <= _Bounds.FLUSH_PX;
  }
  spanRatio(start, end, origin, limit) {
    const span = limit - origin;
    const mid = (start + end) / 2;
    return span > 0 ? (mid - origin) / span : 0.5;
  }
};
function asString(raw) {
  return typeof raw === "string" ? raw : void 0;
}
export {
  analyzeOverlap
};
