# Changelog / 更新日志

## v6.8.0

- 构建预检区分真实依赖变更和历史报错，复查报错源码及其直接引用。编译前遇到源码变化时，用刚验证过的快照确定复查范围。
- 优化源码遍历与文件内容摘要计算。打包时在工作线程内完成热更新输入摘要，减少大工程的跨线程传输。
- `ui act` 支持用 `limit` 从动作后的同一帧返回精简控件树 `final_tree`，单步和批量操作均可使用。

## v6.7.0

- 新增 `ui act learn_flow`。同一任务内自然完成两次相同的纯导航并核对起点、控件、前台和终点后保存。回放前及每次点击前重新验证，拒绝有风险的路径、中断续记和同名覆盖。`ui_flow migrate` 支持先离线预览，再按复核摘要写入。
- 批量操作与流程回放可直接关联验收清单。用 `test_frames` 复查对应步骤的布局与原图，`test_finish preview=true` 在结案前显示遗漏和待审项。加强授权弹窗、目标已满足和错误画面拦截。
- 自动部署回执区分完整安装、热更新和仅重启，说明选择依据。调试按操作提供参数和断点绑定、命中、取值、清理指引。严格故障扫描可按同机同包基线核查新增报告。滑动对比核对可见起点、手势与采样覆盖。
- `job resources` 支持有时限、可取消的设备与工程锁等待。投屏键盘发送前核对稳定画面及控制权，确认未发出才恢复草稿。旧画面拒绝回执补充帧序号。确认未发送且窗口与控件一致时，可随回执返回新画面供重新定位。投屏启动超时会核对本次扩展的加载错误并标明不可用的动态库。
- 保留排队前审核的流程版本，拦截执行前的文件变更与录制冲突。分屏验收复核截图前后的窗口和布局。独立设备可以并行智能控制，同一设备的不同连接继续互斥。
- 修复多行占位文字导致的设备控件树解析失败。批量预览为每张图片提供对应子任务的读取参数，防止误用父任务编号。
- 普通 `ui observe` 与 `ui screenshot` 返回原图像素尺寸 `image_size`，提示按图像尺寸裁剪，避免误用控件树坐标。`ui visual` 兼容新版 DevEco CLI 离线评分脚本，继续校验脚本摘要。
- 当前设备的普通 `ui layout` 可用 `limit` 或 `view=full` 查看更多问题，并用 `selector` 区分同一棵树内的页面内外和跨边界问题，保留整页判定。滚动后容器失去唯一定位时，提示已执行的手势与复核方法。
- `code query` 支持按当前产品的模块名或指定的多个文件一次查找，按文字搜索时可用 `include_code` 读取限长源码片段，排除清单和配置文件。
- `doctor server_only=true` 可离线核对当前加载的 MCP 版本与构建标识，无需查询设备。
- 更新中文目标检索、工具说明和七个内置 Skill，衔接路线复用、连续操作、证据审查、调试与修复复测。

## v6.6.0

- 改进中文任务检索、工具参数说明和七个内置 Skill。连续操作可按目标选择批量步骤、关键画面、途中检查点或已有流程。操作回执优先显示发送状态、验证结果和可继续等待的任务。
- `ui observe` 支持 `smart: "frame"` 搭配 `frame_mode: "latest"` 只读观察动画。此画面不能用于坐标输入。稳定帧导出时复核画面变化，区分失效原因。智能操作校验指定应用的前台状态及双指轨迹。部署后可用 `smart: "auto"` 接续流程或断言，检查流程版本、应用身份、前台与权限。
- `ui tree`、`ui find` 和 `ui assert` 可绑定原智能会话做独立只读核查。`ui tree` 支持在过滤结果上分页，稳定帧和流程清单会说明后续操作所需的参数。`job read` 支持为单张图片选择原图或总览，多图会标明重复画面的对应关系。可选 `job_id` 核对制品是否来自指定任务。
- 重复路径建议按设备和应用隔离。`ui_flow check` 为旧版选择器提供只读迁移建议，保留需人工复核的条件。设备忙时短暂等待普通只读请求，写入和会话请求仍立即返回占用信息。连续短等待会提示毫秒单位，自动释放的智能会话会返回 `session_closed`。
- 改进 ArkTS 检查器的内存预算、异常退出诊断和增量引用范围。补充预览失败阶段、安装签名和目标设备资格检查信息。
- 知识库多词搜索提高完整 API 标题的权重，减少路径部分匹配对排序的影响。
- 投屏诊断区分视频首包、首个关键帧与首次绘制。修复关键帧首次请求可能被限流、并发请求回执互相覆盖的问题。浏览器接管时采集当前帧的控件信息，首击可复核唯一按钮。交还控制后，已使用的输入驱动在恢复时重新连接。

## v6.5.0

- `ui act` 与 `ui_flow replay` 支持智能操作、按条件等待和任务级权限检查。补充焦点、选中、勾选、启用状态和前台遮挡变化，分开报告动作回执与断言。
- `ui observe` 支持从本地 HOScrcpy 取关键画面。新增 `ui session` 管理本机投屏、接管、恢复和关闭。慢启动可通过原观察作业等待或取消。
- 进程异常退出后，核实操作结果并显式释放设备控制锁时检查并回收原会话的投屏服务和转发端口。
- 工程构建期间可并行使用 `ui_flow list/show/check`。指定设备的检查仍保护该设备，录制、保存、删除和修复流程仍与构建互斥。资源忙时按占用进程的存活状态给出处理建议。
- 更新内置 Skill 的设备操作和验证指引。

## v6.4.0

- 新增 `device capabilities`、`ui_flow check` 和 `job release_idle`。可查看设备实际采集能力、预检已保存的流程，或回收空闲工作进程。任务给出单次及累计运行时间，恢复后的首条状态清除上一轮错误，指标增加进程内存和缓存状态。
- 增加控件可见性和遮挡检查、单次手动处理弹窗、流程前置条件和逐步断言。修正键盘移动输入框后的定位、滚动结果判断和失败步骤的操作回执。
- `ui form` 支持只读查询系统卡片登记，对照桌面与存储实例，按选定预览添加和核对清理。多形态布局验证支持按折叠状态做断言、检查异常占位文本和系统栏重叠。
- 改进多入口选择、HSP 依赖诊断、ArkTS 嵌套回调检查、Git 源码定位和热更新基线保护。`project test` 支持显式同步与本地双包预检。清理、HAR 签名状态、分析器未执行项和 Skill 文件冲突提供更明确的回执。
- 本地预览可隔离单页渲染失败，验收区分已测、失败和未测页面。重复测量缺少指标时保留样本，不记录不完整的基线。HTML 导入支持单屏选择、系统栏定位、原生滑块与指定滚动区。新增独立窗口参考图和宽高比提示，支持新版 DevEco CLI 本地评分脚本。
- 数据库可按结构摘要比对，冷启动可显式选择仅跟踪。改进帧采样时间范围、录屏时长和内存采集反馈。录屏导出失败时关联同一文件和进程的准备错误，流程截图等到画面稳定才比对。新增弱网预设查询、屏幕超时读回及权限页提示。
- `code debug op=cpu_profile` 支持主线程采样。`ui act` 可在同步批量操作期间采集同一应用的样本。`diagnose stack` 可从文件或制品离线核对节点命中数，按工程映射源码位置。

## v6.3.1

- 更新七个内置 Skill 和工具说明，按目标选择本地预览、增量验收、真机交互或历史截图复核。补充预览刷新、合并场景和真机控件定位指引。
- 改进中英文任务检索，区分查询影响范围和实际验证、已有截图和现场采集。精简候选操作摘要，按需查看详细参数。

## v6.3.0

- `ui act` 可按步骤检查布局、保存关键截图，一次返回编号总览。支持等待界面空闲。测试会话默认保留操作后和异常画面，可指定历史步骤进行视觉复核。
- `job read` 支持批量查看截图、裁剪和用 `images:"changes"` 对照两张同尺寸图片，无需再次操作设备。总览超出 12 张时返回省略的图片 ID。`job metrics` 增加设备调用、界面树、截图和返回图片计数。
- `project preview` 支持同组多页面共编，改码后可刷新短会话，按 Button 的 `.id()` 重新定位并重放。布局判定统计全部确定问题，示例数量上限只影响展示。
- `project verify` 和 `deveco-mcp verify` 默认在本地诊断源码、分批预览注册页面并报告覆盖范围。可用 Git 变更或 MCP `files` 缩小范围，自定义计划支持按静态导入关系追加页面。`ui layout` 可读取 Inspector 提供的调试行号。
- 布局和卡片矩阵在 SDK 默认目录创建独立临时模拟器，冷启动并按 UUID、路径核对清理对象，支持仅能按名称停止的 SDK。
- 大型验收结果保留结论与报告引用。知识包更新和回滚在切换前检查并发变更，Windows 文件短时占用仅对同一次原子替换有限等待。

## v6.2.0

- `project.preview` 可在一次请求中预览多个设备、尺寸和主题，按产品、模块与构建目标分组编译，返回各场景的布局检查和截图引用。
- 默认保留每个场景的末帧和异常画面。要读取全部中间帧，请显式传 `screenshots:"all"`。
- 支持独立 `@Preview` 组件、工程默认样例和临时 JSON 数据。单页可开启短会话，连续操作保留状态，源码变化后要求重新预览。
- 超出任务返回大小限制时保留截图索引，可按需读取完整检查和图片。

## v6.1.0

- **从 5.x 升级**时，将源码启动入口从 `dist/cli.js` 改为 `bin/deveco-mcp.mjs` 并重载宿主。工具参数移到顶层，去掉 `options` 包装。选择器用 `text_match:"exact"` 替代 `exact:true`。流程回放仅支持 v2，旧流程需要重新录制。
- 原 `hot_reload` 工具的 `apply`、`reset` 和 `stop_daemon` 分别改用 `run.patch`、`run.reset_patch` 和 `project.stop_daemon`。
- `project.preview` 用 SDK 在本地编译并渲染 ArkUI 页面，支持在同一任务中点击和调整视口，返回末帧图片和各步截图。
- `discover` 按任务返回精简候选，精确查询共享重复参数定义，`detail=true` 展开完整参数。
- 增量验收先按变更范围选择检查，再申请设备。排队期间计划或变更路径变化时停止执行。
- `run.patch` 支持 `restart="auto"`，按代码改动选择保留进程或重启。
- 符合条件的前台应用按键名查找可使用 ArkUI Inspector。强制重启测试必须确认目标应用可见。多屏视觉检查复用显示信息。

## v6.0.0

- 本地源码统一从 `bin/deveco-mcp.mjs` 启动，停止生成和打包 `dist/cli.js`。工具参数统一平铺，移除 `options` 包装和选择器 `exact` 别名，文本精确匹配使用 `text_match:"exact"`。
- 只回放 v2 流程。录制前校验整批步骤，保留等待条件和追加输入的语义。批量操作和流程回放共用控件定位和超时处理，多个匹配项要求明确选择。仅在请求 `repair=true` 时使用已声明的备用选择器。回放截图支持完整的 64 位流程 ID，短流程重启后会为启动动画预留时间。
- 支持在符合条件的 API 26+ 真机上，用 ArkUI 组件树核对指定应用的可见控件。合并输入与结果采集，压缩传输界面树，校验动作、界面树和截图回执。
- 主屏文字替换合并全选和删除，复用已确认的输入焦点。按键回执不全或弹窗处理后无法确认原输入框时，停止写入。
- 团队查询、Skill 市场搜索与下载、Skill 和知识包解压响应取消。安装前校验归档内各文件，保留下载期间修改的本地 Skill。
- 签名登记按设备标识去重，提交结果不明时仅读取登记状态。登录浏览器启动失败时关闭本次登录监听。登录记录缺失必要字段时标明受影响的账号类型和重新登录方式。云端鉴权失败、知识来源校验失败、损坏的源码映射或指定工程无效时直接报错。
- `ui perf` 只用逐帧时间戳，合并刷新率和内存查询，减少重复的界面读取。采集失败立即停止，证据不足时不判定流畅度。
- ArkTS 检查校验进程身份、文件范围、诊断和修复数量。预检故障停止构建，静态诊断保留供编译结果对照。检查器和语言服务在关闭时核对进程退出和管道释放。
- ArkTS 检查器直接使用选定的 SDK，移除内部独立命令入口。按产品和模块声明检查页面、路由、权限及外部 HAR，单次扫描复用源码。检查和自动修复使用独立的临时目录，保留工程已有的缓存。
- HTML 设计稿导出在页面加载前启用样式检查，减少获取已加载样式表的等待。
- `doctor` 总状态计入状态库和明确请求的检查。状态库损坏时保留文件并报告 `STATE_CORRUPT`。
- 本地知识检索默认匹配全部关键词，任意词匹配使用 `match=any_term`。更新时严格使用指定来源和版本，拒绝不兼容的标签。`knowledge update` 与其他任务统一使用 `wait`，`limit` 仅用于搜索和读取。
- 冷启动分析及离线内存分析使用 26.1 及以上的 Command Line Tools。HiLog 时间段查询最长 180 天，与持续读取分开使用。
- 补丁沿用已安装模块的签名方式，移除自动补签。执行前校验构建标识、源码与资源摘要、HAR 依赖清单和补丁内容，安装后核对版本与进程。热更新基线和补丁编译默认复用电脑端 Hvigor 守护进程，支持用 `hvigor_daemon` 显式关闭。
- 合并热更新入口。原 `hot_reload` 的 `apply`、`reset`、`stop_daemon` 依次迁移为 `run patch`、`run reset_patch`、`project stop_daemon`。删除旧工具，保留 `build_run hot_reload=true` 基线参数。
- 自动部署在执行前选择路径，`fallback_reason` 改为 `selection_reason`。自动补丁未完成时阻止后续自动部署，基线和 `then_flow` 失败会终止任务并保留已执行状态。
- `ui act steps` 可用 `selectors` 同时查询最终页面。批量操作与断言共用当前步骤观察到的界面，等待和页面变化后重新读取。设备信息使用一次批量参数查询。
- 批量操作和流程回放按需复用同一个 UITest 连接，结束时清理本次启动的辅助程序、转发和临时文件。动作完成后若观察失败，保留已执行状态。
- 设备数据、语言服务响应、性能采集和知识库指针异常时明确报错。签名写操作收到鉴权失败后不再自动重发，缺少所需的 SDK 权限定义时停止签名。
- 已下发的命令超时、取消或缺少完整安装回执时，明确提示结果未知，避免重复操作。
- 知识库更新只解包和构建一次，校验通过后再切换版本。

