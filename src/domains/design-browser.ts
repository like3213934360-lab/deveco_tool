import path from "node:path";
import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { pool } from "../core/sessions.js";

const origin = "https://design.invalid";
const entry = origin + "/source/";
const maxBytes = 24 * 1024 * 1024;
type Viewport = { width: number; height: number };
type WindowFrame = { width_px: number; height_px: number; top_px: number; bottom_px: number; fullscreen?: boolean };
type Resource = { bytes: Buffer; contentType: string; mediaName?: string };
type TextFragment = { node: number; text: string; x: number; y: number; width: number; height: number };
type TextLine = { fragments: TextFragment[]; separator: string; y: number };
type Frame = { file: string; scroll_top: number; sha256: string };

// Reject active documents before opening a browser. Real CSS parsing and cascade belong to Chromium.
export function checkStaticHtml(source: string, screen?: string, list = false): {
  source: string; selection?: { screen: string; source_elements: number; isolated_sha256: string };
  catalog?: { elements: number; total: number; screens: { tag: string; id?: string; data: Record<string, string> }[] };
} {
  invariant(source.trim(), "INVALID_INPUT", "Design HTML is empty");
  const document = parse(source);
  const elements: Tree.Element[] = [];
  const attr = (el: Tree.Element, name: string) => el.attrs.find(a => a.name === name)?.value;
  function visit(node: Tree.ParentNode, depth: number) {
    invariant(depth < 64, "INVALID_INPUT", "Design markup is nested too deeply");
    for (const element of node.childNodes) {
      if (!("tagName" in element)) continue;
      const tag = element.tagName.toLowerCase();
      elements.push(element);
      invariant(elements.length <= (screen || list ? 12000 : 3000), "INVALID_INPUT",
        screen || list ? "Source exceeds 12000 elements" : "Design exceeds 3000 elements. Inspect section=screens, then select source.screen");
      invariant(!["script", "iframe", "frame", "frameset", "base", "object", "embed", "canvas", "video", "audio", "template", "noscript"].includes(tag) &&
        !element.attrs.some(a => a.name.startsWith("on") || a.name === "http-equiv"),
        "CAPABILITY_UNAVAILABLE", "HTML capture requires a static document", { tag });
      if (tag === "link") invariant(element.attrs.find(a => a.name === "rel")?.value.toLowerCase() === "stylesheet",
        "CAPABILITY_UNAVAILABLE", "Only stylesheet links are supported");
      visit(element, depth + 1);
    }
  }
  visit(document, 0);
  const candidates = () => elements.filter(el => attr(el, "id") || el.attrs.some(a => a.name.startsWith("data-")));
  if (list) {
    const items = candidates();
    return { source, catalog: { elements: elements.length, total: items.length,
      screens: items.slice(0, 200).map(el => ({ tag: el.tagName, id: attr(el, "id")?.slice(0, 120),
        data: Object.fromEntries(el.attrs.filter(a => a.name.startsWith("data-")).slice(0, 4).map(a => [a.name, a.value.slice(0, 100)])) })) } };
  }
  if (!screen) return { source };

  // A small descendant-selector subset, evaluated before Chromium receives a byte.
  const path = screen.trim().split(/\s+/);
  invariant(path.length <= 12, "INVALID_INPUT", "Use at most 12 descendant selectors");
  const predicates = path.map(part => {
    const token = /^([.#])([\w\p{L}-]+)$/u.exec(part);
    if (token) return (el: Tree.Element) => token[1] === "#" ? attr(el, "id") === token[2]
      : !!attr(el, "class")?.split(/\s+/).includes(token[2]!);
    const data = /^\[(data-[\w-]+)=([\w.\p{L}-]+)\]$/u.exec(part);
    invariant(data, "INVALID_INPUT", "Use space-separated #id, .class or [data-key=value] selectors");
    return (el: Tree.Element) => attr(el, data[1]!) === data[2];
  });
  const matches = elements.filter(el => {
    if (!predicates.at(-1)!(el)) return false;
    let i = predicates.length - 2;
    for (let parent = el.parentNode; i >= 0 && parent && "tagName" in parent; parent = parent.parentNode)
      if (predicates[i]!(parent)) i--;
    return i < 0;
  });
  invariant(matches.length === 1, matches.length ? "CONFLICT" : "NOT_FOUND", "Select exactly one design screen", { screen, matches: matches.length });
  const style = (el: Tree.Element, value: string) => {
    const inline = el.attrs.find(a => a.name === "style");
    if (inline) inline.value += ";" + value;
    else el.attrs.push({ name: "style", value });
  };
  const root = matches[0]!;
  let child = root;
  while (child.parentNode && "tagName" in child.parentNode && child.parentNode.tagName !== "body") {
    const parent = child.parentNode;
    parent.childNodes = [child];
    // Keep inherited custom properties and ancestor selectors, remove the mock device frame.
    style(parent, "display:contents!important");
    child = parent;
  }
  const body = child.parentNode;
  invariant(body && "tagName" in body && body.tagName === "body" && root.namespaceURI === body.namespaceURI,
    "INVALID_INPUT", "The selected screen must be an HTML element inside body");
  body.childNodes = [child];
  style(body, "width:100vw!important;height:100vh!important;margin:0!important");
  const isolated = serialize(document);
  // Validate the exact bytes to be rendered, including the original 3000-element ceiling.
  checkStaticHtml(isolated);
  return { source: isolated, selection: { screen, source_elements: elements.length, isolated_sha256: sha256(isolated) } };
}

// A line can contain several styled runs. Only constrain wraps when every displayed character is accounted for.
function softWrappedLines(expected: string, boxes: TextFragment[]) {
  if (!/^[\p{Script=Latin}\p{Script=Han}\p{N}\p{P}\p{Zs}\n]+$/u.test(expected)) return;
  boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLine[] = [];
  for (const box of boxes) {
    let line = lines.at(-1);
    if (!line || box.y + box.height / 2 >= line.y + line.fragments[0]!.height) {
      line = { fragments: [], separator: "", y: box.y };
      lines.push(line);
    }
    line.fragments.push(box);
  }
  if (lines.length < 2) return;
  let offset = 0, soft = false;
  for (const [i, line] of lines.entries()) {
    line.fragments.sort((a, b) => a.x - b.x);
    const value = line.fragments.map(f => f.text).join("");
    if (i) {
      if (!expected.startsWith(value, offset) && [" ", "\n"].includes(expected[offset]!)) line.separator = expected[offset++]!;
      if (line.separator !== "\n") soft = true;
    }
    if (!expected.startsWith(value, offset)) return;
    offset += value.length;
  }
  if (soft && offset === expected.length) return lines;
}

type SystemBars = { status?: string; gesture?: string };

// Executed inside Chromium for both the original document and the extra window.
// Always validate dedicated rows against the current responsive layout before hiding them.
async function prepareDocument({ bars, omit }: { bars?: SystemBars; omit: boolean }) {
  const elements = [document.documentElement, ...document.querySelectorAll("body, body *")];
  if (elements.length > 3000) throw new Error("Rendered design exceeds 3000 elements");
  for (const img of document.images) img.loading = "eager";
  await Promise.all([...document.images].map(img => img.decode()));
  await document.fonts.ready;
  for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; }
  const systemUi: { index: number; kind: "status" | "gesture"; height: number }[] = [];
  if (!bars) return systemUi;
  const indices = new Map(elements.map((element, index) => [element, index]));
  for (const kind of ["status", "gesture"] as const) {
    const id = bars?.[kind];
    if (!id) continue;
    const matches = elements.filter(el => id.startsWith(".") ? el.classList.contains(id.slice(1)) : el.id === id);
    const el = matches[0];
    if (!el || matches.length !== 1 || el === document.body || el === document.documentElement)
      throw new Error("System bar must identify one dedicated element: " + id);
    const r = el.getBoundingClientRect();
    const interactive = 'button, a[href], input, textarea, select, [role=button], [role=switch], [tabindex], [contenteditable=true]';
    if (el.matches(interactive) || el.querySelector(interactive) || [...el.querySelectorAll("*"), el].some(n =>
      [...n.childNodes].some(c => c.nodeType === Node.TEXT_NODE && c.textContent?.trim() && !/^(?:\d{1,2}:\d{2}|[2-6]G|(?:\d{1,2}|100)%)$/.test(c.textContent.trim()))))
      throw new Error("System bar contains content or controls: " + id);
    if (r.width <= 0 || r.height <= 0 || Math.abs(kind === "status" ? r.top : r.bottom - innerHeight) > 1 ||
        r.left < -1 || r.right > innerWidth + 1 || systemUi.some(b => b.index === indices.get(el)))
      throw new Error("System bar must be visible at its designated viewport edge: " + id);
    systemUi.push({ index: indices.get(el)!, kind, height: r.height });
  }
  if (omit) for (const row of systemUi) {
    const el = elements[row.index];
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) throw new Error("Unsupported system element");
    el.style.setProperty("display", "none", "important");
  }
  return systemUi;
}

