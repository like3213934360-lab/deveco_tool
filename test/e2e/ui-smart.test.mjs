// Real phone and signed, disposable smart-page fixture only. See test/README.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import jpeg from "jpeg-js";
import { app, required } from "../support/acceptance.mjs";
import { importFixture } from "../support/bundle.mjs";
import { workspace } from "../support/workspace.mjs";
import { connect, waitJob } from "../support/mcp.mjs";
import { orangeCircle } from "../support/visual-target.mjs";

const tap = key => ({ op: "click", selector: { key } });
const text = value => ({ text: value, text_match: "exact" });

const hdc = (...args) => execFileSync(required("E2E_HDC"), args, { encoding: "utf8", timeout: 8000 }).trim();
const forwards = target => hdc("fport", "ls").split(/\r?\n/).map(s => s.trim())
  .filter(row => row.split(/\s+/)[0] === target && /localabstract:(?:scrcpy_grpc|uitest)_socket/.test(row));

async function start(t) {
  const env = await app(t);
  const { target, project, file, bundle, call, ui, installed } = env;
  assert.equal(fs.readFileSync(path.join(project, file), "utf8"), fs.readFileSync("test/fixtures/smart-page.ets", "utf8"));
  assert.ok(await installed(), "Install the dedicated fixture first");
  await call("device", { action: "app", operation: "stop", target, bundle });
  await call("device", { action: "app", operation: "start", target, bundle, ability: required("E2E_ABILITY") });
  assert.ok((await ui({ action: "assert", visible: { bundle, key: "TapBox", ...text("taps:0") } })).passed);
  assert.ok((await ui({ action: "assert", visible: { bundle, key: "Prompt" } })).passed);
  return env;
}

test("smart batch verifies the form, reports state changes and sends no implicit consent", async t => {
  const { ui, target, raw, call, visible } = await start(t);
  const metrics = () => call("job", { action: "metrics" });
  const first = await metrics();
  const result = await raw("ui", { target, action: "act", smart: "auto", steps: [
    { op: "input", selector: { key: "Field" }, text: "Test42" }, { op: "key", key: "back" },
    { op: "wait", selector: { key: "Submit", enabled: true, state: "actionable" } }, tap("Submit"),
  ], assert: { visible: text("submitted:1:Test42") } });
  assert.equal(result.isError, false);
  assert.equal(result.data.effect_verified, true, JSON.stringify(result.data));
  assert.equal(result.data.progress.stage, "verified");
  assert.ok(result.data.after.states.some(n => n.key === "Submit" && n.attribute === "enabled" && n.from === false && n.to === true));
  assert.equal(result.data.session_id, undefined);
  assert.equal(result.images.length, 0);
  assert.equal((await metrics()).screenshot_captures, first.screenshot_captures);
  const toggle = await ui({ action: "act", smart: "auto", ...tap("Switch"), assert: { visible: { key: "Switch", checked: true } } });
  assert.ok(toggle.passed && toggle.after.states.some(n => n.key === "Switch" && n.attribute === "checked" && n.to));
  const prompt = await ui({ action: "act", smart: "auto", ...tap("Prompt") });
  assert.equal(prompt.passed, false);
  assert.equal(prompt.observation_error?.code, "UI_PERMISSION_BLOCKED", JSON.stringify(prompt));
  assert.equal(prompt.progress.completed, 1);
  const idle = await raw("ui", { action: "observe", smart: "auto", target, session_id: prompt.session_id });
  assert.equal(idle.data.consent_required, true);
  assert.equal(idle.data.phase, "controls");
  assert.equal(idle.images.length, 0);
  assert.equal(idle.data.job_id, undefined);
  await ui({ action: "session", session_id: prompt.session_id, session_op: "stop" });
  for (const step of [
    { ...tap("Return") }, { op: "click", selector: text("Allow once"), manual_setup: true },
    { steps: [{ op: "wait", selector: text("Allow once") }] },
  ]) {
    const reply = await raw("ui", { action: "act", target, smart: "auto", ...step });
    assert.equal(reply.data.error?.code, "UI_PERMISSION_BLOCKED");
    await visible("Allow camera access?");
  }
  const observed = await ui({ action: "observe", smart: "auto" });
  assert.equal(observed.consent_required, true);
  assert.equal(observed.session_id, undefined);
  await visible("Allow camera access?");
});

