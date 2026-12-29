import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { connect } from "../support/mcp.mjs";
import { workspace } from "../support/workspace.mjs";
import { allTools, validateCalls } from "../model/eval.mjs";

async function session(t, profile = "focused") {
  const { directory, remove } = workspace("discovery");
  const client = connect({ DEVECO_TOOL_PROFILE: profile, DEVECO_STATE_DIR: directory,
    DEVECO_CONFIG: undefined });
  t.after(async () => { try { await client.close(); } finally { remove(); } });
  await client.initialize();
  const tools = (await client.request("tools/list")).result.tools;
  const call = async (name, args) => {
    const result = await client.call(name, args);
    assert.equal(result.isError, false, JSON.stringify(result.data).slice(0, 400));
    return result.data;
  };
  return { client, call, tools, directory };
}

test("the loaded MCP version is discoverable without checking devices or claiming readiness", async t => {
  const { call, client } = await session(t);
  for (const query of ["只查当前 MCP 版本，不连接设备", "实际加载的 MCP 构建标识", "DevEco MCP version", "doctor.server.build_id"]) {
    const [match] = (await call("discover", { query })).matches;
    assert.equal(match.id, "doctor", query);
    assert.deepEqual(match.example, { server_only: true });
  }
  const lookup = async query => (await call("discover", { query })).matches[0];
  assert.equal((await lookup("项目 SDK 版本")).id, "project.info");
  assert.equal((await lookup("doctor")).example.server_only, undefined);
  assert.equal((await lookup("diagnose.symbolize")).id, "diagnose.symbolize");
  const manifest = JSON.parse(fs.readFileSync(new URL("../../dist/current.json", import.meta.url), "utf8"));
  const identity = await call("doctor", { server_only: true });
  assert.deepEqual(identity, { server: { version: manifest.version, build_id: manifest.input_hash, node: process.version } });
  for (const extra of [{ project: "/example" }, { target: "test" }, { video: true }, { remote: true }]) {
    const bad = await client.call("doctor", { server_only: true, ...extra });
    assert.equal(bad.data.error.code, "INVALID_INPUT");
  }
  assert.equal((await call("job", { action: "metrics" })).hdc_calls, 0);
});

