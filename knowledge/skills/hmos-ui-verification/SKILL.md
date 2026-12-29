---
name: hmos-ui-verification
description: 需要操作鸿蒙真机或模拟器、打开某页、连续导航、复用或修复旧路线、看图点击、投屏接管、检查沿途布局、逐项看图验收、比较已存截图时使用。只改源码样式时优先本地预览。
---

# 鸿蒙界面验收

先确认工程、目标设备、前台应用和允许的操作。查前台用 `device action=app operation=foreground target=<设备>`，不传 `project`、`bundle`，核对结果里的 `applications[].bundle`。已到目标页就地检查，旧画面的坐标作废。**需要逐项留证就先建清单。反复进入页面先查工程路线。允许复用的新纯导航从第一次开始学习。** 示例中的设备、控件和路径换成现场值。

## 先选入口

- 已有两份本地 PNG 时用 `ui visual`，传 `reference_image` 和 `candidate_image` 的绝对路径。已附原图无需重读。放大细节用 `job read artifact_id=... crop={x,y,width,height}`，不传 `images`。普通 `ui observe` 用 `screenshot` 作编号，`ui screenshot` 用 `artifact_id`。裁剪按 `image_size` 内的图像像素取值，控件树坐标可能不同。单张未附原图用 `job read artifact_id=... images=originals`。多张用 `job read artifact_ids=[...]`，每批最多 12 张，按 `gallery` 从 1 起的编号核对。相同回复内，相同 `image` 和 `tile` 对应同一份图像数据，不逐张重读。两张同尺寸图按先后传，加 `images=changes`。过期图不能用当前画面替代。
- `tree`、`find`、`assert`、`observe` 都是只读操作，不传 `manual_setup` 或 `grant`。截图加控件树用 `ui observe`，只查控件用 `ui tree` 或 `ui find selectors=[...]`。只等一个条件用 `ui assert`，顶层传 `visible` 或 `hidden`。同一连接上由 MCP 控制的会话可在 `tree`、`find`、`assert` 加原 `session_id` 和 `target`，不传 `smart`、`manual_setup`、`window` 或 `display`，绑定 `tree` 不申请 `refs` 或 `all_windows`。读取不会推进暂停的操作。只读场景不发点击、授权或回放。
- 用 `limit` 限制 `tree` 的节点数，被截断时按 `next_offset` 传 `offset` 续读。`ui` 中只有 `test_log` 接受 `grep` 和 `max_chars`。按文字正则找控件，用 `ui find` 的 `selector.regex.text`。每次都会重读屏幕，筛选条件不变且页面不动时才接着翻。新引用替换旧引用，页面变了就从头查。
- 能从当前控件树、已有流程或源码确认的连续导航放进同一批 `steps`。用可见文字或实测的 `.id()` 定位。路径明确就执行，遇到要看图才能选择的分支再停。陌生页先看 `controls`，缺少定位依据时再查相关源码。用 `code query` 的 `text` 查非空白单行文字，`include_code=true` 附命中行，`module`、`file`、`files` 只选一个。读完整源码用宿主的只读文件工具。目标断言需要页面独有的证据。
- 普通当前页布局用 `ui layout`。预计问题较多可一次加 `view=full` 或 `limit=1..200`。`more` 表示未列完，保持阈值，确认页面稳定再增加条数重采。结合原图核对背景页控件与前景内容，分别报告规则判定和肉眼可见的遮挡。页面叠加时，普通 `ui layout` 加 `selector` 指定唯一可见的页面根控件。`subtree.counts` 统计内部、跨边界和外部问题，`crossing` 只说明节点归属不同。保留整页 `passed`，用画面另验遮挡。查系统栏、源码行号和已存检查点时分开调用。查源码行号用 `source_lines=true`，以 Inspector 提供的信息为准。用 `ui displays all=true` 查 `vpr`，px 除以它得到 vp。多形态模拟器用 `project` 和 `forms`，不传 `target/bundle/window/display`。

## 已知路径一次执行

用一次 `ui act smart=auto` 传 `steps` 和最终 `assert`。断言中 `visible` 与 `hidden` 只能选一个，优先选新页特有的可见控件。例中需要等设置页就绪后留图，再点主题并检查末页。

首次进陌生页面时，别猜 `assert.hidden` 断言入口消失。页面堆叠时旧入口、底栏可能留在树里，标题也可能与入口同名。还不知道新页特征时，先走已确认的步骤，查看回执中的 `controls` 或只读查树，再用 `ui assert` 核对新页独有控件。返回时核对详情标志消失和原页当前选中项。