async function viewerFactory(t, client, session_id, session, defer) {
  const executablePath = process.env.DEVECO_CHROME;
  const browser = await chromium.launch({ executablePath, channel: executablePath ? undefined : "chrome", chromiumSandbox: true });
  defer(() => browser.close());
  // Do not send display tickets to the test evidence logger.
  return async interactive => {
    const reply = await client.call("ui", { action: "session", session_op: "show", session_id, interactive });
    assert.equal(reply.isError, false);
    const page = await browser.newPage({ viewport: { width: 720, height: 940 } });
    await page.goto(reply.data.url);
    try { await page.locator("canvas").waitFor({ state: "visible", timeout: 6000 }); }
    catch (e) {
      t.diagnostic(JSON.stringify({ state: await page.locator("#state").textContent(), video: (await session("status")).video }));
      throw e;
    }
    assert.equal(new URL(page.url()).hash, "");
    return { page, url: reply.data.url };
  };
}

test("HOScrcpy shares a real decoder and viewer, excludes other controllers and invalidates consumed frames", async t => {
  const { client, target, call, raw, ui, visible, defer, directory } = await start(t);
  const alternate = required("E2E_ALIAS");
  assert.notEqual(alternate, target);
  const first = await ui({ action: "observe", smart: "frame", wait: 0, request_key: crypto.randomUUID() });
  const ready = await waitJob(call, first);
  assert.equal(ready.status, "succeeded", JSON.stringify(ready.error));
  const { session_id, frame } = ready;
  const session = (session_op, extra) => ui({ action: "session", session_id, session_op, ...extra });
  let stopped = false;
  defer(async () => { if (!stopped) await session("stop"); });
  const repeated = await raw("job", { action: "wait", job_id: first.job_id });
  assert.equal(repeated.data.frame.frame_id, frame.frame_id);
  assert.equal(repeated.images.length, 1);
  const bytes = fs.readFileSync(path.join(directory, repeated.images[0].file));
  const picture = jpeg.decode(bytes);
  assert.equal(picture.width, frame.width); assert.equal(picture.height, frame.height);
  assert.equal(bytes.length, frame.image_bytes);
  await visible("taps:0");
  const pictureNow = () => raw("ui", { action: "observe", smart: "frame", session_id, target });
  // Never probe a second controller with input until both transports have
  // independently shown the same, fresh ownership marker.
  const marker = connection => hdc("-t", connection, "shell", "readlink /data/local/tmp/deveco-mcp-control");
  const proof = marker(target);
  assert.ok(/^[0-9a-f]{32}$/.test(proof) && proof === marker(alternate), "E2E_ALIAS must be the same phone");
  const second = connect({});
  defer(() => second.close());
  await second.initialize();
  for (const connection of [target, alternate]) {
    const conflict = await second.call("ui", { action: "act", target: connection, manual_setup: true, ...tap("TapBox") });
    assert.equal(conflict.data.error?.code, "RESOURCE_BUSY", "A second transport or client must not inject input");
  }
  const other = await raw("ui", { action: "act", smart: "auto", target: alternate, session_id, ...tap("TapBox") });
  assert.equal(other.data.error?.code, "CONFLICT");
  await visible("taps:0");
  const open = await viewerFactory(t, client, session_id, session, defer);
  const viewer = await open(false);
  assert.equal(await viewer.page.locator("#own").isVisible(), false);
  const stale = await viewer.page.context().browser().newPage();
  await stale.goto(viewer.url);
  await stale.getByText("投屏已结束").waitFor({ timeout: 5000 });
  assert.equal((await pictureNow()).images.length, 1);
  await stale.close();
  await viewer.page.close();
  const closed = await pictureNow();
  assert.equal(closed.images.length, 1);
  const act = extra => raw("ui", { action: "act", smart: "auto", session_id, target, ...extra });
  const next = await act({ smart: "frame", ...tap("TapBox"), assert: { visible: text("taps:1") } });
  assert.ok(next.data.effect_verified && next.data.frame?.after_dispatch, JSON.stringify(next.data));
  assert.equal(next.images.length, 1);
  assert.ok(next.data.frame.seq > closed.data.frame.seq);
  const rejected = await act({ op: "click", frame_id: closed.data.frame.frame_id, x: 0, y: 0 });
  assert.equal(rejected.data.error?.code, "UI_FRAME_STALE");
  const { page } = await open(true);
  const waiting = act({ steps: [{ op: "wait", ms: 7000 }, tap("TapBox")] });
  const until = Date.now() + 5000;
  while (!(await session("status")).executing) { assert.ok(Date.now() < until); await delay(100); }
  await page.locator("#own").click();
  await page.locator("canvas.control").waitFor({ timeout: 6000 });
  assert.equal((await waiting).data.passed, false);
  assert.equal((await session("status")).owner, "browser");
  assert.equal((await act(tap("TapBox"))).data.error?.code, "RESOURCE_BUSY");
  await visible("taps:1");
  const icons = await ui({ action: "find", selector: { key: "Icons" } });
  assert.equal(icons.count, 1);
  const [x1, y1, x2, y2] = icons.matches[0].bounds;
  const canvas = page.locator("canvas");
  const rect = await canvas.boundingBox();
  await page.mouse.click(rect.x + rect.width * (x1 + x2) / (2 * frame.display.width),
    rect.y + rect.height * (y1 + y2) / (2 * frame.display.height));
  await page.locator("#back:disabled").waitFor({ timeout: 2000 });
  await page.locator("canvas.control").waitFor({ timeout: 10000 });
  await visible("icons");
  const shown = await canvas.screenshot({ type: "jpeg", quality: 95 });
  assert.ok(orangeCircle(shown), "The visible page must actually render the randomized target");
  await page.close();
  const deadline = Date.now() + 4000;
  while ((await session("status")).owner !== "paused") { assert.ok(Date.now() < deadline); await delay(100); }
  await session("resume");
  const shot = await pictureNow();
  const hit = orangeCircle(fs.readFileSync(path.join(directory, shot.images[0].file)));
  assert.ok(hit);
  const result = await act({ op: "click", ...hit, frame_id: shot.data.frame.frame_id, assert: { visible: text("selected:orange circle") } });
  assert.equal(result.data.effect_verified, true, JSON.stringify(result.data));
  await visible("selected:orange circle");
  const stats = await session("status");
  assert.ok(stats.video.visible_draws > 0 && stats.video.drawn > 0);
  t.diagnostic(JSON.stringify(stats.video));
  assert.equal((await session("stop")).stopped, true);
  stopped = true;
  assert.equal((await raw("job", { action: "wait", job_id: first.job_id })).data.error.code, "UI_FRAME_STALE");
});