for (const profile of ["focused", "full"]) test(profile + " discovery exposes every operation with complete fields and valid examples", async t => {
  const { tools, call } = await session(t, profile);
  const skills = new Set((await call("skills", { action: "list" })).skills.map(s => s.name));
  const ui = tools.find(t => t.name === "ui").inputSchema;
  assert.equal(JSON.stringify(ui).includes('"$ref"'), false);
  for (const key of ["selector", "hidden", "visible", "touch"]) assert.equal(ui.properties[key].type, "object");
  assert.equal(ui.properties.steps.items.properties.selector.properties.text.type, "string");
  assert.equal(Object.hasOwn(ui.properties, "options"), false);
  assert.equal(ui.properties.form_cases.type, "array");
  assert.equal(ui.properties.selector.properties.description.type, "string");
  assert.equal(ui.properties.selector.properties.exact, undefined);
  assert.ok(ui.properties.selector.properties.text_match.enum.includes("exact"));
  assert.deepEqual(ui.properties.smart.enum, ["auto", "frame"]);
  assert.equal(ui.properties.duration_ms.maximum, 60000);
  assert.equal(ui.properties.steps.items.properties.duration_ms.maximum, 30000);
  assert.ok(ui.properties.session_op.enum.includes("stop"));
  assert.equal(ui.properties.grant.additionalProperties, false);
  assert.deepEqual(ui.properties.grant.properties.scope.enum, ["once", "while_using", "always"]);
  for (const tool of tools) {
    if (tool.name === "discover") continue;
    const actual = allTools.find(t => t.name === tool.name);
    const properties = tool.inputSchema.properties;
    const inputKeys = Object.keys(properties).filter(k => k !== "view").sort();
    assert.deepEqual(inputKeys, Object.keys(actual.schema.shape).sort(), tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const action of properties.action?.enum ?? [""]) {
      const id = [tool.name,action].filter(Boolean).join(".");
      const result = await call("discover", { query: id });
      assert.equal(result.profile, profile);
      const [hit] = result.matches;
      assert.equal(hit.id, id);
      assert.ok(skills.has(hit.skill), id);
      const schema = hit.inputSchema, fields = schema.properties;
      const detailed = (await call("discover", { query: id, detail: true })).matches[0].inputSchema;
      assert.doesNotMatch(JSON.stringify(detailed), /"\$(?:ref|defs)"/, id);
      const { $defs = {}, ...compact } = schema;
      const used = new Set();
      const expanded = JSON.parse(JSON.stringify(compact), (_, value) => {
        if (!value?.$ref) return value;
        const { $ref, ...constraints } = value;
        assert.match($ref, /^#\/\$defs\/\w+$/, id);
        const key = $ref.split("/").at(-1);
        assert.ok(Object.hasOwn($defs, key), id);
        used.add(key);
        return { ...$defs[key], ...constraints };
      });
      assert.deepEqual(expanded, detailed, id);
      assert.deepEqual(used, new Set(Object.keys($defs)), id);
      if (id === "code.query") {
        assert.equal(fields.files.maxItems, 200);
        assert.ok(fields.file && hit.example.files.length);
        assert.match(fields.module.description, /exact module name.*omit file and files/);
        assert.match(hit.note, /file .* or files .*1-200/);
        assert.match(hit.note, /nonblank.*whole files.*host.*read-only/);
      }
      if (id === "ui.act") {
        assert.equal(fields.selector.$ref, "#/$defs/Selector");
        assert.equal(fields.steps.items.properties.selector.$ref, fields.selector.$ref);
        assert.equal(detailed.properties.selector.properties.text.type, "string");
        assert.deepEqual(schema.oneOf, [{ required:["op"] }, { required:["steps"] }]);
        assert.deepEqual(fields.assert.oneOf, [{ required:["visible"] }, { required:["hidden"] }]);
        assert.deepEqual(schema.if, { required: ["smart"] });
        assert.deepEqual(schema.then.not.anyOf.map(rule => rule.required[0]), ["wait", "request_key", "diff", "verify_change"]);
        assert.match(fields.wait.description, /Omit on smart act and steps/);
        assert.match(fields.verify_change.description, /Legacy single act/);
        assert.match(fields.steps.items.properties.direction.description, /up reveals later rows.*down searches later rows/);
        assert.match(fields.scroll_offset.description, /scroll_find only/);
        for (const props of [fields, fields.steps.items.properties]) {
          assert.match(props.duration_ms.description, /long_click only.*swipe use speed/);
          assert.equal(props.speed.minimum, 200);
          assert.equal(props.speed.maximum, 40000);
        }
        const { smart, steps, checkpoints, screenshots, assert: goal } = hit.example;
        assert.equal(smart, "auto");
        assert.ok(!fields.bundle && goal.visible.bundle && steps.every(s => s.selector.bundle === goal.visible.bundle));
        assert.ok(steps.filter(s => s.op === "click").length >= 2);
        assert.ok(steps.some(s => s.op === "wait" && s.selector && !s.ms));
        assert.ok(steps.every(s => s.selector.key !== goal.visible.key), "check a destination, not the entry");
        assert.ok(checkpoints.length >= 2 && checkpoints.every(i => i >= 0 && i < steps.length));
        assert.equal(screenshots, "all");
        for (const key of ["wait", "request_key", "grant", "save_flow"]) assert.ok(!(key in hit.example), key);
      }
      if (id === "job.read") {
        assert.ok(fields.job_id && !schema.required.includes("job_id"));
        assert.deepEqual(schema.oneOf, [{ required: ["artifact_id"] }, { required: ["artifact_ids"] }]);
        assert.equal(schema.if.properties.images.const, "changes");
        assert.deepEqual(schema.then.properties.artifact_ids, { minItems: 2, maxItems: 2 });
        assert.match(hit.note, /job_id.*same job/);
      }
      if (["ui.assert", "ui.tree", "ui.find"].includes(id)) {
        assert.ok(fields.session_id && !fields.smart);
        assert.deepEqual(schema.if, { required: ["session_id"] });
        assert.deepEqual(schema.then.not.anyOf, [{ required: ["window"] }, { required: ["display"] }]);
        if (id === "ui.tree") {
          assert.deepEqual(schema.then.properties, { refs: { const: false }, all_windows: { const: false } });
          assert.equal(schema.properties.offset.minimum, 0);
        }
        if (id === "ui.find") assert.deepEqual(schema.not, { required: ["selectors", "timeout_ms"] });
      }
      if (id === "ui.session") {
        assert.ok(!schema.required.includes("session_id"));
        assert.deepEqual(schema.anyOf, [{ required:["session_id"] },
          { required:["session_op","target"], properties:{ session_op:{ const:"status" } } }]);
        assert.equal(hit.example.session_op, "status");
        assert.ok(hit.example.target && !hit.example.session_id);
      }
      if (id === "ui.observe") {
        assert.equal(hit.example.smart, "frame");
        assert.ok(!fields.manual_setup && !fields.grant);
        assert.match(hit.note, /frame_mode=latest.*read_only/);
      }
      if (id === "job.wait") {
        assert.ok(hit.example.wait >= 30000 && hit.example.wait <= detailed.properties.wait.maximum);
        assert.match(hit.note, /same job_id.*status and result/);
      }
      if (id === "sign.verify") {
        assert.equal(fields.target.type, "string");
        assert.equal(fields.bundle.type, "string");
        assert.ok(!hit.example.target, "offline verification stays offline");
        assert.match(hit.note, /9568322.*target.*bundle.*cannot prove device trust/);
      }
      const keys = Object.keys(fields).filter(k => !["view","action"].includes(k));
      if (action) {
        assert.equal(fields.action.const, action);
        assert.deepEqual(keys.sort(), [...actual.params[action]].sort(), id);
      }
      if (id === "job.resources") assert.match(hit.note, /project:.*device:.*snapshot.*preview/);
      if (id === "job.release_resource") { assert.match(hit.note, /dead owner/); continue; }
      assert.ok(hit.example, id);
      for (const key of schema.required) assert.ok(Object.hasOwn(hit.example, key), id + " " + key);
      for (const key of Object.keys(hit.example)) assert.ok(Object.hasOwn(properties,key) && Object.hasOwn(fields,key), id + " " + key);
      const { failures } = validateCalls([{ tool:tool.name, arguments:hit.example }], tools);
      assert.deepEqual(failures, [], id + " " + JSON.stringify(failures));
    }
  }
});

test("intent search distinguishes tasks and narrows nested operation enums", async t => {
  const { call } = await session(t);
  for (const [query, expected] of Object.entries({
    "流程体检":"ui_flow.check", "快速滑动掉帧":"ui.perf", "工程结构":"code.map", "谁调用这个函数":"code.query", "代码影响范围":"code.impact",
    "应用一次手动补丁":"run.patch", "移除手动热修复补丁":"run.reset_patch", "停止 hvigor 守护进程":"project.stop_daemon",
    "批量查找多个控件":"ui.find", "点击后检查两个控件":"ui.act",
    "操作手机":"ui.act", "连续操作手机":"ui.act", "多步操作后检查是否可见":"ui.act",
    "旧版本里的登录路线读不了了，帮我修好它并检查":"ui_flow.migrate",
    "只预览迁移哪些旧流程，不要回放":"ui_flow.migrate",
    "改完以后在真机上复测并回到收藏页":"run.build_run",
    "新导航在确认两次后自动保存步骤":"ui.act",
    "检查变化页面的源码并只预览受影响的布局":"project.verify",
    "帮我建立验收清单，逐项留证":"ui.test_start",
    "结束验收前看看有没有漏项和待审":"ui.test_finish",
    "审看对应步骤的原图并记录视觉结论":"ui.review",
    "设备被占用，等它空闲":"job.resources",
    "工程被占用，等待工程锁":"job.resources",
    "打断点看点击时的局部变量":"code.debug",
    "比较两次滑动的帧率、卡顿和样本可信度":"device.compare_perf",
    "画面已经变化了，不能重发旧坐标":"ui.observe",
    "只看屏幕找出没标签的按钮":"ui.observe",
    "点设置，再点主题，确认深色选项出现":"ui.act", "依次打开三个页面，各留一张图":"ui.act",
    "点搜索框填个北京再选第一个":"ui.act", "从首页到详情，每页截张图看看":"ui.act",
    "几个按钮都没字，先看画面":"ui.observe", "等保存按钮出来就行":"ui.assert",
    "列出这页的控件层级，别截图":"ui.tree", "给我截图和界面树":"ui.observe",
    "点开设置后闪退":"diagnose.crash", "等页面加载好再点击按钮并检查结果":"ui.act",
    "等待控件出现":"ui.assert", "查看截图和控件树":"ui.observe", "看图操作手机":"ui.observe",
    "点开没有文字的图标":"ui.observe", "点击后出现权限弹窗":"ui.observe", "查看某个按钮能不能点":"ui.find",
    "登录华为开发者账号":"auth.login", "查看已安装应用":"device.app", "只查看当前页面布局":"ui.layout",
    "根据画面判断下一步":"ui.observe", "看图点击没文字的图标":"ui.observe", "查看手机动态画面":"ui.observe",
    "只看权限弹窗，不要授权也不要点击":"ui.observe", "点击之后截图失败":"ui.observe",
    "不要操作手机只看当前页面":"ui.observe", "查看会话状态":"ui.session", "结束投屏":"ui.session",
    "退出这次投屏":"ui.session", "退出开发者账号":"auth.logout", "只查当前已安装应用，不要启动":"device.app",
    "长按某个控件":"ui.act", "从工具栏滑到顶部":"ui.act", "双击按钮":"ui.act",
    "在手机上输入内容并点登录":"ui.act", "滑动列表查找无文字图标":"ui.observe", "打开个人中心后返回首页":"ui.act",
    "退出华为开发者登录":"auth.logout", "查一下设备上安装了哪些应用":"device.app",
    "反复进入同一个页面":"ui_flow.list", "查找已经保存的导航路径":"ui_flow.list",
    "查看已保存流程的步骤和断言":"ui_flow.show", "检查已有流程是否可以迁移":"ui_flow.check",
    "工程里存了哪些路线":"ui_flow.list", "查看已保存流程中的登录步骤":"ui_flow.show",
    "只查保存的路线是否可以重走":"ui_flow.check", "流程回放失败":"ui_flow.check",
    "把存好的登录流程再跑一遍":"ui_flow.replay", "执行已存路线":"ui_flow.replay",
    "再跑一次上次保存的构建":"project.build", "再跑一遍单元测试":"project.test",
    "只编译不安装":"project.build", "打包后安装到真机":"run.build_run",
    "编译出安装包就行":"project.build", "只打一个调试版的应用包":"project.build",
    "走一遍注册流程，每走一步都截张图":"ui.act", "看当前界面结构就行":"ui.tree",
    "把之前存的那套操作再跑一遍":"ui_flow.replay", "预览小屏和大屏效果":"project.preview",
    "对比一下本地的 before.png 和 after.png":"ui.visual",
    "项目编译失败，帮我看下错误":"diagnose.build", "等待编译任务完成后显示结果":"job.wait",
    "登录开发者账号并配置工程路径":"auth.login",
    "旧版流程不兼容":"ui_flow.check", "回放已保存操作":"ui_flow.replay", "结束路径录制":"ui_flow.stop",
    "保存操作路径":"ui.act", "删除操作路径":"ui_flow.delete", "录制操作路径":"ui_flow.record",
    "等待编译完成":"job.wait", "继续等原来的任务":"job.wait", "调试签名安装失败 9568322":"sign.verify",
    "do not click, inspect the screen":"ui.observe", "multi-step phone interaction":"ui.act", "wait for a control":"ui.assert",
    "真机部署":"run.build_run", "堆快照":"device.profile", "内存泄漏":"device.memory", "compare scroll performance":"device.compare_perf",
    "查看 a_894de12580c0aa11":"job.read", "分析采样制品 a_894de12580c0aa11 的热点":"diagnose.stack",
    "调试会话采集3秒CPU样本":"code.debug", "cpu_profile":"code.debug", "cpu_session":"ui.act", "批量点击同时采样CPU":"ui.act",
    "离线分析 hidebug CPU 采样 JSON":"diagnose.stack", "真机采集应用冷启动 CPU 热点":"device.profile",
    "白屏闪退":"diagnose.crash", "崩溃日志":"diagnose.crash", "jscrash":"diagnose.crash", "cppcrash":"diagnose.crash",
    "栈回溯":"diagnose.crash", "原生崩溃符号化 ELF 偏移地址":"diagnose.symbolize",
    "我有一份崩溃日志，想判断是 ArkTS 出错还是原生崩溃，并根据堆栈定位源码，先了解怎么做。":"diagnose.crash",
    "核对 SDK 签名":"code.lsp", "查官网文档":"knowledge.search",
    "页面还原":"project.export_page", "本地单元测试":"project.test", "本地技能对比":"skills.compare", "查看工具耗时":"job.metrics",
    "查找按钮源码":"ui.inspector", "ui action=act":"ui.act", "模拟定位":"device.location", "冷启动太慢":"device.profile",
    "查看手机界面树":"ui.tree", "点击登录按钮":"ui.act", "登录开发者账号":"auth.login", "检查按钮是否可见":"ui.assert",
    "运行应用":"run.build_run", "停止运行应用":"run.stop", "启动已安装应用":"run.launch", "启动应用后闪退":"diagnose.crash",
    "运行增量验收":"project.verify", "查看设备列表":"device.list", "签名设备列表":"sign.devices",
    "回滚知识库":"knowledge.rollback", "还原页面设计稿":"project.export_page", "撤回热补丁":"run.reset_patch",
    "先别登录，查看当前开发者账号":"auth.status", "装已有安装包，不用编译":"run.deploy",
    "只看登录按钮是否可见，不要点击":"ui.assert", "截图保存，暂不点击或输入":"ui.screenshot",
    "不要运行应用，先查按钮源码":"ui.inspector", "click login button":"ui.act",
    "检查多个页面布局，异常时截图":"ui.act", "批量看图":"job.read", "多页面预览":"project.preview",
    "帮我优化首页布局":"project.preview", "检查所有页面的深色模式":"project.preview",
    "修改首页样式后在电脑上看效果":"project.preview", "preview pages in dark mode":"project.preview",
    "修改公共组件后检查引用它的页面":"project.verify", "验证新项目的页面":"project.verify",
    "check pages affected by my edits":"project.verify", "修改 ArkUI 页面后验证受影响的页面":"project.verify",
    "仅列出改动影响的文件":"code.impact", "只检查语法错误，不运行应用":"code.check",
    "在真机上从首页点进设置再打开主题，检查每一步布局":"ui.act", "检查手机当前页面是否越界":"ui.layout",
    "检查真机当前页面与背景页的跨层重叠":"ui.layout",
    "看看之前保存的几张截图":"job.read", "已有截图，只看差异，别再操作手机":"job.read",
    "放大 a_894de12580c0aa11 的左上角":"job.read",
    "ArkUI 本地预览":"project.preview", "预览页面":"project.preview", "导入页面":"project.import_page",
    "不连接手机，预览页面":"project.preview", "别点击，只列出设备":"device.list", "模拟器":"emulator.list", "模拟器电量":"emulator.scenario",
  })) {
    const { matches } = await call("discover", { query });
    assert.equal(matches[0].id, expected, query);
    const exact = (await call("discover", { query: expected })).matches[0];
    assert.ok(exact.inputSchema, query);
    assert.deepEqual(matches[0].example, exact.example, query);
    if (query === "ui action=act") assert.deepEqual(matches[0], exact);
    else assert.deepEqual(matches[0].required, exact.inputSchema.required, query);
    assert.ok(matches.slice(1).every(m => !m.inputSchema && !m.example));
  }
  for (const query of ["只编译不安装", "编译出安装包就行", "只生成安装包", "帮我打个包，别装到手机"]) {
    const { matches } = await call("discover", { query, limit: 8 });
    assert.equal(matches[0].id, "project.build", query);
    assert.ok(!matches.some(m => m.id.startsWith("run.")), query);
  }
  const brief = await call("discover", { query: "点击登录按钮" });
  assert.ok(brief.matches.every(hit => !hit.inputSchema));
  const full = await call("discover", { query: "点击登录按钮", detail: true });
  assert.deepEqual(full.matches.map(m => m.id), brief.matches.map(m => m.id));
  assert.equal(full.matches[0].inputSchema.properties.selector.properties.text.type, "string");
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length);
  for (const query of ["不要点击登录按钮", "不运行应用", "do not click"]) {
    assert.deepEqual((await call("discover", { query })).matches, [], query);
  }
  for (const query of ["能不能回放旧流程", "流程回放失败", "重跑单元测试", "再跑一次上次保存的构建"]) {
    const { matches } = await call("discover", { query, limit:8 });
    assert.ok(matches.every(m => m.id !== "ui_flow.replay"), query);
  }
  for (const query of ["只看权限弹窗，不要授权", "只读检查旧版流程，不要回放或删除", "只看登录按钮是否可见，不要点击"]) {
    const { matches } = await call("discover", { query, limit:8 });
    assert.ok(matches.length, query);
    assert.ok(!matches.some(m => /^(ui\.act|ui_flow\.(record|stop|delete|replay)|device\.scenario|auth\.login|run\..+)$/.test(m.id)), query);
  }
  for (const [query, skill] of Object.entries({
    "连续操作手机":"hmos-ui-verification", "批量看图":"hmos-ui-verification",
    "批量点击同时采样CPU":"hmos-performance", "调试会话采集3秒CPU样本":"hmos-performance",
    "验证新项目的页面":"hmos-test-design", "调试签名安装失败 9568322":"deveco-mcp-workflow",
    "点开设置后闪退":"hmos-runtime-fix-skill", "预览页面":"hmos-arkui-develop-skill", "页面还原":"hmos-design-to-arkui",
  })) assert.equal((await call("discover", { query })).matches[0].skill, skill, query);
  const phone = await call("discover", { query:"操作手机", limit:8 });
  assert.ok(!phone.matches.some(m => ["ui_flow.record","ui_flow.stop","ui_flow.delete"].includes(m.id)));
  const design = await call("discover", { query:"我有一份本地 HTML 设计稿，要转换成鸿蒙 ArkUI，想知道该准备什么、如何保证视觉检查有效。" });
  assert.equal(design.matches[0].id, "project.export_page");
  assert.ok(design.matches.some(m => m.id === "ui.visual"));
  const displays = await call("discover", { query:"屏幕密度和刷新率" });
  assert.equal(displays.matches[0].id, "ui.displays");
  assert.equal(displays.matches[0].example.all, true);
  const symbolize = await call("discover", { query:"diagnose.symbolize" });
  assert.match(symbolize.matches[0].inputSchema.properties.file.description, /ELF/);
  const [app] = (await call("discover", { query:"device.app" })).matches;
  assert.match(app.note, /foreground with target only.*applications\[\]\.bundle.*info with bundle/);
  assert.ok(app.inputSchema.properties.bundle && app.inputSchema.properties.operation.enum.includes("info"));
  for (const query of ["查看已安装应用", "只查已安装应用，不查看前台"])
    assert.equal((await call("discover", { query })).matches[0].example.operation, "list");
  const { matches } = await call("discover", { query:"device.profiler" });
  assert.deepEqual(matches[0].inputSchema.properties.operation.enum, ["info","status","clear_cache"]);
  const details = (await call("discover", { query:"code", detail:true, limit:2 })).matches;
  assert.equal(details.length, 2);
  assert.ok(details.every(hit => hit.inputSchema));
  assert.deepEqual((await call("discover", { query:"nothingmatchesthis" })).matches, []);
});

