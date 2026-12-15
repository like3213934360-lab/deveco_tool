import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { importFixture } from "../support/bundle.mjs";
import { temporaryDirectory } from "../support/workspace.mjs";
const work = temporaryDirectory("agreements"), bundle = path.join(work, "agreements.mjs");
const { agreementAction, onboardingAction, automaticResult, resolveAgreements, permissionDecision } = await importFixture(bundle, { entryPoints: [path.resolve("src/domains/agreements.ts")] });
after(() => fs.rmSync(work, { recursive: true, force: true }));
const n = (i, text, type = "Text", extra = {}) => ({ i, parent: null, text, type, rect: { x1: 0, y1: i * 50, x2: 400, y2: i * 50 + 40 }, window: "front", bundle: "arbitrary.app", visible: true, checked: null, ...extra });
const dialog = (body, accept, extra = {}) => [n(0, body), n(1, "不同意", "Button"), n(2, accept, "Button", extra)];
test("agreement recognition is independent of app names, ids and onboarding provider", () => {
  for (const [body, button] of [
    ["请阅读并接受用户协议和隐私政策", "同意"], ["欢迎使用地图，请阅读服务条款", "同意并继续"],
    ["首次启动相机，请阅读隐私声明", "接受"], ["Please read our privacy policy and terms of use", "Agree"],
    ["请仔细阅读上述声明，点击“同意”，即表示您知悉并同意我们向您提供本应用服务。", "同意"],
    ["License agreement for a development tool", "Accept the agreement"], ["Please read our terms of service", "Agree & Continue"],
    ["权限请求：允许应用访问相机", "允许"], ["Camera permission: access to your camera", "Allow"],
    ["Location access permission for this application", "Allow only while using the app"],
    ["是否允许地图获取您的位置？", "仅在使用期间"], ["Allow Recorder to record audio?", "Allow once"],
  ]) assert.equal(agreementAction(dialog(body, button)).node.i, 2, `${body} / ${button}`);
});
test("negative, ordinary, consequential, disabled and unrelated-window controls are not accepted", () => {
  for (const button of ["不同意", "暂不同意", "Decline", "Disagree", "Agree to purchase", "同意并支付", "同意删除", "Continue", "允许并支付"])
    assert.equal(agreementAction(dialog("隐私政策与用户协议 terms of service", button)), undefined, button);
  assert.equal(agreementAction(dialog("Ordinary document", "Accept")), undefined);
  assert.equal(agreementAction(dialog("Ordinary request", "Allow")), undefined);
  assert.equal(agreementAction(dialog("隐私政策和服务协议", "同意", { enabled: false })), undefined);
  const other = dialog("隐私政策和服务协议", "Agree"); other[2].window = "chat"; assert.equal(agreementAction(other), undefined);
  assert.equal(agreementAction([n(0, "A chat message: terms of service"), n(1, "Agree", "TextInput")]), undefined);
  assert.equal(agreementAction([n(0, "A chat message: terms of service"), n(1, "Agree", "TextInput", { clickable: true })]), undefined);
});
test("a denial selected on its parent row or adjacent radio is not changed automatically", () => {
  const prompt = [n(0, "Access to your camera requires permission"), n(1, "Allow", "Button")];
  for (const choice of ["row", "radio", "label"]) {
    const page = [...prompt, n(2, "", "Row", { selected: choice === "row" }),
      n(3, "Don't allow", "Text", { parent: 2, selected: choice === "label" }),
      n(4, "", "Radio", { parent: 2, checked: choice === "radio" })];
    assert.equal(agreementAction(page), undefined, choice);
    page[1].window = page[0].window = "independent";
    assert.equal(agreementAction(page).node.i, 1);
    page[1].window = page[0].window = "front";
  }
});