async function readLayout(page: Page, systemBars?: SystemBars) {
  const systemUi = await page.evaluate(prepareDocument, { bars: systemBars, omit: false });
  const layout = await page.evaluateHandle(() => {
    const elements = [document.documentElement, ...document.querySelectorAll("body, body *")];
    const properties = ("display visibility opacity position z-index box-sizing width height min-width max-width min-height max-height " +
      "margin margin-top margin-right margin-bottom margin-left padding padding-top padding-right padding-bottom padding-left " +
      "border border-top border-right border-bottom border-left border-radius background-color background-image background-size background-position background-repeat " +
      "box-shadow color font-family font-size font-weight font-style line-height letter-spacing word-spacing font-variation-settings font-feature-settings font-optical-sizing direction writing-mode text-indent text-align vertical-align white-space text-transform text-decoration text-decoration-line text-overflow word-break " +
      "flex-direction flex-grow flex-shrink flex-basis flex-wrap gap row-gap column-gap justify-content align-items align-self grid-template-columns " +
      "grid-template-rows grid-column grid-row overflow-x overflow-y object-fit transform mask-image clip-path top left bottom right filter").split(" ");
    const styles = (s: CSSStyleDeclaration) => Object.fromEntries(properties.map(key => [key, s.getPropertyValue(key)]));
    const indices = new Map(elements.map((element, index) => [element, index]));
    const grouped = new Set<Element>();
    const inlineTags = new Set(["span", "strong", "b", "em", "i", "small", "big", "u", "s", "del", "code", "kbd", "mark", "sup", "sub", "br"]);
    function inlineText(el: Element, display: string) {
      if (!(el instanceof HTMLElement) || grouped.has(el) || !el.childElementCount ||
        !["block", "inline", "inline-block", "flow-root", "list-item"].includes(display)) return;
      const leaves: (Text | HTMLBRElement)[] = [], members: Element[] = [];
      function visit(parent: Element): boolean {
        for (const child of parent.childNodes) {
          if (child instanceof Text) leaves.push(child);
          if (!(child instanceof Element)) continue;
          const style = getComputedStyle(child);
          if (style.display === "none") continue;
          if (style.display !== "inline" || !inlineTags.has(child.localName) || child.id || child.hasAttribute("role") ||
              child.hasAttribute("aria-label") || child.hasAttribute("tabindex")) return false;
          members.push(child);
          if (child instanceof HTMLBRElement) leaves.push(child);
          else if (!visit(child)) return false;
        }
        return true;
      }
      if (!visit(el) || !members.some(child => !(child instanceof HTMLBRElement))) return;
      const displayed = el.innerText;
      const runs = leaves.map(leaf => ({ node: indices.get(leaf.parentElement!)!,
        text: leaf instanceof Text ? leaf.data : "\n" }));
      if (!displayed) return;
      if (runs.map(run => run.text).join("") !== displayed) {
        // Chromium supplies collapsed whitespace and transformed text with the real inline boundaries.
        const selection = window.getSelection()!, range = document.createRange();
        try {
          for (const [i, leaf] of leaves.entries()) {
            if (!(leaf instanceof Text)) continue;
            range.selectNodeContents(leaf);
            selection.removeAllRanges();
            selection.addRange(range);
            runs[i]!.text = selection.toString();
          }
        } finally { selection.removeAllRanges(); }
        if (runs.map(run => run.text).join("") !== displayed) return;
      }
      for (const child of members) grouped.add(child);
      return runs.filter(run => run.text);
    }
    const nodes = elements.map((el, index) => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      const pseudo = (selector: string) => {
        const p = getComputedStyle(el, selector);
        return ["none", "normal"].includes(p.content) ? undefined : { content: p.content, style: styles(p) };
      };
      const box = (r: DOMRect) => ({ x: r.x, y: r.y, width: r.width, height: r.height });
      const direct = [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE);
      const runs = direct.filter(node => node.textContent?.trim()).map(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        let next = node.nextSibling;
        while (next && !(next instanceof Element)) next = next.nextSibling;
        const value = node.textContent!;
        return { before: next ? indices.get(next as Element) : undefined,
          text: ["normal", "nowrap"].includes(style.whiteSpace) ? value.replace(/[\t\n\f\r ]+/g, " ").trim() : value,
          rect: box(range.getBoundingClientRect()), lines: [...range.getClientRects()].map(box) };
      });
      const inline = inlineText(el, style.display);
      // Keep box geometry and native IDs for embedded controls and other non-text children.
      const mixed = !inline && runs.length > 0 && [...el.children].some(child =>
        getComputedStyle(child).display !== "none" && child.localName !== "br");
      return { index, parent: el.parentElement ? indices.get(el.parentElement) : null, tag: el.localName,
        id: el.id || undefined, visibleText: el instanceof HTMLElement && runs.length && !mixed ? el.innerText : undefined,
        text: direct.map(node => node.textContent).join(""), textRuns: mixed ? runs : undefined, inlineText: inline,
        rect: box(rect), style: styles(style),
        clipped_x: ["clip", "hidden"].includes(style.overflowX) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1
          ? el.scrollWidth - el.clientWidth : undefined,
        clipped_y: ["clip", "hidden"].includes(style.overflowY) && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
          ? { height: el.clientHeight, delta: el.scrollHeight - el.clientHeight } : undefined,
        attributes: Object.fromEntries(["class", "role", "aria-label", "aria-checked", "aria-selected", "aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-orientation", "alt", "placeholder", "type", "value", "min", "max", "step", "checked"]
          .filter(name => el.hasAttribute(name)).map(name => [name, el.getAttribute(name)])),
        lines: runs.flatMap(run => run.lines),
        image: el instanceof HTMLImageElement ? el.currentSrc : undefined,
        before: pseudo("::before"), after: pseudo("::after") };
    });
    const vectors = elements.flatMap((el, index) => {
      if (!(el instanceof SVGSVGElement) || el.ownerSVGElement) return [];
      const copy = el.cloneNode(true) as SVGSVGElement;
      const originals = [el, ...el.querySelectorAll("*")], copies = [copy, ...copy.querySelectorAll("*")];
      for (const [i, original] of originals.entries()) {
        const style = getComputedStyle(original);
        for (const prop of ["color", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap",
          "stroke-linejoin", "stroke-dasharray", "opacity", "stop-color", "stop-opacity", "clip-path", "mask"]) {
          const value = style.getPropertyValue(prop);
          if (value) copies[i]!.setAttribute(prop, value.replaceAll(document.URL + "#", "#"));
        }
        copies[i]!.removeAttribute("class");
      }
      return [{ index, svg: new XMLSerializer().serializeToString(copy) }];
    });
    const scrollers = elements.flatMap((el, index) => {
      const documentScroll = el === document.scrollingElement;
      if (!documentScroll && !["auto", "scroll"].includes(getComputedStyle(el).overflowY)) return [];
      const delta = el.scrollHeight - el.clientHeight;
      return delta > 1 && el.clientHeight > 0 ? [{ index, height: el.clientHeight, delta }] : [];
    }).sort((a, b) => b.delta - a.delta);
    return { nodes, vectors, scrollers, scheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
      horizontal_overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth) };
  });
  // Transfer the layout as one JSON string. Playwright otherwise wraps each CSS property and
  // text coordinate in its cross-process value format; the capture already uses plain JSON.
  let measured: Awaited<ReturnType<typeof layout.jsonValue>>;
  try { measured = JSON.parse(await layout.evaluate(value => JSON.stringify(value))); }
  finally { await layout.dispose(); }
  return { ...measured, systemUi };
}