## v5.0.0

- 新增只读 `discover`，按中文、英文目标或精确操作查参数、示例和相关 Skill。默认 `focused` 展示常用字段，专项参数可放入 `options`。依赖完整平铺清单的宿主可设 `DEVECO_TOOL_PROFILE=full` 并重载。构建时预生成工具清单，内联 UI 选择器定义，拒绝重复字段和隐藏的授权标志。
- 新增 `code map/query/impact`、语言服务索引状态和 `ui_flow list` 关键词匹配。内置 Skill 扩为 7 个，覆盖性能分析、设计稿转 ArkUI 和页面验收。`skills compare` 只读比较本地副本。
- 新增一次性 UI 引用、ArkUI Inspector、手机和平板布局对照及离线 HTML 验收报告。保留遮挡置信度，减少同一动作的重复控件树读取，修复自定义滑动的重复次数与屏幕尺寸记录。
- 支持运行中应用的堆快照与原生分配采集、性能分析器状态、离线 trace 缓存和两次同条件启动或滑动的制品对比。
- 热重载支持可验证的文件软链接。请求热重载基线时在安装前校验构建输入和包身份。任务状态查询避免读取无关检查点，详情隐藏敏感字段，成功任务的重复大块可通过 `same_as` 指向原值。新增 `view` 和进程内 `job metrics`。重复的 SDK 能力表错误按文件和原因汇总。UI 测试支持限制回复长度，保留原始匹配控件制品。

- Added local operation search, tailored schemas and examples. Focused mode groups advanced fields under `options`. Clients that require fully expanded flat schemas can set `DEVECO_TOOL_PROFILE=full` and reload. Tool lists are built ahead of time with inline UI selectors.
- Added codebase mapping, symbol and resource queries, impact candidates, index status and ranked flow lookup. Seven bundled Skills include performance, design conversion and UI verification. Compare copies without writing files.
- Added single-use UI references, ArkUI Inspector, phone and tablet layout comparisons and standalone HTML reports. Reuse the final observation within an action and honor explicit gesture repeats.
- Capture heap snapshots or native allocations, inspect profiler availability and the bounded offline trace cache, and compare compatible launch or scroll reports.
- Verify explicitly requested hot reload inputs before installation and track file symlinks. Reduce job polling overhead, bound and redact checkpoint detail, reference large duplicates via `same_as`, and expose response views and local call metrics. Group SDK verification errors by file and cause. UI tests retain the original matching elements when replies are shortened.

## v4.0.0

- 新增 `device action=memory` 后台任务。安装带 `mem-analyzer` 的官方 Command Line Tools 后，可离线分析内存资源、ArkTS 句柄和 JS 堆快照，也可比较两次快照，读取 HTML 或 JSON 报告。
- 多进程任务恢复仅在确认所有者进程已退出后将任务标记为中断。系统拒绝探测进程时，保留原任务状态。

- HTML 转 ArkUI 减少浏览器布局数据传输并复用已验证的媒体。连续导出可复用空闲不满 3 秒的 Chromium 进程，每个设计独立渲染。修复隐藏元素旁文字的顺序，以及大写 PNG 媒体类型的识别。
- UI 子树查询与大页面的重叠检查减少重复扫描。多窗口布局使用目标应用的窗口边界。要求实时读取的操作总是读取新界面。
- 改进语言服务的分片读取，修正源码位置、崩溃类型、帧采样证据及零时间戳的冷启动耗时判定。
- 构建运行与调试在安装前检查唯一入口是否支持已知设备类型。热补丁查询遇到多个包名时返回证据不足。云知识节选包含截断标记的总长度遵守调用预算。
- `ui find` 支持在一次新快照上按顺序查询多个选择器。录制坐标时读取当前屏幕尺寸，普通点击和按选择器录制可省去设备信息查询。
- 流程文件使用当前 UI 选择器字段。v0.x 的 `textMode`、`node_id`、`bundle_name`、`clickableOnly` 需分别改用 `text_match`、`id`、`bundle`、`clickable`。多余的选择器字段会返回 `FLOW_INVALID`。
- 移除 v0.x 登录凭据导入和旧 JSONL 审计日志的自动迁移。模拟器冷启动使用 `boot_mode=coldboot`，电池充电状态使用 `battery_status`。
- 构建回收器仅管理带当前租约标记的构建。没有待回收构建时可省去系统进程扫描。

- 修复 HTML 首稿中紧凑单行文字的末尾字符被截断。系统文字保留原设计字距，必要时在原字号的 90% 至 100% 之间适配。

- 全屏 HTML 首稿支持指定设计稿中的系统栏。MCP 返回 Ability 的窗口配置步骤，API 23 及以上的 V2 页面通过 `@Env` 使用实时安全区，评分可读取首帧的实测系统栏。系统文字支持非整百字重。

- `ui visual` 支持用固定版本的 DevEco Code HTML 评分脚本对参考图和真机整屏截图进行离线评分。
- HTML 转 ArkUI 时，页面底色按主题铺满窗口内容区，较长屏幕也能延续设计稿的背景色。

- HTML 页面导出可直接生成指定视口的双主题 ArkUI 首稿，使用原生行列、滚动、文字及媒体。混合样式的行内文字按浏览器显示顺序生成原生 Span，保留分段颜色、字号、字重及斜体。显式行高的上下留白均分，中英文段落参考浏览器实测行宽和行距排版，使用系统字体自然换行，保留原文空格和显式换行。需人工处理的样式与控件可按主题、节点定位。

- HTML 布局导出记录浏览器为文字实际选用的字体、PostScript 名称和字形数量，可与真机文字渲染对照。
- 参考图支持按真机像素密度导出（1～4 倍，含小数），并保留控件的 ARIA 选中状态。

## v3.0.0 (2026-11-30)

- HTML 设计稿改用 Chromium 实测布局、计算样式和深浅色逐屏参考图，再由宿主编写原生 ArkUI。HTML 计划需指定 `source.viewport`。旧的 CSS 解析器和直接生成 ArkUI 的导出路径已移除。
- 修复部分真机无法读取深浅色模式的问题。设备缺少旧系统参数时，从系统配置读取主屏当前主题。

## v2.0.0 (2026-11-30)

- **不兼容变更**：`project export_page` 移除 JSX、Figma、Pixso、MasterGo 和蓝湖输入。已有导出计划需先将源文件转换为静态 HTML 或 ArkTS 页面，再更新 `source.format` 和 `source.file`。
- 增强 HTML 转 ArkUI。可从完整 HTML 文档或片段读取内嵌 CSS 的级联样式和变量，生成网格、滚动容器、弹性布局、渐变、阴影、富文本及表单控件。内联 SVG 自动导出为媒体资源。
- 新增应用冷启动分析。`device profile` 可在设备上采集启动过程，也可离线分析本地 trace。报告根据采集数据给出首帧耗时、启动阶段、主线程阻塞、帧统计和 CPU 热点。
- 工程验收新增 `profile` 检查，可用 `max.cold_start_ms` 设置冷启动耗时上限，或与已有基线比较。

## v1.8.3 (2026-11-30)

- 状态库写锁改为异步等待。并发状态写入期间，MCP 仍可响应其他请求。
- UI 查找和断言的时限覆盖设备采集，超时后的观察不会成为通过结果。设备信息查询并行读取参数和显示信息，布局检查复用一次显示查询。
- ArkTS 检查保留少量近期结果。预检、检查和热更新所需的文件扫描在后台线程执行，保留内容身份校验。
- ArkTS 检查器和语言服务分别按空闲时长回收。录屏容器按块校验，仅保存产物的内部截图跳过图像编码。
- 审计、任务和产物配额按需调度。持续 HiLog 查询使用带游标和容量限制的单次流式读取。
- 热部署核对编译时源码、包哈希和设备上的安装回执。编译成功时保留未证实覆盖的预检诊断。
- UI 测试沿用指定的应用、窗口和显示屏，结案报告固定。确认控件隐藏后立即给出结论，失败或不完整的截图保留原输出文件。
- 入队前取消会阻止任务执行。同一重试键可使用不同的等待时长。并行窗口和屏幕信息查询按设备短暂排队。
- HiLog 快照核对读取状态，时间筛选和游标支持跨年。设备查询失败明确返回原因。
- 多产品启动验收及折叠布局检查使用明确选择的产品。报告导出识别实际产物引用，所有内容就绪后再发布。

## v1.8.2 (2026-11-29)

- 导出副本到期时核对原始文件身份。用户改写或替换的文件保留，旧记录仅有路径时也保留文件。
- 资源锁等待期间 MCP 仍可响应，首次打开锁库超时后可正常重试。
- ArkTS 构建预检纳入产品、目标、配置和依赖变化。删除文件会触发重新检查。
- 输入完全一致的只读 ArkTS 检查复用结果。同一次设备操作复用已经解析的 HDC 目标。
- 升级 Zod 至 4.6.7，修复运行依赖的高危安全问题。

## v1.8.1 (2026-11-28)

- Windows 上的 AppAnalyzer 通过 CLT 自带的 Java 入口启动，工程和输出路径按原始参数传递。
- 功耗分析和独立 Testing 服务维护缺少对应厂商入口时，返回具体缺失的命令或运行时。

## v1.8.0 (2026-11-28)

- ArkTS 静态检查按导入文件所属模块、产品和 target 解析生成的 `BuildProfile`，保留跨模块依赖中的真实诊断。
- 按窗口操作扩展到双击、长按、文本输入、甩动及控件双指手势。按窗口观察时截图与控件树使用同一屏幕，可一次收集窗口、布局、截图、安装信息和应用日志。
- 验收计划新增 `lint` 和 `api_scan` 检查，报告保留 SDK 原始制品。具名应用的 UI 测试会核对安装身份，安装变化时要求重新取证。

## v1.7.7 (2026-11-18)

- 修复快速改写同长度文件时，`run_mode=auto` 可能漏掉外部 HAR、资源或源码变更的问题。增量构建和 ArkTS 预检使用当前文件内容判定变化，兼容已有构建基线。

## v1.7.6 (2026-11-18)

