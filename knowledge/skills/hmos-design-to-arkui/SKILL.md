---
name: hmos-design-to-arkui
description: 将本地 HTML 设计稿还原为 HarmonyOS ArkUI 页面，审查导入计划、视觉偏差、深浅色与手机、平板、折叠屏适配时使用。普通组件开发用 hmos-arkui-develop-skill。
---

# 从设计稿到 ArkUI

## 准备设计稿

确认目标工程和交付阶段。准备本地静态 HTML、样式、图片和字体。截图需先提取布局事实。排版需要已安装的 Chrome，或用 `DEVECO_CHROME` 指定 Chromium 可执行文件的绝对路径。

将最小计划 `design.json` 与 `design.html` 放在同一目录，按实际模块、页面名和画布修改。

```json
{
  "module": "entry",
  "page": "DesignPage",
  "source": { "format": "html", "file": "design.html", "viewport": { "width": 360, "height": 640 } }
}
```

`source.file` 用计划目录内的相对路径。`source.viewport` 填逻辑宽高，各为 1 到 4096 的整数。真机对比时用 `ui action=displays options.all=true` 读取目标屏幕的 `vpr`，确认有值后填入 `source.scale`（默认 1，范围 1 到 4），单帧最多 400 万物理像素。

全屏稿设 `source.fullscreen=true`。画了系统栏时用 `source.system_bars` 指定元素 ID，如 `{"status":"osStatus","gesture":"osGesture"}`。启用全屏或指定系统栏时，生成页面要求编译和兼容 API 均至少为 23。

## 检查与导入

1. 用 `discover query="project.export_page"` 核实参数。`project action=export_page` 传工程绝对路径 `project` 和计划路径 `plan`，相对计划路径从工程根目录解析。省略 `output` 只检查资源和深浅色布局。只要求预览时到此停止。
2. 需要生成页面时，给 `export_page` 指定全新的绝对目录 `output`。对照参考帧审查 `candidate_page` 和 `skeleton.review` 标出的节点，核对字体、图片、滚动区域和交互状态。
3. 将返回的 `arkts_plan` 作为 `plan` 再调用一次 `export_page`，换一个新输出目录。把第二次返回的 `plan` 交给 `project action=import_page` 预览。检查目标文件和资源冲突，获授权后带预览返回的 `review_sha256` 应用。内容变化后重新预览。

## 视觉验收

- 全屏页按 `window_setup.before_load_content` 在 UIAbility 加载内容前设置全屏，前景只避让一次。以下 `options` 路径适用默认模式，其他模式按 `discover` 返回的结构填写。
- 用 `run action=build_run` 部署并进入目标页。`ui action=visual` 离线对比传 `options.reference_image` 和 `options.candidate_image` 两个 PNG 绝对路径。浅色和深色分别比较，保持主题、页面状态、密度和裁切范围一致。默认检查灰度差异，颜色另看原图。指出差异区域和原因，未经授权不要覆盖基线。
- 多形态用 `ui action=layout` 传 `project` 和 `options.forms`，如 `["phone","tablet","foldable"]`，也支持 `widefold`、`triplefold`。此模式使用模拟器，不传 `target`、`bundle`、`window` 或 `display`。内页用 `options.then_flow` 选择无需必填变量的路径，核对起点和最终断言。按形态对照 `viewport_vp`、控件树和截图，检查换行、双栏、折痕遮挡、横竖屏和大字体。按实际可用宽度适配，分开报告模拟器、真机和未覆盖状态。