test("checkbox then Continue and a second differently named agreement are handled in one bounded loop", async () => {
  const first = [n(0, "用户协议和隐私政策"), n(1, "我已阅读并同意用户协议", "Checkbox", { checked: false }), n(2, "Continue", "Button", { enabled: false })];
  const checked = first.map((v) => ({ ...v, ...(v.i === 1 ? { checked: true } : v.i === 2 ? { enabled: true } : {}) }));
  const second = dialog("Another application's license agreement", "Accept").map((v) => ({ ...v, bundle: "another.app" }));
  const frames = [checked, second, []], clicks = [];
  const result = await resolveAgreements(first, { read: async () => frames.shift(), click: async (node) => clicks.push(node.i) });
  assert.deepEqual(clicks, [1, 2, 2]); assert.equal(result.accepted.length, 3); assert.deepEqual(result.nodes, []);
});
test("unchanged consent is not clicked twice and cancellation sends no decision", async () => {
  const initial = dialog("用户协议和隐私政策", "同意"); let clicks = 0;
  await assert.rejects(resolveAgreements(initial, { read: async () => initial, click: async () => clicks++ }), (e) => e.code === "UI_AGREEMENT_BLOCKED"); assert.equal(clicks, 1);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(resolveAgreements(initial, { read: async () => initial, click: async () => clicks++ }, controller.signal)); assert.equal(clicks, 1);
});
test("a delayed unrelated agreement is handled without repeating the original action", async () => {
  const frames = [[], dialog("请阅读服务条款和隐私政策", "同意"), []];
  let clicks = 0;
  const result = await resolveAgreements([], { settleMs: 1000, read: async () => { await new Promise((r) => setTimeout(r, 10)); return frames.shift() ?? []; }, click: async () => clicks++ });
  assert.equal(clicks, 1); assert.equal(result.accepted.length, 1);
});

const setup = (title = "请选择中文键盘布局", selected = true) => [n(0, title), n(1, "26键", "Radio", { checked: selected }), n(2, "9键", "Radio", { checked: false }), n(3, "下一步", "Button")];
test("generic setup preserves selected defaults across unrelated languages and products", () => {
  for (const title of ["请选择中文键盘布局", "选择应用主题", "请选择界面语言", "Choose your keyboard layout", "Select your display mode", "初始设置", "First-time setup"]) {
    const nodes = setup(title);
    assert.equal(onboardingAction(nodes).node.i, 3, title);
    assert.match(onboardingAction(nodes).text, /26键/);
    assert.equal(nodes[1].checked, true);
    assert.equal(nodes[2].checked, false);
  }
  const nested = setup(); nested[3] = n(3, "", "Button"); nested.push(n(4, "下一步", "Text", { parent: 3 }));
  assert.equal(onboardingAction(nested).node.i, 3);
});
test("welcome and feature tours support completion or explicit skipping without selecting preferences", () => {
  for (const [title, button] of [["欢迎使用开发工具", "开始使用"], ["新功能介绍", "我知道了"], ["Feature tour", "Done"], ["Getting started", "Continue"]])
    assert.equal(onboardingAction([n(0, title), n(1, button, "Button")]).node.i, 1);
  assert.equal(onboardingAction([n(0, "新手教程"), n(1, "下一步", "Button"), n(2, "跳过引导", "Button")]).node.i, 2);
  const defaults = [n(0, "初始设置"), n(1, "启用提示音", "Switch", { checked: false }), n(2, "完成", "Button")];
  assert.equal(onboardingAction(defaults).node.i, 2); assert.equal(defaults[1].checked, false);
});
test("business next buttons, missing defaults, sensitive forms and unrelated windows are untouched", () => {
  for (const nodes of [
    setup("订单信息"), setup("请选择中文键盘布局", false),
    [...setup(), n(4, "订阅付费服务")], [...setup(), n(4, "登录账户")],
    [...setup(), n(4, "用户协议和隐私政策")], [...setup(), n(4, "允许应用访问相机")],
    [...setup(), n(4, "", "TextInput")], [...setup(), n(4, "完成", "Button")],
    setup().map((v) => v.i === 3 ? { ...v, enabled: false } : v),
    setup().map((v) => v.i === 3 ? { ...v, visible: false } : v),
    setup().map((v) => v.i === 3 ? { ...v, window: "other" } : v),
    setup().map((v) => v.i === 3 ? { ...v, bundle: "other" } : v),
  ]) assert.equal(onboardingAction(nodes), undefined, JSON.stringify(nodes));
});
test("mixed consent, setup defaults and feature tours finish once and report separate evidence", async () => {
  const initial = dialog("请阅读服务条款和隐私政策", "同意");
  const frames = [setup(), setup("选择应用主题"), [n(0, "新功能介绍"), n(1, "完成", "Button")], []], clicks = [];
  const result = await resolveAgreements(initial, { read: async () => frames.shift(), click: async (node) => clicks.push(node.i) });
  assert.deepEqual(clicks, [2, 3, 3, 1]);
  const report = automaticResult(result.accepted);
  assert.equal(report.agreements_accepted.length, 1); assert.equal(report.onboarding_completed.length, 3);
  assert.deepEqual(automaticResult(report), report);
});
test("unchanged or cyclic guides fail without repeating a sent click", async () => {
  const initial = setup(); let clicks = 0;
  await assert.rejects(resolveAgreements(initial, { read: async () => initial, click: async () => clicks++ }), (e) => e.code === "UI_ONBOARDING_BLOCKED" && e.details.onboarding_completed.length === 1);
  assert.equal(clicks, 1);
  const frames = [setup("选择应用主题"), initial]; clicks = 0;
  await assert.rejects(resolveAgreements(initial, { read: async () => frames.shift(), click: async () => clicks++ }), (e) => e.code === "UI_ONBOARDING_BLOCKED");
  assert.equal(clicks, 2);
});
test("slow guide transitions are observed again without another click", async () => {
  const initial = setup(), frames = [initial, initial, [n(0, "新功能介绍"), n(1, "完成", "Button")], []], clicks = [];
  const result = await resolveAgreements(initial, { read: async () => frames.shift(), click: async (node) => clicks.push(node.i) });
  assert.deepEqual(clicks, [3, 1]); assert.equal(result.accepted.length, 2);
});
test("guide chains are bounded and configuration independently controls consent and onboarding", async () => {
  let page = 0, clicks = 0;
  const guide = () => [n(0, `新手教程 ${page++}`), n(1, "下一步", "Button")];
  await assert.rejects(resolveAgreements(guide(), { read: async () => guide(), click: async () => clicks++ }), (e) => e.code === "UI_ONBOARDING_BLOCKED");
  assert.equal(clicks, 8);
  for (const [nodes, options] of [[setup(), { onboarding: false }], [dialog("请阅读服务条款和隐私政策", "同意"), { agreements: false }]]) {
    const result = await resolveAgreements(nodes, { ...options, read: async () => [], click: async () => assert.fail("disabled handler clicked") });
    assert.deepEqual(result.accepted, []);
  }
});

