---
name: deveco-mcp-workflow
description: 鸿蒙工程环境检查、构建部署、热更新，或需要组合 DevEco MCP 工具完成开发与验证时使用。单项任务可直接使用专项技能。
---

# DevEco MCP 工作流

根据用户要确认的结果，选能取得所需证据的最短路径。下表各行按需选用。`project preview` 表示调用 `project`，传顶层 `action="preview"`。工程路径用绝对路径，沿用指定的产品、设备和团队，有歧义才问。

## 先选验证方式

| 用户目标 | 优先操作 |
| --- | --- |
| 检查环境或认识工程 | 环境未知或异常用 `doctor`。入口声明用 `project entries`，代码结构用 `code map`，定位符号或资源用 `code query` |
| 看页面样式、适配多个页面或主题 | 用 `project preview` 在电脑渲染。多个场景合为 `variants`，传 `images=overview`。连续改同一页用短会话，改码后 `session=refresh`。详见 `hmos-arkui-develop-skill` |
| 验证共用组件修改或新工程 | `project verify` 默认本地诊断并预览注册页。只验相关页面传 `files` 或 `changed_only=true base=HEAD`。检查 `result.verdict` 和 `result.coverage`。只问影响范围用 `code impact files=[...]`，静态候选不等于已测 |
| 验证逻辑或工程验收计划 | `project test kind=local` 运行对应测试。Instrument 会清除应用数据，需明确授权。已有验收计划先审查，再用 `project verify plan=...`。专项规则见 `hmos-test-design` |
| 只编译、部署或验证系统行为 | 编译用 `project build`。需要安装启动用 `run build_run`。两者都检查改动文件，省去单独 `code check`。启动崩溃先看 `crash.source`，按 `hmos-runtime-fix-skill` 定位 |
| 真机操作或检查多个页面 | `ui act smart=auto steps=[...]` 合并路径和最终 `assert`。需检查布局时加 `checkpoints`。陌生图标用 `ui observe smart=frame` 取当前画面，细节见 `hmos-ui-verification` |
| 复查已有截图 | `job read artifact_ids=[...]` 看总览。前后两张同尺寸图加 `images=changes`。局部用单个 `artifact_id` 和 `crop`，无需重走路径 |
| 掉帧、启动、内存或设计还原 | 性能用 `hmos-performance`，HTML 导入与视觉校准用 `hmos-design-to-arkui` |

## 反复部署与回放

- 日常部署用 `run build_run`，核对 `path` 和选择原因。明确要求完整部署用 `run_mode=full`。已有热更新基线时可手动 `run patch` 或 `run reset_patch` 恢复基线。失败先检查实际安装状态，不自动换部署方式。
- 重复进入页面先 `ui_flow list project=<root> query=<目标>`，对匹配项 `show`。核对应用、步骤、变量、授权和断言。`restart` 会重启，`attach` 从当前页面继续。单独回放用 `ui_flow replay smart=auto` 和 `variables`，部署后回放用 `run build_run then_flow=<id>` 和 `flow_variables`。`snapshot=true` 首次建立基线。
- 值得复用且允许保存时，首次从应用启动页执行 `ui act` 带 `steps`、`assert` 和 `save_flow={project:"<root>",id:"open-settings"}`。边探索边录用 `ui_flow record → ui act → ui_flow stop` 并传最终断言。核对保存结果和遗漏动作，`.arkpilot/flows/` 中勿存输入明文。
- `then_flow` 失败会使任务报错，应用可能已经启动。根据已完成步骤和当前状态处理，避免重复操作。
- 智能操作默认不代办权限。仅在用户明确授权当前应用、权限和范围时传本次 `grant`。遇到不明弹窗先停下。需要禁止自动设置时传 `manual_setup=true`。旧版普通操作可能自动处理弹窗，先查 `discover query="ui.act"` 确认支持的参数。
- 沿用原设备和 `session_id`，看图失败只补观察，操作结果不明先核对 `progress` 和目标状态。任务结束用 `ui session session_op=stop` 关闭投屏。

## 控制调用量

- API 问题按工程用 `knowledge search/read`，精确签名核对 SDK 声明。C/C++ 编译数据库用 `project build task=compileNative`。缺签名查 `auth/sign`，模拟器用 `emulator`。
- 已知参数可直接调用。选型不清楚用 `discover query=<目标>`，查精确参数用 `discover query="ui.act"`。按任务读取 `skills read name=...` 及相关参考页。项目副本用 `skills compare scope=project project=<root> host=codex` 只读核对，更新由用户管理。
- 只需摘要时选支持的 `view=summary`。任务仍运行时持原 `job_id` 调 `job wait`，不重发任务。`needs_input` 先查 `job status`，核对已有操作后再决定是否恢复。
- 按制品 ID 用 `job read`，长文本可传 `grep` 或按返回游标分页。排查重复调用用 `job metrics`。分开报告实测结果和未覆盖项，编译、画面、启动均不能单独证明业务正确。
