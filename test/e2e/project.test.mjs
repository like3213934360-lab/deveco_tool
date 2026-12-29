import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";
import { openPromise } from "yauzl";
import { test } from "node:test";
import { hashes, session, sha } from "../support/acceptance.mjs";
import { importFixture } from "../support/bundle.mjs";
import { waitJob as terminal } from "../support/mcp.mjs";
import { workspace } from "../support/workspace.mjs";

async function hapEntries(artifacts) {
  const hap = artifacts.find(({ path }) => path.endsWith(".hap"));
  assert.ok(hap, "The real SDK must build a HAP");
  const archive = await openPromise(hap.path, { lazyEntries: true });
  return Array.fromAsync(archive.eachEntry(), entry => entry.fileName);
}

test("Chrome isolates successive and concurrent designs and releases the process", { timeout: 45_000 }, async t => {
  const scratch = workspace("design-browser");
  t.after(scratch.remove);
  const { withDesignContext, closeAllSessions } = await importFixture(path.join(scratch.directory, "browser.mjs"), {
    stdin: { resolveDir: process.cwd(), contents: 'export { withDesignContext } from "./src/domains/design-browser.ts"; export { closeAllSessions } from "./src/core/sessions.ts";' },
  });
  t.after(closeAllSessions);
  const viewport = { width: 100, height: 100 };
  const use = (work, signal = new AbortController().signal) => withDesignContext(viewport, 1, signal, "session", work);
  const url = "https://design.invalid/source/";
  async function browserPid(browser) {
    const cdp = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
      const pid = processInfo.find(p => p.type === "browser")?.id;
      assert.ok(Number.isInteger(pid) && pid > 0);
      return pid;
    } finally { await cdp.detach(); }
  }
  async function inspect(context, label) {
    assert.deepEqual(await context.cookies(), []);
    await context.addCookies([{ name: "design", value: label, url }]);
    await context.route(url, route => route.fulfill({ contentType: "text/html", body: label }));
    const page = await context.newPage();
    await page.goto(url);
    assert.equal(await page.locator("body").innerText(), label);
    const previous = await page.evaluate(label => {
      const value = localStorage.getItem("design");
      localStorage.setItem("design", label);
      return value;
    }, label);
    assert.equal(previous, null);
    assert.equal((await context.cookies())[0].value, label);
    return context.browser();
  }
  const first = await use(context => inspect(context, "first"));
  const abort = new AbortController(), ready = Promise.withResolvers();
  const pending = use(async context => {
    const page = await context.newPage();
    ready.resolve(undefined);
    await page.waitForSelector("#never", { timeout: 0 });
  }, abort.signal);
  const cancellation = assert.rejects(pending, /cancel one design/);
  await ready.promise;
  const [second, third] = await Promise.all([
    use(async context => { abort.abort(new Error("cancel one design")); return inspect(context, "second"); }),
    use(context => inspect(context, "third")), cancellation,
  ]);
  assert.equal(second, first);
  assert.equal(third, first);
  assert.deepEqual(first.contexts(), []);

  // Terminate Chrome through its own control connection, outside the session pool.
  const disconnected = once(first, "disconnected", { signal: AbortSignal.timeout(5000) });
  const cdp = await first.newBrowserCDPSession();
  await Promise.all([disconnected, assert.rejects(cdp.send("Browser.crash"))]);
  const replacement = await use(async context => context.browser());
  assert.notEqual(replacement, first);
  const idlePid = await browserPid(replacement);
  await once(replacement, "disconnected", { signal: AbortSignal.timeout(10_000) });
  await closeAllSessions();
  assert.throws(() => process.kill(idlePid, 0), { code: "ESRCH" });
  const shutdown = await use(async context => context.browser());
  const shutdownPid = await browserPid(shutdown);
  await closeAllSessions();
  assert.equal(shutdown.isConnected(), false);
  assert.throws(() => process.kill(shutdownPid, 0), { code: "ESRCH" });
  const singlePid = await withDesignContext(viewport, 1, new AbortController().signal, "standalone",
    async context => browserPid(await inspect(context, "alone")));
  assert.throws(() => process.kill(singlePid, 0), { code: "ESRCH" });
});

async function readPreviewImage(raw, frame) {
  const result = await raw("job", { action: "read", artifact_id: frame.artifact_id });
  assert.equal(result.images.length, 1);
  assert.equal(result.images[0].bytes, frame.bytes);
  return result.content.find(item => item.type === "image").data;
}

async function decodePreviewFrames(t, captures) {
  // E2E_DIR may be outside the checkout. The decoder imports the project's browser dependencies.
  const scratch = workspace("preview-decoder");
  t.after(scratch.remove);
  // Decode independently of Previewer's header and verify the page state at each size.
  const { withDesignContext } = await importFixture(path.join(scratch.directory, "decode.mjs"), {
    entryPoints: [path.resolve("src/domains/design-browser.ts")],
  });
  return withDesignContext({ width: 100, height: 100 }, 1, t.signal, "standalone", async context => {
    const tab = await context.newPage();
    return tab.evaluate(async images => {
      const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
      const frames = [];
      for (const data of images) {
        const image = new Image();
        image.src = "data:image/jpeg;base64," + data;
        await image.decode();
        ctx.drawImage(image, 0, 0, 100, 100);
        const rgb = Array.from(ctx.getImageData(50, 50, 1, 1).data).slice(0, 3);
        const primary = rgb.findIndex((c, i) => c > 95 && rgb.every((v, j) => i === j || v < 40));
        frames.push([image.width, image.height, primary]);
      }
      return frames;
    }, captures);
  });
}

test("ArkUI preview compiles a fresh page, taps and resizes in one offline SDK session", async (t) => {
  const { call, raw, directory } = await session(t);
  const project = path.join(directory, "LocalPreview"), page = "pages/Index";
  await call("project", { action: "create", project, app_name: "Preview", bundle_name: "com.devecomcp.preview" });
  const source = path.join(project, "entry/src/main/ets/pages/Index.ets");
  const code = `@Entry
@Component
struct Index {
  @State touched: boolean = false
  build() {
    Column() {}
      .width('100%').height('100%')
      .backgroundColor(this.touched ? Color.Green : Color.Red)
      .onClick(() => { this.touched = true })
  }
}`;
  fs.writeFileSync(source, code);
  const input = { action: "preview", project, page, screenshots: "all", wait: 55000 };
  const resize = { op: "resize", width: 854, height: 480, dpi: 240 };
  const preview = await raw("project", { ...input, preview_steps: [{ op: "tap", x: 270, y: 540 }, resize] });
  assert.equal(preview.data.status, "succeeded", JSON.stringify(preview.data));
  assert.equal(preview.images.length, 1);
  const frames = preview.data.result.frames;
  assert.deepEqual(frames.map(x => x.op), ["initial", "tap", "resize"]);
  assert.equal(frames[1].jpeg_changed, true);
  assert.equal(fs.existsSync(path.join(project, "entry/build/default/outputs/default/entry-default-signed.hap")), false);
  const captures = [];
  for (const frame of frames) captures.push(await readPreviewImage(raw, frame));
  assert.equal(preview.content.find(item => item.type === "image").data, captures[2]);
  fs.writeFileSync(source, code.replace("Color.Red", "Color.Blue"));
  const next = await call("project", { ...input, wait: 0 });
  const updated = await raw("job", { action: "wait", job_id: next.job_id, wait: 55000 });
  assert.equal(updated.data.status, "succeeded", JSON.stringify(updated.data));
  captures.push(updated.content.find(item => item.type === "image").data);
  const decoded = await decodePreviewFrames(t, captures);
  assert.deepEqual(decoded, [[540, 1080, 0], [540, 1080, 1], [854, 480, 1], [540, 1080, 2]]);
  // A page exception must not become a successful render or leak the app's message.
  const sample = "privatePreviewException";
  fs.writeFileSync(source, code.replace("  build()", `  aboutToAppear(): void { throw new Error('${sample}') }\n  build()`));
  const renderError = await raw("project", input);
  assert.equal(renderError.data.status, "failed");
  assert.ok(["PREVIEW_FAILED", "PREVIEW_TIMEOUT"].includes(renderError.data.error?.code));
  assert.ok(renderError.data.error.details?.phase);
  assert.equal(renderError.images.length, 0);
  assert.ok(!JSON.stringify(renderError.data).includes(sample));
  // List can still be creating rows when JPEG updates stop. The first inspection must see the settled list.
  fs.writeFileSync(source, `@Entry
@Component
struct Index {
  rows: number[] = Array.from<number, number>({ length: 60 }, (_: number, i: number) => i)
  build() {
    List() {
      ForEach(this.rows, (i: number) => {
        ListItem() { Text('Row ' + i).height(48) }
      }, (i: number) => i.toString())
    }.height(360).width('90%')
  }
}`);
  const list = await call("project", input);
  assert.equal(list.status, "succeeded", JSON.stringify(list));
  assert.ok(list.result.frames[0].layout.checked >= 7);
  assert.equal(list.result.frames[0].layout.anomaly, false);
  fs.writeFileSync(path.join(project, "entry/src/main/ets/pages/Unused.ets"), code);
  const missing = await raw("project", { ...input, page: "pages/Unused" });
  assert.equal(missing.data.error.code, "INVALID_INPUT");
  assert.match(missing.data.error.message, /not registered/);
  assert.equal(missing.images.length, 0);
  fs.writeFileSync(source, code + "\nlet invalid: number = 'broken';\n");
  const failed = await raw("project", input);
  assert.equal(failed.data.error.code, "BUILD_FAILED");
  assert.equal(failed.images.length, 0, "A failed compile must never show an earlier frame");
});