```json
{"action":"act","target":"<device>","smart":"auto","steps":[{"op":"click","selector":{"key":"settings","bundle":"com.example.app"}},{"op":"wait","selector":{"key":"settings-page","bundle":"com.example.app"}},{"op":"click","selector":{"key":"theme","bundle":"com.example.app"}}],"assert":{"visible":{"key":"theme-picker","bundle":"com.example.app"}},"checkpoints":[1,2],"screenshots":"all"}
```

- 每步自动等目标出现。冷启动时，树中已有入口也可能被开屏动画遮住。可用页面就绪后才出现的控件作为 `requires`，或等待遮挡层消失，不用额外点击试探。只为独立中间条件加 `op=wait` 和 `selector`，不插固定毫秒等待。只有 `op=wait` 可用 `idle_ms` 等待空闲。延长单步等待用步骤内的 `timeout_ms`。智能批次不传顶层 `wait`、`request_key` 或 `op`。长按超过 30 秒、容器滚动超时超过 38 秒时只能单独发普通 `op`，设置 `manual_setup=true`，遇到弹窗先停下。
- ArkUI 的 `.id("theme")` 对应 `selector.key`，只用实测值，不从按钮文字猜键名。限定应用时把 `bundle` 放进每个选择器，`act` 顶层不传。文字默认包含匹配，`text_match=exact` 也忽略大小写。重名时用唯一的 `key`、祖先 `within` 或控件状态区分。末页多项查询加 `selectors`，按顺序核对 `results`。
- 键盘会让输入框移位。没有稳定标识时，先用 `click` 聚焦，下一步 `input` 用同一选择器加 `focused=true`，核对原值和回显。若回执有 `focus_clicked=true` 和 `text_sent=false`，先核对唯一焦点及内容，只补未执行的编辑。身份或发送状态不明就停下。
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
- `scroll_start`、`scroll_end` 和 `scroll_find` 会反复定位容器，用滚动后仍在的标识，避免用会滚出可视区的子项定位。容器丢失且 `gestures>0` 时先复核当前位置和目标，不重发原手势。列表中找无文字目标时，用容器的 `selector` 加 `op=scroll` 逐屏观察。`direction=up` 向上滑，查看后面的行，不传 `scroll_offset`。已知终点控件才用 `scroll_find`，向后查找传 `direction=down`，可加 `scroll_offset`。滚动条淡出也会使旧帧失效。`UI_FRAME_STALE` 且 `action_sent=false` 时丢弃旧坐标。若同一会话回执附带新图和新 `frame_id`，在新图重新定位。无图时先核实前台和控制权，再在原会话重新观察。连续失效时，用同一个 `session_id` 的 `find` 核对图中目标与唯一控件是否对应，能确认才按控件操作，不猜序号。普通截图不能代替。默认屏的 `refs=true` 短引用只用于单步 `ref`，不与 `frame_id` 混用。

## 权限和中断

- 遇到协议或授权不明的弹窗先停下。跳转后权限框可能稍晚出现。应用树突然为空时，用 `ui windows all=true` 和不带 `bundle` 的 `ui tree` 核对当前焦点及弹窗，处理后再确认终点。普通操作可能自动处理协议，不用它绕过智能模式的拦截。只有明确授权的应用、权限和范围才可在智能操作传 `grant`，含 `source=user`、`bundle`、完整 `permission`、`scope=once|while_using|always` 和十分钟内的毫秒时间戳 `expires_at`。`manual_setup=true` 与授权互斥。
- 先核对 `progress`、`stopped_at`、`failed_step`、`action_sent` 和当前状态。`observation_error` 只补观察。输入已发或不确定时不重发。已返回 `session_id` 就沿用，结束用 `ui session session_op=stop` 关闭。`session_closed=true` 或任务结束且未返回编号时无需再查会话或发送停止。
- 首次智能任务仍在运行而编号未知时，才用 `session_op=status` 和原连接的精确 `target` 查询。其余会话操作带 `session_id`。`show` 返回一次性本机链接，授权交互才加 `interactive=true`。用 `takeover` 接管、`release` 交还。暂停后核对 `pending` 和现场，动作结果不确定且原计划已有断言时，`resume` 仍验证原断言，不能换条件重试。未绑定原断言才补独立断言。恢复后按原计划和会话续行。若要改选择器或步骤，先 `stop` 旧会话，核实当前页后只执行剩余操作。
- 投屏输入被占用或画面变化时，保留明确未发出的草稿。已发或结果未知的先核对目标输入框和回显，勿再提交。等待资源用 `job resources` 查询原持有者，确认空闲后重读前台。
- `touch_release=unconfirmed` 时先检查是否仍被按住。宿主异常退出后用 `job resources` 确认原进程已退出，核对效果后才按原 `resource` 和 `owner_pid` 调 `job release_resource`。`ui-control:` 清理需要原连接。归属或进度不明时停止写入。

