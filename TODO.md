# 当前待办

只保留未完成事项；完成后移除。功能范围遵循 [协作规范](AGENTS.md#功能定位与判断边界)，测试入口见 [测试指南](test/README.md)。

## 历史缺陷与等价重构

- [ ] 按缺陷行为核对 v1 重写前后的修复与发布合并提交。优先补知识包切换和清理的并发次序、数据库首次初始化、登录回调与退出交错、上游临时克隆取消清理的属性。设备与宿主相关的性质在相应环境验收。
- [ ] 恢复 Windows 文件替换遇到短暂占用时的有限重试（`0ee46f2`）。将同步写入调用方改为等待结果，验证等待期间 MCP 仍可响应，重试耗尽时原文件完整保留。
- [ ] 继续核对运行实现与测试支撑的重复职责。每次合并保留调用契约和独有失败场景，并用相同输入复测 HTML 导出及手机操作的端到端耗时。

## 对齐 DevEco CLI 和 DevEco Code

当前对齐的 DevEco CLI 和 DevEco Code 提交见[上游映射基线](tools/upstream/decisions.json)。

- [ ] 使用同一次真机采集的 htrace、rawheap 和地址映射核对 ArkTS 句柄到堆对象的关联，再用设备上的两份 rawheap 核对真实 ArkTS 泄漏候选与对比结果。
- [ ] 使用带 `profiler-cli` 桥接 JAR 的官方 Command Line Tools 实测冷启动采集和分析。
- [ ] 在官方 DevEcoTestingCli 上实测独立安装和更新服务，用操作前后的服务清单确认版本。当前 macOS 安装只提供 DevEcoTestingConsole。
- [ ] 在允许 HDC 调用 `ohos-avsession-manager` 的设备验收媒体会话列举、播放暂停、切歌、快进快退和跳转进度。
- [ ] 在 Windows 上用官方 CLT 验收 AppAnalyzer 启动及报告生成。
- [ ] 验收 AppAnalyzer 前台功耗。需要在真机上分别验收提供 `powerAnalyze` 的手动模式和 `autoAnalyze -h` 列出 D04 的自动模式。