test("cold action returns its receipt, then takeover during a press or drag prevents queued input and duplicate effects", async t => {
  const { target, raw, call, ui, visible, defer } = await start(t);
  const first = await raw("ui", { action: "act", smart: "frame", target, ...tap("TapBox"),
    assert: { visible: text("taps:1") } });
  assert.ok(first.data.effect_verified && first.data.job_id && first.data.session_id, JSON.stringify(first.data.error));
  assert.equal(first.data.progress.completed, 1);
  const { session_id, job_id } = first.data;
  const session = (session_op, extra) => ui({ action: "session", session_op, session_id, ...extra });
  defer(() => session("stop"));
  const result = await waitJob(call, first.data);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  assert.ok(result.frame.after_dispatch);
  const again = await raw("job", { action: "wait", job_id });
  assert.equal(again.data.frame.frame_id, result.frame.frame_id);
  assert.equal(again.images.length, 1);
  await visible("taps:1");

  const interrupt = async (gesture, expected, count) => {
    const plan = { action: "act", target, session_id, smart: "auto", steps: [gesture, tap("TapBox")],
      assert: { visible: text(`taps:${count + 1}`) } };
    const working = raw("ui", plan);
    const deadline = Date.now() + 9000;
    while ((await session("status")).executing?.stage !== "sent_unconfirmed") {
      assert.ok(Date.now() < deadline, "Gesture was not dispatched");
      await delay(75);
    }
    // Wait inside the gesture. An early takeover that merely interrupts
    // driver preparation would not exercise touch release.
    await delay(gesture.op === "long_click" ? 1450 : 520);
    const handoff = await session("takeover");
    const reply = await working;
    assert.equal(handoff.owner, "user");
    assert.equal(handoff.in_flight, false);
    assert.notEqual(handoff.touch_release, "unconfirmed");
    assert.equal(reply.data.passed, false, JSON.stringify(reply.data.error));
    assert.equal((await raw("ui", plan)).data.error.code, "RESOURCE_BUSY");
    await visible(expected);
    await visible(`taps:${count}`);
    assert.equal((await session("release")).owner, "paused");
    assert.equal((await raw("ui", plan)).data.error.code, "RESOURCE_BUSY");
    const resumed = await session("resume", { assert: { visible: text(expected) } });
    assert.equal(resumed.inputs_replayed, 0);
    assert.equal(resumed.pending.next, 1);
    const finish = await ui(plan);
    assert.equal(finish.effect_verified, true, JSON.stringify(finish.error));
    assert.deepEqual(finish.steps.map(step => step.i), [1]);
    await visible(expected);
    await visible(`taps:${count + 1}`);
  };
  await interrupt({ op: "long_click", selector: { key: "LongBox" }, duration_ms: 7500 }, "longs:1", 1);
  await interrupt({ op: "drag", selector: { key: "DragFrom" }, to: { key: "DragTo" }, speed: 400 }, "drags:1", 2);
});

