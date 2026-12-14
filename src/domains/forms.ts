import { setTimeout as delay } from "node:timers/promises";
import { act, center, dumpTree, invalidate, select, subtree, type UiNode } from "./ui.js";
import { bundleDump, hilog, shell } from "./device.js";
import { entryGraph } from "./entries.js";
import { requireUsable, usable } from "./ui-visibility.js";
import { normalizeDeviceType } from "./project.js";
import { errorResult, invariant, ToolError } from "../core/errors.js";

export interface FormInput {
  target: string; project?: string; product?: string; bundle?: string;
  form_index?: number; max_pages?: number; then_flow?: string;
}
interface FormInstance {
  bundle: string; instance_id: string; key: string; page: number | null;
  bounds: UiNode["rect"]; text: string[];
}

type ManagerEntry = { bundle: string; module: string; ability: string; name: string; instance_id?: string };

/** These dumps list registered providers and durable records, not a count of visible cards. */
export function formManagerRows(text: string, kind: "providers" | "storage") {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const entries: ManagerEntry[] = [];
  let current: ManagerEntry | undefined;
  const fields: Record<string, keyof ManagerEntry> = { bundleName: "bundle", moduleName: "module", abilityName: "ability", formName: "name" };
  const invalid = () => ({ status: "unrecognized" as const, entries: [] as ManagerEntry[] });
  if (!lines.some(line => /^-+FormMgr-+$/.test(line)) || lines.some(line => /^(?:Error|Permission denied|\[FAIL\])/i.test(line))) return invalid();
  for (const line of lines) {
    const start = (kind === "providers" ? /^bundleName #([\w.]+)$/ : /^FormId #(-?\d+)$/).exec(line);
    if (start) {
      current = { bundle: "", name: "", module: "", ability: "" };
      if (kind === "providers") current.bundle = start[1]!;
      else current.instance_id = start[1]!;
      entries.push(current);
    } else if (/^(?:bundleName|FormId)\s*#/.test(line)) return invalid();
    else if (current) {
      const attr = /^(bundleName|moduleName|abilityName|formName)\s+\[([^\]]+)\]$/.exec(line);
      if (attr) {
        const key = fields[attr[1]!]!;
        if (current[key]) return invalid();
        current[key] = attr[2]!.trim();
      }
    }
  }
  const count = /Total Storage-Form count is (\d+)/.exec(text);
  if (kind === "storage" && count && +count[1]! !== entries.length) return invalid();
  if (entries.some(item => !item.name || !item.bundle || !item.module || !item.ability)) return invalid();
  return { status: entries.length || count ? "reported" as const : "not_reported" as const, entries };
}

async function manager(target: string, kind: "providers" | "storage", signal: AbortSignal) {
  const command = kind === "providers" ? "-b" : "-s";
  const r = await shell(target, [`hidumper -s FormMgr -a '${command}'`], signal, 10000);
  signal.throwIfAborted();
  if (r.code !== 0 || r.truncated || r.stderr.trim()) return { status: "unavailable" as const, entries: [] as ManagerEntry[] };
  return formManagerRows(r.stdout, kind);
}

export async function platformForms(input: FormInput, signal: AbortSignal) {
  const { bundle } = formContext(input);
  const [providers, storage] = await Promise.all([manager(input.target, "providers", signal), manager(input.target, "storage", signal)]);
  const own = (row: ManagerEntry) => row.bundle === bundle;
  invariant(providers.status === "reported" || storage.status === "reported", "CAPABILITY_UNAVAILABLE",
    "No recognized FormMgr data", { providers: providers.status, storage: storage.status });
  return { bundle, target: input.target, source: "FormMgr", providers: { status: providers.status, entries: providers.entries.filter(own) },
    storage: { status: storage.status, entries: storage.entries.filter(own) }, scope: "Registered providers and stored identities only. No UI action or rendering claim." };
}

/** A host adapter based on observed system structure; unknown hosts are explicitly unsupported. */
function desktopForms(nodes: UiNode[]): FormInstance[] {
  const result = new Map<string, FormInstance>();
  for (const node of nodes) {
    const match = /^(?:SwiperPage_)?FormItem_(.+)_(-?\d+)$/.exec(node.key ?? "");
    if (!match || !node.rect || node.visible === false) continue;
    let owner = node;
    while (owner.parent !== null && !/^SwiperPage_Grid_WorkSpace_\d+$/.test(owner.key ?? "")) owner = nodes[owner.parent]!;
    const page = /^SwiperPage_Grid_WorkSpace_(\d+)$/.exec(owner.key ?? "")?.[1];
    const item = { bundle: match[1]!, instance_id: match[2]!, key: node.key!, page: page === undefined ? null : Number(page), bounds: node.rect,
      text: [...new Set(subtree(nodes, node.i).map((n) => n.text).filter(Boolean))].slice(0, 20) };
    if (!result.has(`${item.bundle}:${item.instance_id}`)) result.set(`${item.bundle}:${item.instance_id}`, item);
  }
  return [...result.values()];
}

function centerForms(nodes: UiNode[], bundle: string) {
  return nodes.flatMap((n) => {
    const prefix = `FormCenterFormItem_Stack_${bundle}_`;
    if (!n.key?.startsWith(prefix) || !/^\d+$/.test(n.key.slice(prefix.length))) return [];
    let owner = n;
    while (owner.parent !== null && !/^SwiperItemView_Column_/.test(owner.key ?? "")) owner = nodes[owner.parent]!;
    return [{ index: Number(n.key.slice(prefix.length)), key: n.key, bounds: n.rect,
      labels: [...new Set(subtree(nodes, owner.i).map((v) => v.text).filter(Boolean))].slice(0, 12) }];
  });
}

function selectedPreview(candidates: ReturnType<typeof centerForms>) {
  const width = (item: typeof candidates[number]) => item.bounds ? item.bounds.x2 - item.bounds.x1 : 0;
  const [selected, next] = candidates.filter(v => width(v) > 0).sort((a, b) => width(b) - width(a));
  invariant(selected, "CAPABILITY_UNAVAILABLE", "This card center exposes no recognized preview identity");
  invariant(!next || width(selected) > width(next), "UI_AMBIGUOUS", "Cannot determine which preview is selected");
  return selected;
}

const desktopWorkspaces = (nodes: UiNode[]) => nodes.filter((n) => /^SwiperPage_Grid_WorkSpace_\d+$/.test(n.key ?? "") && n.rect && n.visible !== false);
const desktopWorkspace = (nodes: UiNode[]) => desktopWorkspaces(nodes)[0];
function desktopPage(nodes: UiNode[]) {
  const node = desktopWorkspace(nodes);
  invariant(node, "CAPABILITY_UNAVAILABLE", "The current UI is not a supported desktop page", undefined, "Unlock the selected device and return to its desktop; lock-screen and other hosts require separate adapters");
  return { index: Number(node.key!.match(/(\d+)$/)![1]), node: exact(nodes, "GridSwiper_Stack_Swiper"),
    indices: desktopWorkspaces(nodes).map((n) => Number(n.key!.match(/(\d+)$/)![1])) };
}
async function fresh(target: string, signal: AbortSignal) { invalidate(target); return dumpTree(target, signal); }
/** Home and page animations complete asynchronously; observe readiness without replaying actions. */
async function desktopNodes(target: string, signal: AbortSignal) {
  let nodes = await fresh(target, signal);
  for (let attempt = 0; !desktopWorkspace(nodes) && attempt < 20; attempt++) {
    await delay(250, undefined, { signal });
    nodes = await fresh(target, signal);
  }
  desktopPage(nodes); // Unknown/locked hosts still fail explicitly when the bounded wait expires.
  return nodes;
}
async function slide(target: string, node: UiNode, left: boolean, signal: AbortSignal) {
  requireUsable(node);
  const r = node.rect!, catalog = node.key === "FormCenterSwiper";
  // Interactive card content can consume a horizontal swipe. Use the
  // swiper's heading band for catalogs, the workspace body for desktops.
  const inset = catalog ? .22 : .15;
  const x = (f: number) => Math.round(r.x1 + (r.x2 - r.x1) * f);
  const y = Math.round(r.y1 + (r.y2 - r.y1) * (catalog ? .09 : .6));
  await act(target, { action: "swipe", x: x(left ? 1 - inset : inset), y,
    x2: x(left ? inset : 1 - inset), y2: y, speed: catalog ? 1250 : 1000 }, signal, true);
  await delay(250, undefined, { signal });
}
async function click(target: string, node: UiNode, signal: AbortSignal, long = false) {
  requireUsable(node);
  await act(target, { action: long ? "long_click" : "click", ...center(node) }, signal, true);
  await delay(250, undefined, { signal });
}
function exact(nodes: UiNode[], key: string) {
  const matches = select(nodes, { key });
  invariant(matches.length === 1, "CAPABILITY_UNAVAILABLE", `Expected one system control: ${key}`, { matches: matches.length }, "Inspect this host version with ui tree; no coordinate fallback was attempted");
  return matches[0]!;
}

/** Bounded desktop traversal. The first match stops the scan on its page. */
async function scan<T>(input: FormInput, signal: AbortSignal, match?: (nodes: UiNode[], forms: FormInstance[]) => T | undefined) {
  const limit = input.max_pages ?? 12, seen = new Set<number>(), visited = new Set<number>(), instances = new Map<string, FormInstance>();
  // This adapter handles only identified system controls. Do not accept unrelated prompts or re-read the same desktop before each gesture.
  await act(input.target, { action: "key", key: "Home" }, signal, true);
  let nodes = await desktopNodes(input.target, signal), page = desktopPage(nodes);
  for (let i = 0; page.index !== 0 && i < limit; i++) {
    const previous = page.index;
    await slide(input.target, page.node, false, signal);
    nodes = await desktopNodes(input.target, signal); page = desktopPage(nodes);
    if (page.index === previous) break;
  }
  const fromFirst = page.index === 0;
  const covered = () => fromFirst && seen.size === Math.max(...seen) + 1;
  for (let i = 0; i < limit; i++) {
    page = desktopPage(nodes);
    if (visited.has(page.index)) return { instances: [...instances.values()], pages: [...seen], complete: covered(), nodes, found: undefined };
    visited.add(page.index);
    page.indices.forEach((index) => seen.add(index));
    const forms = desktopForms(nodes);
    for (const item of forms) instances.set(`${item.bundle}:${item.instance_id}`, item);
    const found = match?.(nodes, forms);
    if (found !== undefined) return { instances: [...instances.values()], pages: [...seen], complete: false, nodes, found };
    await slide(input.target, page.node, true, signal);
    nodes = await desktopNodes(input.target, signal);
  }
  return { instances: [...instances.values()], pages: [...seen], complete: covered() && visited.has(desktopPage(nodes).index), nodes, found: undefined };
}

export async function inventoryForms(input: FormInput, signal: AbortSignal) {
  const bundle = input.project || input.bundle ? formContext(input).bundle : undefined;
  const { instances, pages, complete } = await scan(input, signal);
  // Launcher mutations are asynchronous. Read storage after the desktop traversal,
  // so a record seen just before the UI removal is not mistaken for a later survivor.
  const storage = bundle ? await manager(input.target, "storage", signal) : undefined;
  const stored = storage?.entries.filter(row => row.bundle === bundle).map(row => row.instance_id!) ?? [];
  const observed = bundle ? instances.filter(item => item.bundle === bundle) : instances;
  return { instances: observed, pages, complete, target: input.target, bundle, host: "desktop", scope: "observed-desktop-pages",
    coverage: { pages_complete: complete, observed_instances: observed.length, storage_status: storage?.status,
      stored_ids: stored, stored_not_observed: stored.filter(id => !observed.some(item => item.instance_id === id)),
      hidden_instances_excluded: true }, runtime_rendering: "not-judged" };
}

export function formContext(input: FormInput) {
  const graph = input.project ? entryGraph(input.project, input.product) : undefined;
  const bundle = input.bundle ?? graph?.bundle;
  invariant(bundle && /^[\w.]+$/.test(bundle), "INVALID_INPUT", "A project with bundleName or an explicit bundle is required");
  invariant(!graph?.bundle || graph.bundle === bundle, "CONFLICT", "Project and bundle do not match");
  return { bundle, graph };
}

async function openCenter(input: FormInput, signal: AbortSignal) {
  const { bundle } = formContext(input);
  // Observed desktop versions use either container; their nested AppIcon_Image is the same entry.
  const { data } = await bundleDump(input.target, bundle, signal);
  const entries = (data?.hapModuleInfos ?? []).flatMap(m => {
    const module = m.moduleName ?? m.name;
    const names = new Set([m.mainAbility, m.mainElementName, ...m.abilityInfos?.map(a => a.name) ?? []]);
    return [...names].flatMap(ability => module && ability ? [
      `Container_AppIcon_Image_${bundle}${ability}${module}`, `AppIconCommonView_${bundle}.${ability}`,
    ] : []);
  });
  invariant(entries.length, "CAPABILITY_UNAVAILABLE", "No installed entry identities available for this desktop");
  const matchesEntry = (key: string) => entries.some(prefix => key.startsWith(prefix) && /^(?:\d+)?(?:_.*)?$/.test(key.slice(prefix.length)));
  const located = await scan(input, signal, (nodes) => {
    const icons = nodes.filter(n => usable(n) && matchesEntry(n.key ?? ""));
    return icons.length ? icons : undefined;
  });
  const icons = located.found;
  invariant(icons, located.complete ? "NOT_FOUND" : "EVIDENCE_MISSING", "No exposed application icon matched the installed entries",
    { bundle, pages: located.pages, pages_complete: located.complete, folders_searched: false, action_sent_to_icon: false },
    "Use ui form platform for registered cards. Open the app icon on the desktop to inspect its card center.");
  invariant(icons.length === 1, "UI_AMBIGUOUS", "Multiple app entry icons; open the intended card center explicitly", { keys: icons.map((n) => n.key) });
  await click(input.target, icons[0]!, signal, true);
  let nodes = await fresh(input.target, signal);
  const menus = nodes.filter((n) => /^AppMenu_HorizontalMenuItem_fixedMenu/.test(n.key ?? "") && subtree(nodes, n.i).some((v) => /^(卡片|服务卡片|Widgets?|Cards?)$/i.test(v.text)));
  invariant(menus.length === 1, "CAPABILITY_UNAVAILABLE", "No unique system card menu was found", { bundle });
  await click(input.target, menus[0]!, signal);
  nodes = await fresh(input.target, signal);
  const centers = nodes.filter((n) => ["FormManagerView_Stack", "FormCenterSplitView_Navigation"].includes(n.key ?? "") && n.rect && n.visible !== false);
  invariant(centers.length === 1, "CAPABILITY_UNAVAILABLE", "No unique supported system card center was found", { matches: centers.length }, "Inspect this host version with ui tree; phone and observed split layouts are supported");
  // The center can expose a non-interactive first layout during its entrance
  // transition. Confirm a stable selection before navigating or adding.
  const preview = selectedPreview(centerForms(nodes, bundle));
  nodes = await fresh(input.target, signal);
  const confirmed = selectedPreview(centerForms(nodes, bundle));
  invariant(preview.index === confirmed.index, "EVIDENCE_MISSING", "Card center selection changed during startup",
    { initial: preview.index, selected: confirmed.index });
  return { bundle, nodes };
}

export async function catalogForms(input: FormInput, signal: AbortSignal) {
  const center = await openCenter(input, signal);
  const { bundle } = center, limit = input.max_pages ?? 30;
  let nodes = center.nodes;
  // Hosts can open on the default card in the middle of the catalog.
  // Confirm the leading boundary before claiming an enumeration is complete.
  for (let i = 0; i < limit; i++) {
    const previous = selectedPreview(centerForms(nodes, bundle)).index;
    if (previous === 0) break;
    await slide(input.target, exact(nodes, "FormCenterSwiper"), false, signal);
    nodes = await fresh(input.target, signal);
    if (selectedPreview(centerForms(nodes, bundle)).index === previous) break;
  }
  const fromFirst = selectedPreview(centerForms(nodes, bundle)).index === 0;
  const previews = new Map<number, ReturnType<typeof centerForms>[number]>(), visited = new Set<number>();
  for (let i = 0; i <= limit; i++) {
    const candidates = centerForms(nodes, bundle);
    for (const item of candidates) if (!previews.has(item.index)) previews.set(item.index, item);
    const selected = selectedPreview(candidates);
    if (visited.has(selected.index)) return { bundle, previews: [...previews.values()].sort((a, b) => a.index - b.index),
      complete: fromFirst && visited.size === Math.max(...visited) + 1 && visited.size === previews.size, selected_index: selected.index };
    if (i === limit) break;
    previews.set(selected.index, selected);
    visited.add(selected.index);
    await slide(input.target, exact(nodes, "FormCenterSwiper"), true, signal);
    nodes = await fresh(input.target, signal);
  }
  return { bundle, previews: [...previews.values()].sort((a, b) => a.index - b.index), complete: false };
}

type FormBaseline = Awaited<ReturnType<typeof inventoryForms>>;
interface Attachment { target: string; bundle: string; instance: FormInstance; started_at: number; selected_index: number; baseline: FormBaseline }

function addedForms(before: FormBaseline, after: FormInstance[], bundle: string) {
  const previous = new Set(before.instances.map((v) => `${v.bundle}:${v.instance_id}`));
  for (const id of before.coverage.stored_ids) previous.add(`${bundle}:${id}`);
  return after.filter((v) => v.bundle === bundle && !previous.has(`${v.bundle}:${v.instance_id}`));
}

export async function attachForm(input: FormInput, baseline: FormBaseline, signal: AbortSignal): Promise<Attachment> {
  invariant(baseline.target === input.target && (!baseline.bundle || baseline.bundle === formContext(input).bundle), "CONFLICT", "Inventory identity changed");
  invariant(baseline.complete, "EVIDENCE_MISSING", "A complete bounded desktop inventory is required before adding a test form");
  const started = Date.now();
  let index = input.form_index, nodes: UiNode[];
  const { bundle } = formContext(input);
  if (index === undefined) {
    const catalog = await catalogForms(input, signal);
    invariant(catalog.complete, "EVIDENCE_MISSING", "Card center enumeration reached its bound", catalog);
    invariant(catalog.previews.length === 1, "INVALID_INPUT", "Select form_index from ui form catalog; indices do not prove declaration identity", { previews: catalog.previews });
    index = catalog.previews[0]!.index;
    nodes = await fresh(input.target, signal);
  } else {
    // Only an exact selected preview is needed. Do not visit the far edge and return.
    nodes = (await openCenter(input, signal)).nodes;
    const visited = new Set<number>();
    for (let i = 0; i < (input.max_pages ?? 30); i++) {
      const current = selectedPreview(centerForms(nodes, bundle)).index;
      if (current === index || visited.has(current)) break;
      visited.add(current);
      await slide(input.target, exact(nodes, "FormCenterSwiper"), current < index, signal);
      nodes = await fresh(input.target, signal);
    }
  }
  const selected = selectedPreview(centerForms(nodes, bundle));
  invariant(selected.index === index, "EVIDENCE_MISSING", "Requested card preview is not selected. No card was added.",
    { requested: index, selected: selected.index });
  let attempted = false;
  try {
    const add = exact(nodes, "SwiperLayout_AddToDesktopButton");
    attempted = true;
    await click(input.target, add, signal);
    const after = await inventoryForms(input, signal), added = addedForms(baseline, after.instances, bundle);
    invariant(after.complete && added.length === 1, "EVIDENCE_MISSING", "Cannot uniquely identify the form created by this operation", { added, complete: after.complete });
    return { target: input.target, bundle, instance: added[0]!, started_at: started, selected_index: index, baseline };
  } catch (error) {
    if (!attempted) throw error;
    const cleanupSignal = AbortSignal.timeout(90000);
    try {
      const after = await inventoryForms(input, cleanupSignal), added = addedForms(baseline, after.instances, bundle);
      invariant(after.complete && added.length <= 1, "EVIDENCE_MISSING", "Addition outcome is uncertain; no instance was deleted", { candidates: added });
      if (added.length) await removeForm(input, { target: input.target, bundle, instance: added[0]!, started_at: started, selected_index: index, baseline }, cleanupSignal);
    } catch (cleanup) { throw new ToolError("FORM_CLEANUP_FAILED", "Attachment failed and owned cleanup could not be confirmed", { original: errorResult(error), cleanup: errorResult(cleanup) }, "Inspect the selected desktop; automatic cleanup is not retried"); }
    throw error;
  }
}

async function confirmStorage(attachment: Attachment, signal: AbortSignal, after?: FormBaseline["coverage"]) {
  const { instance, baseline, bundle, target } = attachment;
  const original = baseline.coverage?.stored_ids ?? [];
  let status = after?.storage_status, ids = after?.stored_ids;
  let evidenceRequired = baseline.coverage?.storage_status === "reported";
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (!ids || attempt) {
      if (attempt) await delay(500, undefined, { signal });
      const observed = await manager(target, "storage", signal);
      status = observed.status;
      ids = observed.entries.filter(row => row.bundle === bundle).map(row => row.instance_id!);
    }
    if (ids.includes(instance.instance_id)) evidenceRequired = true;
    if (evidenceRequired && status !== "reported" && status !== "not_reported") continue;
    if (!ids.includes(instance.instance_id) && original.every(id => ids!.includes(id))) return status;
  }
  throw new ToolError("FORM_CLEANUP_FAILED", "Stored card identities did not return to the observed baseline",
    { instance_id: instance.instance_id, storage_status: status, stored_ids: ids });
}