- 支持官方知识库 `kb/source/` 文档布局（如 `1.3.12`），沿用原有索引、归档完整性和原子切换校验。
- `ui action=displays` 枚举显示器 ID 和分辨率，支持读取刷新率、像素比及旋转角度。
- 新增 Native C++ 工程模板和模板枚举，静态检查支持在同次调用中传入 ArkTS 和 C/C++ 文件。
- 构建及运行支持 `debug_line`，显式热补丁沿用已安装基线的编译选项。
- 新增设备弱网模拟、坐标及 GPX 定位模拟。设备允许 HDC 执行 `ohos-avsession-manager` 时，可查看和控制系统媒体会话。
- UI 支持清空焦点输入框或选择器指定的输入框，并可在批量操作和 UI 流程中复用。
- 滑动和拖拽可分别用选择器定位起点和终点，适用于单步、批量及流程回放。
- 崩溃诊断支持本地日志目录和独立 HiLog 提取，新增采样栈热点分析。
- `code lsp_restart resync=true` 重新同步工程并初始化语言服务，MCP 客户端保持连接。
- 支持在工程中声明外部本地 HAR 模块，由工程构建、检查和部署流程使用。
- 崩溃诊断可导出 HTML 报告，支持以 Build ID 校验 ELF 后解析 Native PC，并提供 `analyze` MCP 提示。
- `hot_reload apply` 支持入口和功能模块的 rawfile/resfile 增量部署，以及消费模块依赖的已声明 HAR 的 ArkTS 和资源更新。连续补丁保留已应用文件，并校验 HQF 内容和设备补丁版本。
- `run hot_reload_module` 可为功能模块或 HSP 保存补丁基线。HSP 支持 ArkTS、rawfile 和 resfile 增量部署及恢复原始 HAP、HSP。
- 多个模块可共用安装基线，一次安装 HQF 并统一恢复原包。
- `ui act` 支持指定长按时长，长按任务可取消并释放触点。滚动查找支持横向容器、边缘偏移及组合选择器。
- 点击、清空文本、滑动和拖拽可按窗口定位，非焦点窗口的触点会核对目标屏幕和可见范围。
- 香港和澳门账号可使用华为 GRS 路由登录、令牌刷新、开发者团队查询、签名及云端知识请求。
- 启动冒烟检查可定位应用窗口内被遮挡的控件，返回控件、遮挡层与交叠区域。缺少可归属的布局时标记证据不足。
- 设计导出支持只读检查源文件、布局与资源映射，支持参考图比例和独立的组件参考图。
- 容器滚动支持设置操作时限，长时限可按任务执行。滚动查找可匹配控件描述和状态。
- 滚动查找可按 XPath、正则和子树范围查找容器内可见控件。
- UI 测试会话可执行应用已注册的自定义 Deep Link 并记录页面断言。
- `project verify` 支持临时 Deep Link，可在检查后恢复源码、构建输出和设备中的原安装包。
- `code debug` 可启动或附加 ArkTS 调试，支持主线程及 Worker 断点、日志点、调用栈、变量读取和事件查询。断点可按 ID、源码位置或批量管理。
- ArkTS 调试支持指定进程和启动 Ability、复合断点条件，以及主线程与 Worker 的持续 NDJSON 事件记录。
- `project import_page` 支持在独立预览后导入或单独修订已导出的本地 ArkUI 页面及媒体资源，并拒绝覆盖审查后发生变动的文件。
- `project export_page` 将静态 HTML、JSX 或设计图层快照转成 ArkTS 和媒体，支持暂存现有 ArkTS 候选，并生成可审查的导入计划。`import_page` 支持复用同名同内容的媒体。
- `doctor` 可识别 DevEco Testing Console 和独立 CLT 中的 AppAnalyzer。`project verify` 可运行 AppAnalyzer UX 检查，真机前台功耗检查依赖 CLT 提供 `powerAnalyze` 或自动检测场景 D04。
- DevEcoTestingCli 声明相应维护命令时，MCP 可按服务键独立安装或更新，并核对厂商清单中的安装状态与版本。
- 修复部分 SDK 的 clangd 对同一 C++ 文件重复诊断时不再发布结果的问题。
- 支持通过 macOS DevEco Testing Console 列举本地服务，按设备运行、更新服务、查询和停止任务，以及读取任务报告。
- 本地 JSX 可展开同文件内使用字面量参数的静态组件，支持换行 Flex 布局。离线 PNG 比较可选用固定版本的上游彩色评分脚本。
- `ui visual` 和 `project verify` 可对照本地设计 PNG 生成布局差异证据。可比较实时设备截图或本地候选 PNG，离线比较记录两张图的 SHA-256。
- `ui act` 新增双指缩放和旋转，支持控件选择器、坐标与批量操作。
- `ui act` 支持将指定容器滚到开头或结尾，并按控件键或文本边滚边查找。
- `skills uninstall` 会保留已修改或来源未验证的本地目录，显式传 `force=true` 才删除。移除链接只解除链接。

## v1.7.5 (2026-10-27)

- 知识包下载中断时保留已识别的传输错误码和下载阶段，保持取消、完整性检查及旧包保护。
- 测试缺少新报告时返回 SDK 已输出的错误诊断，明确错误标签与已确认根因的区别，以及 `scope` 不隔离入口导入。
- UI 操作参数直接导出枚举，保留非法操作拒绝及批量等待语义。
- CodeLinter 的 `await-thenable` 结果注明声明包与原生接口的类型解析局限，保留原始诊断和计数。

## v1.7.4 (2026-10-27)

- 修复官方知识包文档位于 `docs/` 目录时无法更新索引的问题，保留完整性校验与旧包回滚。
- 崩溃诊断支持直接读取本地单个 UTF-8 故障日志；ArkTS 自动修复后正确更新项目诊断并稳定排序；修正 ArkUI 导航和首页加载指引。
- 新增内置 `hmos-test-design` Skill 及测试执行参考，支持鸿蒙测试设计、编写、审查与修复，可通过 Skill 列表、读取、导出和 MCP Resources 使用。
- 精简 MCP 工作流 Skill，补齐工程测试和验证边界；引导重复进入页面前先查阅、复用已有 UI Flow，明确起点、变量及部署后的回放结果检查，移除固定热更新耗时承诺。

## v1.7.3 (2026-10-22)

- 为日志读取、正则匹配、MCP 请求及 LSP 消息增加有界处理，保留分页与取消；任务列表和等待仅加载必要状态，避免重复读取大字段。
- 修复会话并发创建与容量控制、任务异常退出及持久化错误处理；初始化失败、取消、协议退出和父进程先退出时回收所属子进程，避免残留与无限等待。LSP 关闭等待进程及管道实际结束，关闭失败明确报告且保留资源占位。
- 热更新输入身份涵盖构建脚本、声明、资源及其他构建输入，限定可补丁源码范围；LSP 与源码映射隔离工程、产品和 target，无法验证的能力或映射明确保留未确认状态。
- 构建后可靠恢复原始 BuildProfile，恢复失败保留原始错误；包比较排除签名生成的根 pages 元数据，避免误拒绝有效签名包。文件接收成功后才替换目标，停止、卸载和日志清空失败正常传播。
- UI 操作区分动作已执行与后续观察失败，批量等待后刷新定位；输入坐标提前完整校验，布局参数完整传递。PNG 严格校验并复用截图制品；无法按私有实例安全停止的 SDK 在创建模拟器前明确拒绝。
- 宿主 TOML 合并保护其他配置并拒绝无法安全改写的内联定义；Skill 安装先校验再替换，失败恢复旧内容；知识包先完整构建、校验与打包，再发布不可变版本并切换当前指针。
- ArkTS 检查器使用标准 JSON5 解析，移除可能漏报依赖变更的诊断缓存；装饰器规则忽略注释和字符串，只对可确认的类型绑定下结论，自动修复失败时完整尝试恢复原文件。
- 修正随包 ArkUI API、窗口与事件生命周期、资源读取和类型错误示例，避免把合法代码指导为错误写法；同步本地 MCP 辅助 Skill 的协议示例、工具结果序列化与多工具调用处理。

## v1.7.2 (2026-10-22)

- 严格校验嵌套 UI 选择器和断言，流程完整保存现代选择器与秘密输入变量；恢复安装和 UI 流程时保留未确认副作用，不盲目重放。
- 任务恢复以数据库原子认领取代并发覆盖；超时与取消清理父进程退出后仍存活的子进程，ZIP 提取异步错误正常传播。
- 构建重新生成所选范围的打包输出，部署拒绝内容或签名归属不明的多包；热更新绑定产品、完整模块选择、各模块 target 和安装身份，只推进已应用文件的摘要，并拒绝编译期间的源码或安装变更。
- 布局流程失败计入总判定；LSP 显式拒绝超出处理上限的文件列表，缺少当前源码诊断或拉取失败均不返回零错误。
- 知识包切换和回滚前校验数据库、FTS5 索引与实际检索、文档归属、归档内容及摘要；团队查询失败阻止云写入，注销后的旧刷新不能恢复凭据，长行证据支持偏移续读。
- 构建身份涵盖原生资源、模板及本地知识，运行资源随构建代固化；构建与打包回收无活跃使用者的旧代，并保护仍运行的旧宿主。
- 知识包在输出所在磁盘暂存归档，支持临时目录与输出跨盘；Linux 依据实际可执行文件识别旧宿主，进程线程名变化不影响构建保护。
- 操作日志改为状态库中的逐记录 24 小时回收，旧日志在操作间隙安全迁移；回收超过 24 小时的失效热更新状态和有明确所有权的测试临时目录，启动日志归入统一产物目录；保留活跃操作、有效基线及子进程仍在使用的材料。

## v1.7.1 (2026-10-21)

- 移除仅适用于系统分发的应用间 HSP 安装参数 `shared` 及 `bm -s` 分支；HAP 与应用内 HSP 继续通过 `files` 联装，旧参数明确拒绝，不静默忽略。
- 云知识仅依据本地官方文档的正文匹配授予官方文本标签，并明确不证明网页发布者身份；Codelab 字样、平台代码特征及本地搜索未命中均保持来源未确认，核验失败保留原因。
- 直接热补丁与基线恢复纳入工程及实际基线设备的资源锁，显式目标与基线冲突时在副作用前拒绝；热补丁返回编译、签名、传输、应用与重启的耗时。
- 卡片中心支持已观测到的双栏布局；桌面翻页使用实际 Swiper 容器，展开桌面按各自容器记录卡片页码并覆盖同时显示的页面，跳页不再标记清点完整，保留未知宿主的显式失败。
- 卡片目录识别 API 24 的 AppIconCommonView 图标容器，避免已安装应用误报 NOT_FOUND；内层 Image 不重复计数，多入口继续要求明确选择。
- 移除卡片尺寸选择参数 `form_size` 及请求尺寸核验字段；单次和矩阵均仅按预览序号选择，旧参数明确拒绝。

## v1.7.0 (2026-10-20)

- 新增设备字体名称读取、安装和卸载，清理自身上传文件，并区分系统字体服务不可用与命令执行失败。
- 构建与构建运行支持单次选择已有 signingConfig，构建后恢复配置；中断使用最小字段回执恢复，并发配置变更明确报冲突。
- 自动签名增加 Release 流程：跳过设备注册，完整校验发行材料后写入独立配置，保留默认 Debug 引用和既有材料；云端失败不发布不完整配置。
- 结构化 UI 选择器增加 XPath 1.0、多字段正则及 flags，与属性、子树和索引组合，适用于查找、断言、操作与流程；求值有界，非法表达式明确失败。

## v1.6.3 (2026-10-20)

- 默认知识源迁移到官方正式包 `@deveco/deveco-cli-knowledgebase`，保留显式配置测试源或私有源；开发者团队名称脱敏显示，团队 ID 与角色保持可用于明确选择。
- 构建预检与源码内容身份关联；恢复任务在源码变化后重新预检，未匹配编译源码的历史发现不再判作误报。
- 源码定位先按 Git 忽略规则筛选维护中的文件，再限制候选数量，避免缓存副本挤占结果；保留新建源码与显式文件定位。
- 卡片桌面遍历等待 Home 与翻页后的宿主控件就绪；等待有界且可取消，不重复发送添加、移除或 Home 操作。
- SDK 测试区分编译失败、非编译执行失败与报告缺失，复用构建诊断保留任务、源码位置和完整日志入口，避免用缺报告掩盖编译错误。
- 性能结果明确列出无法形成质量结论的原因及未确认活动的手势序号；保留采样连续性、历史边界与未归因长间隔的原有门槛。
- UI 树返回实际展示数量、过滤计数与空结果指引，保持深度和交互过滤语义；查找或断言未匹配时仅补查一次平台窗口上下文，区分锁屏、桌面、应用与未知状态。
- 修正日志时间参数示例；构建结果统一使用布尔 synced 表示本次是否执行同步，并以 sync_reason 单独说明触发原因。

## v1.6.1 (2026-10-19)