test("cancelling a cold observation leaves the phone untouched and cannot yield an image", async t => {
  const { ui, call, raw, visible } = await start(t);
  const request = { action: "observe", smart: "frame", wait: 0, request_key: crypto.randomUUID() };
  const job = await ui(request);
  assert.ok(job.job_id && ["running", "queued"].includes(job.status));
  const duplicate = await ui(request);
  assert.equal(duplicate.job_id, job.job_id);
  assert.equal(duplicate.deduplicated, true);
  await call("job", { action: "cancel", job_id: job.job_id });
  const ended = await waitJob(call, job);
  assert.equal(ended.status, "cancelled", JSON.stringify(ended.error));
  const repeated = await raw("job", { action: "wait", job_id: job.job_id });
  assert.equal(repeated.images.length, 0);
  assert.equal(repeated.data.status, "cancelled");
  await visible("taps:0");
  const safe = await ui({ action: "act", smart: "auto", ...tap("TapBox"), assert: { visible: text("taps:1") } });
  assert.equal(safe.effect_verified, true);
  await visible("taps:1");
});

test("smart replay preserves the verified receipt across waits and revokes live evidence on EOF", async t => {
  const { target, call, ui, project, run: id, directory, defer, visible } = await start(t);
  const saved = await ui({ action: "act", smart: "auto", steps: [
    { op: "input", selector: { key: "Field" }, text: "sample42" },
    { op: "key", key: "back" }, tap("Submit"),
  ], assert: { visible: { key: "Echo", regex: { text: "^submitted:1:" } } }, save_flow: { project, id } });
  assert.ok(saved.effect_verified, JSON.stringify(saved.error));
  defer(() => call("ui_flow", { action: "delete", project, id }));
  await visible("submitted:1:sample42");
  const env = { DEVECO_STATE_DIR: path.join(directory, "state") };
  const host = connect(env);
  defer(() => host.close());
  await host.initialize();
  const input1 = "probe" + crypto.randomBytes(5).toString("hex");
  const replay = { action: "replay", target, project, id, smart: "frame", variables: { input1 }, request_key: crypto.randomUUID(), wait: 0 };
  const startJob = () => host.call("ui_flow", replay);
  const first = await startJob();
  assert.ok(first.data.job_id, first.data.error?.code);
  const job_id = first.data.job_id;
  assert.equal((await startJob()).data.job_id, job_id);
  const wait = { action: "wait", job_id, wait: 55000 };
  let reply = first;
  const { frame, session_id, result, status } = await waitJob(async (name, args) => {
    reply = await host.call(name, args);
    assert.equal(reply.isError, false, reply.data.error?.code);
    return reply.data;
  }, first.data);
  assert.equal(status, "succeeded", reply.data.error?.code);
  assert.equal(result.effect_verified, true);
  assert.equal(result.progress.completed, 3);
  assert.ok(frame?.after_dispatch && session_id, result.observation_error?.code);
  const image = reply.content.find(item => item.type === "image");
  assert.ok(image && Buffer.from(image.data, "base64").length === frame.image_bytes);
  const repeated = await host.call("job", wait);
  assert.equal(repeated.data.frame?.frame_id, frame.frame_id);
  assert.equal(repeated.content.find(item => item.type === "image")?.data === image.data, true);
  await visible(`submitted:1:${input1}`);
  const show = await host.call("ui", { action: "session", session_id, session_op: "show", interactive: true });
  assert.equal(show.isError, false);
  const ticket = new URL(show.data.url);
  assert.equal(ticket.hostname, "127.0.0.1");
  assert.equal((await fetch(ticket.origin, { signal: AbortSignal.timeout(5000) })).status, 200);
  await host.close();
  assert.doesNotMatch(host.stderr, /Cleanup failed|Cleanup deadline exceeded/);
  await assert.rejects(fetch(ticket.origin, { signal: AbortSignal.timeout(5000) }), e => e.cause?.code === "ECONNREFUSED");
  const db = fs.readFileSync(path.join(env.DEVECO_STATE_DIR, "state.db"));
  for (const secret of [input1, ticket.hash.slice(1), image.data.slice(0, 80)]) assert.equal(db.includes(secret), false);

  const next = connect(env);
  defer(() => next.close());
  await next.initialize();
  const expired = await next.call("job", wait);
  assert.equal(expired.data.error?.code, "UI_FRAME_STALE");
  assert.equal(expired.data.error.details.progress.completed, 3);
  assert.ok(!expired.content.some(item => item.type === "image"));
  assert.equal((await next.call("ui", { action: "session", session_id, session_op: "status" })).data.error?.code, "NOT_FOUND");
  await visible(`submitted:1:${input1}`);
});

