---
name: hmos-performance
description: 分析鸿蒙应用快滑掉帧、冷启动、CPU 热点、内存快照与分配，对比优化前后的性能证据。仅查 MCP 调用开销时用 job metrics。
---

# 鸿蒙性能验证

## 先确认要比较的指标

- 已有两次同条件的滑动诊断 `diagnostic_artifact` 或冷启动报告 `report_artifact`，直接用 `device action=compare_perf`，分别传 `before` 和 `after`。样本不一致时说明差异，不混合指标。已有启动 trace 用 `device profile local=<绝对路径>` 离线分析。
- 工具交互慢、重复截图用 `job metrics`。看分操作延迟、HDC 调用、界面树和截图采集、返回图片数。仅统计本进程最近的请求，后台任务另看 `elapsed_ms`。内容字节数不能直接当 Token 或应用性能。
- 操作已知路径用 `ui act smart=auto` 配合结果断言。投屏时用 `ui session session_op=status` 携带 `session_id` 查看 `video`，分开比较 USB 与 Wi-Fi、冷启动与复用。首帧、解码、导图和丢弃帧只说明观察链路。测应用自身帧率前用 `session_op=stop` 停掉额外投屏，保持采样条件一致。
- 需要实测才采集，先确定目标应用、设备、版本和复现动作。SDK 页面预览耗时不代表真机性能。

## 滑动与掉帧

1. 复用经 `ui_flow show` 核对的路径。用 `ui assert` 确认列表已出现，`ui displays all=true` 查屏幕尺寸和刷新率，用控件树确认可滚区域。
2. `ui perf` 传 `target`、`bundle`、`steps`、`repeat`。快滑用连续 swipe 或 fling。前后保持同一设备、内容、起点、方向、速度、距离、次数和采样条件，避开列表底部与系统手势区。
3. 确认实际滚动和帧覆盖后对比 FPS、P95 帧耗时、卡顿率和样本范围。`unattributed_gaps` 可能来自静止、卡顿或采样缺口。缺帧或滑动无效时不能判断提速，差值也不能证明根因。

## 启动与内存

- `device profiler operation=info` 查可用分析器。冷启动采集用 `device profile` 加 `target` 和 `bundle` 或 `project`，会重启应用。复测保持同入口和时长。
- 已运行的应用用 `device profile` 加 `target`、`bundle`。ArkTS 堆快照用 `capture=snapshot`，原生分配用 `capture=allocation`，仅后者可传 `seconds`（2 到 30）。文件可能含隐私，留在本机。
- 按 `next` 用 `device memory` 离线分析，缓存用 `device profiler operation=status` 查。运行中的任务用 `job wait`，完整证据用 `job read`。区分采集成功、分析成功和确认根因。