test("reviewed ArkUI page and media import build into a HAP", async (t) => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, "App");
  await call("project", { action: "create", project, app_name: "Page import", bundle_name: "com.devecomcp.pageimport" });
  const main = path.join(project, "entry/src/main"), page = path.join(main, "ets/pages/ImportedPage.ets"),
    media = path.join(main, "resources/base/media/imported_image.svg"), profile = path.join(main, "resources/base/profile/main_pages.json");
  const plan = path.join(directory, "import.json"), source = path.join(directory, "Export.ets"), designImage = path.join(directory, "Export.svg");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>';
  const content = `@Entry\n@Component\nstruct ImportedPage {\n  build() {\n    Column() {\n      Text('Imported design')\n      Image($r('app.media.imported_image')).width(32).height(32)\n    }\n  }\n}\n`;
  fs.writeFileSync(source, content);
  fs.writeFileSync(designImage, svg);
  const spec = { module: "entry", page: { name: "ImportedPage", source: "Export.ets" }, media: [{ source: "Export.svg", name: "imported_image.svg" }] };
  const writePlan = (edits) => fs.writeFileSync(plan, JSON.stringify(edits));
  writePlan(spec);
  const args = { action: "import_page", project, plan };
  const originalProfile = fs.readFileSync(profile, "utf8");
  writePlan({ ...spec, page: { ...spec.page, source: "../Outside.ets" } });
  assert.equal((await raw("project", args)).data.error.code, "INVALID_INPUT");
  writePlan(spec);
  const preview = await call("project", args);
  assert.equal(preview.applied, false);
  assert.equal(preview.route, "pages/ImportedPage");
  assert.equal(fs.existsSync(page), false);
  assert.equal(fs.existsSync(media), false);
  assert.equal(fs.readFileSync(profile, "utf8"), originalProfile);
  const evidence = await call("job", { action: "read", artifact_id: preview.review_artifact });
  assert.match(evidence.content, /Text\('Imported design'\)/);
  fs.writeFileSync(source, content.replace("Imported design", "Stale input"));
  const apply = (review_sha256) => call("project", { ...args, review_sha256 });
  const stale = await raw("project", { ...args, review_sha256: preview.review_sha256 });
  assert.equal(stale.data.error.code, "CONFLICT");
  assert.ok(!fs.existsSync(page) && !fs.existsSync(media));
  fs.writeFileSync(source, content);
  assert.equal((await apply(preview.review_sha256)).applied, true);
  assert.equal(fs.readFileSync(page, "utf8"), content);
  assert.equal(fs.readFileSync(media, "utf8"), svg);
  const registered = fs.readFileSync(profile, "utf8");
  assert.equal(registered.replace(', "pages/ImportedPage"', ''), originalProfile);
  assert.deepEqual(JSON.parse(registered).src, ["pages/Index", "pages/ImportedPage"]);
  assert.equal((await raw("project", args)).data.error.code, "CONFLICT");

  const revised = content.replace("Imported design", "Revised design"), revisedSvg = svg.replace("red", "blue");
  fs.writeFileSync(source, revised);
  fs.writeFileSync(designImage, revisedSvg);
  writePlan({ ...spec, page: { name: spec.page.name, replace_sha256: sha(content) }, media: [{ ...spec.media[0], replace_sha256: sha(svg) }] });
  const mediaRevision = await call("project", args);
  fs.appendFileSync(media, "\n");
  assert.equal((await raw("project", { ...args, review_sha256: mediaRevision.review_sha256 })).data.error.code, "CONFLICT");
  assert.equal(fs.readFileSync(page, "utf8"), content);
  fs.writeFileSync(media, svg);
  assert.equal((await apply(mediaRevision.review_sha256)).applied, true);
  assert.equal(fs.readFileSync(page, "utf8"), content);
  assert.equal(fs.readFileSync(media, "utf8"), revisedSvg);
  writePlan({ module: "entry", page: { ...spec.page, replace_sha256: sha(content) } });
  const pageRevision = await call("project", args);
  assert.equal((await apply(pageRevision.review_sha256)).applied, true);
  assert.equal(fs.readFileSync(page, "utf8"), revised);
  assert.equal(fs.readFileSync(media, "utf8"), revisedSvg);
  assert.equal(fs.readFileSync(profile, "utf8"), registered);

  const { result } = await job("project", { action: "build", project, wait: 0 });
  const contained = await hapEntries(result.artifacts);
  assert.ok(contained.some((file) => file.endsWith("/imported_image.svg")), JSON.stringify(contained));
});


