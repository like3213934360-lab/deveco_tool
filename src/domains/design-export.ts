import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DOMParser } from "@xmldom/xmldom";
import { invariant, ToolError } from "../core/errors.js";
import { fileSnapshot, inside, sha256 } from "../core/files.js";
import { apiOf } from "./doctor.js";
import type { BrowserLifetime, captureHtml } from "./design-browser.js";
import type { Project } from "./project.js";

const bytesPerImage = 4_194_304;
const totalImageBytes = 24 * 1024 * 1024;
const local = z.string().min(1).max(4096);
const pixelRatio = z.number().min(1).max(4);
const options = z.object({
  module: z.string().min(1),
  page: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/),
  replace_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  source: z.discriminatedUnion("format", [
    z.object({ format: z.literal("html"), file: local, screen: z.string().trim().min(1).max(512).optional(),
      window: z.strictObject({
        width_px: z.number().int().positive().max(8192), height_px: z.number().int().positive().max(8192),
        top_px: z.number().int().nonnegative(), bottom_px: z.number().int().nonnegative(),
      }).optional(),
      scroll: z.string().regex(/^[.#][\w-]{1,120}$/).optional(), viewport: z.object({
      width: z.number().int().min(1).max(4096), height: z.number().int().min(1).max(4096),
    }).strict(), scale: pixelRatio.default(1), fullscreen: z.boolean().optional(),
      system_bars: z.object({ status: z.string().min(1).optional(), gesture: z.string().min(1).optional() }).strict().optional() }).strict(),
    z.object({ format: z.literal("arkts"), file: local }).strict(),
  ]),
  assets: z.record(z.string().min(1), local).optional(),
  reference: local.optional(),
  reference_scale: pixelRatio.optional(),
  component_reference: local.optional(),
  section: z.enum(["all", "input", "assets", "layout", "risks", "screens"]).optional(),
}).strict();

function relative(root: string, file: string) {
  invariant(!path.isAbsolute(file) && !/^[A-Za-z][A-Za-z0-9+.-]*:|[?#\\]/.test(file),
    "INVALID_INPUT", "Use a local relative path within the staging directory", { file });
  return inside(root, file);
}

function read(file: string, max: number) {
  const snapshot = fileSnapshot(file, max);
  invariant(snapshot?.bytes.length, "NOT_FOUND", "Design input is missing or empty", { file });
  return snapshot.bytes;
}

function text(bytes: Buffer, file: string) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new ToolError("INVALID_INPUT", "Design text must be UTF-8", { file }); }
}

function json(source: string, file: string): unknown {
  try { return JSON.parse(source); }
  catch { throw new ToolError("INVALID_INPUT", "Invalid design JSON", { file }); }
}