test("foreground discovery and validation exclude project and bundle before any device access", async t => {
  const { call, client, tools } = await session(t);
  const expected = { action:"app", operation:"foreground", target:"<device>" };
  for (const query of ["device.app operation=foreground", "device action=app operation=foreground project bundle",
    "查看当前前台应用", "检查项目包名是否在前台", "foreground app"]) {
    const [hit] = (await call("discover", { query, detail:!query.startsWith("device.") })).matches;
    assert.equal(hit.id, "device.app", query);
    assert.deepEqual(hit.example, expected, query);
    assert.match(hit.note, /no bundle\/project.*applications\[\]\.bundle/);
    const { properties } = hit.inputSchema;
    assert.equal(properties.operation.const, "foreground");
    assert.deepEqual(Object.keys(properties).sort(), ["action","operation","target","view"]);
    assert.deepEqual(hit.inputSchema.required.sort(), ["action","operation"]);
  }
  const plan = args => validateCalls([{ tool:"device", arguments:args }], tools).failures;
  assert.deepEqual(plan(expected), []);
  for (const extra of [{ project:"/demo" }, { bundle:"com.example" }, { project:"/demo", bundle:"com.example" }]) {
    const args = { ...expected, ...extra };
    assert.equal(plan(args).length, 1);
    const { error, discover } = (await client.call("device", args)).data;
    assert.equal(error.code, "INVALID_INPUT");
    assert.deepEqual(error.details.not_used, Object.keys(extra));
    assert.deepEqual(error.details.accepted_for_action.sort(), ["operation","target"]);
    assert.match(error.hint, /Nothing was executed.*operation=foreground.*target only.*applications\[\]\.bundle/);
    assert.equal(discover.query, "device.app operation=foreground");
  }
  const info = { ...expected, operation:"info", bundle:"com.example" };
  assert.deepEqual(plan(info), []);
  const invalid = (await client.call("device", { ...info, project:"/demo" })).data;
  assert.equal(invalid.error.code, "INVALID_INPUT");
  assert.doesNotMatch(invalid.error.hint, /foreground/);
  assert.equal(invalid.discover.query, "device.app");
  assert.equal((await call("job", { action:"metrics" })).hdc_calls, 0);
});