test("design exports compile through reviewed ArkUI import", async (t) => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, "DesignApp");
  await call("project", { action: "create", project, app_name: "Design converter", bundle_name: "com.devecomcp.designexport" });
  const materials = path.join(directory, "inputs");
  fs.mkdirSync(materials);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8AgcCGAQaL16////wEkaAa/7EzgdgAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(path.join(materials, "badge.png"), image);
  const plan = path.join(materials, "design.json");
  const routeFile = path.join(project, "entry/src/main/resources/base/profile/main_pages.json");
  const pages = () => JSON.parse(fs.readFileSync(routeFile, "utf8")).src;
  const exportArgs = (page, source, more = {}) => {
    fs.writeFileSync(plan, JSON.stringify({ module: "entry", page, source, ...more }));
    return { action: "export_page", project, plan, output: path.join(directory, page), wait: 0 };
  };
  const stageAndImport = async (args, expected) => {
    const before = pages();
    const { output, ...inspectArgs } = args;
    const inspected = (await job("project", inspectArgs)).result;
    assert.equal(inspected.inspected, true);
    assert.equal(inspected.semantic_reviewed, false);
    assert.equal(fs.existsSync(output), false);
    const { result } = await job("project", args);
    assert.deepEqual(inspected.image_ids, result.image_ids);
    assert.equal(inspected.sha256, result.sha256);
    assert.equal(result.producer, "provided");
    const code = fs.readFileSync(result.page, "utf8");
    assert.match(code, expected);
    assert.equal(sha(code), result.sha256);
    assert.deepEqual(pages(), before);
    const input = { action: "import_page", project, plan: result.plan };
    const preview = await call("project", input);
    assert.equal(preview.applied, false);
    assert.equal((await call("project", { ...input, review_sha256: preview.review_sha256 })).applied, true);
    return result;
  };
  const reference = { reference: "badge.png", reference_scale: 2, component_reference: "badge.png" };
  const html = { format: "html", file: "mockup.html", viewport: { width: 319, height: 101 }, scale: 3.5, fullscreen: true, system_bars: { status: "osBar" } };
  fs.writeFileSync(path.join(materials, "card.css"), `
    :root { --brand: #123456; } body { margin:0; color:var(--brand); background:#f1f2f3; }
    @media (max-width:350px) { main { display:grid; grid-template-columns:1fr 2fr; } }
    @media (prefers-color-scheme:dark) { :root { --brand: #abcdef; background:#101214; } }
    p { margin:0; padding:2px; } main > p:first-child { margin-top:4px; padding-left:6px; }
    p::after { content:"!"; } .row {display:flex;flex-wrap:wrap} .tile { border-radius:8px 4px; box-shadow:0 2px 6px #1234; }
    section { background:linear-gradient(90deg,white,silver); } .hidden {display:none}
    #price { line-height:32px; } .wrap { width:6ch; font:16px monospace; }
  `);
  const design = `\uFEFF<!doctype html><link rel="stylesheet" href="card.css"><main><p>任务 <strong>清单</strong></p>
    <img alt="未读" src="badge.png" width="24" height="24"></main>
    <section class="row"><input type="search" placeholder="Find"><input type="checkbox" checked role="switch" aria-checked="true"><button>Go</button>
    <textarea placeholder="Notes"></textarea><hr><progress value="40" max="100"></progress></section>
    <input type="range" min="2" max="12" step="2" value="8" style="width:130px;height:24px">
    <div id="osBar" style="position:fixed;top:0;height:3px;width:100%"></div><strong id="numericWeight" style="font-weight:650">49.7</strong><div id="gapProof" style="display:flex;gap:9px;padding:2px"><i style="width:10px;height:10px"></i>Queue label<i style="width:10px;height:10px"></i></div>
    <div style="display:flex;flex-direction:column"><span id="offsetProof" style="margin-top:11px">Margin</span></div>
    <div id="price"><span style="color:var(--brand)">Total <strong style="font-size:22px;color:rgb(195,30,50)"> 98</strong></span> <em>GB</em><br><span style="text-transform:uppercase">ready</span></div>
    <div style="user-select:none"><b>Quota</b> <em>used</em></div>
    <div>Send to <span id="accessibleLabel">Address</span></div>
    <div><span id="singleUnit" style="display:inline-block;font:650 14px/20px system-ui;letter-spacing:0.25px">3h 42m</span></div>
    <div id="softWrap" class="wrap">ONE   <b>TWO</b> THREE</div>
    <div id="preserveWrap" class="wrap" style="white-space:pre-wrap">ONE   TWO THREE</div>
    <div class="tile" style="height:130px"></div><p class="hidden">Hidden</p>
    <svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M0 0h10v10H0z"/></svg>
    <img hidden src="data:image/PNG;base64,${image.toString("base64")}">`;
  fs.writeFileSync(path.join(materials, html.file), design);
  const captureArgs = exportArgs("HtmlPage", html, { component_reference: "badge.png" });
  const { result: capture } = await job("project", captureArgs);
  assert.equal(capture.producer, "chromium");
  assert.equal(capture.source_sha256, sha(design));
  assert.equal(capture.plan, undefined);
  const candidate = fs.readFileSync(capture.candidate_page, "utf8");
  const unit = candidate.split('Text("3h 42m")')[1].split('.id("singleUnit")')[0];
  assert.match(unit, /\.fontWeight\(650, \{ enableVariableFontWeight: true \}\)/);
  assert.match(unit, /\.letterSpacing\(0\.25\)\.minFontSize\(12\.6\)\.maxFontSize\(14\)/);
  assert.doesNotMatch(unit, /this\.tracking/);
  assert.deepEqual(capture.skeleton.viewport, html.viewport);
  assert.match(candidate, /@ComponentV2/);
  assert.match(candidate, /@Env\(SystemProperties.WINDOW_AVOID_AREA\)/);
  assert.match(candidate, /fontWeight\(650, \{ enableVariableFontWeight: true \}\)/);
  assert.doesNotMatch(candidate, /\.id\("osBar"\)/);
  assert.ok(capture.window_setup.before_load_content.includes("await mainWindow.setWindowLayoutFullScreen(true);"));
  assert.match(candidate, /\.width\('100%'\)\.height\('100%'\)\s*\.backgroundColor\(this.dark \? "#ff101214" : "#fff1f2f3"\)/);
  assert.ok(capture.skeleton.review.some(item => item.reason.includes("pseudo-element")));
  assert.ok(capture.skeleton.review.some(item => item.reason.includes("native control")));
  assert.ok(candidate.includes("Toggle({ type: ToggleType.Switch, isOn: true })"));
  assert.ok(candidate.includes('TextInput({ text: "", placeholder: "Find" })'));
  assert.ok(candidate.includes("Slider({ min: 2, max: 12, value: 8, step: 2 })"));
  assert.match(candidate, /Scroll\(\)/);
  assert.match(candidate, /Span\("任务 "\)\s+Span\("清单"\)\.fontWeight\(700\)/);
  for (const scheme of ["light", "dark"]) {
    const part = candidate.split(scheme + "Layout() {")[1].split("@Builder")[0];
    const receipt = part.split('.id("price")')[0].split("Text() {").at(-1);
    assert.deepEqual([...receipt.matchAll(/Span\((".*?")\)/g)].map(match => JSON.parse(match[1])), ["Total ", "98", " ", "GB", "\n", "READY"]);
    assert.match(receipt, /Span\("98"\)\.fontSize\(22\)\.fontWeight\(700\)\.fontColor\("#ffc31e32"\)/);
    assert.match(receipt, /Span\("GB"\)\.fontStyle\(FontStyle.Italic\)/);
    assert.match(receipt, /\.lineHeight\(32\)\.halfLeading\(true\)/);
  }
  assert.match(candidate, /Span\("Quota"\)\.fontWeight\(700\)\s+Span\(" "\)\s+Span\("used"\)\.fontStyle\(FontStyle.Italic\)/);
  assert.ok(candidate.includes('Text("Send to")'));
  assert.ok(candidate.includes('.id("accessibleLabel")'));
  assert.ok(candidate.includes("Row({ space: 9 })"));
  assert.ok(candidate.includes('Text("Queue label")'));
  assert.match(candidate, /wordBreak\(WordBreak.BREAK_ALL\)/);
  assert.match(candidate, /\.id\("offsetProof"\)[^\n]*\.margin\(\{ left: 0, top: 11 \}\)/);
  assert.doesNotMatch(candidate, /Text\("Hidden"\)/);
  assert.equal(fs.existsSync(path.join(capture.output, "import.json")), false);
  assert.deepEqual(fs.readFileSync(capture.component_reference_image), image);
  const bitmap = capture.image_ids["badge.png"];
  assert.equal(capture.image_ids["data_" + sha(image).slice(0, 20)], bitmap);
  const vectors = [];
  for (const theme of capture.layout) {
    const facts = JSON.parse(fs.readFileSync(path.join(capture.output, theme.facts)));
    assert.equal(facts.source_sha256, sha(design));
    assert.deepEqual(facts.systemUi, [{ index: facts.nodes.find(n => n.id === "osBar").index, kind: "status", height: 3 }]);
    assert.equal(facts.scheme, theme.scheme);
    assert.ok(facts.frames.length >= 2);
    for (const frame of facts.frames) {
      const png = fs.readFileSync(path.join(capture.output, frame.file));
      assert.equal(sha(png), frame.sha256);
      assert.equal(png.readUInt32BE(16), 1117);
      assert.equal(png.readUInt32BE(20), 354);
    }
    const node = tag => facts.nodes.find(n => n.tag === tag);
    const wrapped = facts.nodes.find(n => n.id === "softWrap").wrappedLines;
    assert.deepEqual(wrapped.map(line => line.fragments.map(run => run.text).join("")), ["ONE", "TWO", "THREE"]);
    assert.deepEqual(wrapped.map(line => line.separator), ["", " ", " "]);
    assert.ok(wrapped[1].y > wrapped[0].y && wrapped[2].y > wrapped[1].y);
    assert.equal(facts.nodes.find(n => n.id === "preserveWrap").wrappedLines, undefined);
    assert.match(candidate, /Span\("TWO"\)\.fontWeight\(700\)\.letterSpacing\(this.tracking/);
    const softParagraph = candidate.split('.id("softWrap")')[0].split("Text() {").at(-1);
    assert.deepEqual([...softParagraph.matchAll(/Span\((".*?")\)/g)].map(match => JSON.parse(match[1])).join(""), "ONE TWO THREE");
    assert.ok(candidate.includes('.accessibilityText("ONE TWO THREE")'));
    assert.equal(node("main").style.display, "grid");
    assert.equal(node("img").image, bitmap);
    assert.equal(facts.resource_sha256["badge.png"], sha(image));
    assert.ok(fs.existsSync(path.join(capture.output, facts.overview)));
    assert.equal(node("p").style.color, theme.scheme === "dark" ? "rgb(171, 205, 239)" : "rgb(18, 52, 86)");
    assert.equal(node("p").rect.y, 4);
    assert.equal(node("p").style["padding-left"], "6px");
    assert.equal(node("p").after.content, '"!"');
    assert.equal(node("strong").text, "清单");
    assert.ok(node("strong").rendered_fonts.some(f => f.familyName && f.postScriptName && f.glyphCount > 0));
    assert.equal(node("section").style["flex-wrap"], "wrap");
    assert.match(node("section").style["background-image"], /linear-gradient/);
    assert.equal(node("input").attributes.placeholder, "Find");
    assert.ok(facts.nodes.some(n => n.attributes.type === "checkbox" && n.attributes.checked === "" && n.attributes["aria-checked"] === "true"));
    assert.equal(node("progress").attributes.value, "40");
    assert.equal(node("textarea").attributes.placeholder, "Notes");
    assert.equal(node("button").text, "Go");
    assert.ok(node("hr"));
    assert.equal(facts.nodes.find(n => n.text === "Hidden").rect.width, 0);
    assert.match(facts.nodes.find(n => n.attributes.class === "tile").style["box-shadow"], /6px/);
    vectors.push(node("svg").image);
  }
  assert.notEqual(vectors[0], vectors[1]);
  const { output, ...inspectArgs } = exportArgs("HtmlPage", html, { section:"assets" });
  const selected = (await job("project", inspectArgs)).result;
  assert.deepEqual(selected.report.media, capture.media);
  const staged = JSON.parse(fs.readFileSync(capture.arkts_plan));
  assert.deepEqual(Object.keys(staged.assets).sort(), [bitmap, ...vectors].map(n => path.parse(n).name).sort());
  assert.ok(candidate.includes("app.media." + path.parse(bitmap).name));
  for (const vector of vectors) assert.ok(candidate.includes("app.media." + path.parse(vector).name));
  const htmlPage = await stageAndImport({ ...captureArgs, plan:capture.arkts_plan, output:path.join(directory, "staged-html") }, /Span\("清单"\)/);
  assert.equal(sha(candidate), htmlPage.sha256);
  assert.ok(pages().includes("pages/HtmlPage"));
  assert.equal(htmlPage.reference_scale, 3.5);
  assert.equal(sha(fs.readFileSync(htmlPage.reference_image)), capture.layout[0].frames[0].sha256);

  fs.writeFileSync(path.join(materials, "host.ets"), `@Entry
@Component
struct HostPage {
  build() {
    Column() {
      Text('Reviewed host conversion')
      Image($r('app.media.host_badge')).width(24).height(24)
    }
  }
}`);
  const host = await stageAndImport(exportArgs("HostPage", { format:"arkts", file:"host.ets" },
    { ...reference, assets:{ host_badge:"badge.png" } }), /Reviewed host conversion/);
  assert.deepEqual(host.image_ids, { host_badge: "host_badge.png" });
  assert.deepEqual(fs.readFileSync(host.reference_image), image);
  const hostPage = path.join(project, "entry/src/main/ets/pages/HostPage.ets");
  const oldPage = fs.readFileSync(hostPage, "utf8");
  const revision = `import { HdsNavigation, ScrollEffectType, hdsMaterial } from '@kit.UIDesignKit';

@Entry
@Component
struct HostPage {
  private scroller: Scroller = new Scroller();

  build() {
    HdsNavigation() {
      Scroll(this.scroller) {
        Column() {
          Text('Reviewed host conversion')
          Image($r('app.media.host_badge')).width(24).height(24)
        }
      }
    }.titleBar({
      content: { title: { mainTitle: 'Design review' } },
      style: {
        scrollEffectOpts: { scrollEffectType: ScrollEffectType.IMMERSIVE_GRADIENT_BLUR },
        systemMaterialEffect: {
          materialType: hdsMaterial.MaterialType.IMMERSIVE,
          materialLevel: hdsMaterial.MaterialLevel.ADAPTIVE
        }
      }
    }).bindToScrollable([this.scroller])
  }
}`;
  fs.writeFileSync(path.join(materials, "revision.ets"), revision);
  const designPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAAAAAByaaZbAAAAIElEQVR4nGP4QCJgGNUwqmFUw6iGUQ2jGkY1jGoYWRoAzqxweXxe0nkAAAAASUVORK5CYII=", "base64");
  const changedPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAAAAAByaaZbAAAAKElEQVR4nGP4QCJgGNUwqmFQaBBAAqMaRjVQooEYMKphVMOohhGuAQBq8vJqwO6rCgAAAABJRU5ErkJggg==", "base64");
  fs.writeFileSync(path.join(materials, "reference.png"), designPng);
  const revisionArgs = exportArgs("HostPage", { format: "arkts", file: "revision.ets" }, { reference: "reference.png", replace_sha256: sha(oldPage) });
  const { result: stagedRevision } = await job("project", { ...revisionArgs, output: path.join(directory, "host-revision") });
  const importRevision = { action: "import_page", project, plan: stagedRevision.plan };
  const originalRoutes = pages();
  const previewRevision = await call("project", importRevision);
  assert.equal(previewRevision.applied, false);
  assert.equal(fs.readFileSync(hostPage, "utf8"), oldPage);
  assert.equal((await call("project", { ...importRevision, review_sha256: previewRevision.review_sha256 })).applied, true);
  assert.deepEqual(pages(), originalRoutes);
  assert.equal(fs.readFileSync(hostPage, "utf8"), revision);

  const visual = { action: "visual", reference_image: stagedRevision.reference_image, candidate_image: path.join(directory, "candidate.png") };
  fs.writeFileSync(visual.candidate_image, changedPng);
  const firstRound = await call("ui", visual);
  assert.equal(firstRound.same, false);
  assert.equal(firstRound.reference_sha256, sha(designPng));
  assert.equal(firstRound.candidate_sha256, sha(changedPng));
  assert.deepEqual(firstRound.regions, [{ x: 12, y: 14, w: 12, h: 12 }]);
  assert.ok(firstRound.diff_artifact);
  assert.equal((await raw("ui", { ...visual, target: "no-device" })).data.error.code, "INVALID_INPUT");
  fs.writeFileSync(visual.candidate_image, designPng);
  const verifyPlan = path.join(directory, "final-visual.json");
  fs.writeFileSync(verifyPlan, JSON.stringify({ schema: 1, checks: [{ id: "design", type: "visual",
    options: { reference_image: visual.reference_image, candidate_image: visual.candidate_image } }] }));
  const verification = await job("project", { action: "verify", project, plan: verifyPlan, output: path.join(directory, "visual-review"), wait: 0 });
  assert.equal(verification.result.verdict, "passed");
  assert.equal(sha(fs.readFileSync(visual.reference_image)), firstRound.reference_sha256);

  const assertRejected = async (input, expected) => {
    const rejected = await terminal(call, await call("project", input));
    assert.equal(rejected.error.code, expected, JSON.stringify(rejected));
    assert.equal(fs.existsSync(input.output), false);
  };
  // The light theme validates the original bytes. The dark theme declares the same bytes as the other format.
  for (const [bytes, ext, other] of [[image, "png", "svg"], [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'), "svg", "png"]]) {
    fs.writeFileSync(path.join(materials, "light." + ext), bytes);
    fs.writeFileSync(path.join(materials, "dark." + other), bytes);
    fs.writeFileSync(path.join(materials, "alias.html"), `<style>body{background-image:url(light.${ext})}
      @media(prefers-color-scheme:dark){body{background-image:url(dark.${other})}}</style><body>Asset</body>`);
    await assertRejected(exportArgs("WrongMediaFormat", { format: "html", file: "alias.html", viewport: html.viewport }), "INVALID_INPUT");
  }
  fs.writeFileSync(path.join(materials, "dynamic.html"), "<section><script>fetch('/anything')</script></section>");
  await assertRejected(exportArgs("DynamicPage", { ...html, file: "dynamic.html" }), "CAPABILITY_UNAVAILABLE");
  await assertRejected(exportArgs("ContentIsNotSystemUI", { ...html, system_bars: { status: "numericWeight" } }), "EVIDENCE_MISSING");
  await assertRejected(exportArgs("MissingSystemUI", { ...html, system_bars: { gesture: "absent" } }), "EVIDENCE_MISSING");
  const clipped = { format: "html", file: "overflow.html", viewport: { width: 320, height: 480 } };
  fs.writeFileSync(path.join(materials, clipped.file), '<div class="panel" style="height:90px;overflow:hidden"><div style="height:160px">Last line</div></div>');
  const plain = (await job("project", exportArgs("ClippedPage", clipped))).result;
  assert.ok(plain.skeleton.review.some(item => item.reason.includes("70 CSS px")));
  assert.doesNotMatch(fs.readFileSync(plain.candidate_page, "utf8"), /Scroll\(\)/);
  const adjusted = (await job("project", exportArgs("ScrollablePage", { ...clipped, scroll: ".panel" }))).result;
  assert.deepEqual(adjusted.layout.map(t => t.native_scroll.delta), [70, 70]);
  assert.deepEqual(adjusted.layout.map(t => t.frames[0].sha256), plain.layout.map(t => t.frames[0].sha256));
  assert.match(fs.readFileSync(adjusted.candidate_page, "utf8"), /Scroll\(\)[\s\S]*this\.contentHeight/);
  const window = { width_px: 840, height_px: 1872, top_px: 87, bottom_px: 30 };
  const framed = (await job("project", exportArgs("WindowPage", { ...clipped, window }))).result;
  for (const [i, theme] of framed.layout.entries()) {
    assert.equal(theme.frames[0].sha256, plain.layout[i].frames[0].sha256);
    const png = fs.readFileSync(path.join(framed.output, theme.window_reference.file));
    assert.equal(theme.window_reference.sha256, sha(png));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [840, 1872]);
  }
  const band = { format: "html", file: "window-bar.html", viewport: { width: 320, height: 480 },
    scale: 3, fullscreen: true, window, system_bars: { status: ".status" } };
  const body = '<style>body{margin:0;background:#345678}.status{height:26px;background:red}main{height:30px;background:green}</style>';
  fs.writeFileSync(path.join(materials, band.file), body + '<div class="status">09:24</div><main></main>');
  fs.writeFileSync(path.join(materials, "window-content.html"), body + '<main></main>');
  const full = (await job("project", exportArgs("FullFrame", band))).result;
  const content = (await job("project", exportArgs("ContentFrame", { ...band, file: "window-content.html", system_bars: undefined }))).result;
  assert.equal(full.window_mode, "fullscreen");
  assert.equal(framed.window_mode, "host_insets");
  for (const [i, theme] of full.layout.entries()) {
    assert.deepEqual(theme.window_reference.excluded_system_bars, ["status"]);
    assert.equal(theme.window_reference.canvas, "rgb(52, 86, 120)");
    assert.equal(framed.layout[i].window_reference.canvas, "Canvas");
    assert.notEqual(theme.frames[0].sha256, content.layout[i].frames[0].sha256);
    assert.equal(theme.window_reference.sha256, content.layout[i].window_reference.sha256);
  }
  // The final content row must be painted, including below the host Chrome window.
  const tall = { ...band, window: { ...window, height_px: 3090 }, file: "tall.html" };
  const tallBody = body + '<div class="status"></div><main></main>';
  fs.writeFileSync(path.join(materials, tall.file), tallBody);
  const without = (await job("project", exportArgs("TallFrame", tall))).result;
  fs.writeFileSync(path.join(materials, tall.file), tallBody + '<div style="position:fixed;bottom:0;height:6px;width:100%;background:blue"></div>');
  const withFooter = (await job("project", exportArgs("TallFooter", tall))).result;
  for (const [i, theme] of withFooter.layout.entries())
    assert.notEqual(theme.window_reference.sha256, without.layout[i].window_reference.sha256, "Missing bottom stripe");
  fs.writeFileSync(path.join(materials, "window-shifted.html"), body +
    '<style>@media(max-width:300px){.status{margin-top:50px}}</style><div class="status"></div><main></main>');
  await assertRejected(exportArgs("ShiftedBar", { ...band, file: "window-shifted.html" }), "EVIDENCE_MISSING");
  for (const invalid of [{ ...window, bottom_px: 1872 }, { ...window, width_px: 4096 }])
    await assertRejected(exportArgs("InvalidWindow", { ...clipped, window: invalid }), "INVALID_INPUT");
  await assertRejected(exportArgs("NoSuchScrollBox", { ...clipped, scroll: "#absent" }), "INVALID_INPUT");
  await assertRejected(exportArgs("MissingViewport", { format: "html", file: html.file }), "INVALID_INPUT");
  fs.writeFileSync(path.join(materials, "external-css.html"), '<link rel="stylesheet" href="https://example.org/app.css"><p>Hi</p>');
  await assertRejected(exportArgs("ExternalCssPage", { ...html, file: "external-css.html" }), "CAPABILITY_UNAVAILABLE");
  assert.equal((await raw("ui", { action: "visual", reference_image: visual.reference_image, candidate_image: visual.reference_image,
    score_script: path.join(materials, "dynamic.html") })).data.error.code, "CAPABILITY_UNAVAILABLE");
  await assertRejected(exportArgs("RetiredFigma", { format: "figma", file: "mockup.html" }), "INVALID_INPUT");
  await assertRejected(exportArgs("RetiredJsx", { format: "jsx", file: "mockup.html" }), "INVALID_INPUT");
  fs.writeFileSync(path.join(materials, "escape.html"), '<img src="../outside.png">');
  await assertRejected(exportArgs("EscapedAsset", { ...html, file: "escape.html" }), "INVALID_INPUT");
  fs.writeFileSync(path.join(materials, "external-svg.html"), '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.org/resource.png"/></svg>');
  await assertRejected(exportArgs("ExternalAsset", { ...html, file: "external-svg.html" }), "CAPABILITY_UNAVAILABLE");
  const { result } = await job("project", { action: "build", project, wait: 0 });
  const contained = await hapEntries(result.artifacts);
  const resources = contained.filter(file => /\.(?:png|svg)$/.test(file)).map(file => path.basename(file));
  assert.equal(resources.filter((file) => file === bitmap).length, 1);
  for (const vector of vectors) assert.equal(resources.filter(file => file === vector).length, 1);
  assert.ok(resources.includes("host_badge.png"));
});