- 覆盖率测试串行执行 SDK 构建任务，避免不同插桩阶段并发写入同一覆盖率文件；独立识别 SDK 报告生成错误，不以构建成功或测试用例通过替代覆盖率完成。
- 深浅色设置与旧版系统参数查询解耦；识别系统确认的“已是目标模式”，其余设置回执保持状态未验证。旋转只发送一次请求，并在有界时间内读取异步完成的方向，明确 UiTest 对旋转锁的副作用。
- 性能采样记录清空前的帧时间边界，排除系统清空后重新出现的旧帧并保留原始证据；本轮长间隔和采样异常仍不产生质量通过结论。
- 明确应用内 HSP 与 HAP 一起通过 files 安装，shared 仅对应有系统分发限制的应用间 HSP；安装参数错误提供相应指引。

## v1.6.0 (2026-10-16)

- 新增无需工程目录的应用查询、Want 拉起、停止、安装与卸载；安装支持 HAP/共享 HSP、用户与等待时间，使用后台任务及设备锁，清理自身传输目录。清缓存与清数据分别提供。
- 新增设备文件存在检查与单文件删除、剪贴板、屏幕电源与显示设置、时间/时区及系统面板手势；不支持的设备命令明确失败，区分命令完成与状态验证，不推断业务正确。
- UI 查找和断言支持窗口范围；查找增加等待及分页，选择器增加前后缀、无障碍描述、控件属性、子树范围和倒序索引。模块清理支持明确模块/target 与执行范围，并使用后台任务。
- 修复显式缓存清理复用过早扫描而漏掉随后出现的过期文件；保留失败排除机制，不增加重试或常驻定时器。
- 修复状态数据库并发初始化重复创建连接，以及锁等待设置晚于 WAL 初始化导致的启动锁冲突；保持原有有界等待，不增加重试循环。
- 上游对齐识别数组注册的命令，纳入系统操作，并保持延后能力和接口语法差异的明确记录。
- 修复后台测试任务的 timeout_ms 被同步调用的 52 秒上限误截断；测试任务时限与 MCP 等待响应时长分别生效，保留同步 UI 操作的响应保护。
- 滚动性能检查在手势执行期间独立、有界地采集逐帧数据，记录命令时段并校验相邻采样窗口重叠；采样缺口、命令失败和未归因长间隔保持 inconclusive，失败或取消后停止采集，不重复执行手势。

## v1.5.8 (2026-10-16)

- 入口图谱沿 metadata 解析卡片与快捷方式 profile，保留引用方、安装模块名和资源限定信息；私有 Ability 不生成外部启动句柄，工程根错误提供有界候选提示。
- 日志在扫描上限内先过滤再截断，follow 游标区分同毫秒记录并消费未匹配行；返回扫描边界，避免空结果被误读为完整日志。
- scroll 在直接调用、批量、flow 和 perf 中保留目标 selector；通过目标子树变化关联操作窗口，无有效动作或不确定帧间隔不产生性能通过结论。
- 新增桌面卡片清点、系统卡片中心预览、按新增实例添加/取证/移除，以及显式设备与尺寸矩阵。预览枚举先确认起始边界，避免默认选中中间卡片时漏项。关联声明、实例和日志字段，保留未解析状态，不内置应用业务判断。
- 卡片流程可运行工程自有 flow 断言，并接入 verify；没有工程断言的卡片检查为 inconclusive。失败和取消执行一次限时清理，只处理本次资源。
- 卡片矩阵支持使用显式已安装镜像创建一次性模拟器，复用构建部署流程与模拟器生命周期清理；缺镜像、资源占用和未知宿主结构明确报错。

## v1.5.7 (2026-10-16)

- 入口图谱按 JSON5 对象路径定位声明，避免模块、metadata 与其他条目中的同名字段串位；支持转义属性名及不同换行格式。
- profile 根据解析后的属性识别 form/shortcut，避免文本预筛选遗漏合法转义键；仍仅扫描资源 profile，不读取 rawfile 资产。
- 入口及 profile 配置结构错误返回 PROJECT_INVALID，附带文件、字段路径及修复指引，不再返回内部异常或把错误结构当作空图谱。
- 知识包更新/回滚等待旧清理扫描结束后再核对新引用，避免复用过早开始的扫描而留下退役包；仍共享扫描、跳过删除失败路径，不增加重试或定时器。

## v1.5.6 (2026-10-16)

- 入口图谱补充主入口、模块设备类型和未运行验证标记；启动句柄保留所选 product，声明行按 name/shortcutId 定位并避开引用、注释和字符串。
- 启动后未观察到进程且无新崩溃记录时返回 FAIL_NO_PROCESS，转向设备日志检查；部署和热重载沿用相同提示，不再误导到崩溃诊断。

## v1.5.5 (2026-10-16)

- 知识包更新、回滚和启动维护统一回收无引用版本，保留当前版本、一个必要回滚版本及仍被进程使用的版本；读取和下载通过跨进程占用记录保护，异常退出后解除占用。
- 临时工作目录用完即删，中断下载、修复临时副本和损坏数据库恢复副本按 24 小时过期回收；删除失败持久跳过，不递归重试，不增加备份副本、后台线程或清理定时器。

## v1.5.4 (2026-10-16)

- 删除失败的电脑端产物保留一条持久状态并停止自动重试；到期检查、容量清理、残留扫描和进程重启均跳过失败路径，其他文件继续正常清理。
- 每轮仅输出一条有长度限制的失败汇总，不新增日志文件或重试定时器。清理基础设施出错时停止自动清理；同一路径由 MCP 重新生成后恢复正常保留周期。

## v1.5.3 (2026-10-16)

- 电脑端缓存及 MCP 导出副本固定保留 24 小时，运行中自动按到期时间清理，启动时补清过期文件；活动任务不再豁免。手机图库原视频、工程基线和永久 verify 交付包不受影响。
- 单一定时器、索引查询和分批异步删除控制开销；目录流式低频扫描，不常驻全量文件列表。删除失败保留索引、报错并重试，退出前停止清理，导出路径不递归删除目录。

## v1.5.2 (2026-10-15)

- 修复 Instrument Test 多设备定向缺口：将 SDK 子进程的 HDC 通道绑定到解析后的 target，真机与模拟器可保持同时连接；不改 SDK、不移动设备连接，不把目标失败降级到其他设备。
- 协议握手、初始设备命令和目标严格校验，任务结束/取消关闭专属通道；结果与缺报告错误记录实际 target 和路由计数。doctor 不再因其他设备在线阻止显式目标尝试。
- 新增真实 TCP 路由回归与多设备模拟器验收入口，已有真实验收套件支持显式模拟器类型且保留默认 USB 校验。

## v1.5.1 (2026-10-15)

- 修复 Windows 同时首次启动时多个构建进程竞争替换 current.json 的 EPERM：构建持有显式目录锁，锁内复核完整构建身份并复用同一有效代；不重复覆盖相同启动桥文件。
- 保留损坏/过期产物重建、旧代生命周期、构建失败不发布、stdout 纯协议与无源码安装校验。权限/I/O 错误不当缓存缺失；残留构建锁显式报错并要求检查 owner，不按年龄自动抢占。
- 扩展原并发启动回归到四个实际进程，验证只发布一代、锁释放、缓存复用与启动桥恢复；v1.5.0 tag 保持不变。

## v1.5.0 (2026-10-15)

- 新增工程 Local/Instrument Test 与覆盖率执行，核对逐用例、汇总、scope 和预期数量；SDK 退出 0 不再被当作测试通过。仪器测试显式声明卸载/数据重置及单设备限制。
- 新增 project verify 与无交互 CLI，声明式计划组合构建、测试、部署、flow、断言、视觉、布局、性能和严格崩溃扫描；必选缺证据不能通过，支持显式 changed-only 映射及永久 JSON/JUnit/HTML/哈希证据包。
- 新增诊断/包体积/构建耗时/性能/启动检查基线，录制与比较分离；视觉环境元数据、UI checklist 覆盖、tiny-target 策略和异常帧间隔保留可核验证据。
- 新增同机跨进程工程/设备占用、操作审计及死 owner 显式恢复；独立 state_dir 不绕过互斥，签名补偿和取消清理受同一资源范围保护。
- 新增数据库发现与独占夹具、调试权限/清数据/后台场景、官方 trace、入口/卡片配置图谱、Want 参数、静态源码候选与 Git 归因、工程 SDK 知识上下文；doctor 区分可尝试、未探测和未支持。
- 仍为 15 个独立 MCP 工具、3 个运行依赖，无自动 Skill 分发。

## v1.4.10 (2026-10-15)

- 修复八项 MCP 契约及实现问题：读写/外部交互标注、只读 shell 参数约束、模拟器退出码传播、检查器显式文件范围、product 到 signingConfig 引用、完整诊断报告、协议版本声明和 tools/call 信封校验。
- 单文件检查明确输入根文件与额外诊断范围，完整报告可通过 job read 分页读取；无效文件列表不会扩大为全工程或触发修复。构建 preflight 保留原报告及范围，编译器结论仍优先。
- SQLite 简写数据库名必须明确 module，不再假定 entry；绝对路径整体引用，失败保留实际路径。模拟器创建预校验名称，scenario 明确使用实例 name；仅支持 Skill 的宿主给出手动 MCP 注册提示。
- 兼容性变更：只声明实际实现的 MCP 2025-06-18；更早的版本请求协商到该版本。聚合工具的读写标注按全部 action 判定；shell 只接受已知查询参数，不开放隐式设备修改。
- 增加离线回归、真实 SDK 文件范围/完整报告、签名引用正例及设备只读契约验收。按用户要求将项目级 mcp-builder 纳入版本管理，不自动分发或引入运行依赖。

## v1.4.9 (2026-10-13)

- 默认知识库改用官方 upstream/latest，校验上游 API 和完整性；检查与安装共用来源/版本解析，保留私有包、原子安装与回滚。分别报告官方文档版本和本地增强指纹，同内容不重复安装；daily 必须显式选择。
- 修复知识包生成在 Windows 上依赖不存在的 zip 命令：使用已有 bsdtar 合并官方与本地文档，并用 junction 建立开发指针；保持原 ZIP 格式与失败判定，不安装额外工具。
- 录屏回执绑定设备序列号或模拟器 UUID，拒绝复用端口/未知旧身份；新增离线 record_receipts、record_archive、record_restore，事务保存完整旧回执，不停止设备、不删除视频。
- FPS 两路并发采集，手势仅执行一次；保留原始命令输出、错误与退出码，无有效数据明确 inconclusive，不再推断页面未动画。仅逐帧数据给卡顿判定，逐秒样本标 fps_only。

- Default to official upstream/latest knowledge with shared source/version compatibility resolution, content fingerprints and preserved private packs, atomic installation and rollback.
- Bind recording receipts to serials/emulator UUIDs; preserve and restore complete receipts offline without touching a device or deleting media.
- Sample composer and profiler over a single gesture run; preserve raw diagnostics, report no-data as inconclusive and per-second samples as fps_only.

## v1.4.8 (2026-10-11)

**中文**

- 完整治理测试与维护脚本：删除退役 audit/smoke/media 目录与旧入口，将独有有效场景合并到 unit、integration、e2e、model。
- 统一严格 MCP 客户端、超时取消、任务等待、专用夹具和私有证据；录屏继续共用严格 FFmpeg 检查，无新增运行依赖。
- 加入目录/引用/运行依赖门禁、公共模块 JSDoc 检查及传输负例；统一 package 入口、测试指南、逐项覆盖映射与 AGENTS 长期规则。
- package 入口属于现有运行指纹，按发布门禁升级版本与锁文件；产品工具行为、提示说明和性能预算不变。

**English**

- Retire historical audit runners and consolidate retained scenarios under one layered Node test suite.
- Share strict MCP transport, cancellation, job waiting, dedicated fixtures and private receipts; retain strict media decoding without new runtime dependencies.
- Enforce layout, references and runtime/test separation, type-check shared helpers, and document every retired entry point and acceptance boundary.
- Bump the version because package entry changes affect the existing runtime fingerprint; tool behavior, guidance and performance budgets remain unchanged.

## v1.4.7 (2026-10-11)

**中文**

- 修复 UI 测试计划把版本号、小数、文件名和 URL 内部句点误识别为句末，以及行首版本号被当成编号的问题；保留中英文句子和列表边界。
- 补明 action 参数适用范围、测试步骤的顶层断言、视觉评审目标设备、流程必填变量和签名步骤参数；明确部署时先回放流程、再断言最终画面。保留公共说明、功能入口与严格参数校验，通过等义去重维持原元数据体积门禁。
- 拒绝空断言、同时指定 visible/hidden，以及单动作携带仅批量执行支持的 assert/save_flow；在设备操作或作业创建前报告参数错误，避免接受却忽略请求。

**English**

