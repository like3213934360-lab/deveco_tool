---
name: deveco-mcp-workflow
description: 在鸿蒙工程中编译签名、安装调试包、热更新后回到指定页面、修复旧操作路线、连续操作真机或联动多项验收时使用。覆盖部署、复用导航、等待任务和处理占用。
---

# DevEco MCP 工作流

`project preview` 表示调用 `project`，传顶层 `action="preview"`。工程用绝对路径，沿用用户指定的产品、设备和团队，有歧义才问。只读任务不启动、安装、回放或改配置。

用户说“改完帮我看看那一页”时，先核实本次改了什么、目标是否已在前台。需要部署的，**先找工程里的路线再部署**。只检查当前页面的，就地取证。需要逐项验收的，在第一次操作前建立清单。

## 按目标选入口

| 用户要看什么 | 首选操作 |
| --- | --- |
| MCP 版本 | 只核对已加载的服务时用 `doctor server_only=true`，看 `server.version` 和 `server.build_id`。先核对宿主有该字段。普通 `doctor` 会查询设备，`remote=false` 只关闭在线知识包检查。 |
| 环境、入口、工程结构 | 环境未知或异常用 `doctor`。声明用 `project entries`，结构用 `code map`，符号或资源用 `code query` |
| 页面样式、尺寸、主题 | 电脑上用 `project preview`，多个场景合为 `variants` 和 `images=overview`。连续改码用 `session=refresh`。参见 `hmos-arkui-develop-skill` |
| 共用组件改动、新工程 | `project verify` 本地诊断并预览注册页。限定范围用 `files` 或 `changed_only=true base=HEAD`。只问影响用 `code impact`，静态候选需要另验 |
| 逻辑或验收计划 | `project test kind=local`。Instrument 会清数据，需明确授权。已有计划先审查再用 `project verify plan=...`。参见 `hmos-test-design` |
| 编译、安装或启动 | 编译用 `project build`，保留默认 `preflight=true`。安装启动用 `run build_run`。先看 `preflight.scope` 和 `source_scope`。无改动、命中缓存、热更新未执行检查时如实说明。只在用户要求全量或另有未覆盖文件时补 `code check`。已有安装包用 `run deploy`。崩溃先看 `crash.source`，参见 `hmos-runtime-fix-skill` |
| 断点、局部变量 | 运行中的调试包用 `code debug op=attach` 传 `project,target`，不传 `wait/skip_build`。后续操作沿用 `session_id`。见 `hmos-arkui-develop-skill` |
| 真机连续操作 | 已知路径一次 `ui act smart=auto steps=[...]`，用最终 `assert` 验证目标页独有控件。每步自动等目标，沿途验布局才加 `checkpoints`。看图决策用 `ui observe smart=frame`。参见 `hmos-ui-verification` |
| 只查现状或旧图 | 前台用 `device action=app operation=foreground target=<设备>`，不传 `project` 或 `bundle`，核对返回的 `applications[].bundle`。当前控件用 `ui assert` 或 `ui find selectors=[...]`。已有截图用 `job read artifact_ids=[...]`，前后同尺寸图加 `images=changes`，局部用单个 `artifact_id` 和 `crop` |
| 掉帧、启动、内存、设计还原 | 性能用 `hmos-performance`，HTML 导入与视觉校准用 `hmos-design-to-arkui` |

## 反复部署与回放

- 代码变更优先用 `run build_run` 默认自动模式并保留数据。核对 `path`、`selection_reason`，区分 `full`、`hot_reload`、`relaunch`。要求完整部署才指定 `run_mode=full`。明确要管理补丁再用 `run patch`、`run reset_patch`。失败要查实际安装状态。遇到 9568322 用 `sign verify` 传实际 `file`、原 `target` 和预期 `bundle`，不传 `project/wait`。设备是否信任另查，勿自行换机、卸载或云签名。
- `ui_flow list project=<root> query=<目标>` 未命中时去掉关键词查清单。`show` 只传 `project,id`，核对应用、起点、步骤、变量和终点。区分 `restart` 重启和 `attach` 接续。旧路线先离线 `check`。授权修复时用 `migrate` 预览、审核、按原范围提交哈希并复查，按 `hmos-ui-verification` 处理被阻止的条目。
- 已核对流程才用 `ui_flow replay smart=auto` 和 `variables`。部署后回到目标页则把流程合进同一次 `run build_run`，必需变量用 `flow_variables`。仅有最终断言也可用 `smart=auto`。例中换成实际工程、设备、流程和目标控件。

```json
{"action":"build_run","project":"/workspace/Demo","target":"<device>","smart":"auto","then_flow":"open-theme","assert":{"visible":{"key":"theme-picker"}},"wait":45000}
```

- 没有合适路线、项目允许复用且能证明全程纯导航时，先从源码或控件树查齐沿途各页的 `.id()`，不把按钮文案猜成 `key`。首次 `ui act smart=auto` 就加 `learn_flow={project,id,navigation_only:true}`。仅在同一任务确需重走时带回两个候选编号，详见 `hmos-ui-verification`。不要把一次性导航改为立即写盘。明确要求从启动页直接保存才用 `save_flow`。旧宿主先查 `discover query=ui.act`，不支持时不用新字段，不为保存补走。
- 智能操作遇到协议或权限不明时停止。仅用户明确授权应用、权限和范围才在支持的操作传 `grant`。勿切换到可能自动接受协议的普通操作。

## 看完整回执

- `queued` 或 `running` 用原 `job_id` 调 `job action=wait wait=45000` 直至终态，不重提任务。`project` 中只有 `test` 接受 `timeout_ms`，长构建也用 `wait`。`wait` 的单位是毫秒，`45000` 最多等 45 秒，提前完成会立即返回。`needs_input` 先查 `job status` 和已发生的操作。检查 `status` 和 `result`，验收还看 `result.verdict`、`result.coverage`。分开报告构建、安装、启动、界面和业务证据。
- 保留错误详情、`progress`、`after`、断言、`suggest` 和返回的 ID，勿截断后猜测。流程失败时应用可能已启动，取图失败只补观察，输入不明先核实。部署后分别看 `result.flow` 和 `result.assert`。`session_closed=true` 表示该步已释放会话，无需再查。已返回的 `session_id` 沿用到结束，用 `ui session session_op=stop` 关闭投屏。
- 遇到 `RESOURCE_BUSY` 按回执里的 `next` 等待。给出阻塞任务编号就用 `job wait`。跨进程占用时用 `job resources` 传回原 `resource` 和 `wait=20000`，不抢占。空闲只代表查询时刻。`project:` 重新核对工程版本和迁移预览，`device:` 重新核对前台、锚点和已发送步骤。
- 需要完整制品用 `job read` 加 `grep` 或游标分页。排查重复调用用 `job metrics`。API 查 `knowledge search/read` 和 SDK 声明。C/C++ 编译数据库用 `project build task=compileNative`。
- 参数已知直接调用。选型不清用 `discover query=<目标>`，查精确参数用 `discover query="ui.act"`，按需 `skills read name=...`。`skills compare scope=project project=<root> host=codex` 只读核对副本，更新由用户管理。