test("named Skills resolve to their own built-in read, without confusing management or exclusions", async t => {
  const { call } = await session(t);
  const { skills } = await call("skills", { action:"list" });
  assert.ok(skills.length);
  for (const { name } of skills) {
    for (const query of [name, "读取内置 " + name + " 的指导内容，不安装。", "读 " + name + " 不安装", "skills.read name=" + name, "read built-in Skill " + name]) {
      const [hit] = (await call("discover", { query })).matches;
      assert.equal(hit.id, "skills.read", query);
      assert.equal(hit.skill, name);
      assert.deepEqual(hit.example, { action:"read", name });
      assert.equal(hit.skill_read, undefined);
    }
  }
  for (const [query, id] of Object.entries({
    "比较本地 hmos-performance 和内置的差异":"skills.compare", "查看已安装的 hmos-performance 本地副本":"skills.compare",
    "从市场安装 hmos-performance":"skills.install",
    "只导出 hmos-performance":"skills.export", "卸载 hmos-performance":"skills.uninstall",
    "使用 hmos-performance 比较两次滑动帧率":"device.compare_perf",
    "hmos-performance-unknown":"skills.list", "读取内置 hmos-not-bundled":"skills.list", "skills.read name=unknown":"skills.list",
    "读取 hmos-test-design 和 hmos-performance":"skills.list",
  })) {
    const [hit] = (await call("discover", { query })).matches;
    assert.equal(hit.id, id, query);
    if (id.startsWith("skills.")) assert.equal(hit.skill_read, undefined);
    if (id === "skills.export" || id === "skills.compare") assert.deepEqual(hit.example.names, ["hmos-performance"]);
  }
  for (const query of ["不要读取 hmos-performance", "不读 hmos-performance", "do not read hmos-performance"]) {
    assert.deepEqual((await call("discover", { query })).matches, [], query);
  }
});