test("native C++ template builds a HAP with its NAPI library", async (t) => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, "Native"), bundle_name = "com.devecomcp.nativeprobe";
  assert.deepEqual(await call("project", { action: "templates" }), { templates: ["empty-ability", "native-cpp"], default: "empty-ability" });
  const create = { action: "create", project, app_name: "Native probe", bundle_name, template: "native-cpp" };
  assert.equal((await call("project", create)).template, "native-cpp");
  const source = path.join(project, "entry/src/main/cpp/napi_init.cpp"), original = fs.readFileSync(source);
  const conflict = await raw("project", { ...create, merge: true });
  assert.equal(conflict.data.error.code, "CONFLICT");
  assert.deepEqual(fs.readFileSync(source), original);
  const { result } = await job("project", { action: "build", project, debug_line: true, preflight: false, wait: 0 });
  const contained = await hapEntries(result.artifacts);
  for (const abi of ["arm64-v8a", "x86_64"]) assert.ok(contained.includes(`libs/${abi}/libentry.so`), JSON.stringify(contained));
  await t.test("symbolicate an SDK-generated ELF with a matching Build ID", async () => {
    const { checks } = await call("doctor", { remote: false });
    const root = checks.find(({ name }) => name === "toolchain").detail.root;
    const sdkRoot = fs.existsSync(path.join(root, "Contents/sdk")) ? path.join(root, "Contents/sdk") : path.join(root, "sdk");
    const llvm = (name, args) => execFileSync(path.join(sdkRoot, "default/openharmony/native/llvm/bin", process.platform === "win32" ? name + ".exe" : name), args, { encoding: "utf8" });
    const file = path.join(project, "entry/build/default/intermediates/cmake/default/obj/arm64-v8a/libentry.so");
    const build_id = /^\s*Build ID:\s*([a-f0-9]+)$/mi.exec(llvm("llvm-readelf", ["--notes", file]))?.[1];
    const pc = /^([a-f0-9]+)\s+t\s+\S+3AddE\S+$/m.exec(llvm("llvm-nm", ["--defined-only", file]))?.[1];
    assert.ok(build_id && pc, "Expected Build ID and source function in the unstripped ARM64 library");
    const symbolized = await call("diagnose", { action: "symbolize", file, build_id, pc: [pc, "fffffffffffffff0"] });
    assert.equal(symbolized.frames[0].status, "source");
    assert.ok(symbolized.frames[0].symbols.some((s) => s.file.endsWith("napi_init.cpp") && /::Add\(/.test(s.function) && s.line > 0));
    assert.equal(symbolized.frames[1].status, "unresolved");
    const wrong = await raw("diagnose", { action: "symbolize", file, build_id: "00".repeat(build_id.length / 2), pc: [pc] });
    assert.equal(wrong.data.error.code, "CONFLICT");
  });
  const files = ["entry/src/main/ets/pages/Index.ets", "entry/src/main/cpp/napi_init.cpp"];
  const clean = await call("code", { action: "check", project, files });
  assert.equal(clean.errors, 0, JSON.stringify(clean));
  assert.equal(clean.arkts.errors, 0);
  assert.equal(clean.c_cpp.errors, 0);
  const arkts = path.join(project, files[0]);
  const originalArkts = fs.readFileSync(arkts, "utf8");
  try {
    fs.appendFileSync(arkts, "\nlet brokenNativeFixture: any = 1;\n");
    fs.appendFileSync(source, "\nstatic int broken_native_fixture = unknown_native_value;\n");
    const broken = await call("code", { action: "check", project, files });
    assert.ok(broken.arkts.issues.some((item) => item.file.replaceAll("\\", "/").endsWith(files[0])));
    assert.ok(broken.c_cpp.diagnostics.some((item) => item.file.replaceAll("\\", "/").endsWith(files[1]) && item.message.includes("unknown_native_value")));
    assert.ok(broken.arkts.errors > 0 && broken.c_cpp.errors > 0);
    assert.equal(broken.errors, broken.arkts.errors + broken.c_cpp.errors);
  } finally {
    fs.writeFileSync(arkts, originalArkts);
    fs.writeFileSync(source, original);
  }
  await t.test("re-sync ArkTS and clangd without disconnecting the MCP client", async () => {
    const { result: synced } = await job("code", { action: "lsp_restart", project, resync: true, wait: 0 });
    assert.equal(synced.synced, true);
    assert.deepEqual(synced.ready, ["arkts", "cpp"]);
    assert.ok(synced.native.entries > 0);
    const symbols = await call("code", { action: "lsp", op: "symbols", project, file: files[0] });
    assert.ok(JSON.stringify(symbols).includes("Index"));
    const check = await call("code", { action: "check", project, files: [files[1]] });
    assert.equal(check.errors, 0);
  });
});

