import path from "node:path";
import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { chromium, type Page } from "playwright-core";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";

const origin = "https://design.invalid";
const entry = origin + "/source/";
const maxBytes = 24 * 1024 * 1024;
type Viewport = { width: number; height: number };
type Resource = { bytes: Buffer; contentType: string; mediaName?: string };
type Frame = { file: string; scroll_top: number; sha256: string };

// Reject active documents before opening a browser. Real CSS parsing and cascade belong to Chromium.
export function checkStaticHtml(source: string) {
  invariant(source.trim(), "INVALID_INPUT", "Design HTML is empty");
  const document = parse(source);
  let count = 0;
  function visit(node: Tree.ParentNode, depth: number) {
    invariant(depth < 64, "INVALID_INPUT", "Design markup is nested too deeply");
    for (const element of node.childNodes) {
      if (!("tagName" in element)) continue;
      const tag = element.tagName.toLowerCase();
      invariant(++count <= 3000, "INVALID_INPUT", "Design exceeds 3000 elements");
      invariant(!["script", "iframe", "frame", "frameset", "base", "object", "embed", "canvas", "video", "audio", "template", "noscript"].includes(tag) &&
        !element.attrs.some(a => a.name.startsWith("on") || a.name === "http-equiv"),
        "CAPABILITY_UNAVAILABLE", "HTML capture requires a static document", { tag });
      if (tag === "link") invariant(element.attrs.find(a => a.name === "rel")?.value.toLowerCase() === "stylesheet",
        "CAPABILITY_UNAVAILABLE", "Only stylesheet links are supported");
      visit(element, depth + 1);
    }
  }
  visit(document, 0);
}