const coordination = process.env.DEVECO_COORDINATION_DIR ?? path.join(os.homedir(), ".deveco-mcp", "coordination");
const profiles = () => fs.readdirSync(coordination).filter(name => /^decoder-[a-f0-9]{32}$/.test(name));

test("decoder loss revokes the old picture and reconnects for observation without replay", async t => {
  if (!["darwin", "linux"].includes(process.platform)) {
    t.skip("Verifying decoder ownership requires a Unix Chromium SingletonLock and ps");
    return;
  }
  const { target, client, ui, raw, call, visible, defer } = await start(t);
  const before = profiles();
  const proof = { visible: text("taps:1") };
  const receipt = await ui({ action: "act", smart: "frame", ...tap("TapBox"), assert: proof });
  const { session_id, job_id } = receipt;
  const session = (session_op, extra) => ui({ action: "session", session_id, session_op, ...extra });
  defer(() => session("stop"));
  const first = await waitJob(call, receipt);
  assert.ok(receipt.effect_verified && first.frame?.after_dispatch);
  const created = profiles().filter(name => !before.includes(name));
  assert.equal(created.length, 1);
  // Never select Chrome by name. Check the fresh profile, its lock, and
  // the direct parent with a dedicated Playwright pipe before signalling.
  const profile = path.join(coordination, created[0], "profile");
  const lock = path.join(profile, "SingletonLock");
  const owner = fs.readlinkSync(lock);
  const pid = Number(/-(\d+)$/.exec(owner)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  const command = execFileSync("ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], { encoding: "utf8" }).trim();
  assert.equal(Number(command.split(/\s+/)[0]), client.child.pid);
  assert.ok(command.includes("--remote-debugging-pipe") && command.includes("--user-data-dir=" + profile + " ") &&
    !command.includes("--type=") && fs.readlinkSync(lock) === owner);
  process.kill(pid, "SIGKILL");
  const deadline = Date.now() + 6000;
  while ((await session("status")).phase !== "disconnected") { assert.ok(Date.now() < deadline); await delay(100); }
  assert.equal((await session("status")).owner, "paused");
  assert.equal((await raw("job", { action: "wait", job_id })).data.error?.code, "UI_FRAME_STALE");
  const act = extra => raw("ui", { action: "act", target, session_id, smart: "auto", ...extra });
  assert.equal((await act(tap("TapBox"))).data.error?.code, "RESOURCE_BUSY");
  await visible("taps:1");
  const restored = await waitJob(call, await ui({ action: "observe", smart: "frame", session_id, wait: 0 }));
  assert.equal(restored.status, "succeeded", JSON.stringify(restored.error));
  assert.equal(restored.result.reconnects, 1);
  assert.notEqual(restored.frame.frame_id, first.frame.frame_id);
  assert.equal((await session("status")).owner, "paused");
  assert.equal((await session("resume", { assert: proof })).inputs_replayed, 0);
  const stale = await act({ op: "click", x: 1, y: 1, frame_id: first.frame.frame_id });
  assert.equal(stale.data.error?.code, "UI_FRAME_STALE");
  assert.equal(stale.data.error.details.action_sent, false);
  await visible("taps:1");
});

test("a dead video owner can be explicitly reconciled without replay or removing foreign forwards", async t => {
  const { target, directory, call, defer, visible } = await start(t);
  const initial = forwards(target);
  const before = profiles();
  const host = connect({ DEVECO_STATE_DIR: path.join(directory, "owner") });
  defer(() => host.close());
  await host.initialize();
  const resource = "ui-control:" + target;
  const owner_pid = host.child.pid;
  const find = async () => (await call("job", { action: "resources" })).find(x => x.resource === resource);
  const release = { action: "release_resource", resource, owner_pid };
  const request = async (name, args) => {
    const response = await host.call(name, args);
    assert.equal(response.isError, false, response.data.error?.code);
    return response.data;
  };
  const receipt = await request("ui", { action: "act", target, smart: "frame", ...tap("TapBox"),
    assert: { visible: text("taps:1") } });
  const result = await waitJob(request, receipt);
  assert.ok(receipt.effect_verified && result.frame?.after_dispatch);
  const session_id = receipt.session_id;
  const show = await request("ui", { action: "session", session_id, session_op: "show" });
  const origin = new URL(show.url).origin;
  assert.equal((await find()).pid, owner_pid);
  assert.equal((await host.call("job", release)).data.error?.code, "RESOURCE_BUSY");
  const owned = forwards(target).filter(line => !initial.includes(line));
  assert.equal(owned.length, 2);
  const created = profiles().filter(name => !before.includes(name));
  assert.equal(created.length, 1);
  assert.ok(fs.existsSync(path.join(coordination, created[0], "profile")));
  await visible("taps:1");
  const exit = once(host.child, "exit");
  assert.equal(host.child.kill("SIGKILL"), true);
  await exit;
  const abandoned = await find();
  assert.equal(abandoned.pid, owner_pid);
  assert.equal(abandoned.owner_alive, false);
  await visible("taps:1");
  const cleaned = await call("job", release);
  assert.equal(cleaned.effects_replayed, false);
  assert.deepEqual(cleaned.reconciled.sort(), ["agent", "screen"]);
  assert.equal(await find(), undefined);
  assert.deepEqual(forwards(target).sort(), initial.sort());
  assert.equal(profiles().includes(created[0]), false);
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(5000) }), e => e.cause?.code === "ECONNREFUSED");
  await visible("taps:1");
});

