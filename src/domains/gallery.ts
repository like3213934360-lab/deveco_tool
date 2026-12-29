// Read only existing evidence. Never contact a device or create a second persistent image.
import fs from "node:fs";
import { lookupArtifact } from "../core/artifacts.js";
import { invariant, ToolError } from "../core/errors.js";
import { sha256 } from "../core/files.js";
import { pngPixels } from "./ui-media.js";
import { blockRegions, encodePng } from "./visual.js";

type Crop = { x: number; y: number; width: number; height: number };
type Picture = { data: string; mime: string };
type Frame = { artifact_id: string; image: number; tile?: number; width?: number; height?: number };
const tileWidth = 300, tileHeight = 420, gap = 8;

async function decode(bytes: Buffer, mime: string) {
  if (mime === "image/png") {
    const decoded = pngPixels(bytes);
    invariant(decoded, "EVIDENCE_MISSING", "Invalid or unsupported PNG screenshot");
    return decoded;
  }
  const jpeg = await import("jpeg-js");
  try {
    invariant(bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9, "EVIDENCE_MISSING", "Incomplete JPEG");
    const image = jpeg.default.decode(bytes, { formatAsRGBA: false, tolerantDecoding: false, maxResolutionInMP: 9, maxMemoryUsageInMB: 128 });
    invariant(image.width > 0 && image.height > 0 && image.width * image.height * 3 === image.data.length, "EVIDENCE_MISSING", "Invalid JPEG dimensions");
    return { width: image.width, height: image.height, channels: 3, pixels: image.data };
  } catch (cause) {
    throw new ToolError("EVIDENCE_MISSING", "Cannot decode bounded JPEG screenshot", { reason: String(cause) });
  }
}

// Number the tiles on a contrasting band, outside the screenshot.
function number(out: Buffer, stride: number, x: number, y: number, value: number) {
  const digits = [0x7b6f, 0x2492, 0x73e7, 0x73cf, 0x5bc9, 0x79cf, 0x79ef, 0x7249, 0x7bef, 0x7bcf];
  for (const digit of String(value)) {
    for (let i = 0; i < 15; i++) if (digits[+digit]! & (1 << (14 - i))) {
      for (let row = 0; row < 3; row++) {
        const at = ((y + Math.floor(i / 3) * 3 + row) * stride + x + (i % 3) * 3) * 3;
        out.fill(255, at, at + 9);
      }
    }
    x += 12;
  }
}

type Pixels = Awaited<ReturnType<typeof decode>>;
const maxImageBytes = 12 * 1024 ** 2;

async function readImage(artifact_id: string, signal: AbortSignal, jobId?: string, budget = maxImageBytes) {
  signal.throwIfAborted();
  const row = await lookupArtifact(artifact_id, jobId);
  invariant(["image/png", "image/jpeg"].includes(row.mime), "INVALID_INPUT", "An image artifact is required", { artifact_id });
  invariant(row.bytes <= Math.min(maxImageBytes, budget), "INVALID_INPUT", "Image budget exceeded. Request a smaller batch.");
  const bytes = await fs.promises.readFile(row.file, { signal });
  invariant(bytes.length === row.bytes, "EVIDENCE_MISSING", "Stored image length changed", { artifact_id });
  return { bytes, mime: row.mime };
}

// Compare the same RGB values as the gallery, including the white background under transparency.
function channel({ pixels, channels }: Pixels, offset: number, component: number) {
  const value = pixels[offset + (channels === 1 ? 0 : component)]!;
  return channels === 4 ? Math.round(255 - (255 - value) * pixels[offset + 3]! / 255) : value;
}

function draw(out: Buffer, stride: number, source: Pixels, area: Crop, tile?: number, cell = tileWidth) {
  const { x, y, width, height } = area;
  const scale = tile ? Math.min((cell - gap * 2) / width, (tileHeight - 32) / height, 1) : 1;
  const tw = Math.max(1, Math.floor(width * scale)), th = Math.max(1, Math.floor(height * scale));
  const cols = stride / cell;
  const left = tile ? (tile - 1) % cols * cell + Math.floor((cell - tw) / 2) : 0;
  const top = tile ? Math.floor((tile - 1) / cols) * tileHeight + 24 : 0;
  if (tile) number(out, stride, left, top - 19, tile);
  // Preserve the far edge in a scaled image, too.
  const dx = (width - 1) / Math.max(1, tw - 1), dy = (height - 1) / Math.max(1, th - 1);
  for (let row = 0; row < th; row++) for (let col = 0; col < tw; col++) {
    const from = ((Math.round(row * dy) + y) * source.width + Math.round(col * dx) + x) * source.channels;
    const to = ((top + row) * stride + left + col) * 3;
    for (let c = 0; c < 3; c++) out[to + c] = channel(source, from, c);
  }
}