- Preserve internal dots in versions, decimals, filenames and URLs when splitting UI test plans, including versions at line start; retain sentence and list boundaries.
- Clarify action-specific parameters, top-level test assertions, visual review targets, required flow variables and signing inputs; deploy replays the flow before asserting the final screen. Keep global guidance, capabilities and strict validation; remove redundant wording within the existing metadata budget.
- Reject empty assertions, simultaneous visible/hidden selectors, and single actions carrying batch-only assert/save_flow options before device operations or job creation, instead of accepting ignored requests.

## v1.4.6 (2026-10-10)

**中文**

- 修复已有凭据时新登录 pending 状态错误、已完成登录复用失效回调、旧定时清理删除新尝试以及注销后迟到令牌恢复凭据的问题。浏览器回调不再提前宣称成功，注销明确取消并等待登录请求结束。
- 补充 review 取图/判定两阶段和 hdc_port 非法范围的字段说明，保留全部 action 与必要使用说明，原元数据大小门禁不变。

**English**

- Track pending browser login independently of existing credentials. Reuse only active attempts, scope delayed cleanup to its attempt, and abort and await login on logout to prevent late credential restoration. Browser callbacks no longer claim success before token validation.
- Clarify the two-stage visual review contract and invalid emulator port handling without removing actions or required usage guidance; retain the existing metadata budget gate.

## v1.4.5 (2026-10-10)

**中文**

- 修正 reset 独立验收的只读查询入口：允许精确的 `bm quickfix -q -b <bundle>`，继续拒绝修改命令与追加参数；补齐负例。
- 强化真实 SDK 验收，验证补丁生效后恢复原行为，并保留由 MCP 单独写入、应用启动不会重建的 SQLite 标记。

**English**

- Allow the exact read-only `bm quickfix -q -b <bundle>` query required by independent reset verification; reject mutations and extra arguments.
- Extend SDK acceptance to verify baseline behavior and a separately inserted SQLite marker that startup cannot recreate.

## v1.4.4 (2026-10-10)

**中文**

- 修复 hot_reload.reset 的命令语义：经用户明确选择，改为覆盖安装预存的原始 HAP/HSP，保留应用数据，不编译当前源码、不卸载、不切换方案。校验设备、bundle、安装标识及包哈希，设备确认补丁版本为 0 后才返回成功并清理基线。旧基线缺少归档时明确要求新建，不伪造恢复。
- 录屏启动需要 ACTIVE 服务证据；持久化启动/停止意图与服务身份，防止误停其他录制和取消后重复切换。媒体条目必须唯一，导出错误保留原始原因和待取回会话，不把打开源文件失败一律误判为能力缺失；同时报告导出与清理失败。
- 补齐离线负例与严格设备 E2E：reset 必须恢复原页面行为，录屏必须有实际视频帧并可严格解码。

**English**

- Reset now explicitly restores archived baseline HAP/HSP packages by replacement install, as authorized by the user. It preserves app data, verifies package hashes and installation identity, and requires patch version zero before success. No rebuild, uninstall or alternate recovery path; legacy baselines require a new deployment.
- Confirm an ACTIVE recorder service after start, persist toggle intent and service identity, reject ambiguous media, and retain failed exports. Unreadable media is no longer mislabeled as unsupported capability; cleanup failures remain visible.

## v1.4.3 (2026-10-10)

**中文**

- 为 14 个 action 工具统一补明必填操作入口，doctor 明确没有 action；补齐日志/SQLite、LSP、协议阅读与接受、视觉评审两阶段、Skill 导出/作用域、签名字段、知识包离线状态的参数说明。保留全部公共能力索引、参数校验和原有大小/性能门禁。
- 保留完整 `$ref`，在顶层参数重复声明引用定义的同值 type，修复部分免费模型把 selector 对象编码成字符串的兼容性问题；不猜测类型、不自动解析模型字符串、不改变输入校验。
- 修复 OpenCode 退出时模拟器被宿主清理的问题：独立程序通过短暂启动进程观察启动，再退出父进程，完成进程脱离后才返回；保留启动失败、日志和实际开机检查，不重试或替换启动选项。
- 修正 UI 测试会话返回提示：断言步骤使用公开参数 visible/hidden，避免模型按旧提示传入不被接受的 assert；保留严格校验并补充真实 SDK 回归。
- 扩展为覆盖 102 个协议入口的 103 项拟调用场景，以及独立的真实调用验收。记录宿主事件、原始 MCP 请求/响应、模型与构建身份，核对异步任务终态；免费模型多轮试验保留所有失败，不修补模型答案、不把计划计作执行；按输入模态区分文字控件操作与视觉验收。

**English**

- Explicit required-action guidance for 14 tools, with doctor exempt. Clarified conditional parameters and defaults for logs, SQLite, LSP, license acceptance, visual reviews, skills, signing and offline knowledge status without changing validation constraints or existing budgets.
- Preserve complete `$ref` definitions and repeat their declared type at top-level arguments for provider interoperability. No string coercion or relaxed validation.
- Keep independently launched emulators alive after OpenCode exits by releasing their short-lived startup parent before reporting success. Startup diagnostics and boot checks remain intact; no option retry or downgrade.
- Correct UI test continuation hints to use the public visible/hidden fields instead of the rejected assert field, retaining strict validation and adding real-SDK regression coverage.

## v1.4.2 (2026-10-10)

**中文**

- 修正过度压缩：公共说明恢复全部 15 个工具的任务索引，以及 SDK 依据、UI 引导、批量操作、回放、断言和完整产物读取规则。工具描述保留独立调用所需的条件，补充自动签名的设备范围、模拟器端口限制、注销和滚动流畅度用途。
- 同时考虑 Codex、OpenCode 和 Claude 的不同加载方式；移除上一版过紧的公共说明/重复展开字节门禁，改查默认截断边界，继续报告开销。参数校验、执行逻辑、原 tools/list 和运行性能预算不变，不增加宿主特例或降级路径。
- 新增覆盖 15 个工具的 29 项真实模型发现试验、独立只读执行试验及评分器测试。保留失败、接口/余额阻塞和构建身份；不将方案输出等同于执行成功。

**English**

- Restored a discoverable index of all 15 tools and shared SDK, UI onboarding, batching, replay, assertion and artifact guidance. Standalone descriptions clarify automatic signing scope, emulator port restrictions, logout and scroll performance.
- Accounted for Codex, OpenCode and Claude loading behavior. Replaced overly tight shared/repeated instruction byte gates with truncation checks while retaining size reports, tools/list and runtime budgets. Validation and handlers are unchanged; no host-specific fallback was added.

## v1.4.1 (2026-10-10)

**中文**

- 精简公共说明，将操作专属规则保留在对应工具，减少宿主展开工具描述时的重复内容。
- 保留全部 15 个工具、参数 Schema、校验及执行逻辑；保留知识来源优先级、任务续等、UI 引导与断言、设备/团队选择和完整 artifact 读取约束。
- 新增独立提示词审计命令、UTF-8 字节计数及公共说明/重复展开体积门禁，防止只检查 tools/list 而遗漏宿主放大效应。

**English**

- Shortened shared instructions and scoped operational guidance to individual tools to reduce repeated content during host expansion.
- All 15 tools, input schemas, validation and handlers remain unchanged. Source precedence, job continuation, UI onboarding/assertions, ambiguity handling and full-artifact access remain documented.

## v1.4.0 (2026-10-10)

**中文**

- 建项支持六种 `device_types` 及组合，默认 phone、去重并返回实际配置；类型、SDK 映射和文件冲突在写入前验证，修复 Windows 模板路径匹配。
- 模拟器支持显式 `coldboot` / `snapshot` / `reset`、单实例固定 `hdc_port`，保留 `cold` 和 `window`。参数冲突、端口占用及已运行实例的设置变更明确报错，不换模式或端口重试。
- 启动核验实例身份、实际端口和真正开机完成；并发启动隔离，取消和超时不再误报成功，失败保留独立诊断日志。
- 针对 SDK 无快照时静默冷启动的行为，启动前只读检查 Quick Boot 快照索引，并验证本次恢复日志；历史日志、缺失快照或 SDK 降级不能作为成功依据。
- 自动处理扩展为通用引导链：首次设置、欢迎页及功能介绍按语义和控件状态识别，保留已选默认项；操作、批量、回放和测试共用，单独记录 `onboarding_completed`，页面不变或循环明确失败。新增独立开关 `auto_complete_ui_onboarding`。
- 补齐 GitHub 自动发布：新版 main 的全部 CI 通过后创建 Release，回读核验 tag、提交和 Latest，生成发布回执；仓库规范明确交付终点，避免只推送代码而遗漏发布。
- 按用户确认，空闲 RSS 预算允许相对原 70 MB 上限增长 20%（84 MB）；其余性能门禁及测试环境保持不变。
- 保持独立 MCP 实现；按用户要求排除 Skill 自动分发/版本同步和 Windows NTLM 代理。

**English**

- Six project device types and combinations, validated before writing and reflected in the generated module; portable template path matching on Windows.
- Explicit emulator boot modes and fixed single-instance HDC ports, with legacy cold/window support and strict conflict checks. No alternate-mode or alternate-port retry.
- Startup succeeds only after identity, actual port and boot completion checks. Bounded waits, cancellation, concurrent-start protection and isolated failure diagnostics.
- Saved Quick Boot metadata and current-attempt restore evidence prevent the SDK's silent snapshot-to-coldboot substitution from being reported as success.
- Generic first-run setup and feature-tour handling preserves selected defaults across actions, batches, replay and tests. Separate onboarding evidence and configuration, bounded transitions and unchanged-page detection.
- Successful main CI automatically publishes new stable versions and verifies the release, commit, immutable tag and Latest status, with an auditable receipt and repository delivery rules.
- User-approved idle RSS headroom: 20% over the prior 70 MB budget (84 MB); other performance gates and the test environment remain unchanged.

## v1.3.3 (2026-10-04)

**中文**

- 协议与权限弹窗自动处理通用化：根据同一窗口的文案、按钮及勾选状态识别，不绑定应用名称或控件 ID；普通 UI 操作、批量操作、流程回放、部署及测试断言共用同一逻辑。默认开启，可用 `auto_accept_ui_agreements=false` 关闭；结果保留自动同意记录。
- 自动签名改为分阶段持久化任务：新材料通过校验后才原子切换工程配置，失败保留旧签名；只补偿本次明确创建的资源，中断且结果未知时先核对回执，强制恢复不能重复云端创建。
- MCP 严格验证 JSON-RPC 请求、通知、初始化和取消；畸形输入不再终止进程，必填 prompt 参数不再插入 undefined。
- 知识包取消传到底层下载；流式下载校验和原子切换保护已安装包，同版本替换失败可恢复，未发布的默认包给出上游/本地安装路径。
- forms 布局不再解析无关设备，模拟器使用专属实例并等待真正停止后清理；已有实例的 force 覆盖明确报告当前 SDK 不支持。
- 修复 UI agent 首次连接及分片 UTF-8 响应；发送后的副作用不盲目重试。录像导出失败保留可恢复会话并清理本次临时文件；流程草稿可重连查询且按工程隔离。
- 新增协议、持久化故障、签名补偿/进程中断、下载故障、通用弹窗及宿主写入回归。

**English**

- Generic agreement and permission handling shared by UI actions, batches, replay and deploy/test assertions; text and control state replace app-specific IDs. Enabled by default, configurable with `auto_accept_ui_agreements=false`, with an acceptance record in results.
- Durable staged auto-signing validates new material before switching configuration and preserves the old chain. Compensation is limited to attempt-owned resources; uncertain effects require reconciliation even with force.
- Strict JSON-RPC validation, live cancellation propagation, atomic knowledge updates, owned layout emulators, truthful force capability errors, agent connection/frame cleanup, recoverable recording exports and project-isolated flow drafts.

## v1.3.2 (2026-10-02)

**中文**

- **告诉宿主 AI 完整内容在哪里**：工具返回的都是摘要，完整内容（构建日志、崩溃报告、hilog、shell 输出、云端答案）存在 artifact 里。以前只有构建失败和云端知识库会提示怎么读，崩溃报告、设备日志等只给一个 id。现在由服务器统一处理：任何返回（包括错误、嵌套在 `reports[]` 或 `details` 里的）只要带有 artifact，都会附上 `read_full`，写明 `job action=read artifact_id=<id>`；服务器给宿主的总说明和 `deveco-mcp-workflow` SKILL 里也加了这条。真机上验证了构建失败、`diagnose crash`、`device log` 三种返回。

**English**