function matchesAttachment(attachment: Attachment) {
  return (form: FormInstance) => form.bundle === attachment.bundle && form.instance_id === attachment.instance.instance_id;
}

export async function removeForm(input: FormInput, attachment: Attachment, signal: AbortSignal) {
  const matches = matchesAttachment(attachment);
  invariant(attachment.target === input.target && !attachment.baseline.instances.some(matches) &&
    !attachment.baseline.coverage?.stored_ids.includes(attachment.instance.instance_id), "CONFLICT", "Cleanup requires this operation's new instance on the same target");
  const located = await scan(input, signal, (_, forms) => forms.find(matches));
  if (!located.found) {
    invariant(located.complete, "EVIDENCE_MISSING", "Cannot prove the instance was already removed");
    invariant(attachment.baseline.instances.every((v) => located.instances.some((a) => a.bundle === v.bundle && a.instance_id === v.instance_id)), "FORM_CLEANUP_FAILED", "A pre-existing form is missing", { before: attachment.baseline.instances, after: located.instances });
    return { removed: true, already_absent: true, storage_status: await confirmStorage(attachment, signal), instance_id: attachment.instance.instance_id, preexisting_preserved: true };
  }
  await click(input.target, exact(located.nodes, located.found.key), signal, true);
  let nodes = await fresh(input.target, signal);
  const menus = nodes.filter((n) => /^FormMenu_HorizontalMenuItem_/.test(n.key ?? "") && subtree(nodes, n.i).some((v) => /^(移除|Remove)$/i.test(v.text)));
  invariant(menus.length === 1, "CAPABILITY_UNAVAILABLE", "No unique system form removal menu");
  await click(input.target, menus[0]!, signal);
  nodes = await fresh(input.target, signal);
  const confirm = nodes.filter((n) => /^advanced_dialog_button_/.test(n.key ?? "") && subtree(nodes, n.i).some((v) => /^(移除|Remove)$/i.test(v.text)));
  invariant(confirm.length <= 1, "UI_AMBIGUOUS", "Ambiguous removal confirmation");
  if (confirm.length) await click(input.target, confirm[0]!, signal);
  const after = await inventoryForms(input, signal);
  invariant(after.complete && !after.instances.some(matches), "FORM_CLEANUP_FAILED", "Form removal could not be confirmed", { after });
  invariant(attachment.baseline.instances.every((v) => after.instances.some((a) => a.bundle === v.bundle && a.instance_id === v.instance_id)), "FORM_CLEANUP_FAILED", "A pre-existing form is missing after cleanup", { before: attachment.baseline.instances, after: after.instances });
  return { removed: true, storage_status: await confirmStorage(attachment, signal, after.coverage), instance_id: attachment.instance.instance_id, preexisting_preserved: true };
}