export async function compareImages(ids: string[], signal: AbortSignal, jobId?: string) {
  invariant(ids.length === 2, "INVALID_INPUT", "images=changes requires artifact_ids=[before, after] of equal dimensions");
  const first = await readImage(ids[0]!, signal, jobId);
  const a = await decode(first.bytes, first.mime);
  signal.throwIfAborted();
  const { width, height } = a, block = 12, threshold = 8;
  const parameters = { artifact_ids: ids, width, height, method: "rgb_max_mean", block, threshold };
  const second = ids[0] === ids[1] ? first : await readImage(ids[1]!, signal, jobId);
  if (first.mime === second.mime && first.bytes.equals(second.bytes)) return { comparison: { ...parameters, region_count: 0, regions: [] } };
  const b = await decode(second.bytes, second.mime);
  signal.throwIfAborted();
  invariant(b.width === width && b.height === height, "VISUAL_SIZE_MISMATCH", "Compare images of the same dimensions",
    { before: [width, height], after: [b.width, b.height] });

  // Use full-resolution color. A flat tint, the status bar and the bottom edge all matter here.
  const cols = Math.ceil(width / block);
  const mask = new Uint8Array(cols * Math.ceil(height / block));
  for (let y = 0; y < height; y += block) for (let x = 0; x < width; x += block) {
    const endY = Math.min(y + block, height), endX = Math.min(x + block, width);
    let sum = 0;
    for (let row = y; row < endY; row++) for (let col = x; col < endX; col++) {
      const p = row * width + col;
      let peak = 0;
      for (let c = 0; c < 3; c++) peak = Math.max(peak, Math.abs(channel(a, p * a.channels, c) - channel(b, p * b.channels, c)));
      sum += peak;
    }
    if (sum > threshold * (endX - x) * (endY - y)) mask[y / block * cols + x / block] = 1;
  }
  const boxes = blockRegions(mask, block, width, height);
  const regions = boxes.slice(0, 12).map(({ x, y, w, h }) => ({ x, y, width: w, height: h }));
  const comparison = { ...parameters, region_count: boxes.length, regions };
  if (!boxes.length) return { comparison };

  // Show both sides of all changes together, with context. Keep the originals untouched.
  let x = width, y = height, right = 0, bottom = 0;
  for (const box of boxes) {
    x = Math.min(x, box.x); y = Math.min(y, box.y);
    right = Math.max(right, box.x + box.w); bottom = Math.max(bottom, box.y + box.h);
  }
  x = Math.max(x - block, 0); y = Math.max(y - block, 0);
  const crop = { x, y, width: Math.min(right + block, width) - x, height: Math.min(bottom + block, height) - y };
  const cell = Math.min(tileWidth, crop.width + 2 * gap), rows = Math.min(tileHeight, crop.height + 32);
  const stride = cell * 2, out = Buffer.alloc(stride * rows * 3, 32);
  draw(out, stride, a, crop, 1, cell);
  draw(out, stride, b, crop, 2, cell);
  return { comparison: { ...comparison, crop }, _image: { mime: "image/png", data: encodePng(stride, rows, out, 3).toString("base64") } };
}

export async function presentImages(ids: string[], mode: "overview" | "originals", signal: AbortSignal) {
  const result = await gallery(ids.slice(-12), mode, signal);
  return ids.length > 12 ? { ...result, omitted_images: ids.length - 12, omitted_artifact_ids: ids.slice(0, -12) } : result;
}

export async function gallery(ids: string[], mode: "overview" | "originals", signal: AbortSignal, crop?: Crop, jobId?: string) {
  invariant(ids.length && ids.length <= 12 && (!crop || ids.length === 1), "INVALID_INPUT", "Use 1–12 images or crop one image");
  const frames: Frame[] = [], images: Picture[] = [], seen = new Map<string, Frame>();
  const cols = Math.ceil(Math.sqrt(ids.length));
  const width = crop?.width ?? cols * tileWidth, height = crop?.height ?? Math.ceil(ids.length / cols) * tileHeight;
  const overview = mode === "overview" && !crop;
  invariant(!crop || width * height <= 4_000_000, "INVALID_INPUT", "Crop exceeds 4 megapixels");
  const out = overview || crop ? Buffer.alloc(width * height * 3, 32) : undefined;
  let budget = out ? 32 * 1024 ** 2 : maxImageBytes;
  for (const artifact_id of ids) {
    const { bytes, mime } = await readImage(artifact_id, signal, jobId, budget);
    budget -= bytes.length;
    const digest = sha256(bytes), duplicate = seen.get(digest);
    if (duplicate) { frames.push({ ...duplicate, artifact_id }); continue; }
    const index = seen.size;
    const frame: Frame = { artifact_id, image: out ? 1 : index + 1 };
    seen.set(digest, frame);
    frames.push(frame);
    if (!out) { images.push({ mime, data: bytes.toString("base64") }); continue; }
    const source = await decode(bytes, mime);
    signal.throwIfAborted();
    const { width: w, height: h } = source;
    frame.width = w; frame.height = h;
    if (crop) invariant(crop.x + width <= w && crop.y + height <= h, "INVALID_INPUT", "Crop exceeds image bounds", { width: w, height: h });
    if (overview) frame.tile = index + 1;
    draw(out, width, source, crop ?? { x: 0, y: 0, width: w, height: h }, frame.tile);
  }
  if (out) {
    const rows = Math.ceil(seen.size / cols);
    images.push({ mime: "image/png", data: encodePng(width, crop ? height : rows * tileHeight, out, 3).toString("base64") });
  }
  signal.throwIfAborted();
  return { gallery: frames, _image: images, ...(seen.size < frames.length && {
    gallery_note: `gallery.${overview ? "tile" : "image"} starts at 1. Repeated numbers mean identical bytes shown once. No need to reread duplicates.`,
  }) };
}
