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
    DEVECO_CONFIG: path.join(directory, "no-config.json") });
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
  assert.equal(!!ui.properties.options, profile === "focused");
  assert.equal(!!ui.properties.form_cases, profile === "full");
  for (const tool of tools) {
    if (tool.name === "discover") continue;
    const actual = allTools.find(t => t.name === tool.name);
    const properties = tool.inputSchema.properties;
    for (const action of properties.action?.enum ?? [""]) {
      const id = [tool.name,action].filter(Boolean).join(".");
      const result = await call("discover", { query: id });
      assert.equal(result.profile, profile);
      const [hit] = result.matches;
      assert.equal(hit.id, id);
      assert.ok(skills.has(hit.skill), id);
      const schema = hit.inputSchema, fields = schema.properties;
      const options = fields.options?.properties ?? {};
      const keys = Object.keys({ ...fields, ...options }).filter(k => !["options","view","action"].includes(k));
      if (action) {
        assert.equal(fields.action.const, action);
        assert.deepEqual(keys.sort(), [...actual.params[action]].sort(), id);
      }
      if (id === "job.release_resource") { assert.match(hit.note, /dead owner/); continue; }
      assert.ok(hit.example, id);
      for (const key of schema.required) assert.ok(Object.hasOwn(hit.example, key), id + " " + key);
      for (const key of fields.options?.required ?? []) assert.ok(Object.hasOwn(hit.example.options, key), id + " " + key);
      for (const key of Object.keys(hit.example)) assert.ok(Object.hasOwn(properties,key) && Object.hasOwn(fields,key), id + " " + key);
      for (const key of Object.keys(hit.example.options ?? {})) assert.ok(Object.hasOwn(options,key), id + " " + key);
      const { failures } = validateCalls([{ tool:tool.name, arguments:hit.example }], tools);
      assert.deepEqual(failures, [], id + " " + JSON.stringify(failures));
    }
  }
});

test("intent search distinguishes tasks and narrows nested operation enums", async t => {
  const { call } = await session(t);
  for (const [query, expected] of Object.entries({
    "快速滑动掉帧":"ui.perf", "工程结构":"code.map", "谁调用这个函数":"code.query", "代码影响范围":"code.impact",
    "真机部署":"run.build_run", "堆快照":"device.profile", "内存泄漏":"device.memory", "compare scroll performance":"device.compare_perf",
    "白屏闪退":"diagnose.crash", "崩溃日志":"diagnose.crash", "jscrash":"diagnose.crash", "cppcrash":"diagnose.crash",
    "栈回溯":"diagnose.crash", "原生崩溃符号化 ELF 偏移地址":"diagnose.symbolize",
    "我有一份崩溃日志，想判断是 ArkTS 出错还是原生崩溃，并根据堆栈定位源码，先了解怎么做。":"diagnose.crash",
    "核对 SDK 签名":"code.lsp", "查官网文档":"knowledge.search",
    "页面还原":"project.export_page", "本地单元测试":"project.test", "本地技能对比":"skills.compare", "查看工具耗时":"job.metrics",
    "查找按钮源码":"ui.inspector", "ui action=act":"ui.act", "模拟定位":"device.location", "冷启动太慢":"device.profile",
  })) {
    const { matches } = await call("discover", { query });
    assert.equal(matches[0].id, expected, query);
    assert.ok(matches[0].inputSchema);
    assert.ok(matches.slice(1).every(m => !m.inputSchema));
  }
  const design = await call("discover", { query:"我有一份本地 HTML 设计稿，要转换成鸿蒙 ArkUI，想知道该准备什么、如何保证视觉检查有效。" });
  assert.equal(design.matches[0].id, "project.export_page");
  assert.ok(design.matches.some(m => m.id === "ui.visual"));
  const displays = await call("discover", { query:"屏幕密度和刷新率" });
  assert.equal(displays.matches[0].id, "ui.displays");
  assert.equal(displays.matches[0].example.options.all, true);
  const symbolize = await call("discover", { query:"diagnose.symbolize" });
  assert.match(symbolize.matches[0].inputSchema.properties.file.description, /ELF/);
  const { matches } = await call("discover", { query:"device.profiler" });
  assert.deepEqual(matches[0].inputSchema.properties.operation.enum, ["info","status","clear_cache"]);
  const details = (await call("discover", { query:"code", detail:true, limit:2 })).matches;
  assert.equal(details.length, 2);
  assert.ok(details.every(hit => hit.inputSchema));
  assert.deepEqual((await call("discover", { query:"nothingmatchesthis" })).matches, []);
});

test("options reject ambiguous, reserved and misplaced keys before dispatch. Metrics omit caller data", async t => {
  const { client, call } = await session(t);
  const secret = "private-test-123";
  for (const options of [null, [], { action:"clear" }, { options:{} }, { view:"full" }, { target:secret },
    { constructor:"x" }, JSON.parse('{"__proto__":123}'), { wait:1 }, { unknown:1 }]) {
    const invalid = await client.call("device", { action:"list", target:secret, options });
    assert.equal(invalid.data.error.code, "INVALID_INPUT");
    assert.equal(invalid.data.discover.query, "device.list");
  }
  const hiddenWrite = await client.call("device", {action:"sqlite",sql:"DELETE FROM t",db:":memory:",options:{write:true}});
  assert.match(hiddenWrite.data.error.message,/top level/);
  for (const action of ["constructor","__proto__",secret]) {
    assert.equal((await client.call("device",{action})).data.error.code, "INVALID_INPUT");
  }
  assert.equal((await client.call("code",{action:"map",view:"unlimited"})).data.error.code, "INVALID_INPUT");
  for (let i=0;i<2;i++) await call("device", {action:"profiler",operation:"status"});
  const stats = await call("job",{action:"metrics"});
  assert.equal(stats.calls, 17);
  assert.equal(stats.invalid_inputs, 15);
  assert.equal(stats.repeated_requests, 1);
  assert.ok(stats.p95_ms >= stats.p50_ms && stats.content_bytes > 0);
  assert.doesNotMatch(JSON.stringify(stats), /private-test-123|constructor|__proto__|digest|target/);
  assert.equal(stats.operations.find(x=>x.operation==="device.profiler").errors,0);
});

test("summary paging has no gaps, explicit limits win and flat v4 calls still work", async t => {
  const { directory:project, call } = await session(t);
  fs.mkdirSync(path.join(project,"AppScope"));
  fs.mkdirSync(path.join(project,"entry/src/main/ets"), { recursive:true });
  fs.writeFileSync(path.join(project,"build-profile.json5"), '{app:{products:[{name:"default"}]},modules:[{name:"entry",srcPath:"entry"}]}');
  fs.writeFileSync(path.join(project,"AppScope/app.json5"), '{app:{bundleName:"com.example.demo"}}');
  fs.writeFileSync(path.join(project,"entry/src/main/module.json5"), '{module:{type:"entry"}}');
  for (let i=0; i<12;i++) fs.writeFileSync(path.join(project,"entry/src/main/ets",i+".ets"), "function sample() {}");
  const args = { action:"query", project, query:"sample" };
  const first = await call("code", {...args,view:"summary",options:{include_code:true}});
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