test("a declared external HAR builds into the project's HAP", async (t) => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, "App"), external = path.join(directory, "ExternalHar");
  await call("project", { action: "create", project, app_name: "External module", bundle_name: "com.devecomcp.externalprobe" });
  fs.mkdirSync(path.join(external, "src/main"), { recursive: true });
  fs.writeFileSync(path.join(external, "src/main/module.json5"), JSON.stringify({ module: { name: "sharedbits", type: "har", deviceTypes: ["phone"] } }));
  fs.writeFileSync(path.join(external, "build-profile.json5"), "{ apiType: 'stageMode', targets: [{ name: 'default' }] }");
  fs.writeFileSync(path.join(external, "hvigorfile.ts"), "import { harTasks } from '@ohos/hvigor-ohos-plugin';\nexport default { system: harTasks, plugins: [] };\n");
  fs.writeFileSync(path.join(external, "oh-package.json5"), "{ name: 'sharedbits', version: '1.0.0', main: 'Index.ets', dependencies: {} }");
  fs.writeFileSync(path.join(external, "Index.ets"), "export function label(): string { return 'External HAR'; }\n");
  const entryPackage = path.join(project, "entry/oh-package.json5");
  const pkg = JSON5.parse(fs.readFileSync(entryPackage, "utf8"));
  pkg.dependencies = { ...pkg.dependencies, sharedbits: "file:../../ExternalHar" };
  fs.writeFileSync(entryPackage, JSON.stringify(pkg));
  const entryPage = path.join(project, "entry/src/main/ets/pages/Index.ets");
  fs.writeFileSync(entryPage, "import { label } from 'sharedbits';\n" + fs.readFileSync(entryPage, "utf8").replace("'Hello World'", "label()"));
  const profile = path.join(project, "build-profile.json5");
  const model = JSON5.parse(fs.readFileSync(profile, "utf8"));
  model.modules.push({ name: "sharedbits", srcPath: "../ExternalHar", targets: [{ name: "default", applyToProducts: ["default"] }] });
  fs.writeFileSync(profile, JSON.stringify(model));
  const info = await call("project", { action: "info", project });
  assert.deepEqual(info.modules.map(({ name, path }) => [name, path]), [["entry", "entry"], ["sharedbits", "../ExternalHar"]]);
  const externalFile = "../ExternalHar/Index.ets";
  const check = await call("code", { action: "check", project, files: [externalFile] });
  assert.equal(check.errors, 0, JSON.stringify(check));
  const original = fs.readFileSync(path.join(project, externalFile));
  try {
    fs.writeFileSync(path.join(project, externalFile), "export function label(): string { return 123; }\n");
    for (const files of [[externalFile], undefined]) {
      const broken = await call("code", { action: "check", project, files });
      assert.equal(broken.passed, false);
      assert.ok(broken.issues.some((d) => d.file === path.normalize(externalFile) && d.line === 1 && d.severity === "error"), JSON.stringify(broken));
    }
  } finally { fs.writeFileSync(path.join(project, externalFile), original); }
  const unrelated = path.join(directory, "Other.ets");
  fs.writeFileSync(unrelated, "export const value: string = 123;\n");
  const invalid = await raw("code", { action: "check", project, files: [externalFile, unrelated], fix: true });
  assert.equal(invalid.data.error.code, "INVALID_INPUT");
  assert.equal(fs.readFileSync(unrelated, "utf8"), "export const value: string = 123;\n");
  const { result } = await job("project", { action: "build", project, preflight: false, wait: 0 });
  const hap = result.artifacts.find(({ path: file }) => file.endsWith(".hap"));
  assert.ok(hap && hap.path.startsWith(path.join(project, "entry", "build") + path.sep));
  assert.ok(fs.statSync(hap.path).size > 0);
  const build = () => job("project", { action: "build", project, wait: 45000 });
  const baseline = (await build()).result.preflight;
  assert.equal(baseline.scope, "project");
  assert.ok(baseline.files >= 2, "include both the consuming entry and external HAR");
  try {
    fs.writeFileSync(path.join(project, externalFile), original.toString().replace("External HAR", "Revised HAR"));
    const changed = (await build()).result.preflight;
    assert.equal(changed.scope, "project");
    assert.equal(changed.files, baseline.files);
    assert.notEqual(changed.source_identity, baseline.source_identity);
  } finally { fs.writeFileSync(path.join(project, externalFile), original); }
  // The HAR changes for the thirteenth render, then returns to its original bytes.
  // A before/after source check alone would incorrectly accept the mixed evidence.
  const plan = path.join(directory, "external.json"), output = path.join(directory, "evidence");
  const write = text => ({ file: process.execPath, args: ["-e",
    `require("node:fs").writeFileSync("../ExternalHar/Index.ets", ${JSON.stringify(text)}); console.log(JSON.stringify({verdict:"passed"}))`] });
  const page = "pages/Index";
  fs.writeFileSync(plan, JSON.stringify({ schema: 1, checks: [
    { id: "first", type: "preview", options: { page, variants: Array.from({ length: 12 }, (_, i) => ({ id: "p" + i })) } },
    { id: "edit", type: "command", command: write(original.toString().replace("External HAR", "Changed HAR")) },
    { id: "last", type: "preview", options: { page } },
  ], cleanup: write(original.toString()) }));
  await job("project", { action: "verify", project, plan, output, allow_commands: true, wait: 0 });
  const report = JSON.parse(fs.readFileSync(path.join(output, "report.json"), "utf8"));
  assert.equal(report.previews[0].frames, 12);
  assert.equal(report.results.find(r => r.id === "last").detail.code, "PREVIEW_STALE");
  assert.equal(report.results.find(r => r.id === "source-integrity").verdict, "passed");
  assert.deepEqual(fs.readFileSync(path.join(project, externalFile)), original);
  assert.equal(report.verdict, "failed");
  model.modules.at(-1).srcPath = "../Missing";
  fs.writeFileSync(profile, JSON.stringify(model));
  try { assert.equal((await raw("project", { action: "info", project })).data.error.code, "PROJECT_INVALID"); }
  finally {
    model.modules.at(-1).srcPath = "../ExternalHar";
    fs.writeFileSync(profile, JSON.stringify(model));
  }
});