- **The host is told where the complete content is**: every response carrying an artifact (build log, crash report, hilog, shell output, cloud answer; also inside errors and nested results) now gets a `read_full` line with the exact `job action=read artifact_id=<id>` call, added centrally by the server. The server instructions and the deveco-mcp-workflow skill say the same.

## v1.3.1 (2026-10-02)

**中文**

- **单次调用不再超过宿主超时**：`timeout_ms` 超过 52 秒（`ui assert`、`test_step`、`steps` 里每一步）会被截断并附注说明；`ui act steps` 整次调用最多 52 秒，到时返回已完成的步骤和 `stopped_at`，从那一步继续调用即可。以前 `assert timeout_ms=70000` 会让宿主先超时、什么都拿不到。
- **`after` 更准**：只统计 app 自己、当前在屏幕上的控件（不再混入状态栏）；页面/弹层容器变化、一半以上内容被替换或窗口变化都判为 `navigated`，切换页签也能正确识别。
- **少读界面树**：`steps` 只在下一步要按选择器找控件时才重新读取界面；单次 `act` 复用上一次操作留下的界面树，滚动这类本身就慢的操作不再额外等 400 毫秒。
- **状态库损坏自动恢复**：`state.db` 损坏时改名备份为 `state.db.corrupt-<时间>` 并重建，第一次返回和 `doctor` 会说明丢了什么（任务记录、录制草稿、登录）。
- **截图对比识别整屏变暗**：整屏亮度一致变化（调暗、夜间模式、半透明遮罩）报告为 `global_shift`，扣除后再比较；变化超过一半时额外保存当时的截图（`current_artifact`）。
- **`tools/list` 从 45.3 KB 降到 36.1 KB**：去掉整数参数无意义的 ±2^53 边界、操作类型只定义一次、说明文字精简。单元测试设了 36 KB 硬上限。
- **prompts 更新**：`fix-build` 不再要求每轮先 `code check`；`debug-crash` 先用 `build_run` 返回的 `crash.source`。
- 其他：单次 `act` 和 `steps` 对同名控件的选择规则一致；增量预检会一并检查引用了被改文件的文件；cppcrash 只取崩溃线程的调用栈；热修复状态和截图基准改为原子写入；flow 文件损坏报 `FLOW_INVALID` 并给出文件路径；设备中途断开报 `DEVICE_UNAVAILABLE`；`device log` 内联内容限制在约 7 KB。
- 文档：`wait` 默认值随动作不同。

**English**

- **No call outlives the host's request timeout**: `timeout_ms` above 52 s (ui assert, test_step, every step) is capped with a note; one `ui act steps` call lasts at most 52 s and then returns the finished steps and `stopped_at`.
- **Accurate `after`**: only the app's own on-screen elements (no status bar); a page/overlay container change, half the content replaced or a window change counts as `navigated` (tab switches included).
- **Fewer layout dumps**: steps re-dump only before a selector step; a single act reuses the tree the previous act left; no fixed 400 ms wait after slow actions.
- **State database self-repair**: a corrupted `state.db` is moved aside and recreated, with a one-time note and a doctor check.
- **Visual check**: a uniform brightness change is reported as `global_shift` and removed before comparing; the plain screenshot is kept when more than half changed.
- **tools/list 45.3 KB -> 36.1 KB** with a 36 KB hard limit in the unit tests.
- Prompts, ambiguity rule shared by act and steps, preflight checks importers of edited files, cppcrash faulting thread only, atomic state writes, `FLOW_INVALID`, `DEVICE_UNAVAILABLE` on mid-call disconnects, `device log` inline output bounded.

## v1.3.0 (2026-10-01)

**中文**

- **`ui act steps`**：一次调用走完整条路径，每步自动等待控件出现；失败时返回失败的那一步和当前可见控件；可以带最终断言，`save_flow` 存成 flow。
- **每次 `act` 都返回 `after`**：新出现和消失的控件、是否换页，一般不用再调 `observe`。
- **增量预检**：`build` / `build_run` 只检查上次以来内容真正改动过的 .ets/.ts。hvigor 每次构建都会重写的 `BuildProfile.ets` 会被忽略。服务端说明和 SKILL 里不再要求先单独调用 `code check`。
- **自动热修复**（`run_mode=auto`，默认开启）：从第二次部署起，只改了入口模块代码时，直接给正在运行的应用打补丁并重启。资源、配置、其他模块、新增或删除文件、补丁失败时，自动改走完整部署，并通过 `fallback_reason` 说明原因；没有改动时只重启。传 `run_mode=full` 可以强制完整部署。
- **`then_flow`**：部署完自动走到保存过的页面；flow 不存在时，在构建开始前就报错。重启后又走了一遍同样的路径时，会提示把它存成 flow。
- **启动崩溃自带诊断**：`build_run`、`launch` 和热修复后启动崩溃时，直接附上错误类型、可能原因，以及工程内出错的文件、行号和前后几行代码（`crash.source`）。`diagnose crash`、`device log` 带上 `project` 时也会这样定位。编译错误会附上出错位置的代码。
- **`ui visual`**：截图回归。按名称和机型保存基准截图，之后对比，返回变化比例、变化区域和红框标注图；状态栏和导航栏不参与对比。`ui_flow replay snapshot=true` 会在回放后做一次对比。
- **`ui perf`**：滑动性能体检。按逐帧时间戳统计帧率、帧耗时 p50/p95/最大值、卡顿帧、结论和内存变化。不用 `SP_daemon -f`，因为它在 API 26 上滑动时也报 0；刷新率从帧间隔推断，以适配 60/120 Hz 自适应屏。
- **`ui layout`**：布局检查，包括超出屏幕、可点区域重叠、文字被裁切或被挤没、点击区域过小。加 `forms` 时，会在折叠屏、阔折叠、三折叠模拟器上逐个形态、逐个折叠状态检查，模拟器按需创建，用完关闭。
- **签名失败说清原因**：构建失败时报出签名工具自己的错误码和原因（例如 11013002 证书过期）并给出续签提示，不再只有一句 "Tools execution failed"；安装时报 "sign info inconsistent" 会说明需要先卸载。

**English**

- **`ui act steps`**: a whole path in one call, each step waiting for its element; on failure the failing step and the visible controls; optional final assert; `save_flow` stores it as a flow.
- **Every `act` returns `after`**: elements that appeared/disappeared and whether the page changed, so observe is rarely needed.
- **Incremental preflight**: build/build_run check only the .ets/.ts whose content changed since the last preflight; hvigor's rewritten `BuildProfile.ets` is ignored. Instructions and SKILL no longer ask for a separate code check.
- **Automatic quick fix** (`run_mode=auto`, default): from the second deploy on, code-only changes of the entry module are patched into the running app and relaunched. Resources, manifests, other modules, added/deleted files or a failed patch deploy fully with `fallback_reason`; an unchanged project only relaunches. `run_mode=full` forces a full deploy.
- **`then_flow`**: lands on a saved page after the deploy (unknown flows fail before building). A path walked again after a relaunch is suggested for saving.
- **Startup crashes come diagnosed**: build_run, launch and quick-fix relaunches attach the error type, likely causes and the project file, line and surrounding code (`crash.source`); `diagnose crash` and `device log` do the same with `project`. Compile errors carry the code at the error.
- **`ui visual`**: screenshot regression with per-name, per-model baselines: change ratio, regions, red-boxed diff image; status/navigation bars ignored. `ui_flow replay snapshot=true`.
- **`ui perf`**: scroll smoothness from per-frame timestamps: fps, frame time p50/p95/max, janky frames, verdict, memory delta (not `SP_daemon -f`, which reports 0 while scrolling on API 26; refresh rate inferred from frame intervals for 60/120 Hz panels).
- **`ui layout`**: off-screen elements, overlapping tap targets, clipped or collapsed text, tiny targets; `forms` checks every fold state on foldable, widefold and triplefold emulators (created on demand, stopped afterwards).
- **Signing failures explained**: the signer's own code and cause (e.g. 11013002 certificate expired) with a renewal hint instead of "Tools execution failed"; install "sign info inconsistent" explains the reinstall.

## v1.2.0 (2026-09-30)

**中文**

行为变化（请留意）：
- **参数写错直接报错**：不认识的参数、或传给了不使用它的动作的参数，一律报 `INVALID_INPUT` 且不执行，并给出正确的参数名（例如 `wiat` → `wait`）。以前会被忽略、按默认值执行。
- **`wait` 超过 60000 不再报错**：自动按 60000 处理并在结果里注明，任务没完成就继续 `job wait`。
- **多台设备时先问用户**：连着多台设备又没传 `target`，返回 `DEVICE_AMBIGUOUS`，列出每台设备的名称、型号、真机/模拟器、是否匹配工程，要求 AI 先问用户；`target` 也可以填设备名。
- **多个开发者团队时先问用户**：会在 AGC 新建或删除东西的签名操作，账号有多个团队又没传 `team` 时返回 `TEAM_AMBIGUOUS` 并列出团队；只读查询仍默认个人团队。
- **云端知识标签**：按正文与本地官方文档比对，分为 `official`、`official_other_platform`（华为给 Android/Java 或仓颉的官方文档）、`community`、`unverified`。
- **界面树 `depth`** 与 devecocli 一致：0 不限，1 只有根节点。
- **`emulator images`** 按行返回（设备类型、系统版本、是否已下载），没有时为空列表；`install_image` 返回路径、大小、耗时，不再返回进度条。

修复：
- 构建失败时只返回 1 条错误：现在全部计数，前 100 条逐条给出错误码、文件、行号、原因；hvigor 级错误保留原因行（如"工程路径含非 ASCII 字符"）并给出提示。
- 加依赖后构建失败：`oh-package.json5` / `build-profile.json5` 变化后，构建前自动 `ohpm install`。
- `modules` 支持 `模块@target`；构建模式先校验并列出可选值；构建时 hvigor 新生成的 `BuildProfile.ets` 会在构建后删除。
- 静态检查误报：嵌套目录模块、AppScope、未在 build-profile 声明的本地库的资源都能识别；注释和字符串里的 `$r(...)` 不再报；`sys.*` 全部种类都检查；资源目录名检查覆盖所有模块和限定词目录；删除从未启用且会误报的 `@ObjectLink` 规则。
- LSP 对无 `@syscap` 模块报的空能力名错误不再显示（编译器实际接受）。
- 本地搜索摘要改用原文，不再是分词后的索引文本。
- 签名：`profile_create` 不再返回无效的 `profile:null`；删除不存在的证书返回 `NOT_FOUND`（以前报成功）；CSR 不存在返回 `NOT_FOUND`；补齐证书上限、非鸿蒙开发者、Profile 重名的错误提示。
- 卸载区分"未安装"和失败；`job resume` 返回 `running` 并提示 `wait`；`ui_flow stop` 校验工程；锁屏时启动/录屏会提示"请先解锁"。
- 支持 atomcode、dsh 两个工具的技能目录；遵循 `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`。

**English**

Behaviour changes:
- **Unknown or misplaced parameters are rejected** with `INVALID_INPUT` and nothing runs; the error names the right parameter (`wiat` → `wait`). They used to be ignored silently.
- **`wait` above 60000 is capped**, not rejected, with a note; keep calling `job wait` while the job runs.
- **Several devices: ask the user.** Without `target`, `DEVICE_AMBIGUOUS` lists each device (name, model, emulator or real, matches the project) and tells the agent to ask. `target` also accepts a device name.
- **Several developer teams: ask the user.** Signing actions that create or delete in AGC return `TEAM_AMBIGUOUS` with the teams unless `team` is given; reads still default to the personal team.
- **Cloud knowledge labels** come from comparing each section's text with the local official docs: `official`, `official_other_platform` (Huawei docs for Android/Java or Cangjie), `community`, `unverified`.
- **UI tree `depth`** matches devecocli: 0 unlimited, 1 root only.
- **`emulator images`** returns rows (device type, OS version, downloaded), `[]` when none; `install_image` returns path, size and duration instead of the progress stream.

Fixes:
- Failed builds returned one error: every error is now counted and the first 100 are listed with code, file, line and cause; hvigor-level errors keep their cause line (e.g. non-ASCII project path) with a hint.
- Adding a dependency broke the next build: builds run `ohpm install` first when `oh-package.json5` / `build-profile.json5` changed.
- `modules` accept `module@target`; the build mode is validated with the valid choices listed; `BuildProfile.ets` files that hvigor generates during a build are removed afterwards.
- Static check false positives: resources of nested modules, AppScope and undeclared local libraries are indexed; `$r(...)` in comments and strings is ignored; every `sys.*` kind is checked; resource directory names are checked in all modules including qualifier directories; the never-enabled `@ObjectLink` rule (a false positive against hvigor) is removed.
- LSP errors with an empty capability name for modules without `@syscap` are dropped (the compiler accepts them).
- Local search snippets come from the original text, not the tokenised index.
- Signing: `profile_create` no longer returns a meaningless `profile:null`; deleting a certificate that does not exist is `NOT_FOUND` (it used to report success); a missing CSR is `NOT_FOUND`; hints for the certificate limit, non-HarmonyOS accounts and duplicate profile names.
- Uninstall tells "not installed" from failure; `job resume` answers `running` with `wait`; `ui_flow stop` checks the project; a locked screen is reported as such on launch and screen recording.
- Skill directories for atomcode and dsh; `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` are honoured.