test("only the leading workflow offers a callable built-in Skill read", async t => {
  const { call } = await session(t);
  for (const [query,name] of Object.entries({
    "code.debug op=attach":"hmos-arkui-develop-skill", "改完部署后回到主题页":"deveco-mcp-workflow",
    "修复旧路线":"hmos-ui-verification", "learn_flow":"hmos-ui-verification", "建立验收清单":"hmos-test-design",
    "比较两次滑动的帧率":"hmos-performance", "点开设置后闪退":"hmos-runtime-fix-skill", "页面还原":"hmos-design-to-arkui",
  })) {
    const [hit, ...rest] = (await call("discover", { query, detail:true })).matches;
    assert.equal(hit.skill, name, query);
    assert.deepEqual(hit.skill_read, { tool:"skills", action:"read", name }, query);
    const { tool, ...args } = hit.skill_read;
    assert.equal((await call(tool,args)).name, name);
    assert.ok(rest.every(m => !m.skill_read));
  }
  for (const query of ["device.list","ui.tree","ui.assert","job.wait","skills.list","skills.compare"]) {
    assert.equal((await call("discover", { query })).matches[0].skill_read, undefined, query);
  }
});

test("saved originals stay offline and changes use exactly two image artifacts", async t => {
  const { call, tools } = await session(t);
  const generic = (await call("discover", { query:"job.read" })).matches[0];
  for (const [query, images] of Object.entries({
    "只根据指定原图判断，原图缺失时说明无法确认":null, "只核对已有图，不拍新的":null,
    "留存的两张截图只看有变化的区域":"changes", "compare saved screenshots":"changes",
    "只看两张已存原图中的变化区域":"changes", "查看两张原图":"originals", "以两张图为准判断权限弹窗变化":"changes",
    "请只查看点开设置后的两张已存原图的变化区域":"changes",
  })) {
    const { matches } = await call("discover", { query });
    const [hit] = matches;
    assert.equal(hit.id, "job.read", query);
    assert.equal(hit.skill, "hmos-ui-verification", query);
    assert.ok(matches.every(m => !m.id.startsWith("ui.")));
    assert.deepEqual(hit.required, generic.inputSchema.required);
    assert.match(hit.note, /missing originals/);
    if (images) {
      assert.equal(hit.example.images, images);
      assert.equal(hit.example.artifact_ids.length, 2);
      assert.notEqual(hit.example.artifact_ids[0], hit.example.artifact_ids[1]);
      assert.equal(hit.example.artifact_id, undefined);
      assert.equal(hit.skill_read.name, hit.skill);
    } else assert.deepEqual(hit.example, generic.example);
    assert.deepEqual(validateCalls([{ tool:hit.tool, arguments:hit.example }],tools).failures, []);
  }
  for (const [query,id] of Object.entries({
    "手机当前画面截一张原图":"ui.screenshot", "截图保存原图":"ui.screenshot", "对应步骤的原图记录视觉结论":"ui.review",
    "对比本地原图 before.png 和 after.png":"ui.visual", "对比两张本地 PNG 原图":"ui.visual",
    "做一份验收清单，点 List 后检查 Rows，复核刚到达的同一张原图并结案":"ui.test_start",
    "先建立验收清单，依次打开两个页面并各留一张原图，核对遗漏并结案":"ui.test_start",
    "连续打开两个页面并各留一张原图":"ui.act", "按原图把本地 HTML 设计稿还原成 ArkUI":"project.export_page",
    "按已有设计稿导入页面并检查原图":"project.import_page",
  })) assert.equal((await call("discover", { query })).matches[0].id, id, query);
});