test("browser gestures use the resized canvas and a focused editor, and ignore cancelled or outside touches", async t => {
  const { call, client, ui, visible, defer } = await start(t);
  const receipt = await ui({ action: "act", smart: "frame", ...tap("TapBox"), assert: { visible: text("taps:1") } });
  const { frame, session_id } = await waitJob(call, receipt);
  assert.ok(frame?.after_dispatch);
  const session = session_op => ui({ action: "session", session_id, session_op });
  defer(() => session("stop"));
  const open = await viewerFactory(t, client, session_id, session, defer);
  const { page } = await open(true);
  const canvas = page.locator("canvas");
  const ready = () => page.locator("canvas.control").waitFor({ timeout: 15000 });
  await page.locator("#own").click();
  await ready();
  const at = async key => {
    const match = await ui({ action: "find", selector: { key } });
    assert.equal(match.count, 1);
    const [left, top, right, bottom] = match.matches[0].bounds;
    const rect = await canvas.boundingBox();
    return [rect.x + rect.width * (left + right) / 2 / frame.display.width,
      rect.y + rect.height * (top + bottom) / 2 / frame.display.height];
  };
  const first = await canvas.boundingBox();
  assert.ok(first.x > 12);
  await page.mouse.click(first.x - 8, first.y + 50);
  const tapBox = await at("TapBox");
  await page.mouse.move(...tapBox);
  await page.mouse.down();
  await page.setViewportSize({ width: 870, height: 720 });
  await page.waitForFunction(height => document.querySelector("canvas").getBoundingClientRect().height < height, first.height);
  await page.mouse.up();
  await visible("taps:1");
  const command = async (send, keyboard = false) => {
    if (!keyboard) await ready();
    await send();
    try {
      await page.locator("#back:disabled").waitFor({ timeout: 2000 });
      await page.locator("#back:enabled").waitFor({ timeout: 15000 });
      assert.doesNotMatch(await page.locator("#note").textContent(), /未确认|未发送/);
      if (!keyboard) await ready();
    } catch (e) {
      const status = await session("status");
      t.diagnostic(JSON.stringify({ note: await page.locator("#note").textContent(), owner: status.owner, phase: status.phase,
        waiting: status.busy, stage: status.executing?.stage, frames: status.video.frames }));
      throw e;
    }
  };
  const click = async key => {
    const point = await at(key);
    await command(() => page.mouse.click(...point));
  };
  const press = async (key, to) => {
    const from = await at(key), end = to && await at(to);
    await command(async () => {
      await page.mouse.move(...from);
      await page.mouse.down();
      await delay(800);
      if (end) await page.mouse.move(...end, { steps: 8 });
      await page.mouse.up();
    });
  };
  await press("LongBox");
  await visible("longs:1");
  await press("DragFrom", "DragTo");
  await visible("drags:1");
  await click("Field");
  assert.ok((await ui({ action: "assert", visible: { key: "Field", focused: true } })).passed);
  await page.locator("input").fill("Browser42");
  await command(() => page.locator("form button").click(), true);
  assert.ok((await ui({ action: "assert", visible: { key: "Field", ...text("Browser42") } })).passed);
  await command(() => page.locator("#back").click(), true);
  await click("Submit");
  await visible("submitted:1:Browser42");
  await visible("taps:1");
  await page.locator("#own").click();
  await page.getByText("已暂停", { exact: true }).waitFor({ timeout: 5000 });
  assert.equal((await session("status")).owner, "paused");
});

