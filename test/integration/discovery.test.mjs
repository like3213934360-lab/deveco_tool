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
      if (id === "ui.act") {
        assert.equal(fields.selector.$ref, "#/$defs/Selector");
        assert.equal(fields.steps.items.properties.selector.$ref, fields.selector.$ref);
        assert.equal(detailed.properties.selector.properties.text.type, "string");
      }
      const keys = Object.keys(fields).filter(k => !["view","action"].includes(k));
      if (action) {
        assert.equal(fields.action.const, action);
        assert.deepEqual(keys.sort(), [...actual.params[action]].sort(), id);
      }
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
    "看看之前保存的几张截图":"job.read", "已有截图，只看差异，别再操作手机":"job.read",
    "compare saved screenshots":"job.read", "放大 a_894de12580c0aa11 的左上角":"job.read",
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
  const brief = await call("discover", { query: "点击登录按钮" });
  assert.ok(brief.matches.every(hit => !hit.inputSchema));
  const full = await call("discover", { query: "点击登录按钮", detail: true });
  assert.deepEqual(full.matches.map(m => m.id), brief.matches.map(m => m.id));
  assert.equal(full.matches[0].inputSchema.properties.selector.properties.text.type, "string");
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length);
  for (const query of ["不要点击登录按钮", "不运行应用", "do not click"]) {
    assert.deepEqual((await call("discover", { query })).matches, [], query);
  }
  const design = await call("discover", { query:"我有一份本地 HTML 设计稿，要转换成鸿蒙 ArkUI，想知道该准备什么、如何保证视觉检查有效。" });
  assert.equal(design.matches[0].id, "project.export_page");
  assert.ok(design.matches.some(m => m.id === "ui.visual"));
  const displays = await call("discover", { query:"屏幕密度和刷新率" });
  assert.equal(displays.matches[0].id, "ui.displays");
  assert.equal(displays.matches[0].example.all, true);
  const symbolize = await call("discover", { query:"diagnose.symbolize" });
  assert.match(symbolize.matches[0].inputSchema.properties.file.description, /ELF/);
  const { matches } = await call("discover", { query:"device.profiler" });
  assert.deepEqual(matches[0].inputSchema.properties.operation.enum, ["info","status","clear_cache"]);
  const details = (await call("discover", { query:"code", detail:true, limit:2 })).matches;
  assert.equal(details.length, 2);
  assert.ok(details.every(hit => hit.inputSchema));
  assert.deepEqual((await call("discover", { query:"nothingmatchesthis" })).matches, []);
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
  const { directory:project, call } = await session(t);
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
});