test("template SDK build", async (t) => {
  const { call, directory } = await session(t);
  const project = path.join(directory, "Template"), bundle = "com.devecomcp.template";
  const waitJob = (status) => terminal(call, status);
  await t.test("doctor", async () => {
    const report = await call("doctor", {});
    assert.equal(report.ok, true, JSON.stringify(report.checks));
  });

  await t.test("create + info", async () => {
    const created = await call("project", { action: "create", project, app_name: "Smoke", bundle_name: bundle });
    assert.ok(created.files > 10);
    const info = await call("project", { action: "info", project });
    assert.equal(info.bundle_name, bundle);
    assert.deepEqual(info.modules.map((m) => m.name), ["entry"]);
  });

  await t.test("code check (ArkTS static)", async () => {
    const check = await call("code", { action: "check", project, files: ["entry/src/main/ets/pages/Index.ets"] });
    assert.equal(check.errors, 0, JSON.stringify(check.issues));
  });

  await t.test("broken code is reported with location", async () => {
    const file = path.join(project, "entry/src/main/ets/pages/Broken.ets");
    fs.writeFileSync(file, "let x: any = 1;\nexport function f(): number { return x; }\n");
    const check = await call("code", { action: "check", project, files: ["entry/src/main/ets/pages/Broken.ets"] });
    assert.ok(check.errors >= 1, JSON.stringify(check));
    assert.ok(check.issues[0].file.includes("Broken.ets"));
    fs.rmSync(file);
  });

  await t.test("build (job) produces a HAP", async () => {
    const status = await waitJob(await call("project", { action: "build", project, wait: 60000 }));
    assert.equal(status.status, "succeeded", JSON.stringify(status.error ?? status).slice(0, 3000));
    assert.ok(status.result.artifacts[0].path.endsWith(".hap"));
    assert.equal(status.result.synced, true);
    assert.equal(status.result.sync_reason, "dependencies not installed");
    const stale = path.join(path.dirname(status.result.artifacts[0].path), "obsolete-signed.hap");
    fs.writeFileSync(stale, "old signed payload from an earlier build");
    const time = fs.statSync(status.result.artifacts[0].path).mtime;
    fs.utimesSync(stale, time, time);
    const incremental = await waitJob(await call("project", { action: "build", project, wait: 60000 }));
    assert.equal(incremental.status, "succeeded", JSON.stringify(incremental.error)); assert.equal(incremental.result.synced, false);
    assert.equal(incremental.result.sync_reason, undefined);
    assert.equal(fs.existsSync(stale), false);
    assert.ok(incremental.result.artifacts.every((a) => a.path !== stale && fs.statSync(a.path).size > 0));
  });

  await t.test("resuming a repaired build refreshes preflight instead of claiming a false positive", async () => {
    const file = path.join(project, "entry/src/main/ets/pages/Index.ets"), original = fs.readFileSync(file, "utf8");
    try {
      fs.writeFileSync(file, `let brokenResumeValue: any = 1;\n${original}`);
      const failed = await waitJob(await call("project", { action: "build", project, wait: 0 }));
      assert.equal(failed.status, "failed");
      assert.equal(failed.error.code, "BUILD_FAILED");
      const detail = await call("job", { action: "status", job_id: failed.job_id, detail: true });
      assert.ok(detail.outputs.preflight.errors > 0);
      const first = detail.outputs.preflight;
      fs.writeFileSync(file, original);
      const resumed = await waitJob(await call("job", { action: "resume", job_id: failed.job_id }));
      assert.equal(resumed.status, "succeeded", JSON.stringify(resumed.error));
      assert.equal(resumed.result.preflight.errors, 0);
      assert.equal(resumed.result.preflight.overruled, undefined);
      assert.notEqual(resumed.result.preflight.source_identity, first.source_identity);
      assert.equal(resumed.result.preflight.source_identity, resumed.result.source_identity);
      assert.ok(resumed.recent_events.some((line) => line.includes("preflight source changed; refreshing findings")));
      assert.ok((await call("job", { action: "read", artifact_id: first.report_artifact, limit: 10 })).content);
    } finally { fs.writeFileSync(file, original); }
  });

  await t.test("lsp resolves HMS kits against the SDK (signature + @since for source conflicts)", async () => {
    const file = "entry/src/main/ets/pages/PushProbe.ets";
    fs.writeFileSync(path.join(project, file), "import { pushService } from '@kit.PushKit';\n\nexport function probe(): void {\n  pushService.getToken();\n}\n");
    try {
      const hover = await call("code", { action: "lsp", op: "hover", project, file, symbol: "getToken", line: 4 });
      assert.match(hover.hover ?? "", /getToken\(\): Promise<string>/, JSON.stringify(hover));
      assert.match(hover.hover, /@since 4\.0\.0\(10\)/);
      const diag = await call("code", { action: "lsp", op: "diagnostics", project, file });
      assert.equal(diag.errors, 0, JSON.stringify(diag.diagnostics));
    } finally {
      fs.rmSync(path.join(project, file));
    }
  });
});

test("SDK kits and dependency changes", async (t) => {
  const { call, job, directory } = await session(t);
  const project = path.join(directory, "Modules"), file = "entry/src/main/ets/pages/Kits.ets";
  await call("project", { action: "create", project, app_name: "Modules", bundle_name: "com.devecomcp.modules" });
  const kits = {
    "@kit.PushKit": ["pushService", "getToken"], "@kit.AccountKit": ["authentication", "HuaweiIDProvider"],
    "@kit.MapKit": ["map", "MapComponentController"], "@kit.ScanKit": ["scanBarcode", "startScanForResult"],
    "@kit.PaymentKit": ["paymentService", "requestPayment"], "@kit.StoreKit": ["productViewManager", "loadProduct"],
    "@kit.ArkUI": ["promptAction", "showToast"], "@kit.AbilityKit": ["abilityAccessCtrl", "createAtManager"],
  };
  fs.writeFileSync(path.join(project, file), Object.entries(kits).map(([k, [ns]]) => `import { ${ns} } from '${k}';`).join("\n") + "\n"
    + Object.values(kits).map(([ns, member], i) => `export const v${i} = ${ns}.${member};`).join("\n") + "\n");
  for (const [kit, [ns, member]] of Object.entries(kits)) await t.test(kit, async () => {
    const hover = await call("code", { action: "lsp", op: "hover", project, file, symbol: `${ns}.${member}` });
    assert.ok(hover.hover); assert.doesNotMatch(hover.hover, /: any\b/);
  });
  assert.equal((await call("code", { action: "lsp", op: "diagnostics", project, file })).errors, 0);
  await job("project", { action: "build", project, preflight: false, wait: 0 });
  // Add actual library modules after the first build, without an explicit sync.
  for (const type of ["har", "shared"]) {
    const name = type === "har" ? "localhar" : "localhsp", lib = path.join(project, name);
    fs.mkdirSync(path.join(lib, "src/main/ets"), { recursive: true });
    fs.writeFileSync(path.join(lib, "src/main/module.json5"), JSON.stringify({ module: { name, type, deviceTypes: ["default"], ...(type === "shared" ? { deliveryWithInstall: true, installationFree: false } : {}) } }));
    fs.writeFileSync(path.join(lib, "Index.ets"), "export function hi(): string { return 'hi'; }\n");
    fs.writeFileSync(path.join(lib, "oh-package.json5"), JSON.stringify({ name, version: "1.0.0", main: "Index.ets" }));
    fs.writeFileSync(path.join(lib, "build-profile.json5"), JSON.stringify({ apiType: "stageMode", buildOption: {}, targets: [{ name: "default" }] }));
    fs.writeFileSync(path.join(lib, "hvigorfile.ts"), `import { ${type === "har" ? "harTasks" : "hspTasks"} } from '@ohos/hvigor-ohos-plugin';\nexport default { system: ${type === "har" ? "harTasks" : "hspTasks"}, plugins: [] };\n`);
    const profile = path.join(project, "build-profile.json5"), data = JSON5.parse(fs.readFileSync(profile, "utf8"));
    data.modules.push({ name, srcPath: `./${name}`, targets: [{ name: "default", applyToProducts: ["default"] }] });
    fs.writeFileSync(profile, JSON.stringify(data, null, 2));
    const manifest = path.join(project, "entry/oh-package.json5"), dependency = JSON5.parse(fs.readFileSync(manifest, "utf8"));
    dependency.dependencies = { ...dependency.dependencies, [name]: `file:../${name}` };
    fs.writeFileSync(manifest, JSON.stringify(dependency, null, 2));
    fs.writeFileSync(path.join(project, `entry/src/main/ets/pages/${name}.ets`), `import { hi } from '${name}';\nexport const value: string = hi();\n`);
    await t.test(`build after adding ${type}`, async () => {
      const built = await job("project", { action: "build", project, preflight: false, wait: 0 });
      assert.ok(built.result.artifacts.some((a) => a.path.endsWith(".hap")));
      assert.ok(fs.existsSync(path.join(project, "entry/oh_modules", name)));
    });
  }
});

function addWearableModule(project) {
  fs.cpSync(path.join(project, "entry"), path.join(project, "watch"), { recursive: true });
  const profile = path.join(project, "build-profile.json5"), data = JSON5.parse(fs.readFileSync(profile, "utf8"));
  data.modules.push({ name: "watch", srcPath: "./watch", targets: [{ name: "default", applyToProducts: ["default"] }] });
  fs.writeFileSync(profile, JSON.stringify(data, null, 2));
  const manifest = path.join(project, "watch/src/main/module.json5"), watch = JSON5.parse(fs.readFileSync(manifest, "utf8"));
  watch.module.name = "watch"; watch.module.deviceTypes = ["wearable"];
  fs.writeFileSync(manifest, JSON.stringify(watch, null, 2));
  return { profile, config: data, watch: path.join(project, "watch") };
}

test("phone and wearable entry builds remain independently selectable", async (t) => {
  const { call, job, directory } = await session(t), project = path.join(directory, "Entries");
  await call("project", { action: "create", project, app_name: "Entries", bundle_name: "com.devecomcp.entries" });
  addWearableModule(project);
  const info = await call("project", { action: "info", project });
  assert.deepEqual(info.modules.filter((m) => m.type === "entry").map((m) => m.name).sort(), ["entry", "watch"]);
  for (const name of ["entry", "watch"]) {
    const built = await job("project", { action: "build", project, modules: [name], wait: 0 });
    assert.equal(built.result.artifacts.length, 1);
    assert.ok(path.basename(built.result.artifacts[0].path).startsWith(`${name}-`));
  }
  const other = "watch/src/main/ets/pages/Index.ets";
  fs.appendFileSync(path.join(project, other), "\nconst invalidInUnbuiltModule: string = 42;\n");
  const scoped = await job("project", { action: "build", project, modules: ["entry"], wait: 0 });
  assert.deepEqual(scoped.result.artifacts.map((artifact) => artifact.module), ["entry"]);
  assert.ok(scoped.result.preflight.errors > 0);
  assert.equal(scoped.result.preflight.source_match, true);
  assert.equal(scoped.result.preflight.overruled, undefined);
  assert.ok(scoped.result.preflight.issues.some((issue) => issue.file === path.normalize(other)));
  const failed = await terminal(call, await call("project", { action: "build", project, modules: ["watch"], preflight: false, wait: 0 }));
  assert.equal(failed.error.code, "BUILD_FAILED");
  assert.ok(failed.error.details.diagnostics.some((issue) => /assignable/i.test(issue.message)));
});

test("local SDK runtime labels do not establish a native failure", async (t) => {
  const { call, directory } = await session(t), project = path.join(directory, "RuntimeLabel");
  await call("project", { action: "create", project, app_name: "RuntimeLabel", bundle_name: "com.devecomcp.runtimelabel" });
  const tests = path.join(project, "entry/src/test"); fs.mkdirSync(tests, { recursive: true });
  const positive = "import { describe, it, expect } from '@ohos/hypium';\nexport default function testsuite(): void { describe('Pure', () => { it('one', 0, () => { expect(2).assertEqual(2); }); }); }\n";
  const file = path.join(tests, "List.test.ets"); fs.writeFileSync(file, positive);
  await terminal(call, await call("project", { action: "sync", project, wait: 1000 }));
  const input = { action: "test", project, kind: "local", coverage: false, scope: ["Pure"], expected_tests: 1, timeout_ms: 30000, wait: 1000 };
  const passed = await terminal(call, await call("project", input));
  assert.equal(passed.status, "succeeded"); assert.equal(passed.result.counts.passed, 1);
  fs.writeFileSync(file, positive + "\nfunction failAtImport(): number { throw new TypeError('deveco runtime label probe'); }\nconst value: number = failAtImport();\n");
  let failed = await call("project", input);
  try {
    failed = await terminal(call, failed);
    assert.equal(failed.status, "failed"); assert.equal(failed.error.code, "TEST_REPORT_MISSING");
    assert.ok(failed.error.details.diagnostics.some((diagnostic) => diagnostic.code === "00507016"));
    assert.match(failed.error.hint, /not verified root causes/);
    const runtime = fs.readFileSync(path.join(project, "entry/.test/default/intermediates/test/coverage_data/coverage.log"), "utf8");
    assert.match(runtime, /TypeError: deveco runtime label probe/);
  } finally {
    if (["queued", "running"].includes(failed.status)) await call("job", { action: "cancel", job_id: failed.job_id });
    fs.writeFileSync(file, positive);
  }
});