async function measure(page: Page, systemBars?: SystemBars) {
  // Computed font-family names the requested stack. Chromium reports the faces used for real glyphs.
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    // Enable style tracking on the blank document to avoid reloading an already routed stylesheet.
    await cdp.send("CSS.enable");
    await page.goto(entry, { waitUntil: "load" });
    const measured = await readLayout(page, systemBars);
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "html, body, body *" });
    invariant(nodeIds.length === measured.nodes.length, "EVIDENCE_MISSING", "DOM changed before measuring fonts");
    const textNodes = measured.nodes.filter(n => n.rect.width && n.rect.height &&
      (n.text.trim() || n.attributes.placeholder || n.attributes.value || n.before || n.after));
    const faces = new Map<number, { familyName: string; postScriptName: string; isCustomFont: boolean; glyphCount: number }[]>();
    for (let i = 0; i < textNodes.length; i += 24) {
      await Promise.all(textNodes.slice(i, i + 24).map(async n => {
        const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId: nodeIds[n.index]! });
        faces.set(n.index, fonts);
      }));
    }
    // Blink's post-layout text boxes carry UTF-16 offsets after shaping, including CSS soft wraps.
    const paragraphs = measured.nodes.filter(n => n.style.direction === "ltr" && n.style["writing-mode"] === "horizontal-tb" &&
      n.style["text-indent"] === "0px" && n.style["white-space"] === "normal" &&
      ["left", "start", "center", "right", "end", "-webkit-auto"].includes(n.style["text-align"]!) &&
      !n.textRuns && (n.inlineText || n.visibleText && n.lines.length > 1));
    const wrapped = new Map<number, TextLine[]>();
    if (paragraphs.length) {
      const { documents: [doc], strings } = await cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
      invariant(doc, "EVIDENCE_MISSING", "Missing browser layout snapshot");
      const { nodes, layout, textBoxes } = doc;
      const { nodeType, parentIndex, backendNodeId } = nodes;
      invariant(nodeType && parentIndex && backendNodeId, "EVIDENCE_MISSING", "Incomplete browser layout tree");
      const owners = new Set<number>();
      for (const li of textBoxes.layoutIndex) {
        const ni = layout.nodeIndex[li]!;
        if (nodeType[ni] === 3) owners.add(parentIndex[ni]!);
      }
      const parents = [...owners];
      const frontend = parents.length ? (await cdp.send("DOM.pushNodesByBackendIdsToFrontend", {
        backendNodeIds: parents.map(i => backendNodeId[i]!)
      })).nodeIds : [];
      const indices = new Map(nodeIds.map((id, i) => [id, i]));
      const owner = new Map(parents.map((parent, i) => [parent, indices.get(frontend[i]!)]));
      const fragments = new Map<number, TextFragment[]>();
      for (const [i, li] of textBoxes.layoutIndex.entries()) {
        const ni = layout.nodeIndex[li]!;
        if (nodeType[ni] !== 3) continue;
        const node = owner.get(parentIndex[ni]!);
        if (node === undefined) continue;
        const [x, y, width, height] = textBoxes.bounds[i]! as [number, number, number, number];
        if (!width || !height) continue;
        const start = textBoxes.start[i]!, raw = strings[layout.text[li]!]!;
        const text = raw.slice(start, start + textBoxes.length[i]!).replace(/[\t\n\f\r ]+/g, " ");
        const list = fragments.get(node) ?? [];
        list.push({ node, text, x, y, width, height });
        fragments.set(node, list);
      }
      for (const p of paragraphs) {
        const expected = p.inlineText?.map(r => r.text).join("") ?? p.visibleText!;
        const owners = new Set(p.inlineText?.map(r => r.node) ?? [p.index]);
        const boxes = [...owners].flatMap(i => fragments.get(i) ?? []);
        if (![...owners].every(i => measured.nodes[i]!.style.direction === "ltr")) continue;
        const lines = softWrappedLines(expected, boxes);
        if (lines) wrapped.set(p.index, lines);
      }
    }
    return { ...measured, nodes: measured.nodes.map(n => ({ ...n, rendered_fonts: faces.get(n.index), wrappedLines: wrapped.get(n.index) })) };
  } finally { await cdp.detach(); }
}

