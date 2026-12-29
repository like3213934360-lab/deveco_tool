import { crc32 } from "node:zlib";

// Inspect the encoded header without allocating a pixel buffer. Cropping and
// comparison still require their own bounded, full image decode.
export function pngSize(bytes: Buffer) {
  if (bytes.length < 33 || bytes.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
      crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29)) return;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (width && height && width <= 0x7fffffff && height <= 0x7fffffff) return { width, height };
}

// Walk the segments up to the first scan, skipping embedded thumbnails.
export function jpegSize(jpeg: Buffer) {
  if (jpeg.length < 5 || jpeg.readUIntBE(0, 3) !== 0xffd8ff || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return;
  let size: { width: number; height: number } | undefined;
  for (let at = 2; at + 4 < jpeg.length && jpeg[at] === 0xff;) {
    const marker = jpeg[at + 1], length = jpeg.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end >= jpeg.length - 2) return;
    if (marker === 0xc0 || marker === 0xc2) {
      if (size || length < 11 || length !== 8 + 3 * jpeg[at + 9]!) return;
      const width = jpeg.readUInt16BE(at + 7), height = jpeg.readUInt16BE(at + 5);
      if (!width || !height) return;
      size = { width, height };
    }
    if (marker === 0xda) return length >= 8 && length === 6 + 2 * jpeg[at + 4]! ? size : undefined;
    at = end;
  }
}