## v1.1.3 (2026-09-29)

**中文**

资料冲突时以谁为准，现在有明确规则，并由工具直接落实：
- **取信顺序**：① 工程 SDK 的接口声明和编译结果 → ② 官方文档（本地知识库、云端结果中标为官方的段落）→ ③ 社区文章（只作线索，不能作为 API 依据）。这条规则写进了服务说明、`knowledge` 工具说明和 `deveco-mcp-workflow` 技能，所有宿主 AI 按同一规则判断。
- **云端结果逐段标注来源**：CodeGenie 返回的几十段内容原本不区分官方和社区，现在每段都标成【官方文档】或【社区文章】；官方段落附带本地知识库对应文档的 `local_doc`，可读全文核对。返回内容官方优先，同一官方页面只出现一次，社区文章只保留短摘录。以 Push Kit 查询为例：原先前 16000 字里大多是博客，现在前面都是官方页面，其中包括 `pushService` 接口参考。
- **本地结果标注 `origin`**：`official` 为官方文档，`rules` 为规则/案例库。
- **修复：LSP 解析不了 HMS Kit**（`@kit.PushKit`、`@kit.UIDesignKit` 等）。启动语言服务时同时传了 `--sdkPath`，服务端会用它重建工程模型，并把 HMS 路径拼成 `sdk/default/default/hms`，导致这些 Kit 的悬停结果都是 `any`，诊断报"找不到模块"，恰好让"查 SDK 核实"这一步失效。现在 MCP 自己发送工程模型时不再传 `--sdkPath`（`serve-lsp` 不变）。
- **悬停结果更易读**：签名中的 `&lt;` 等 HTML 转义还原为 `<`；`@since`、`@deprecated`、`@syscap` 等版本信息不会再被长长的 `@throws` 列表挤掉。

**English**

When sources disagree, there is now one explicit rule, and the tools apply it:
- **Precedence**: 1) the project's SDK declarations and a successful build; 2) official docs (the local pack, and cloud sections marked official); 3) community articles (leads only, never the API contract). The rule is in the server instructions, the `knowledge` tool description and the `deveco-mcp-workflow` skill, so every host agent judges the same way.
- **Cloud answers labelled per section**: CodeGenie's dozens of sections did not say which were official and which were community posts. Each section is now marked official or community, and official ones carry `local_doc`, the id of the matching local doc to read in full. Official sections come first, each official page appears once, and community sections are shortened. On a Push Kit query, the first 16000 characters used to be mostly blog posts; they now start with official pages, including the `pushService` API reference.
- **Local results carry `origin`**: `official` for docs, `rules` for the rule and case library.
- **Fix: the LSP could not resolve HMS kits** (`@kit.PushKit`, `@kit.UIDesignKit`...). The ArkTS server was started with `--sdkPath` as well as the MCP's own project model, so it rebuilt the model and derived the HMS path as `sdk/default/default/hms`. Every HMS kit then hovered as `any` and was reported as "cannot find module", which broke exactly the step of checking the SDK. The MCP session no longer passes `--sdkPath` (`serve-lsp` is unchanged).
- **Readable hovers**: HTML entities in signatures such as `&lt;` are decoded to `<`, and `@since`, `@deprecated`, `@syscap` and similar tags are kept even after a long `@throws` list.

## v1.1.2 (2026-09-29)

**中文**

修复工具调用中的问题：
- **代码静态检查的误报**（上游 `deveco-cli` 自带的 `arkts-check.cjs` 同样存在）：注释或字符串里的 `{`、`}` 被当成代码，导致 `@Builder` 之后的普通方法都被判为"界面代码里不能声明变量/写循环"；容器组件名单是写死的，不认识 `HdsNavigation` 等 HMS 组件。现在括号扫描会跳过注释和字符串，容器判断改为读取本机 SDK（OpenHarmony + HMS）的组件描述，与编译器一致；SDK 不认识的组件不再报错。
- **构建成功时明确告诉 AI 预检报错是误报**：构建结果中的 `preflight` 会写明"编译器已接受这些代码，不要为此修改"，避免 AI 去改能正常编译的代码。
- **模拟器操作失败被当成成功**：Emulator 命令失败时也返回成功，现在按输出判断；运行中的模拟器拒绝删除；`list`/`stop` 支持 `instance_path`。
- **取消构建后代码检查一直卡住**：检查进程或语言服务退出后会自动换新进程，不再卡住。
- **MCP 服务崩溃后任务无法继续**：被中断的任务会显示为"已中断"，可以继续执行或取消。
- **输入框中的英文引号被改成中文弯引号**：现在原样输入。
- **签名校验**：未签名的包返回 `verified=false` 和原因，不再报工具错误；校验通过时给出 profile 摘要（包名、设备数、到期时间、ACL 权限）。签名密码错误时直接说明原因。
- **测试**：新增云端签名和登录的模拟服务测试、覆盖所有 UI 操作的手势测试页。

**English**