test("built-in navigation and deployment examples use the live argument contracts without dispatch", async t => {
  const { tools, call } = await session(t);
  const cases = [
    ["hmos-ui-verification", "ui", ["act","observe"]],
    ["deveco-mcp-workflow", "run", ["build_run"]],
    ["hmos-arkui-develop-skill", "project", ["preview"]],
  ];
  for (const [name, tool, actions] of cases) {
    const { content } = await call("skills", { action:"read", name });
    const inputs = Array.from(content.matchAll(/```json\n([\s\S]*?)\n\s*```/g), m => JSON.parse(m[1]));
    for (const action of actions) assert.ok(inputs.some(input => input.action === action), name + " " + action);
    const { failures } = validateCalls(inputs.map(input => ({ tool, arguments:input })), tools);
    assert.deepEqual(failures, [], name);
    if (tool === "ui") {
      const batch = inputs.find(i => i.action === "act");
      assert.ok(batch.smart === "auto" && batch.assert.visible && batch.steps.length > 1 && batch.checkpoints.length > 1);
      const observe = inputs.find(i => i.action === "observe");
      assert.equal(observe.smart, "frame");
      assert.match(content, /frame_mode=latest.*frame.read_only=true/);
      assert.match(content, /session_op=stop/);
    }
    if (tool === "run") {
      const run = inputs.find(i => i.action === "build_run");
      assert.ok(run.smart === "auto" && run.then_flow && run.assert.visible);
      assert.match(content, /9568322.*sign verify/);
    }
  }
});

test("UI rejects unsafe frame combinations and misplaced job fields before resolving a target", async t => {
  const { client } = await session(t);
  const tap = { action: "act", op: "click", selector: { key: "Open" } };
  const misplaced = await client.call("ui", { ...tap, bundle: "com.example", smart: "auto", wait: 100, verify_change: true });
  assert.deepEqual(misplaced.data.error.details.not_used, ["bundle"]);
  assert.match(misplaced.data.error.hint, /Nothing was executed.*steps\[\].selector.*foreground app.*wait.*verify_change/);
  for (const extra of [{ verify_change: true }, { diff: false }]) {
    const result = await client.call("ui", { ...tap, smart: "auto", ...extra, target: "unused-target" });
    assert.equal(result.data.error?.code, "INVALID_INPUT");
    assert.match(result.data.error.message, /Omit verify_change and diff.*steps \+ assert.visible/);
  }
  for (const args of [
    { ...tap, wait: 0 }, { ...tap, request_key: "single-tap" }, { ...tap, smart: "auto", wait: 2000 },
    { action: "act", smart: "frame", op: "long_click", x: 5, y: 10, duration_ms: 1000, wait: 0 },
    { action: "act", smart: "auto", op: "long_click", selector: tap.selector, duration_ms: 30001 },
    { action: "act", steps: [{ op: "long_click", selector: tap.selector, duration_ms: 30001 }] },
    { action: "act", steps: [{ op: "scroll_start", selector: tap.selector, timeout_ms: 38001 }] },
    { action: "act", smart: "auto", op: "scroll", selector: tap.selector, direction: "up", scroll_offset: 50 },
    { action: "act", smart: "auto", steps: [{ op: "scroll", selector: tap.selector, direction: "up", scroll_offset: 50 }] },
    { action: "observe", frame_mode: "latest" }, { action: "observe", smart: "frame", frame_mode: "latest", refs: true },
  ]) {
    const result = await client.call("ui", { ...args, target: "unused-target" });
    assert.equal(result.data.error?.code, "INVALID_INPUT", JSON.stringify(result.data));
    assert.equal(result.data.discover.query, "ui." + args.action);
  }
});