export type MeasuredElement = Awaited<ReturnType<typeof measure>>["nodes"][number];

export type BrowserLifetime = "standalone" | "session";
const browsers = pool<Browser>(1, () => 3000, "design_browser");

export async function withDesignContext<T>(viewport: Viewport, scale: number, signal: AbortSignal, lifetime: BrowserLifetime,
  work: (context: BrowserContext) => Promise<T>) {
  signal.throwIfAborted();
  const executablePath = process.env.DEVECO_CHROME;
  invariant(!executablePath || path.isAbsolute(executablePath), "INVALID_INPUT", "DEVECO_CHROME must be an absolute browser path");
  const key = executablePath || "chrome";
  async function launch() {
    try { return await chromium.launch({ channel: executablePath ? undefined : "chrome", executablePath, chromiumSandbox: true, timeout: 15000 }); }
    catch (error) { throw new ToolError("TOOLCHAIN_MISSING", "Cannot launch Chrome for HTML measurement", { cause: String(error) },
      "Use an installed Google Chrome or set DEVECO_CHROME to a Chromium executable."); }
  }
  async function run(browser: Browser) {
    signal.throwIfAborted();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const context = await browser.newContext({ viewport, deviceScaleFactor: scale, javaScriptEnabled: false, serviceWorkers: "block" });
    let closing: Promise<void> | undefined;
    const close = () => closing ??= context.close();
    const abort = () => { void close().catch(() => {}); }; // finally awaits the same close, including any failure.
    deadline.addEventListener("abort", abort, { once: true });
    try {
      deadline.throwIfAborted();
      const result = await work(context);
      deadline.throwIfAborted();
      return result;
    } catch (error) { deadline.throwIfAborted(); throw error; }
    finally { deadline.removeEventListener("abort", abort); await close(); }
  }
  if (lifetime === "session") {
    return browsers.use(key, async () => {
      const browser = await launch();
      browser.once("disconnected", () => { void browsers.closeIf(key, browser); });
      return browser;
    }, run);
  }
  const browser = await launch();
  try { return await run(browser); } finally { await browser.close(); }
}