function validateSvg(buffer: Buffer, file: string) {
  const source = text(buffer, file);
  invariant(!/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(source), "INVALID_INPUT", "SVG external declarations are unsupported", { file });
  const xml = new DOMParser({ onError: () => { throw new Error("Invalid SVG XML"); } });
  let root;
  try { root = xml.parseFromString(source, "image/svg+xml").documentElement; }
  catch { throw new ToolError("INVALID_INPUT", "Asset is not complete SVG XML", { file }); }
  const namespace = "http://www.w3.org/2000/svg";
  invariant(root?.localName === "svg" && root.namespaceURI === namespace, "INVALID_INPUT", "Expected an SVG root element", { file });
  for (const element of [root, ...Array.from(root.getElementsByTagName("*"))]) {
    invariant(element.namespaceURI === namespace && !/^(?:script|style|foreignObject|animate.*|set)$/i.test(element.localName ?? ""),
      "CAPABILITY_UNAVAILABLE", "SVG requires static native elements", { file, element: element.localName });
    for (const attr of Array.from(element.attributes)) {
      const name = (attr.localName ?? attr.name).toLowerCase(), value = attr.value.trim();
      invariant(!name.startsWith("on") && name !== "style" && name !== "base" && name !== "src" &&
        (name !== "href" || /^#[\w:.-]+$/.test(value)) &&
        (!/url\s*\(/i.test(value) || /^url\(\s*["']?#[\w:.-]+["']?\s*\)$/i.test(value)),
        "CAPABILITY_UNAVAILABLE", "SVG cannot reference external content", { file, attribute: attr.name });
    }
  }
}

export async function exportDesign(project: Project, plan: string, output: string | undefined, signal: AbortSignal,
  browserLifetime: BrowserLifetime = "standalone") {
  const root = fs.realpathSync(project.root), planFile = path.resolve(root, plan), base = path.dirname(planFile);
  const spec = options.parse(json(text(read(planFile, 65536), planFile), planFile));
  invariant(project.modules.some((candidate) => candidate.name === spec.module && ["entry", "feature"].includes(candidate.type)),
    "INVALID_INPUT", "Select an entry or feature module in this product", { module: spec.module });
  invariant(!spec.reference_scale || spec.reference, "INVALID_INPUT", "reference_scale needs a reference PNG");
  invariant(!spec.section || output === undefined, "INVALID_INPUT", "section is for read-only design inspection");
  const localAssets = new Map(Object.entries(spec.assets ?? {}));
  invariant(localAssets.size <= 32, "INVALID_INPUT", "Use at most 32 local assets");
  const { pngGray } = await import("./ui-media.js");
  let bytes = 0;
  const media = new Map<string, { bytes: Buffer; sha256: string; ext: string }>();
  const imageIds = new Map<string, string>();
  const png = (buffer: Buffer, id: string) => {
    invariant(pngGray(buffer), "INVALID_INPUT", "Asset must be a complete supported PNG", { asset: id });
    return buffer;
  };
  function addMedia(buffer: Buffer, id: string, ext = ".png", name?: string) {
    invariant(buffer.length <= bytesPerImage, "INVALID_INPUT", "Design image exceeds 4 MiB", { asset: id });
    invariant(ext === ".png" || ext === ".svg", "CAPABILITY_UNAVAILABLE", "Export media accepts PNG or SVG", { asset: id });
    const sha = sha256(buffer), key = name ?? "asset_" + sha.slice(0, 20);
    const old = media.get(key);
    if (!old || old.ext !== ext || !old.bytes.equals(buffer)) {
      if (ext === ".svg") validateSvg(buffer, id);
      else png(buffer, id);
    }
    invariant(!old || old.sha256 === sha, "CONFLICT", "Exported media name conflicts", { name: key });
    if (!old) {
      bytes += buffer.length;
      invariant(bytes <= totalImageBytes && media.size < 32, "INVALID_INPUT", "Export exceeds 32 media files or 24 MiB of media");
      media.set(key, { bytes: buffer, sha256: sha, ext });
    }
    imageIds.set(id, key + ext);
    return key;
  }
  const input = spec.source;
  const filename = relative(base, input.file), source = read(filename, 512_000), data = text(source, input.file);
  if (spec.section === "screens") {
    invariant(input.format === "html" && !input.screen && output === undefined, "INVALID_INPUT", "screens inspects a full HTML source without an output directory");
    const { catalog } = (await import("./design-browser.js")).checkStaticHtml(data, undefined, true);
    return { inspected: true, section: "screens", report: catalog };
  }
  let capture: Awaited<ReturnType<typeof captureHtml>> | undefined;
  let page: string | undefined;
  let skeleton: ReturnType<typeof import("./design-skeleton.js").designSkeleton> | undefined;
  if (input.format === "arkts") {
    const escaped = new RegExp("\\bstruct\\s+" + spec.page + "\\b");
    invariant(/@Entry\b/.test(data) && /@Component(?:V2)?\b/.test(data) && escaped.test(data),
      "INVALID_INPUT", "The staged ArkTS page must declare @Entry, @Component or @ComponentV2, and the requested struct");
    for (const [name, file] of localAssets) {
      invariant(/^[a-z][a-z0-9_]{0,79}$/.test(name), "INVALID_INPUT", "ArkTS assets must use resource identifiers", { name });
      addMedia(read(relative(base, file), bytesPerImage), name, path.extname(file).toLowerCase(), name);
    }
    page = data;
  } else {
    invariant(!spec.reference && !spec.reference_scale, "INVALID_INPUT", "HTML references come from the browser. Set source.scale for the reference pixel ratio.");
    const used = new Set<string>();
    const recordImage = (id: string, buffer: Buffer, ext: string) => addMedia(buffer, id, ext) + ext;
    capture = await (await import("./design-browser.js")).captureHtml(data, sha256(source), input.viewport, input.scale, signal, (id, kind) => {
      const mapped = localAssets.get(id);
      const file = mapped ? relative(base, mapped) : relative(path.dirname(filename), id);
      const ext = path.extname(file).toLowerCase();
      if (mapped) used.add(id);
      if (kind === "image") {
        const buffer = read(file, bytesPerImage);
        const mediaName = recordImage(id, buffer, ext);
        return { bytes: buffer, mediaName, contentType: ext === ".png" ? "image/png" : "image/svg+xml" };
      }
      invariant(kind === "stylesheet" ? ext === ".css" : [".woff", ".woff2"].includes(ext),
        "CAPABILITY_UNAVAILABLE", "Use local CSS stylesheets and WOFF/WOFF2 fonts", { file: id });
      return { bytes: read(file, kind === "stylesheet" ? 512_000 : bytesPerImage),
        contentType: kind === "stylesheet" ? "text/css;charset=utf-8" : "font/" + ext.slice(1) };
    }, recordImage, input.system_bars, browserLifetime, input.screen, input.scroll,
      input.window && { ...input.window, fullscreen: !!input.fullscreen });
    invariant([...localAssets.keys()].every(id => used.has(id)), "INVALID_INPUT", "Asset map includes an unused entry");
    if (output !== undefined) {
      const { designSkeleton } = await import("./design-skeleton.js");
      const api = Math.min(apiOf(project.compileSdk ?? project.compatibleSdk) ?? 0, apiOf(project.compatibleSdk) ?? 0);
      invariant(api >= 23 || !input.fullscreen, "CAPABILITY_UNAVAILABLE",
        "V2 window avoid areas require compile and compatible API 23 or later");
      skeleton = designSkeleton(spec.page, capture.themes, capture.files, api, !!input.fullscreen);
    }
  }
  if (page !== undefined || skeleton) {
    const pageBytes = Buffer.byteLength(page ?? skeleton!.code);
    invariant(pageBytes <= 256_000 && pageBytes + bytes <= totalImageBytes, "INVALID_INPUT", "The page and media exceed the import size limit");
  }
  const reference = spec.reference ? png(read(relative(base, spec.reference), 16 * 1024 * 1024), spec.reference) : undefined;
  const componentReference = spec.component_reference ? png(read(relative(base, spec.component_reference), bytesPerImage), spec.component_reference) : undefined;
  signal.throwIfAborted();
  const pageFile = spec.page + ".ets";
  const files = [...media].map(([key, value]) => ({ name: key + value.ext, source: "media/" + key + value.ext, sha256: value.sha256 }));
  const bundle = { module: spec.module,
    page: { name: spec.page, source: pageFile, replace_sha256: spec.replace_sha256 }, media: files.map(({ name, source }) => ({ name, source })) };
  const inspection = { format: input.format, producer: capture ? "chromium" : "provided",
    source_sha256: sha256(source), ...(page !== undefined && { sha256: sha256(page) }), media: files,
    ...(capture && { browser: capture.browser, resources: capture.resources, selection: capture.selection }),
    ...(skeleton && { skeleton: { viewport: input.format === "html" ? input.viewport : undefined, review: skeleton.review },
      ...(input.format === "html" && input.fullscreen && { window_setup: {
        lifecycle: "UIAbility.onWindowStageCreate", before_load_content: [
          "const mainWindow = windowStage.getMainWindowSync();",
          "await mainWindow.setWindowLayoutFullScreen(true);",
          "await mainWindow.setWindowSystemBarProperties({ statusBarColor: '#00000000', navigationBarColor: '#00000000' });"
        ], note: "Integrate before the existing loadContent, retaining its route, window setup and error handling."
      } }),
      window_mode: input.format === "html" && input.fullscreen ? "fullscreen" : "host_insets",
      next: "Check the host Ability's window mode. For an edge-to-edge host, request fullscreen and apply window_setup. After launch use ui layout with bar_checks. Use the measured node IDs, geometry and first-frame references to review both native layouts. Check system bars and required interactions in the target project, export arkts_plan, review import_page, then build and run on the device. For each theme score the original first reference and the raw full-screen capture with ui visual and the pinned DevEco Code scorer (default pass: 80/100). Keep first-generation and revised scores separate." }),
    image_ids: Object.fromEntries(imageIds), layout: capture?.themes ?? null, risks: reference || capture ? [] : ["NO_REFERENCE_SCREENSHOT"],
    semantic_reviewed: false, ...(reference && { reference_sha256: sha256(reference), reference_scale: spec.reference_scale ?? 1 }),
    ...(componentReference && { component_reference_sha256: sha256(componentReference) }) };
  if (output === undefined) {
    if (!spec.section || spec.section === "all") return { inspected: true, ...inspection };
    const sections = {
      input: { format: input.format, source_sha256: inspection.source_sha256, selection: capture?.selection },
      assets: { media: files, image_ids: inspection.image_ids, reference_sha256: inspection.reference_sha256, component_reference_sha256: inspection.component_reference_sha256 },
      layout: inspection.layout, risks: inspection.risks,
    };
    return { inspected: true, section: spec.section, report: sections[spec.section] };
  }
  const destination = path.normalize(output), parent = path.dirname(destination);
  invariant(path.isAbsolute(output) && !fs.lstatSync(destination, { throwIfNoEntry: false }) &&
    fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync(parent) === parent,
    "INVALID_INPUT", "Use a new absolute export directory under an existing regular directory", { output: destination });
  fs.mkdirSync(destination, { mode: 0o700 });
  const owned = fs.statSync(destination), written: { file: string; dev: number; ino: number }[] = [];
  const mediaDir = path.join(destination, "media");
  let ownedMedia: fs.Stats | undefined;
  const write = (relativePath: string, data: string | Buffer) => {
    const file = path.join(destination, relativePath), fd = fs.openSync(file, "wx", 0o600);
    try {
      const { dev, ino } = fs.fstatSync(fd);
      written.push({ file, dev, ino });
      fs.writeFileSync(fd, data);
    } finally { fs.closeSync(fd); }
  };
  try {
    if (files.length) {
      fs.mkdirSync(mediaDir, { mode: 0o700 });
      ownedMedia = fs.lstatSync(mediaDir);
    }
    for (const [key, image] of media) {
      signal.throwIfAborted();
      write("media/" + key + image.ext, image.bytes);
    }
    if (capture && skeleton) {
      write(pageFile, skeleton.code);
      write("source.html", source);
      for (const [name, bytes] of capture.files) { signal.throwIfAborted(); write(name, bytes); }
      write("arkts-plan.json", JSON.stringify({ module: spec.module, page: spec.page, replace_sha256: spec.replace_sha256,
        source: { format: "arkts", file: pageFile }, assets: Object.fromEntries(files.map(f => [path.parse(f.name).name, f.source])),
        reference: capture.themes[0]!.frames[0]!.file, reference_scale: input.format === "html" ? input.scale : undefined,
        ...(componentReference && { component_reference: "component-reference.png" }) }, null, 2) + "\n");
    }
    if (page !== undefined) write(pageFile, page);
    if (reference) write("reference.png", reference);
    if (componentReference) write("component-reference.png", componentReference);
    signal.throwIfAborted();
    if (page !== undefined) write("import.json", JSON.stringify(bundle, null, 2) + "\n");
  } catch (error) {
    const current = fs.lstatSync(destination, { throwIfNoEntry: false });
    invariant(current?.isDirectory() && current.dev === owned.dev && current.ino === owned.ino,
      "EFFECT_UNCERTAIN", "The export directory changed before cleanup", { output: destination });
    try {
      if (ownedMedia) {
        const directory = fs.lstatSync(mediaDir);
        invariant(directory.isDirectory() && directory.dev === ownedMedia.dev && directory.ino === ownedMedia.ino,
          "EFFECT_UNCERTAIN", "The media directory changed before cleanup");
      }
      for (const { file, dev, ino } of written.reverse()) {
        const currentFile = fs.lstatSync(file);
        invariant(currentFile.isFile() && currentFile.dev === dev && currentFile.ino === ino,
          "EFFECT_UNCERTAIN", "An export file changed before cleanup", { file });
        fs.unlinkSync(file);
      }
      if (ownedMedia) fs.rmdirSync(mediaDir);
      fs.rmdirSync(destination);
    } catch (cleanup) {
      throw new ToolError("EFFECT_UNCERTAIN", "Design export stopped and could not be fully cleaned up", { output: destination, cause: String(error), cleanup: String(cleanup) });
    }
    throw error;
  }
  return { ...inspection, ...(capture ? { output: destination, arkts_plan: path.join(destination, "arkts-plan.json"),
    candidate_page: path.join(destination, pageFile) } : { page: path.join(destination, pageFile), plan: path.join(destination, "import.json") }),
    ...(reference && { reference_image: path.join(destination, "reference.png") }),
    ...(componentReference && { component_reference_image: path.join(destination, "component-reference.png") }) };
}