export async function inspectForm(input: FormInput, attachment: Attachment, signal: AbortSignal) {
  const matches = matchesAttachment(attachment);
  const { found: instance } = await scan(input, signal, (_, forms) => forms.find(matches));
  invariant(instance, "EVIDENCE_MISSING", "Added form is no longer observable");
  const seconds = Math.min(10800, Math.max(1, Math.ceil((Date.now() - attachment.started_at) / 1000)));
  const id = attachment.instance.instance_id;
  const logs = await hilog(input.target, { from: `${seconds}s`, grep: `(?:formId|form_id|formID)[=:\\s"']+${id}(?!\\d)`, lines: 200 }, signal);
  const { graph } = formContext(input), declarations = graph?.entries.filter((v) => v.kind === "form") ?? [];
  const correlation = correlateForm(instance, declarations, logs.tail);
  return { instance, declarations,
    correlation: { ...correlation, log_scope: "returned tail of bounded system log query; related processes may not emit identifying fields; read its artifact for all captured matches", logs },
    selection: { center_index: attachment.selected_index, reported_sizes: correlation.reported_sizes },
    attachment_verified: true, business_correctness: "not-judged", rendering: "observable-content-only" };
}

/** Join only explicit identifying fields; application messages remain uninterpreted evidence. */
export function correlateForm(instance: FormInstance, declarations: Record<string, unknown>[], text: string) {
  const id = new RegExp(`(?:formId|form_id|formID)[=:\\s"']+${instance.instance_id}(?!\\d)`);
  const lines = text.split(/\r?\n/).filter((line) => id.test(line));
  const values = (field: string) => [...new Set(lines.flatMap((line) => [...line.matchAll(new RegExp(`\\b${field}[=:\\s"']+([\\w.*-]+)`, "g"))].map((m) => m[1]!)))];
  const names = values("formName"), modules = values("moduleName"), abilities = values("abilityName"), bundles = values("bundleName");
  const candidates = !bundles.length || bundles.every((b) => b === instance.bundle) ? declarations.filter((d) =>
    names.includes(String(d.name)) && (!modules.length || modules.includes(String(d.module_name))) &&
    (!abilities.length || (d.referenced_by as { owner: string }[] | undefined)?.some((r) => abilities.includes(r.owner)))) : [];
  const identified = bundles.length === 1 && names.length === 1 && modules.length === 1 && abilities.length === 1;
  return { instance_id: instance.instance_id, basis: lines.length ? "explicit-instance-id-in-log" : "no-matching-log", matched_lines: lines.length,
    fields: { bundle_names: bundles, form_names: names, module_names: modules, ability_names: abilities },
    declaration_match: identified && candidates.length ? "identity-fields-match; resource-variant-unresolved" : candidates.length ? "candidates" : "unresolved",
    candidates, reported_sizes: values("(?:sizeKey|formSize)").map((v) => v.replace(/[xX]/g, "*")).filter((v) => /^[1-6]\*[1-6]$/.test(v)) };
}

/** Device/install facts are independent of a subsequent card attachment. */
export async function formReachability(input: FormInput, signal: AbortSignal) {
  const { bundle, graph } = formContext(input);
  const type = (await shell(input.target, ["param", "get", "const.product.devicetype"], signal)).stdout.trim();
  const { data, output } = await bundleDump(input.target, bundle, signal);
  const modules = data?.hapModuleInfos;
  invariant(!modules || modules.every(m => typeof m.moduleName === "string" && m.moduleName), "DEVICE_OUTPUT_INVALID", "Bundle dump contains an unnamed module");
  return { device_type: type, installation_scope: modules ? "bm.hapModuleInfos" : "unresolved", installation_output: output.slice(0, 1000),
    declarations: (graph?.entries.filter((e) => e.kind === "form") ?? []).map((e) => ({ name: e.name, module: e.module, module_name: e.module_name,
      compatible: type && Array.isArray(e.device_types) ? e.device_types.map(normalizeDeviceType).includes(normalizeDeviceType(type)) : null,
      module_installed: modules ? modules.some((m) => m.moduleName === e.module_name) : null, source: e.source })),
    host_support: "requires-runtime-probe" };
}
