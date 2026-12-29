---
name: deveco-mcp-workflow
description: 鸿蒙 DevEco 工程的环境检查、编译签名、真机部署、热更新、连续操作手机、回到指定页面或联动多项验证。按目标选择 MCP 调用并核对任务结果。
---

# DevEco MCP 工作流

`project preview` 表示调用 `project`，传顶层 `action="preview"`。工程用绝对路径，沿用用户指定的产品、设备和团队，有歧义才问。只读任务不启动、安装、回放或改配置。

## 按目标选入口

| 用户要看什么 | 首选操作 |
| --- | --- |
| 环境、入口、工程结构 | 环境未知或异常用 `doctor`。声明用 `project entries`，结构用 `code map`，符号或资源用 `code query` |
| 页面样式、尺寸、主题 | 电脑上用 `project preview`，多个场景合为 `variants` 和 `images=overview`。连续改码用 `session=refresh`。参见 `hmos-arkui-develop-skill` |
| 共用组件改动、新工程 | `project verify` 本地诊断并预览注册页。限定范围用 `files` 或 `changed_only=true base=HEAD`。只问影响用 `code impact`，静态候选需要另验 |
| 逻辑或验收计划 | `project test kind=local`。Instrument 会清数据，需明确授权。已有计划先审查再用 `project verify plan=...`。参见 `hmos-test-design` |
| 编译、安装或启动 | 编译用 `project build`，保留默认 `preflight=true`。安装启动用 `run build_run`。先看 `preflight.scope` 和 `source_scope`。无改动、命中缓存、热更新未执行检查时如实说明。只在用户要求全量或另有未覆盖文件时补 `code check`。已有安装包用 `run deploy`。崩溃先看 `crash.source`，参见 `hmos-runtime-fix-skill` |
| 真机连续操作 | 已知路径一次 `ui act smart=auto steps=[...]`，用最终 `assert` 验证目标页独有控件。每步自动等目标，沿途验布局才加 `checkpoints`。看图决策用 `ui observe smart=frame`。参见 `hmos-ui-verification` |
| 只查现状或旧图 | 前台用 `device app operation=foreground`，只传 `target`，核对返回的 `applications[].bundle`。当前控件用 `ui assert` 或 `ui find selectors=[...]`。已有截图用 `job read artifact_ids=[...]`，前后同尺寸图加 `images=changes`，局部用单个 `artifact_id` 和 `crop` |
| 掉帧、启动、内存、设计还原 | 性能用 `hmos-performance`，HTML 导入与视觉校准用 `hmos-design-to-arkui` |

## 反复部署与回放

- `run build_run` 核对实际 `path` 和选择原因。要求完整部署用 `run_mode=full`。有热更新基线可用 `run patch` 或 `run reset_patch`。安装失败先查实际状态。遇到 9568322 用 `sign verify` 传实际 `file`、原 `target` 和预期 `bundle` 核对签名资料。不能据此断定设备信任，不自行换机、卸载或云签名。
- 反复进同一页面或看到 `suggest` 时先用 `ui_flow list project=<root> query=<目标>`。无命中时去掉关键词查看清单。旧版或无效项先 `check` 看迁移预览，不自动改文件。`show` 核对应用、步骤、变量、授权和断言。`restart` 会重启，`attach` 从当前页继续。
- 已核对流程才用 `ui_flow replay smart=auto` 和 `variables`。部署后回到目标页则把流程合进同一次 `run build_run`，必需变量用 `flow_variables`。仅有最终断言也可用 `smart=auto`。例中换成实际工程、设备、流程和目标控件。

```json
{"action":"build_run","project":"/workspace/Demo","target":"<device>","smart":"auto","then_flow":"open-theme","assert":{"visible":{"key":"theme-picker"}},"wait":45000}
```

- 有权保存时，从启动页执行首次 `ui act` 就带 `steps`、`assert` 和 `save_flow={project:"/workspace/Demo",id:"open-theme"}`，核对 `saved_flow`。勿为保存立即重走。`snapshot=true` 首次会写基线。
- 智能操作遇到协议或权限不明时停止。仅用户明确授权应用、权限和范围才在支持的操作传 `grant`。勿切换到可能自动接受协议的普通操作。

## 看完整回执

- `queued` 或 `running` 用原 `job_id` 调 `job action=wait wait=45000` 直至终态，不重提任务。`project` 中只有 `test` 接受 `timeout_ms`，长构建也用 `wait`。`wait` 的单位是毫秒，`45000` 最多等 45 秒，提前完成会立即返回。`needs_input` 先查 `job status` 和已发生的操作。检查 `status` 和 `result`，验收还看 `result.verdict`、`result.coverage`。分开报告构建、安装、启动、界面和业务证据。
- 保留错误详情、`progress`、`after`、断言、`suggest` 和返回的 ID，勿截断后猜测。流程失败时应用可能已启动，取图失败只补观察，输入不明先核实。部署后分别看 `result.flow` 和 `result.assert`。`session_closed=true` 表示该步已释放会话，无需再查。已返回的 `session_id` 沿用到结束，用 `ui session session_op=stop` 关闭投屏。
- 需要完整制品用 `job read` 加 `grep` 或游标分页。排查重复调用用 `job metrics`。API 查 `knowledge search/read` 和 SDK 声明。C/C++ 编译数据库用 `project build task=compileNative`。
- 参数已知直接调用。选型不清用 `discover query=<目标>`，查精确参数用 `discover query="ui.act"`，按需 `skills read name=...`。`skills compare scope=project project=<root> host=codex` 只读核对副本，更新由用户管理。
