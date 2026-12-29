---
name: hmos-ui-verification
description: 在鸿蒙手机、平板或模拟器上连续点击、输入、等待、看图操作、逐页检查布局、验收交互、复用路径、接管投屏或复查截图。只改源码样式时优先本地预览。
---

# 鸿蒙界面验收

先确认目标设备、前台应用和允许的操作。示例中的设备、控件和路径都要换成现场值。每段 JSON 是一次工具的顶层参数。

## 先选入口

- 已有两份本地 PNG 时用 `ui visual`，传 `reference_image` 和 `candidate_image` 的绝对路径。已有 MCP 截图制品用 `job read artifact_ids=[...]`，每批最多 12 张，按 `gallery` 从 1 起的编号核对。相同回复内，相同 `image` 和 `tile` 对应同一份图像数据，不逐张重读。两张同尺寸图按先后传，加 `images=changes`。放大用单个 `artifact_id` 和 `crop={x,y,width,height}`。过期图不能用当前画面替代。
- `tree`、`find`、`assert`、`observe` 都是只读操作，不传 `manual_setup` 或 `grant`。截图加控件树用 `ui observe`，只查控件用 `ui tree` 或 `ui find selectors=[...]`。只等一个条件用 `ui assert`，顶层传 `visible` 或 `hidden`。同一连接上由 MCP 控制的会话可在 `tree`、`find`、`assert` 加原 `session_id` 和 `target`，不传 `smart`、`manual_setup`、`window` 或 `display`，绑定 `tree` 不申请 `refs` 或 `all_windows`。读取不会推进暂停的操作。只读场景不发点击、授权或回放。
- 用 `limit` 限制 `tree` 的节点数，被截断时按 `next_offset` 传 `offset` 续读。`ui` 中只有 `test_log` 接受 `grep` 和 `max_chars`。按文字正则找控件，用 `ui find` 的 `selector.regex.text`。每次都会重读屏幕，筛选条件不变且页面不动时才接着翻。新引用替换旧引用，页面变了就从头查。
- 重复进入先查下文的已存流程。一次性已知路径直接批量执行。遇到要看图才能选择的分支，先走到分支点再看图，不猜后续操作。
- 单页布局用 `ui layout`，源码行号加 `source_lines=true`，以 Inspector 提供的信息为准。用 `ui displays all=true` 查 `vpr`，px 除以它得到 vp。多形态模拟器用 `project` 和 `forms`，不传 `target/bundle/window/display`。

## 已知路径一次执行

用一次 `ui act smart=auto` 传 `steps` 和最终 `assert`。断言中 `visible` 与 `hidden` 只能选一个，优先选新页特有的可见控件。例中需要等设置页就绪后留图，再点主题并检查末页。

首次进陌生页面时，别猜 `assert.hidden` 断言入口消失。页面堆叠时旧入口、底栏可能留在树里，标题也可能与入口同名。还不知道新页特征时，先走已确认的步骤，查看回执中的 `controls` 或只读查树，再用 `ui assert` 核对新页独有控件。返回时核对详情标志消失和原页当前选中项。

```json
{"action":"act","target":"<device>","smart":"auto","steps":[{"op":"click","selector":{"key":"settings","bundle":"com.example.app"}},{"op":"wait","selector":{"key":"settings-page","bundle":"com.example.app"}},{"op":"click","selector":{"key":"theme","bundle":"com.example.app"}}],"assert":{"visible":{"key":"theme-picker","bundle":"com.example.app"}},"checkpoints":[1,2],"screenshots":"all"}
```

- 每步自动等目标出现。只为独立中间条件加 `op=wait` 和 `selector`，不插固定毫秒等待。只需空闲可用 `idle_ms`。延长单步等待用步骤内的 `timeout_ms`。智能批次不传顶层 `wait`、`request_key` 或 `op`。长按超过 30 秒、容器滚动超时超过 38 秒时只能单独发普通 `op`，设置 `manual_setup=true`，遇到弹窗先停下。
- ArkUI 的 `.id("theme")` 对应 `selector.key`，只用实测值，不从按钮文字猜键名。限定应用时把 `bundle` 放进每个选择器，`act` 顶层不传。文字默认包含匹配，`text_match=exact` 也忽略大小写。重名时用唯一的 `key`、祖先 `within` 或控件状态区分。末页多项查询加 `selectors`，按顺序核对 `results`。
- 仅需沿途布局时加 `checkpoints`，最多 12 个不同的步骤下标，从 0 起，等待也算一步。默认保留最后检查点及问题画面。每处留图用 `screenshots=all`，只留问题用 `issues`。分别核对 `frames[].layout` 和图片。图集和实时帧一起返回时，按从 1 开始的 `gallery[].image` 和 `frame.image` 区分，勿在图集上取操作坐标。无需沿途检查时去掉这两个字段。
- 保留 `passed`、`assert`、`effect_verified`、`after`、`progress`、`suggest` 和错误信息，勿只截取开头或图片。`assert.already_satisfied=true` 说明操作前条件就成立，不能证明跳转。只读检查目标页特征，不重发。证据已足就不再逐步补树或截图。界面变化和输入成功都不能证明业务正确。