/** Render another copy in the measured content area without touching the source or candidate. */
async function renderWindowFrame(context: BrowserContext, spec: WindowFrame, scale: number, scheme: "light" | "dark",
  bars?: SystemBars) {
  const { width_px: width, height_px: height, top_px: top, bottom_px: bottom } = spec;
  const page = await context.newPage();
  try {
    await page.setViewportSize({ width: Math.ceil(width / scale), height: Math.ceil(height / scale) });
    await page.emulateMedia({ colorScheme: scheme });
    // The source is a routed, CSP-restricted document, so relative CSS and images use the same frozen inputs.
    await page.setContent(`<style>:root{color-scheme:${scheme};background:Canvas}body{margin:0}
      iframe{position:absolute;border:0;left:0;top:${top / scale}px;width:${width / scale}px;height:${(height - top - bottom) / scale}px}</style>
      <iframe src="${entry}"></iframe>`);
    const frame = page.mainFrame().childFrames()[0];
    invariant(frame?.url() === entry, "EVIDENCE_MISSING", "Reference window did not load the source document");
    try { await frame.evaluate(prepareDocument, { bars, omit: true }); }
    catch (error) {
      throw new ToolError("EVIDENCE_MISSING", "Cannot render the selected window or verify its system bars", { cause: String(error) });
    }
    // A fullscreen window also paints the system bands. Take the CSS canvas
    // color from this independent HTML rendering, never from a device capture.
    const canvas = spec.fullscreen ? await frame.evaluate(() => {
      const root = getComputedStyle(document.documentElement).backgroundColor;
      const color = root === "rgba(0, 0, 0, 0)" ? getComputedStyle(document.body).backgroundColor : root;
      return color === "rgba(0, 0, 0, 0)" ? "white" : color;
    }) : "Canvas";
    if (spec.fullscreen) await page.evaluate(color => { document.documentElement.style.backgroundColor = color; }, canvas);
    // Flush the embedded page's layout after the viewport and font changes before CDP captures the surface.
    await frame.locator("body").boundingBox();
    const cdp = await context.newCDPSession(page);
    // A native browser window can be shorter than the emulated viewport. A clip alone
    // can return the requested PNG dimensions with the last rows painted as blank canvas.
    const image = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: width / scale, height: height / scale, scale } });
    const data = Buffer.from(image.data, "base64");
    invariant(data.readUInt32BE(16) === width && data.readUInt32BE(20) === height, "EVIDENCE_MISSING",
      "Reference frame does not match the selected physical window");
    return { data, canvas };
  } finally { await page.close(); }
}