test("ArkUI preview renders different registered pages from one build", async t => {
  const { call, raw, directory } = await session(t);
  const project = path.join(directory, "Pages"), main = path.join(project, "entry/src/main");
  await call("project", { action: "create", project, app_name: "Pages", bundle_name: "com.devecomcp.pages" });
  for (const [name, color] of [["Index", "Red"], ["Details", "Blue"]]) {
    fs.writeFileSync(path.join(main, "ets/pages", name + ".ets"), `@Entry
@Component
struct ${name} {
  build() {
    Column() {}.width('100%').height('100%').backgroundColor(Color.${color})
  }
}`);
  }
  const variants = [{ id: "index", page: "pages/Index" }, { id: "details", page: "pages/Details" }];
  const request = { action: "preview", project, variants, images: "overview", wait: 55000 };
  const missing = await raw("project", request);
  assert.equal(missing.data.error.code, "INVALID_INPUT");
  assert.equal(missing.data.error.details.variant, "details");
  assert.equal(missing.images.length, 0);
  fs.writeFileSync(path.join(main, "resources/base/profile/main_pages.json"), JSON.stringify({ src: variants.map(v => v.page) }));
  const rendered = await raw("project", request);
  assert.equal(rendered.data.status, "succeeded", JSON.stringify(rendered.data));
  const { result } = rendered.data;
  assert.equal(result.build_count, 1);
  assert.deepEqual(result.builds[0].variants, ["index", "details"]);
  assert.deepEqual(result.variants.map(({ id, page }) => ({ id, page })), variants);
  assert.deepEqual(rendered.content.filter(c => c.type === "image").map(c => c.mimeType), ["image/png"]);
  assert.deepEqual(rendered.data.gallery.map(g => [g.image, g.tile, g.artifact_id]),
    [[1, 1, result.frames[0].artifact_id], [1, 2, result.frames[1].artifact_id]]);
  const images = [];
  for (const frame of result.frames) images.push(await readPreviewImage(raw, frame));
  assert.deepEqual(await decodePreviewFrames(t, images), [[540, 1080, 0], [540, 1080, 2]]);
});

test("ArkUI preview sessions isolate clicks, release project locks and reject closed or stale state", async t => {
  const { call, raw, directory } = await session(t);
  const project = path.join(directory, "PreviewSessions"), page = "pages/Index";
  await call("project", { action: "create", project, app_name: "Sessions", bundle_name: "com.devecomcp.sessions" });
  const preview = options => raw("project", { action: "preview", project, wait: 55000, ...options });
  const render = async options => {
    const { data, images } = await preview(options);
    assert.equal(data.status, "succeeded", JSON.stringify(data));
    assert.equal(data.result.build_count, options.session === "continue" ? 0 : 1);
    assert.equal(images.length, 1);
    return { id: data.result.session_id, image: images[0].sha256, frame: data.result.frames.at(-1), replayed: data.result.replayed_steps, comparison: data.result.comparison, gallery: data.gallery };
  };
  const first = await render({ session: "open", page }), second = await render({ session: "open", page });
  assert.ok(first.id && second.id && first.id !== second.id);
  assert.equal(second.image, first.image);
  const resources = await call("job", { action: "resources" }), root = fs.realpathSync.native(project);
  assert.ok(!resources.some(r => r.resource === "project:" + (process.platform === "win32" ? root.toLowerCase() : root)));
  const current = session_id => ({ session: "continue", session_id });
  const clicked = await render({ ...current(first.id), preview_steps: [{ op: "tap", x: 270, y: 540 }] });
  assert.equal(clicked.frame.jpeg_changed, true);
  assert.notEqual(clicked.image, first.image);
  assert.equal((await render(current(second.id))).image, second.image);
  assert.equal((await render(current(first.id))).image, clicked.image);
  const ten = Array.from({ length: 10 }, (_, i) => ({ op: "resize", width: i % 2 ? 540 : 600, height: 1080, dpi: 240 }));
  const overflow = await preview({ ...current(first.id), preview_steps: ten });
  assert.equal(overflow.data.result.replayable, false);
  const refused = await preview({ session: "refresh", session_id: first.id });
  assert.equal(refused.data.error.code, "INVALID_INPUT");
  assert.equal(refused.images.length, 0);
  const closed = await preview({ session: "close", session_id: first.id });
  assert.equal(closed.data.result.closed, true);
  assert.equal(closed.images.length, 0);
  assert.equal((await preview(current(first.id))).data.error.code, "NOT_FOUND");

  const replaced = await render({ session: "open", page });
  const abc = path.join(project, "entry/build/default/intermediates/loader_out/default/ets/modules.abc");
  const bytes = fs.readFileSync(abc);
  fs.writeFileSync(abc, "damaged");
  try {
    const staleBuild = await preview(current(replaced.id));
    assert.equal(staleBuild.data.error.code, "PREVIEW_STALE");
    assert.equal(staleBuild.images.length, 0);
  } finally { fs.writeFileSync(abc, bytes); }

  const before = await render({ session: "open", page });
  const tapped = await render({ ...current(before.id), preview_steps: [{ op: "tap", x: 270, y: 540 }] });
  const source = path.join(project, "entry/src/main/ets/pages/Index.ets");
  const original = fs.readFileSync(source, "utf8"), edited = original.replace("Welcome", "New result");
  assert.notEqual(edited, original);
  fs.writeFileSync(source, edited);
  const stale = await preview(current(second.id));
  assert.equal(stale.data.error.code, "PREVIEW_STALE");
  assert.equal(stale.images.length, 0);
  assert.equal((await preview(current(second.id))).data.error.code, "NOT_FOUND");
  const refreshed = await render({ session: "refresh", session_id: before.id, images: "overview" });
  assert.deepEqual(refreshed.comparison, { previous_artifact_id: tapped.frame.artifact_id, artifact_id: refreshed.frame.artifact_id, jpeg_changed: true });
  assert.deepEqual(refreshed.gallery.map(f => f.artifact_id), [tapped.frame.artifact_id, refreshed.frame.artifact_id]);
  assert.notEqual(refreshed.id, before.id);
  assert.equal(refreshed.replayed, 1);
  assert.equal(refreshed.frame.op, "tap");
  const after = await render(current(refreshed.id));
  assert.notEqual(after.image, before.image);
  assert.notEqual(after.image, tapped.image);
  assert.equal((await preview(current(before.id))).data.error.code, "NOT_FOUND");
  assert.equal((await raw("job", { action: "read", artifact_id: refreshed.frame.artifact_id })).images[0].sha256, after.image);
  fs.appendFileSync(source, "\nlet invalid: number = 'bad';\n");
  const failed = await preview({ session: "refresh", session_id: refreshed.id });
  assert.equal(failed.data.error.code, "BUILD_FAILED");
  assert.equal(failed.images.length, 0);
  assert.equal((await preview(current(refreshed.id))).data.error.code, "NOT_FOUND");
});

test("ArkUI preview resolves Button IDs after edits and stops before ambiguous or missing taps", async t => {
  const { call, raw, directory } = await session(t);
  const project = path.join(directory, "PreviewTargets"), page = "pages/Index";
  await call("project", { action: "create", project, app_name: "Targets", bundle_name: "com.devecomcp.targets" });
  const preview = options => raw("project", { action: "preview", project, wait: 55000, ...options });
  const source = path.join(project, "entry/src/main/ets/pages/Index.ets");
  const save = "Button('Save').id('save').width(200).height(56).onClick(() => { this.color = Color.Green })";
  const other = "Button('Save').id('other').width(200).height(56).onClick(() => { this.color = Color.Blue })";
  const edit = (...buttons) => fs.writeFileSync(source, `@Entry
@Component
struct Index {
  @State color: Color = Color.Red
  build() {
    Column() {
      ${buttons.join("\n      ")}
    }.width('100%').height('100%').backgroundColor(this.color)
  }
}`);
  const captures = [], preview_steps = [{ op: "tap", id: "save" }];
  edit(save, other);
  const first = await call("project", { action: "preview", project, page, session: "open", wait: 55000 });
  assert.equal(first.status, "succeeded", JSON.stringify(first));
  captures.push(await readPreviewImage(raw, first.result.frames[0]));
  const clicked = await preview({ session: "continue", session_id: first.result.session_id, preview_steps });
  assert.equal(clicked.data.status, "succeeded", JSON.stringify(clicked.data));
  captures.push(await readPreviewImage(raw, clicked.data.result.frames.at(-1)));
  // The original location and label now belong to the wrong button.
  edit(other, save.replace("Save", "Submit"));
  const moved = await preview({ session: "refresh", session_id: first.result.session_id });
  assert.equal(moved.data.status, "succeeded", JSON.stringify(moved.data));
  assert.equal(moved.data.result.replayed_steps, 1);
  captures.push(await readPreviewImage(raw, moved.data.result.frames.at(-1)));
  const second = await preview({ session: "open", page, preview_steps });
  assert.equal(second.data.status, "succeeded", JSON.stringify(second.data));
  for (const [id, buttons, code] of [
    [moved.data.result.session_id, [save, save], "UI_AMBIGUOUS"],
    [second.data.result.session_id, [other, other.replace("other", "cancel")], "UI_NOT_FOUND"],
  ]) {
    edit(...buttons);
    const { data } = await preview({ session: "refresh", session_id: id });
    assert.equal(data.error?.code, code, JSON.stringify(data));
    assert.equal(data.error.details.step, 1);
    assert.equal(data.error.details.action_completed, false);
    const artifact = await raw("job", { action: "read", artifact_id: data.error.details.artifact_id });
    captures.push(artifact.content.find(item => item.type === "image").data);
    assert.equal((await preview({ session: "continue", session_id: id })).data.error.code, "NOT_FOUND");
  }
  assert.deepEqual(await decodePreviewFrames(t, captures), [0, 1, 1, 0, 0].map(c => [540, 1080, c]));
});

