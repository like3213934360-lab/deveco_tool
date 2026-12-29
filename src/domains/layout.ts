import { errorResult, invariant, ToolError } from "../core/errors.js";
import crypto from "node:crypto";
import type { Source } from "./ui-inspector.js";
import type { UiNode, WindowInfo } from "./ui.js";

/*
 * Layout checks over a UI tree (one per device form / fold state). Rules only flag what is almost
 * always a bug on a multi-form ("一多") screen; each finding names the element so it can be fixed:
 *   offscreen  - labelled/interactive element partly outside the window (not inside a scroll container)
 *   overlap    - two clickable elements whose areas overlap by > 30 % of the smaller (taps hit the wrong one)
 *   clipped    - text whose box extends past its non-scrolling parent (cut-off labels)
 *   collapsed  - text element with zero width or height (text squeezed away)
 *   tiny_target - clickable element smaller than 32x32 vp (hard to tap; WCAG/HarmonyOS guidance is 40+ vp)
 */

// Previewer can report text presence without retaining the content in a job receipt.
export type LayoutNode = Pick<UiNode, "i" | "parent" | "type" | "key" | "rect" | "clickable" | "visible" | "covered_by"> &
  { text: string | boolean; bundle?: string | null; window?: string | null; source?: Source };
export interface LayoutIssue {
  source?: Source; other_source?: Source; rule: "offscreen" | "overlap" | "clipped" | "collapsed" | "tiny_target" | "placeholder" | "system_bar";
  element: string; bounds: number[]; other?: string; other_bounds?: number[]; detail?: string;
  subtree?: "inside" | "crossing" | "outside"; inside?: "element" | "other";
}

