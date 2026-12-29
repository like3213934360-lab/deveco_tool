# 工程验收与证据

`project action=verify` 和 `deveco-mcp verify` 默认在本地检查可信工程。`status:"succeeded"` 表示任务执行完毕，验收结论看 `result.verdict`。CLI 仅在 `passed` 时返回 0。MCP 调用可传 `wait:0`，再用 `job wait` 等到终态。

## 默认本地检查

```sh
deveco-mcp verify --project /absolute/project
deveco-mcp verify --project /absolute/project --changed-only --base HEAD
```

不传 `plan` 时会先做源码诊断，再用 SDK Previewer 预览所选产品中 `entry` 和 `feature` 模块的已注册页面。工程的构建脚本和页面代码会在电脑上执行。需要可读的工程内模块和已就绪的生产依赖，缺依赖时报 `DEPENDENCIES_MISSING`，不会自动安装。此模式无需手机，仅按 Git 变更选页时需要 Git。

- **范围**　默认 `scope:"local"`。MCP 可传 `{"action":"verify","project":"/absolute/project","files":["entry/src/main/ets/pages/Index.ets"]}`。也可用 `changed_only:true, base:"HEAD"`，等同于第二条 CLI 命令，包含相对基准的工作区变更和未被忽略的未跟踪文件。两种筛选互斥，返回 `local-changes`，检查直接改动及静态导入链关联的注册页面。空变更、已删除或重定向的文件不能据此通过。显式 `files` 最多 200 个路径，变更诊断最多 200 个源码文件，其中原生文件最多 20 个。
- **分批**　每个模块选择声明中首个支持的设备类型，每批最多 12 页并共用一次编译。诊断与预览批次合计最多 100 项，超限须缩小范围。排队期间选页结果变化或各批次预览输入指纹不一致会报错。检查失败或受阻后停止，后续项标为 `not_run`。
- **覆盖**　`coverage.registered` 是注册页数，`planned` 是本次选中页数，`measured` 是已取得预览结果的页数，`remaining` 是计划内剩余页数。`unmeasured` 列出无法确认的范围。无匹配页、未能关联的变更或未完成的批次均不能通过。结论仅覆盖已选页面和已测规则，动态路由、未解析依赖、业务行为和其他设备仍需单独检查。

## 自定义计划

传 `plan` 指定 JSON 文件，可选择设备检查、测试、基线或授权命令，也可指定 `module@target` 消除目标歧义。入口参数 `files` 仅用于默认本地模式。计划至少包含一个必选检查，必选项的 `failed`、`blocked`、`inconclusive`、`not_run` 或 `recorded` 均不能合成 `passed`。可选项的失败也会保留。

```json
{
  "schema": 1,
  "checks": [
    {"id":"lint","type":"lint"},
    {"id":"api","type":"api_scan","required":false},
    {"id":"pages","type":"preview","affects":["entry/src/main/ets/pages"],"options":{"page":"pages/Index","variants":[{"id":"light"},{"id":"dark","theme":"dark"}]}},
    {"id":"build","type":"build","options":{"clean":true},"affects":["*"]},
    {"id":"local","type":"test","options":{"kind":"local","scope":["Acceptance#addition"],"expected_tests":1}},
    {"id":"deploy","type":"deploy"},
    {"id":"screen","type":"assert","options":{"visible":{"key":"HelloWorld"}}},
    {"id":"crash","type":"crash","options":{"since_minutes":5}}
  ]
}
```

```sh
deveco-mcp verify --project /absolute/project --plan verify.json --target SERIAL --out /absolute/new-evidence
```

两种模式都可省略 `output`（CLI `--out`），用 `job read` 读取 `report_artifact` 和临时截图。结果超长时仍返回 `verdict`、`scope` 和 `report_artifact`，用 `result_artifact` 读取完整结果。需要永久证据时，指定全新的绝对目录，位于工程源码外或 `.arkpilot/` 下，并在 `DEVECO_STATE_DIR` 外。导出的 JSON、JUnit、离线 HTML、原始制品和 SHA-256 清单不参与短期回收。请妥善保管其中的工程路径、设备标识、截图和应用日志。

