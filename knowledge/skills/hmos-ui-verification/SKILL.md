---
name: hmos-ui-verification
description: 验收鸿蒙真机或模拟器的交互与布局，用 HOScrcpy 投屏看图或接管手机，复核已有截图、定位控件源码、回放路径或生成 UI 测试报告。仅调 ArkUI 源码样式时优先本地预览。
---

# 界面验收

先区分控件断言、外观审查和业务规则。只检查已有画面时直接读图。检查当前设备状态才访问设备。

## 复用已有截图

- 多张图用 `job action=read artifact_ids=[...]`，每批最多 12 张，按 `gallery` 编号核对。两张同尺寸图按先后传，加 `images=changes` 获取局部对照。没有达到阈值的变化不代表画面完全一致。
- 查细节用 `artifact_id` 和 `crop={x,y,width,height}`，按原图像素裁剪。缺图或过期说明证据不足，不用当前画面代替历史截图。

## 检查真机或模拟器

- 重复进入页面先查 `ui_flow list` 和匹配项的 `show`。核对起点、变量、授权和断言后 `ui_flow replay smart=auto`，部署后可接 `then_flow`。
- 只查控件用 `ui tree` 或 `ui find selectors=[...]`。需要留独立截图和控件树时用普通 `ui observe`。默认屏单次操作可用 `refs=true` 返回的 `ref`，传单步 `ui act`。页面变动后重新定位，持久化路径用稳定选择器。
- 已知路径用一次 `ui act smart=auto` 合并 `steps`、最终 `assert` 和所需 `selectors`。真机上 ArkUI 的 `.id("save")` 对应 `selector:{key:"save"}`。按目标控件等待，单纯等待界面空闲用 `{op:"wait",idle_ms:150}`。空闲不能证明业务完成。
- 需要沿途检查布局时，用 `checkpoints` 指定最多 12 个步骤下标，从 0 开始。默认留末个检查点和问题画面，每处都要看加 `screenshots=all`，只留异常用 `screenshots=issues`。先看 `after` 和编号总览，分别核对 `passed` 与 `frames[].layout`。部分失败检查 `stopped_at`、`failed_step` 和已完成操作，不从头重放。
- 单页布局用 `ui layout`，需源码行号加 `source_lines=true`，以 Inspector 实际提供的调试信息为准。用 `ui displays all=true` 查对应屏幕的 `vpr`，px 除以它得到 vp。多形态模拟器用 `project` 和 `forms`，不传 `target/bundle/window/display`。

## 按需看图与接管

- 未知图标先 `ui observe smart=frame`。已有会话传 `session_id`。有运行中的 `job_id` 就等原 `job wait`，静止页的首帧可能要等约一分钟，不要点击催图。投屏缺组件用 `doctor video=true` 诊断。
- 默认让 MCP 回图。能定位就用控件，只有画面可判断时才给一次 `ui act` 传匹配的 `session_id`、`frame_id` 和图上像素坐标。已知下一步要辨认图标时，在打开目标页的这一步直接用 `ui act smart=frame`，让投屏捕获页面切换。有明确控件和终点时用 `smart=auto` 和 `assert`。看 `after.states`、`after.foreground`、`effect_verified`，不以画面变化代替目标。
- 只有用户明确授权才传 `grant`，写明 `source=user`、应用 `bundle`、完整 `permission`、`scope=once|while_using|always` 和十分钟内的毫秒时间戳 `expires_at`。授权不明、范围扩大或协议弹窗时停下。手动设置传 `manual_setup=true`，不传授权。
- `ui session` 带原 `session_id`。首次智能操作仍在运行时，用 `session_op=status` 加原 `target` 在同一 MCP 查询编号。需要可见页面才用 `session_op=show`，本机链接一次有效，允许用户操作才加 `interactive=true`。接管用 `takeover`，交还用 `release`。查 `status` 和待核实步骤，以计数或回显核实后再 `resume`。已发动作不重发，`observation_error` 只补观察。结束用 `stop`。若 `touch_release=unconfirmed`，先检查手机是否仍被按住。临时画面不用于历史审查。
- 宿主异常退出后用 `job resources` 确认原进程已退出，先核对计数或回显，再按原 `resource` 和 `owner_pid` 调 `job release_resource`。清理 `ui-control:` 需要原连接。归属不明、清理失败或进度不明时停止写入，不要重放。

## 需要逐项报告时

1. `ui test_start` 提交 `plan`，按 `test_id` 调 `ui test_step`，断言用顶层 `visible` 或 `hidden`。默认留操作后和失败画面，要额外留图时传 `capture=true`。多验收项在断言和取图时指定从 1 开始的 `checklist_item`。
2. `ui review` 传 `test_id`、`requirement` 和已有截图的 `step` 编号，基线为 0。省略 `step` 才拍当前画面。看图后另传 `test_id`、返回的 `review_id`、`outcome=passed|failed|insufficient` 和 `reason`。审查不能推翻失败的控件断言。
3. `ui test_finish` 后列出遗漏项。按需 `ui test_log` 查记录或 `ui test_export` 指定绝对目录 `directory` 导出。
