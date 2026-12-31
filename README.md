# deveco-mcp

在可信工程中运行 `deveco-mcp verify --project /absolute/project`，或向 `project` 传 `{"action":"verify","project":"/absolute/project"}`。默认在电脑上做源码诊断并分批预览已注册页面，无需连接手机。用 MCP 的 `files` 或 CLI 的 `--changed-only --base HEAD` 缩小范围。读取 `result.verdict` 和 `result.coverage` 判断结论与范围。自定义计划和证据导出见[工程验收指南](docs/VERIFY.md)。

**中文** | [English](#english)

一个轻量的鸿蒙（HarmonyOS）开发 MCP 服务。MCP 宿主（OpenCode、Codex、Cursor 等）都可以通过它调用 DevEco 工具链，完成鸿蒙应用的构建、运行、调试和验证，并离线查询鸿蒙开发知识。

- **上游能力映射。** 脚本从 [deveco-code](https://gitcode.com/openharmony-sig/deveco-code) 和 [deveco-cli](https://gitcode.com/openharmony-sig/deveco-cli) 源码抽取工具、参数和命令，对照 [当前映射](tools/upstream/decisions.json) 检查独立 MCP 能力。CI 定期检查新增提交、未映射能力和失效决策。
- **轻量。** 直接运行时依赖有 8 个，不用 LangGraph，也没有原生模块（数据库用 Node 自带的 `node:sqlite`）。语言服务和代码检查器按需启动，空闲后自动关闭。
- **为 AI 宿主设计。** 15 个工具按用途命名，全部默认可用；返回结构化且长度有上限；工具错误带 `code`、`category` 和适用的修复提示 `hint`；耗时操作以任务形式异步执行。

版本发布遵循 [GitHub 发布流程](docs/RELEASING.md)：`main` 上的新稳定版本通过全部 CI 后自动发布，并核验 tag、提交和 Latest。

## 安装

```sh
git clone https://github.com/like3213934360-lab/deveco_tool.git && cd deveco_tool
npm ci && npm run build
```

需要 Node 22.18 及以上，以及 DevEco Studio 或 Command Line Tools。设备不是必需的，只有 run、ui、device 相关功能需要真机或模拟器。

宿主启动入口固定为 `bin/deveco-mcp.mjs`。源码目录启动时会核对源码指纹和全部产物；更新源码后漏构建，会先自动完成本地构建，构建失败则拒绝启动旧代码。npm 包在打包前重建，安装后发现产物不完整或版本不符会明确报错。版本号在编译时固定。只确认已加载版本时用 `doctor server_only=true` 读取 `server.version` 和 `server.build_id`，无需访问设备、SDK 或登录信息。普通 `doctor` 仍会检查环境，`remote=false` 只关闭在线知识包检查。

构建通过不可变目录和原子切换发布新产物，保留已运行连接的分包与资源。本地源码的启动入口为 `bin/deveco-mcp.mjs`。已运行的连接继续使用原构建，重载宿主 MCP 后才采用新构建。构建和打包只回收带现行租约协议标记的构建代，并保留活跃宿主及子进程使用的构建。npm 包仅包含当前构建。

用一条命令完成 MCP 配置并导出 Skill。支持 cursor、claude、codex、opencode、trae-cn、codebuddy、qoder、pi；已有同名配置不会被覆盖，除非加 `--force`：

```sh
node bin/deveco-mcp.mjs init --host cursor                 # 用户级配置（~/.cursor/mcp.json + ~/.cursor/skills）
node bin/deveco-mcp.mjs init --host codex --project .      # 项目级配置（.codex/config.toml + .agents/skills）
```

编辑器也可以直接使用 SDK 的语言服务：`node bin/deveco-mcp.mjs serve-lsp [--cpp] [--project <root>]`（stdio）。

也可以手动配置：

```json
{
  "mcpServers": {
    "deveco": {
      "command": "node",
      "args": ["/absolute/path/to/deveco_tool/bin/deveco-mcp.mjs", "mcp"],
      "env": {
        "DEVECO_CONFIG": "/absolute/path/to/deveco-mcp.json"
      }
    }
  }
}
```

`deveco-mcp.json` 是可选的；不提供时，使用 DevEco Studio 的默认安装位置。

```json
{ "studio": "/Applications/DevEco-Studio.app" }
```

其他配置项：

| 配置项 | 作用 |
| --- | --- |
| `clt` | Command Line Tools 路径，与 `studio` 二选一 |
| `appanalyzer_clt` | 单独提供 AppAnalyzer 的 Command Line Tools 根目录 |
| `profiler_clt` | 提供冷启动 profiler 或离线内存分析器的 Command Line Tools 根目录（26.1 及以上） |
| `java_home` | 使用的 JDK |
| `state_dir` | 状态目录，默认 `~/.deveco-mcp` |
| `retention_days` | 固定为 1。电脑端截图、录屏、日志及未被改写的 `save_path` / `test_export` 副本满 24 小时自动删除 |
| `max_jobs` | 最多保留的任务数，默认 200 |
| `max_artifact_mb` | 制品总大小上限，默认 512 |
| `session_idle_minutes` | 会话的空闲关闭上限，默认 10 分钟。ArkTS 检查器最多保留 1 分钟，语言服务最多保留 3 分钟 |
| `auto_accept_ui_agreements` | UI 操作、批量操作、流程回放及部署/测试断言自动处理协议与权限弹窗，默认 `true`；按同一窗口中的文案和控件状态识别，结果记录 `agreements_accepted`。纯观察不触发同意 |
| `auto_complete_ui_onboarding` | 自动完成可识别的首次设置、欢迎页和功能介绍，默认 `true`；保留当前已选默认项，不改选项，记录 `onboarding_completed`。协议与权限由上一项独立控制，纯观察不触发处理 |
| `kb_source` / `kb_upstream_tag` | 默认 `upstream` / `latest`；`daily` 需显式配置 |
| `kb_package` | 成品包 npm 名。自定义名称时必须显式指定 `kb_source` |
| `npm_registry` | 更新知识包时使用的 npm 源 |

MCP 运行时按文件到期时间清理；退出或电脑休眠期间不能执行删除，恢复运行后补清。电脑缓存和已登记的导出副本受此规则管理，手机图库原视频、工程基线及永久 verify 交付包保留。操作元数据写入状态库并按记录时间保留 24 小时，活跃操作的记录延至操作结束。`hotpath` 内超过 24 小时且模块目录已不存在或内容损坏的状态会回收，有效基线和正在使用的状态保留。删除失败时，每轮仅输出一条精简 stderr 汇总，每个失败路径在现有状态库中保留一条记录，后续检查及重启均跳过，不自动重试；失败文件需手动处理。MCP 重新生成同一路径的文件后按新文件计时。数据库或目录访问等清理基础设施出错时停止本进程的自动清理，修复后重启恢复。无法回收的失败文件不挤占可清理文件的容量预算，磁盘实际占用可能超过上限。

用 `node bin/deveco-mcp.mjs doctor [project]` 或 `doctor` 工具检查环境。

引导处理按同一窗口中的页面语义、可操作按钮和选中状态判断，不依赖应用名、包名或固定控件 ID。支持“下一步／继续／完成／开始使用”，功能介绍有明确“跳过”时可直接结束；需要填写账户资料、没有默认选项或无法唯一识别的页面留给宿主根据当前界面处理。单次最多 8 步，每步读取新界面，页面不变或循环会明确报错，原操作不会重放。

## 工具

`doctor` 的 `ok` 汇总状态库、工具链和 SDK。指定工程、设备或在线知识库检查时，汇总也要求对应检查通过。其他能力请逐项看 `checks` 和 `capabilities`。

知道操作时直接调用。参数拿不准时，先用 `discover` 输入中文、英文或精确名称，例如 `{"query":"快速滑动掉帧"}` 或 `{"query":"ui.perf"}`。按任务搜索时先看候选用途、首项示例和必填字段。按精确名称查询时，`inputSchema` 中重复结构通过 `$defs` 引用。指定 `detail=true` 可查看各候选完整内联参数。搜索本身不操作设备。示例中的路径、坐标、标识和凭据占位符需要替换。执行前核对适用条件和用户授权。

工具参数全部平铺，例如向 `code` 传入 `{"action":"query","project":"/absolute/project","query":"HomePage","include_code":true}`。默认的 `DEVECO_TOOL_PROFILE=focused` 缩短工具清单，`full` 提供较完整的说明和约束。两种模式的字段和执行校验相同，均拒绝 `options` 包装。用 `discover` 查询具体操作的参数。[工程验收计划](docs/VERIFY.md)中的 `checks[].options` 属于计划文件格式。

- `code map` 查模块、路径或文件大纲。`code query` 按符号、资源或字面文本搜索，可用 `module` 精确指定当前产品的模块，用 `file` 限定模块名或路径，或用 `files` 指定 1 到 200 个文件。三者互斥。`text` 必须是非空白单行文本，`include_code=true` 可附命中的源码片段。文件列表只接受当前产品下 `code map` 支持的普通文件，拒绝目录和符号链接。`code impact` 查变更可能波及的导入方、测试和路径。静态匹配需复核，`code lsp op=status` 查当前语言服务和索引状态。
- `ui_flow list query=...` 筛选保存的路径，执行前用 `show`。默认屏幕的 `ui tree/observe refs=true` 可生成 60 秒有效的一次性引用。单步 `act` 用返回的 ref，失效后重新观察。持久化路径请用选择器。`ui test_start/test_step` 支持 limit，截断时用 elements_artifact 读取当时的完整匹配列表。用 `ui inspector` 检查调试源码行，`ui layout` 比较手机、平板和折叠屏。普通当前页检查默认展示 20 条问题，`view=full` 展示至多 200 条，也可用 `limit` 指定 1 到 200 条。显示条数不影响问题总数或判定。叠页时可传 `selector` 指定当前页唯一可见的根控件，在同一份控件树里区分子树内、跨边界和子树外的问题。归属信息不判断真实遮挡，不改变整页结论。`ui test_export` 导出带截图的离线 HTML 报告。
- `device profiler operation=info` 查分析器。`device profile` 传运行中的 bundle 和 `capture=snapshot`（API 24+）或 `allocation`（API 26+，仅 nativeheap，2 到 30 秒）。分析另用 `device memory`，采集文件可能含隐私。`device compare_perf` 的 before 和 after 接受两份同条件 v5 滑动诊断制品或冷启动报告。同速、同设备复测，差值不能证明因果。
- 支持 `view` 的工具可选 `summary`、默认 `normal` 和 `full`。摘要压缩健康检查、任务详情和诊断，分页操作按新页长给出下一页位置。完整模式放大部分列表页，显式 limit 优先，仍保留安全上限。任务详情另用 `job status detail=true`。成功任务的 outputs 中，大于等于 4 KiB 且与 result 完全相同的重复块可显示为 `same_as`，按本次回复内的 JSON Pointer 读取。关键回执保留，详情截断看 `detail_omitted`，长制品用 `job read`。
- `job metrics` 汇总本进程最近 512 次工具请求的 P50、P95、内容字节数、错误和相同请求计数。按操作统计 HDC 和设备代理调用、采集界面树和截图的次数，以及实际返回的图片数。采集计数包含尝试，内容字节数不能直接换算为模型 Token。计时包含等待，不包含返回后的后台工作。参数只用于计算临时摘要，统计不保存原文。相同请求可能是正常轮询。离线 trace 缓存用 `device profiler operation=status` 查看，`clear_cache` 只清当前进程的分析缓存。

- `job metrics` 同时返回服务进程的内存和 `worker_caches`。`job release_idle` 只回收空闲工作进程。`elapsed_ms` 包含从任务创建起的等待，`timing.attempt_ms` 是本轮耗时，`timing.active_ms` 累计各轮实际运行时间。旧任务缺少原始时间时不会猜测。
- 构建预检的 `source_scope` 说明生产检查入口及范围外的变更。增量预检会复查上次报错的源码和直接引用它们的文件。依赖、配置或检查范围变化等无法安全缩小范围的情况仍执行全量检查。`scope=changed` 的诊断数量只代表本轮检查。测试文件可显式传给 `code check files`。`checker.state` 为 `cold` 或 `warm` 时实际执行检查，`worker_peak_rss_kib` 是进程启动以来的峰值。缓存命中或无变更时应按真实范围报告。
- `project test kind=instrument_check` 在默认产品上编译并检查应用包、测试包和签名。它不连接设备，返回 `tests_run:false`。需要安装依赖时显式传 `sync:true`。`kind=instrument` 在重置测试应用前也会执行预检。`project preview isolate:true` 可以保留同批其他页面的有效画面。默认 `project verify` 分别统计已测量、渲染失败和未测量的页面，任务结束后还要看 `verdict`。
- `device capabilities` 读取当前设备的命令、CPU 事件、刷新率与合成帧时间戳。命令存在不保证能采集数据。冷启动只需要跟踪文件时可显式传 `cpu:false`。`device databases` 可指定已列出的 `db` 获取 `schema.sha256`，下次传 `expected_schema` 检查结构变化。结果不返回业务行，数据库不可读时不能据此判断是否加密。
- `skills export` 先检查整批目标。相同内容跳过，冲突或链接会中止。`init --force` 只影响 MCP 注册，更新本地 Skill 需要自行合并。

| 工具 | 功能 |
| --- | --- |
| `discover` | 搜索任务或指定操作的参数、示例和 Skill |
| `doctor` | 检查工具链、SDK、设备、工程、知识包和登录状态，以及 SDK 兼容性（工程的编译/兼容 SDK、已安装 SDK、设备 API 级别）；每项失败都附带修复方法 |
| `project` | `info` / `create`（基于模板，不会覆盖已有文件；`device_types` 指定设备类型）/ `sync` / `verify`（默认本地检查，可指定 `plan`）/ `test` / `preview`（电脑本地编译和预览 ArkUI 页面）/ `build`（先对上次以来改过的 .ets/.ts 做 ArkTS 预检，再调用 Hvigor；返回产物，或全部编译错误（错误码、文件、行号、原因，前 100 条逐条列出）和修复提示；`oh-package.json5` 改动后自动先装依赖；`modules` 支持 `模块@target`；`task=compileNative` 编译 C/C++，并生成供 clangd 使用的 `.idea/.deveco/cxx/compile_commands.json`）/ `clean` / `stop_daemon` (hvigor) |
| `run` | 多设备工程（如手机 + 手表两个 entry）只构建和安装与目标设备 `deviceTypes` 匹配的模块，工程已有签名原样使用。连着多台设备又没指定 `target` 时不会自己挑，会列出每台设备（名称、真机/模拟器、是否匹配工程）让 AI 先问用户；`target` 可填序列号或设备名。`build_run`（构建、安装、启动，给出冒烟判定 `PASS` / `FAIL_CRASH` / `FAIL_NO_PROCESS` / `FAIL_BLANK`，可附带 UI 断言；启动就崩时附上崩溃诊断和工程内出错的源码位置；快速修复基线有效且仅改动入口模块已有代码时，自动打补丁并重启，其他改动自动完整部署并说明原因，没改动时只重启，`run_mode=full` 强制完整部署；`then_flow` 部署后自动走到保存的页面；`skip_build` 直接部署已有产物，`uninstall_first` 先卸载再安装）/ `deploy` / `launch` / `stop` / `uninstall` / `patch` / `reset_patch` |
| `job` | `metrics` / `release_idle` / `resources` / `release_resource` / `wait` / `status` / `list` / `cancel` / `resume` / `read`（按行分页读取日志，支持 `grep`） |
| `code` | `map` / `query` / `impact` / `check`（常驻的 ArkTS 静态检查，`fix` 自动修复安全的问题）/ `lint`（`config_path`、`incremental` 只查未提交文件、`output_path`）/ `api_scan`（按文件或 `modules`，`output_path`）/ `api_versions` / `lsp`：hover、definition、declaration、implementation、references、symbols、workspace_symbols、diagnostics、completion、signature、call_hierarchy（`direction` 调用者/被调用者）。用 `symbol` 加行号提示定位代码，不需要精确列号 / `lsp_restart`（`language` 只重启 ArkTS 或 C++） |
| `device` | `list` / `info` / `capabilities` / `log`（按应用、级别或正则过滤；`from`/`to` 取相对时间段，如 5 分钟前到 1 分钟前。时间范围最多 180 天，`follow` 加游标持续获取新日志，不能和 `from`/`to` 混用；`clear` 清空；带 `project` 时把报错行里的源码位置定位到工程文件）/ 只读 `shell` / `sqlite`（查询设备数据库或调试包的 RDB 数据库，返回 JSON；默认只读，传 `write` 才可写）/ `send` / `recv` / `memory`（本地 trace、ArkTS 句柄和 JS 堆快照分析，[参数与报告](docs/VERIFY.md#离线内存分析)） |
| `ui` | `observe`（截图加精简控件列表）/ `screenshot`（`display` 多屏、`save_path` 另存）/ `tree`（`window`、`depth`（0 不限，1 只有根节点，与 devecocli 一致）、`all_windows` 全部窗口、`node` 单个组件子树）/ `windows` / `find` （单个选择器支持等待；传 `selectors` 可用一次新快照查同一页的多个控件） / `act`（点击；输入，支持中文和任意特殊字符，默认替换原内容；键入；滑动；滚动；按键和组合键；鼠标点击、移动、滚轮、拖拽；每次返回 `after`：新出现和消失的控件、是否换页，一般不必再 `observe`；`steps` 一次调用执行整条路径，每步自动等待控件出现，可带最终断言，`save_flow` 存成 flow；同一路径重启后又走一遍时会提示存起来）/ `assert` / `visual`（截图回归：按名称和机型保存基准，之后对比，返回变化比例、区域和红框标注图）/ `layout`（检查当前页面的布局问题：超出屏幕、可点区域重叠、文字被裁切或被挤没、点击区域过小；`forms` 在折叠屏、阔折叠、三折叠模拟器上逐个形态和折叠状态检查）/ `perf`（在当前页面滑动，按逐帧时间统计帧率、帧耗时 p50/p95/最大值、卡顿帧和内存变化） / 录屏 `record_start` / `record_stop`（`discard`、`external`、`save_path`）/ `record_status`。**UI 测试会话**由宿主 AI 驱动：`test_start` → `test_step`（执行操作或断言，按策略保留截图、控件摘要和应用日志片段）→ `review`（宿主看截图做判断；控件断言失败时不能改判为通过）→ `test_finish`（生成 JSON 和 Markdown 报告）→ `test_log` / `test_export` |
| `ui_flow` | `list` / `show` / `check` / `record` / `stop` / `replay` / `delete`。用 `ui act` 录制可复用的操作流程，以一个最终断言收尾保存，回放时可替换变量。仅显式指定 `repair=true` 时才检查备用选择器并保存修复，`snapshot` 回放后做截图回归。流程主动重启应用时，截图至少在启动命令返回 2.5 秒后执行，回放时间计入其中。最多取 4 帧，连续两帧一致才建立或比对基线，持续变化会报错并保留原基线。保存在 `.arkpilot/flows`，选择器与 `ui` 工具共用同一格式 |
| `diagnose` | `crash`（读取设备 jscrash、cppcrash、appfreeze 日志，或通过 `file` 读取单个 UTF-8 文件、`directory` 读取本地目录，每份最大 4 MB；`hilog=true` 单独提取报告中的 HiLog；`since_minutes` 限定设备时间窗口；提取错误特征和应用调用栈，并匹配故障模式库；带 `project` 时解析已有 ArkTS 源码位置及前后代码。`report=true` 生成 HTML 诊断报告）/ `stack`（`file` 指定文本采样栈或 `hidebug.startJsCpuProfiling` 导出的完整 JSON，`limit` 限制热点数。`leaf_samples` 区分脚本、运行时和未归属样本。热点按最近脚本位置计数，`direct` 是直接命中。按 `samples` 统计并列出与 `hitCount` 的差异，采样次数不能换算成 CPU 耗时）/ `symbolize`（`file` 指定 ELF，`build_id` 校验产物身份，`pc` 传镜像内十六进制偏移）/ `build` |
| `knowledge` | 离线文档、ArkTS 规则、错误案例和运行时问题模式，支持 `search` / `read`（按 `section` 读取）/ `catalog` / `status` / `update` / `rollback`。`source=cloud` 查询 CodeGenie，按正文标注本地官方文档匹配、其他平台匹配或未核实。匹配不证明网页发布者身份，校验出错时停止并报错 |
| `skills` | 内置的鸿蒙 Skill：`list` / `read`；`export` 导出为宿主原生的 `SKILL.md`（`path` 指定任意目录）；`install_mcp` 把本服务写入宿主配置（cursor、claude、codex、opencode、trae-cn、codebuddy、qoder、pi；重复执行不会重复写入；atomcode、dsh、deveco 只导出技能）；`init` 一次完成两者；`search` / `install` / `uninstall` 使用 OpenHarmony Skill 市场。安装时校验压缩包和文件，下载期间目标目录有修改就停止。卸载已修改或来源未验证的目录需 `force=true` |
| `auth` | 华为账号浏览器登录支持 `cn`、`global`、`hk`、`mo`。港澳账号按华为 GRS 路由云端知识、签名及团队查询。DevEco Testing 使用其客户端独立登录。 |
| `sign` | `auto`（工程已配置签名时拒绝执行、不做任何修改，`force` 时先准备并验证新材料，再原子切换配置；保留旧材料和证书，需要空闲证书名额；否则一键为真机生成调试签名：密钥库、证书、设备注册、Profile，ACL 权限从 `module.json5` 自动推导，并写入工程的 `signingConfigs`）/ `sign` / `verify` / AppGallery Connect 证书和设备管理 / 逐项操作 `keypair`、`csr`、`certificate_create`、`profile_create`、`profile_delete`。账号属于多个开发者团队时，会在 AGC 新建或删除东西的操作必须指定 `team`（否则列出团队让 AI 先问用户） |
| `emulator` | `list`（`details`）/ `start`（`boot_mode`、`hdc_port`、`window`）/ `stop`（`name` 或多个 `names`；启动会核验实例、端口及开机完成）/ `create`（`screen_profile` 或自定义 `screen`、`hot_boot`、`instance_path`、`image_root`、`force`）/ `delete` / `images`（按行返回设备类型和系统版本；默认已下载，`all` 全部）/ `install_image`（`force` 重新下载；返回路径、大小、耗时）/ `remove_image` / `license`（接受）/ `license_view`（只读查看）/ `scenario`（电量和充电状态 `battery_status`、GPS、光照/湿度/温度/步数/心率传感器、旋转、折叠、运动场景等）。启动、创建、下载镜像时，如果许可协议还没同意，默认自动同意，启动操作会在结果中注明（`auto_accept_license=false` 可关闭） |

### 本地预览 ArkUI 页面和组件

在有 SDK Previewer、依赖已就绪的可信 Stage 工程中调用 `project`。预览会执行工程构建脚本和页面代码，跳过打包、签名、安装和真机通信。单页只需 `action`、`project` 和已注册的 `page`，路径相对模块的 `src/main/ets`，省略 `.ets`。

```json
{
  "action": "preview",
  "project": "/absolute/project",
  "page": "pages/Index",
  "variants": [
    {
      "id": "phone",
      "preview_steps": [
        { "op": "tap", "x": 270, "y": 540 },
        { "op": "resize", "width": 854, "height": 480, "dpi": 240 }
      ]
    },
    {
      "id": "tablet-dark",
      "device": "tablet",
      "theme": "dark",
      "viewport": { "width": 1280, "height": 800, "dpi": 240 }
    }
  ]
}
```

- **独立场景**　最多 12 个 `variants`，每个用唯一 `id`。页面场景继承顶层 `page`，可用自己的 `page` 预览另一个已注册页面。同一编译组内的不同页面共用一次编译。场景可单独指定 `product`、`module`、`device`、`theme`、`viewport`、`preview_steps`、`data`。默认手机、浅色、540 × 1080 像素、240 dpi。模块或目标有多个候选时用顶层 `modules:["entry@default"]` 或场景内 `module:"entry@default"`。同一请求按产品、模块和构建目标分组，每组一次编译，最多同时渲染两个独立场景。结果按请求顺序返回，`builds` 给出分组和编译产物摘要。失败停止执行，已完成场景、取消和未渲染项分别列出。
- **设备和尺寸**　`device` 支持工程声明的 `phone`、`tablet`、`wearable`、`2in1`，`theme` 支持 `light`、`dark`。设备参数选择 SDK 的设备配置。二合一仅验证了专属资源，不保证媒体查询能识别为 PC。手表使用矩形视口。每个场景可连续点击、调整尺寸共 10 步，像素坐标按当前视口计算。调整宽高保留交互状态，不切换设备类型。折叠状态、系统大字体、读屏顺序、原生库和实际性能需另行验证。
- **点击**　`preview_steps` 可传 `{"op":"tap","id":"save"}`。每次执行或刷新重放时按 ArkUI `.id("save")` 重新定位。只支持唯一、可见、启用且使用默认命中区域的 `Button`。控件缺失、重名或中心有其他控件遮挡风险时，保留异常帧并停止。固定坐标用 `{"op":"tap","x":270,"y":540}`，两种写法互斥。
- **布局和截图**　每步在画面稳定 150 毫秒后比对两次组件树。没有稳定新帧、SDK 断开或拒绝命令时直接报错。`frames[].layout.geometry_count` 统计全部确定的几何问题。`geometry` 和待复核的 `review` 合计最多展示 8 条，优先展示确定问题。`unverified` 列出缺少的证据。SDK 可能裁切坐标，无法从框推断实际点击效果、文字完整显示或业务正确性。
- **视觉复核**　默认只保存各场景末帧和异常帧，`screenshots:"all"` 保存每一步。默认返回最后一个场景的末图。传 `images:"overview"` 看编号总览，或 `images:"originals"` 查看原图。一次最多展示末尾 12 张已保存的图，`omitted_images` 和 `omitted_artifact_ids` 列出其余图片的数量和引用。按 `variant` 和 `step` 对照已返回的图。需要补图时，用 `job read artifact_ids=[...]` 每批读至多 12 张。相同回复内，原图共用 `gallery.image` 或总览共用 `gallery.tile` 代表文件字节相同。首帧为第 0 步，`jpeg_changed` 只比较相邻画面的编码。大结果按 `result_artifact` 读取完整检查。默认等待 20 秒，仍在运行时用 `job wait`，取消用 `job cancel`。
- **独立组件**　把 `page` 换成 `component:{"source":"components/Card","name":"CardPreview"}`。在自包含的工程中用独立文件声明 `@Preview`，同文件可有多个组件，但不能同时有 `@Entry`。需要父级状态时请提供工程预览容器。MCP 在临时副本中生成入口，结束后删除副本。默认使用工程样例。容器可声明 `previewData: string = '{}'`，自行解析和校验 JSON。此时可传 `data:{"title":"示例","items":[]}`，每份最多 16 KiB。样例在运行时传递，任务库只记摘要，截图和工程代码可能显示或记录样例，勿传秘密。
- **短时会话**　单页首个请求加 `session:"open"`，后续用同一 MCP 实例、同一 `project` 和原 `product`，传 `session:"continue"`、`session_id` 和新步骤。结束时传 `project`、`session:"close"` 和 `session_id`。每个实例最多两个会话，空闲 120 秒回收，满额会淘汰空闲会话。普通请求结束即释放。改码后直接用 `session:"refresh"` 和原 `session_id`，不要先用 `continue`，后者会拒绝过期会话。刷新关闭原渲染器，重新编译，在新页面重放累计成功的点击和尺寸调整，返回新的 `session_id`。刷新可加 `images:"overview"` 在同一张总览中对照修改前的末帧和重放画面。`comparison` 含前后两张末图的引用，`jpeg_changed` 只比较编码内容。重放不会恢复内存数据。累计超过 10 步时 `replayable:false`，请新开会话。每次新操作请换用新的 `request_key` 或省略它。临时样例和会话任务不能用 `job resume` 恢复。

### 设备界面检查

**智能操作**　已知路径用 `ui act smart=auto`，把连续步骤和可验证的终点放在一起。保存过的流程可以用 `ui_flow replay smart=auto`。例如一次进入设置并打开主题选择器。设备和控件标识要换成实际值，终点应能与入口区分。

```json
{"action":"act","target":"<设备>","smart":"auto","steps":[{"op":"click","selector":{"key":"OpenSettings"}},{"op":"click","selector":{"key":"OpenTheme"}}],"assert":{"visible":{"key":"ThemePicker"}}}
```

- 控件能说明结果时，无需先建会话。`after` 区分文字、位置、启用、焦点、勾选和选中状态。只有明确的检查通过才算对应目标已核实。省略 `smart` 沿用原有操作和自动设置规则。
- 陌生页面先用 `ui observe smart=frame`。MCP 从 HOScrcpy 返回当前 JPEG 和控件摘要。之后带上同一 `session_id`，优先用控件。按图操作要带上最新 `frame_id`，每次只发送一个手势，坐标使用**返回图片的像素**。要看操作后的画面用 `ui act smart=frame`。旧图、旋转前的坐标或过期引用会被拒绝。`UI_FRAME_STALE` 且 `action_sent=false` 时，同一窗口和控件仍可核实时可能随附新图。请按新图重新定位，丢弃旧坐标。视频取帧不创建截图文件，画面和控件的采集时间可能不同。
- 首帧慢时对照 `video.first_packet_ms`、`first_key_ms` 和 `first_draw_ms`，分别是从启动到首包、首个可解码关键帧和首次绘制的耗时。`key_requests` 与 `key_replies` 只统计关键帧请求和回执，收到回执不代表画面已经可用。
- 会话内只查主屏控件时，`ui tree`、`ui find` 和 `ui assert` 可在原连接上传 `session_id` 和原 `target`。会话须由 MCP 控制。省略 `smart`、`manual_setup`、`window`、`display`，`tree` 还须省略 `refs` 和 `all_windows`。读取不会恢复暂停的操作或替换待验证的目标。设备忙时立即返回占用信息。
- 只看动画时用 `ui observe smart=frame frame_mode=latest`。只读帧会撤销旧坐标凭据，不支持 `refs`，需要手势时重新获取稳定帧。
- 任务仍在运行时用原编号 `job wait wait=45000`，需要中止时用 `job cancel`。检查 `action_sent`、`progress` 和 `observation_error`。已发出或发送结果未知时先补观察，不重发动作。回图限原 MCP 进程中的有效会话。`session_closed:true` 表示已释放本次会话，无需再查状态或停止。
- `ui action=session session_id=…` 的 `session_op` 可选 `status`、`show`、`pause`、`takeover`、`release`、`resume` 或 `stop`。首次智能操作尚未返回时，同一 MCP 可用 `session_op=status target=原连接` 查询会话编号。`show` 返回仅供本机打开的一次性链接，60 秒内有效，请勿分享。默认只读，`interactive=true` 可从页面接管。手动碰手机前先接管，交还后再核实进度。效果不确定时，`resume` 需要独立的 `assert` 证据。确认后仅按原计划继续，结束用 `stop` 释放占用。不要换用同一手机的另一条连接。
- 跨进程占用时用 `job resources` 传回原 `resource` 和 `wait=20000` 等待，可取消。空闲回执不预留资源。`device:<原连接>` 恢复前重新核对前台和页面，`project:<绝对路径>` 写入前重新核对工程版本和预览。投屏键盘等待画面稳定后再发送，确认未发出时恢复未被替换的草稿，状态不明时不重发。
- 宿主异常退出后，用 `job resources` 查占用。先核对手机上的实际结果，确认原进程已退出，再用 `job release_resource` 指定原 `resource` 和 `owner_pid`。释放 `ui-control:` 占用需要原连接，核实设备标记和归属后才清理私有服务和转发。不会重放操作。
- 智能模式遇到权限弹窗默认暂停。只有用户明确授权时才可以传 `grant`，字段为 `source="user"`、应用 `bundle`、完整 `permission`、`scope`（`once`、`while_using` 或 `always`）和十分钟内的过期时间 `expires_at`（Unix 毫秒）。无法确认申请者、范围扩大或存在额外权限均停止。`manual_setup=true` 和禁用自动处理的设置优先。浏览器操作不自动批准权限。

`doctor video=true` 按需检查 DevEco Studio 的 HOScrcpy Unix 6.8 组件和本机 Chrome。可用 `DEVECO_CHROME` 指定 Chromium 可执行文件的绝对路径。视频需要 H.264 WebCodecs、HDC 和受支持的 arm64 手机主屏。首次取帧再检查实际连接和解码。仅安装命令行工具时仍可用控件操作和普通 `ui observe`。

选择器的 `state` 默认为 `visible`。`present` 包括树中的隐藏节点，`covered` 查找被已识别弹层遮住的中心点，`actionable` 还要求启用和可用边界。操作会拒绝已知被遮挡的中心点。`ui act` 和 `ui_flow replay` 可传 `manual_setup:true`，仅对本次调用关闭自动同意及引导操作。明确指定的步骤仍会执行。滚动后的 `motion` 描述实际观测到的变化，是否到达业务目标由断言验证。

部署后接续已审核的流程可用 `run build_run` 或 `run deploy`，传 `smart=auto`、`then_flow` 和必要的 `flow_variables`。回放和部署会核对提交时的流程版本，排队后文件变动会阻止执行。智能模式还会核对应用和入口，前台应用变化时不能凭同名控件或原控件消失通过断言。

构建期间可用 `ui_flow list`、`show` 和 `check` 查看流程。指定 `target` 的检查仍需独占对应设备。

**复用与学习**　先用 `ui_flow list` 和 `show` 核对目标应用、起点、步骤和终点。已在终点就地检查。没有等效路线且允许写入时，从第一次纯导航起，在 `ui act smart=auto` 的顶层加 `"learn_flow":{"project":"/workspace/Demo","id":"open-theme","navigation_only":true}`。仅用唯一稳定的 `key` 或非数字 `id` 点击和等待，终点 `assert.visible` 在起点须不存在。个人文本、坐标、输入、授权和业务写入均不参与。

第一次成功返回 `learned_flow.status=candidate`。同一任务确需再走这条路线时，在原 `learn_flow` 内补上返回的 `task_id` 和 `candidate_id`。MCP 复核应用、设备、起点、步骤和终点，确认第二次成功才保存。中断或写入冲突时只核实状态，不补走。这对编号只在当前 MCP 进程内有效，十分钟后过期。编号用于关联两次回执，无法独立确认宿主的用户任务身份。不要跨任务传递或续用编号。后续任务从项目查找已保存路线。

`ui_flow migrate` 仅带 `project` 和可选 `id` 或 `ids` 时离线预览。复核 `flows` 中的变更并获准写入后，用相同选择和 `review_sha256` 执行。核对 `written`，单独处理 `blocked`。格式有效的流程仍需在实际应用验证。

`ui_flow check` 离线检查保存的流程，列出缺失变量和依赖位置的选择器。`check` 和 `list` 都可用 `limit` 和 `offset` 分页。指定 `id` 和 `target` 可核对重启前的当前画面，不会执行步骤。旧版 v2 文本条件 `exact` 在内存中转换。旧版流程和未知选择器字段会列入失效项。查看 `error.details.migration` 中可转换的字段和需要人工核实的条件，检查不会改写文件。流程可用 `requires:[{"visible":{"key":"list"}}]` 声明首步前提，操作步骤可用 `expect:{"hidden":{"key":"loading"}}` 检查结果。失败后先看 `action_completed`、匹配计数及 `possible_prompt`。提示来自当前画面，不能自动确定失败原因。

`ui layout text_checks:true` 检查可见文本中的异常占位符。传 `forms` 验证多种设备时可加 `state_checks`，每条可用 `form` 和 `state` 指定适用范围，且必须选 `visible` 或 `hidden`。多入口工程可指定 `module`。`ui form form_action=platform` 只读系统的卡片提供方和存储记录。`inventory` 扫描桌面，`catalog` 打开卡片中心，`exercise` 和 `matrix` 会添加测试实例并按新增身份移除。桌面覆盖范围见 `coverage`，未报告存储记录并不能证明没有卡片。

**清单与画面**　用 `ui test_start` 建立验收计划。给 `ui act smart=auto` 的 `steps` 和 `assert` 或 `ui_flow replay smart=auto` 加上 `test_id`、从 1 起的 `checklist_item`。单击后审图可用单步数组和 `checkpoints=[0]`、`screenshots=all`。按 `test_frames[].test_step` 指定 `ui layout` 或 `ui review` 的 `step`。看过原图后用 `review_id` 记录结论和理由。先 `test_finish preview=true` 查缺项和待审项，再省略 `preview` 结案。审图不能覆盖失败断言。

一次走完已知流程，在指定步骤后检查布局。下面的 `ui` 请求点击设置，等到主题控件出现，只在发现问题时留图。

```json
{
  "action": "act",
  "steps": [
    {"op":"click","selector":{"key":"settings"}},
    {"op":"wait","selector":{"key":"theme"}}
  ],
  "checkpoints": [1],
  "screenshots": "issues",
  "assert": {"visible":{"key":"theme"}}
}
```

- `checkpoints` 是从 0 开始的步骤序号，最多 12 个，不重复。省略时不自动截图。默认 `final_and_issues` 保留最后一个检查点和问题画面，`all` 保留每个检查点。启用检查点后，找不到控件、匹配歧义或最终断言失败也会尝试留图。最后一步的检查在断言后执行。控件树和画面先后采集，动画期间可能不同。操作和断言的 `passed` 与 `frames[].layout` 分开判断。
- 有目标控件时用选择器等待。需要等待设备报告界面空闲时，可用 `{"op":"wait","idle_ms":150,"timeout_ms":5000}`，不能同时传 `selector` 或 `ms`，不能录制为流程。界面空闲不代表业务完成。
- 留下一张图时直接返回原图，多张时返回编号总览。用 `job` 传 `{"action":"read","artifact_ids":["图一的ID","图二的ID"],"images":"originals"}` 批量看原图，省略 `images` 返回总览。单个 `artifact_id` 也可指定 `images:"originals"` 或 `images:"overview"`，裁剪单独请求。读取制品通常只需制品编号。可选的 `job_id` 会校验每个制品的来源，跨任务比图时省略。每批 1–12 张，单图最多 12 MiB，原图合计最多 12 MiB，总览输入最多 32 MiB。内容完全相同的图共享位置，`gallery` 按原顺序保留 ID，`image` 和 `tile` 编号从 1 开始。
- 只看变化可向 `job` 传 `{"action":"read","artifact_ids":["修改前的ID","修改后的ID"],"images":"changes"}`。两图尺寸须一致。`comparison.region_count` 统计达到阈值的变化区域，`regions` 最多列 12 个。有变化时附上前后对照图，无变化时只返回数据。比较使用已存图片，无需重新截图。
- 放大细节可传 `{"action":"read","artifact_id":"截图ID","crop":{"x":0,"y":0,"width":240,"height":240}}`，不同时传 `images`。普通 `ui observe` 和 `ui screenshot` 返回 `image_size`，裁剪坐标以该原图的像素为准，控件树坐标可能不同。裁剪最多 400 万像素。总览和裁剪在内存中生成，不另存副本，不访问手机。临时制品有效期 24 小时。
- `ui layout bar_checks=true` 在指定窗口或前台应用中检查文字与可点击控件的中心点。用未合并的窗口树或 Inspector 对照当前屏的状态栏、底部手势区，报告 `system_bar` 和屏幕像素坐标。中心点重合提示需要检查，不能证明触摸一定被拦截。缺少边缘窗口或无法锁定应用内容时返回 `bar_check.status: "unavailable"`，不判通过。支持 `forms` 矩阵。
- `ui layout source_lines=true` 用 Inspector 检查窗口布局。有调试信息时返回源码位置。未提供行号时请检查 `has_debug_line`，不要根据控件文字推测位置。

`ui action=displays` 枚举目标设备的显示器 ID 和分辨率，可用返回的 ID 指定截图的 `display`。`all=true` 还返回屏幕 ID、刷新率、像素比和旋转角度，设备未提供的字段为 `null`。

`ui act op=clear_text` 清空当前焦点输入框。按坐标操作时先点击指定位置。清空或替换文字时，选择器已匹配当前唯一聚焦的输入框就省去点击。主屏通过 `uinput -K` 一次发送全选和删除，按键回执不完整时停止输入。批量操作可用同一个 `op`。`swipe` 和 `drag` 可分别通过 `selector` 与 `to` 定位起终点，也可传对应坐标。`pinch` 用 `touch.scale` 指定缩放比例，`rotate` 用 `touch.degrees` 指定角度，正值顺时针。可使用 `selector`、`x,y` 或屏幕中心，可选 `touch.radius`（像素）。容器滚动到开头或结尾用 `scroll_start` 或 `scroll_end`。`scroll_find` 用 `selector` 选容器，`to` 可组合 `key`、`text` 和 `type`。`direction=left/right` 搜索横向列表，`scroll_offset` 指定距容器边缘的像素数。

`ui act op=long_click` 可指定 `duration_ms`，范围为 500–60000 毫秒。超过 30 秒请用单步 `act`，并通过 `job wait` 等待。传 `wait` 或 `request_key` 时也按任务执行。用 `job cancel` 中断任务中的长按并释放触点。

单步 `click`、`clear_text`、`swipe` 和 `drag` 可传 `ui windows` 返回的窗口 ID。向非焦点窗口输入时，MCP 通过目标屏幕的 UiTest 布局核对触点归属和可见区域。窗口被遮挡或无法确认触点归属时返回冲突。

`scroll_find` 的 `to` 还可匹配控件描述和状态，如 `description`、`enabled`、`clickable`。`scroll_start`、`scroll_end` 和 `scroll_find` 的 `timeout_ms` 控制 UITest 操作时限，范围为 1–3600000 毫秒。超过 38 秒请用单步 `act`，通过 `job wait` 等待。超时结果会说明是否已尝试发送滚动。已尝试发送时应先观察设备状态。

带容器 `selector` 的 `scroll` 按手指移动方向滑动。查看列表后面的行用 `direction:"up"`，不传 `scroll_offset`。`scroll_find` 按目标所在方向查找，可指定 `scroll_offset`。`scroll_find` 接受 XPath、正则、`within`、`id` 和 `bundle`。这类条件在每次滚动后的布局上查询，只接受所选容器内可见的匹配。`direction` 指定查找的方向，默认 `down`。找到时返回 `scroll_match`，视口重复或超过时限时返回失败。目标选择器不接受 `index`。

`ui test_step` 的 `uri` 可在测试会话中打开该应用已注册的自定义 Deep Link，并用 `visible` 或 `hidden` 核对页面。会话需指定 `bundle`，也可从 `project` 获取包名。URI 参数只用于本次设备调用，不写入测试步骤报告。

`ui displays` 可查询显示器 ID。`tree`、`find`、`assert` 和 `observe` 接受 `display`，`observe` 的截图与布局使用同一显示器。发送窗口内输入时，`window` 用于识别显示器及焦点，显式 `display` 必须与该窗口所在显示器一致。

`test_start` 默认只留操作或打开链接后的画面和失败画面。`screenshots:"issues"` 只留失败画面，`"all"` 还保留基线、操作前和每次断言后的截图。单次 `test_step` 可用 `capture:true` 留图。`review` 带 `test_id`、`requirement` 和返回的 `step` 编号可离线复核该步的截图，基线编号为 0。缺图直接报错，省略 `step` 才拍当前画面。看图后另传 `review_id`、`outcome` 和 `reason` 记录结论。

`test_start` 保存应用、窗口和显示屏范围，`test_step` 与 `review` 默认沿用。结案后可读取、导出或重复获取同一份报告。用 `ui layout forms=["phone","tablet","foldable"] product=<产品>` 检查已构建产品。每种设备使用已下载的镜像，在 SDK 默认目录创建独立命名的临时实例并冷启动。默认在结束后停止并删除，清理前核对 UUID 和路径，身份变化立即报错。明确指定 `keep_running=true` 可保留成功启动并完成检查的实例。

`code action=lsp_restart resync=true` 重新同步项目，检查语言服务初始化结果，可用 `language=arkts` 或 `cpp` 指定单侧。C/C++ 重建编译数据库。使用 `job wait` 查看完成状态。

工程可通过 `build-profile.json5` 的 `modules[].srcPath` 引用工程目录外的本地 HAR。该模块的 manifest 名称须与声明一致，构建仍遵循 SDK 的模块约束。

独立 DevEcoTestingCli 支持 `project action=testing operation=install/update`，以 `service` 指定服务键。macOS Console 通过 `operation=services` 查看 Testing 服务，`start` 接受单台设备和官方 JSON 计划，后续按厂商任务 ID 查询、停止或读报告。[参数与示例](docs/VERIFY.md)

宿主可读取 MCP 提示 `analyze`，按用户给出的故障证据调用 `diagnose`，通过 `job read` 读取报告及原始日志制品。

查看 `run build_run` 的 `path`、`selection_reason`，区分 `full`、`hot_reload`、`relaunch`。调试已运行的包用 `code debug op=attach` 并传 `project,target`，不传 `wait` 或 `skip_build`。用 `discover query="code.debug op=break_add"` 查具体操作的参数。确认断点绑定和命中后再读栈和变量，结束时恢复运行并关闭自己的会话。

复测崩溃前用 `diagnose crash` 指定 `target,bundle,strict=true`，保留 `scan.artifact_id`。沿原路径复测并验证目标后按 `scan.recheck` 比对新增报告。核对设备时间、`matched` 和 `reports_complete`，留意报告延迟。没有新增报告不代表业务正确。

热更新基线记录构建标识、源码与资源摘要、HAR 依赖、模块签名方式和补丁版本。基线缺项时，请用 `run build_run hot_reload=true` 重新部署。补丁沿用已安装模块的签名方式，安装前核对包内代码与资源，安装后核对手机上的补丁版本。自动部署在执行前选择路径，完整部署的选择原因见 `selection_reason`。补丁执行失败会立即报错，不自动重装。若自动补丁中断，下次自动部署也会停止。请检查应用，明确执行 `run reset_patch` 或 `run build_run run_mode=full`。`then_flow` 失败时整个任务失败，错误详情保留已启动的状态和回放进度。`run reset_patch` 会停止应用并重装基线包，保留应用数据并验证补丁版本归零。补丁和基线编译默认复用电脑上的 Hvigor 守护进程，普通构建默认独立运行。配置文件中的 `hvigor_daemon` 可以统一开启或关闭复用，`project stop_daemon` 可停止该进程。

`ui act` 可一起传入 `steps`、`assert` 和 `selectors`。需要查看操作后的控件时，可加 `limit=30`，从同一帧返回 `final_tree`，省去再次调用 `ui tree`。单步操作请保留默认画面对比。后续独立读取仍采集新画面。最后一帧同时用于断言和按顺序返回 `results`，每个选择器返回数量及首个匹配项。查询无匹配时数量为零，必须满足的条件请写进断言。`timeout_ms` 包含手机采集和传输控件树的时间，请为完整读取留足时间。若剩余时间不够执行下一步，返回的 `stopped_at` 是尚未执行的步骤下标，从 0 开始。

需要确认某个应用里的控件时，给 `ui assert` 传 `bundle`，例如 `{"action":"assert","bundle":"com.example.app","visible":{"key":"save"},"timeout_ms":2000}`。在 API 26 及以上、主屏焦点和窗口归属可确认时，支持的可见性断言直接读 ArkUI 组件树，并在读取后重新核对窗口。隐藏断言、全屏查询、操作定位和需要无障碍属性的选择器使用 UITest。一次查询失败就返回错误，不会改用另一种读取方式。文本精确匹配用 `text_match:"exact"`。

`ui_flow record` 和 `ui act save_flow` 只记录可回放的步骤。等待请指定选择器，输入和追加文本通过变量回放。录制时遇到无法回放的步骤，会在整批操作开始前报错。`save_flow` 仅在执行和最终断言均通过后保存。回放时仅 `repair=true` 可检查已声明的备用选择器，隐藏断言只检查原选择器。旧草稿无法读取时，用 `ui_flow stop` 指定原项目、设备和 `discard=true` 丢弃。

`ui perf` 只用主屏的逐帧时间戳判断滚动流畅度。采集命令失败时停止操作，返回 `PERF_CAPTURE_FAILED` 和诊断资料标识。采集成功但未确认移动、帧数不足或时间戳不连续时，返回 `inconclusive`。传入 `bundle` 可同时比较操作前后的内存。成对采集时加 `bundle` 和起点独有的可见 `selector`，每次恢复到相同位置。`device compare_perf` 核对可见控件、滚动区内容、屏幕、手势与采样条件。仅有像素差别的内容需另行查图。旧报告缺少起点证据时只能分别描述。

需要原生手势的批量操作和流程回放会在本次调用内复用 UITest 连接。调用结束时仅清理本次创建的辅助程序、端口转发和临时文件。遇到 `action_completed=true` 或连接中断时，先观察现有界面再决定下一步，避免重复点击或输入。

用 `run build_run hot_reload=true` 保存基线后，`run patch` 可为入口或功能模块中已被应用引用的 `rawfile`、`resfile` 和 ArkTS 源码生成 HQF。补丁也可包含消费模块通过 `file:` 依赖的已声明 HAR，包括间接依赖、HAR 入口文件及 `src/main/ets` 下的源码。省略 `files` 时自动检查已记录文件的改动。传 `restart=true` 在安装后重新启动。使用新的单入口热更新基线时，`restart="auto"` 会在执行前比较 SDK 解析的代码结构。仅当改动限定在已有 ArkUI 内联 `onClick` 中给 `this` 字段赋值的字符串或数字常量时保留进程。其余受支持的补丁预选重启。查看 `restart_reason` 并再次触发对应交互以验证效果。连续补丁保留已应用的改动。显式列出 `files` 时也要包含本轮改过的历史补丁文件。用 `run reset_patch` 恢复原安装包。

记录热部署基线时核对源码、构建产物哈希和设备安装回执。使用已有包记录基线时，需要 MCP 构建生成的对应回执。源码与已安装的包无法对应时，后续自动 `build_run` 会完整构建。

给 HSP 打 ArkTS 或资源补丁时，在 `run build_run hot_reload=true` 中传 `hot_reload_module=<HSP 模块>`，构建、安装 HSP 和声明的依赖包，并记录该模块的基线。随后在 `run patch/reset_patch` 中传 `module=<HSP 模块>`。`restart=true` 会启动记录基线时使用的 Ability。功能模块也可通过 `hot_reload_module` 选择基线，应用可用对应模块的资源上下文读取补丁内容。

一次修补多个模块时，在部署时传 `hot_reload_module=["entry","shared"]`，再用 `run patch` 提交涉及这些模块的文件。模块共享同一份安装基线，补丁由同一次 Quick Fix 安装。后续补丁会保留组内既有改动，发现未提交的既有补丁文件改动时会拒绝本次安装。用组内任一模块执行 `run reset_patch` 可恢复整个原始安装包集合。

`project action=templates` 列出 `empty-ability`（默认）和 `native-cpp`。创建 Native C++ 模板会加入 CMake、NAPI 示例和 ArkTS 调用页。`code action=check` 可同时检查 `.ets` 与 C/C++ 文件，返回合计及分语言诊断。`fix=true` 只用于纯 ArkTS/TypeScript 文件。

`project action=export_page` 接收本地 JSON 计划。HTML 设计稿沿用上游 DevEco Code 的 Chromium 排版和双主题参考帧。导出时会按浏览器实测结果生成指定视口的原生 ArkUI 首稿。需要已有 Google Chrome，或在 MCP 的环境变量 `DEVECO_CHROME` 中指定 Chromium 可执行文件的绝对路径。浏览器只读取本地静态设计及其资源；缺少浏览器或资源时，任务会报告失败。

例如，将以下片段保存为 `design.html`，与 `plan.json` 放在同一目录。按实际画布填写 `viewport` 的逻辑宽高。真机验收时，先用 `ui action=displays` 读取目标显示屏的 `vpr`，再填入 `source.scale`（默认 1，支持 1 到 4 及其中的小数）。真机视觉验收使用同密度参考图与原始整屏截图，按上游 HTML 完整模式的首帧 80 分门槛评估。

```html
<style>
  .card { padding: 16px; color: #18232e; background: white; }
  @media (prefers-color-scheme: dark) { .card { color: white; background: #18232e; } }
</style>
<section class="card"><p>任务清单</p></section>
```

```json
{"module":"entry","page":"DesignPage","source":{"format":"html","file":"design.html","viewport":{"width":360,"height":640}}}
```

多屏原型可先在计划顶层设置 `section:"screens"`，省略 `output` 查看候选，再用 `source.screen` 选定一个屏幕。支持用空格组合 ID、类名和数据属性，如 `"#preview [data-device=phone] .app"`。出现纵向裁切时，先检查 `clipped_boxes`。若设计确实需要内容滚动，用 `source.scroll` 指定唯一的 `#id` 或 `.class`。生成的滚动容器不改变原稿截图。原生范围控件需要明确的数值，纯装饰图形需要单独审查交互。

普通窗口和全屏页面都可用 `ui displays` 和 `ui windows` 读取显示屏大小、密度和上下系统栏高度。在 `source` 中设置实际 `scale` 及 `window`，例如 `{"width_px":1080,"height_px":2340,"top_px":108,"bottom_px":72}`。工具会按实际内容区再渲染两种主题的 `window_reference`，每张最多四百万像素。仅这张额外参考图会排除已声明并确认位于边缘的模拟系统栏，避免重复占位。若目标窗口位置不再匹配会报错。生成代码仍取决于原稿的 `viewport`，宿主已开启全屏时请设置 `fullscreen:true`，参考图的上下留白区会使用该主题的 HTML 画布底色。保存原稿评分，再将同一张完整设备图与窗口参考图单独比较，第二次不传原稿的 `score_layout`。用 `aspect_mismatch` 核对宽高比，跨轮比较时应使用同一份评分脚本。

1. 将计划传给 `export_page`。省略 `output` 可只读检查摘要；提供新的绝对目录可保存原稿、媒体、浅色和深色各自的布局 JSON、逐屏 PNG 和长页总览。两种模式分别记录实际坐标、计算样式、文字行框和资源。生成的 ArkUI 文字使用系统字体。`rendered_fonts` 记录 Chromium 实际使用的字体及字形数量，便于排查两端渲染差异。单帧上限为 400 万物理像素。滚动时以主要纵向滚动区为准；横向溢出及其他滚动区会列入结果。本地 CSS、PNG、SVG、WOFF/WOFF2 资源按 HTML 目录解析，也可通过计划里的 `assets` 映射到计划目录内的文件。
2. `candidate_page` 已包含可审查的 ArkTS。常规行列、间距、滚动、图片和文字采用浏览器实测尺寸，同一段落里的强调文字可保留各自的字号、颜色、字重和斜体。适用的中英文段落使用浏览器实测的行宽和行距，按设备字宽有限调整字距。系统字体按可用宽度自然换行，原文显式换行和空格保留。按 `skeleton.review` 的主题和节点检查复杂布局、特殊字体与控件，结合参考帧补全交互并验证视觉效果。将 `arkts_plan` 作为 `plan` 第二次调用 `export_page`，使用新的输出目录，即可得到 `import_page` 使用的导入计划。已有 ArkTS 也可直接使用 `source.format="arkts"`；其 `assets` 键是媒体资源名。修订现有页面时填写当前页面的 `replace_sha256`。
3. 全屏页面使用 `source.fullscreen: true`。如果设计稿画了系统栏，按元素 ID 或唯一类名（如 `.status`）填写 `source.system_bars`，例如 `{"status":"osStatus","gesture":"osGesture"}`。在目标 Ability 的 `onWindowStageCreate` 中按返回的 `window_setup.before_load_content` 配置主窗口，再执行原有的 `loadContent`。API 23 及以上的 V2 页面使用 `@Env(SystemProperties.WINDOW_AVOID_AREA)` 读取当前窗口的 vp，背景铺满，前景按状态栏、挖孔和导航条避让一次。普通窗口由宿主消费安全区。预览导入并应用后，实际构建、部署，分别验证控件状态和页面外观。[上游 HTML 转 ArkUI 的布局与安全区规则](https://gitcode.com/openharmony-sig/deveco-code/blob/d93b90ebeac05d35a3bf607ae692d5f5c28c1a60/packages/opencode/resources/skills/hmos-design-to-arkts/references/others-html/full/stages/02-convert-html-to-arkui.md)
4. 每个主题用 `ui visual` 将 `layout[].frames[0]` 的浏览器原图与当轮真机整屏原图送入固定版本的 `score_script`，传入该主题的 `score_layout` 以使用实测系统栏区域，默认 80/100 达标。评估首次生成时保留该次成绩，修订后的成绩另计。滚动帧用于检查后续内容。ArkTS 暂存计划默认携带浅色首帧，独立组件参考图可用 `component_reference` 指定。[上游 HTML 视觉校准](https://gitcode.com/openharmony-sig/deveco-code/blob/d93b90ebeac05d35a3bf607ae692d5f5c28c1a60/packages/opencode/resources/skills/hmos-design-to-arkts/references/others-html/full/stages/05-visual-calibration.md)

`project action=import_page` 将已导出的本地 ArkUI 页面和媒体导入所选的 `entry` 或 `feature` 模块。`plan` 指向本地 JSON，暂存文件路径以该 JSON 所在目录为准。

```json
{"module":"entry","page":{"name":"DesignPage","source":"Export.ets"},"media":[{"name":"hero.png","source":"hero.png"}]}
```

先调用 `import_page` 预览并用 `job read` 打开 `review_artifact`，再传回 `review_sha256` 应用。导入会注册 `pages/DesignPage`，媒体写入 `resources/base/media`。同名同内容的媒体可以复用。修订现有页面或媒体时，为对应条目填写当前文件的 `replace_sha256`。仅修订媒体时，填写 `page.name` 和 `page.replace_sha256`，省略 `page.source`。暂存或目标内容变化后需重新预览。用 `project build` 检查编译，用 `ui visual` 或 `project verify` 检查效果。

`project action=build` 和 `run action=build_run` 接受 `debug_line=true`，向 Hvigor 传入 `debugLine=true`。与 `hot_reload=true` 一起使用时，后续 `run patch` 沿用该基线的设置。显式请求 `debug_line=true` 必须构建，不能与 `skip_build` 同用。

`code action=debug op=start project=<绝对路径> target=<设备>` 构建、部署和启动 ArkTS 调试。可指定 `module` 和已声明的 `ability`，传 `stop_at_entry=true` 在入口暂停，传 `skip_build=true` 部署现有构建包。通过 `job wait` 获取 `session_id`。`op=attach` 可用 `project` 或 `bundle` 附加已运行的调试应用，可传 `pid` 核对进程身份。设置 `project` 可按源码位置调试，附加时可用 `module` 限定源码映射。后续用同一会话查询状态、调用栈、变量和事件，或控制执行。

对已连接、运行中的 ArkTS 主线程，用 `code action=debug op=cpu_profile session_id=… seconds=2` 采样 1 到 10 秒。在 `ui action=act` 的同步 `steps` 中指定 `cpu_session` 则只采本次操作期间的样本。调试会话须在同一个 MCP 进程中，设备必须一致，被调试进程须在默认屏幕上独占前台并持有焦点。操作会改变界面，`manual_setup:true` 可保留权限弹窗。断点可能暂停应用。

`diagnose action=stack` 传 `cpu_profile.report_artifact` 的值作为 `artifact_id` 即可离线复核，也可改传绝对路径 `file`。指定 `project` 会核对当前构建的源码映射。原始位置保持不变，`location.status` 区分源码、映射、过期和未解析，不能据此确认设备包和本地构建相同。采样失败时先检查 `cpu_error` 和已执行步骤。用 `code action=debug op=stop` 结束调试会话。

`break_add` 使用 `file` 和从 1 开始的 `line`，根据当前构建的 source map 映射到已加载脚本。也可传 VM 脚本 URL 和生成行。`query` 支持局部变量、对象自身的数据属性和字面量，可组合括号、取反、算术、比较、短路逻辑及三元运算。条件求值失败时会保留暂停并记录错误事件。`text` 设置命中后写入事件并继续执行的日志点。`eval` 读取暂停帧中的表达式结果。`set` 用 `symbol` 指定变量，`query` 指定 JSON 原始值，以 VM 读回值判断是否写入。

`vars` 可用 `symbol` 读取指定局部变量或其自身的数据属性，省略时列出帧内作用域中的变量。

需要调试 Worker 时，先用 `op=threads` 启动发现，再触发应用中的 Worker。把返回的 `thread` 传给断点、执行控制、栈、变量及事件操作。各线程事件游标独立。

在 `start` 或 `attach` 时传绝对 `output_path`，可创建或追加 ArkTS NDJSON 事件文件。主线程和 Worker 的记录均带会话和线程 ID。`stop` 返回日志是否完整，单文件上限为 16 MiB。

`break_add` 可用 `disabled=true` 创建禁用断点。`break_enable`、`break_disable` 和 `break_remove` 接受断点 ID（`query`）、`file` 和 `line`，或 `all=true`。`break_list` 和批量删除可用 `break_kind` 区分普通断点与日志点。`hit_count` 支持 `N`、`=N`、`>=N`、`<=N` 和 `%N`。日志点可传带 `{变量名}` 的 `text`，或传 `log_expression` 计算复合表达式的值，级别由 `log_level` 指定。`events` 可用 `query` 传逗号分隔的事件名，用 `wait` 等待新事件，用 `line` 传上次返回的非零 `cursor`。

`device screen operation=status` 可读取系统报告的超时时间和当前屏幕状态。`sleeptime` 的 `timeout_verified` 仅说明是否读回超时配置。屏幕变暗仍不算休眠。`device system operation=timezone` 建议使用设备支持的地区和城市名，如 `Asia/Singapore`。

`device action=network_sim` 用 `operation=presets` 查询预置场景。若服务关闭，查询会短暂开启服务并核对恢复结果，不启用具体场景。如需只读观察，用 `list` 或 `status`。通过 `operation=start` 开启设备弱网，传 `scenario_id` 或 `name` 加全部上下行带宽（bps）、延迟（ms）和丢包率（0–1）。`list` 和 `status` 返回设备标记的活动场景，`stop` 只停止 MCP 管理的模拟并清理所属自定义场景。有效流量指标须由测试另行记录。

`device action=location` 使用 `testhelper` 开关模拟定位，`operation=set` 接受经纬度或绝对 GPX 1.1 路径 `local`。模拟坐标供调试签名的应用使用，测试后调用 `operation=disable`。`device action=playback` 查询或控制系统媒体会话，控制时使用 `session_id` 或能匹配到唯一会话的 `bundle`，`seek` 以 `position_seconds` 指定位置。媒体操作要求所选设备允许 HDC 执行系统的 `ohos-avsession-manager`。

建项时，`device_types` 接受 `phone`、`tablet`、`2in1`、`car`、`wearable`、`tv` 的非空组合，默认 `["phone"]`；去重后写入 `entry/src/main/module.json5`，并在结果中返回。非法类型、已有文件冲突或不可用的 API 映射在写入前报错。

模拟器 `start` 的 `boot_mode` 可选 `coldboot`（保留数据冷启动）、`snapshot`（恢复已保存的 Quick Boot 快照）、`reset`（**清空实例数据**），省略时使用实例默认设置。`snapshot` 需要 `hot_boot=true`、已有 VM 快照及本次恢复日志证据；无快照、SDK 恢复失败或无法证明恢复时明确报错，不改用冷启动。快照可能恢复原 HDC 端口；与请求端口不一致也会报错。

`hdc_port` 是 10000–16555 的整数，仅支持单实例；占用时报错，不自动换端口。`window=false` 无窗口启动。已运行实例只接受不带启动设置的等待请求；要改变模式、端口、窗口或路径，先显式停止。启动最长等待 3 分钟，只有匹配实例真正完成开机才成功；取消、超时或失败不自动重启、重置或停止实例，保留失败诊断供检查。

本服务独立实现这些能力，不依赖上游 CLI；Skill 的存放位置和更新由用户决定，不随版本自动分发、迁移或同步，也不引入 Windows NTLM 代理。

内置 7 个 Skill，项目副本可用 `skills action=compare host=codex scope=project project=<绝对路径>` 只读对比。

| Skill | 用途 |
| --- | --- |
| `hmos-arkui-develop-skill` | ArkTS/ArkUI 编码、多页面本地预览与会话刷新。按需查阅 API 卡片（`quick-apis`）和约束规则（`quick-rules`）。来自上游 DevEco Code，MIT 许可 |
| `hmos-runtime-fix-skill` | 闪退、崩溃、白屏排查流程和 9 类崩溃模式库；已改为使用本服务的 `diagnose`、`device log`。来自上游 DevEco Code，MIT 许可 |
| `hmos-test-design` | 新工程本地验收、改动关联页面检查、自定义计划和 Hypium 测试 |
| `hmos-performance` | 快滑、冷启动、内存和同条件对比 |
| `hmos-design-to-arkui` | 本地 HTML 转 ArkUI、导入审查与多设备适配 |
| `hmos-ui-verification` | 真机批量操作、布局检查、复用截图和视觉复核 |
| `deveco-mcp-workflow` | 各种场景下该用哪个 deveco 工具、按什么顺序调用 |

项目级导出（`scope=project` 或 `init --project`）写入 `<project>/.agents/skills`，Codex、Claude Code、Cursor、Qoder、OpenCode、DevEco Code 都会读取这个目录，一份即可通用。

服务还提供 MCP **Resources**（`deveco://skills/<name>`）和 **Prompts**：`fix-build`、`debug-crash`、`analyze` 和 `upgrade-sdk`。需求规划交给宿主自带的 Plan 模式。

录屏回执安全：`ui action=record_receipts` 可离线查看（target 是原始连接键）。确认文件名后用 `record_archive target=<原键> name=<完整文件名> reason=<说明>` 保存完整回执并释放占位；`record_restore receipt_id=<id>` 仅恢复到空槽，不自动认领身份或停止设备。旧格式未绑定身份的回执必须先归档，不能用于操作复用端口。归档不停止正在录屏的服务，亦不删除视频。

FPS 无有效数据返回 `verdict=inconclusive` 和 `diagnostic_artifact`；`reasons` 列出未满足的证据条件及对应手势序号。用 `job action=read artifact_id=<id>` 查看 stdout/stderr/退出码。两路采集同时进行，手势不重复；`fps_only` 仅代表逐秒正 FPS 样本，零样本另报，不代表逐帧卡顿通过。

验收以 macOS、鸿蒙真机及支持的手机、平板和折叠屏模拟器为主；Windows/Linux 以 GitHub CI 检查为准，不要求额外真实 SDK 或媒体验收。当前模拟器环境不支持有效逐帧采样，帧数据全零按环境限制处理，不再作为 MCP 缺陷追查；返回值仍保持 `inconclusive`，不伪造帧率。真机数据按实际采样判断，数据不足仍不作质量结论。性能以当前测试及既定预算为准，不再追查历史慢调用和历史帧间隔。手表卡片不纳入验收范围，其他受支持设备的卡片链路按各自实际结果验收。录屏保留现有功能与基础校验，不另设长录制、受控音画同步或麦克风来源验收门禁。

宿主兼容验收以 Codex 为准，不要求 WorkBuddy 专项验证。Debug/Release 自动签名及云证书/profile 创建删除不追加重复实测门禁；既有功能、回归测试及云端失败反馈保留。

设备平台操作统一在 `device`：`action=app` 配合 `operation=list/info/foreground/start/stop/install/uninstall/clear_cache/clear_data`，无需工程目录。安装传入 `files`（HAP 与应用内 HSP 一起传入）、`user`、`install_timeout`（SDK 秒数）；不提供应用间 HSP 安装，[平台安装说明](https://github.com/openharmony/docs/blob/master/zh-cn/application-dev/tools/bm-tool.md#安装命令install)明确未向第三方应用开放该能力。结果为后台任务，使用 `job wait` 继续等待。卸载和清数据需要 `allow_data_reset=true`。`start` 接受 bundle/ability/module 或 Want 的 URI/action，仅确认系统接受请求，不等于应用正常运行。

`file operation=exists/delete remote=...` 只删除指定文件，不递归删除目录，失败不重复尝试。`clipboard operation=read/write/clear` 使用设备 testhelper。`screen` 提供 size/status/wake/sleep、rotation/rotate（value=0..3）、rotation_lock（布尔值）、sleeptime（毫秒、-1 或 restore）和 viewmode（dark/light）；`system` 提供 time/timezone 的读取与设置，以及 unlock/control_center/notification_center 手势。设备缺少权限或命令时明确失败；结果中的 `verified`、`state_verified` 和 `runtime_verified` 限定证据范围。滑动不代表成功解锁，密码锁仍需要用户解锁。旋转只发送一次设置请求，最多等待 2 秒读取实际方向；UiTest 可能同时解除旋转锁，调用方需显式恢复。viewmode 查询返回当前深浅色及数据来源。从 AbilityManagerService 已就绪记录末尾的系统配置读取主屏颜色模式。缺少有效记录或颜色值会返回错误。此查询不判断自动切换计划；设置回执与应用实际配色需分别核实。测试修改设置后应按原值恢复；sleeptime=restore 取消 MCP 设置的息屏覆盖。安装的 install_timeout 遵循 bm 的 180–600 秒范围。剪贴板保留原始空白与特殊字符，写入/清空后读取校验；time/timezone 返回去除命令提示的值，便于恢复原设置。

API 26 及以上设备上，明确同一个应用、单一前台主窗口且每项都有 `key` 的 `ui find` 查询可使用 ArkUI Inspector。返回的 `source:"arkui_inspector"` 标识当前可见组件树，节点序号只适用于本次结果。隐藏断言、操作定位、跨窗口查找和无障碍专有筛选继续使用 UITest。读取中发现窗口发生变化或数据不完整时立即报错。

`ui {action:"find",selectors:[{key:"save"},{text:"取消",text_match:"exact"}]}` 在同一张新界面树上查找 1～128 个控件。结果按输入顺序返回，每项包含匹配总数、当前页和下一页位置。每项默认返回 1 个，`limit` 和 `offset` 应用于每项，总返回上限为 2000 个。一次快照里有未匹配项时只补查一次窗口上下文。

例如 `device {action:"app",operation:"foreground",target:"<serial>"}` 查询前台，`device {action:"screen",operation:"viewmode",value:"dark",target:"<serial>"}` 切换深色；`ui {action:"find",window:123,selector:{text:"保存",text_match:"prefix"},timeout_ms:3000,target:"<serial>"}` 等待指定窗口的匹配控件。查找结果用 offset/limit 分页；选择器还支持 description、focused、scrollable、long_clickable、checkable、within（子树 id/key）和负 index。保留结构化选择器，支持 XPath 1.0 和正则，不解析 CLI DSL/Base64。`project clean` 可传 modules（含 name@target）、execution_mode 和 wait；不传模块保持 SDK 默认清理范围。

`ui tree` 先按 `depth`、`interactive` 等条件筛选，再按 `offset` 和 `limit` 分页。每页返回 `shown_nodes`、`filtered_nodes` 和 `next_offset`。翻页时会重新读屏，屏幕或筛选条件改变后从头查询。按文字正则找控件用 `ui find` 的 `selector.regex.text`。在 `ui` 工具中，`grep` 和 `max_chars` 只用于 `test_log`。

`find` 和 `assert` 未匹配时仅补查一次窗口上下文，返回锁屏、桌面、应用或未知状态。页面叠加时，旧入口可能留在控件树中。首次进入先从 `controls` 或控件树中找新页独有特征，再用 `visible` 验证。`hidden` 通过只表示所查树中没有匹配项，业务结果需要独立验证。

`project build` 的 `synced` 是布尔值，表示本次是否执行同步，触发原因单列为 `sync_reason`。`project test` 的编译错误返回 `BUILD_FAILED` 及源码诊断，非编译执行失败与成功退出但缺报告分别保留不同分类。

## 字体、签名与复杂定位

`device {action:"font", operation:"info"|"install", local:"/absolute/owned.ttf", target:"<serial>"}` 读取字体名称或安装字体；卸载使用 `operation:"uninstall", name:"字体名称"`。命令依赖设备的 testhelper 和系统字体服务，明确报告不支持或权限不足。上传文件在成功、失败和取消后清理；命令完成不代表应用渲染已验收。

当前模拟器环境不提供字体安装所需的系统服务，安装和卸载不要求成功验收，以具备服务的真机为准；字体名称读取单独判断，不将系统服务缺失认作 MCP 缺陷。

`project {action:"build", project:"/absolute/project", signing_config:"release"}` 单次选择已有签名配置，成功、失败和取消后恢复原始配置字节。`run build_run` 同样支持，显式选择时执行完整构建，不能与 `skip_build` 同用。恢复记录只保存被修改的配置名称片段，不复制配置备份；进程意外退出后，下次构建先恢复。配置发生并发修改时保留现场并报冲突，不覆盖外部编辑。

构建会先移除本次产品、模块及 target 范围的最终打包文件并重新生成，保留编译中间缓存；依赖的共享模块 HSP 同步重新打包，失败时不返回旧包。`deploy`/`skip_build` 遇到多份包时校对 ZIP 应用内容，仅在内容相同且签名候选唯一时选择签名包；内容不同或存在多份不同签名容器均报冲突，文件时间不能证明包归属。自动热更新基线记录完整模块集合及各自 target，增减模块或切换任一 target 后执行完整构建和部署。

`sign {action:"auto", type:"release", project:"/absolute/project", team:"<explicit team>"}` 自动准备密钥、发行证书和 Release Profile，校验证书、密钥、包名、有效期、ACL 和 Profile 签名后，写入 `<product>_release` 配置，保留 product 的默认签名引用。返回的 `next` 指明使用该配置构建。默认 `type:"debug"` 保持原流程；Release 不注册设备。配额不足、Profile 创建失败均明确失败，不写入不完整配置；不重试结果不确定的云端创建，不自动撤销原有证书。

所有结构化 UI 选择器支持 XPath 1.0 元素查询及多字段正则，例如 `selector:{xpath:"//Button[ancestor::Row]",regex:{text:"^(保存|确定)$"},regex_flags:"u"}`。正则字段为 text/description/id/key/type/bundle/window/page，默认 flags 为 `iu`，可传不重复的 i/m/s/u；空字符串表示区分大小写。XPath、正则、普通属性和 within 范围取交集，最后应用 index；支持 find、assert、act、批量操作和流程。只接受元素结果，属性、文本或标量查询报错；复杂求值超过 100ms 返回 UI_QUERY_TIMEOUT，不截断结果制造成功。使用结构化参数，不解析 CLI DSL/Base64。

## 知识包

知识包是一个 `.tgz`，包含三个文件：

- `manifest.json`
- `index.db`：FTS5 全文索引，附带中文查询分词用的词表
- `docs.zip`

内容包括华为鸿蒙官方文档（开发指南、API 参考、最佳实践、FAQ、版本说明，约 1.47 万篇），以及本仓库 `knowledge/` 目录下的 ArkTS 规则、31 个编译错误案例和上述 Skill（含崩溃模式库和 ArkUI 速查）。

- **内置：** npm 包 `@deveco-mcp/kb` 是可选依赖；本地开发时也可以用 `kb-dist/current`。
- 本地搜索默认 `match=all_terms`。需要任意词匹配时显式指定 `match=any_term`。更新时指定的版本或标签不兼容就报错，不会自行改装旧版。
- `knowledge action=update` 以任务形式运行。用 `wait` 指定首轮等待毫秒数，`wait=0` 立即取得任务 ID。`check=true` 只查询，不接受 `wait` 或 `force`。更新时从 npm 下载，校验 sha512，解压到临时目录，检查结构，原子切换版本，并保留上一版本以便 `rollback`。`file=<path.tgz>` 安装本地知识包；默认从官方 `@deveco/deveco-cli-knowledgebase` 的 latest 生成知识包（API 兼容性检查）；`file=pack` 选择配置的成品包。`check=true` 使用同样的来源/版本解析，本地文件/URL 检查明确拒绝而非忽略。本地增强指纹与上游版本分别报告，同内容不重复安装，`force=true` 强制重建；旧包缺指纹显示 unknown/建议刷新。
- **构建与发布：** `node bin/deveco-mcp.mjs kb-build <上游包目录> kb-dist --version x.y.z` 生成可以发布到 npm 的包。`doctor remote=true` 会提示是否有新版本，但不会自动下载。

知识包切换前会核对当前版本，发生并发冲突时报错。Windows 上目标文件被短暂占用时，原子写入只对同一次文件替换做有限等待，耗尽后保留原文件并报错。

知识包回收保留当前版本、一个必要回滚版本和仍被新版 MCP 进程打开的版本；更新或回滚完成即回收其余版本，进程退出后的占用在后续维护中释放。下载/转换临时目录用完即删，中断残留、`<state>/backups/` 内的临时修复副本最多保留 24 小时（正在使用时延后）。状态库损坏时返回 `STATE_CORRUPT`，不会自动移走或重建数据库。这些目录只放可回收数据，不创建常规修复备份；永久交付、凭据和用户资料不能放入其中。清理复用同一个后台定时器，启动和每小时检查，已知到期时间参与调度；文件流式异步删除，失败路径持久跳过并精简提示。旧版 MCP 没有占用登记，更新/回滚知识包前须先重载所有仍在运行的旧版实例。

入口图谱 `project action=entries` 返回静态声明：`main` 对应模块的 `mainElement`，`device_types` 为模块声明的兼容设备，`runtime_verified: false` 不代表已安装或可成功启动。`launch` 保留所选 `product`，可补上明确的 `target` 后调用。`source.line` 按对象路径定位当前条目的 `name` / `shortcutId` 声明，不会匹配到同名 metadata；无法定位时返回 null。配置结构错误返回 `PROJECT_INVALID`，并列出文件及字段路径。`formConfigAbility` 仍只在同模块内校验。启动返回 `FAIL_NO_PROCESS` 表示未观察到进程且没有新崩溃记录，应检查安装、进程名及设备日志；仅有新崩溃记录才返回 `FAIL_CRASH`。

## 架构

```text
src/
  cli.ts        入口：mcp | doctor | init --host <h> | serve-lsp [--cpp] | kb-build | kb-update
  mcp.ts        最小化的 MCP stdio JSON-RPC（tools、resources、prompts、取消）
  server.ts     工具注册；JSON Schema 在第一次 tools/list 时才生成
  jobs.ts       任务定义（build、build_run、deploy、流程回放、知识包更新、自动签名）
  tools/        15 个工具（zod schema；领域模块在首次调用时才加载）
  domains/      project、device、ui、uitest、flows、code、diagnose、knowledge、kb-build、skills、hostconfig、auth、sign、emulator、hotreload、doctor、resources
  core/         config、toolchain、proc（按进程树结束）、db（node:sqlite WAL）、jobs、artifacts、sessions、lsp-client、errors、files
knowledge/      规则、错误案例、Skill（崩溃模式库在 hmos-runtime-fix-skill/references；知识包和 resources 的来源）
templates/      工程模板
resources/      内置的 arkts-check.cjs、hypium uitest agent、许可证
tools/          build.mjs、bench.mjs（含性能预算检查）、upstream-sync.mjs + upstream/（全量抽取与决策表）
test/           unit / integration / e2e / model；support 与 fixtures 共用
```

构建将 `knowledge/`、`templates/` 和 `resources/` 固化到所选构建代的 `assets/`，发布包也从该快照读取资源及第三方许可证；代次入口见 `dist/current.json`。源码工作区在 `npm run build` 时清理带现行协议标记且已无使用者的旧构建。

任务机制用一个小型的持久化步骤执行器代替了 LangGraph：

- 每一步的输出在下一步开始前保存。
- 有副作用的步骤（安装、签名）执行前先记录意图，完成后记录回执。
- 如果在两者之间崩溃，任务会进入 `needs_input`，不会盲目重做。
- 普通可重试步骤在检查现场后可用 `job resume force=true` 重做。安装和 UI 流程的未确认副作用不能强制重放，核对外部状态后需用新任务表达新的执行意图；自动签名的云端创建和配置提交仍须通过回执核对，`force` 不能跳过保护。
- 启动时，所属进程已经退出的任务会被标记为 `interrupted`。

保留策略按时间、任务数和总大小三个上限控制。清理复用一个后台定时器，按到期时间、任务结束和每小时维护触发；不需要等待下一次工具调用。

## 开发

```sh
npm run typecheck            # 产品与公共测试模块静态检查
npm run build                # esbuild 打包
npm test                     # 全部离线单元/集成测试，不需要 SDK
npm run bench                # 握手、空闲 CPU/内存、tools/list 大小
node tools/upstream-sync.mjs # 全量上游对齐检查（有未决策、未对齐、过期决策或上游新提交时退出码为 1；--report 生成清单）
```

### 从 v0.x 迁移

v0.x 冻结在标签 `v0.4-final`。当前版本使用独立的状态目录。

- **流程：** 只支持 v2 流程，其他版本需要重新录制。检查 `.arkpilot/flows` 中的选择器。将 `textMode`、`node_id`、`bundle_name`、`clickableOnly` 分别改为 `text_match`、`id`、`bundle`、`clickable`，移除旧选择器附带的 `onScreenOnly`、`limit` 等额外字段。当前录制器生成的流程可以直接使用。
- **登录** 使用 `auth action=login` 登录所需的账号。手动打开链接时传 `open_browser=false`。自动打开失败会取消本次登录，返回 `BROWSER_OPEN_FAILED`。如果 `auth action=status` 报告登录信息不完整，请按 `error.details.provider` 指明的账号重新登录。用 `provider=developer` 或 `provider=codegenie` 可以单独查询一个账号。
- **工具名：** 已改变，以上面的工具表为准。

## 许可证

MIT。第三方声明：`NOTICE.deveco-cli`、`NOTICE.deveco-code`、`NOTICE.hypium`、`resources/licenses/`。

---

<a id="english"></a>

## English

A lean MCP server for HarmonyOS development. It lets MCP hosts (OpenCode, Codex, Cursor, …) build, run, debug and verify HarmonyOS apps with the DevEco toolchain, and query HarmonyOS knowledge offline.

Run `deveco-mcp verify --project /absolute/project` in a trusted project or call `project` with `{"action":"verify","project":"/absolute/project"}`. By default, verification runs local source diagnostics and previews registered pages in batches of up to 12 per module. No phone is required. For changed pages, pass MCP `files` or use `--changed-only --base HEAD` with Git. Check `result.verdict` and `result.coverage` for the measured scope. Use a custom `plan` for device checks, commands or baselines. See the [verification guide](docs/VERIFY.md).

- **Upstream capability mapping.** Source extraction inventories tools, parameters and commands from [deveco-code](https://gitcode.com/openharmony-sig/deveco-code) and [deveco-cli](https://gitcode.com/openharmony-sig/deveco-cli). CI checks the [current mapping](tools/upstream/decisions.json) for new commits, unmapped capabilities and stale decisions.
- **Light.** Eight direct runtime dependencies. Storage uses the built-in `node:sqlite`. Language servers and checkers start on demand and shut down when idle.
- **Built for AI hosts.** 15 tools named by intent, all enabled by default. Responses are structured and bounded. Tool errors include `code`, `category` and a recovery `hint` where available. Long operations become jobs.

### Install

```sh
git clone https://github.com/like3213934360-lab/deveco_tool.git && cd deveco_tool
npm ci && npm run build
```

Requires Node ≥ 22.18, plus DevEco Studio or the Command Line Tools. Devices are optional; they are needed for run/ui/device.

Hosts launch `bin/deveco-mcp.mjs`. In a source checkout it verifies the source fingerprint and all compiled outputs, builds stale/missing outputs locally before starting, and refuses to run old code if that build fails. npm packing rebuilds the package; an incomplete or mismatched installed package fails explicitly. The version is compiled into the code; startup logs and `doctor.server.build_id` identify the actual build.

Builds publish immutable directories through an atomic pointer and retain lazy chunks and assets for existing connections. Source checkouts use `bin/deveco-mcp.mjs` as the launcher. Running connections keep their original build until the host reloads MCP. Builds and packaging reclaim generations marked with the current lease protocol and retain any used by active hosts or children. npm archives contain only the active build.

Register the server and export the skills in one step (cursor, claude, codex, opencode, trae-cn, codebuddy, qoder, pi; existing entries are kept unless you pass `--force`):

```sh
node bin/deveco-mcp.mjs init --host cursor                 # user config (~/.cursor/mcp.json + ~/.cursor/skills)
node bin/deveco-mcp.mjs init --host codex --project .      # project config (.codex/config.toml + .agents/skills)
```

Editors can also use the SDK language servers directly: `node bin/deveco-mcp.mjs serve-lsp [--cpp] [--project <root>]` (stdio).

Or add it by hand:

```json
{
  "mcpServers": {
    "deveco": {
      "command": "node",
      "args": ["/absolute/path/to/deveco_tool/bin/deveco-mcp.mjs", "mcp"],
      "env": {
        "DEVECO_CONFIG": "/absolute/path/to/deveco-mcp.json"
      }
    }
  }
}
```

`deveco-mcp.json` is optional. If you omit it, the server uses the default DevEco Studio location.

```json
{ "studio": "/Applications/DevEco-Studio.app" }
```

Other config keys:

| Key | Purpose |
| --- | --- |
| `clt` | Command Line Tools path. Configure either `studio` or `clt` |
| `appanalyzer_clt` | Separate Command Line Tools root for AppAnalyzer |
| `profiler_clt` | CLT root for the startup profiler and offline memory analyzer (26.1+) |
| `java_home` | JDK to use |
| `state_dir` | State location; default `~/.deveco-mcp` |
| `retention_days` | Fixed at 1. Local screenshots, recordings, logs and unmodified `save_path` / `test_export` copies expire after 24 hours |
| `max_jobs` | Default 200 |
| `max_artifact_mb` | Default 512 |
| `session_idle_minutes` | Maximum idle time for sessions, default 10 minutes. The ArkTS checker closes after at most one minute and language servers after at most three minutes |
| `auto_accept_ui_agreements` | Automatically accept agreement and permission dialogs during UI actions, batches, replay and deploy/test assertions. Default `true`; uses text and control state within the same window, reports `agreements_accepted`. Observation alone does not accept |
| `auto_complete_ui_onboarding` | Complete recognizable first-run setup, welcome screens and feature tours with existing defaults. Default `true`; reports `onboarding_completed`. Consent uses its separate setting; observation remains read-only |
| `kb_source` / `kb_upstream_tag` | Defaults: `upstream` / `latest`; opt in to `daily` |
| `kb_package` | Pack npm name. Custom names require an explicit `kb_source` |
| `npm_registry` | Registry used for knowledge pack updates |

While MCP is running, cleanup follows file expiry deadlines. Deletion catches up after shutdown or sleep. Local caches and tracked export copies expire; phone gallery originals, project baselines and permanent verify bundles remain. Operation metadata lives in SQLite for 24 hours per record, retaining active operations until completion. Hot-path state older than 24 hours is reclaimed when corrupt or its module directory is gone; valid and active baselines remain. Each sweep emits at most one short failure summary on stderr and stores one record per failed path in the existing state database. Later checks and restarts skip those files without retrying; remove them manually. Regenerating a file through MCP starts a new lifetime. Database or directory access errors stop automatic cleanup in that process until repaired and restarted. Unreclaimable files do not consume the reclaimable-file quota, so actual disk usage may exceed the limit.

Check the setup with `node bin/deveco-mcp.mjs doctor [project]`, or call the `doctor` tool.

### Tools

The `ok` field of `doctor` covers the state database, toolchain and SDK, plus any requested project, device or remote knowledge checks. Read `checks` and `capabilities` for individual capabilities.

Call a known action directly. When unsure, ask `discover` with a Chinese or English goal, or `{"query":"ui.perf"}`. Goal queries show compact candidates with guidance for the first result. Exact operation names include a schema using local `$defs`. Set `detail=true` for inline schemas on all results. Replace example values and check permissions before execution. Search itself is local and read-only.

Pass every tool parameter at the top level, e.g. `{"action":"query","project":"/absolute/project","query":"HomePage","include_code":true}` on `code`. The default `DEVECO_TOOL_PROFILE=focused` shortens the advertised schema. Use `full` for more descriptions and bounds. Both profiles expose the same fields, enforce the same rules and reject a tool-level `options` wrapper. Look up action-specific fields with `discover`. [Verification plans](docs/VERIFY.md) use `checks[].options` in the plan file.

- For local ArkUI rendering, call `project` with `{"action":"preview","project":"/absolute/project","page":"pages/Index"}`. Use a trusted Stage project with installed dependencies and SDK Previewer. Up to 12 independent `variants` share compatible builds. Override page, device, theme, viewport or up to 10 tap/resize steps per variant. Default screenshots include finals and anomalies. Set `images` to `overview` or `originals` for the last 12 saved images. Pass earlier `omitted_artifact_ids` to `job read` in batches. `layout.geometry_count` counts all measured violations. Up to eight examples are shown, with confirmed geometry issues ahead of review hints. Use `screenshots:"all"` to keep every frame.
- A `preview_steps` tap accepts either `{"op":"tap","id":"save"}` or explicit pixel coordinates `{"op":"tap","x":270,"y":540}`. Replay resolves the authored `.id("save")` afresh. The ID must identify one visible, enabled `Button` with a default hit area. Missing, ambiguous or potentially obstructed targets stop replay and preserve the failure image.
- For a standalone `@Preview` use `component:{"source":"components/Card","name":"CardPreview"}` instead of page. Temporary JSON `data` (16 KiB) needs a `previewData: string` field. Avoid sensitive data in images or application logs. Single pages can use `session:"open"`, then `continue` or `close` with the same project and session_id. Idle expiry is 120 seconds. After edits, use `session:"refresh"` with the original ID to rebuild and replay up to 10 recorded steps. This consumes the old session and returns a new ID. Include `images:"overview"` on refresh to see the previous final image alongside the replay.
- For a new single-entry hot reload baseline, `run patch` accepts `restart="auto"`. It keeps the process for verified literal edits to inline click assignments and selects a restart for other supported changes.
- Use `code map` for structure, globs and file outlines, `code query` for symbols, resources or literals (scope by one declared `module`, one `file` path, or 1–200 `files`), and `code impact` for possible dependents, tests and flows. Confirm candidates with the SDK. Inspect the current language service with `code lsp op=status`.
- Use `ui layout bar_checks=true` to compare text and control centers with measured status and gesture windows on the same display. Findings use display pixels. Missing measurements cannot pass. The check also works with `source_lines` or a form matrix.
- Use `ui act` with `steps` and up to 12 distinct zero-based `checkpoints` to inspect layout. Choose `screenshots` from `final_and_issues` (default), `issues` and `all`. Check frame layouts separately from assertions. Wait by selector or use a wait step with `idle_ms` for device idle. Use `ui layout source_lines=true` to read Inspector locations when available.
- Use `job read` with 1–12 saved `artifact_ids` for a numbered overview or add `images:"originals"` for full images. A single `artifact_id` supports `images:"originals"`, `images:"overview"`, or a separate `crop:{x,y,width,height}` in saved pixels. Repeated image indices for originals or tile numbers in one overview mean identical file bytes. Read only missing frames. Specify `job_id` only to check that every artifact belongs to that job. Omit it when comparing different jobs. These reads and `ui review` with a saved test `step` work offline. Omitting the step requests a live screenshot.
- To compare two saved images of equal dimensions, call `job` with `{"action":"read","artifact_ids":["before_id","after_id"],"images":"changes"}`. `comparison.region_count` counts regions above the threshold and `regions` lists up to 12. A side-by-side crop is returned only when a change is detected.
- Rank flows with `ui_flow list query=...` and inspect them before replay. On the default screen, `ui tree/observe refs=true` issues single-use references for one `act`, valid for up to 60 seconds. Refresh stale observations. Save flows with selectors. In `ui test_start/test_step`, set limit to shorten the reply and read elements_artifact for the original matching nodes. `ui inspector` can expose debug source lines, `ui layout` compares phone, tablet and foldable states, and `ui test_export` includes a standalone HTML report with embedded screenshots.
- Use `code debug op=cpu_profile` with a running ArkTS main thread's `session_id` to sample for 1–10 seconds. Pass `cpu_session` to synchronous `ui act steps` to sample the batch instead. This requires the same server process and device, with the debugged process alone in the foreground and focused on the default display. Check `cpu_error` and the step receipts before repeating any input. Close the debugger with `op=stop`.
- Use `diagnose stack artifact_id=…` with `cpu_profile.report_artifact` or provide a local file. Add `project` to check positions against local source maps. Mapping can be unresolved or stale and does not establish the installed build's identity.
- Inspect analyzers with `device profiler operation=info`. For a running bundle, `device profile` supports `capture=snapshot` (API 24+) and `allocation` (API 26+, nativeheap only, 2–30 seconds). Captures can contain private data. Use `device memory` for offline analysis. Pass two comparable v5 scroll diagnostic IDs or launch report IDs to `device compare_perf` as before and after. Two samples cannot establish cause.
- On supported tools, `view=summary` shortens diagnostic lists and job detail. The default is `normal`. `full` increases selected page sizes within safety limits. Explicit limits win. Read checkpoints with `job status detail=true` and artifacts with `job read`. On success a duplicate output of at least 4 KiB can reference the identical result with a local JSON Pointer in `same_as`. Key receipts are preserved. Inspect `detail_omitted` for size limits.
- `job metrics` reports P50/P95 latency, content bytes, errors, repeated requests, HDC and agent calls, tree and screenshot captures and returned images for up to 512 calls in this process. Timing includes waits and excludes later background work. The counters retain no argument text. Repeats can include normal polling. `device profiler operation=status` reports offline trace cache hits. `clear_cache` only clears this process's analysis cache.

- `job metrics` includes server memory and worker cache state. Use `job release_idle` to close idle workers. `elapsed_ms` includes waits between attempts. `timing.attempt_ms` measures the current attempt and `timing.active_ms` sums known running time.
- Build preflight reports production roots and other inputs in `source_scope`. Incremental checks include previous failing roots and their direct importers. Dependency, configuration or scope changes that cannot be narrowed safely still require a project check. Counts for `scope=changed` describe this pass only. Pass test files explicitly to `code check files`. Only `checker.state` values `cold` and `warm` indicate execution. Peak RSS covers the worker lifetime.
- `project test kind=instrument_check` builds and verifies app and test packages with local signing on the default product. It returns `tests_run:false` without touching a device. Use `sync:true` to sync dependencies explicitly. Instrumented runs repeat preflight before resetting the test app. `project preview isolate:true` retains other variants on render failures. Inspect `verdict` and the measured, failed and unmeasured counts in default `project verify`.
- `device capabilities` probes executables, CPU events, refresh rate and compositor timestamps. Select `cpu:false` for a trace-only cold start. `device databases` with a listed `db` returns a schema digest. Supply `expected_schema` to compare it without returning rows. `screen status` distinguishes a timeout override from actual sleep. `network_sim presets` may briefly enable netcopilot and verifies restoration. `list` and `status` are read-only.
- `ui act` and `ui_flow replay` accept `manual_setup:true` to suppress implicit agreement and onboarding actions for one call. Selector `state` supports `present`, `visible`, `covered` and `actionable`. A known modal covering the tap point blocks input. Inspect `motion` for scroll evidence and add an assertion for the intended outcome.
- During a build, you can still use `ui_flow list`, `show`, and `check`. A check with `target` needs exclusive access to that device.
- `ui_flow check` validates saved flows offline. Add `id` and `target` for a read-only check against the current screen before any restart. Page `list` and `check` using `limit` and `offset`. Add `requires` before steps and `expect` on actions to check a visible or hidden selector. Inspect completion and failed selector evidence before retrying.
- `ui layout text_checks:true` checks for placeholder text. `state_checks` adds visible or hidden assertions by form and fold state. Specify `module` to disambiguate entry modules. `ui form form_action=platform` reads provider and storage records. `inventory` examines desktop pages, `catalog` opens the card center, and `exercise` or `matrix` adds and removes owned test instances. Inspect coverage before drawing conclusions about hidden cards.
- For static HTML, `project export_page` with plan `section:"screens"` lists screen candidates without staging files. Select a unique `source.screen`, optionally mark a clipped container with `source.scroll` or a system bar by ID or class. For standard and fullscreen windows, `source.window` with `width_px`, `height_px`, `top_px` and `bottom_px` renders an additional full-window reference at `source.scale`. Only this extra frame excludes explicitly declared system bar placeholders verified at the window edges. Match `fullscreen` to the host. Fullscreen paints the inset bands with the HTML canvas color. Keep the source score and compare the raw device capture to the extra frame separately.
- `skills export` checks all destinations first. Identical files are skipped. Local conflicts and links stop the export. `init --force` applies only to MCP registration.

| Tool | What it does |
| --- | --- |
| `discover` | Find operations, parameters, examples and Skills |
| `doctor` | Checks toolchain, SDK, devices, project, knowledge pack and logins, plus SDK compatibility (project compile/compatible SDK vs installed SDK vs device API); every failed check comes with a fix |
| `project` | `info` / `create` (template, never overwrites; `device_types` selects target devices) / `sync` / `verify` (local by default, optional `plan`) / `test` / `preview` / `build` (ArkTS preflight of the .ets/.ts files changed since the last one, then Hvigor; returns packages, or every compile error (code, file, line, cause; first 100 listed) with hints; installs dependencies first when `oh-package.json5` changed; `modules` accept `module@target`; `task=compileNative` builds C/C++ and writes `.idea/.deveco/cxx/compile_commands.json` for clangd) / `clean` / `stop_daemon` (hvigor) |
| `run` | Multi-device apps (e.g. phone + watch entries) build and install only the modules whose `deviceTypes` match the target device; existing project signing is used as-is. With several devices and no `target` it never picks one: it lists them (name, real device or emulator, matches the project) so the agent asks the user; `target` takes a serial or a device name. `build_run` (build, install, launch, smoke verdict `PASS` / `FAIL_CRASH` / `FAIL_NO_PROCESS` / `FAIL_BLANK`, optional UI assert; a startup crash comes with its diagnosis and the project source location; with a valid baseline, edits to existing entry code are patched and the app relaunched, anything else deploys fully with the reason, an unchanged project only relaunches, `run_mode=full` forces a full deploy; `then_flow` walks to a saved page after the deploy; `skip_build` deploys existing packages, `uninstall_first` reinstalls cleanly) / `deploy` / `launch` / `stop` / `uninstall` / `patch` / `reset_patch` |
| `job` | `metrics` / `release_idle` / `resources` / `release_resource` / `wait` / `status` / `list` / `cancel` / `resume` / `read` (line-paged logs with `grep`) |
| `code` | `map` / `query` / `impact` / `check` (warm ArkTS static checker; `fix` applies safe auto-fixes) / `lint` (`config_path`, `incremental` for uncommitted files, `output_path`) / `api_scan` (files or `modules`, `output_path`) / `api_versions` / `lsp`: hover, definition, declaration, implementation, references, symbols, workspace_symbols, diagnostics, completion, signature, call_hierarchy (`direction` callers / callees). Locate code by `symbol` plus a line hint instead of exact columns / `lsp_restart` (`language` restarts only ArkTS or C++) |
| `device` | `list` / `info` / `capabilities` / `log` (filter by bundle, level or regex; `from`/`to` relative ages, e.g. `from="5m", to="1m"` (omit `to` for now; do not include `ago`); relative ages are limited to 180 days. Use `follow` + cursor without `from`/`to` for streaming; `clear`; with `project`, source locations in error lines are resolved to project files) / read-only `shell` / `sqlite` (JSON rows from an on-device database or a debuggable app's RDB store; read-only unless `write`) / `send` / `recv` / `memory` (offline trace, ArkTS handle and JS heap analysis with the CLT mem-analyzer) |
| `ui` | `observe` (screenshot plus compact element list) / `screenshot` (`display` for multi-screen, `save_path`) / `tree` (`offset`/`limit` after filters, `next_offset` for a fresh read of an unchanged screen, `window`, `depth` (0 = unlimited, 1 = root only, as in devecocli), `all_windows`, `node` for one component subtree; depth and default `interactive=true` filters compose, with `shown_nodes`, filter counts and empty-result hints) / `windows` / `find` (one `selector` with optional polling or 1–128 `selectors` against one fresh snapshot, ordered pages, default 1 match each) (absent matches include one bounded window-context query; unknown context remains explicit) / `act` (click, input with Chinese and any special characters and replace-by-default, type, swipe, scroll, key and key chords, mouse click/move/scroll/drag; every act returns `after`: elements that appeared/disappeared and whether the page changed, so observe is rarely needed; `steps` runs a whole path in one call, each step waiting for its element, with an optional final assert and `save_flow`; a path walked again after a relaunch is suggested for saving) / `assert` / `visual` (screenshot regression: baselines per name and device model, change ratio, regions and a red-boxed diff image) / `layout` (layout bugs on the current screen: off screen, overlapping tap targets, clipped or collapsed text, tiny targets; `forms` checks every fold state on foldable, widefold and triplefold emulators) / `perf` (scrolls the current screen and reports fps, frame time p50/p95/max, janky frames and memory from per-frame timestamps; `reasons` names each unmet evidence condition and gesture index, without weakening `inconclusive`) / screen recording `record_start` / `record_stop` (`discard`, `external`, `save_path`) / `record_status`. **UI test sessions** driven by the host AI: `test_start` → `test_step` (actions and assertions with post-action and failure screenshots by default, element summary and the app's log window) → `review` (host judges a screenshot; a failed control assertion is never overridden) → `test_finish` (JSON + Markdown report) → `test_log` / `test_export` |
| `ui_flow` | `list` / `show` / `check` / `record` / `stop` / `replay` / `delete`. Record reusable flows through `ui act`, save them with a final assert, and replay with variables. Only `repair=true` enables declared alternate selectors and saves repairs. `snapshot` adds a screenshot regression check. If replay restarts the app, the screenshot waits until at least 2.5 seconds after launch returns, including replay time. Two consecutive frames must match within four captures before a baseline can be saved or compared. Stored in `.arkpilot/flows` using the same selectors as the `ui` tool |
| `diagnose` | `crash` (reads device jscrash/cppcrash/appfreeze reports, or local UTF-8 reports via `file` or `directory`, up to 4 MB each; `hilog=true` extracts embedded HiLog; `since_minutes` filters device reports; extracts the signature and app frames, matches the fault-pattern library; with `project`, resolves existing ArkTS source locations and surrounding code. `report=true` adds an HTML report) / `stack` (local timestamped stacks or a completed `hidebug.startJsCpuProfiling` JSON `file`, optional hotspot `limit`. Leaf samples separate scripts, runtime and unattributed frames. Hotspots group by nearest script frame and show direct hits. Counts use `samples`, flag `hitCount` discrepancies and do not measure CPU time) / `symbolize` (ELF `file`, report `build_id`, image-relative hex `pc` offsets) / `build` |
| `knowledge` | Offline docs, ArkTS rules, error cases and runtime patterns: `search` / `read` (by `section`) / `catalog` / `status` / `update` / `rollback`; `source=cloud` queries CodeGenie online; official labels require matching local official text via local_doc and do not verify the webpage publisher; unmatched text remains `unverified`. Failed checks stop the search |
| `skills` | Built-in HarmonyOS skills: `list` / `read`, `export` as native `SKILL.md` for your host (`path` for any directory), `install_mcp` registers this server in the host config (cursor, claude, codex, opencode, trae-cn, codebuddy, qoder, pi; idempotent merge; atomcode, dsh and deveco get skills only), `init` does both, `search` / `install` / `uninstall` from the OpenHarmony skill market. Installation validates the archive and its entries and stops if the destination changes during download. Use `force=true` to remove modified or unverified directories. |
| `auth` | Huawei browser login for cloud knowledge and developer signing supports `cn`, `global`, `hk` and `mo`. Hong Kong and Macao accounts use Huawei GRS for service routing. Testing uses its own client login. |
| `sign` | `auto` (refuses and changes nothing when the project already has signing unless `force`; prepares and verifies a new chain before atomically switching config, keeps old material and certificates, and needs a free certificate slot; otherwise one-step debug signing for real devices: keystore, certificate, device registration, profile with ACL permissions derived from `module.json5`, and `signingConfigs` in the project) / `sign` / `verify` / AppGallery Connect certificates and devices / itemized `keypair`, `csr`, `certificate_create`, `profile_create`, `profile_delete`. For accounts in several developer teams, actions that create or delete in AGC require `team` (otherwise the teams are listed so the agent asks the user) |
| `emulator` | `list` (`details`) / `start` (`boot_mode`, `hdc_port`, `window`) / `stop` (`name` or several `names`; start verifies identity, port and boot completion) / `create` (`screen_profile` or custom `screen`, `hot_boot`, `instance_path`, `image_root`, `force`) / `delete` / `images` (rows of device type and OS version; downloaded, `all` for every image) / `install_image` (`force` re-downloads; returns path, size, duration) / `remove_image` / `license` (accept) / `license_view` (read-only) / `scenario` (battery level and charging status via `battery_status`, GPS, light/humidity/temperature/steps/heart-rate sensors, rotation, fold, motion scenes, …). Start, create and image download accept the license agreements automatically when needed. Start reports newly accepted agreements (`auto_accept_license=false` to opt out) |

A baseline records the build identity, source and resource hashes, declared HAR roots, signing mode per module and patch version. Each patch must match the installed signing mode. The MCP verifies compiled code and resources in the archive before installation and checks the installed version afterwards. Recreate incomplete baselines with `run build_run hot_reload=true`. Baseline and patch compilation reuse the host Hvigor daemon by default. Regular builds run independently. Set `hvigor_daemon` to override both defaults. Automatic deployment selects a path before execution. A failed patch stops the job. An unfinished automatic patch also blocks further automatic deployments. Check the app, then explicitly run `run reset_patch` or `run build_run run_mode=full`. Failed `then_flow` steps report launch status and progress. Use `run reset_patch` to reinstall baseline packages, preserve data and verify patch version zero. Use `project stop_daemon` to stop hvigor.

**Smart UI control.** Use `ui act smart=auto` with `steps` and an explicit `assert` or `ui_flow replay smart=auto`. Controls suffice for most known paths. On an unfamiliar screen use `ui observe smart=frame` for a HOScrcpy JPEG. Pass the returned `session_id` on subsequent smart calls. Use selectors when possible. For image coordinates use one gesture with the latest `frame_id` in the returned image's pixels. Use `smart=frame` on an action to request the next picture. An unchanged screen may take time to refresh. Wait on the original `job_id` and inspect `progress` and `observation_error` before continuing. Never repeat an input to recover a missing picture. Check `action_sent` even when the image is unavailable. For `UI_FRAME_STALE` with `action_sent=false`, locate the target anew on the attached replacement frame if present. Discard old coordinates. A reply with `session_closed:true` needs no further status or stop request. With a container selector, use `scroll` direction `up` to reveal later rows. For `scroll_find` the search direction is `down` for later rows. Only `scroll_find` takes `scroll_offset`. Use `frame_mode=latest` with `ui observe smart=frame` to inspect animation. This read-only mode revokes previous coordinates, omits the gesture ID and excludes `refs`.

For slow video startup, compare `video.first_packet_ms`, `first_key_ms` and `first_draw_ms`. They measure time from startup to the first packet, usable keyframe and rendered frame. `key_requests` and `key_replies` count control messages. A reply alone cannot confirm that an image is available.

To inspect the primary screen of an MCP-controlled session, use `ui tree`, `ui find` or `ui assert` on the original connection with `session_id` and the same `target`. Omit `smart`, `manual_setup`, `window`, `display` and, for `tree`, `refs` and `all_windows`. A busy device rejects these reads immediately. They never resume the task or change a pending assertion.

**Reusable navigation.** Inspect saved routes and the current page before acting. With permission to save, include `learn_flow={project,id,navigation_only:true}` in the first pure `ui act smart=auto` visit. Use unique keys or symbolic IDs for clicks and waits, with a new visible destination. Exclude coordinates, input, personal data, consent and business changes. If a second visit is needed in the same task, add both returned IDs inside `learn_flow`. Two verified visits can save a route. Never repeat to save. Preview old routes offline with `ui_flow migrate`, review the selection and use the same scope with `review_sha256` to apply approved changes.

For a checklist, add `test_id` and a one-based `checklist_item` to a smart batch with a final assertion or to smart replay. Reuse `test_frames[].test_step` as the layout or review step. Inspect original evidence before recording a reason. Use `test_finish preview=true` to check gaps before closing. For cross-process contention, use `job resources` with the returned `resource` and `wait=20000`. Availability is a snapshot. Recheck the screen for `device:<exact connection>` or the revision and preview for `project:<absolute path>` before proceeding.

For reviewed paths after deployment, use `run build_run` or `run deploy` with `smart=auto`, `then_flow` and required `flow_variables`. Smart deployment checks the saved revision, entry point and foreground app. Offline `ui_flow check` lists possible field migrations and conditions needing review without rewriting flows.

Use `ui action=session` with `session_id` and `session_op`. An in-flight first call can be found using `session_op=status` with the exact `target` in the same process. Use `status` to inspect, `show` for a private one-use localhost link (valid for 60 seconds, read-only unless `interactive=true`), `pause` or `takeover` before manual input, `release` and `resume` after checking the result, and `stop` to release the device. Uncertain effects require independent evidence. After a host crash, inspect effects and confirm a dead owner with `job resources`. Use `job release_resource` with the exact `resource` and `owner_pid`. Releasing `ui-control:` needs the original connection to verify ownership and clean up its services and forwards. It never replays actions. A `grant` must describe explicit user authorization for one app, permission and scope with a Unix millisecond expiry within ten minutes. Manual setup and disabled auto-accept take priority. Omit `smart` for legacy behavior.

`doctor video=true` checks for the local DevEco Studio HOScrcpy Unix 6.8 extension and Chrome (or an absolute Chromium path in `DEVECO_CHROME`). Video requires HDC, a supported arm64 primary display and H.264 WebCodecs. The first observation checks actual decoding. Control operations and ordinary screenshot observation remain available with CLI tools alone.

Pass `steps`, `assert` and `selectors` together to `ui act` to query the final frame in order. Add `limit=30` to return `final_tree` from the same observation and avoid a second `ui tree` call. Keep the default diff for single actions. Subsequent reads still capture a fresh screen. The `timeout_ms` budget includes capturing and transferring the UI tree. Each result includes the count and first match. Use the assertion for required conditions. When the next step would exceed the budget, `stopped_at` is its zero-based index. Resume there to avoid repeating completed actions.

For a positive app assertion, pass a bundle, e.g. `{"action":"assert","bundle":"com.example.app","visible":{"key":"save"},"timeout_ms":2000}`. On API 26+ an eligible assertion can use the ArkUI inspector after the MCP verifies focus and ownership on display 0. It checks the window again after reading. Hidden assertions, screen-wide queries, action targets and accessibility-only selectors use UITest. The chosen reader reports errors directly. Use `text_match:"exact"` for exact text.

Use selector waits when recording with `ui_flow record` or `ui act save_flow`. Supply typed and appended text through variables on replay. A step that cannot be recorded stops the batch before its first gesture. `save_flow` writes the flow only after execution and its final assertion pass. Replay checks declared alternatives only with `repair=true`. Hidden assertions always use the original selector. To discard an outdated recording, use `ui_flow stop` with its project, target and `discard=true`.

`ui perf` measures scroll smoothness using per-frame timestamps from the primary display. A failed capture stops the run and returns `PERF_CAPTURE_FAILED` with a diagnostic artifact ID. Unconfirmed motion, too few frames or gaps in coverage yield `inconclusive`. Pass `bundle` to compare memory before and after the gestures. For paired runs supply a unique visible starting `selector` plus `bundle` and restore the same position. `device compare_perf` checks the starting evidence, display, gestures and sampling. Historical reports without a start anchor remain unpaired.

Batches and flow replays share a UITest connection when native gestures need it. At the end of the call, the server removes only the helper, forward and temporary files it created. If you see `action_completed=true` or the connection drops, inspect the UI before another click or text input.

Use `run build_run hot_reload=true hot_reload_module=<module>` to record an explicit feature or HSP baseline. Pass the module to `run patch/reset_patch`. An HSP can patch ArkTS, `rawfile` and `resfile`. Set `restart=true` to relaunch the ability recorded with the baseline. Entry and feature patches also track declared local HAR dependencies, including transitive assets and ArkTS source.

A hot-reload baseline binds the source snapshot, the package hashes from the MCP build and the device installation. Recording a baseline from existing packages requires their build receipts. Automatic `build_run` rebuilds when it cannot match the current sources to the installed package.

Pass multiple names in `hot_reload_module`, for example `["entry","shared"]`, to save one baseline for the group and apply their HQFs in one Quick Fix operation. Later applies preserve the group's prior patches. A reset through any group member restores the complete original package set.

Use `ui act op=long_click duration_ms=<500–60000>` to set the hold time. Holds over 30 seconds run as jobs. `job cancel` releases the touch for an active hold. `scroll_find` accepts combined `key`, `text` and `type` matchers, horizontal `direction=left/right`, and `scroll_offset` in pixels.

For `input` replacement and `clear_text`, a selector matching the only focused editor avoids another click. Coordinates always request a click. On the primary display one `uinput -K` command selects and deletes the text. Missing key receipts stop the operation before typing.

Single `click`, `clear_text`, `swipe` and `drag` operations accept a `window` ID from `ui windows`. For an unfocused window, the MCP checks the visible input region and window identity in the target display's UiTest layout. Obscured or unconfirmed points return a conflict.

`scroll_find` can also match accessibility descriptions and control state, such as `enabled` and `clickable`. Set `timeout_ms` on `scroll_start`, `scroll_end` or `scroll_find` to limit the UITest operation. Single actions with deadlines over 38 seconds run as jobs. A timeout reports whether scroll dispatch was attempted.

`scroll_find` accepts XPath, regular expressions, `within`, `id`, and `bundle`. These conditions are evaluated on each new layout and only match visible descendants of the container. `direction` specifies the direction to search, defaulting to `down`. A match returns `scroll_match`. A repeated viewport or expired deadline ends the search. The target selector does not accept `index`.

`ui test_step` accepts `uri` to open a registered custom Deep Link in the session's bundle. Use `visible` or `hidden` to check the resulting page. Set `bundle` or `project` when starting the session. The step report omits URI parameters.

Test steps and reviews inherit the app, window and display selected in `test_start`. Finished tests return the same report on subsequent calls. Pass `product` with `ui layout forms=[...]` to select an already built product for the emulator matrix. Each form cold-boots a uniquely named instance from an installed image in the default SDK registry. Cleanup checks the UUID and path before stopping and deleting it. Use `keep_running=true` to retain instances after completed checks.

`project create` accepts a nonempty `device_types` array containing `phone`, `tablet`, `2in1`, `car`, `wearable` and/or `tv` (default `["phone"]`). It deduplicates the array, writes `entry/src/main/module.json5` and returns the chosen types. Invalid types, existing-file conflicts and unavailable API mappings fail before writing.

`project export_page` measures local static HTML with an installed Chrome (or an absolute `DEVECO_CHROME` executable). Supply the logical design width and height in `source.viewport`. Omit `output` for a summary, or select a new directory to capture computed layout and reference frames in both color schemes. The export writes an initial native ArkUI page for that viewport to `candidate_page`. Inspect the nodes in `skeleton.review` for unsupported styling and controls, export `arkts_plan` to a second directory, and review the returned import plan. Compare the built page with the matching theme, frame and viewport on the target device. [Plan example](#工具)

`emulator start` supports `boot_mode=coldboot` (preserve data), `snapshot` (restore saved Quick Boot state) and `reset` (**erase instance data**). Omission uses the instance default. Explicit `snapshot` requires Quick Boot, saved VM state and evidence from this launch's restore log. Missing snapshots, failed restores or unverifiable restores fail without a coldboot retry. A snapshot may restore its original HDC port; a mismatch with the requested port fails too.

`hdc_port` is an integer from 10000 to 16555 for one instance only; an occupied port fails without choosing another. `window=false` starts without a window. Running instances accept only a plain readiness wait; stop explicitly before changing startup settings. Startup waits at most three minutes and succeeds only after identity, requested port and boot completion are verified. Cancellation, timeout and failure retain diagnostics without automatically restarting, resetting or stopping the instance.

These features are independently implemented, with no upstream CLI dependency. Users control Skill locations and updates; no automatic distribution/migration/version synchronization or Windows NTLM proxy is added.

Acceptance focuses on macOS and supported HarmonyOS devices; Windows/Linux require GitHub CI checks rather than additional SDK/media acceptance. Current simulators lack usable per-frame data and font installation services: these are environment limitations, and missing frame evidence remains `inconclusive`. Watch cards and extra long-recording, audiovisual-sync and microphone-source gates are outside scope. Performance uses current tests and existing budgets, without reopening historical slow calls or frame gaps. App installation supports HAPs and intra-app HSPs through `files`; inter-app HSP installation is unavailable to third-party applications and is not exposed.

Host acceptance targets Codex; WorkBuddy-specific checks are not required. Debug/Release automatic signing and cloud certificate/profile creation/deletion do not require repeated live acceptance. Existing features, regression tests and explicit cloud error handling remain.

Seven built-in skills. Use `skills action=compare host=codex scope=project project=<absolute-path>` for a read-only comparison.

| Skill | Purpose |
| --- | --- |
| `hmos-arkui-develop-skill` | ArkTS/ArkUI coding, grouped local previews and session refresh. Look up relevant API cards (`quick-apis`) and rules (`quick-rules`) as needed. From upstream DevEco Code, MIT |
| `hmos-runtime-fix-skill` | Crash / white-screen diagnosis flow and a 9-category crash pattern library, adapted to this server's `diagnose` and `device log`. From upstream DevEco Code, MIT |
| `hmos-test-design` | Local project checks, affected pages, custom plans and Hypium tests |
| `hmos-performance` | Scroll, cold launch, memory and comparable measurements |
| `hmos-design-to-arkui` | Local HTML conversion, review and adaptive layouts |
| `hmos-ui-verification` | Batched device actions, layout checks, saved screenshots and visual review |
| `deveco-mcp-workflow` | Which deveco tool to use for each task, and in what order |

Project-scope export (`scope=project` or `init --project`) writes `<project>/.agents/skills`, which Codex, Claude Code, Cursor, Qoder, OpenCode and DevEco Code all read, so one copy serves every tool.

With a DevEcoTestingCli launcher that advertises list and install or update, pass its service key to `project testing` for standalone maintenance. On macOS, `project action=testing` lists local Testing services and starts a vendor JSON plan for one device. Query, stop or read the report using the vendor task UUID. See [verification options](docs/VERIFY.md).

The server also exposes MCP **Resources** (`deveco://skills/<name>`) and **Prompts**: `fix-build`, `debug-crash`, `analyze`, and `upgrade-sdk`. Feature planning is left to the host's own plan mode.

### Knowledge packs

A knowledge pack is a `.tgz` containing three files:

- `manifest.json`
- `index.db` — an FTS5 index with a vocabulary table for Chinese query segmentation
- `docs.zip`

It combines Huawei's HarmonyOS docs (guides, API reference, best practices, FAQ, release notes; about 14.7k documents) with this repository's `knowledge/` directory (ArkTS rules, 31 compile-error cases, and the skills above, including the crash pattern library and ArkUI quick reference).

- **Built-in:** the npm package `@deveco-mcp/kb` is an optional dependency, and `kb-dist/current` works for local development.
- Local search defaults to `match=all_terms`. Pass `match=any_term` to match any term. Updates reject incompatible versions and tags without selecting an older version.
- `knowledge action=update` runs as a job. Set `wait` in milliseconds or use `wait=0` to get the job ID immediately. Omit `wait` and `force` for a read-only `check=true` request. An update downloads from npm, verifies the sha512 integrity, extracts to a temporary directory, checks the schema, switches versions atomically, and keeps the previous version for `rollback`. `file=<path.tgz>` installs a local pack. The default builds from official `@deveco/deveco-cli-knowledgebase` latest with API compatibility checks; `file=pack` selects the configured pack. `check=true` uses the same source/version resolution and explicitly rejects local-file/URL checks instead of ignoring them. Local fingerprints and upstream versions are reported separately; unchanged content is a no-op, `force=true` rebuilds, and older packs without a fingerprint recommend refresh.
- **Build and publish:** `node bin/deveco-mcp.mjs kb-build <upstream-package-dir> kb-dist --version x.y.z` writes an npm-publishable tarball. `doctor remote=true` shows whether a newer pack exists; packs are never downloaded automatically.

A knowledge pack switch checks for concurrent changes before publishing. On Windows, a brief file lock triggers a bounded wait for the same atomic replacement. If the lock persists, the original file remains intact and the operation reports an error.

Knowledge cleanup keeps the current pack, one rollback pack and packs still open in updated MCP processes. Updates/rollbacks reclaim other generations; later maintenance releases dead-process pins. Temporary download/conversion workspaces are deleted on completion. Interrupted work and temporary repair copies under `<state>/backups/` expire after 24 hours unless in use. Damaged state returns `STATE_CORRUPT` without moving or replacing the database. Only disposable data belongs there; no routine repair backups are created. Credentials, user data and permanent deliverables remain outside these directories. Cleanup shares the existing timer, reconciles at startup/hourly and schedules known deadlines. Tree deletion streams asynchronously; failed paths are persistently excluded with a short warning. Reload all older MCP instances before updating/rolling back knowledge packs because those instances do not register usage.

`project action=entries` reports declarations: `main` identifies the module mainElement, `device_types` lists declared compatibility, and `runtime_verified: false` does not establish installation or launch success. Each `launch` handle preserves the selected `product`; supply an explicit `target` when calling it. `source.line` follows the entry’s object path to its name/shortcutId property, avoiding unrelated names in metadata, or returns null when unresolved. Invalid configuration shapes return `PROJECT_INVALID` with the file and field paths. Form configuration abilities are still checked within the same module. `FAIL_NO_PROCESS` means no process was observed and no new crash log was found: inspect installation, process naming and device logs. Only new crash evidence yields `FAIL_CRASH`.

### Architecture

```text
src/
  cli.ts        entry: mcp | doctor | init --host <h> | serve-lsp [--cpp] | kb-build | kb-update
  mcp.ts        minimal MCP stdio JSON-RPC (tools, resources, prompts, cancellation)
  server.ts     tool registry wiring; JSON Schemas built lazily on first tools/list
  jobs.ts       job definitions (build, build_run, deploy, flow replay, kb update, auto sign)
  tools/        15 tools (zod schemas; domain code is imported lazily on first call)
  domains/      project, device, ui, uitest, flows, code, diagnose, knowledge, kb-build, skills, hostconfig, auth, sign, emulator, hotreload, doctor, resources
  core/         config, toolchain, proc (process-tree kill), db (node:sqlite WAL), jobs, artifacts, sessions, lsp-client, errors, files
knowledge/      rules, error cases, skills (crash patterns live in hmos-runtime-fix-skill/references; sources for knowledge packs and resources)
templates/      project template
resources/      vendored arkts-check.cjs, hypium uitest agents, licenses
tools/          build.mjs, bench.mjs (with performance budgets), upstream-sync.mjs + upstream/ (exhaustive extraction and decisions)
test/           unit / integration / e2e / model; shared support and fixtures
```

Builds snapshot `knowledge/`, `templates/` and `resources/` into the selected generation’s `assets/`; packaged installations read resources and third-party licenses from that snapshot. The entry is recorded in `dist/current.json`. In source checkouts, `npm run build` reclaims unused generations marked with the current lease protocol.

Jobs replace LangGraph with a small durable step runner:

- Each step's output is persisted before the next step starts.
- Steps with side effects (install, signing) record an intent before running and a receipt after.
- If a crash happens between the two, the job goes to `needs_input` and is never replayed blindly.
- Retryable steps can use `job resume force=true` after inspection. Uncertain installation and UI-flow effects cannot be force-replayed; inspect external state and express any new execution intent as a new job. Auto-sign cloud creation and configuration commit still require receipt reconciliation; force cannot bypass that protection.
- Jobs owned by a process that died are marked `interrupted` on startup.

Retention is capped by age, job count and bytes. One background timer handles expiry deadlines, job completion and hourly maintenance without waiting for another tool call.

### Development

```sh
npm run typecheck            # product and shared test module checks
npm run build                # esbuild bundle
npm test                     # all offline unit/integration tests, no SDK needed
npm run bench                # handshake, idle CPU/RSS, tools/list size
node tools/upstream-sync.mjs # exhaustive upstream alignment (exit 1 on undecided/partial/stale items or new upstream commits; --report writes the list)
```

#### Migrating from v0.x

The v0.x series is available at tag `v0.4-final`. The current release uses its own state directory.

- **Flows:** Re-record any flow that is not v2. In selectors under `.arkpilot/flows`, replace `textMode`, `node_id`, `bundle_name`, and `clickableOnly` with `text_match`, `id`, `bundle`, and `clickable`, respectively. Remove extra selector fields such as `onScreenOnly` and `limit`. Flows from the current recorder work as saved.
- **Logins** Use `auth action=login` with the desired provider. Set `open_browser=false` to open the link manually. A browser launch failure cancels this login and returns `BROWSER_OPEN_FAILED`. If `auth action=status` reports an incomplete login, sign in again for the account named in `error.details.provider`. Specify `provider=developer` or `provider=codegenie` to check one account independently.
- **Tool names:** these changed; the tool table above is the reference.

### License

MIT. Third-party notices: `NOTICE.deveco-cli`, `NOTICE.deveco-code`, `NOTICE.hypium`, `resources/licenses/`.

测试入口、真实 SDK/设备/模型条件及证据分类统一见 [test/README.md](test/README.md)。Current test commands, explicit prerequisites and evidence boundaries: [test guide](test/README.md).