计划支持 build、preview、deploy、test、flow、assert、visual、layout、perf、profile、crash、diagnostics、lint、api_scan、launch、command、entries、form、appanalyzer、deeplink。`options` 使用对应动作的参数，工程、产品和设备由计划入口统一指定。准备动作执行前会校验检查参数。`source-integrity` 覆盖未提交和未跟踪的源码。

`profile` 在所选设备上停止并重新启动应用，采集冷启动数据。用 `max.cold_start_ms` 指定毫秒上限，或用 `baseline` 比较启动耗时。单独分析已有 trace 时，用 `device action=profile local=<绝对路径>`。

`lint` 调用 Code Linter 并保留原始诊断，可用 `max.warnings` 约束警告数。`api_scan` 使用 SDK 的兼容性扫描器，`from` 和 `to` 可从 `code action=api_versions` 选择，原始 CSV 随报告导出。用 `required:false` 让扫描结果只作为参考。两个检查均收集只读证据。计划完成 `deploy` 后，后续设备取证会核对该次安装的身份。发现重新安装或无法核对时，该项证据不能通过。

## 测试、变更范围与基线

- `project test kind=local|instrument`：模块、suite 或 suite#method、coverage、expected_tests、timeout_ms。timeout_ms 是后台任务期限（默认 10 分钟，最长 30 分钟），独立于单次调用的 wait；长任务通过 job wait 继续等待。启用 coverage 时串行执行构建，避免多个插桩阶段同时改写覆盖率文件；不会自动清缓存或修补 SDK 产物，SDK 报告生成错误返回 SDK_COVERAGE_FAILED。SDK 原始逐用例结果与汇总交叉核对；退出 0、BUILD SUCCESSFUL 不代表用例通过。零用例、Ignore、数量/范围不符、缺失/旧报告不能通过。当前 SDK 只支持 default product；Local Test 在 macOS/Windows，Linux 明确不可用。
- Instrument Test 会卸载应用并清数据，必须 `allow_data_reset:true`。多设备并存时必须传 `target`；单设备可自动解析。MCP 将 SDK 子进程的 HDC 通道绑定到解析后的目标，不断开其他设备、不改 SDK 或全局环境。目标不可用、握手不兼容或 SDK 请求全局设备操作时失败，不切换目标。使用专用调试应用；原始测试与覆盖率报告仍须完整、新鲜且核算一致。
- 自定义计划的 `--changed-only --base <ref>` 按每项 affects 的相对文件/目录前缀选检查，`*` 覆盖全工程。先筛选再申请设备。仅选中本地检查时无需手机。排队期间计划或变更路径发生变化会阻止执行。未覆盖变更阻塞，结果 scope 为 changed-only。共享配置/依赖应映射到必选的全量检查；没有映射不会被跳过。直接覆盖成立后，静态导入关系还可以追加 `affects` 匹配导入方的本地 `preview` 检查。它不会代替必选检查，也不保证发现动态依赖。
- `preview` 使用普通 `project preview` 的页面或组件参数，沿用计划产品，无需手机。不能传 `session`、`session_id` 或 `images`。`layout.geometry_count` 统计全部实测几何违规，有违规即判 `failed`，与每帧最多 8 条的示例上限无关。无法测量或只有待复核异常时为 `inconclusive`。通过只覆盖已测量的几何规则。可设置 `max.build_count`、`max.build_ms`、`max.preview_ms`。报告的 `previews[].locations` 按源码位置和规则归并不同场景的发现，`screenshots` 列出可供 `job read` 批量读取的截图 ID。对照同尺寸的两帧可传 `artifact_ids:["前图ID","后图ID"]` 和 `images:"changes"`，差异提示仅供复核。
- 每项可设 baseline、tolerance_percent、max、repeats。数值取重复样本中位数；原样本完整保留。build 提供 build_ms、warnings、package_bytes；diagnostics 比较完整诊断集合；perf 提供 p95_ms、jank_rate、fps；launch 提供 launch_check_ms；command 可返回数值 metrics（默认越低越好）。max 是上界，不适合最低 FPS，应使用 higher 方向的 FPS 基线。
- `--baseline-mode record` 显式写 `.arkpilot/quality-baselines/`；结果 recorded，不能冒充回归通过。compare 是默认；缺失或 SDK/设备/方法/场景不匹配的基线阻塞。质量基线记录和比较没有自动容差重试；review 后由项目设容差。构建请显式 clean；性能和 launch 建议 repeats≥3，并固定工程、设备、电源、UI 起点及温控条件。
- perf 与 launch 若既未指定 baseline，也没有任何 max 阈值，返回 inconclusive；测得数值本身不是质量通过条件。
- launch_check_ms 是 force-stop 后启动及约 3 秒存活/崩溃/空白屏检查的端到端耗时，**不是**系统首帧时间。perf 在手势期间独立限频读取帧缓冲，结束后停止采样；原始证据包含各命令的起止时间及 sampling 窗口。相邻有效窗口必须有重叠；不重叠、采样失败、帧时间戳全零或 >200ms 的未归因间隔均不能判通过，长间隔保留为 excluded_intervals。动作带 selector 时只在唯一匹配区域内滚动，并记录该子树的前后变化及操作窗口；目标未动或丢失时返回 inconclusive。整个窗口的变化也不等于业务更新。原始 hitrace 不提供未经证实的 ArkTS 栈映射。
- visual 通过 name 引用图像基线；verify 禁止默认创建。sidecar 校验设备、OS/API、工程 SDK、比较方法、context 和图片哈希，旧无元数据基线须重新录制。通过 options.context 声明主题/语言/字体/业务场景；MCP 不会猜测这些设置。完整截图基线与采样进入证据包。
- visual 也可使用 `options.reference_image` 指向本地设计 PNG 的绝对路径。参考图和设备截图需使用相同宽高比。结果保留原图摘要、参考图、采样和存在差异时的标注图；灰度分块比较用于检查布局差异。视觉语义由审查者结合 `ui review` 判断。
- layout 在 verify 内默认 48vp、tiny_target 作为失败项；节点数标为 checked_unit=nodes。无法取得真实 density 时为 inconclusive。独立 `ui layout` 保留原先 advisory tiny-target 默认，可显式 strict_targets/min_target_vp。
- `appanalyzer` 检查使用 Command Line Tools 26.0.1 或更高版本提供的 AppAnalyzer。可用 `appanalyzer_clt` 指定独立的 CLT 根目录，也可在 macOS 将它安装到 `~/Library/Huawei/CommandLineTools`。Windows 需要完整的 CLT，包含 `bin/appanalyzer.bat`、`appanalyzer/lib` 和可用的 JRE。工程构建继续使用所选的 Studio 或 CLT。`options.mode` 接受 `ux`、`power` 或 `auto`。自动遍历需指定 `scope` 为 `ux`、`power` 或 `both`，可传 `minutes`（5–240）。UX 可传 `scenes` 选择 `S14` 截断、`S15` 大图大字、`S16` 留白、`S17` 避让区遮挡和 `S18` 基础。选择基础场景时可传 `packages` 指定工程内待检 HAP。首次使用需在 CLT 中执行 `appanalyzer init`，检测前用 `doctor` 查看依赖并将应用放到设备前台。功耗需要真机和支持该检查的 AppAnalyzer。需要源码位置时先用 `debug_line=true` 构建并部署。报告需来自本次执行且包含所请求类别，报告中的规则命中项会使检查失败。 [AppAnalyzer 命令行参考](https://developer.huawei.com/consumer/cn/doc/HarmonyOS-Guides/ide-commandline-appanalyzer/)
- `doctor` 可发现 DevEco Testing 的 `DevEcoTestingConsole` 和随附 Java。非默认安装可通过 `DEVECO_TESTING_HOME` 指定安装根目录或启动器。CLI 连接本地 DevEco Testing 客户端，运行测试前需在客户端登录。 [DevEco Testing 命令行参考](https://developer.huawei.com/consumer/cn/doc/doccenter-testing/command-testing/)
- 装有独立 DevEcoTestingCli 时，`project action=testing operation=services` 返回客户端服务目录和版本。`operation=install` 或 `update` 使用目录中的 `service` 键（如 `MemLeakTest`），接受 `request_key` 和 `wait`。启动器的 capabilities.json 需声明 list 和相应维护命令。MCP 对照操作前后版本，任务不需要设备或测试计划。
- macOS 的 `project action=testing` 支持 `operation=services` 查看文档服务种类及磁盘上的服务清单。`operation=start` 需要 `target` 和官方任务 JSON 的绝对路径 `plan`，其中 `taskParams.sn` 只可包含该目标；任务会执行该计划的安装、卸载或遍历选项。缺失的服务由客户端按需下载，只有传 `update_service=true` 才请求更新已有服务。返回 MCP 的 job ID，可用 `job wait/status/cancel`；厂商分配的 UUID 在任务事件中。用 `operation=status/stop/report` 和 `task_id` 查询厂商状态、停止任务或读取报告。测试结论仅指该任务检测项，已停止的报告为 `inconclusive`。
- `ui action=visual` 离线传入两张 PNG 时，可传 `score_script` 指向用户管理的 [DevEco Code HTML 评分脚本](https://gitcode.com/openharmony-sig/deveco-code/blob/d93b90ebeac05d35a3bf607ae692d5f5c28c1a60/packages/opencode/resources/skills/hmos-design-to-arkts/references/capabilities/hmos-d2a-ui-reconstruction-score/scripts/ui_score.py) 或 [DevEco CLI 评分脚本](https://gitcode.com/openharmony-sig/deveco-cli/blob/d891cf001507713653a068828035723e55d02e27/packages/design2arkts-engine/resources/skill/references/capabilities/hmos-d2a-ui-reconstruction-score/scripts/ui_score.py)。需要 PATH 中的 Python 和 Pillow；只运行与仓库固定摘要匹配的脚本，返回颜色、结构和边缘的单轮评分。HTML 设计首屏使用 DevEco Code 脚本和浏览器首帧原图。可传同主题导出的 `score_layout`，按该帧像素密度换算实测系统区，并核对首帧哈希与上游允许的范围。通用截图基线仍支持灰度分块差异。
- `deeplink` 检查接收调用方审过的临时路由改动。先对同一工程和目标运行 `run build_run`，传 `run_mode=full` 和 `debug_line=true`，将其 `job_id` 填入 `options.baseline_job`。`options.edits` 为 `{file,before_sha256,content}` 数组，可替换现有 `.ets`、模块清单或页面配置。`options.cases` 为 `{uri,visible}` 或 `{uri,hidden}` 数组，可指定 `timeout_ms`。URI 由系统按当前包名解析，断言限制在该应用的布局内。
- 临时路由执行前校验当前安装与基线任务、安装模块集合及本地安装包摘要。执行完会恢复源码和生成的 HAP/HSP，并用原包覆盖安装，无需卸载或重建原包。源码发生并发编辑或设备安装无法归属时返回恢复冲突，并保留恢复目录供检查。`deeplink` 检查只运行计划给定的路由和断言，自然语言计划及截图语义由宿主通过 `ui test_*` 和 `review` 处理。
- crash 必须给 since_minutes；严格读取目录或 Faultlogger 的有效清单并验证设备时钟，读取失败不能被解释为“没有崩溃”。

## 离线内存分析

`device action=memory` 在电脑上分析已有采集文件。可用 `profiler_clt` 指向带 `tool/memanalyzer` 组件的官方 Command Line Tools 根目录，也可用 `DEVECO_MEM_ANALYZER_HOME` 指向解压后的原生分析器目录，其中需包含程序和配套资源。用 `doctor` 查看组件是否可用。

| `memory.kind` | `inputs` 接收的文件 | 分析选项 |
| --- | --- | --- |
| `trace` | 内存采集的 htrace | 用 `category` 选 nativeheap、mmap、dma、ashmem、fd 或 thread，用 `scope` 选应用或系统范围。支持 `so_dir`、`leaklist` 和 `parse_only`。 |
| `tshandle` | 含 htrace 的句柄采集 ZIP | 支持 `so_dir`、`sourcemap`、`namecache` 和 `parse_only`。原生分析器的诊断会说明缺失的关联信息。 |
| `jsleak` | 一份 HeapSnapshot 或 rawheap | 用 `mode` 选 all、property-tag 或 top-chain。支持 `sourcemap` 和 `namecache`。单快照可传 `leaklist`，双快照用 `baseline` 指定较早的一份。 |

例如，比较两次 JS 堆快照时，向 `device` 传入以下参数。

```json
{"action":"memory","memory":{"kind":"jsleak","inputs":["/captures/after.rawheap"],"baseline":"/captures/before.rawheap"},"wait":0}
```

用返回的 `job_id` 调用 `job action=wait` 等待完成，也可用 `job action=cancel` 取消。默认报告为 HTML，单份分析可选 `format=json`，`parse_only=true` 输出 JSON，双快照比较输出 HTML。用 `top_n` 控制排名数量。每份报告用 `job action=read artifact_id=<report_artifact>` 分页读取。如需长期保存，可将结果中的 `report_file` 复制到自己的目录。

## 场景、入口和归因

`device databases` 发现调试应用 user100 的实际 RDB 路径。`device fixture operation=prepare` 在指定现存数据库新建唯一测试表，接收 rows（字符串键值对象）；inspect 验证所有 id/value，cleanup 在写事务内复核所有行后只删除这张表。原表不改；夹具被其他写入者改变则拒绝清理，保留所有权回执。进程中断的 intent 不会盲目重放。

`device scenario` 支持 background、grant/revoke（需 bundle/permission；仅调试包）及 clear_data（需 allow_data_reset）。后台与权限命令回执不声称业务已经响应；用 ui assert/windows 或业务断言核实。前台由 `run launch` 完成。`device trace seconds/categories` 导出官方原始 hitrace，保留无事件/失败结果。

项目可显式声明 prepare/cleanup 和 command 检查，命令为 `{file,args,cwd,timeout_ms}`，不接受 shell 字符串；cwd 限工程内真实路径。prepare 必须配 cleanup。只在 `allow_commands:true`/`--allow-commands` 时运行；这是执行项目代码的明确授权，**不是安全沙箱**。命令需要输出 JSON `{verdict:"passed|failed|blocked|inconclusive",...}`，退出 0 不足以通过。prepare 失败或取消后仍用独立限时信号清理；清理失败验收失败。HTTP mock、错误响应、feature flag、测试账号由工程测试接口实现；不注入任意应用内存或安装全局代理。

`project entries` 列出声明的 Ability、Extension、skills/URI、静态快捷方式、form 尺寸和 formConfigAbility 及来源候选行。图谱沿 Extension 的 `ohos.extension.form` 和 Ability 的 `ohos.ability.shortcuts` metadata 解析 profile，只返回引用的配置及资源变体候选。缺失引用单独报告；未引用的配置不作为入口。`module` 是构建模块名，`module_name` 是安装模块名。`exported` 未填按 SDK 默认 false 处理，私有 Ability 不生成外部启动句柄；公开 Ability 不因缺少 skills 被排除。所有句柄均未运行验证，main 不保证启动成功。Extension 不伪装成可启动 UIAbility。`run launch want={uri,action,parameters}` 支持字符串/int32/boolean；参数整体引用。卡片配置检查不代替宿主添加、刷新、交互和移除；正式夹具与桌面用例见 test/README.md。

`ui action=form` 复用系统桌面的可识别控件；不提供独立卡片渲染器，也不宣称锁屏/负一屏可用。

- `form_action=inventory` 返回实例字符串 ID、bundle、所在页、边界和可见文本；默认最多 12 页，可设 max_pages（1–30），complete=false 表示不能确认清点完整。像素边界不换算成声明尺寸。
- `catalog` 需要 project（可选 product）或 bundle，返回系统卡片中心的 form_index。预览序号不是声明标识。`exercise` 添加指定预览，按前后差集定位唯一新实例，关联显式 formId 的日志并清理。应用日志仅作为原始证据，不按专有错误码推断业务根因；声明匹配缺字段或资源变体不明确时保留候选。
- 卡片仅按 `form_index` 选择系统预览，不提供独立尺寸选择。预览边界不推导声明尺寸；日志中的尺寸字段仅作为平台报告值返回。
- `then_flow` 可运行工程定义的交互、配置页和内容断言；flow 必须 start.mode=attach、无必填变量，且至少包含一个显式 visible/hidden 断言。MCP 不内置这些业务预期。verify 的 form check 使用同一 exercise，只有新增实例、旧实例保护、清理和工程断言都有证据时该检查才能 passed；未提供 then_flow 为 inconclusive。这个判定只覆盖该工程声明的断言。
- `matrix` 接受 form_cases，每项显式给 target 或 emulator={device_type,os_version}（二选一）以及 form_index。真机/已有模拟器仅使用所选目标；一次性模拟器要求 project，并复用构建部署流程，仅使用已安装的匹配镜像，不下载或自动接受许可。按 case 查看 status/result/error；编排 job 完成不代表全部 case 通过。
- 清理只处理本次新增卡片或创建的模拟器，不删除已有实例。确认归属后，失败或取消使用独立限时信号清理一次。临时模拟器使用 SDK 默认目录、随机名称和冷启动。创建后无法确认 UUID 或路径、清理时身份变化或删除失败，停止后续实例操作并返回名称及可用的错误信息，需先核对现场。进程中断产生的不确定副作用不能强制重放。资源占用返回 RESOURCE_BUSY。

`device log` 先按查询条件过滤，再应用返回条数限制；普通、时间窗口与 follow 均有扫描上限并返回 scan。follow 游标包含同毫秒内的序号，消费未匹配行以避免重复轮询；它只覆盖仍存在于设备日志缓冲区且在扫描范围内的记录，possibly_truncated=true 时不能声称完整。

`code origin key|text|file,line` 给 literal-id/text 静态候选与 Git changed/blame 信息，明确 runtime_identity_verified=false。`knowledge search/read project/product` 保留编译、目标、最低兼容 SDK 的区别；知识包缺乏逐段 since/deprecated 元数据时报告 unknown，不按最低兼容 API 丢弃文档。精确签名仍以工程 SDK 声明为准。

## 占用、恢复与审计

跨进程工程/设备占用在默认 `~/.deveco-mcp/coordination`，独立 state_dir 不绕过它。显式 DEVECO_COORDINATION_DIR 选另一个协调域，所有共享设备的参与进程应一致。旧版本 MCP、外部 hdc/DevEco 不受此锁约束。`ui windows` 与 `ui displays` 遇到活跃设备占用最多等待 3 秒，其他冲突立即返回 RESOURCE_BUSY。`job resources` 查占用。跨进程的 `project:` 或 `device:` 可按回执原样传 `resource` 和 `wait=20000`，空闲后复核工程版本或设备前台。同进程优先等待阻塞任务。仅在原进程退出并核对副作用后使用 `job release_resource resource owner_pid`。签名补偿仍在锁内执行，嵌套验收沿用同一 owner。

`request_key` 对应任务的实际参数，`wait` 只改变本次响应等待时长。取消尚未入队的请求会阻止创建任务。已有 `job_id` 的任务通过 `job cancel` 取消。

操作审计保存在状态库的 audit_events 表，含会话、PID、工程/设备资源、job、build_id、阶段。DEVECO_CALLER 只是声明，不冒充认证身份；不记录 SQL/凭据参数。verify 只导出本次 owner 的审计快照，job 完成回执仍在任务日志中。新 UI test_step/review 使用 checklist_item（1 起），覆盖完整计划才可通过；有操作没有断言不能覆盖条目。
