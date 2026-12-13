---
name: hmos-performance
description: 分析鸿蒙应用快速滑动掉帧、帧率、首帧慢、冷启动、CPU 热点、内存快照与分配，比较优化前后表现。只查 MCP 自身耗时用 job metrics，普通崩溃用 hmos-runtime-fix-skill。
---

# 鸿蒙性能验证

先确定要测的页面、包名、设备、版本和复现动作。以下写法省略 action=，按 `discover query="ui.perf"` 等给出的结构传参，专项字段可能在 `options` 中。

## 滑动与掉帧

1. 查看 `ui_flow list` 和匹配项的 `show`，确认起点和最终断言。回到目标页后用 `ui assert` 确认列表存在。用 `ui displays options.all=true` 读取屏幕尺寸和当前刷新率，用控件树确认可滚区域。
2. 用 `ui perf` 传 target、bundle、steps、repeat。用户要求快速连续滑动时，用连续 swipe 或 fling，明确起终点、speed、次数和方向。避免撞到列表底部或系统手势区。优化前后保持同设备、同一内容和滚动位置、相同手势、速度、距离和采样条件。
3. 确认实际发生滚动，检查采样覆盖和帧数据。保留两次 diagnostic_artifact，交给 `device compare_perf` 的 before/after。报告平均 FPS、帧耗时 P95、卡顿率、样本范围和差值。遇到 `unattributed_gaps` 时，说明长间隔可能来自静止、卡顿或采样缺口，不能直接计算提速。缺帧数据或滑动无效时说明无法判断。两次观测不能定位根因。

## 启动与内存

- 先用 `device profiler operation=info` 检查可用分析器。冷启动用 `device profile` 加 target 和 bundle 或 project，会重启应用。以同启动入口和采集时长复测，用两次 report_artifact 比较。已有 trace 只传 local 和适用的分析字段。
- 内存采集要求应用已运行。`device profile` 用 target、bundle 和 `capture=snapshot` 抓堆快照，或 `capture=allocation` 记录原生分配，只有后者可传 seconds（2 到 30）。原始文件可能含敏感内容，保留在本机。
- 按返回的 next 用 `device memory` 做离线分析。区分采集、分析、复现和归因。缺少分析器时保留制品并报告限制。缓存用 `device profiler operation=status` 查看。
- 返回 job_id 且任务仍在运行时用 `job wait`，完整证据用 `job read`。比较拒绝不一致样本时先找出不同条件，再决定是否重测。
