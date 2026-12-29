---
name: hmos-runtime-fix-skill
description: 排查鸿蒙启动或操作后闪退、白屏、卡死、jscrash、cppcrash、appfreeze，分析故障报告、定位源码、修复后沿原路径真机复测时使用。
---

# 鸿蒙运行时故障定位

先找复现步骤、故障时间、异常消息和首个相关应用栈帧，再读对应源码。已给出线索时直接使用，避免重新部署、广搜工程或重复拉取日志。

## 根据现有证据选择入口

- 以 `diagnose action=crash` 关联故障与源码。先记下设备、应用版本、触发步骤和时间窗口，保留首次报告。按进程、时间、栈和构建身份排除历史或其他版本的故障，匹配不到时如实说明。
- 启动检查已返回 `crash.source` 时先查对应文件。`code action=query` 的 `query` 用于单个符号，`text` 用于非空单行文字。先核实 `discover` 是否支持用 `include_code=true` 返回匹配文字的源码片段。需要完整上下文时直接读对应的本地源码。白屏不一定有崩溃报告，按发生时段查页面状态、截图与应用日志。
- 已有崩溃文本或文件，用 `diagnose action=crash` 只传一种本地输入。`log` 是原文，`file` 是 UTF-8 日志绝对路径（上限 4 MB），`directory` 可按 `name` 或 `latest` 选取。可加匹配工程的绝对路径 `project` 查 ArkTS 源码，不传设备筛选字段。
- 只有真机症状时，先读取指定目标的近期记录，保留复现现场。包名取 `AppScope/app.json5` 的 `app.bundleName`。设备未知才用 `device list`，多个候选未明确时询问。示例查询最近十分钟故障，默认分析最新一条。`scan.matched` 是清单匹配数，`reported` 是实际分析数。只查最新一条无需再次扫描，多条分析用 `latest=1..5`，省略 `limit`。普通查询返回 `before_retest` 时，复测前按它取得严格基线。

  ```text
  diagnose action=crash target=<设备> bundle=<包名> project=<工程绝对路径> since_minutes=10 strict=true
  ```

- 需要核对时间线、捕获异常或白屏时，用 `device action=log` 指定 `target`、`bundle` 和时间范围，如 `from=5m`。仅有带时间戳的线程采样需要分析热点时用 `diagnose action=stack`。区分没有匹配故障与采集失败，后者报告原因，不自动改用其他来源或重跑应用。

## 逐条核对 reports

原报告用 `job read artifact_id=<report_artifact>`。先对照故障头与异常线程 `frames`，`guidance` 和 `candidates` 只作为线索。

- `jscrash` 对照 `kind`、`message`、`code` 和 `app_frames`，结合触发路径定位。引用 `source` 行号前核实 `mapping_note` 与 `stale`。编译产物的 .ts 行号需同版本 Source Map 才能映射到 .ets。
- `cppcrash` 查信号并按动态库分组。每组用 `diagnose action=symbolize`，传该库含调试信息的 ELF 绝对路径 `file`、报告中的 `build_id` 和 1–40 个镜像相对的十六进制 `pc` 偏移。Build ID 缺失或不符时停止。逐帧核对 `status`，仅 `source` 可从 `symbols` 引用文件行号，`symbol` 只确定函数，`unresolved` 表示位置未知。
- `appfreeze` 按卡死分析。类型未知或证据冲突时先取得完整报告，避免把首个应用栈帧直接定为根因。

## 按异常类型查修复依据

根据[故障模式库](references/fault-mode-library.md)核实错误名、消息与错误码，按需读对应规则。

| 线索 | 规则 |
| --- | --- |
| 初始化顺序、作用域、Provide 与 Consume | [ReferenceError](references/referenceerror_patterns.md) |
| 空对象、不可调用、循环引用、N-API | [TypeError](references/typeerror_patterns.md) |
| UI 上下文、Web 控制器、ForEach、数据库、资源和窗口 | [Error](references/error_patterns.md) |
| 接口参数不合法 | [BusinessError](references/businesserror_patterns.md) |
| JSON 解析失败 | [SyntaxError](references/syntaxerror_patterns.md) |
| 数组长度、栈溢出 | [RangeError](references/rangeerror_patterns.md) |
| 分配失败 | [OutOfMemoryError](references/outofmemoryerror_patterns.md) |
| 解码失败 | [URIError](references/urierror_patterns.md) |

规则来自 [hmos-jscrash-analysis](https://gitcode.com/HarmonyOS_Skills/harmonyos-agent-skills/tree/main/03-solutions/quality/stability/hmos-jscrash-analysis)。涉及系统 API 时用 `knowledge search` 和工程 `code lsp op=hover` 核实。修复已证实的原因，不用重试、延时或吞错掩盖问题。

## 验证修复

1. 确认改动针对已定位的触发条件。复测前取同设备、同包名的 `strict=true` 扫描基线，保留 `scan.artifact_id`，与单条故障的 `report_artifact` 分开。在允许部署的原设备用 `run action=build_run`，保留数据。重复路径先查 `ui_flow list/show`，已核对的路线用 `smart=auto then_flow=<id>`，必需变量传 `flow_variables`。持原 `job_id` 调 `job wait wait=45000`。核对实际 `path`、`selection_reason`、安装版本、启动与回放状态，部分失败勿整批重提。
2. 只复现尚未执行的触发步骤。已知路径用一次 `ui act smart=auto steps=[...]` 加目标页独有控件的 `assert`。`ui act` 的 `bundle` 放在 `steps[].selector` 和 `assert.visible` 或 `assert.hidden` 内，顶层不传。额外等待用 `op=wait` 和 `selector`，沿途审查加 `checkpoints`。白屏先用 `ui observe` 保留画面与控件，核对前台应用。断线或取图失败先看 `progress`、`failed_step` 和设备状态，已发动作只补核验。核对用户要求的结果，并按复测时段排查新增故障，区分历史记录。
3. 按 `scan.recheck` 用 `diagnose action=crash`，传原 `target,bundle,strict=true` 和基线 `artifact_id`，省略 `name,since_minutes`。旧宿主先查 `discover query=diagnose.crash`，无基线功能则人工对照同一应用、修复版本、报告身份和设备时间。核对 `scan.matched`、`reported` 和 `reports_complete`，注意延迟生成的报告。报告触发次数、结果页证据和故障检查范围。只编译、预览、没有新增报告或未复现原步骤，均不能单独证明修复。