test("an independently owned UITest driver still responds during and after HOScrcpy control", async t => {
  const { target, call, ui, visible, defer } = await start(t);
  const scratch = workspace("uitest-peer");
  defer(scratch.remove);
  const { liveDriver, waitForIdle } = await importFixture(path.join(scratch.directory, "peer.mjs"), {
    stdin: { contents: 'export { liveDriver, waitForIdle } from "./src/domains/ui-agent.ts"', resolveDir: process.cwd() },
  });
  const agents = () => hdc("-t", target, "shell", "ps -A -o PID,ARGS").split(/\r?\n/)
    .filter(line => /^\s*\d+\s+uitest start-daemon /.test(line));
  assert.equal(agents().length, 0, "Use an idle phone for the independent UITest service");
  const peer = liveDriver(target);
  defer(() => peer.close());
  const probe = () => {
    const signal = AbortSignal.timeout(9000);
    return peer.run(signal, () => waitForIdle(target, 100, 4000, signal));
  };
  await probe();
  const original = agents(), ports = forwards(target);
  assert.equal(original.length, 1);
  assert.match(original[0], /deveco-agent-[a-f0-9]{16}\.so$/);
  const input = await ui({ action: "act", smart: "frame", ...tap("TapBox"), assert: { visible: text("taps:1") } });
  let stopped = false;
  const stop = () => ui({ action: "session", session_id: input.session_id, session_op: "stop" });
  defer(async () => { if (!stopped && input.session_id) await stop(); });
  const result = await waitJob(call, input);
  assert.ok(input.effect_verified && result.frame?.after_dispatch);
  assert.equal(agents().length, 2);
  assert.equal(forwards(target).length, ports.length + 2);
  await probe();
  await visible("taps:1");
  assert.ok((await stop()).stopped);
  stopped = true;
  assert.deepEqual(agents(), original);
  assert.deepEqual(forwards(target).sort(), ports.sort());
  await probe();
});
