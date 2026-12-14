import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { app, sha } from "../support/acceptance.mjs";
import { differentPixels, renderWindowReferences, screenInsets } from "../support/design-window.mjs";

const referenceMode = process.env.E2E_DESIGN_REFERENCE ?? "source";
assert.ok(["source", "window"].includes(referenceMode), "E2E_DESIGN_REFERENCE must be source or window");
const candidate = process.env.E2E_DESIGN_CANDIDATE ?? "generated";
assert.ok(["generated", "reviewed"].includes(candidate), "E2E_DESIGN_CANDIDATE must be generated or reviewed");
const fixtures = [
  { name: "design-layout", width: 320, height: 420 },
  { name: "screen-time", width: 360, height: 650 }
];
if (candidate === "generated") fixtures.push(
  { name: "inline-typography", width: 320, height: 200 },
  { name: "multiline-text", width: 300, height: 500 },
  { name: "density-reference", width: 320, height: 200 }
);
for (const { name, width, height } of fixtures) test(name + " " + candidate + " HTML and native visual fidelity", async t => {
  const densityControl = name === "density-reference";
  const script = process.env.E2E_SCORE_SCRIPT;
  if (!densityControl) {
    assert.ok(script && path.isAbsolute(script), "E2E_SCORE_SCRIPT must point to the DevEco Code HTML ui_score.py");
    assert.equal(sha(fs.readFileSync(script)), "e77c9b9ba5dbedfaf0b721dc093a9efd619e90e0fe12c8c810419581a449eddd",
      "Select the DevEco Code revision documented in test/README.md");
  }
  const { call, job, ui, directory, project, target, bundle, file, installed, defer } = await app(t);
  assert.equal(await installed(), false, "Select a dedicated signed project whose app is not installed");
  const screen = (await ui({ action: "displays", all: true })).displays.find(d => d.id === 0);
  const viewport = { width, height };
  assert.ok(screen?.vpr > 0 && screen.width / screen.vpr >= width && screen.height / screen.vpr >= height);
  const mode = value => call("device", { action: "screen", operation: "viewmode", target, value });
  const baseline = (await mode()).value;
  assert.ok(["light", "dark"].includes(baseline));

  fs.copyFileSync(new URL(`../fixtures/${name}.html`, import.meta.url), path.join(directory, "layout.html"));
  const insets = referenceMode === "window" && !densityControl
    ? screenInsets(screen, (await ui({ action: "windows", all: true })).windows) : undefined;
  const windowRefs = insets && await renderWindowReferences(fs.readFileSync(path.join(directory, "layout.html"), "utf8"), screen, insets, directory);
  if (insets) t.diagnostic(`Window reference ${screen.width}×${screen.height} px at ${screen.vpr}×; OS insets ${insets.top}/${insets.bottom} px`);
  const index = path.join(project, file), original = fs.readFileSync(index);
  const routes = path.join(project, "entry/src/main/resources/base/profile/main_pages.json"), oldRoutes = fs.readFileSync(routes);
  const plan = path.join(directory, "design.json");
  fs.writeFileSync(plan, JSON.stringify({ module: "entry", page: "Index", replace_sha256: sha(original),
    source: { format: "html", file: "layout.html", viewport, scale: screen.vpr,
      ...(insets && { window: { width_px: screen.width, height_px: screen.height, top_px: insets.top, bottom_px: insets.bottom } }) } }));
  const exportStart = performance.now();
  const capture = (await job("project", { action: "export_page", project, plan, output: path.join(directory, "capture"), wait: 0 })).result;
  const exportMs = Math.round(performance.now() - exportStart);
  const generatedHash = sha(fs.readFileSync(capture.candidate_page));
  const staged = JSON.parse(fs.readFileSync(capture.arkts_plan));
  if (candidate === "reviewed") {
    fs.copyFileSync(new URL(`../fixtures/${name}.ets`, import.meta.url), capture.candidate_page);
    // The reviewed fixtures use stable names for the theme-specific SVG resources.
    const assetNames = {};
    for (const theme of capture.layout) {
      const facts = JSON.parse(fs.readFileSync(path.join(capture.output, theme.facts)));
      for (const node of facts.nodes.filter(n => n.id?.startsWith("icon_"))) {
        assetNames[theme.scheme + "_" + node.id.slice(5)] = staged.assets[path.parse(node.image).name];
      }
    }
    if (Object.keys(assetNames).length) {
      staged.assets = assetNames;
      fs.writeFileSync(capture.arkts_plan, JSON.stringify(staged));
    }
  }
  const exported = await job("project", { action: "export_page", project, plan: capture.arkts_plan, output: path.join(directory, "arkts"), wait: 0 });
  if (candidate === "generated") assert.equal(exported.result.sha256, generatedHash);
  const args = { action: "import_page", project, plan: exported.result.plan };
  const review = await call("project", args);
  defer(() => fs.writeFileSync(index, original));
  defer(() => fs.writeFileSync(routes, oldRoutes));
  const media = path.join(project, "entry/src/main/resources/base/media");
  for (const [filename, source] of Object.entries(staged.assets)) {
    const dest = path.join(media, filename + path.extname(source));
    const expected = sha(fs.readFileSync(path.join(capture.output, source)));
    assert.ok(!fs.existsSync(dest), "Fixture media already exists: " + dest);
    defer(() => {
      if (!fs.existsSync(dest)) return;
      assert.equal(sha(fs.readFileSync(dest)), expected, "Fixture media changed: " + dest);
      fs.unlinkSync(dest);
    });
  }
  assert.equal((await call("project", { ...args, review_sha256: review.review_sha256 })).applied, true);
  if (candidate === "generated") assert.equal(sha(fs.readFileSync(index)), generatedHash, "Imported source must be the first candidate");
  defer(async () => {
    if (await installed()) await call("run", { action: "uninstall", project, target });
    assert.equal(await installed(), false);
  });
  defer(async () => {
    if ((await mode()).value !== baseline) await mode(baseline);
    assert.equal((await mode()).value, baseline);
  });
  const buildStart = performance.now();
  await job("run", { action: "build_run", project, target, run_mode: "full", wait: 0, assert: { visible: { key: "layoutRoot" } } });
  t.diagnostic(`HTML export ${exportMs} ms; ${candidate} build, deploy and first visible layout ${Math.round(performance.now() - buildStart)} ms`);
  const problems = [];
  for (const theme of capture.layout) {
    if ((await mode()).value !== theme.scheme) await mode(theme.scheme);
    assert.equal((await mode()).value, theme.scheme);
    await call("run", { action: "stop", project, target });
    await call("run", { action: "launch", project, target });
    await ui({ action: "assert", visible: { key: "layoutRoot" }, timeout_ms: 5000 });
    const facts = JSON.parse(fs.readFileSync(path.join(capture.output, theme.facts)));
    assert.equal(facts.scale, screen.vpr);
    const scroll = facts.nodes[facts.captured_scroller];
    assert.equal(facts.frames.length, name === "screen-time" ? 2 : 1);
    for (const [index, frame] of facts.frames.entries()) {
      if (index) {
        assert.equal(frame.scroll_top, facts.scrollers.find(s => s.index === scroll.index).delta);
        await ui({ action: "act", op: "scroll_end", selector: { key: scroll.id }, speed: 3000, timeout_ms: 22000 });
      }
      const tree = await ui({ action: "find", display: 0, bundle, selector: { regex: { key: ".+" } }, limit: 200 });
      const actual = new Map(tree.matches.map(n => [n.key, n]));
      assert.equal(actual.size, tree.matches.length, "Duplicate native IDs");
      const visible = facts.nodes.filter(n => {
        let y = n.rect.y;
        for (let ancestor = n; ancestor; ancestor = facts.nodes[ancestor.parent]) {
          if (facts.systemUi.some(b => b.index === ancestor.index)) return false;
          if (ancestor === n) continue;
          if (ancestor === scroll) y -= frame.scroll_top;
          if (["hidden", "clip", "auto", "scroll"].includes(ancestor.style["overflow-y"]) &&
            (y < ancestor.rect.y || y + n.rect.height > ancestor.rect.y + ancestor.rect.height)) return false;
        }
        return y >= 0 && y + n.rect.height <= height;
      });
      const elements = visible.filter(n => n.id);
      const label = theme.scheme + "-" + index, issues = [];
      if (name === "screen-time") {
        const toggle = elements.find(n => n.attributes.role === "switch");
        if (toggle) {
          const checked = toggle.attributes["aria-checked"] === "true";
          const state = await ui({ action: "find", display: 0, bundle, selector: { key: toggle.id, checked } });
          if (state.count !== 1) issues.push(toggle.id + " checked state differs");
        }
        const labels = await ui({ action: "find", display: 0, bundle, selector: { regex: { text: ".+" } }, limit: 200 });
        const values = labels.matches.map(n => n.text);
        for (const n of visible.filter(n => n.lines.length && n.text.trim())) {
          const found = values.indexOf(n.text.trim());
          if (found < 0) issues.push("missing text: " + n.text.trim());
          else values.splice(found, 1);
        }
      }
      for (const {id, text} of elements) {
        const node = actual.get(id);
        if (!node) { issues.push(id + " missing"); continue; }
        if (name === "screen-time" && text.trim() && node.text !== text) issues.push(id + " text: " + node.text);
      }
      if (windowRefs && index === 0) {
        // The OS status overlay can expand independently of the space allocated to the app.
        const expected = windowRefs[theme.scheme].rootBounds;
        const bounds = actual.get("layoutRoot")?.bounds;
        assert.ok(bounds?.every((edge, i) => Math.abs(edge - expected[i]) <= 1),
          `Native content bounds ${bounds} differ from the independent HTML window bounds ${expected}`);
      }
      const shot = path.join(directory, label + "-device.png");
      await ui({ action: "screenshot", display: 0, width: screen.width, format: "png", save_path: shot });
      const png = fs.readFileSync(shot);
      assert.equal(png.readUInt32BE(16), screen.width);
      assert.equal(png.readUInt32BE(20), screen.height);
      if (densityControl) {
        // Compare single-color areas from the same screenshot to verify the CSS media query and canvas propagation.
        const box = actual.get("layoutRoot").bounds, expected = actual.get("expectedDensityColor").bounds;
        const points = [[box[0]+10, box[1]+10], [box[2]-10, box[3]-10], [box[0]+10, box[3]+10], [expected[0]+10, expected[1]+10]];
        const read = "from PIL import Image; import sys,json; im=Image.open(sys.argv[1]).convert('RGB'); print(json.dumps([im.getpixel(tuple(p)) for p in json.loads(sys.argv[2])]))";
        const [canvas, background, outside, densitySwatch] = JSON.parse(execFileSync("python3", ["-c", read, shot, JSON.stringify(points)], { encoding: "utf8" }));
        assert.deepEqual(background, densitySwatch, "The root must use the device-density media rule");
        assert.deepEqual(outside, canvas, "The outer native canvas must use the HTML canvas color");
        assert.notDeepEqual(canvas, background);
      } else if (index === 0) {
        const result = await call("ui", { action: "visual", reference_image: path.join(capture.output, frame.file),
          candidate_image: shot, score_script: script, score_layout: path.join(capture.output, theme.facts) });
        assert.equal(result.reference_sha256, frame.sha256);
        assert.equal(result.candidate_sha256, sha(png));
        t.diagnostic(`${label}: upstream first-frame score ${result.score}/100 (system bands ${result.ignored_top_px}/${result.ignored_bottom_px} px)`);
        if (windowRefs) {
          const reference = windowRefs[theme.scheme];
          const staged = path.join(capture.output, theme.window_reference.file);
          assert.equal(sha(fs.readFileSync(staged)), theme.window_reference.sha256);
          const windowResult = await call("ui", { action: "visual", reference_image: reference.file, candidate_image: shot, score_script: script });
          assert.equal(windowResult.reference_sha256, reference.sha256);
          assert.equal(windowResult.candidate_sha256, result.candidate_sha256);
          assert.equal(windowResult.aspect_mismatch, false);
          assert.deepEqual(windowResult.reference_size, windowResult.candidate_size);
          assert.deepEqual([windowResult.ignored_top_px, windowResult.ignored_bottom_px], [result.ignored_top_px, result.ignored_bottom_px]);
          t.diagnostic(`${label}: upstream window-reference score ${windowResult.score}/100`);
          if (windowResult.score < 80) issues.push("upstream window-reference score " + windowResult.score + " < 80");
          if (theme.window_reference.sha256 !== reference.sha256) {
            const pixels = differentPixels(reference.file, staged);
            t.diagnostic(`${label}: independent browser and exported reference differ at ${pixels} full-frame pixels`);
            assert.ok(pixels * 10000 <= screen.width * screen.height, "More than 0.01% of the full reference frame changed");
            const parity = await call("ui", { action: "visual", reference_image: reference.file, candidate_image: staged, score_script: script });
            assert.equal(parity.reference_sha256, reference.sha256);
            assert.equal(parity.candidate_sha256, theme.window_reference.sha256);
            assert.equal(parity.score, 100, "The two reference renderings must score 100/100");
            const exported = await call("ui", { action: "visual", reference_image: staged, candidate_image: shot, score_script: script });
            assert.equal(exported.reference_sha256, theme.window_reference.sha256);
            assert.equal(exported.candidate_sha256, result.candidate_sha256);
            t.diagnostic(`${label}: upstream exported-reference score ${exported.score}/100`);
            if (exported.score < 80) issues.push("upstream exported-reference score " + exported.score + " < 80");
          }
        } else if (result.score < 80) issues.push("upstream first-frame score " + result.score + " < 80");
      }
      if (issues.length) problems.push(label + ": " + issues.join(", "));
    }
  }
  assert.deepEqual(problems, [], "Visual acceptance");
});