test("ArkUI preview retains six finals, two flagged intermediate steps or all thirty frames on request", async t => {
  const state = workspace("preview-retention");
  t.after(state.remove);
  const { call, raw, job, directory } = await session(t, { DEVECO_STATE_DIR: state.directory });
  const project = path.join(directory, "PreviewMatrix"), device_types = ["phone", "tablet", "wearable"];
  await call("project", { action: "create", project, app_name: "Matrix", bundle_name: "com.devecomcp.matrix", device_types });
  const source = path.join(project, "entry/src/main/ets/pages/Index.ets");
  fs.writeFileSync(source, `@Entry
@Component
struct Index {
  @State taps: number = 0
  @State collapse: boolean = false
  build() {
    Column() {
      Text('Count ' + this.taps).height(this.collapse ? 0 : 28)
    }
    .width('100%').height('100%')
    .backgroundColor(this.taps % 3 === 0 ? Color.Red : this.taps % 3 === 1 ? Color.Green : Color.Blue)
    .onClick((event: ClickEvent) => {
      this.taps++
      this.collapse = event.x < 50 && this.getUIContext().getMediaQuery().matchMediaSync('(device-type: phone)').matches
    })
  }
}`);
  const variants = device_types.flatMap(device => ["light", "dark"].map(theme => ({ id: device + "-" + theme, device, theme })));
  const tap = { op: "tap", x: 270, y: 540 };
  const captures = [], expected = [];
  for (const count of [6, 8, 30]) {
    const preview_steps = [tap, count === 6 ? tap : { ...tap, x: 30 }, tap, tap];
    const { job_id, result } = await job("project", { action: "preview", project, page: "pages/Index", variants, preview_steps,
      ...(count === 30 && { screenshots: "all" }), wait: 55000 });
    assert.equal(result.build_count, 1);
    assert.deepEqual(result.builds[0].variants, variants.map(v => v.id));
    assert.equal(result.frames.length, 30);
    let saved = 0;
    for (const [i, frame] of result.frames.entries()) {
      const step = i % 5, variant = variants[Math.floor(i / 5)];
      const flagged = count !== 6 && step === 2 && variant.device === "phone";
      assert.deepEqual([frame.variant, frame.step, frame.layout.checked, frame.layout.anomaly], [variant.id, step, 1, flagged]);
      if (flagged) assert.equal(frame.layout.review[0].rule, "collapsed");
      if (count !== 30 && step !== 4 && !flagged) {
        assert.equal(frame.artifact_id, undefined);
        assert.equal(frame.bytes, undefined);
        continue;
      }
      captures.push(await readPreviewImage(raw, frame));
      expected.push([540, 1080, [0, 1, 2, 0, 1][step]]);
      saved++;
    }
    assert.equal(saved, count);
    const again = await raw("job", { action: "wait", job_id });
    assert.equal(again.content.find(item => item.type === "image").data, captures.at(-1));
    assert.equal(fs.readdirSync(path.join(state.directory, "artifacts")).filter(f => f.endsWith(".jpg")).length, captures.length);
  }
  assert.deepEqual(await decodePreviewFrames(t, captures), expected);
});

test("ArkUI @Preview selects a named component and injects isolated samples without rebuilding", async t => {
  const scratch = workspace("preview-components");
  t.after(scratch.remove);
  const state = path.join(scratch.directory, "state");
  const { client, call, raw, directory } = await session(t, {
    DEVECO_STATE_DIR: state, TMPDIR: scratch.directory, TEMP: scratch.directory, TMP: scratch.directory,
  });
  const project = path.join(directory, "Components");
  await call("project", { action: "create", project, app_name: "Components", bundle_name: "com.devecomcp.components" });
  const source = "components/Samples", file = path.join(project, "entry/src/main/ets", source + ".ets");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `interface Sample {
  title: string
  items: string[]
}
@Preview
@Component
struct StaticPanel {
  build() {
    Column() {}.width('100%').height('100%').backgroundColor(Color.Blue)
  }
}

@Preview
@Component
struct SampleCard {
  previewData: string = '{"title":"project","items":[]}'
  shade(): Color {
    const sample = JSON.parse(this.previewData) as Sample
    if (typeof sample.title !== 'string') {
      throw new Error(this.previewData)
    }
    if (sample.title === 'project') { return Color.Red }
    if (sample.items.length === 0) { return Color.Blue }
    if (sample.items.length > 100 && sample.title.endsWith('长🌶')) { return Color.Red }
    return Color.Green
  }
  build() {
    Column() {}.width('100%').height('100%').backgroundColor(this.shade())
  }
}
`);
  fs.writeFileSync(path.join(path.dirname(file), "NeedsParent.ets"), `@Preview
@Component
struct NeedsParent {
  @Link value: string
  build() {
    Text(this.value)
  }
}
`);
  const before = hashes(project);
  const sample = "runtime-only-组件-" + crypto.randomUUID();
  const input = { action: "preview", project, component: { source, name: "SampleCard" }, wait: 55000 };
  // Call the transport directly so the acceptance client's argument trace never contains the sample.
  const preview = async args => {
    const reply = await client.call("project", { ...input, ...args });
    assert.ok(!JSON.stringify(reply.data).includes(sample));
    assert.deepEqual(fs.readdirSync(scratch.directory).filter(f => f.startsWith("deveco-preview-")), []);
    return reply;
  };
  const batch = await preview({ variants: [
    { id: "preset" },
    { id: "empty", data: { title: sample, items: [] } },
    { id: "one", data: { title: sample, items: ["工程"] } },
    { id: "long", data: { title: sample + "长".repeat(3000) + "🌶", items: Array(200).fill("一") } },
    { id: "fresh" },
  ] });
  assert.equal(batch.data.status, "succeeded", JSON.stringify(batch.data));
  assert.equal(batch.data.result.build_count, 1);
  const images = [];
  for (const frame of batch.data.result.frames) images.push(await readPreviewImage(raw, frame));
  const component = { source, name: "StaticPanel" };
  const other = await preview({ component });
  assert.equal(other.data.status, "succeeded", JSON.stringify(other.data));
  images.push(other.content.find(item => item.type === "image").data);
  assert.deepEqual(await decodePreviewFrames(t, images), [0, 2, 1, 0, 0, 2].map(c => [540, 1080, c]));

  for (const [args, code] of [
    [{ component: { source, name: "Missing" } }, "INVALID_INPUT"],
    [{ component: { source: "components/NeedsParent", name: "NeedsParent" } }, "BUILD_FAILED"],
    [{ component, data: { title: sample } }, "INVALID_INPUT"],
    [{ data: { title: sample.repeat(1000) } }, "INVALID_INPUT"],
    [{ data: { items: [sample] } }, "PREVIEW_FAILED"],
  ]) {
    const failed = await preview(args);
    assert.equal(failed.data.error?.code, code, JSON.stringify(failed.data));
    assert.equal(failed.content.some(item => item.type === "image"), false);
  }
  assert.deepEqual(hashes(project), before);
  assert.ok(!client.stderr.includes(sample));
  for (const name of fs.readdirSync(state, { recursive: true })) {
    const file = path.join(state, name);
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file).includes(sample), name);
  }
});

test("ArkUI groups compatible devices, uses qualified resources and stops at a failed build", async t => {
  const { call, raw, job, directory } = await session(t);
  const project = path.join(directory, "Devices");
  await call("project", { action: "create", project, app_name: "Devices", bundle_name: "com.devecomcp.devices",
    device_types: ["phone", "tablet", "2in1"] });
  const { profile, config, watch } = addWearableModule(project);
  const entry = path.join(project, "entry/src/main");
  for (const [type, value] of Object.entries({ base: "#FFFFFF", phone: "#FF0000", tablet: "#00FF00", "2in1": "#0000FF" })) {
    const dir = path.join(entry, "resources", type, "element");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "probe.json"), JSON.stringify({ color: [{ name: "device_probe", value }] }));
  }
  const page = "pages/Index", file = "src/main/ets/" + page + ".ets";
  fs.writeFileSync(path.join(project, "entry", file), `@Entry
@Component
struct Index {
  build() {
    Column() {}.width('100%').height('100%').backgroundColor($r('app.color.device_probe'))
  }
}`);
  for (const [mode, value] of [["base", "#0000FF"], ["dark", "#FF0000"]]) {
    const dir = path.join(watch, "src/main/resources", mode, "element");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "theme.json"), JSON.stringify({ color: [{ name: "theme_probe", value }] }));
  }
  const watchPage = path.join(watch, file);
  fs.writeFileSync(watchPage, `@Entry
@Component
struct Index {
  build() {
    Column() {}.width('100%').height('100%')
      .backgroundColor(this.getUIContext().getMediaQuery().matchMediaSync('(device-type: wearable)').matches ? $r('app.color.theme_probe') : Color.White)
  }
}`);
  const variants = ["phone", "wearable", "tablet", "2in1"].map(device => ({ id: device, device }));
  variants.push({ id: "night", device: "wearable", theme: "dark" });
  const request = { action: "preview", project, page, variants, wait: 55000 };
  const { result } = await job("project", request);
  assert.equal(result.build_count, 2);
  assert.deepEqual(result.builds.map(b => [b.module, b.variants]), [["entry", ["phone", "tablet", "2in1"]], ["watch", ["wearable", "night"]]]);
  assert.equal(new Set(result.builds.map(b => b.sha256)).size, 2);
  assert.deepEqual(result.frames.map(f => f.variant), variants.map(v => v.id));
  const images = [];
  for (const frame of result.frames) images.push(await readPreviewImage(raw, frame));
  assert.deepEqual(await decodePreviewFrames(t, images), [0, 2, 1, 2, 0].map(c => [540, 1080, c]));
  fs.appendFileSync(watchPage, "\nlet invalid: number = 'bad';\n");
  const failed = await raw("project", { ...request, variants: variants.slice(0, 2) });
  assert.equal(failed.data.error?.code, "BUILD_FAILED", JSON.stringify(failed.data));
  assert.deepEqual(failed.data.error.details.failed_group, ["wearable"]);
  assert.deepEqual(failed.data.error.details.completed.map(v => v.id), ["phone"]);
  assert.equal(failed.images.length, 0);
  const wrong = await raw("project", { ...request, modules: ["entry"] });
  assert.equal(wrong.data.error.code, "DEVICE_MISMATCH");
  assert.equal(wrong.images.length, 0);
  config.modules[0].targets.push({ name: "other", applyToProducts: ["default"] });
  fs.writeFileSync(profile, JSON.stringify(config));
  const ambiguous = await raw("project", { ...request, variants: [variants[0]] });
  assert.equal(ambiguous.data.error.code, "INVALID_INPUT");
  assert.deepEqual(ambiguous.data.error.details.targets, ["default", "other"]);
});