async function measure(page: Page) {
  return page.evaluate(async () => {
    const elements = [document.documentElement, ...document.querySelectorAll("body, body *")];
    if (elements.length > 3000) throw new Error("Rendered design exceeds 3000 elements");
    for (const img of document.images) img.loading = "eager";
    await Promise.all([...document.images].map(img => img.decode()));
    await document.fonts.ready;
    // Animations must have the same position for facts and every reference frame.
    for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = 0; }
    const properties = ("display visibility opacity position z-index box-sizing width height min-width max-width min-height max-height " +
      "margin margin-top margin-right margin-bottom margin-left padding padding-top padding-right padding-bottom padding-left " +
      "border border-top border-right border-bottom border-left border-radius background-color background-image background-size background-position background-repeat " +
      "box-shadow color font-family font-size font-weight font-style line-height letter-spacing text-align white-space text-transform text-decoration text-overflow word-break " +
      "flex-direction flex-grow flex-shrink flex-basis flex-wrap gap justify-content align-items align-self grid-template-columns " +
      "grid-template-rows grid-column grid-row overflow-x overflow-y object-fit transform mask-image clip-path top left bottom right filter").split(" ");
    const styles = (s: CSSStyleDeclaration) => Object.fromEntries(properties.map(key => [key, s.getPropertyValue(key)]));
    const indices = new Map(elements.map((element, index) => [element, index]));
    const nodes = elements.map((el, index) => {
      const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
      const pseudo = (selector: string) => {
        const p = getComputedStyle(el, selector);
        return ["none", "normal"].includes(p.content) ? undefined : { content: p.content, style: styles(p) };
      };
      return { index, parent: el.parentElement ? indices.get(el.parentElement) : null, tag: el.localName,
        id: el.id || undefined, text: [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join(""),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, style: styles(style),
        attributes: Object.fromEntries(["class", "role", "aria-label", "alt", "placeholder", "type", "value", "max", "checked"]
          .filter(name => el.hasAttribute(name)).map(name => [name, el.getAttribute(name)])),
        lines: [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()).flatMap(text => {
          const range = document.createRange();
          range.selectNodeContents(text);
          return [...range.getClientRects()].map(r => ({ x: r.x, y: r.y, width: r.width, height: r.height }));
        }),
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
}

export async function captureHtml(source: string, sourceHash: string, viewport: Viewport, scale: number, signal: AbortSignal,
  resource: (file: string, kind: string) => Resource, media: (id: string, bytes: Buffer, ext: string) => string) {
  checkStaticHtml(source);
  invariant(viewport.width * viewport.height * scale ** 2 <= 4_000_000, "INVALID_INPUT", "Reference viewport exceeds four million pixels");
  signal.throwIfAborted();
  const executablePath = process.env.DEVECO_CHROME;
  invariant(!executablePath || path.isAbsolute(executablePath), "INVALID_INPUT", "DEVECO_CHROME must be an absolute browser path");
  let browser;
  try { browser = await chromium.launch({ channel: executablePath ? undefined : "chrome", executablePath, chromiumSandbox: true, timeout: 15000 }); }
  catch (error) { throw new ToolError("TOOLCHAIN_MISSING", "Cannot launch Chrome for HTML measurement", { cause: String(error) },
    "Use an installed Google Chrome or set DEVECO_CHROME to a Chromium executable."); }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const close = () => { void browser.close().catch(() => {}); };
  deadline.addEventListener("abort", close, { once: true });
  const files = new Map<string, Buffer>();
  const themes = [];
  let total = 0;
  function save(name: string, bytes: Buffer) {
    total += bytes.length;
    invariant(total <= maxBytes, "INVALID_INPUT", "HTML reference set exceeds 24 MiB");
    files.set(name, bytes);
  }
  // Freeze each local input once across both renderings. No request leaves this browser context.
  const inputs = new Map<string, Resource>();
  let inputBytes = 0;
  const resourceHashes = () => Object.fromEntries([...inputs].map(([name, item]) => [name, sha256(item.bytes)]));
  function localResource(file: string, kind: string) {
    let item = inputs.get(file);
    if (!item) {
      item = resource(file, kind);
      inputBytes += item.bytes.length;
      invariant(inputs.size < 64 && inputBytes <= maxBytes, "INVALID_INPUT", "HTML resources exceed 64 files or 24 MiB");
      inputs.set(file, item);
    }
    return item;
  }
  try {
    deadline.throwIfAborted();
    const context = await browser.newContext({ viewport, deviceScaleFactor: scale, javaScriptEnabled: false, serviceWorkers: "block" });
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
      } catch (error) { failure ??= error; await route.abort().catch(() => {}); }
    });
    for (const scheme of ["light", "dark"] as const) {
      const page = await context.newPage();
      page.on("console", msg => { if (msg.type() === "error") failure ??= new ToolError("CAPABILITY_UNAVAILABLE", "Browser rejected a design resource", { message: msg.text().slice(0, 400) }); });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(entry, { waitUntil: "load" });
      if (failure) throw failure;
      const measured = await measure(page).catch(error => {
        if (failure) throw failure;
        throw new ToolError("EVIDENCE_MISSING", "Could not measure the rendered design or decode its images", { cause: String(error) });
      });
      const { nodes, vectors, scrollers, horizontal_overflow, scheme: actual } = measured;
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
          return media("data_" + sha256(b).slice(0, 20), b, m[1] === "png" ? ".png" : ".svg");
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
      const frames: Frame[] = [], scroller = scrollers[0];
      const count = scroller ? 1 + Math.ceil(scroller.delta / scroller.height) : 1;
      invariant(count <= 32, "INVALID_INPUT", "Design exceeds 32 reference frames per theme");
      for (let i = 0; i < count; i++) {
        const offset = scroller ? Math.min(i * scroller.height, scroller.delta) : 0;
        if (scroller) {
          const actualOffset = await page.evaluate(({ index, offset }) => {
            const el = [document.documentElement, ...document.querySelectorAll("body, body *")][index]!;
            el.scrollTo({ top: offset, behavior: "instant" });
            return el.scrollTop;
          }, { index: scroller.index, offset });
          invariant(Math.abs(actualOffset - offset) <= 1, "EVIDENCE_MISSING", "Design did not reach the requested scroll offset");
        }
        const png = await page.screenshot({ type: "png" });
        invariant(png.readUInt32BE(16) === viewport.width * scale && png.readUInt32BE(20) === viewport.height * scale,
          "EVIDENCE_MISSING", "Reference image dimensions do not match the design viewport");
        const file = scheme + "-" + String(i).padStart(2, "0") + ".png";
        save(file, png);
        frames.push({ file, scroll_top: offset, sha256: sha256(png) });
      }
      if (failure) throw failure;
      let overview = frames[0]!.file;
      if (frames.length > 1) {
        const width = viewport.width * scale, height = viewport.height * scale;
        invariant(width * height * frames.length <= 16_000_000 && height * frames.length <= 32767,
          "INVALID_INPUT", "Reference overview exceeds capture limits. Split the design or reduce the pixel ratio.");
        // Keep viewport frames as the comparison targets. The stacked view is for human inspection.
        const sheet = await context.newPage();
        const pixels = frames.map(frame => files.get(frame.file)!.toString("base64"));
        const data = await sheet.evaluate(async ({ width, height, pixels }) => {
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
        await sheet.close();
      }
      const facts = scheme + "-layout.json";
      save(facts, Buffer.from(JSON.stringify({ source_sha256: sourceHash, viewport, scale, scheme, nodes,
        resource_sha256: resourceHashes(), overview, scrollers, captured_scroller: scroller?.index ?? null, horizontal_overflow, frames })));
      themes.push({ scheme, facts, overview, nodes: nodes.length, frames, horizontal_overflow, additional_scrollers: Math.max(0, scrollers.length - 1) });
      await page.close();
    }
    deadline.throwIfAborted();
    return { themes, files, browser: browser.version(), resources: resourceHashes() };
  } catch (error) { deadline.throwIfAborted(); throw error; }
  finally { deadline.removeEventListener("abort", close); await browser.close(); }
}