test("retired options, reserved and misplaced keys are rejected before dispatch. Metrics omit caller data", async t => {
  const { client, call } = await session(t);
  const secret = "private-test-123";
  for (const options of [null, [], { action:"clear" }, { options:{} }, { view:"full" }, { target:secret },
    { constructor:"x" }, JSON.parse('{"__proto__":123}'), { wait:1 }, { unknown:1 }]) {
    const invalid = await client.call("device", { action:"list", target:secret, options });
    assert.equal(invalid.data.error.code, "INVALID_INPUT");
    assert.equal(invalid.data.discover.query, "device.list");
  }
  const hiddenWrite = await client.call("device", {action:"sqlite",sql:"DELETE FROM t",db:":memory:",options:{write:true}});
  assert.equal(hiddenWrite.data.error.code, "INVALID_INPUT");
  assert.deepEqual(hiddenWrite.data.error.details.unknown, ["options"]);
  for (const action of ["constructor","__proto__",secret]) {
    assert.equal((await client.call("device",{action})).data.error.code, "INVALID_INPUT");
  }
  assert.equal((await client.call("code",{action:"map",view:"unlimited"})).data.error.code, "INVALID_INPUT");
  for (let i=0;i<2;i++) await call("device", {action:"profiler",operation:"status"});
  const stats = await call("job",{action:"metrics"});
  assert.equal(stats.calls, 17);
  assert.ok(stats.server.rss_bytes > 0 && stats.server.heap_used_bytes > 0);
  for (const cache of Object.values(stats.worker_caches)) assert.equal(cache.active, 0);
  assert.equal((await call("job", { action: "release_idle" })).scope, "current MCP process");
  assert.equal(stats.invalid_inputs, 15);
  assert.equal(stats.repeated_requests, 1);
  assert.ok(stats.p95_ms >= stats.p50_ms && stats.content_bytes > 0);
  assert.doesNotMatch(JSON.stringify(stats), /private-test-123|constructor|__proto__|digest|target/);
  assert.equal(stats.operations.find(x=>x.operation==="device.profiler").errors,0);
});

test("summary paging has no gaps and explicit top-level limits win", async t => {
  const { directory:project, call, client } = await session(t);
  fs.mkdirSync(path.join(project,"AppScope"));
  fs.mkdirSync(path.join(project,"entry/src/main/ets"), { recursive:true });
  fs.writeFileSync(path.join(project,"build-profile.json5"), '{app:{products:[{name:"default"}]},modules:[{name:"entry",srcPath:"entry"}]}');
  fs.writeFileSync(path.join(project,"AppScope/app.json5"), '{app:{bundleName:"com.example.demo"}}');
  fs.writeFileSync(path.join(project,"entry/src/main/module.json5"), '{module:{type:"entry"}}');
  for (let i=0; i<12;i++) fs.writeFileSync(path.join(project,"entry/src/main/ets",i+".ets"), "function sample() {}");
  const args = { action:"query", project, query:"sample" };
  const first = await call("code", {...args,view:"summary",include_code:true});
  assert.equal(first.hits.length,5);
  assert.equal(first.next_offset,5);
  const next = await call("code", {...args,view:"summary",offset:first.next_offset,limit:8,include_code:true});
  const full = await call("code", {...args,view:"full",include_code:true});
  assert.equal(full.hits.length,12);
  assert.deepEqual([...first.hits,...next.hits], full.hits);
  const files = [full.hits.at(-1).file, full.hits[0].file];
  const selected = await call("code", { ...args, files, view:"summary" });
  assert.deepEqual(selected.hits.map(hit => hit.file), files);
  const scoped = await call("code", { ...args, module: "entry", view: "full", include_code: true });
  assert.deepEqual(scoped.hits, full.hits);
  for (const invalid of [{ files: [] }, { files: Array(201).fill(files[0]) }, { files, file: "entry" }, { files, fix: true },
    { module: "unknown" }, { module: "entry", files }, { module: "entry", file: "entry" }]) {
    const result = await client.call("code", { ...args, ...invalid });
    assert.equal(result.data.error?.code, "INVALID_INPUT");
  }
});

test("Skill comparison is read-only and does not reveal local edits", async t => {
  const { directory, call } = await session(t);
  const root = path.join(directory,"skills");
  const compare = async () => (await call("skills",{action:"compare",path:root})).differences;
  assert.ok((await compare()).every(s => s.state === "missing"));
  assert.ok(!fs.existsSync(root));
  await call("skills",{action:"export",path:root});
  assert.ok((await compare()).every(s => s.state === "identical"));
  const file = path.join(root,"hmos-performance","SKILL.md");
  fs.appendFileSync(file,"private-note");
  const changed = (await compare()).filter(s=>s.state==="different");
  assert.deepEqual(changed.map(s=>s.name),["hmos-performance"]);
  assert.doesNotMatch(JSON.stringify(changed),/private-note/);
  assert.ok(fs.readFileSync(file,"utf8").endsWith("private-note"));
});

test("API scan refuses empty, mixed, or unsupported scopes before opening a project", async t => {
  const { client } = await session(t);
  const project = path.resolve("nonexistent-scan-fixture");
  for (const args of [{ files: [] }, { modules: [] }, { files: ["a.ets"], modules: ["entry"] }, { files: ["a.ets", "unknown.ts"] }]) {
    const result = await client.call("code", { action: "api_scan", project, ...args });
    assert.equal(result.data.error.code, "INVALID_INPUT");
    assert.match(result.data.error.message, /API scan/);
  }
});

test("retired wrappers and selector aliases cannot reach a device under either profile", async t => {
  for (const profile of ["focused", "full"]) {
    const { client } = await session(t, profile);
    for (const args of [{ action: "assert", options: { visible: { key: "ready" } } },
      { action: "assert", visible: { text: "Ready", exact: true } },
      { action: "act", steps: [{ op: "click", selector: { text: "Ready", exact: false } }] }]) {
      const r = await client.call("ui", args);
      assert.equal(r.data.error.code, "INVALID_INPUT");
      assert.match(r.data.error.message, /options|exact/);
    }
  }
});

