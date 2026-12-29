---
name: hmos-design-to-arkui
description: 将本地 HTML 设计稿还原为鸿蒙 ArkUI、审查候选页面和导入计划、对比改版前后截图、检查主题、折叠布局和视觉还原效果时使用。
---

# 从设计稿到 ArkUI

## 检查原稿

先区分审稿、生成候选页和写入工程。准备本地静态 HTML、样式、图片、字体。截图需先提取布局事实。排版需要已安装的 Chrome 或 `DEVECO_CHROME` 指向的 Chromium 可执行文件。

把 `design.json` 与 `design.html` 放在同一目录，按实际工程修改。

```json
{
  "module": "entry",
  "page": "DesignPage",
  "source": { "format": "html", "file": "design.html", "viewport": { "width": 360, "height": 640 } }
}
```

- `source.file` 用计划目录内的相对路径。逻辑宽高各为 1 到 4096 的整数。真机对照时用 `ui displays all=true` 读取对应屏幕的 `vpr` 填入 `source.scale`（默认 1，范围 1 到 4），单帧最多 400 万物理像素。
- 全屏稿设 `source.fullscreen=true`。画了系统栏时用 `source.system_bars` 指定元素 ID，如 `{"status":"osStatus","gesture":"osGesture"}`。这两种设置都要求编译和兼容 API 至少为 23。

## 生成与导入

1. `project action=export_page` 传工程绝对路径 `project` 和 `plan`，相对计划路径从工程根目录解析。省略 `output` 检查资源和深浅色布局。只要求检查稿件时到此停止。
2. 生成页面时指定全新绝对目录 `output`。对照参考帧审查 `candidate_page` 和 `skeleton.review` 标出的节点，核对字体、图片、滚动区域和交互状态。
3. 返回的 `arkts_plan` 作为 `plan` 再交给 `export_page`，用新输出目录。将第二次返回的 `plan` 交给 `project action=import_page` 预览变更。检查文件和资源冲突，授权后带 `review_sha256` 应用。内容变化后重新审查。
4. 按 `window_setup.before_load_content` 在 UIAbility 加载内容前设置全屏，前景只避让一次。

## 按验收目标取图

- 有两份同尺寸 MCP 截图时，先把前后编号按顺序交给 `job read artifact_ids=[...] images=changes`。仅看变化区域时按返回的区域和图号定位，用单个 `artifact_id` 加 `crop={x,y,width,height}` 分别核实细节。按要求排除系统栏、时钟等干扰。图缺失、来源或状态不一致时说明缺口，勿补拍替代。
- 检查已导入页面的尺寸与主题用 `project preview` 合并 `variants`、`images=overview`。只查变化源码及布局用 `project verify files=[...]`。持原 `job_id` 调 `job wait wait=45000` 到终态，核对实际覆盖和每个场景的画面。
- 真机核对安装版本和前台应用。需部署才用 `run build_run`，已核对的工程路线用 `smart=auto then_flow=<id>`。已到页面就地取证。其余已知操作用一次 `ui act smart=auto steps=[...]` 和目标页独有控件的 `assert`。沿途用 `checkpoints`、`screenshots=all`。要逐项审查时按 `hmos-ui-verification` 把原图绑定清单。陌生图标用 `ui observe smart=frame`，结束关闭自己的会话。
- 投屏帧有缩放与压缩，像素比对用 `ui screenshot format=png` 取原尺寸画面。按主题、状态、密度和裁切范围对齐后，用 `ui visual` 传原稿与候选的 PNG 绝对路径 `reference_image`、`candidate_image`。默认比较灰度，颜色看原图。首帧评分用指定的 `score_script` 和对应主题 `score_layout`。未经授权勿覆盖基线。
- 需检查实际折叠形态时用 `ui layout` 传 `project` 和 `forms`，不传 `target/bundle/window/display`。内页用 `then_flow` 选无需必填变量的路径。对照 `viewport_vp`、控件树和截图，检查换行、折痕遮挡和可用宽度。分开报告预览、模拟器和真机结果。
