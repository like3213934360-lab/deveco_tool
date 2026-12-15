import assert from "node:assert/strict";
import jpeg from "jpeg-js";

// This reference target exists only in smart-page.ets. Locate it from image
// content without knowing the random arrangement or reading application state.
export function orangeCircle(bytes) {
  const { data, width, height } = jpeg.decode(bytes, { useTArray: true, maxResolutionInMP: 12 });
  const mask = new Uint8Array(width * height);
  for (let p = 0; p < mask.length; p++) {
    const i = p * 4;
    if (data[i] > 200 && data[i + 1] > 60 && data[i + 1] < 170 && data[i + 2] < 65) mask[p] = 1;
  }
  const hits = [];
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    let left = width, top = height, right = 0, bottom = 0, area = 0;
    const stack = [p];
    mask[p] = 0;
    while (stack.length) {
      const pixel = stack.pop(), x = pixel % width, y = Math.floor(pixel / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      area++;
      for (const next of [x ? pixel - 1 : -1, x + 1 < width ? pixel + 1 : -1, pixel - width, pixel + width]) {
        if (mask[next]) { mask[next] = 0; stack.push(next); }
      }
    }
    const w = right - left + 1, h = bottom - top + 1;
    if (w < width * 0.07 || Math.abs(w - h) > w * 0.06) continue;
    const fill = area / (w * h);
    if (fill > 0.72 && fill < 0.86) hits.push({ x: Math.floor((left + right) / 2), y: Math.floor((top + bottom) / 2) });
  }
  assert.ok(hits.length <= 1, "Ambiguous visual target");
  return hits[0];
}