## 需要看图时

- 无标签图标用下例取图。已知下一步需要看图时，进入该页的 `ui act` 直接用 `smart=frame`。只需控件优先用 `smart=auto`。智能模式限主屏，不加 `width/format/window/display` 和 `diff/verify_change`。验证目标用 `steps` 加 `assert`。`observe` 不传 `manual_setup` 或 `grant`。

```json
{"action":"observe","target":"<device>","smart":"frame"}
```

- 有 `job_id` 且状态为 `queued/running` 时用原编号 `job wait wait=45000` 直到终态。静止页首帧可能需约一分钟，不能点击催图。投屏缺组件查 `doctor video=true`。
- 只看动画时可加 `frame_mode=latest`，不加 `refs`。`frame.read_only=true` 的动态图不提供坐标操作凭据。要点图时重新取得默认稳定帧。
- 优先用控件。确需坐标时，`ui act smart=frame` 带原 `session_id` 和最新 `frame_id`，按返回图像的像素传一个手势，如 `op=click` 与 `x,y`。按图滑动用 `op=swipe` 和 `x,y,x2,y2`，需要调速才加 `speed`（200–40000）。`duration_ms` 仅用于 `long_click`。
- 列表中找无文字目标时，用容器的 `selector` 加 `op=scroll` 逐屏观察。`direction=up` 向上滑，查看后面的行，不传 `scroll_offset`。已知终点控件才用 `scroll_find`，向后查找传 `direction=down`，可加 `scroll_offset`。滚动条淡出也会使旧帧失效。`UI_FRAME_STALE` 且 `action_sent=false` 时，在原会话重新观察，按新图重新定位。连续失效时，用同一个 `session_id` 的 `find` 核对图中目标与唯一控件是否对应，能确认才按控件操作，不猜序号。普通截图不能代替。默认屏的 `refs=true` 短引用只用于单步 `ref`，不与 `frame_id` 混用。

## 权限和中断

- 遇到协议或授权不明的弹窗先停下。普通操作可能自动处理协议，不用它绕过智能模式的拦截。只有明确授权的应用、权限和范围才可在智能操作传 `grant`，含 `source=user`、`bundle`、完整 `permission`、`scope=once|while_using|always` 和十分钟内的毫秒时间戳 `expires_at`。`manual_setup=true` 与授权互斥。
- 先核对 `progress`、`stopped_at`、`failed_step`、`action_sent` 和当前状态。`observation_error` 只补观察。输入已发或不确定时不重发。已返回 `session_id` 就沿用，结束用 `ui session session_op=stop` 关闭。`session_closed=true` 或任务结束且未返回编号时无需再查会话或发送停止。
- 首次智能任务仍在运行而编号未知时，才用 `session_op=status` 和原连接的精确 `target` 查询。其余会话操作带 `session_id`。`show` 返回一次性本机链接，授权交互才加 `interactive=true`。用 `takeover` 接管、`release` 交还。暂停后核对 `pending` 和现场，动作结果不确定且原计划已有断言时，`resume` 仍验证原断言，不能换条件重试。未绑定原断言才补独立断言。恢复后按原计划和会话续行。若要改选择器或步骤，先 `stop` 旧会话，核实当前页后只执行剩余操作。
- `touch_release=unconfirmed` 时先检查是否仍被按住。宿主异常退出后用 `job resources` 确认原进程已退出，核对效果后才按原 `resource` 和 `owner_pid` 调 `job release_resource`。`ui-control:` 清理需要原连接。归属或进度不明时停止写入。

## 复用与留证

- 用 `ui_flow list` 带 `project` 和 `query`。无匹配可去掉关键词查清单。旧流程用 `check` 加 `project` 和 `id` 看只读迁移预览，不传 `target`。有效流程要核对当前页的起始控件，才给 `check` 加 `target`。`smart`、`wait`、`repair` 只用于 `replay`。`show` 只带 `project` 和 `id`，核对应用、重启或接续、每步副作用、必需变量和断言后才 `replay smart=auto`。修复或写基线需授权。
- 允许持久化时，从启动页执行已知路径，在同一次 `ui act` 加 `save_flow={project:"/workspace/Demo",id:"open-theme"}` 和最终断言，核对 `saved_flow`。恢复已部分执行的任务时去掉 `save_flow`，不能把剩余步骤保存成完整路径。仅录制选择器等待。探索时用 `ui_flow record → ui act → ui_flow stop`，结束传 `assert` 或 `discard=true`。勿保存敏感输入。
- 需要逐项报告才用 `ui test_start` 和 `plan`。按 `test_id` 调 `ui test_step`，传顶层 `visible` 或 `hidden`，额外留图用 `capture=true`。多项计划指定从 1 开始的 `checklist_item`。
- `ui review` 传 `test_id`、`requirement` 和历史截图 `step`（基线为 0），省略 `step` 才拍当前画面。看图后另传 `test_id`、返回的 `review_id`、`outcome=passed|failed|insufficient` 和 `reason`。审查不能推翻失败的控件断言。用 `ui test_finish` 核对遗漏，按需 `test_log` 或 `test_export` 到绝对目录。
