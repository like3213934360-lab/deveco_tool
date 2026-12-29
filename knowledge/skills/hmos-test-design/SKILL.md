---
name: hmos-test-design
description: 验收鸿蒙工程、仅验证改动涉及的页面、建立逐项验收清单、关联截图和布局证据、核对漏项、设计交互回归与中断反例、编写 Hypium 测试或审查自定义计划时使用。
---

# 鸿蒙测试与工程验收

## 按目标选范围

- 新工程技术检查用 `project action=verify`，只传可信工程的绝对路径 `project` 即可。默认在电脑执行源码诊断并分批预览已注册页面，需要 SDK 和就绪的工程依赖，无需手机。只想看指定页面外观用 `project action=preview`。
- 仅验证改动时，已知文件传 `files=["entry/src/main/ets/pages/Index.ets"]`。按 Git 选变更则传 `changed_only=true` 与实际 `base`，如 `HEAD`。两者互斥。直接改动和静态导入链可关联注册页，动态路由和未解析依赖需另验。只列可能受影响的模块、测试和流程用 `code action=impact`。
- 需设备检查、命令或基线时，先审查自定义 `plan` 的执行范围和副作用，再交给 `verify`。只授权已审查的命令。`files` 仅限无计划模式。计划按 Git 筛选时核对 `affects` 覆盖。记录基线不算通过。
- 任务排队或运行中用原 `job_id` 调 `job action=wait wait=45000` 直到终态，核对 `status` 和 `result`。验收看 `result.verdict`，本地检查对照 `result.coverage` 的注册、计划、实测和未测范围。报告用 `job action=read` 读 `report_artifact`。预览图按 `previews[].read` 取原图或总览，省略 `job_id` 或用同条预览的子任务编号，不能用验收父任务编号。任务执行完毕不等于检查通过。

## 需要逐项验收时

1. 操作前用 `ui test_start` 绑定目标应用。把可以独立失败的要求分行编号，每项写明预期和证据来源。先核对宿主 `discover query=ui.act`、`ui.test_finish` 是否支持清单绑定和预检。

```json
{"action":"test_start","target":"<device>","bundle":"com.example.app","plan":"1. 打开主题页后能看到主题选择器\n2. 主题标题和图标对齐"}
```

2. 操作前先从源码或控件树核对目标标识。ArkUI `.id()` 对应 `key`，屏幕上实际显示的文字才用 `text`。首次断言失败会保留在正式结案结果里。已知路径用一次 `ui act smart=auto` 的 `steps+assert`，已存路线用已核对终点的 `ui_flow replay smart=auto`。附上本次 `test_id` 和从 1 开始的 `checklist_item`，核对 `test_step` 与 `test_frames`。只读断言用 `ui test_step`，需要原图加 `capture=true`。旧宿主缺少绑定能力时，用明确的单步检查，不能声称连续操作已关联。
3. 逐页布局用动作下标从 0 起的 `checkpoints` 和 `screenshots=all`。复查某张图时，用 `test_frames[].test_step` 作为 `ui layout` 或 `ui review` 的 `step`，同时传 `test_id,checklist_item`。审图另传 `requirement`，见到原图才用返回的整数 `review_id`、`test_id`、`outcome` 和具体 `reason` 记录结论。证据不足用 `insufficient`。业务规则由调用方明确提供。
4. `ui test_finish test_id=… preview=true` 预览 `projected_status`、`checklist_coverage.missing` 与 `pending_reviews`。补验缺项，不重做已发送的动作。省略 `preview` 正式结案，按最终状态区分技术检查、看图判断和未确认项。不能用视觉通过覆盖断言失败。只要当前页面状态时，无需建清单。


## 测试业务和平台行为

已有测试优先按模块、`scope=["Suite#method"]` 选取，有明确用例数时传 `expected_tests`。按需读取[测试执行要点](references/harmonyos-testing.md)。

- Stage 工程支持的 ArkTS 逻辑用 Hypium 和 `project action=test kind=local`。
- 真实系统 API、持久化、生命周期及原生测试按需使用 Instrument Test，交互可配合 UiTest，性能场景按适用性选择 PerfTest。只核对测试包和应用包签名用离线 `kind=instrument_check`。`kind=instrument` 会卸载应用并清数据。先核对设备、应用和清数据授权，明确允许才传 `allow_data_reset=true`。普通部署授权不足以清数据。
- 反复进入页面时按 `hmos-ui-verification` 先查工程路线。核对起点、步骤、权限、变量和终点，已到目标就地取证。需要独立复测的导航可在授权范围内学习，学习与清单绑定分开使用。
- 加入入口与标题同名、弹窗遮挡、授权不符、已提交但取图失败等反例。权限限于任务明确授权。对照独立计数或回显验证无误触、无重复提交和原值保留。输入已发或效果不明时不重发。
- 用例覆盖正常、边界、错误和状态转换。预期来自需求或独立样本。只模拟外部依赖，真实集成用实际依赖。异步操作设超时并等待可观察条件，用例独立且清理资源。
- 核对实际发现、执行、通过和跳过数量。报告运行环境、结果及未验范围。零用例、缺报告或环境受阻不能算通过。回归尽量验证修复前失败、修复后通过，不削弱断言。