test("smart grants are explicit, one app and one exact permission and duration", () => {
  const app = "arbitrary.app", system = "com.ohos.permissionmanager";
  const grant = { source: "user", bundle: app, permission: "ohos.permission.CAMERA", scope: "once", expires_at: 6000 };
  const decide = (nodes, fields) => permissionDecision(nodes, { ...grant, ...fields }, 5000);
  const prompt = (body = "允许访问相机吗？", button = "仅本次允许") =>
    [n(1, body), n(2, "不允许", "Button"), n(3, button, "Button", { clickable: true })];
  const nodes = prompt();
  assert.equal(decide(nodes).node, nodes[2]);
  assert.equal(permissionDecision(nodes).allowed, false);
  for (const invalid of [{ bundle: "other" }, { scope: "always" }, { permission: "ohos.permission.LOCATION" },
      { source: "recording" }, { expires_at: 5000 }, { expires_at: 605001 }])
    assert.equal(decide(nodes, invalid).allowed, false);
  for (const button of ["使用时允许", "始终允许", "允许", "Allow all"])
    assert.equal(decide(prompt(undefined, button)).allowed, false, button);
  for (const body of ["允许访问相机和麦克风", "是否允许获取位置", "允许访问相机及其他权限", "允许访问相机并付款",
      "Allow camera and files", "Allow camera, notifications", "Camera permission and privacy agreement"])
    assert.equal(decide(prompt(body)).allowed, false, body);
  const native = nodes.map(node => ({ ...node, bundle: system }));
  assert.equal(decide(native).reason, "requester_unverified");
  native[0].attributes = { requestingBundle: app, permissionName: grant.permission };
  assert.equal(decide(native).node, native[2]);
  for (const bundle of ["another.permissionmanager", "com.ohos.permissionmanager.other", "example.grantpermission"]) {
    const imitation = native.map(node => ({ ...node, bundle }));
    assert.equal(decide(imitation).reason, "requester_unverified");
  }
  native[1].attributes = { requestBundleName: "different.app" };
  assert.equal(decide(native).allowed, false);
  for (const extra of [{ checked: true }, { selected: true }])
    assert.equal(decide([nodes[0], { ...nodes[1], ...extra }, nodes[2]]).allowed, false);
  for (const extra of [{ enabled: false }, { covered_by: { node: 9 } }, { window: "behind" }])
    assert.equal(decide([...nodes.slice(0, 2), { ...nodes[2], ...extra }])?.allowed ?? false, false);
  assert.equal(decide([...nodes, { ...nodes[2], i: 4 }]).allowed, false);
  assert.equal(decide([...nodes, ...nodes.map(node => ({ ...node, window: "other" }))]).allowed, false);
  assert.equal(decide(dialog("用户协议及隐私政策", "同意")).allowed, false);
  assert.equal(decide([n(1, "ordinary screen")]), undefined);
});
