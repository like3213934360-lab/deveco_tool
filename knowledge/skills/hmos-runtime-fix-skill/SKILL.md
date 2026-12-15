---
name: hmos-runtime-fix-skill
description: 排查鸿蒙应用启动或交互后的闪退、白屏、卡死、jscrash、cppcrash，分析 HiLog、faultlog、异常栈及 ELF 符号。编译报错用 hmos-arkui-develop-skill。
---

# 鸿蒙运行时故障定位

先找复现步骤、故障时间、异常消息和首个相关应用栈帧，再读对应源码。已给出线索时直接使用，避免重新部署、广搜工程或重复拉取日志。

## 根据现有证据选择入口

- 启动检查已返回 `crash.source` 时先查对应文件。白屏不一定有崩溃报告，按发生时段查页面状态、截图与应用日志。
- 已有崩溃文本或文件，用 `diagnose action=crash` 只传一种本地输入。`log` 是原文，`file` 是 UTF-8 日志绝对路径（上限 4 MB），`directory` 可按 `name` 或 `latest` 选取。可加匹配工程的绝对路径 `project` 查 ArkTS 源码，不传设备筛选字段。
- 只有真机症状时，先读取指定目标的近期记录，保留复现现场。包名取 `AppScope/app.json5` 的 `app.bundleName`。设备未知才用 `device list`，多个候选未明确时询问。示例为查询最近十分钟故障。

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

1. 在允许部署的原设备和版本条件下用 `run action=build_run`。已有匹配路径先核对 `ui_flow show`，可在部署后接 `then_flow`，避免重复执行。任务仍运行用 `job wait`。
2. 按原触发步骤复现。已知交互用 `ui act smart=auto steps=[...]` 加最终 `assert`，需审查画面加 `checkpoints`。遇到断线或取图失败，先看 `progress` 和设备当前状态。已发送的动作只补核验，勿重发。核对用户要求的结果，并按复测时段排查新增故障，区分历史记录。
3. 报告已确认的触发条件、修复与复测范围。只编译、预览、没有新故障记录或未复现原步骤时，不能确认问题已修复。