test("smart control rejects unbound arguments before device access and fails closed on missing sessions", async t => {
  const { client } = await session(t);
  const session_id = "38cd3875-37d6-4313-8224-fc97ab0c67df";
  const grant = { source: "user", bundle: "test.app", scope: "once", permission: "ohos.permission.CAMERA", expires_at: 123 };
  for (const args of [
    { action: "session", session_op: "stop" }, { action: "session", session_id, session_op: "status", interactive: true },
    { action: "session", session_id, session_op: "release", assert: { visible: { key: "ignored" } } },
    ...[{ smart: "auto" }, { manual_setup: true }, { grant }, { wait: 0 }, { window: 1 }, { display: 0 }].map(extra =>
      ({ action: "assert", session_id, visible: { key: "ignored" }, ...extra })),
    { action: "observe", smart: "auto", manual_setup: true },
    { action: "observe", grant }, { action: "tree", smart: "frame" }, { action: "observe", smart: "auto", display: 1 },
    { action: "act", op: "click", x: 1, y: 1, smart: "frame", frame_id: session_id },
    { action: "act", smart: "auto", op: "key", key: "back", manual_setup: true, grant },
    { action: "act", smart: "auto", op: "key", key: "back", grant: { ...grant, source: "inferred" } },
  ]) {
    const answer = await client.call("ui", args);
    assert.equal(answer.data.error?.code, "INVALID_INPUT", JSON.stringify(args));
  }
  const expired = await client.call("ui", { action: "session", session_id, session_op: "status" });
  assert.equal(expired.data.error.code, "NOT_FOUND");
  const expiredRead = await client.call("ui", { action: "assert", session_id, visible: { key: "ignored" } });
  assert.equal(expiredRead.data.error?.code, "NOT_FOUND");
});

test("explicit operations keep their own contract when queried with misplaced fields", async t => {
  const { call } = await session(t);
  for (const [id, queries] of Object.entries({
    "ui.act": ["ui.act bundle", "ui.act wait", "ui.act verify_change", "ui act smart=auto", "ui action=act bundle=com.example.app wait=0",
      "ui.act bundle, wait, verify_change", "ui.act smart=auto, verify_change=true"],
    "ui.observe": ["ui.observe manual_setup", "ui observe manual_setup=false", "ui.observe manual_setup 不要点击", "ui observe manual_setup, do not click"],
    "ui.assert": ["ui.assert visible hidden"],
    "project.build": ["project.build request_key wait=45000"],
  })) {
    const exact = await call("discover", { query: id });
    for (const query of queries) assert.deepEqual(await call("discover", { query }), exact, query);
  }
  for (const query of ["ui.activity wait", "ui.act waiting", "ui.act ui.observe", "ui.act wait, ui.observe smart=frame"]) {
    const { matches } = await call("discover", { query });
    assert.ok(matches.length > 1 && !matches[0].inputSchema, query);
  }
  for (const query of ["不要 ui.act wait", "别用 ui.act", "do not ui.act"]) {
    assert.deepEqual((await call("discover", { query })).matches, [], query);
  }
});

test("UI waits distinguish an input sequence from a read-only condition or a job", async t => {
  const { call } = await session(t);
  for (const [query, expected] of Object.entries({
    "点击后等待控件出现":"ui.act", "点击登录后等待控件出现":"ui.act", "点击按钮后等弹窗消失":"ui.act", "等待控件出现再点击按钮":"ui.act",
    "等待弹窗消失":"ui.assert", "不要点击，等待弹窗消失":"ui.assert", "只读检查，等待控件出现":"ui.assert", "不要点击只等弹窗消失":"ui.assert",
    "ui.act 不要点击，只看当前页面":"ui.observe", "点击后等待权限弹窗消失":"ui.observe",
    "点开后等授权弹框出现":"ui.observe", "只看之前保存的权限弹窗截图":"job.read",
    "等待弹窗消失后闪退":"diagnose.crash", "等待原任务完成":"job.wait",
  })) {
    const { matches } = await call("discover", { query });
    assert.equal(matches[0].id, expected, query);
    assert.ok(!matches[0].inputSchema, query);
  }
});

test("debug op discovery narrows accepted parameters and teaches session handoff before dispatch", async t => {
  const { client, call, tools } = await session(t);
  const [general] = (await call("discover", { query: "code.debug" })).matches;
  const ops = general.inputSchema.properties.op.enum;
  assert.ok(ops.includes("attach") && ops.includes("break_add") && ops.includes("resume"));
  for (const op of ops) {
    const [hit] = (await call("discover", { query: "code.debug op=" + op })).matches;
    const detailed = (await call("discover", { query: "code action=debug op=" + op, detail: true })).matches[0];
    const { properties, required } = hit.inputSchema;
    assert.equal(properties.op.const, op);
    assert.deepEqual(Object.keys(detailed.inputSchema.properties), Object.keys(properties));
    assert.equal(hit.example.op, op);
    assert.equal(Object.hasOwn(properties, "wait"), ["start", "events"].includes(op));
    assert.equal(Object.hasOwn(properties, "skip_build"), op === "start");
    assert.equal(required.includes("session_id"), !["attach","start","status"].includes(op));
    assert.ok(Object.keys(hit.example).every(key => Object.hasOwn(properties, key)));
    assert.ok(required.every(key => Object.hasOwn(hit.example, key)));
    if (op === "attach") {
      assert.ok(required.includes("target"));
      assert.deepEqual(hit.inputSchema.anyOf, [{ required: ["project"] }, { required: ["bundle"] }]);
    }
    if (op === "cpu_profile") {
      assert.equal(properties.thread.const, 0);
      assert.equal(detailed.inputSchema.properties.thread.const, 0);
    }
    if (op === "break_add") assert.ok(required.includes("file") && required.includes("line"));
    const { failures } = validateCalls([{ tool: "code", arguments: hit.example }], tools);
    assert.deepEqual(failures, [], op);
  }
  for (const args of [
    { op:"attach", project:"/absent", target:"unused", wait:5000, skip_build:true },
    { op:"attach", bundle:"com.example.app" },
    { op:"attach", bundle:"com.example.app", target:"unused", module:"entry" },
    { op:"break_add", session_id:"unknown", line:3 },
    { op:"resume", target:"unused", session_id:"unknown" },
    { op:"vars", project:"/absent", session_id:"unknown" },
    { op:"events" }, { op:"status", thread:1 }, { op:"cpu_profile", session_id:"unknown", thread:1 },
  ]) {
    const r = await client.call("code", { action:"debug", ...args });
    assert.equal(r.data.error.code, "INVALID_INPUT", JSON.stringify(r.data));
    if (args.wait) assert.match(JSON.stringify(r.data.error), /attach.*(skip_build|wait).*Accepted/);
  }
});
