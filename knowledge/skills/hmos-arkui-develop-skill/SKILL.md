---
name: hmos-arkui-develop-skill
description: 编写或修改鸿蒙 ArkTS 与 ArkUI 页面、组件和状态，查 SDK 签名、增量检查变化页面、在电脑上预览或在真机上打断点看变量时使用。
---

# ArkTS 与 ArkUI 开发

## 选取与改动相符的验证

- 搜索源码用 `code action=query`。单个符号或资源名传 `query`，表达式或页面文字传非空单行 `text`，二选一。加 `include_code=true` 可看命中片段。读整份源码用宿主的只读文件工具，`text` 不能只填空格。
- 搜索范围最多选一项。用 `module` 精确指定当前产品在 `code map` 中列出的模块名，用 `file` 指定文件或目录，跨多个已知文件用一次 `files=[...]` 传 1–200 个工程内文件。
- 同时检查改动源码与页面时，先用 `project action=verify` 传工程相对 `files` 或 `changed_only=true` 与实际 `base`，两种范围只选一种。核对 `result.verdict` 和 `result.coverage`，看实测页面与截图。按 `previews[].read` 取图，省略 `job_id` 或用预览子任务编号。只看影响用 `code impact`。
- 样式、主题、响应式布局优先在电脑上用 SDK Previewer。`project action=preview` 传可信工程的绝对路径 `project` 和已注册的 `page="pages/Index"`。路径相对模块的 `src/main/ets`，省略 `.ets`。
- 一起看多个页面、设备或尺寸时，用一次请求传 `variants` 和 `images=overview`。每个场景用唯一 `id`，每批至多 12 个。同产品、模块和构建目标共用编译。例中替换成实际页面，`device` 必须已在工程声明，`viewport={width,height,dpi}` 只改变视口。

  ```json
  {"action":"preview","project":"/workspace/Demo","variants":[{"id":"home","page":"pages/Home"},{"id":"details-night","page":"pages/Details","theme":"dark"}],"images":"overview"}
  ```

- 独立 `@Preview` 组件改传 `component={source:"components/Card",name:"CardPreview"}`，同文件不能有 `@Entry`。优先用工程样例。仅在容器声明 `previewData: string` 并校验 JSON 时传临时 `data`，不放敏感数据。
- 单页连续调整用 `session=open`，同一实例、工程和产品下用 `session_id` 继续。未改码用 `session=continue` 和 `preview_steps`。改码后直接 `session=refresh images=overview`，对照前后画面并换用返回的新 ID。刷新重编并重放累计成功的点击、尺寸调整，最多 10 步，不恢复内存。结束用 `session=close` 和最新 ID。
- 点击唯一可见、启用且默认命中区的 Button 优先用 `{op:"tap",id:"save"}` 对应 `.id("save")`，重放时重新定位。坐标点击只用于明确的固定点。核对 `frames[].layout` 的 `geometry_count`、`review`、`unverified` 并看图。预览默认保存末帧和异常帧。先看随回执返回的图片，相同 `gallery.image` 和 `tile` 代表同一份图像数据。只在需要时用 `job read artifact_ids=[...]` 每批读取最多 12 张未展示的帧，通常无需 `job_id`，指定后会核对所有制品归属。用 `job read` 加 `artifact_id` 和 `crop` 放大细节，无需重编。
- 只检查源码用 `code action=check files=[...]`。仅构建用 `project action=build`。需要部署用 `run action=build_run`，核对 `path`、`selection_reason` 和安装后的界面。构建和部署已含改动文件预检，无需重复。复测内页先查 `ui_flow list/show`，确认后用 `smart=auto then_flow=<id>` 接续。
- 真机连续交互用一次 `ui act smart=auto`，传 `steps` 和最终 `assert`。预览的 `tap` 和 `id` 在真机换成 `op=click` 和 `selector:{key:"save",state:"actionable"}`。每步等目标，不加固定延时。断言选结果页独有控件，核对 `after.states` 和 `effect_verified`。逐页布局加 `checkpoints`，看图操作按 `hmos-ui-verification`。

- 构建、预览或验收仍在运行，用原 `job_id` 调 `job wait wait=45000`。核对预览的 `complete`、`failures` 和实得帧，部分场景失败时只处理缺口。

## 真机断点取值

- 需要运行时局部变量时，确认设备、实际调试包、对应源码和可执行行。用 `code action=debug`。列出现有会话只加 `op=status`，不用工程、设备或包名过滤。已运行用 `op=attach` 带 `project,target`，多进程先核对 `pid`。附加调试不要传 `wait` 或 `skip_build`。不确定时查 `discover query="code.debug op=attach"`。确需重启调试才用 `op=start stop_at_entry=true`，等原任务完成。不要把源码推算当成运行时读数。
- 后续沿用实际 `session_id`。用 `op=break_add` 传 `file` 和从 1 起的 `line`。从 `binding` 核实断点是否已绑定，已暂停才 `op=resume`，触发目标操作一次。点按钮触发断点用单步 `ui act op=click selector=… diff=false`，省略 `wait`、`idle_ms` 和断言，暂停时先读取调试状态。用 `op=events` 或 `op=status` 核实暂停原因、断点和位置，再用 `op=stack`、`op=vars frame=0` 读命中的帧和所需变量。没有命中就报告缺口，不重复输入。
- 只清理自己的断点和会话。优先使用回执中的 `remove_breakpoint`。自行调用 `op=break_remove` 时传 `session_id`，把返回的 `breakpointId` 原值放进 `query`。结束前恢复暂停的应用，`op=stop` 退出调试，再核对前台与运行状态。仅调用栈采样见 `hmos-performance`。


## 查 API 和编译约束

API 问题先 `knowledge action=search` 带工程路径，再按命中章节 `read`。精确签名用 `code action=lsp`，传 `op=hover` 或 `definition` 及 `file`、`symbol`。以工程 SDK 声明、版本和编译结果为准。编译诊断可交给 `diagnose action=build`，只传 `diagnostics`。

按组件查[API 索引](references/quick-apis/_index.md)和[规则索引](references/quick-rules/_index.md)中的相关小节。按错误码查[编译错误表](references/quick-apis/18-error-code.md)。常见检查点如下。

| 改动 | 检查 | 规则 |
| --- | --- | --- |
| TS 迁移、导入 | 明确回调和泛型参数类型，处理空值，避免 any、unknown、解构和声明合并。核对 kit 路径与 UIContext | 00–02 |
| 组件与 `build()` | 避免状态名和属性方法重名。保持单根，`@Entry` 根用容器。变量计算移出 build。`Button(label)` 不再嵌子组件 | [组件](references/quick-rules/03-component.md)、[构建](references/quick-rules/04-build.md) |
| 状态和 `@Builder` | 区分 V1/V2、外部输入与内部状态、只读 `@Param`、嵌套属性观察。引用传参检查单对象与 `$$`，Builder 返回 void | [状态](references/quick-rules/05-state.md) |
| 列表、网格、滚动 | 核对直接子组件、稳定唯一的业务 key 和 LazyForEach 数据通知。通用布局属性放在实际组件上，缓存放滚动容器 | [渲染](references/quick-rules/06-rendering.md)、[布局](references/quick-rules/12-layout.md) |
| 选择器、菜单、动画 | 按 SDK 核实构造字段、链式方法、枚举和联合类型，不凭记忆编造参数 | [参数](references/quick-rules/07-attribute-params.md) |
| 页面跳转、弹窗、样式、手势 | 核对路由栈参数、弹层、主题及事件绑定 | 08–11 |
