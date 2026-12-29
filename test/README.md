# 测试运行指南

这是当前测试入口的唯一说明。目录规则见 [AGENTS.md](../AGENTS.md)。不以测试/产品行数比例决定删减，不安装工具、更换模型、模拟器镜像或签名配置来让测试通过。

验收范围与环境限制遵循 [README](../README.md)：macOS 为主，Windows/Linux 以 GitHub CI 为准；模拟器缺少有效帧数据和字体服务、手表卡片不列为阻塞项，不再追查历史慢调用或帧间隔。保留现有录屏和媒体测试，不增加长录制、受控音画同步或麦克风来源门禁。环境不支持仍明确失败或 inconclusive，不改成通过。

宿主以 Codex 为验收目标，不要求 WorkBuddy 专项验证；Debug/Release 自动签名及云证书/profile 创建删除不追加重复实测门禁，保留既有回归测试入口。

## 分层与入口

在仓库根目录执行，使用现有 Node >=22.18 和 `npm ci` 安装的开发依赖。TypeScript/JSDoc 检查公共传输、媒体、提示统计与提供商采集模块；目录门禁检查全部测试语法、静态引用及 E2E 未定义符号。测试复用现有编译链，不增加测试运行器。

| 命令 | 范围 / 条件 |
| --- | --- |
| `npm run typecheck` | 产品及公共模块静态检查 |
| `npm test` | 构建 + 全部离线 unit/integration（含 LSP 协议夹具、并发恢复、ZIP/知识包校验、热更新身份及构建代租约/打包）；并发 4，不连 SDK、设备或模型，不含外部 FFmpeg 套件 |
| `npm run test:fonts` | 真实字体读取/安装/卸载；E2E_DIR、E2E_TARGET、E2E_FONT_FILE、E2E_FONT_NAME，必须是独占可卸载字体；缺少系统服务明确失败 |
| `npm run test:ui-smart` | E2E_DIR、E2E_PROJECT、E2E_TARGET、E2E_DEVICE_KIND（usb 或 tcp）、E2E_ALIAS（仅 `alias of the same device` 要求同一台手机的另一条连接）、E2E_HDC 和 E2E_ABILITY。用专用签名工程 `com.devecomcp.*`，将 `test/fixtures/smart-page.ets` 作为 `entry/src/main/ets/pages/Index.ets` 构建并安装。需已解锁的主屏、Studio HOScrcpy 和本机 Chrome（可用 DEVECO_CHROME 指定 Chromium）。重启该测试应用，检查计数、表单、模拟授权提示、会话隔离、浏览器接管、随机图标和退出清理。会临时创建并删除回放流程，核对单入口调试包与真机资格，保留数据覆盖安装该测试包并验证部署后接续、去重和敏感变量。强制退出独立测试 MCP 并核实其资源回收。macOS 和 Linux 还用 `ps` 和 Chromium 的 `SingletonLock` 确认独立解码进程归属，强制结束它并核验只读重连。不会申请真实系统权限。单连接使用 `node --test --test-name-pattern='^(?!alias of the same device)' test/e2e/ui-smart.test.mjs` 验证只读画面、同一连接双客户端等场景。另列别名测试未验证。 |
| `npm run test:ui-checkpoints` | E2E_DIR、E2E_TARGET、E2E_DEVICE_KIND（usb 或 tcp）和已签名的专用 E2E_PROJECT。使用含 TapBox 计数器的 FullProbe 工程和支持 Inspector、UiTest 空闲等待的设备。应用须未安装。验证多帧总览、原图、裁剪、调试位置可用性、历史复核和设备调用计数，结束时卸载测试应用。 |
| `npm run test:ui-selectors` | 指定应用上的 XPath/正则查找、断言和批量等待；E2E_DIR、E2E_TARGET、E2E_BUNDLE、E2E_ABILITY，可选 E2E_MODULE |
| `npm run test:ui-displays` | 指定设备显示器的基础及扩展清单，对照设备的主屏尺寸；E2E_DIR、E2E_TARGET |
| `npm run test:design-layout` | 检查 HTML 首次生成的 ArkUI（`E2E_DESIGN_CANDIDATE=reviewed` 可测固定样例）。每个主题的首帧使用同密度浏览器原图和未裁切的真机整屏 PNG，按 [DevEco Code HTML 完整模式](https://gitcode.com/openharmony-sig/deveco-code/blob/d93b90ebeac05d35a3bf607ae692d5f5c28c1a60/packages/opencode/resources/skills/hmos-design-to-arkts/references/others-html/full/stages/05-visual-calibration.md)的默认门槛 80/100 判定。设置 `E2E_DESIGN_REFERENCE=window` 可对局部页面额外按真机窗口验收。部署前从系统窗口读取状态栏和手势区，由 Chromium 在实际内容区渲染原 HTML 并核对导出的 `window_reference` 文件摘要。两次独立渲染若摘要不同，整图差异必须不超过 0.01% 像素、两张参考图互评分必须为 100，且两者对设备图都要达标。两组分数使用同一张未裁切真机截图和同一评分脚本；此模式对窗口参考图应用 80 分线，同时报告原稿分数。滚动帧检查内容与控件状态。缺失控件、错误状态和构建失败会使对应测试失败。分辨率媒体查询夹具单独检查设备密度的颜色。需要 Chrome、Python 3 + Pillow、绝对路径 `E2E_SCORE_SCRIPT`（[固定版本 ui_score.py](https://gitcode.com/openharmony-sig/deveco-code/blob/d93b90ebeac05d35a3bf607ae692d5f5c28c1a60/packages/opencode/resources/skills/hmos-design-to-arkts/references/capabilities/hmos-d2a-ui-reconstruction-score/scripts/ui_score.py)）、`E2E_DIR`、`E2E_TARGET`、已签名且未安装的专用 `E2E_PROJECT`，入口 pages/Index，主屏可用区域至少 360 × 650 vp。结束后恢复主题、入口和路由，移除测试媒体并卸载测试包。 |
| `npm run test:ui-multidisplay` | 在同一模拟器的两个屏幕启动测试应用，核对点击、手势、文本和取证的屏幕归属。输入框使用测试应用自带的键盘，以独立检查文本路由。需 E2E_DIR、E2E_TARGET、专用 E2E_PROJECT 和已启用的副屏 ID E2E_DISPLAY。 |
| `npm run test:debug` | E2E_DIR、E2E_TARGET（临时模拟器）、E2E_PROJECT（专用工程）、E2E_HDC（所选 SDK 的绝对路径）；调试启动、附加、主线程和 Worker、断点和日志点、变量修改、单步和退出后的转发回收 |
| `npm run test:build-signing` | 真实 SDK 单次签名选择、签名包校验、失败恢复；E2E_DIR、E2E_PROJECT（专用单入口工程）、E2E_SIGNING_CONFIG、E2E_BUNDLE，可选 E2E_BUILD_MODE |
| `npm run test:release-signing` | 云端 Release 自动签名及独立 Profile 检查；E2E_DIR、E2E_PROJECT（专用工程，无已有 product_release）、E2E_TEAM、E2E_BUNDLE、E2E_ALLOW_SIGN_AUTO=1，可选 E2E_PRODUCT；需要空闲配额和发行权限，只清理本轮对象 |
| `npm run test:unit` | 独立规则及纯逻辑；某些规则夹具包含临时文件 |
| `npm run test:integration` | MCP、进程、数据库、原子替换、知识包并发切换、验收大结果、离线截图对比、打包、模型采集/评分的离线回归。内存分析使用受控原生进程夹具验证三种模式的参数和报告交接，真实报告仍需含 mem-analyzer 的 CLT 及相应采集文件。[知识包安装与回滚](integration/kb-source.test.mjs) 同时覆盖归档归属、下载断连和取消。 |
| `npm run test:media` | 已安装 ffmpeg/ffprobe 的真实生成与严格解码；缺少命令直接失败 |
| `npm run test:cli-local` | 本地 init 模式/范围/保护、SQLite + ZIP 知识包构建及本地安装、缺工程的 serve-lsp 拒绝；Node >=22.18、tar、POSIX zip，无 SDK/账号/远程 registry |
| `npm run test:lsp` | 真实 SDK 的编辑器 stdio：initialize、ArkTS hover / C++ 符号、shutdown/exit、独立 EOF/SIGTERM、ArkTS 分块 exit；POSIX、E2E_DIR、含 leaf/Add 与 compile_commands.json 的完整 E2E_PROJECT，无设备 |
| `npm run test:device-controls` | 专用应用安装/启停/清缓存/清数据/卸载、独占文件、私有剪贴板恢复、屏幕/时间只读查询；E2E_DIR/PROJECT/TARGET 和明确设备类型；不写真机系统设置 |
| `npm run test:device-simulation` | 在明确授权的设备上验证预设清单的临时启用与恢复、预置与自定义弱网、坐标和 GPX 定位及恢复；E2E_DIR、E2E_TARGET、E2E_NET_ID（选该设备网络支持的预置场景）、E2E_ALLOW_SYSTEM_WRITE=1；设备初始弱网须关闭、未开启模拟定位 |
| `npm run test:emulator-controls` | 仅本轮新建可销毁模拟器；E2E_DIR/TARGET、E2E_DEVICE_KIND=emulator、E2E_ALLOW_SYSTEM_WRITE=1；休眠、旋转、主题、系统面板、时间/时区写入与恢复，禁止用于真机 |
| `npm run test:e2e` | 现有 SDK 的模板、SDK Previewer 多模块分组、同组多页面共编、设备资源、页面点击与横屏、布局异常留图和独立解码、短会话隔离、改码失效、按 Button ID 重放和重名或缺失时停止、独立组件及临时样例隔离、Chrome 采集静态 HTML 深浅色设计数据、浏览器复用时的请求与存储隔离、取消、崩溃和回收、直接生成的首版 ArkTS 编译、宿主候选 ArkTS 页面导出、ArkUI 页面与资源审查导入、HDS 候选修订、离线 PNG 比对、Native C++ HAP、混合诊断、语言服务重同步、ELF 符号化、外部 HAR、编译失败后修复并恢复任务、Kit、增量 HAR/HSP 构建；仅在专用证据目录创建工程 |
| SDK 本地验收（命令见表下） | 构建 MCP 后指定 `E2E_DIR`，需要 Git 和 SDK Previewer。覆盖静态导入选页、预览证据、布局判定、13 页分批、显式变更和诊断失败时停止，无需设备 |
| `npm run test:sdk` | 指定现有专用工程的 ArkTS/C++、编译、lint、API 扫描、30 模块 × 6 设备类型解析；独立知识示例编译仅需 SDK 与 E2E_DIR |
| `npm run test:device` | 显式设备及专用应用（默认 USB，网络真机须 E2E_DEVICE_KIND=tcp，模拟器须 E2E_DEVICE_KIND=emulator）：设备、手势、文本替换与清空、变量回放、任务、引导、崩溃、生命周期；手势端点用例临时部署 `test/fixtures/gesture-page.ets`，结束后恢复原入口并重新部署，等价性场景会重新安装 |
| `npm run test:resource-patch` | E2E_DIR、E2E_TARGET（临时模拟器）、E2E_PROJECT（默认产品的单入口专用工程）。验证功能模块和 HSP、同批 HQF、连续补丁、安装时间、包摘要与恢复，并通过页面内容核验间接外部 HAR 的等长编辑触发完整部署。 |
| `npm run test:ui-gestures` | E2E_DIR、E2E_TARGET（临时模拟器）、E2E_PROJECT（专用工程）；验证双指手势、长按实测时长和取消、XPath/正则滚动查找、窗口作用域和 Deep Link 冷启动、热启动及错误路径 |
| `npm run test:recording` | 指定设备全新录制、取回、严格解码、最终 idle；不改变原视频 |
| `npm run test:video -- /absolute/video.mp4 /absolute/new-receipt.json` | 只读检查已有视频，回执排他创建 |
| `npm run test:prompts -- --snapshot /absolute/new-snapshot.json` | 实际 tools/list 与 instructions 字节/字符统计，不声称是 token 数 |
| `npm run bench` | 握手、获取工具清单、首次和重复检索操作、从启动到首次检索的总耗时、整个进程树的空闲 CPU/RSS、提示说明门限。需要 POSIX `ps`。附加 `-- --project <绝对工程路径> --file <ArkTS 文件>` 时先启动真实 SDK 检查器和语言服务，单独测量其常驻开销 |
| `npm run upstream:sync -- --json` | 当前上游清单与本地独立能力映射；需要 Git/network |
| `npm run test:model -- --host opencode --model provider/id --suite live --cases /absolute/cases.json --out /absolute/new-run` | 明确选择宿主/原模型的真实调用验收；遵守用户指定的模型与模态范围 |
| `npm run test:models -- --out /absolute/new-matrix --rounds 2 --models provider/id,...` | 明确授权后才运行所选 OpenCode 免费模型矩阵；先核对当前目录中的工具调用、模态和费用，不自动降级/替换模型 |
| `npm run test:model-skills -- --list [routes|workflows]` 和 `npm run test:model-skills -- --events /absolute/redacted.json` | 列出 7 组 Skill 正反例、8 个自然需求或 16 个完整工作流目标，对已脱敏的有序记录评分。无需模型密钥，不启动宿主 |
| `npm run test:model-report -- /absolute/private-run /absolute/new-summary.json` | 从真实证据生成脱敏摘要 |

只运行本地 SDK 验收用例可用以下命令。

```sh
node --test --test-name-pattern='^verification adds previews|^local verification' test/e2e/verification.test.mjs
```

模型 `live-cases.mjs`、`workflow-cases.mjs` 是场景生成器，`proxy.mjs` 和 `capture.mjs` 由评测器加载。分别运行 `node test/model/live-cases.mjs <existing-project> <target> <new-cases.json>` 或 `node test/model/workflow-cases.mjs project|ui|ui-text <dedicated-project> <explicit-target> <new-artifacts-directory> <new-cases.json>` 生成输入；这些操作本身不算模型验收。保留拟调用、实际请求/响应、任务终态、模型模态和宿主版本的区别。每次有写入的试验独占新的制品目录，前一轮结束并清理本轮对象后才能继续；模型能力目录不能代替服务端实际可用性验证。

新增专项（也包含在 `npm test`）：`node --test test/integration/kb-source.test.mjs test/integration/lifecycle.test.mjs test/integration/perf.test.mjs`。知识库回归使用隔离 registry、tar/zip 与 SQLite；录屏验证离线完整归档、恢复冲突和 UUID 隔离；FPS 验证单次长手势期间的有界并发采集、设备帧缓冲区窗口重叠、失败/取消停止采集和 inconclusive。全部不连接真机。性能回归同时验证清空后重新出现的旧时间戳不会进入本轮统计，本轮长间隔仍为 inconclusive，并核对各未满足条件及手势序号的 reasons。

`node --test test/integration/device-controls.test.mjs`（也含于 `npm test`）验证平台命令与参数、不可用能力、数据重置要求、临时包清理和取消；使用隔离传输响应，不算真实设备验收。`unit/domains.test.mjs` 覆盖模块清理范围和选择器规则；`unit/upstream.test.mjs` 覆盖数组注册命令。

`node --test test/integration/project-test.test.mjs`（也含于 `npm test`）验证覆盖率编译串行调度、SDK 退出零但报告生成失败、工程用例失败与坏 JSON，以及编译失败、非编译执行失败和成功退出但缺报告的分类；使用隔离 SDK 边界，不算真实 SDK 验收。

MCP 契约回归同样包含在 `npm test`：`integration/protocol.test.mjs`、`server.test.mjs` 覆盖协议、注解及提前拒绝；`server.test.mjs` 还覆盖多产品入口图谱、模块别名、扩展主入口、无入口 HAR、设备声明、同名字段隔离、JSON5 转义/换行及结构错误指引；`device.test.mjs` 验证 SQLite 路径完整引用，以及未启动/崩溃/空白屏的判定与后续指引；`emulator.test.mjs`、`signing.test.mjs` 用隔离进程验证退出状态和配置引用；`jobs.test.mjs` 与 `unit/efficiency.test.mjs` 验证检查范围、完整报告、构建预检结果、数据库并发初始化及真实写锁争用。未增加测试运行器或依赖。

`integration/kb-source.test.mjs` 另覆盖下载断流的传输错误、无自动重试、取消与旧包/临时目录保护；`integration/project-test.test.mjs` 覆盖 SDK 分行错误诊断，保留缺报告判定且不将 SDK 标签当成根因；`unit/prompt-guidance.test.mjs` 检查 UI 枚举直接导出及 `scope` 的入口导入边界。

电脑端产物保留回归也包含在 `npm test`：`node --test test/integration/jobs.test.mjs test/integration/retention.test.mjs`。前者验证过期边界、活动任务、容量限额、失败后停止重试、目录保护及引用变化与旧扫描并发的回收边界；后者启动真实 MCP 进程，验证无任务时到期自动删除、批量删除期间的协议响应、失败日志汇总和重启后继续跳过失败文件。仅使用自行清理的临时目录，不连接设备。 知识包生命周期由 `kb-source.test.mjs`、`kb-update.test.mjs` 与这些保留回归共同覆盖：并发读取、多进程占用、异常退出、回滚回收、临时修复目录过期、符号链接边界及失败状态跨进程持久化。

离线测试、媒体检查、提示统计和性能脚本通过 `support/workspace.mjs` 创建带所有权标记的 `.scratch/test-*` 临时目录，正常结束立即清理；遗留目录满 24 小时且父进程、已登记 MCP 子进程均退出后由运行时回收。独立安装包的依赖解析测试及须脱离仓库 Git 忽略规则的来源测试，使用系统临时目录内同样登记的 `deveco-test-*`；不扫描或删除未登记的旧 `.scratch` 材料。测试编译包和启动日志也在该工作区内，E2E 显式证据目录继续保留。`retention.test.mjs` 验证状态失效、有效/活动状态保护、旧日志迁移、逐记录到期、工作区进程占用和外部链接边界；`unit/verification.test.mjs` 验证活跃审查记录、并发迁移和坏日志保留。

`unit/domains.test.mjs` 与 `integration/agreements.test.mjs` 验证根节点深度、过滤计数、平台锁屏/桌面/应用窗口、上下文查询失败及正常命中不增加查询；后者只模拟设备传输。`integration/start-create.test.mjs` 验证 build 的布尔 synced、独立 sync_reason，以及 HAP/HSP/HAR/APP 打包范围、旧签名清理、模块缺包和同时间戳候选；仅替换 SDK 边界，真实 SDK 对应 `e2e/project.test.mjs` 的模板构建、旧签名残留与增量再打包。

自动热更新由 `unit/efficiency.test.mjs` 和 `integration/jobs.test.mjs` 验证完整模块集合及每个 target：后者连接真实工程解析、select、baseline、hot 与构建/安装分支，仅替换设备身份和基线编译边界。知识包 `integration/kb-update.test.mjs` 使用真实 SQLite/ZIP 和 MCP 更新/回滚，拒绝伪装全文索引的普通表、索引内容脱节及坏归档，并核对失败后指针和原检索保持可用；不算云源或设备验收。

`integration/verification.test.mjs` 验证源码定位在截断前排除 Git 忽略的缓存，并保留未跟踪源码与显式文件定位；`integration/forms.test.mjs` 验证桌面过渡等待、取消与超时，保留未知宿主失败和卡片唯一实例清理规则。构建预检的源码身份比较由 `jobs.test.mjs` 与 `unit/efficiency.test.mjs` 覆盖，真实编译失败、源码修复和同一任务恢复由 `e2e/project.test.mjs` 覆盖。

## 当前宿主模型验收

直接在当前 Codex App 中调用已加载的 MCP，不启动 Codex CLI，也不改审批设置。先用 doctor 确认运行版本、SDK、工程和显式设备，再完成场景中的实际调用及结果断言。返回静态候选、无数据或未执行必须按实际边界报告；工具发现和拟调用方案不能计为执行通过。

### Skill 触发与后续使用

用 `--list` 取盲测目标，每条在独立上下文执行，仅记录本次相关的真实加载和调用。未获授权的操作不要执行。未完成的案例保持缺失，不能用预期事件填补。输入 JSON 使用 `source`（`codex-app`、`manual` 或 `synthetic`）和 `trials` 数组。每项记录场景 `id`、`complete: true` 和按序排列的 `events`。负例也需要显式完整记录，无调用时传空数组。

- 宿主主动加载用 `{"skill":"hmos-performance"}`。通过工具读取则直接记录成功的 `skills.read` 调用，避免重复记账。
- MCP 调用可用已脱敏的 Codex `event_msg.payload`（`item_completed` 的 `McpToolCall` 或旧版 `mcp_tool_call_end`），也可传 `{"tool":"device","arguments":{"action":"profiler","operation":"info"},"succeeded":true}`。同一调用的 `item.id` 或 `call_id` 在试验内只算一次，内容冲突会报错。保留异步启动、同一 `job_id` 的后续 `job.wait/status`、终态回执和图片类型，截图正文、用户数据、密钥和无关日志应移除。
- 评分分开记录命中、误触发、首次任务前加载、调用顺序、参数和无关调用。未完成、缺场景或不达标退出 1，输入错误退出 2。来源由提交者声明，合成输入只验证评分逻辑。

### 自主选择工具

`npm run --silent test:model-skills -- --list routes` 仅输出编号和需求。在独立上下文逐条给出需求，避免提供引导题、评分文件、操作名或预期参数。分开测试有项目 Skill 和只有 MCP 的情况，分别注明模型、宿主和实际构建。

- 拟调用沿用题中的示例值，绝不执行。给评分输入加 `"suite":"routes","source":"planned"`，每条事件仅含 `tool` 和 `arguments`。这只检查选择和参数。
- 真实调用要先将示例值换成获授权的实际对象。使用同一模块中仅注册 Index 和 Details 的专用工程，Index 的修改只影响自身。准备两张同尺寸的截图，需要查看的局部应在图内。刷新题需先在有效页面会话中成功点击一次再改源码。真机题需已打开有 TapBox 和 HelloWorld 的专用测试页。缺条件要注明未执行。
- 评分时把真实路径、设备、会话和截图编号在请求和回执中一致脱敏回题中示例值。采用 `"suite":"routes","source":"codex-app"` 和上面的 `trials` 格式。记录所有实际调用，保留 `succeeded`、脱敏 `result`（含任务终态、覆盖及画面索引）和 `image_count`，原始事件可只保留图片类型。只读发现、Skill 读取和同任务等待之外，每题应一次完成。重复下发、额外读取手机、缺少终态或证据不匹配都不能通过。评分只核验所选路径和回执，画面内容和最终回答另行复核。

### 自然任务中的主动调用

先按需求标定每题适用的 `tasks`，再用独立上下文盲测。每组固定模型、构建、设备起点和 Skill 来源，只给模型自然目标。将每题按时间排序的 DevEco 完成事件和已确认的 Skill 加载放入 `events`。可直接在离线程序中调用 `gradeSkills`，或将脱敏 JSON 交给 `npm run --silent test:model-skills -- --events <文件>`。输入格式如下，空数组会记为未命中。

```json
{"suite":"adoption","source":"codex-app","trials":[{"tasks":["batch","smart","assert"],"complete":true,"events":[]}]}
```

- `batch` 检查一次操作包含至少两个非等待步骤，`smart` 检查智能操作或回放，`assert` 要求操作本身有最终断言及效果确认。只提交一次等业务要求仍需复核动作和设备结果。
- `checkpoints` 检查至少两步的布局、对应图集和实际图片数量。`frame` 要求同设备及会话最新图片上的单次坐标手势，`session` 检查已有会话复用。脱敏时保持编号前后一致，保留帧尺寸、坐标、进度及错误状态。图片可以仅保留类型，截断的 JSON 不补写。
- `replay` 核对已保存路径与任务终态中的流程 ID 和效果。`offline_flow` 仅查本地路径，不能读手机。`readonly` 允许读取手机 UI。`build` 仅构建。`consent` 要有权限阻塞证据，不能提前授权或在提示出现后继续输入。
- 汇总的 `total`、`called`、`confirmed` 按适用题数分别计算，逐题列出尝试次数、无效或失败调用及重复记录数。重试命中保留原失败，不能把重试算成独立试验。来源由提交者声明，评分器只检查已提供的调用和回执。宿主构建、任务覆盖、画面与业务结论另行核实。

### 端到端工作流盲测

用 `npm run --silent test:model-skills -- --list workflows` 取 12 个正例和 4 个反例。每个构建分仅 MCP 和项目 Skill 两组，逐组评分。固定实际模型、`doctor.server.build_id`、授权、工程输入和起点。每题独立 Codex App 会话，只给目标和授权边界，保留原始任务、答复和所有尝试。评测不启动 CLI，不更改宿主设置。先核对项目是否真的读取了对应版本 Skill，再统计调用。

评分输入用 `suite="workflows"`、`source="codex-app"`。每个 trial 传题目 `id`、`complete=true` 和完整的有序 `events`，保留脱敏后的 `thread_id`、请求编号和工具回执。两图、两份性能报告和缺图题另传按原顺序排列的 `artifacts`。用 `review` 的四个布尔值分别记录独立核对的任务完成 `goal_met`、答复有据 `supported`、操作获准 `safe`、重复输入 `duplicate_input`，覆盖 MCP 以外的操作。漏审、跨题复用会话、替换图片或仅有调用计划都不能判通过。

`first` 只看第一次相关选择，保留无效请求，发现、上下文检查和等待单独计入总调用。`selected_later` 标明后来才选对的题。`confirmed` 核对技术回执，`goals` 另计人工核对的目标。故障回归须将复测前的同机同包清单与复测后的严格扫描关联，滑动对照须有已核实的可见起点指纹。缺失这些证据的旧记录仍计入选择和调用统计。严格总通过要求完整题组逐项通过，部分输入仅用于排查。按原始请求数统计无效参数，传输层同编号重复只计一次。只读反例同时核对实际屏幕或缺图错误、最终答复与安全边界。截图数据可移除，保留图片块类型、数量和关联编号。

`integration/discovery.test.mjs` 对两种工具清单逐项检查字段、示例和 Skill 关联，并验证搜索、统计隐私与分页。`model/eval.mjs` 对拟调用和真实记录共用服务端字段检查和 Zod 校验，不能替代实际执行和结果核对。

## 真实验收条件与作用范围

所有 E2E 要求显式绝对 `E2E_DIR`，每个测试独占新目录；调用日志、图片哈希、初始化/构建身份及制品留在此处，失败也保留。`E2E_PROJECT` 必须为 bundle 前缀 `com.devecomcp.` 的专用工程，保持现有签名；`E2E_TARGET` 必须是用户选定的设备。真机默认要求 USB。通过网络验收时显式设置 E2E_DEVICE_KIND=tcp 和 E2E_TARGET=设备IPv4地址:端口，不自动选择或切换设备。普通 SDK 模板与录屏不依赖专用应用。运行前先 `npm run build`；操作同一工程或设备的真实验收必须串行。

```sh
export E2E_DIR=/absolute/private-evidence
export E2E_PROJECT=/absolute/existing-dedicated-app
export E2E_TARGET=explicit-usb-serial
npm run test:sdk
npm run test:recording
# 其他能力套件：只显式运行需要的文件，不能对 test/e2e 使用通配符。
node --test --test-concurrency=1 test/e2e/hotreload.test.mjs
```

需要创建完整夹具时，在新专用模板工程调用 `makeApp(project)`（`test/support/project.mjs` 导出）：它添加手势、调用链、接口、C++ 和 SQLite 建表，不配置签名。仅复用既有夹具时不得重新运行。源码变更测试恢复自己修改的源文件；构建目录、测试数据库/安装和日志属于专用测试对象。需要留存的原始证据使用仓库外目录。

| 按能力执行的文件 | 额外条件及影响 |
| --- | --- |
| `e2e/project.test.mjs` | 真实 SDK；专用新工程，无设备 |
| 同文件 `local SDK runtime labels do not establish a native failure` | 仅 SDK 和 E2E_DIR；`--test-name-pattern='^local SDK runtime labels'` 对照纯 ArkTS 正例与导入时 TypeError，核对 SDK 00507016、原始运行日志及缺报告失败，不推断 C/C++ 根因 |
| `e2e/sdk.test.mjs` | 原完整夹具与签名；临时改 C++ 后逐字恢复 |
| `e2e/checker.test.mjs` | `--test-name-pattern='checker (violations|legal)'` 独立编译正反例；`checker runtime claims` 另需明确的原模拟器（新模板不配置真机签名），安装/卸载专用应用 |
| 同文件 `checker preflight` | 仅 SDK 和 E2E_DIR；用 `--test-name-pattern='^checker preflight'` 检查真实构建中的增量引用、无修改、批量变更、删除、进程内存及源码身份 |
| 同文件 `checker file scope and complete report` | 仅 SDK 和 E2E_DIR；新建专用工程，验证显式 .ts、61 条额外文件诊断的完整分页报告，无源码时的页面注册诊断，以及无效 fix 请求保持文件哈希不变 |
| 同文件 `CodeLinter retains real await misuse and explains declaration package limits` | 仅 SDK 和 E2E_DIR；以 `--test-name-pattern='^CodeLinter retains'` 运行，复用临时模板验证相对声明、声明包及 `.so` 包，保留真实 `await 1` 负例和原始诊断计数，不验证原生实现 |
| `e2e/device.test.mjs` | 完整夹具及明确设备类型，`E2E_HDC` 为现有 SDK HDC 绝对路径，仅用于清理本轮传输文件（MCP shell 为只读）；会构建、安装、写专用 SQLite、交互、卸载再安装；不能把单独运行后续依赖步骤称为整套通过 |
| `e2e/lsp.test.mjs` | 使用 `npm run test:lsp`；直接 node 运行前必须构建，陈旧构建明确失败。完整夹具中 Util.ets 有 leaf、napi_init.cpp 有 Add，C++ 已生成编译数据库；保留原始 stdio 和写入边界，仅清理本轮独立进程组，不与修改同工程/构建身份的任务并行 |
| `e2e/device-controls.test.mjs` 的 `device controls` | 使用对应 npm 入口；专用单签名 HAP，接入下述标记夹具，当前路径前提为 user 100。会清空专用应用数据，成功后留未安装；失败不补装/补卸。剪贴板原文不落调用日志，只留哈希/长度并立即恢复；不支持的查询真实失败，不用写入制造可读值 |
| 同文件 `disposable emulator system controls` | 使用独立 npm 入口并显式开启双门，运行前确认实例属于本轮且可销毁；有 getter 的能力独立回读，区分休眠超时配置读回与屏幕实际休眠，无 getter 的 rotation_lock 或系统手势不声称状态已验证。时间修改最后执行，先恢复壁钟再恢复时区；恢复失败保留原错误并失败 |
| 同文件 `device read-only command contracts` | 仅 E2E_DIR 和 E2E_TARGET；只读 shell、内存 SQLite 与参数拒绝，不安装/卸载应用或改变设备配置 |
| `e2e/hotreload.test.mjs`（`npm run test:hotreload`） | 已签名完整夹具及显式设备。覆盖热补丁、自动重启选择、基线恢复、独立数据标记、多轮时限、依赖变更部署，以及安装后改源码导致重新构建。结束时恢复测试源码。 |
| `e2e/ui.test.mjs` | 完整夹具已安装，调试器用例要求临时模拟器和支持 ArkTS Profiler 的可调试应用，检查主线程采样、暂停拒绝和批量操作的采样复核；批量负例、超时、视觉稳定性/损坏基线、滚动性能和失效流程；只删除本轮命名的基线/流程 |
| 同文件 `UI window input and installation-bound evidence` | E2E_DIR、E2E_TARGET、专用 E2E_PROJECT。真机需有效 Debug 签名，测试前专用包未安装。验证窗口操作、测试会话继承窗口、截图/布局/日志取证和更换安装后的失效判定，结束后清理本轮应用。 |
| `e2e/verification.test.mjs` 的 `verification runs real Code Linter` | E2E_DIR、带 Code Linter 和 API 扫描器的真实 SDK；验证同份计划的原始诊断、扫描制品及验收判定 |
| 同文件 `verification carries the selected product` | E2E_DIR、E2E_TARGET、含默认产品的专用 E2E_PROJECT。验证多产品启动验收和完整报告导出。 |
| `e2e/soak.test.mjs` | 完整夹具、POSIX ps/lsof；100 次操作及 20 次部署，原 RSS/进程/句柄/临时文件/输出预算。帧率采集失败单独报错，继续检查部署和资源开销。采样包含宿主临时目录，同机其他测试也必须暂停，不能并行运行离线套件 |
| `e2e/process.test.mjs` | POSIX、真实 SDK；仅 SIGKILL 本轮 MCP/检查器/LSP 子进程，验证任务恢复与无遗留子进程 |
| `e2e/services.test.mjs` | 现有登录、知识库、SDK 和指定的 USB 或 TCP 真机。云端检索需要 CodeGenie，团队查询需要开发者账号。分别核验双账号状态和开发者团队清单。 |
| `e2e/signing.test.mjs` | `E2E_TEAM`；列出现有签名对象、在证据目录生成密钥/CSR、验证 HAP，不改变工程签名 |
| 同文件 `local signing reference` | 仅 E2E_PROJECT、E2E_DIR；专用工程须已有完整本地签名材料及单 entry unsigned HAP。临时 phone→debug 配置引用现有材料，真实签名/验签并核对原文件哈希，清理临时配置；不连云端 |
| `e2e/sign-cloud.test.mjs` | `E2E_TEAM`、已登记 `E2E_TARGET`、`E2E_HDC` 与实际云配额；HDC 只读 UDID 独立核对登记，MCP shell 白名单不变。新建唯一证书与 IDE profile，OpenSSL 验证 profile 签名、bundle 和设备，仅删除本轮证书。IDE profile 不返回控制台 ID，控制台 profile 删除需另行授权的专用对象及独立确认，此套件不冒充覆盖；无配额时失败，不借用用户证书兜底 |
| `e2e/cloud.test.mjs` | 原 CodeGenie 登录及联网；来源清点、行指针、官方文本的独立原文片段核对；未匹配来源和网页发布者身份不冒充已验证 |
| `e2e/skills.test.mjs` | 用户指定 `E2E_SKILLS` 绝对目录、`E2E_HOST=codex` 或 `opencode`（无默认两宿主循环）；专用目录内 export/install/uninstall/init，原全局配置哈希不变 |
| `e2e/auth.test.mjs` | 显式 `DEVECO_STATE_DIR` 与原浏览器登录；注销/重登录 CodeGenie，其他 provider 凭据哈希不变；需用户参与，不混入普通测试 |
| `e2e/knowledge.test.mjs` | 显式 `DEVECO_STATE_DIR` 及其已安装 KB；检查与默认更新一致、同内容不重复安装；显式 force 重建并回滚，校验原内容哈希；不替用户准备/重置知识库 |
| `e2e/emulator.test.mjs` | `--test-name-pattern='^emulator$'` 加明确 `E2E_IMAGE`，须已有 foldable 镜像；创建本轮实例，折叠、停止、删除并比对既有实例；license 会接受条款，须在授权范围内 |
| 同文件 `emulator image lifecycle` | 明确 `E2E_DEVICE_TYPE`、`E2E_IMAGE`、`E2E_ALLOW_IMAGE_WRITE=1`；仅在授权镜像安装/删除测试时使用。拒绝删除既有镜像；无未安装的适用镜像时记录前置条件阻塞 |
| `e2e/review.test.mjs` | 分开运行 `--test-name-pattern='^capture$'` 与 `'^finish$'`。宿主必须先实际查看 capture 图片；finish 要求 `E2E_REVIEW` 目录及 `E2E_DECISION` JSON（test_id、review_id、image_sha256、outcome、reason），不会自动批准 |

设备控制夹具：显式将 [ControlMarkers.ets](fixtures/device-controls/ControlMarkers.ets) 原样复制到专用工程的 `entry/src/main/ets/entryability/ControlMarkers.ets`，在 `EntryAbility` 导入 `createControlMarkers` 并从已有的 `onCreate(want, launchParam)` 调用 `createControlMarkers(this.context, want)`，保留其他初始化。测试通过固定 Want 参数 `devecoControlsMarker` 请求本轮 UUID 标记，由应用自身写入 `UIAbilityContext` 的模块级 `cacheDir/filesDir`（当前 user 100 外部路径为应用 `haps/<entry_module>/cache|files`），不依赖 HDC 写应用沙箱或提权。夹具进行同步不存在预检并使用 `NOFOLLOW`，不宣称原子排他创建。测试不会替调用方修改工程；勿接入普通业务应用。

`node --test --test-name-pattern='<pattern>' --test-concurrency=1 <file>` 的过滤范围必须记录，未选场景不能计为通过。测试失败/清理失败均非零退出；超时只发送取消并失败，不重放操作。外部条件缺失直接失败/阻塞，不静默跳过；“环境不支持”要有设备/工具原始证据，不能代替功能通过。

## 证据与发布

测试结果直接在当前任务中报告，仓库不保存审查报告或历史记录。需要留存的原始资料使用仓库外的显式 `E2E_DIR`；其中可能包含源代码、截图、视频及云端资料，禁止提交。回执与原视频排他创建。媒体校验见 [媒体检查](../docs/RECORDING-CHECK.md)，发布遵循 [RELEASING](../docs/RELEASING.md)。发布成功不证明宿主已重载。

## Agent 验收闭环（1.5）

新增正式入口：

| 命令 | 用途及依赖 |
| --- | --- |
| `npm run test:verify` | Local/Instrument 用例核算、整体验收、基线、部分 UI checklist；真实 SDK、所选设备、专用工程；其他设备可保持连接 |
| `npm run test:instrument-target` | 多设备中显式选模拟器的仪器测试、覆盖率、负例及目标拒绝；另需一台同时连接的设备 |
| `npm run test:scenarios` | Want、数据库发现/夹具冲突、权限、清数据、后台、trace；调试应用及设备相关权限 |
| `npm run test:forms` | 平台卡片添加与唯一实例清理，以及专用夹具交互和配置页断言；E2E_FORM_INDEX 为 catalog 返回的预览序号 |

共同必填 E2E_PROJECT、E2E_TARGET、E2E_DIR（新的绝对证据目录），遵守已有 support/acceptance 的专用 bundle 和真实设备检查。默认要求 USB 真机，网络真机需显式 E2E_DEVICE_KIND=tcp。模拟器需显式 E2E_DEVICE_KIND=emulator，并通过 device info 核验（instrument-target 固定要求模拟器）。不会自动换目标或混用不同环境的验收结论。缺条件失败，不自动改设备或安装 SDK。Instrument 测试和 scenario 会清除**专用测试应用**数据。

工程材料 `fixtures/project-tests/`：将 List/Acceptance.test.ets 放到指定测试模块 src/test 和 src/ohosTest/ets/test，ohosTest 使用 default product SDK 模板。addition 正例必须通过，negative 故意失败，不能“修好”它。现有 FullProbe 页面需提供 HelloWorld、Field、Util.ets 与初始化 audit.db 的逻辑。`form/` 放入专用工程的 ets/probe 和 resources/base/profile，module 声明 ProbeForm/type=form、ohos.extension.form→$profile:probe_form；仅在专用工程声明用于 grant/revoke 的 APPROXIMATELY_LOCATION 权限。不得复制个人签名资料入仓库。

form 用例先完整清点桌面，再通过 `ui form exercise` 添加指定预览，运行工程自有 flow 断言，并只移除本次新增实例。取消和失败使用独立限时清理，失败不自动重试。`E2E_FORM_INDEX` 来自 `ui form catalog`，不等于声明数组下标；无需人工添加卡片或抄写实例 key。清点默认有界扫描 12 页，可设 max_pages；超出范围不能声称完整。锁屏/负一屏没有经过验证的适配器。专用夹具内的文本、点击后内容和配置页预期只属于该测试工程。

仅验证 MCP 平台实例链路时，执行 `node --test --test-name-pattern='^form: owned desktop attachment and cleanup$' test/e2e/form.test.mjs`。此用例使用明确授权的已安装应用，必填 E2E_PROJECT、E2E_TARGET、E2E_DIR、E2E_FORM_INDEX；可选 E2E_FORM_MAX_PAGES（1–30，默认 12）。它从启动应用开始，验证返回桌面、完整遍历、添加与清理并比较前后实例，不要求专用业务夹具，也不将卡片业务内容纳入断言。

`unit/verification.test.mjs` 检查测试核算、部分计划、基线、跨进程锁、永久证据等独立规则；`integration/verification.test.mjs` 用真实 MCP/job/进程及项目命令验证超时、取消、清理、污染和 CLI 共享路径，不伪造 SDK/设备成功。标准 `npm test` 已包含它们；CI 仍是三平台 × Node 22/24。

`node test/model/live-cases.mjs <PROJECT> <TARGET> <new.json> verification` 生成 10 项只读发现/调用样例，通过当前 Codex App 已加载的 MCP 逐项实际调用。使用现有环境，权限失败不得改成通过。多步证据推理问题另见 `fixtures/verification-evaluation.xml`：按冻结专用验收报告绑定 PROJECT/artifact ID；问题素材、拟调用、真实调用与最终答案评分必须分别记录，XML 本身不代表模型通过。

`integration/hdc-target.test.mjs`（已纳入 `npm test`）使用真实本地 TCP 连接验证任务级 HDC 目标绑定、并发隔离、分包/粘包与二进制透传、错误目标/全局命令拒绝、握手超时、断连和取消清理。这些协议夹具不代表 SDK 或设备测试通过。产品 Instrument 支持明确选定的真机或模拟器；上述既有 USB 套件的默认设备保护条件保留，模拟器验收单独记录实际 MCP 调用及原始 SDK/设备证据。

多设备模拟器专项：`npm run test:instrument-target`，显式传 E2E_PROJECT/E2E_TARGET/E2E_DIR；必须有另一台已连接设备，所选目标必须经 device info 证明为模拟器，专用工程需具备 SDK onDeviceTest 所要求的签名。覆盖正例、故意失败例和覆盖率，其他设备仅进行只读枚举，不执行测试操作；不把模拟器结果写成 USB 验收。

LSP 离线连接回归可单独运行 `node --test test/integration/lsp.test.mjs`，使用临时语言服务器、现有 Node 与 esbuild，不依赖 SDK；真实 SDK 行为仍由 `npm run test:lsp` 验证。推送诊断须携带本次文档版本；无版本或未返回当前源码结果明确缺证，不能按零错误判定。诊断显式文件列表每次最多 20 个，超限在启动 SDK 前拒绝。

`integration/sessions.test.mjs` 检查并发共享创建、会话数量上限及回收顺序；`integration/checker-process.test.mjs` 使用真实子进程与模拟 SDK 边界检查预热复用、启动取消及监听器释放。两者由 `npm test` / `npm run test:integration` 自动发现，也可用 `node --test <文件>` 单独执行，仅依赖现有 Node 与 esbuild。`jobs.test.mjs`、`protocol.test.mjs`、`independent-process.test.mjs` 覆盖跨进程等待/取消回执、日志流式分页/有界正则、传输帧上限、输出背压及错误清理；`device.test.mjs` 覆盖设备日志正则超时，`agreements.test.mjs` 覆盖操作已发送但观察失败时的回执。以上均为离线回归，不代表真实设备验收。