const SCROLL = /^(Scroll|List|ListItem|ListItemGroup|Grid|GridItem|WaterFlow|FlowItem|Swiper|Tabs|TabContent|Refresh|ArcList)$/;
export const isScrollContainer = (type: string) => SCROLL.test(type);
/** Caller opts into literal display checks. Keep content and application semantics out of findings. */
export function placeholder(value: string) {
  if (value.length > 512) return;
  if (/(?:^|[^\w])(?:NaN|[+-]?Infinity)(?!\w)/.test(value)) return "non_finite_number";
  if (/^\s*(?:undefined|null)\s*$/.test(value) || value.includes("[object Object]")) return "unresolved_value";
  if (/^\s*(?:\$r\(['"](?:app|sys)\.[\w.]+['"]\)|\$\{[\w.]+\}|\$string:[\w.]+)\s*$/.test(value)) return "unresolved_reference";
}

function label(n: LayoutNode) {
  if (typeof n.text === "boolean") return `${n.type} ${n.key}`;
  return `${n.type}${n.text ? ` "${n.text.slice(0, 30)}"` : n.key ? ` key=${n.key}` : ` #${n.i}`}`;
}
const box = (n: LayoutNode) => [n.rect!.x1, n.rect!.y1, n.rect!.x2, n.rect!.y2];
const area = (r: { x1: number; y1: number; x2: number; y2: number }) => Math.max(0, r.x2 - r.x1) * Math.max(0, r.y2 - r.y1);

type Display = { width: number; height: number };
type BarScope = { display: number; window?: number; bundle?: string };

/** System windows and the unmerged component tree use absolute display pixels.
 * Window type 2111 can also cover the entire display. Only use measured edge strips. */
export function barEvidence(windows: WindowInfo[], screen: Display, scope: BarScope, nodes: LayoutNode[], reader: "inspector" | "unmerged") {
  const visible = windows.filter(w => w.visible && w.display === scope.display);
  const bands = visible.flatMap(w => {
    if (!w.bounds || (w.type !== 2108 && w.type !== 2111)) return [];
    const [x, y, width, height] = w.bounds;
    const status = w.type === 2108;
    if (x !== 0 || width !== screen.width || !height || height >= screen.height / 2 ||
        (status ? y !== 0 : y! + height !== screen.height)) return [];
    return [{ id: w.id, edge: status ? "status" : "gesture", top: y!, bottom: y! + height }];
  });
  const app = visible.filter(w => w.type < 2000 && (scope.window !== undefined ? w.id === scope.window : w.focused));
  const window = app.length === 1 ? app[0]!.id : undefined;
  const byIndex = new Map(nodes.map(n => [n.i, n]));
  const candidates = window === undefined ? [] : nodes.filter(n => {
    if (!n.rect || n.covered_by || n.visible === false || !(n.text || n.clickable) || !area(n.rect)) return false;
    if (reader !== "inspector" && (n.window !== String(window) || scope.bundle && n.bundle !== scope.bundle)) return false;
    const cx = (n.rect.x1 + n.rect.x2) / 2, cy = (n.rect.y1 + n.rect.y2) / 2;
    if (cx < 0 || cx >= screen.width || cy < 0 || cy >= screen.height) return false;
    // Both readers can retain labels beyond the scrollport with visible=true.
    for (let i = n.parent; i !== null; i = byIndex.get(i)?.parent ?? null) {
      const parent = byIndex.get(i), r = parent?.rect;
      if (r && isScrollContainer(parent!.type) && (cx < r.x1 || cx >= r.x2 || cy < r.y1 || cy >= r.y2)) return false;
    }
    return true;
  });
  const reason = !bands.length ? "no_visible_edge_bands" : !candidates.length ? "no_identified_app_content" : undefined;
  return { candidates, summary: { reader, display: scope.display, window, bands, checked: candidates.length,
    status: reason ? "unavailable" : "measured", reason } };
}

export async function readBars(target: string, scope: BarScope, screen: Display, signal: AbortSignal, windows?: WindowInfo[]) {
  const { dumpTree, listWindows } = await import("./ui.js");
  const [nodes, inventory] = await Promise.all([
    dumpTree(target, signal, { display: scope.display, unmerged: true }), windows ?? listWindows(target, true, signal)
  ]);
  return barEvidence(inventory, screen, scope, nodes, "unmerged");
}

/**
 * screen: window size in px; density: px per vp (deviceInfo VirtualPixelRatio, e.g. 3.5).
 * bundle: only the app's own elements (system bars and launcher are not the app's layout). Pure.
 */
export function checkLayout(nodes: LayoutNode[], screen: { w: number; h: number; x?: number; y?: number }, options: {
  bundle?: string; density?: number; limit?: number; bars?: ReturnType<typeof barEvidence>; text_checks?: boolean; min_target_vp?: number; strict_targets?: boolean;
  subtree?: { root: number; nodes: ReadonlySet<number> };
} = {}) {
  const byIndex = new Map(nodes.map((n) => [n.i, n]));
  const own = nodes.filter((n) => n.rect && n.covered_by?.extent !== "full" && n.visible !== false && (!options.bundle || n.bundle === options.bundle));
  const inScroll = (n: LayoutNode) => {
    for (let p = n.parent; p !== null; p = byIndex.get(p)?.parent ?? null) if (isScrollContainer(byIndex.get(p)?.type ?? "")) return true;
    return false;
  };
  const issues: LayoutIssue[] = [];
  const counts: Partial<Record<LayoutIssue["rule"], number>> = {};
  const subtree = options.subtree && { root: options.subtree.root, counts: { inside: 0, crossing: 0, outside: 0 } };
  const limit = options.limit ?? 20;
  let total = 0;
  function report(rule: LayoutIssue["rule"], node: LayoutNode, other?: LayoutNode, detail?: string) {
    total++;
    counts[rule] = (counts[rule] ?? 0) + 1;
    // Membership uses the same node identities as the finding, before the detail limit.
    const inside = options.subtree?.nodes.has(node.i);
    const relation = !options.subtree ? undefined : other && inside !== options.subtree.nodes.has(other.i)
      ? "crossing" : inside ? "inside" : "outside";
    if (subtree && relation) subtree.counts[relation]++;
    if (issues.length < limit || limit < 0)
      issues.push({ rule, element: rule === "placeholder" || rule === "system_bar" ? `${node.type} #${node.i}` : label(node), bounds: box(node), ...(node.source && { source: node.source }),
        ...(relation && { subtree: relation }), ...(relation === "crossing" && { inside: inside ? "element" : "other" }),
        ...(other && { other: label(other), other_bounds: box(other), ...(other.source && { other_source: other.source }) }), ...(detail && { detail }) });
  }
  const interesting = own.filter((n) => n.text || n.clickable);
  const density = options.density && Number.isFinite(options.density) && options.density > 0 ? options.density : undefined;
  const { x = 0, y = 0 } = screen;

  const evidence = { ...(options.bars && { bar_check: options.bars.summary }), ...(subtree && { subtree }) };
  if (options.bars) {
    const { candidates, summary } = options.bars;
    for (const n of candidates) {
      const r = n.rect!, cy = (r.y1 + r.y2) / 2;
      const band = summary.bands.find(b => cy >= b.top && cy < b.bottom);
      if (band) report("system_bar", n, undefined, `Center in ${band.edge} window ${band.id} on display ${summary.display} (display px)`);
    }
  }
  for (const n of interesting) {
    const r = n.rect!;
    const w = r.x2 - r.x1, h = r.y2 - r.y1;
    if (w <= 0 || h <= 0) {
      if (n.text) report("collapsed", n);
      continue;
    }
    const out = r.x1 < x - 2 || r.x2 > x + screen.w + 2 || r.y1 < y - 2 || r.y2 > y + screen.h + 2;
    if (options.text_checks && typeof n.text === "string" && r.x2 > x && r.y2 > y && r.x1 < x + screen.w && r.y1 < y + screen.h) {
      const problem = placeholder(n.text);
      if (problem) report("placeholder", n, undefined, problem);
    }
    if (out && !inScroll(n)) report("offscreen", n, undefined, `screen ${screen.w}x${screen.h}`);
    if (n.clickable && density && (w / density < (options.min_target_vp ?? 32) || h / density < (options.min_target_vp ?? 32)) && n.type !== "Text")
      report("tiny_target", n, undefined, `${Math.round(w / density)}x${Math.round(h / density)} vp`);
  }

  // Overlapping tap targets: siblings-or-cousins only (a clickable child inside a clickable card is normal).
  const ancestor = (a: LayoutNode, b: LayoutNode) => {
    for (let p = b.parent; p !== null; p = byIndex.get(p)?.parent ?? null) if (p === a.i) return true;
    return false;
  };
  // Only labelled targets count: an unlabelled clickable container (gesture catcher, tab bar background
  // stack seen on HarmonyOS Tabs) legitimately underlies the real buttons.
  const targets = interesting.filter(n => n.clickable && (n.text || n.key) && area(n.rect!) > 0);
  const distinctStarts = (axis: "x1" | "y1") => new Set(targets.map(n => n.rect![axis])).size;
  const horizontal = distinctStarts("x1") > distinctStarts("y1");
  const start = horizontal ? "x1" : "y1", end = horizontal ? "x2" : "y2";
  const spans = targets.map((n, order) => ({ order, start: n.rect![start], maxEnd: n.rect![end] })).sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) spans[i]!.maxEnd = Math.max(spans[i - 1]!.maxEnd, spans[i]!.maxEnd);
  for (const [order, a] of targets.entries()) {
    const ra = a.rect!;
    const lo = ra[start], hi = ra[end], size = area(ra);
    // Skip every prefix ending before a, then stop at the first interval starting beyond a.
    let left = 0, right = spans.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (spans[mid]!.maxEnd <= lo) left = mid + 1;
      else right = mid;
    }
    const matches: number[] = [];
    for (let i = left; i < spans.length && spans[i]!.start < hi; i++) {
      const next = spans[i]!.order;
      if (next <= order) continue;
      const rb = targets[next]!.rect!;
      const inter = area({ x1: Math.max(ra.x1, rb.x1), y1: Math.max(ra.y1, rb.y1), x2: Math.min(ra.x2, rb.x2), y2: Math.min(ra.y2, rb.y2) });
      if (inter > 0.3 * Math.min(size, area(rb)) && !ancestor(a, targets[next]!) && !ancestor(targets[next]!, a)) matches.push(next);
    }
    // Device tree order determines the public issue order, including which issues survive the limit.
    if (issues.length < limit || limit < 0) matches.sort((a, b) => a - b);
    for (const next of matches) report("overlap", a, targets[next]);
  }

  // Text cut by its parent: the parent does not scroll and the text sticks out by more than 2 px.
  for (const n of own) {
    if (!n.text || n.parent === null || inScroll(n)) continue;
    const p = byIndex.get(n.parent);
    if (!p?.rect || area(p.rect) === 0) continue;
    const r = n.rect!, q = p.rect;
    if (r.x1 < q.x1 - 2 || r.x2 > q.x2 + 2 || r.y1 < q.y1 - 2 || r.y2 > q.y2 + 2)
      report("clipped", n, p);
  }

  // Nothing of the app on screen (covered by a system dialog, still starting, crashed): no verdict.
  if (!interesting.length) return { ...evidence, passed: false, checked: 0, counts, issues, error: "No elements of the app on screen (covered by a dialog, still loading, or not in front): nothing was checked" };
  const missingDensity = !density && interesting.some(n => n.clickable && n.type !== "Text");
  return { ...evidence, passed: !options.bars?.summary.reason && !(missingDensity && options.strict_targets) && (total === 0 || (!options.strict_targets && total === counts.tiny_target)),
    checked: interesting.length, checked_unit: "nodes", density_source: density ? "device" : "unavailable", counts,
    ...(missingDensity ? { skipped_rule: "tiny_target", hint: "Device density unavailable. Touch target size in vp could not be measured." } : {}),
    issues: limit < 0 ? issues : issues.slice(0, limit), ...(limit >= 0 && total > limit ? { more: total - limit } : {}) };
}

/** Keep the historical defaults. Fixed-size devices are opt-in, never sent a fold command. */
const DEFAULT_FORMS = ["foldable", "widefold", "triplefold"];
const LAYOUT_FORMS: Record<string, { device_type: string; states: string[] }> = {
  phone: { device_type: "phone", states: ["default"] },
  tablet: { device_type: "tablet", states: ["default"] },
  foldable: { device_type: "foldable", states: ["open", "close"] },
  widefold: { device_type: "widefold", states: ["open", "close"] },
  triplefold: { device_type: "triplefold", states: ["triple", "double", "single"] },
};

/* ------------------------------- device runs ------------------------------- */

export interface LayoutInput {
  project: string; product?: string; module?: string; text_checks?: boolean; bar_checks?: boolean;
  state_checks?: { form?: string; state?: string; visible?: import("./selectors.js").Selector; hidden?: import("./selectors.js").Selector }[];
  forms?: string[]; then_flow?: string; flow_variables?: Record<string, string>;
  /** keep the emulators running afterwards (default: stop the ones this check started) */
  keep_running?: boolean;
  min_target_vp?: number; strict_targets?: boolean;
}
type Log = (m: string) => void;

/** Newest downloaded image for a device type (os_version string as the Emulator CLI wants it). */
async function newestImage(deviceType: string, signal: AbortSignal) {
  const { images } = await import("./emulator.js");
  const list = (await images(deviceType, signal)).images.filter((i) => i.downloaded && i.device_type?.toLowerCase() === deviceType);
  const api = (v: string | undefined) => Number(/\((\d+)(?:\.\d+)*\)/.exec(v ?? "")?.[1] ?? 0);
  return list.sort((a, b) => api(b.os_version) - api(a.os_version))[0]?.os_version;
}

/** One owned instance, shared by layout and card matrices. Never touches a user's instance. */
export async function withOwnedEmulator<T>(input: { owner: string; purpose: string; device_type: string; os_version: string; keep_running?: boolean },
  signal: AbortSignal, work: (instance: { name: string; target: string; instancePath: string }) => Promise<T>): Promise<T> {
  const emu = await import("./emulator.js");
  await emu.requireDisposableEmulator(signal);
  const available = (await emu.images(input.device_type, signal)).images;
  invariant(available.some((i) => i.downloaded && i.device_type?.toLowerCase() === input.device_type && i.os_version === input.os_version),
    "CAPABILITY_UNAVAILABLE", "No installed image matches the explicit emulator constraints", { device_type: input.device_type, os_version: input.os_version });
  // SDK -stop addresses names in the default registry. Pin its UUID and path, never
  // create in a private registry and then stop a same-named default instance.
  const prefix = `deveco_${input.purpose}_${input.owner}`.replace(/[^\w]/g, "_").slice(0, 43);
  const name = prefix + "_" + crypto.randomBytes(8).toString("hex");
  const matching = async (s: AbortSignal) => (await emu.listEmulators(s, true)).filter(row => row.name === name);
  await emu.createEmulator({ name, device_type: input.device_type, os_version: input.os_version, auto_accept_license: false }, signal);
  const rows = await matching(AbortSignal.timeout(30000)).catch(error => {
    throw new ToolError("EMULATOR_CLEANUP_FAILED", "Cannot verify the newly created emulator. Inspect it before cleanup",
      { name, cleanup: errorResult(error) });
  });
  const row = rows[0];
  invariant(rows.length === 1 && row && "uuid" in row && row.uuid && row.uuid.trim() && row.instancePath && row.instancePath.trim(),
    "EMULATOR_CLEANUP_FAILED", "Cannot identify the newly created emulator. Inspect it before cleanup", { name });
  const { uuid, instancePath } = row;
  const check = async (s: AbortSignal) => {
    const current = await matching(s);
    invariant(current.length === 1 && "uuid" in current[0]! && current[0].uuid === uuid && current[0].instancePath === instancePath,
      "CONFLICT", "Temporary emulator identity changed", { name, uuid, instancePath });
  };
  let completed = false, original: unknown;
  try {
    const started = await emu.startEmulator(name, { boot_mode: "coldboot", window: false, auto_accept_license: false }, signal);
    invariant(started.target, "EVIDENCE_MISSING", "Owned emulator started without a target receipt");
    await check(signal);
    const result = await work({ name, target: started.target, instancePath });
    signal.throwIfAborted(); completed = true; return result;
  } catch (error) { original = error; throw error; }
  finally {
    if (!input.keep_running || !completed) {
      const cleanup = AbortSignal.timeout(90000);
      try {
        await check(cleanup);
        await emu.stopEmulator(name, cleanup);
        await check(cleanup);
        await emu.deleteEmulator(name, cleanup);
        invariant(!(await matching(cleanup)).length, "EFFECT_UNCERTAIN", "Temporary emulator still listed after deletion", { name, uuid });
      } catch (error) {
        throw new ToolError("EMULATOR_CLEANUP_FAILED", "Owned emulator cleanup failed; it is not retried automatically", { instancePath, name, uuid,
          ...(original ? { original: errorResult(original) } : {}), cleanup: errorResult(error) });
      }
    }
  }
}

type MatrixState = {
  state: string; passed: boolean; checked: number; counts?: ReturnType<typeof checkLayout>["counts"];
  window?: string; viewport_vp?: { w: number; h: number }; screenshot?: string; tree?: string;
  error?: unknown; flow?: unknown; assertion_passed?: boolean;
};
type MatrixReport = { form: string; module?: string; package_sha256?: string; results?: MatrixState[]; error?: unknown; skipped?: string };

/** Compare observed rule counts only. A different number of nodes can be intentional on a wider screen. */
function compareLayouts(reports: MatrixReport[]) {
  const samples = reports.flatMap(({ form, results }) => (results ?? [])
    .filter(row => row.checked && row.viewport_vp && row.counts && row.screenshot && row.tree && row.assertion_passed !== false)
    .map(row => ({ sample: `${form}/${row.state}`, viewport_vp: row.viewport_vp!, counts: row.counts! })));
  const first = samples[0];
  if (!first) return undefined;
  const changes = samples.slice(1).map(item => {
    const delta: Record<string, number> = {};
    for (const rule of ["offscreen", "overlap", "clipped", "collapsed", "tiny_target"] as const) {
      const difference = (item.counts[rule] ?? 0) - (first.counts[rule] ?? 0);
      if (difference) delta[rule] = difference;
    }
    return { sample: item.sample, viewport_vp: item.viewport_vp, issue_count_delta: delta };
  });
  return changes.length ? { baseline: first.sample, viewport_vp: first.viewport_vp, changes } : undefined;
}

/** Install once per form. Re-check final flow assertions after resizing without replaying mutations. */
async function checkForm(form: string, input: LayoutInput, packages: string[], app: { bundle: string; ability: string; module: string },
  signal: AbortSignal, log: Log, owner: string, assertion?: import("./flows.js").Flow["assert"]) {
  const spec = LAYOUT_FORMS[form]!;
  const emu = await import("./emulator.js");
  const device = await import("./device.js");
  const { dumpTree, listWindows, select, saveTree } = await import("./ui.js");
  const { screenshot } = await import("./ui-media.js");
  const osVersion = await newestImage(spec.device_type, signal);
  if (!osVersion) return { form, skipped: `no downloaded ${spec.device_type} image` };
  return withOwnedEmulator({ owner, purpose: form, device_type: spec.device_type, os_version: osVersion, keep_running: input.keep_running }, signal, async ({ name, target, instancePath }) => {
    log(`${form}: installing`);
    await device.install(target, packages, signal);
    await device.launch(target, app.bundle, app.ability, app.module, signal, { restart: true });
    await settleApp(target, app.bundle, signal, log);
    const results: MatrixState[] = [];
    let navigated = false;
    for (const state of spec.states) {
      signal.throwIfAborted();
      try {
        if (spec.states.length > 1) {
          await emu.scenario(name, { action: "fold", state }, signal);
          await new Promise((r) => setTimeout(r, 2500));
          await settleApp(target, app.bundle, signal, log);
        }
        // Re-read after each resize. Coordinates and pixel density can both change.
        const { screen, density } = await device.deviceScreen(target, signal);
        if (!navigated && input.then_flow) {
          const { replayFlow } = await import("./flows.js");
          const flow = await replayFlow(input.project, input.then_flow, target, input.flow_variables ?? {},
            { attach: true, screen: { w: screen.width, h: screen.height } }, signal, log)
            .catch(error => ({ passed: false, error: errorResult(error) }));
          signal.throwIfAborted();
          if (!flow.passed) {
            results.push({ state, passed: false, checked: 0, flow });
            break; // a failed navigation cannot safely be replayed or treated as target-page evidence
          }
          navigated = true;
        }
        const [nodes, windows] = await Promise.all([dumpTree(target, signal), listWindows(target, !!input.bar_checks, signal)]);
        const size = layoutViewport(nodes, app.bundle, windows, screen);
        const bars = input.bar_checks ? await readBars(target, { display: 0, bundle: app.bundle }, screen, signal, windows) : undefined;
        const check = checkLayout(nodes, size, { bundle: app.bundle, bars, density, text_checks: input.text_checks, min_target_vp: input.min_target_vp, strict_targets: input.strict_targets });
        const conditions = (input.state_checks ?? []).flatMap((rule, index) =>
          (!rule.form || rule.form === form) && (!rule.state || rule.state === state) ? [{ rule, index }] : []);
        const checks = [...conditions, ...(assertion ? [{ rule: assertion, index: "flow" }] : [])].map(({ rule, index }) => {
          const selector = (rule.visible ?? rule.hidden)!;
          const matches = select(nodes, { ...selector, bundle: selector.bundle ?? app.bundle }).length;
          return { index, matches, passed: (matches > 0) === !!rule.visible };
        });
        const assertionPassed = checks.length ? checks.every(check => check.passed) : undefined;
        const [tree, shot] = await Promise.allSettled([saveTree(nodes), screenshot(target, { format: "jpeg", width: 720, measuredScreen: screen, artifactOnly: true }, signal)]);
        signal.throwIfAborted();
        const evidence = { tree: tree.status === "fulfilled" ? tree.value?.artifact_id : undefined,
          screenshot: shot.status === "fulfilled" ? shot.value?.artifact_id : undefined };
        const missing = !evidence.tree || !evidence.screenshot;
        results.push({ state, window: `${size.w}x${size.h}`, ...check, ...evidence,
          ...(density && Number.isFinite(density) && density > 0 ? { viewport_vp: { w: Math.round(size.w / density), h: Math.round(size.h / density) } } : {}),
          ...(assertionPassed === undefined ? {} : { assertion_passed: assertionPassed, checks }),
          passed: check.passed && !missing && assertionPassed !== false,
          ...(missing ? { error: { code: "EVIDENCE_MISSING", tree: tree.status === "rejected" ? errorResult(tree.reason) : undefined,
            screenshot: shot.status === "rejected" ? errorResult(shot.reason) : undefined } } : {}) });
      } catch (error) {
        signal.throwIfAborted();
        results.push({ state, passed: false, checked: 0, error: errorResult(error) });
      }
    }
    return { form, device: name, os_version: osVersion, results, ...(input.keep_running ? { emulator: name, instance_path: instancePath, retained: true } : {}) };
  });
}

/**
 * Handle initial consent and setup pages, then wait until the app's own UI is on screen.
 */
async function settleApp(target: string, bundle: string, signal: AbortSignal, log: Log) {
  const { dumpTree, acceptAgreements, invalidate } = await import("./ui.js");
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    invalidate(target);
    const initial = await dumpTree(target, signal);
    const consent = await acceptAgreements(target, signal, initial);
    if (consent.accepted.length) log(`completed ${consent.accepted.length} automatic UI decisions`);
    const nodes = consent.nodes ?? initial;
    if (nodes.some((n) => n.bundle === bundle && n.visible !== false && n.rect && (n.text || n.clickable))) return;
    await new Promise((r) => setTimeout(r, 800));
  }
  throw new ToolError("EVIDENCE_MISSING", "App UI was not ready before the layout deadline", { bundle });
}

/** Window bounds apply only if the observed app content identifies one visible window. */
export function layoutViewport(nodes: UiNode[], bundle: string | undefined, windows: WindowInfo[], screen?: { width: number; height: number }) {
  const ids = new Set(nodes.filter(n => n.bundle === bundle && n.visible !== false && n.rect && (n.text || n.clickable)).map(n => n.window));
  const win = ids.size === 1 && windows.find(w => w.visible && ids.has(String(w.id)));
  if (win && win.bounds && win.bounds[2]! > 0 && win.bounds[3]! > 0) {
    const [x, y, w, h] = win.bounds;
    return { x: x!, y: y!, w: w!, h: h! };
  }
  invariant(screen && screen.width > 0 && screen.height > 0, "EVIDENCE_MISSING", "Unable to measure the app window or display");
  return { w: screen.width, h: screen.height };
}

/** Run the check on every requested form, one emulator at a time (memory), reporting per form. */
export async function layoutCheck(input: LayoutInput, signal: AbortSignal, log: Log, owner = crypto.randomBytes(8).toString("hex")) {
  const { inspectProject, mainAbility, buildOutputs } = await import("./project.js");
  const project = inspectProject(input.project, input.product);
  invariant(project.bundleName, "PROJECT_INVALID", "bundleName missing");
  const forms = input.forms ?? DEFAULT_FORMS;
  invariant(forms.length && new Set(forms).size === forms.length, "INVALID_INPUT", "Specify distinct layout forms");
  const unknown = forms.filter((f) => !Object.hasOwn(LAYOUT_FORMS, f));
  invariant(!unknown.length, "INVALID_INPUT", `Unknown forms: ${unknown.join(", ")}`, { forms: Object.keys(LAYOUT_FORMS) });
  const entries = project.modules.filter(m => m.type === "entry" && (!input.module || m.name === input.module));
  invariant(entries.length, input.module ? "INVALID_INPUT" : "PROJECT_INVALID", "No matching entry module", { module: input.module });
  const { validateSelector } = await import("./ui-query.js");
  for (const rule of input.state_checks ?? []) {
    invariant(forms.some(form => (!rule.form || form === rule.form) && (!rule.state || LAYOUT_FORMS[form]!.states.includes(rule.state))),
      "INVALID_INPUT", "State check does not match any requested form/state", { form: rule.form, state: rule.state });
    const selector = (rule.visible ?? rule.hidden)!;
    validateSelector(selector);
    invariant(!selector.bundle || selector.bundle === project.bundleName, "INVALID_INPUT", "Matrix checks must select the project bundle");
  }
  const hsp = await buildOutputs(project, "assembleHsp", project.modules.filter((m) => m.type === "shared"));
  const artifacts = new Map<string, Awaited<ReturnType<typeof buildOutputs>>>();
  const reports: MatrixReport[] = [];
  let flow;
  if (input.then_flow) {
    const { readFlow, requireFlowVariables } = await import("./flows.js");
    flow = readFlow(input.project, input.then_flow);
    invariant(flow.app.bundleName === project.bundleName, "INVALID_INPUT", "Layout flow belongs to a different app");
    requireFlowVariables(flow, input.flow_variables);
  }
  for (const form of forms) {
    const candidates = entries.filter(entry => {
      const supported = entry.deviceTypes.map(t => t.toLowerCase());
      return !supported.length || supported.includes(form) || (supported.includes("default") && form !== "tablet")
        || (supported.includes("phone") && DEFAULT_FORMS.includes(form)) || (form === "triplefold" && supported.includes("tablet"));
    });
    if (!candidates.length) { reports.push({ form, skipped: "Entry deviceTypes exclude " + form }); continue; }
    try {
      invariant(candidates.length === 1, "INVALID_INPUT", "Multiple entries support " + form + ". Specify module: " + candidates.map(m => m.name).join(", "));
      const entry = candidates[0]!, main = mainAbility(project, entry.name);
      invariant(!flow || flow.app.module === main.module, "INVALID_INPUT", "Layout flow belongs to a different entry");
      if (!artifacts.has(entry.name)) artifacts.set(entry.name, await buildOutputs(project, "assembleHap", [entry]));
      const haps = artifacts.get(entry.name)!;
      invariant(haps.length === 1, "NOT_FOUND", "Build the requested entry first: " + entry.name);
      const packages = [...haps, ...hsp].map(p => p.path);
      const result = await checkForm(form, input, packages, { bundle: project.bundleName, ability: main.ability, module: main.module }, signal, log, owner, flow?.assert);
      reports.push({ ...result, module: main.module, package_sha256: haps[0]!.sha256 });
    } catch (error) {
      if (error instanceof ToolError && error.code === "EMULATOR_CLEANUP_FAILED") throw error;
      signal.throwIfAborted();
      const e = error as { code?: string; message: string; hint?: string };
      reports.push({ form, error: { code: e.code, message: e.message.slice(0, 300), ...(e.hint ? { hint: e.hint } : {}) } });
    }
  }
  const rows = reports.flatMap(({ form, results }) => (results ?? []).map(row => ({ form, ...row })));
  const failed = rows.filter(row => !row.passed).map(row => `${row.form}/${row.state}`);
  const checked = rows.filter(row => row.checked > 0).length;
  const comparison = compareLayouts(reports);
  return { passed: checked > 0 && failed.length === 0 && reports.every(r => !r.error && !r.skipped && r.results?.length === LAYOUT_FORMS[r.form]!.states.length),
    checked_states: checked, failed, forms: reports, ...(comparison ? { comparison } : {}) };
}