## 查找、迁移与学习路线

1. `ui_flow list` 带 `project,query`，无结果就去掉关键词。`show` 只带 `project,id`。核对包名、起点、重启或接续、每步副作用、变量和终点。离线 `check` 不传 `smart/wait/repair`，要核对当前屏幕起点才加 `id,target`。从正确起点执行 `replay smart=auto`，部署后用 `run build_run smart=auto then_flow=<id>`。没有终点断言要另验，不能把回放完成当成到达。
2. 旧路线有修复授权时先 `ui_flow migrate` 传 `project`，按范围加 `id` 或 `ids`。核对原文件、`fields`、`review` 和 `blocked` 原因。仅提交已核对的范围，重新预览该范围后，原参数加本次 `review_sha256` 写回。复查 `written`、`check`、`show`。遇到未知限制、坐标、输入或业务操作，先确认真实语义和授权，保留原约束，不能删掉字段来通过。离线迁移不证明手机上可用。
3. 没有等效路径且获准在项目内复用时，查 `discover query=ui.act` 确认支持 `learn_flow`。**首次操作前查齐每一页的控件标识**。后续页面还没出现时，在允许读取的工程用 `code query` 传 `text` 和 `include_code=true` 核对 `.id()`。例如 `Button('设置').id('menu')` 应使用 `key=menu`。不能根据文字猜键，也不为找键预走一次。无法核实时分步观察，不学习未走通的路径。只允许单应用内的导航点击或选择器等待。选择器只用唯一稳定的 `key` 或非数字 `id` 加应用 `bundle`，不带 `text`，终点 `assert.visible` 在起点必须不存在。个人文本、坐标、输入、授权、开关、提交、付费和业务写入都不学习。

```json
{"action":"act","target":"<device>","smart":"auto","steps":[{"op":"click","selector":{"key":"settings","bundle":"com.example.app"}}],"assert":{"visible":{"key":"settings-page","bundle":"com.example.app"}},"learn_flow":{"project":"/workspace/Demo","id":"open-settings","navigation_only":true}}
```

- `learned_flow.status=candidate` 尚未写盘。仅同一任务确需从相同起点再走时，原请求的 `learn_flow` 内加返回的 `task_id` 和 `candidate_id`。二次成功才核对 `status=saved`、`saved_flow.saved` 和文件。编号不跨任务、会话或路线。只读、已到终点、未成功或编号过期都不补走。冲突或写盘失败只查文件，不重发动作。
- 明确要求立即保存才从启动页同批用 `steps+assert+save_flow={project,id}`。不要同时学习、录制或绑定清单。探索录制用 `ui_flow record → ui act → ui_flow stop`，结束传 `assert` 或 `discard=true`。中断续行不保存残段，勿保存敏感输入。

## 逐项留证

按 `hmos-test-design` 用 `ui test_start` 开清单。使用 `ui act smart=auto steps=[...] assert=…` 或 `ui_flow replay smart=auto` 加 `test_id` 和从 1 起的 `checklist_item`，省略 `learn_flow` 和 `save_flow`。单击后要审图也用单步数组，加 `checkpoints=[0]` 与 `screenshots=all`。从 `test_frames` 找到动作对应的 `test_step`，在 `ui layout` 或 `ui review` 里用它作 `step`，不要填动作下标。单项只读用 `ui test_step` 顶层 `visible` 或 `hidden`，需要画面加 `capture=true`。

`ui review` 传 `test_id,checklist_item,step,requirement` 取对应原图，省略 `step` 才拍当前画面。看图后只传 `test_id`、实际整数 `review_id`、`outcome=passed|failed|insufficient` 和非空 `reason`。缺图、错图不能判通过，视觉结论不能覆盖失败断言。`ui test_finish preview=true` 查遗漏和待审，补齐可补证据后省略 `preview` 正式结束，按需 `test_log` 或 `test_export`。
