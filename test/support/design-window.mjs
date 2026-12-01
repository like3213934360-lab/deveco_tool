import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { sha } from "./acceptance.mjs";

// Window manager bounds are [x, y, width, height] in physical pixels.
export function screenInsets(screen, windows) {
  const visible = windows.filter(w => w.visible && w.display === screen.id &&
    w.bounds[0] === 0 && w.bounds[2] === screen.width && w.bounds[3] > 0 && w.bounds[3] < screen.height / 2);
  const status = visible.filter(w => w.type === 2108 && w.bounds[1] === 0);
  const gesture = visible.filter(w => w.type === 2111 && w.bounds[1] + w.bounds[3] === screen.height);
  assert.equal(status.length, 1, "Expected one top status window on the selected display");
  assert.equal(gesture.length, 1, "Expected one bottom gesture window on the selected display");
  return { top: status[0].bounds[3], bottom: gesture[0].bounds[3] };
}

// Render the self-contained HTML in the OS content area, before loading any generated page.
export async function renderWindowReferences(html, screen, insets, directory) {
  const { width, height, vpr } = screen;
  const executablePath = process.env.DEVECO_CHROME;
  const browser = await chromium.launch({ channel: executablePath ? undefined : "chrome", executablePath, chromiumSandbox: true });
  try {
    const context = await browser.newContext({ deviceScaleFactor: vpr, javaScriptEnabled: false, serviceWorkers: "block",
      viewport: { width: Math.ceil(width / vpr), height: Math.ceil(height / vpr) } });
    const blocked = [];
    await context.route("**/*", async route => { blocked.push(route.request().url()); await route.abort(); });
    const references = {};
    for (const scheme of ["light", "dark"]) {
      const page = await context.newPage();
      await page.emulateMedia({ colorScheme: scheme });
      await page.setContent(`<style>:root{color-scheme:${scheme};background:Canvas}body{margin:0}iframe{position:absolute;border:0;left:0;top:${insets.top / vpr}px;width:${width / vpr}px;height:${(height - insets.top - insets.bottom) / vpr}px}</style><iframe></iframe>`);
      const loaded = page.waitForEvent("framenavigated", frame => frame.url() === "about:srcdoc");
      await page.locator("iframe").evaluate((element, source) => { element.srcdoc = source; }, html);
      const frame = await loaded;
      await frame.waitForLoadState("load");
      await frame.evaluate(async () => { await document.fonts.ready; });
      assert.deepEqual(blocked, [], "Window references require self-contained test HTML");
      const root = await frame.locator("#layoutRoot").boundingBox();
      assert.ok(root, "Expected the fixture root in the window reference");
      const rootBounds = [root.x, root.y, root.x + root.width, root.y + root.height].map(value => Math.round(value * vpr));
      const cdp = await context.newCDPSession(page);
      const capture = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true,
        clip: { x: 0, y: 0, width: width / vpr, height: height / vpr, scale: vpr } });
      const data = Buffer.from(capture.data, "base64");
      assert.equal(data.readUInt32BE(16), width);
      assert.equal(data.readUInt32BE(20), height);
      const file = path.join(directory, scheme + "-window-reference.png");
      fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
      references[scheme] = { file, sha256: sha(data), rootBounds };
      await page.close();
    }
    return references;
  } finally { await browser.close(); }
}
