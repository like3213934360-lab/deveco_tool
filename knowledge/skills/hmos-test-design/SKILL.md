---
name: hmos-test-design
description: 鸿蒙工程验收、验证改动影响的页面、设计交互回归与中断反例、编写或执行 Hypium 测试、审查自定义计划。只看当前屏幕用 hmos-ui-verification。
---

# 鸿蒙测试与工程验收

## 按目标选范围

- 新工程技术检查用 `project action=verify`，只传可信工程的绝对路径 `project` 即可。默认在电脑执行源码诊断并分批预览已注册页面，需要 SDK 和就绪的工程依赖，无需手机。只想看指定页面外观用 `project action=preview`。
- 仅验证改动时，已知文件传 `files=["entry/src/main/ets/pages/Index.ets"]`。按 Git 选变更则传 `changed_only=true` 与实际 `base`，如 `HEAD`。两者互斥。直接改动和静态导入链可关联注册页，动态路由和未解析依赖需另验。只列可能受影响的模块、测试和流程用 `code action=impact`。
- 需设备检查、命令或基线时，先审查自定义 `plan` 的执行范围和副作用，再交给 `verify`。只授权已审查的命令。`files` 仅限无计划模式。计划按 Git 筛选时核对 `affects` 覆盖。记录基线不算通过。
- 任务排队或运行中用原 `job_id` 调 `job action=wait wait=45000` 直到终态，核对 `status` 和 `result`。验收看 `result.verdict`，本地检查对照 `result.coverage` 的注册、计划、实测和未测范围。按需用 `job action=read` 读 `report_artifact` 或批量复核预览图。任务执行完毕不等于检查通过。

## 测试业务和平台行为

已有测试优先按模块、`scope=["Suite#method"]` 选取，有明确用例数时传 `expected_tests`。按需读取[测试执行要点](references/harmonyos-testing.md)。

- Stage 工程支持的 ArkTS 逻辑用 Hypium 和 `project action=test kind=local`。
- 真实系统 API、持久化、生命周期及原生测试按需使用 Instrument Test，交互可配合 UiTest，性能场景按适用性选择 PerfTest。只核对测试包和应用包签名用离线 `kind=instrument_check`。`kind=instrument` 会卸载应用并清数据。先核对设备、应用和清数据授权，明确允许才传 `allow_data_reset=true`。普通部署授权不足以清数据。
- 重复场景先查 `ui_flow list/show`，核对起点、步骤、副作用、变量和断言后才 `replay smart=auto`。一次性已知路径用 `ui act smart=auto steps=[...]`，中间条件用 `op=wait` 和 `selector`，末尾用独有状态的 `assert`，沿途验布局才加 `checkpoints`。只查现状用 `ui assert`。逐项报告用 `ui test_start/test_step/review/test_finish`，按 `hmos-ui-verification` 留证。
- 加入入口与标题同名、弹窗遮挡、授权不符、已提交但取图失败等反例。权限限于任务明确授权。对照独立计数或回显验证无误触、无重复提交和原值保留。输入已发或效果不明时不重发。
- 用例覆盖正常、边界、错误和状态转换。预期来自需求或独立样本。只模拟外部依赖，真实集成用实际依赖。异步操作设超时并等待可观察条件，用例独立且清理资源。
- 核对实际发现、执行、通过和跳过数量。报告运行环境、结果及未验范围。零用例、缺报告或环境受阻不能算通过。回归尽量验证修复前失败、修复后通过，不削弱断言。