export async function captureHtml(source: string, sourceHash: string, viewport: Viewport, scale: number, signal: AbortSignal,
  resource: (file: string, kind: string) => Resource, media: (id: string, bytes: Buffer, ext: string) => string,
  systemBars?: SystemBars, lifetime: BrowserLifetime = "standalone", screen?: string, scroll?: string, windowFrame?: WindowFrame) {
  if (windowFrame) invariant(windowFrame.width_px * windowFrame.height_px <= 4_000_000 &&
    windowFrame.top_px + windowFrame.bottom_px < windowFrame.height_px, "INVALID_INPUT",
    "Window reference requires a positive content area and at most four million pixels");
  const selected = checkStaticHtml(source, screen);
  source = selected.source;
  const width = Math.round(viewport.width * scale), height = Math.round(viewport.height * scale);
  invariant(width * height <= 4_000_000, "INVALID_INPUT", "Reference viewport exceeds four million pixels");
  const files = new Map<string, Buffer>();
  let total = 0;
  function save(name: string, bytes: Buffer) {
    total += bytes.length;
    invariant(total <= maxBytes, "INVALID_INPUT", "HTML reference set exceeds 24 MiB");
    files.set(name, bytes);
  }
  // Freeze each local input once across both renderings. No request leaves this browser context.
  const inputs = new Map<string, Resource>();
  let inputBytes = 0;
  const resourceHashes: Record<string, string> = Object.create(null);
  function localResource(file: string, kind: string) {
    let item = inputs.get(file);
    if (!item) {
      item = resource(file, kind);
      inputBytes += item.bytes.length;
      invariant(inputs.size < 64 && inputBytes <= maxBytes, "INVALID_INPUT", "HTML resources exceed 64 files or 24 MiB");
      inputs.set(file, item);
      resourceHashes[file] = sha256(item.bytes);
    }
    return item;
  }
  return withDesignContext(viewport, scale, signal, lifetime, async context => {
    const themes = [];
    let failure: unknown;
    await context.route("**/*", async route => {
      try {
        const url = new URL(route.request().url()), kind = route.request().resourceType();
        if (url.href === entry && kind === "document") {
          await route.fulfill({ body: source, contentType: "text/html;charset=utf-8",
            headers: { "Content-Security-Policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'" } });
          return;
        }
        invariant(url.origin === origin && url.pathname.startsWith("/source/") && ["image", "stylesheet", "font"].includes(kind),
          "INVALID_INPUT", "Design references a resource outside the staging directory");
        const file = decodeURIComponent(url.pathname.slice("/source/".length));
        const item = localResource(file, kind);
        await route.fulfill({ body: item.bytes, contentType: item.contentType });
      } catch (error) {
        failure ??= error;
        try { await route.abort(); }
        catch (abortError) {
          failure = new ToolError("EVIDENCE_MISSING", "Could not abort a failed design request",
            { cause: String(failure), cleanup: String(abortError) });
        }
      }
    });
    for (const scheme of ["light", "dark"] as const) {
      const page = await context.newPage();
      page.on("console", msg => { if (msg.type() === "error") failure ??= new ToolError("CAPABILITY_UNAVAILABLE", "Browser rejected a design resource", { message: msg.text().slice(0, 400) }); });
      await page.emulateMedia({ colorScheme: scheme });
      const measured = await measure(page, systemBars).catch(error => {
        if (failure) throw failure;
        throw new ToolError("EVIDENCE_MISSING", "Could not measure the rendered design or decode its images", { cause: String(error) });
      });
      const { nodes, vectors, scrollers, systemUi, horizontal_overflow, scheme: actual } = measured;
      invariant(actual === scheme, "EVIDENCE_MISSING", "Browser did not apply the selected color scheme");
      if (failure) throw failure;
      for (const { index, svg } of vectors) {
        nodes[index]!.image = media(scheme + ":svg:" + index, Buffer.from(svg), ".svg");
      }
      function assetUrl(url: string) {
        if (url.startsWith(entry)) {
          const address = new URL(url);
          if (address.pathname === "/source/" && address.hash) return address.hash;
          const file = decodeURIComponent(address.pathname.slice("/source/".length));
          const name = localResource(file, "image").mediaName;
          invariant(name, "INVALID_INPUT", "Expected a captured image", { file });
          return name;
        }
        if (url.startsWith("data:")) {
          const m = /^data:image\/(png|svg\+xml)(;base64)?,([\s\S]*)$/i.exec(url);
          invariant(m, "CAPABILITY_UNAVAILABLE", "Embedded images must be PNG or SVG");
          const b = m[2] ? Buffer.from(m[3]!, "base64") : Buffer.from(decodeURIComponent(m[3]!));
          return media("data_" + sha256(b).slice(0, 20), b, m[1]!.toLowerCase() === "png" ? ".png" : ".svg");
        }
        return url;
      }
      for (const node of nodes) {
        if (node.image) node.image = assetUrl(node.image);
        for (const style of [node.style, node.before?.style, node.after?.style]) {
          if (!style) continue;
          for (const key of ["background-image", "mask-image"]) {
            style[key] = style[key]!.replace(/url\("([^"]*)"\)/g, (_, url: string) => "url(" + JSON.stringify(assetUrl(url)) + ")");
          }
        }
      }
      // An explicit native adaptation never changes the DOM, its screenshots or browser scroll coverage.
      let nativeScroll;
      if (scroll) {
        const matches = nodes.filter(n => scroll.startsWith("#") ? n.id === scroll.slice(1)
          : n.attributes.class?.split(/\s+/).includes(scroll.slice(1)));
        const selected = matches[0];
        invariant(matches.length === 1 && selected?.clipped_y && selected.rect.height > 0 &&
          !["body", "html", "textarea", "input", "select"].includes(selected.tag) &&
          !selected.inlineText && nodes.some(n => n.parent === selected.index && n.rect.height > 0) &&
          !systemUi.some(item => item.index === selected.index), "INVALID_INPUT",
          "scroll must select one vertically clipped content container with visible children", { scheme, scroll, matches: matches.length });
        nativeScroll = { index: selected.index, ...selected.clipped_y };
      }
      const frames: Frame[] = [], scroller = scrollers[0];
      const count = scroller ? 1 + Math.ceil(scroller.delta / scroller.height) : 1;
      invariant(count <= 32, "INVALID_INPUT", "Design exceeds 32 reference frames per theme");
      const scrollElement = scroller && await page.evaluateHandle(index =>
        [document.documentElement, ...document.querySelectorAll("body, body *")][index]!, scroller.index);
      for (let i = 0; i < count; i++) {
        const offset = scroller ? Math.min(i * scroller.height, scroller.delta) : 0;
        if (scrollElement) {
          const actualOffset = await scrollElement.evaluate((el, top) => {
            el.scrollTo({ top, behavior: "instant" });
            return el.scrollTop;
          }, offset);
          invariant(Math.abs(actualOffset - offset) <= 1, "EVIDENCE_MISSING", "Design did not reach the requested scroll offset");
        }
        const png = await page.screenshot({ type: "png" });
        invariant(png.readUInt32BE(16) === width && png.readUInt32BE(20) === height,
          "EVIDENCE_MISSING", "Reference image dimensions do not match the design viewport");
        const file = scheme + "-" + String(i).padStart(2, "0") + ".png";
        save(file, png);
        frames.push({ file, scroll_top: offset, sha256: sha256(png) });
      }
      if (failure) throw failure;
      let overview = frames[0]!.file;
      if (frames.length > 1) {
        invariant(width * height * frames.length <= 16_000_000 && height * frames.length <= 32767,
          "INVALID_INPUT", "Reference overview exceeds capture limits. Split the design or reduce the pixel ratio.");
        // Keep viewport frames as the comparison targets. The stacked view is for human inspection.
        const pixels = frames.map(frame => files.get(frame.file)!.toString("base64"));
        const data = await page.evaluate(async ({ width, height, pixels }) => {
          const canvas = document.createElement("canvas");
          canvas.width = width; canvas.height = pixels.length * height;
          const ctx = canvas.getContext("2d")!;
          for (const [index, bytes] of pixels.entries()) {
            const image = new Image();
            image.src = "data:image/png;base64," + bytes;
            await image.decode();
            ctx.drawImage(image, 0, index * height);
          }
          return canvas.toDataURL("image/png").split(",")[1];
        }, { width, height, pixels });
        invariant(data, "EVIDENCE_MISSING", "Could not assemble the reference overview");
        overview = scheme + "-overview.png";
        save(overview, Buffer.from(data, "base64"));
      }
      let window_reference;
      if (windowFrame) {
        signal.throwIfAborted();
        const { data, canvas } = await renderWindowFrame(context, windowFrame, scale, scheme, systemBars);
        if (failure) throw failure;
        const file = scheme + "-window.png";
        save(file, data);
        window_reference = { ...windowFrame, file, scale, canvas, sha256: sha256(data), excluded_system_bars: systemUi.map(b => b.kind) };
      }
      const facts = scheme + "-layout.json";
      save(facts, Buffer.from(JSON.stringify({ source_sha256: sourceHash, selection: selected.selection, viewport, scale, scheme, nodes, systemUi,
        resource_sha256: resourceHashes, overview, window_reference, scrollers, nativeScroll, captured_scroller: scroller?.index ?? null, horizontal_overflow, frames })));
      themes.push({ scheme, facts, overview, window_reference, nodes: nodes.length, frames, horizontal_overflow, native_scroll: nativeScroll,
        clipped_boxes: nodes.filter(n => n.clipped_x || n.clipped_y).length, additional_scrollers: Math.max(0, scrollers.length - 1) });
      await page.close();
    }
    return { themes, files, selection: selected.selection, browser: context.browser()!.version(), resources: { ...resourceHashes } };
  });
}