- **False positives in the ArkTS static check** (also present in upstream `deveco-cli`'s `arkts-check.cjs`): braces inside comments and strings were counted as code, so every method after a `@Builder` was reported as builder code; the container list was hard-coded and missed HMS components such as `HdsNavigation`. Brace scanning now skips comments and strings, and container detection reads the installed SDK's component descriptors (OpenHarmony and HMS), as the compiler does. Components the SDK does not know are no longer reported.
- **A successful build tells the agent that preflight errors were false positives**: the build result's `preflight` says the compiler accepted the code and that nothing should be changed for it.
- **Failed emulator operations were reported as successes**: the Emulator CLI exits 0 on failure, so failure is now detected from its output. Deleting a running emulator is refused, and `list`/`stop` accept `instance_path`.
- **Code checks hung after a cancelled build**: a checker or language server whose process died is replaced automatically.
- **Jobs could not continue after an MCP server crash**: interrupted jobs now show as interrupted and can be resumed or cancelled.
- **Straight quotes in text input became curly quotes**: text is now entered exactly as given.
- **Signature verification**: unsigned packages return `verified=false` with a reason instead of a tool error; verified packages include a profile summary (bundle, device count, expiry, ACL permissions). A wrong keystore password is now reported as such.
- **Tests**: mock-service tests for cloud signing and login, and a gesture page covering every UI action.

## v1.1.1 (2026-09-29)

**中文**

修复运行时问题：
- **重新构建会打断正在运行的 MCP 服务**：之前每次构建都会清空 `dist/`，正在运行的 Codex/Cursor 里的服务再按需加载模块时就会报 `Cannot find module dist/chunks/...`，这正是 Codex 无法安装应用的原因。现在构建只新增文件，一天以上的旧文件才清理。
- **多设备工程只构建、安装匹配设备的模块**：像 LingDong 这样“手机 + 手表”两个 entry 的工程，`run` 会先识别目标设备类型，再只构建和安装 `deviceTypes` 匹配的模块（手机只装 `default`，手表只装 `watch`），不会再把两个包一起装。显式指定 `modules` 时，如果模块不适用于该设备，会在安装前直接拒绝并说明原因。`launch` 和 `hot_reload` 默认模块也按设备选择。
- **不改动工程已有的签名**：`sign auto` 检测到工程已配置签名（`build-profile.json5` 或 `hvigorfile.ts` 的 overrides）时拒绝执行，不做任何修改（`force=true` 才会替换）。热重载优先使用 hvigor 用工程签名生成的补丁包，不再自行签名。
- **ArkTS 预检不再阻断构建**：静态预检是近似检查，在真实工程上有误报（例如 `HdsNavigation` 作为根节点），之前会直接跳过构建。现在只作为提示随结果返回，以 hvigor 编译结果为准。问题文件路径也改为相对于工程根目录。

**English**

Runtime fixes:
- **Rebuilding broke running MCP servers**: every build wiped `dist/`, so a server already running in Codex or Cursor failed to load its next module (`Cannot find module dist/chunks/...`). That is why Codex could not install apps. Builds now only add files, and chunks older than a day are pruned.
- **Multi-device apps build and install only the matching modules**: for projects with one entry per device class (LingDong: phone + watch), `run` detects the target device type and builds and installs only the modules whose `deviceTypes` match (phone gets `default`, watch gets `watch`), so both packages are never installed together. An explicit `modules` choice that cannot run on the device is refused before anything is installed. `launch` and the `hot_reload` default module follow the same rule.
- **Existing project signing is never changed**: `sign auto` refuses and changes nothing when the project already has signing (`build-profile.json5` or `hvigorfile.ts` overrides); only `force=true` replaces it. Hot reload now uses the HQF that hvigor signed with the project's own signing instead of signing it itself.
- **The ArkTS preflight no longer blocks builds**: the static check is an approximation and had false positives on real projects (such as `HdsNavigation` as the root node), which previously skipped the build. Its findings are now reported with the result and hvigor decides. Issue paths are now relative to the project root.

## v1.1.0 (2026-09-29)

**中文**

对齐方式重建：以前的对齐检查依据一张手写对照表，会漏。现在改为由脚本从上游源码**全量自动抽取**所有能力项（工具、参数、取值、命令、选项、选项取值、deveco-cli 自带 MCP 服务的工具、Skill），共 467 项。每一项都必须有明确决策：完整覆盖（写明对应的工具和参数，由脚本对照服务实际的 JSON Schema 核对）、由宿主提供、或明确不需要（写明理由）。没有决策、核对不通过、决策过期或上游有新提交，CI 都会失败；GitHub 上每周自动检查一次。

按清单补齐的功能：
- 代码导航：`code lsp` 新增 `call_hierarchy`（`direction` 调用者/被调用者，C++ 仅支持调用者）和 `declaration`；`lsp_restart` 可只重启 ArkTS 或 C++。
- 代码检查：`lint` 新增 `config_path`、`incremental`（只查未提交文件）、`output_path`；`api_scan` 新增 `modules`、`output_path`。
- 日志：`device log` 新增 `from`/`to` 相对时间段（在设备上按分钟预过滤，繁忙真机也能取到半小时前的日志）；`follow` 加游标持续获取新日志，不常驻后台进程。
- 运行：`run build_run` 新增 `skip_build`、`uninstall_first`；`hot_reload` 新增 `files`（指定改动文件）、`restart`（打补丁后重启应用）和 `stop_daemon`。
- 模拟器：新增 `remove_image`、`license_view`（只读）；`create` 新增 `screen_profile`、`screen`、`hot_boot`、`instance_path`、`image_root`、`force`；`start`/`stop` 支持多个名称；`images` 默认只列已下载的，`all` 列出全部；`install_image` 支持 `force`；新增湿度、温度传感器和 `battery_status`。
- 模拟器许可协议：启动、创建、下载镜像时如果协议还没同意，会自动同意并在结果中注明（`auto_accept_license=false` 可关闭）；拒绝启动时立即返回原因，不再等待超时；模拟器进程不再随 MCP 服务退出而关闭。
- UI：`screenshot` 新增 `display`、`save_path`；`tree` 新增 `all_windows`、`node`（单个组件子树）；`record_stop` 新增 `save_path`；文本输入改为 base64 传输，空格、引号、`$` 等特殊字符都能原样输入。
- Skill：`export`/`install`/`uninstall`/`init` 新增 `path`（任意目录）；命令行 `serve-lsp` 新增 `--auto-detect`。

其他：
- 安装失败 9568297（设备 API 低于应用要求）给出明确提示。
- tools/list 中重复的选择器定义只输出一次，工具描述总大小控制在 36 KB 以内。`npm run bench` 增加性能预算检查（握手 < 150 ms、空闲内存 ≤ 70 MB、工具描述 ≤ 36 KB、空闲 CPU 不增长）。
- 经评估不做 spec 规格开发流程（宿主自带 Plan 模式已经覆盖），同时删除 `implement-feature` Prompt。

**English**

Alignment rebuilt: the previous check relied on a hand-written mapping and missed things. A script now **extracts every capability item from upstream source automatically** (tools, parameters, enum values, commands, options, choices, deveco-cli's bundled MCP tools, skills): 467 items. Each needs an explicit decision: full (with a target that the script verifies against the server's live JSON Schemas), host-provided, or not needed (with a reason). Undecided or unverifiable items, stale decisions and new upstream commits all fail CI, and GitHub re-checks weekly.

Gaps closed from the list:
- Code navigation: `code lsp` adds `call_hierarchy` (`direction` callers/callees; C++ supports callers only) and `declaration`; `lsp_restart` can restart only ArkTS or C++.
- Code checks: `lint` adds `config_path`, `incremental` (uncommitted files only) and `output_path`; `api_scan` adds `modules` and `output_path`.
- Logs: `device log` adds `from`/`to` relative windows (pre-filtered on the device by minute, so busy phones still return logs from half an hour ago) and `follow` with a cursor that streams new lines across calls without a background process.
- Run: `run build_run` adds `skip_build` and `uninstall_first`; `hot_reload` adds `files` (explicit changed files), `restart` (relaunch after patching) and `stop_daemon`.
- Emulator: adds `remove_image` and read-only `license_view`; `create` adds `screen_profile`, `screen`, `hot_boot`, `instance_path`, `image_root` and `force`; `start`/`stop` take several names; `images` lists downloaded images by default and every image with `all`; `install_image` supports `force`; adds humidity and temperature sensors and `battery_status`.
- Emulator license: start, create and image download accept the agreements automatically when needed and say so in the result (`auto_accept_license=false` opts out). A refused start now reports the reason at once instead of timing out, and emulators no longer exit when the MCP server does.
- UI: `screenshot` adds `display` and `save_path`; `tree` adds `all_windows` and `node` (one component subtree); `record_stop` adds `save_path`. Text input is now sent base64-encoded, so spaces, quotes, `$` and other special characters arrive exactly as typed.
- Skills: `export`/`install`/`uninstall`/`init` add `path` (any directory); the `serve-lsp` CLI command adds `--auto-detect`.

Also:
- Install error 9568297 (device API lower than the app requires) now comes with a clear hint.
- The selector schema is emitted once in tools/list, keeping all tool descriptions within 36 KB. `npm run bench` now enforces performance budgets (handshake < 150 ms, idle RSS ≤ 70 MB, tool descriptions ≤ 36 KB, no idle CPU growth).
- The spec-driven workflow was evaluated and dropped (the host's own plan mode covers it), and the `implement-feature` prompt was removed.

## v1.0.2 (2026-09-29)

**中文**
- 内置 Skill 换成上游 DevEco Code 自带的两个（MIT 许可，保留署名），再加一个本服务的工作流 Skill：
  - `hmos-arkui-develop-skill`：ArkTS/ArkUI 高频致命错误清单，以及组件 API 速查（`quick-apis`）和约束规则（`quick-rules`），共 35 个参考文件。
  - `hmos-runtime-fix-skill`：崩溃排查流程和 9 类崩溃模式库；把原来的 `devecocli` 和私有脚本调用改成本服务的 `diagnose`、`device log`、`run`、`ui`。
  - `deveco-mcp-workflow`：各种场景下该用哪个 deveco 工具。
- 删除 v0.4 遗留的 6 个 Skill：它们引用的旧工具名在 v1 里已不存在。不提供上游的 `customize-deveco`（配置 DevEco Code 自身）和 `deveco-cli`（命令行用法）两个 Skill。
- `diagnose` 的崩溃模式匹配改为直接读取 `hmos-runtime-fix-skill/references`，Skill 文档和匹配规则只维护一份。
- 项目级导出改写到 `<project>/.agents/skills`，这是 Codex、Claude Code、Cursor、Qoder、OpenCode、DevEco Code 共同读取的目录。
- `skills read` 支持多级参考文件路径（如 `quick-apis/01-layout.md`），并拒绝越出 Skill 目录的路径。
- 服务版本号改为从 `package.json` 读取。
- 知识包重新生成：`skills` 目录收录 38 篇文档（包含 ArkUI 速查）。

**English**
- Built-in skills are now the two shipped with upstream DevEco Code (MIT, attribution kept) plus a workflow skill for this server:
  - `hmos-arkui-develop-skill`: a list of high-frequency fatal ArkTS/ArkUI mistakes, plus component API cards (`quick-apis`) and constraint rules (`quick-rules`), 35 reference files in total.
  - `hmos-runtime-fix-skill`: the crash-fix flow and a 9-category crash pattern library. Calls to `devecocli` and the private scripts are replaced with this server's `diagnose`, `device log`, `run` and `ui`.
  - `deveco-mcp-workflow`: which deveco tool to use for each task.
- Removed the 6 skills left over from v0.4, which referenced tool names that no longer exist in v1. Upstream's `customize-deveco` (configuring DevEco Code itself) and `deveco-cli` (CLI usage) skills are not included.
- `diagnose` now matches crash patterns directly from `hmos-runtime-fix-skill/references`, so the skill docs and the matcher share one source.
- Project-scope export now writes `<project>/.agents/skills`, the directory shared by Codex, Claude Code, Cursor, Qoder, OpenCode and DevEco Code.
- `skills read` accepts nested reference paths (e.g. `quick-apis/01-layout.md`) and rejects paths that escape the skill directory.
- The server version is now read from `package.json`.
- Rebuilt the knowledge pack: the `skills` catalog now holds 38 documents, including the ArkUI quick reference.

## v1.0.1 (2026-09-29)

**中文**
- 取消“可选组”：`sign`、`emulator`、`hot_reload` 默认可用，15 个工具全部对宿主 AI 可见，不再需要 `DEVECO_TOOL_GROUPS`（该变量已移除）。
- 启动时间和内存不变：这些工具的代码只在第一次调用时才加载；工具描述约增加 5 KB。

**English**
- Removed optional tool groups: `sign`, `emulator` and `hot_reload` are always enabled, so all 15 tools are visible to the host AI. `DEVECO_TOOL_GROUPS` is no longer needed and has been removed.
- No startup or memory cost: their code still loads lazily on first call; the tool list grows by about 5 KB.

## v1.0.0 (2026-09-29)

**中文** | [English](#english)

v1.0 是一次从零开始的重写，目标是**更轻、更快、和上游对齐更全**。这是不兼容升级，旧版 v0.x 的工具名和参数不再保留。

#### 亮点

- **轻量原生架构**：内置最小化的 MCP stdio 传输，去掉了 `@modelcontextprotocol/sdk` 和 LangGraph；运行时依赖只剩 3 个（json5、yauzl、zod）。
- **可靠的任务执行**：构建、部署等有副作用的操作都作为任务运行。执行前先记录意图、完成后记录回执，服务中断后不会盲目重做；任务数据存在 `node:sqlite`（WAL 模式）里。
- **可单独更新的知识包**：每个 `.tgz` 包含 FTS5 索引、中文分词词表和文档，下载时校验 sha512，原子切换，支持回滚；也可以直接用上游最新的知识库生成。
- **12 个核心工具加 3 个可选组**：`doctor`、`project`、`run`、`job`、`code`、`device`、`ui`、`ui_flow`、`diagnose`、`knowledge`、`skills`、`auth`；可选组：`sign`、`emulator`、`hot_reload`。

#### 和上游对齐（deveco-code / deveco-cli）

每次 CI 都会读取服务实际的工具 JSON Schema 做参数级比对。

- **UI 测试会话**（宿主驱动）：`test_start` → `test_step` → `review` → `test_finish` → `test_log` / `test_export`。每一步自动记录操作前后截图、控件摘要和应用日志片段。视觉判断由宿主 AI 完成；控件断言失败时，视觉判断不能改判为通过。
- **启动冒烟判定**：`build_run` 返回 `PASS` / `FAIL_CRASH` / `FAIL_BLANK`，其中 `FAIL_BLANK` 表示启动后白屏或黑屏。
- `device sqlite`：查询设备上的数据库，返回 JSON；默认只读，也可以按 bundle 直接访问调试包的 RDB 数据库。
- `ui windows`：列出窗口；`tree` / `observe` 支持按窗口和深度过滤。录屏新增 `record_status` / `discard` / `external`，录制状态持久化保存。
- `project build task=compileNative`：编译后合并 `compile_commands.json`，供 clangd 使用。
- `code api_versions`；`doctor` 新增 SDK 与设备的兼容性检查。
- `sign auto` 会从 `module.json5` 自动推导 ACL 权限；登录支持 `region` cn / global。
- 命令行：`init --host <宿主>` 一步完成 MCP 配置和 Skill 导出，支持 8 种宿主，重复执行不会重复写入；`serve-lsp [--cpp]` 把 ArkTS 或 C++ 语言服务透传给编辑器。

#### 从 v0.4 保留的功能

- 鼠标操作（点击、双击、长按、移动、滚轮、拖拽）和组合键（最多 3 个键）。
- `ui act verify_change`：比较操作前后的界面，判断操作是否生效。
- `diagnose crash since_minutes`：按时间窗口补采崩溃日志；量产手机上也能读取故障日志。
- `sign` 可选组逐项操作：`keypair`、`csr`、`certificate_create`、`profile_create`、`profile_delete`。

#### 升级说明

- **不兼容升级**：工具名、参数和状态目录都变了。v0.x 的登录凭据可以用 `auth action=import` 迁移。
- 需要 Node 22.18 及以上，以及 DevEco Studio 或 Command Line Tools。
- 安装：`npm ci && npm run build`，然后执行 `node dist/cli.js init --host cursor`，或者参考 README 手动配置。

---

<a id="english"></a>

### English

v1.0 is a **from-scratch rewrite** focused on a smaller footprint, faster startup, and more complete upstream parity. It is a **breaking release**: v0.x tool names and parameters are not kept.

#### Highlights

- **Lean native architecture**: the built-in minimal MCP stdio transport replaces `@modelcontextprotocol/sdk` and LangGraph. Only 3 runtime dependencies remain (json5, yauzl, zod).
- **Durable jobs**: builds, deploys and other side effects run as jobs that record intent before running and a receipt after, so an interrupted server never blindly repeats work. Job state is stored in `node:sqlite` (WAL).
- **Independently updatable knowledge packs**: each `.tgz` holds an FTS5 index, a Chinese segmentation vocabulary and the docs. Downloads are sha512-verified, switched atomically and can be rolled back; a pack can also be built from the latest upstream knowledge base.
- **12 core tools plus 3 optional groups**: `doctor`, `project`, `run`, `job`, `code`, `device`, `ui`, `ui_flow`, `diagnose`, `knowledge`, `skills`, `auth`; optional groups: `sign`, `emulator`, `hot_reload`.

#### Upstream parity (deveco-code / deveco-cli)

CI compares the server's live tool JSON Schemas parameter by parameter.

- **UI test sessions** (host-driven): `test_start` → `test_step` → `review` → `test_finish` → `test_log` / `test_export`. Every step records before/after screenshots, an element summary and a window of the app's logs. The host AI makes the visual judgement; it can never overturn a failed control assertion.
- **Launch smoke verdict**: `build_run` returns `PASS` / `FAIL_CRASH` / `FAIL_BLANK`, where `FAIL_BLANK` means the screen is blank (white or black) after launch.
- `device sqlite`: queries on-device databases and returns JSON rows. It is read-only by default, and a debuggable app's RDB store can be reached by bundle.
- `ui windows` lists windows; `tree` / `observe` can filter by window and depth. Screen recording adds `record_status`, `discard` and `external`, and the recording state survives server restarts.
- `project build task=compileNative` merges `compile_commands.json` for clangd.
- `code api_versions`; `doctor` now checks SDK and device compatibility.
- `sign auto` derives ACL permissions from `module.json5`; login supports `region` cn / global.
- CLI: `init --host <host>` sets up the MCP config and exports skills in one step for 8 hosts, and re-running it never duplicates entries. `serve-lsp [--cpp]` passes the ArkTS or C++ language server through to editors.

#### Kept from v0.4

- Mouse actions (click, double click, long press, move, wheel, drag) and key chords of up to 3 keys.
- `ui act verify_change`: compares the screen before and after an action to show whether it took effect.
- `diagnose crash since_minutes`: collects crash logs from a time window, including fault logs on production phones.
- Itemized actions in the `sign` group: `keypair`, `csr`, `certificate_create`, `profile_create`, `profile_delete`.

#### Upgrading

- **Breaking**: tool names, parameters and the state directory have changed. Import v0.x credentials with `auth action=import`.
- Requires Node 22.18 or later, plus DevEco Studio or the Command Line Tools.
- Install with `npm ci && npm run build`, then run `node dist/cli.js init --host cursor`, or configure the host by hand as described in the README.
