import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { app, sha } from "../support/acceptance.mjs";

test("browser design measurements match the reviewed native candidate on the selected display", async t => {
  const { call, job, ui, directory, project, target, bundle, file, installed, defer } = await app(t);
  assert.equal(await installed(), false, "Select a dedicated signed project whose app is not installed");
  const screen = (await ui({ action: "displays", all: true })).displays.find(d => d.id === 0);
  const viewport = { width: 320, height: 420 };
  assert.ok(screen?.vpr > 0 && screen.width / screen.vpr >= viewport.width);
  const mode = value => call("device", { action: "screen", operation: "viewmode", target, value });
  const baseline = (await mode()).value;
  assert.ok(["light", "dark"].includes(baseline));

  fs.copyFileSync(new URL("../fixtures/design-layout.html", import.meta.url), path.join(directory, "layout.html"));
  const index = path.join(project, file), original = fs.readFileSync(index);
  const routes = path.join(project, "entry/src/main/resources/base/profile/main_pages.json"), oldRoutes = fs.readFileSync(routes);
  const plan = path.join(directory, "design.json");
  fs.writeFileSync(plan, JSON.stringify({ module: "entry", page: "Index", replace_sha256: sha(original),
    source: { format: "html", file: "layout.html", viewport } }));
  const capture = (await job("project", { action: "export_page", project, plan, output: path.join(directory, "capture"), wait: 0 })).result;
  // This independently authored native fixture fills the host's part of the upstream workflow.
  fs.copyFileSync(new URL("../fixtures/design-layout.ets", import.meta.url), capture.candidate_page);
  const exported = await job("project", { action: "export_page", project, plan: capture.arkts_plan, output: path.join(directory, "arkts"), wait: 0 });
  const args = { action: "import_page", project, plan: exported.result.plan };
  const review = await call("project", args);
  defer(() => fs.writeFileSync(index, original));
  defer(() => fs.writeFileSync(routes, oldRoutes));
  assert.equal((await call("project", { ...args, review_sha256: review.review_sha256 })).applied, true);
  defer(async () => {
    if (await installed()) await call("run", { action: "uninstall", project, target });
    assert.equal(await installed(), false);
  });
  defer(async () => {
    if ((await mode()).value !== baseline) await mode(baseline);
    assert.equal((await mode()).value, baseline);
  });
  const browser = await chromium.launch({ channel: process.env.DEVECO_CHROME ? undefined : "chrome", executablePath: process.env.DEVECO_CHROME, chromiumSandbox: true });
  defer(() => browser.close());
  const canvas = await browser.newPage();
  await job("run", { action: "build_run", project, target, run_mode: "full", wait: 0, assert: { visible: { key: "layoutRoot" } } });
  for (const theme of capture.layout) {
    if ((await mode()).value !== theme.scheme) await mode(theme.scheme);
    assert.equal((await mode()).value, theme.scheme);
    await call("run", { action: "stop", project, target });
    await call("run", { action: "launch", project, target });
    await ui({ action: "assert", visible: { key: "layoutRoot" }, timeout_ms: 5000 });
    const facts = JSON.parse(fs.readFileSync(path.join(capture.output, theme.facts)));
    const tree = await ui({ action: "find", display: 0, bundle, selector: { regex: { key: ".+" } }, limit: 200 });
    const bounds = key => {
      const nodes = tree.matches.filter(node => node.key === key);
      assert.equal(nodes.length, 1, key);
      return nodes[0].bounds;
    };
    const crop = bounds("layoutRoot");
    const elements = facts.nodes.filter(n => n.id);
    for (const { id, rect } of elements) {
      const actual = bounds(id);
      for (const [side, css] of [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height].entries()) {
        const pixel = crop[side % 2] + css * screen.vpr;
        assert.ok(Math.abs(actual[side] - pixel) <= 1, `${id} edge ${side}: actual ${actual[side]} px, Chrome predicts ${pixel} px`);
      }
    }
    const shot = path.join(directory, theme.scheme + "-device.png");
    await ui({ action: "screenshot", display: 0, width: screen.width, format: "png", save_path: shot });
    const png = fs.readFileSync(shot);
    assert.equal(png.readUInt32BE(16), screen.width);
    const ref = fs.readFileSync(path.join(capture.output, facts.frames[0].file));
    const diff = await canvas.evaluate(async ({ reference, screenshot, crop, width, height, buttons }) => {
      async function pixels(base64, box) {
        const img = new Image();
        img.src = "data:image/png;base64," + base64;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = width; canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, box[0], box[1], box[2] - box[0], box[3] - box[1], 0, 0, width, height);
        return ctx.getImageData(0, 0, width, height).data;
      }
      const a = await pixels(reference, [0, 0, width, height]), b = await pixels(screenshot, crop);
      let changed = 0;
      const delta = i => Math.max(...[0, 1, 2].map(c => Math.abs(a[i+c] - b[i+c])));
      for (let i = 0; i < a.length; i += 4) if (delta(i) > 16) changed++;
      const probes = [[4, 4], [4, 108], [26, 180], [100, 180], [28, 330], [102, 330], [290, 200]];
      // Check the visible label ink separately: a native button can ellipsize while its box still matches.
      function labelWidth(pixels, rect) {
        let first = width, last = -1;
        for (let y = rect.y + 3; y < rect.y + rect.height - 3; y++) {
          for (let x = rect.x + 4; x < rect.x + rect.width - 4; x++) {
            const i = 4 * (y * width + x);
            if (Math.max(pixels[i], pixels[i+1], pixels[i+2]) < 140) {
              first = Math.min(first, x);
              last = Math.max(last, x);
            }
          }
        }
        return last < first ? 0 : last - first + 1;
      }
      return { labels: buttons.map(rect => [labelWidth(a, rect), labelWidth(b, rect)]),
        percent: 100 * changed / (width * height), probes: probes.map(([x,y]) => delta(4 * (y*width+x))) };
    }, { reference: ref.toString("base64"), screenshot: png.toString("base64"), crop, ...viewport,
      buttons: ["fixedAction", "sizedStretch"].map(key => elements.find(el => el.id === key).rect) });
    assert.ok(diff.probes.every(delta => delta <= 2), JSON.stringify(diff));
    for (const [expected, actual] of diff.labels) assert.ok(expected > 0 && Math.abs(actual - expected) <= 2, JSON.stringify(diff.labels));
    t.diagnostic(`${theme.scheme}: ${elements.length} boxes within 1 physical px; 7 color samples matched; ${diff.percent.toFixed(2)}% of pixels differ by >16/255 in any channel`);
  }
});
