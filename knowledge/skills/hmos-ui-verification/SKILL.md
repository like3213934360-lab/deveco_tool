---
name: hmos-ui-verification
description: 在 HarmonyOS 真机或模拟器检查界面交互、查控件源码、复用回放路径、做截图审查、多屏布局和 UI 验收报告时使用。纯静态改代码或性能测量分别用 ArkUI 开发或性能技能。
---

# 界面验收

按用户的验收点拆分可自动检查的控件状态和需要看图的外观要求。调用用 action 指定操作。参数不确定时用 `discover query="ui.act"`，按返回的结构填 options。

## 找到页面并操作

- 重复进入页面时先 `ui_flow list project=<绝对路径> query=<目标文案>`，再 `ui_flow show`。核对 restart 或 attach、授权范围、输入变量和断言。匹配时 replay，或用 `run build_run then_flow=<id>` 并单独核对 flow.passed。
- 未知界面先 `ui observe`。只需控件用 `ui tree`，多个查询合并到 `ui find selectors=[...]`。要查组件位置用 `ui inspector`，几何数据为 px。需换算 vp 时，用 `ui displays options.all=true` 确认对应屏幕的 `vpr`，再用 px 除以它。缺少源码行时检查 API 和 debug_line 构建。
- 一次操作可用 `ui tree refs=true` 返回的短引用，原样传给单个 `ui act op=click ref=<引用>`。仅默认屏幕，页面变化、超时或使用后失效。遇到 UI_STALE_REF 重新观察，重新认出目标。不要猜引用、跨屏使用或存入 Flow。
- 已知路径用 `ui act steps=[...]` 和 assert，检查 after、stopped_at 和最终控件。保存可复用路径用稳定的 key 或文本选择器加 save_flow。遇到引导页或部分成功，核对实际状态后再继续，不盲目重放。

## 证据和结论

1. 用 `ui test_start` 提交 `options.plan`，按 `test_id` 逐项 `ui test_step`。断言传顶层 `visible` 或 `hidden`。多项计划在断言和审查取图时传 `options.checklist_item`，从 1 开始。
2. `ui review` 先传 `test_id` 和 `options.requirement` 取图。实际看图后再次调用，传同一 `test_id`、返回的 `review_id`、`outcome` 和 `options.reason`。结论选 `passed`、`failed` 或 `insufficient`。
3. `ui layout` 检查裁切、触摸区域和重叠，警告需看图或点按复核。单设备传 `target`。多形态模拟器传 `project` 和 `options.forms`，不传 `target`、`bundle`、`window` 或 `display`。
4. `ui test_finish` 结束，核对遗漏项。按需用 `ui test_log` 查记录，`ui test_export` 用 `options.directory` 指定离线报告和截图的绝对目录。列出缺图、缺断言和未覆盖项，区分控件、画面、业务和动画验证。
