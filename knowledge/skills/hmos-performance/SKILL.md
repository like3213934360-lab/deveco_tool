---
name: hmos-performance
description: 对比鸿蒙改动前后帧率、P95、卡顿和样本可信度，测量真机滑动、冷启动、交互 CPU、内存快照、分配或排查投屏和 MCP 耗时时使用。
---

# 鸿蒙性能验证

## 先确认要比较的指标

- 已有前后两份滑动 `diagnostic_artifact` 或两份冷启动 `report_artifact` 时，**先用 `device action=compare_perf`**，按时间顺序传 `before,after`，不传设备或新手势。旧报告缺起点时看 `EVIDENCE_MISSING` 中的单次观测，无法作同场景结论。缺少指标才 `job read` 读原报告。每份 JSON 单独传 `artifact_id`，`artifact_ids` 只适用于图片。已有启动 trace 用 `device profile local=<绝对路径>` 离线分析。
- 工具交互慢、重复截图用 `job metrics`。看分操作延迟、HDC 调用、界面树和截图采集、返回图片数。仅统计本进程最近的请求，后台任务另看 `elapsed_ms`。内容字节数不能直接当 Token 或应用性能。
- 需要看实时动画可用 `ui observe smart=frame frame_mode=latest` 只读取图，勿据此发坐标。投屏会话用 `ui session session_op=status` 携带 `session_id` 查 `video`，分开比较 USB 与 Wi-Fi、首次与复用。首帧、解码、导图和丢弃帧只说明观察链路。测应用自身帧率前用 `session_op=stop` 停掉额外投屏，保持采样条件一致。
- 需要实测才采集，先确定目标应用、设备、版本和复现动作。SDK 页面预览耗时不代表真机性能。

## 滑动与掉帧

1. 用 `ui_flow list/show` 核对后 `replay smart=auto`，或用一次 `ui act smart=auto steps=[...]` 加最终 `assert` 进入列表。列表已在前台则仅用 `ui assert`。`ui displays all=true` 查屏幕尺寸和刷新率，用控件树确认可滚区域。
2. 查 `discover query=ui.perf` 确认宿主支持起点检查。传 `target,bundle,selector,steps,repeat`，用起点独有且可见的控件作 `selector`，另核对首行与内容。快滑用 swipe 或 fling。每次采集前恢复同一起点，保持设备、内容、方向、速度、距离、次数、屏幕和采样条件一致，避开列表底部与系统手势区。
3. 核对实际运动、帧覆盖和前后起点证据，报告 FPS、P95 帧耗时、卡顿数、比例及样本量。`unattributed_gaps` 可来自静止、卡顿或采样缺口。区分整屏合成与应用帧。旧报告缺少起点证据、条件不一致或只有一对样本时，分别说明观测值和局限，不据此断定提速或持续退化。

## CPU、启动与内存

- 查连续交互的主线程热点，在同一 MCP 和设备上用已运行的 ArkTS 调试会话，把它的 `session_id` 传给同步 `ui act steps` 的 `cpu_session`。确保调试进程独占主屏前台。先核对步骤回执，采样报 `cpu_error` 时不重做已发动作。只采运行中线程可用 `code debug op=cpu_profile`。完成后关闭本次调试会话。

- `device profiler operation=info` 查可用分析器。冷启动采集用 `device profile` 加 `target` 和 `bundle` 或 `project`，会重启应用。复测保持同入口和时长。
- 已运行的应用用 `device profile` 加 `target`、`bundle`。ArkTS 堆快照用 `capture=snapshot`，原生分配用 `capture=allocation`，仅后者可传 `seconds`（2 到 30）。文件可能含隐私，留在本机。
- 按 `next` 用 `device memory` 离线分析，缓存用 `device profiler operation=status` 查。运行中的任务用原 `job_id` 调 `job wait wait=45000`，检查结果与采样范围，完整证据用 `job read`。区分采集成功、分析成功和确认根因。
