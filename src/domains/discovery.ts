import { allTools } from "../tools/index.js";
import { debugContract } from "../core/action-fields.js";
import { actionSchema, profile } from "../tools/contracts.js";
import type { ToolDef } from "../registry.js";
import { bundledSkillNames } from "./skills.js";

type Args = Record<string, unknown>;
const project = "/absolute/project", target = "<device>", bundle = "com.example.app", job_id = "<job_id>";
const file = "entry/src/main/ets/pages/Index.ets", files = [file];
const swipe = { op:"swipe", x:480, y:1500, x2:480, y2:300, speed:10000 };
const selector = { key:"settings" };
const theme = { key:"theme", bundle }, themePage = { visible:{ key:"theme-picker", bundle } };
const examplePath = {
  target, smart:"auto",
  steps:[{op:"click",selector:{...selector,bundle}}, {op:"wait",selector:{key:"settings-page",bundle}}, {op:"click",selector:theme}],
  assert:themePage, checkpoints:[1,2], screenshots:"all",
};
const test_id = "<test_id>", team = "<team>", name = "TestPhone", host = "codex";
const remote = "/data/local/tmp/example.txt", local = "/absolute/example.txt";
const image = { device_type:"phone", os_version:"<installed version>" };
const keystore = "/absolute/debug.p12", keystore_password = "<secret>", csr = "/absolute/debug.csr";

// Editorial vocabulary only. Contracts, operation names and executable validation come from the registry.
const guides: Record<string, [string, Args?, string?]> = {
  doctor:["环境检查 工具链 设备连接 SDK 安装 是否可用 当前MCP版本 服务端构建标识 server.build_id server_only environment setup", {project}, "For the loaded MCP version and server.build_id only, pass server_only=true alone. Normal checks can query connected devices even with remote=false."],
  "project.info":["项目工程信息 产品 模块 SDK 版本", {project}],
  "project.entries":["应用入口 卡片声明 ability extension 表单", {project}],
  "project.templates":["项目模板列表 模板 scaffold",{}], "project.create":["创建新项目 新建工程",{project,app_name:"Example",bundle_name:bundle}], "project.clean":["清理构建缓存 清理产物 clean",{project}],
  "project.sync":["同步依赖 ohpm install dependencies", {project}],
  "project.build":["编译构建打包 含静态预检 build compile hap", {project,preflight:true,wait:45000},
    "Keep preflight enabled. Check result.preflight.scope and errors separately from compilation. unchanged means no new checks."],
  "project.test":["本地单元测试 仪器测试 设备测试签名预检 hypium local instrument test",{project,kind:"local"},"instrument_check verifies both packages offline. instrument requires explicit data reset consent."],
  "project.testing":["DevEco Testing 服务稳定性测试",{operation:"services"}],
  "project.verify":["新工程检查 增量验收 测试计划 受影响页面 regression",{project,files,wait:45000},"For edits pass files (project-relative) or changed_only with base. Check result.verdict, diagnostics, preview and actual coverage. Inspect actual images via previews[].read. Each screenshot belongs to the preview sub-job, so omit job_id or use previews[].job_id, never the parent. Use a reviewed JSON plan for custom tests."],
  "project.preview":["ArkUI 本地预览 多页面预览 主题 尺寸 改码刷新 Previewer",{project,page:"pages/Index",images:"overview"},"Batch variants [{id,page,theme,device}] per build. Use session=refresh + session_id after edits (≤10 steps). Tap by Button id or x/y. Component samples need previewData: string."],
  "project.export_page":["本地 HTML 设计稿 转换 ArkUI 页面还原 导出 dark light theme",{project,plan:"/absolute/design.json"},"HTML needs source.viewport {width,height}. section=screens lists frames. source.screen isolates one frame. source.scroll opts one clipped #id or .class into native scrolling. Omit output for a summary. Export to a new directory, review candidate_page, then export arkts_plan to another new directory for the import plan."],
  "project.import_page":["导入页面 ArkTS 导入预览",{project,plan:"/absolute/import.json"},"Review preview before apply."],
  "run.build_run":["编译安装 构建并运行 部署后回到页面 部署后返回页面 运行应用 真机部署运行 启动 自动热更新 deploy build and run",{project,target,wait:45000},"For edited code use build_run directly (run_mode=auto). Keep user data. Inspect path, selection_reason, installation and launch separately. To return to a page check ui_flow list/show first, then add smart=auto and then_flow=<id> or assert. Inspect the original job before any retry. A failed flow may follow a successful install."],
  "run.deploy":["部署已有安装包 打好 装到手机 HAP 已编译 install existing package",{project,target},"Verify package, target and data retention. For a reviewed then_flow or final assert use smart=auto."],
  "run.launch":["打开已安装应用 启动已安装应用 启动应用 launch",{project,target}], "run.stop":["停止应用 停止运行 关闭应用 stop",{project,target}], "run.uninstall":["卸载应用 清除数据",{project,target}],
  "code.map":["工程结构 项目画像 模块依赖 文件目录 页面概览 codebaseMap overview",{project}],
  "code.query":["工程代码搜索 查找符号 资源引用 调用方 谁调用 codebaseQuery reference callers",{project,files,query:"Index"},"Use query for one symbol/resource or text for a nonblank single-line literal or expression. Pick at most one scope: module (exact name from code.map for the selected product), file (module or path) or files (1-200 exact file paths, no directories or symlinks). include_code adds declarations, resource values or matching source excerpts. Read whole files with the host's read-only viewer. Confirm static candidates with SDK or LSP."],
  "code.impact":["改动 影响范围 影响 依赖关系 受影响文件 回归推荐 blast radius",{project,files},"Lists candidates only. Test affected pages via project.verify with files."],
  "code.lsp":["语言服务 精确声明 精确签名 SDK 签名 SDK signature 定义 类型 引用 调用层级 索引进度 hover definition symbols clangd",{project,op:"hover",file,symbol:"Index"}],
  "code.lsp_restart":["重启语言服务",{project,language:"arkts"}], "code.debug":["断点调试 局部变量 堆栈 debugger 调试会话 实时采样 调试器采样 cpu_profile",{op:"status"},"List sessions with action=debug,op=status alone. For an already running debug build use op=attach with project,target. Omit skip_build and wait. Only start may deploy. Discover 'code.debug op=attach' or another exact op. Use the returned session_id for break_add(file,line starting at 1), confirm it bound, resume if paused, trigger once, inspect status, stack and vars(frame=0). Follow the returned remove_breakpoint command (op=break_remove, query=breakpointId), resume and stop your session. For CPU samples use cpu_profile or ui.act cpu_session."],
  "code.check":["仅静态检查 语法错误 ArkTS C++",{project,files}], "code.lint":["代码风格检查 linter",{project}],
  "code.origin":["来源定位 git blame",{project,key:"settings"}], "code.api_scan":["兼容性扫描 SDK 升级 API",{project}], "code.api_versions":["API 版本",{}],
  "device.profile":["冷启动太慢 冷启动性能分析 首帧耗时 启动慢 CPU 热点 真机采集内存 快照 堆快照 原生分配 内存采集 snapshot allocation cold start",{bundle,target},"Cold launch can restart the app. cpu=false selects trace only. For memory collection pass capture=snapshot or allocation."],
  "device.compare_perf":["性能优化前后对比 比较两次滑动 冷启动 compare performance",{before:"a_0000000000000000",after:"a_1111111111111111"},"Offline with two original profile or ui.perf IDs in order. Check device, start screen, gesture, display, motion and sample count. For missing start evidence, read the originals with job.read and label individual measurements. Do not claim improvement or silently rerun. A single pair does not establish a trend. Compositor frames cover the screen."],
  "device.profiler":["性能工具能力 缓存统计 profiler describe cache",{operation:"info"}],
  "device.memory":["离线内存分析 可疑泄漏 句柄 火焰图 heap leak mem-analyzer",{memory:{kind:"jsleak",inputs:["/absolute/snapshot.rawheap"]}}],
  "device.capabilities":["设备能力探测 可用性预检 硬件采样 support probes",{target},"Read-only binary, CPU event and display checks. No capture, launch or gesture."],
  "device.list":["设备列表 列出设备 连接手机 在线设备 鸿蒙手机 hdc targets",{}], "device.info":["设备信息 屏幕分辨率 系统型号",{target}],
  "device.log":["设备日志 hilog 排查日志",{target,bundle,level:"E"},"Use from/to durations such as 5m and 1m for a snapshot. No shell commands, pipes or redirects."],
  "device.sqlite":["数据库查询 SQL RDB",{target,bundle,db:"app.db",sql:"SELECT name FROM sqlite_master LIMIT 5"}], "device.databases":["列出应用数据库 结构指纹 schema digest",{target,bundle}],
  "device.trace":["系统跟踪 hitrace",{target,seconds:3,categories:["ace"]}], "device.shell":["只读命令 查看设备文件 列出目录 读取文件 hdc shell ls cat",{target,command:"uname -a"}], "device.file":["设备文件存在 删除 exists delete",{target,operation:"exists",remote}],
  "device.recv":["接收文件 从设备下载 拉回 导出到电脑 pull",{target,local,remote}], "device.send":["发送文件 传文件 上传到设备 文件推送 push",{target,local,remote}],
  "device.location":["模拟定位 GPS",{target,operation:"set",latitude:1.3,longitude:103.8}], "device.network_sim":["弱网 断网 网速 网络延迟",{target,operation:"status"}], "device.clipboard":["剪贴板",{target,operation:"read"}],
  "device.app":["应用包管理 查看已安装应用",{target,operation:"list"},
    "Use operation=foreground with target only (no bundle/project). Compare applications[].bundle in the result. Use operation=info with bundle for installed package details."],
  "device.screen":["屏幕控制 旋转",{target,operation:"status"}], "device.system":["系统设置",{target,operation:"timezone"}], "device.font":["字体大小",{target,operation:"info",local:"/absolute/test.ttf"}],
  "device.playback":["媒体播放",{target,operation:"list"}], "device.scenario":["后台场景 权限测试场景",{target,operation:"background"},"grant, revoke and clear_data change device state. Inspect UI permission dialogs with ui.observe."], "device.fixture":["数据库测试数据",{target,operation:"prepare",bundle,module:"entry",db:"test.db",rows:[{status:"pending"}]}],
  "ui.tree":["控件树 界面树 UI树 页面元素 组件树 快照短引用 layout tree",{target,refs:true},
    "Read only. Pass bundle at top level. No selector. Page by node count with limit and offset. For text patterns use ui find with selector.regex.text. grep and max_chars belong to test_log. Reuse next_offset as offset only while the screen and filters match. A new read replaces prior references. For an existing MCP-controlled session, pass its session_id and target without refs, all_windows, window or display. No smart or manual_setup."],
  "ui.inspector":["ArkUI Inspector 组件源码行 页面源码位置 按钮源码 代码行号 debugLine",{target,depth:4},"Source lines need API 26+ and a debug_line build."],
  "ui.find":["查找多个控件 批量定位元素 可点击 能不能点 selector",{target,selectors:[selector,{text:"确定"}]},
    "Read only. One selector may poll with timeout_ms. Multiple selectors share a single snapshot. For a bound read use session_id and target without window or display. No smart or manual_setup. state=covered checks for overlap. actionable checks bounds, enabled and coverage only."],
  "ui.act":["连续操作手机 点击 滑动 输入文本 智能批量交互 多步操作 逐页检查 click tap swipe",examplePath,
    "Check saved paths via ui_flow list/show first. Known path: one smart=auto batch. Put bundle inside steps[].selector and assert.visible/hidden, never at the top level of act. Steps await observed keys (ArkUI .id) or exact text. For new reusable pure navigation in a writable project, include learn_flow={project,id,navigation_only:true} on the FIRST visit. Use only unique stable key or non-numeric id selectors without text. Click/wait only. Use a new assert.visible key. On the same task’s natural second visit include both learned_flow.task_id and candidate_id inside learn_flow. Never repeat to save. Exclude input, consent, writes, personal data and coordinates. For checklist verification omit learn_flow and save_flow. Use steps+assert with test_id and checklist_item (1-based). For one reviewed click add checkpoints=[0], screenshots=all. Read test_frames[].test_step. To see later rows use scroll with the list selector and direction=up (finger motion). Only scroll_find accepts scroll_offset and searches down by default. For a separate condition add op=wait + selector. Omit wait, request_key, width and format on smart input. A long press >30000 ms or container scroll deadline >38000 ms requires one non-smart op. manual_setup=true prevents automatic setup. Choose exactly one assert.visible or assert.hidden. Verify the destination, since old tabs can remain. Optional layout: checkpoints after steps (0-based), screenshots=all for every checkpoint. selectors share the final snapshot. To read the resulting controls, add limit=30 for final_tree instead of a second ui tree. Inspect progress, after, effect_verified and failed_step. Never resend unknown effects. Stop at consent. grant needs explicit user approval of app, permission and scope. Only when authorized to save a path from launch add save_flow={project,id}."],
  "ui.assert":["控件可见 是否可见 是否存在 断言 等待控件出现 显示 失败断言 校验隐藏",{target,visible:themePage.visible,timeout_ms:5000},
    "Read only. Use one top-level visible or hidden selector. Check source/tree first: ArkUI .id maps to key. Use text only for displayed labels. For an existing control session on its original target add session_id without smart, display or window. This check never resumes a task or replaces a pending assertion. Prefer the new page's own visible control: old entries may remain in the tree."],
  "ui.session":["投屏会话 暂停 接管 交还 断线恢复 结束投屏 浏览器实时投屏 browser takeover",{session_op:"status",target},
    "For a running task without an id use status with the exact target. Otherwise use its session_id. show returns a one-use local URL. interactive=true only for authorized takeover. Inspect progress before resume. stop closes an open session."],
  "ui.observe":["观察当前界面 截图加控件 只读 看图操作 视频流 无标签图标 权限弹窗 HOScrcpy",{target,smart:"frame"},
    "Read only. Omit smart for screenshot + tree. smart=auto tries controls first. smart=frame returns a stable image or job_id (job.wait). For motion only add frame_mode=latest. A read_only frame has no refs or gesture credentials. Omit manual_setup, grant, format and width with smart. For authorized input only: ui.act smart=frame with session_id + latest stable frame.frame_id as frame_id, one gesture in image pixels. Reuse the open session then stop it. On observation_error observe only."], "ui.screenshot":["截屏 截图 连续截图 保存画面",{target,format:"png"}],
  "ui.windows":["窗口列表",{target}], "ui.displays":["显示器 刷新率 屏幕密度 VPR",{target,all:true}], "ui.diagnose":["界面诊断 现场证据",{target,bundle}],
  "ui.perf":["快速连续滑动 掉帧 帧率 流畅 列表滚动性能 卡顿 jank scroll fps fling",{target,bundle,selector:{key:"first-row",bundle},steps:[swipe],repeat:3},"Bind bundle and a unique visible start selector. Use measured coordinates and speed. Verify actual motion and coverage. Restore the same starting position before a separate run. Compare with device.compare_perf."],
  "ui.layout":["布局检查 布局异常源码定位 遮挡重叠 跨层重叠 背景页 页面子树 越界 文字裁切 系统栏 状态栏 手势条 占位文本 点击区域 折叠屏 多设备 平板 适配",{target},"For a recorded checkpoint use test_id, checklist_item and step=test_frames[].test_step. Live screen: view=full for up to 200 issues. A unique visible selector labels issues inside, outside or crossing the subtree in one tree. Keep the whole-page verdict. Check bar_checks separately for system bands. text_checks flags placeholders. state_checks asserts per form or fold state."], "ui.visual":["视觉检查 视觉对比 截图基准 还原评分 图片差异 基线",{reference_image:"/absolute/reference.png",candidate_image:"/absolute/candidate.png"}],
  "ui.form":["桌面卡片 清点 系统卡片声明 FormMgr",{target,bundle,form_action:"inventory"},"platform reads providers and storage by bundle without touching the launcher. inventory observes desktop pages."],
  "ui.record_start":["开始录屏 视频",{target}], "ui.record_stop":["结束录屏 MP4 保存视频",{target}], "ui.record_status":["录屏状态",{target}],
  "ui.test_start":["交互验收 测试会话 创建检查清单",{target,bundle,plan:"1. 打开主题页并确认选项可见\n2. 检查图标与标题对齐"},"Start before acting. One requirement per line. Bind ui.act steps+assert or ui_flow replay (smart=auto) with test_id + checklist_item (1-based). Use test_frames[].test_step for layout/review. Preview test_finish for gaps, then close."],
  "ui.test_step":["测试步骤 检查项",{test_id,checklist_item:1,visible:themePage.visible},"Check the identifier in source or tree first. Use key for ArkUI .id. For navigation use act smart=auto steps+assert and the same test_id + checklist_item."],
  "ui.review":["视觉审查 人工评审 复核历史截图",{test_id,checklist_item:2,step:1,requirement:"图标与标题对齐"},"Use the actual test_step for saved evidence. Omit step only for a new live capture. Inspect that original image, then submit only test_id, returned integer review_id, outcome (passed|failed|insufficient) and a non-empty reason. Missing image means insufficient."],
  "ui.test_finish":["结束测试 验收结案 检查遗漏",{test_id,preview:true},"preview=true keeps the record open. Inspect projected_status, checklist_coverage.missing and pending_reviews. After addressing gaps omit preview to close. A review cannot override a failed assertion."], "ui.test_log":["测试日志",{test_id}], "ui.test_export":["测试记录 导出报告 截图",{test_id,directory:"/new/evidence"}],
  "ui_flow.list":["复用路径 已保存流程 匹配回归路径 重复进入页面 查找页面 flow search",{project,query:"设置"},
    "Inspect matches with show. If empty, list without query and check offline. Check the foreground and goal before any gesture. Reuse a matching path only from its intended start. If none fits and project writes are allowed, use ui.act learn_flow on the first pure navigation. Never repeat just to save."],
  "ui_flow.check":["流程体检 检查流程 选择器兼容性 检查录制 旧版流程 迁移预览 flow health positional selectors",{project},
    "Read-only. Inspect invalid files and migration previews offline. Omit repair, even false. Omit smart and wait. Add id and target only to check initial selectors on the live screen."],
  "ui_flow.migrate":["修复旧路线 迁移旧版流程 升级已有操作路径 migrate saved flows",{project,id:"open-settings"},"Offline preview by project, optional id or ids. Inspect fields, review, blocked reasons and original constraints. To apply only authorized ready files repeat the same scope with its review_sha256. Recheck with check and show. Migration never verifies a live destination."],
  "ui_flow.show":["查看操作步骤 流程详情",{project,id:"open-settings"},"Only project and id, no target. Inspect app, restart/attach, every step, variables and final assertion before replay."],
  "ui_flow.replay":["回放已保存路径 重放录制的操作步骤 replay saved flow",{project,target,smart:"auto",id:"open-settings"},
    "After list and show, confirm restart/attach, side effects and variables. Wait on the original job. Check progress, final assertion and goal evidence. No assertion means unverified. For an open checklist pass test_id and checklist_item. repair writes changes."],
  "ui_flow.record":["录制操作路径 开始录制流程",{project,target,id:"open-settings"},"Record an authorized route from launch. End with stop + assert or discard=true. For known steps use ui.act + assert + save_flow."],
  "ui_flow.stop":["结束路径录制 停止录制流程",{project,target,assert:{visible:{key:"settings-page"}}},"Only for a current recording. Use a unique final assertion and verify saved steps."],
  "ui_flow.delete":["删除操作路径",{project,id:"obsolete"}],
  "diagnose.crash":["崩溃日志 闪退 闪退原因 白屏 异常 崩溃堆栈 栈回溯 原生崩溃 ArkTS jscrash cppcrash appfreeze app crash crashed faultlog stacktrace",{file:"/absolute/fault.log"},"Use one offline input (log, file or directory) without device filters. For live crashes use target, bundle, strict=true. Match time, version, process and stack to source. Keep scan.artifact_id from before the retest. After an authorized fix run build_run, reproduce the original path, verify the target and use scan.recheck with the same target and bundle, strict=true and that artifact_id. Omit since_minutes and name for a recheck. Delayed reports can arrive later."],
  "diagnose.build":["编译报错 构建错误诊断",{diagnostics:[{message:"Type mismatch"}]}],"diagnose.stack":["采样栈 离线热点 ArkTS CPU profile JSON hidebug startJsCpuProfiling sample stack hotspots",{file:"/absolute/stacks.txt"},"Supply file or artifact_id. Add project for source mapping. Samples are not CPU time."],"diagnose.symbolize":["符号化 native ELF so 偏移地址 解析函数名",{file:"/absolute/library.so",pc:["00001cb4"],build_id:"<build id>"}],
  "knowledge.search":["查文档 查 API 官方文档 官方说明 官网文档 鸿蒙 API 搜索 知识库 docs",{query:"ArkUI Navigation"}],
  "knowledge.read":["阅读指定文档",{id:"<document_id>"}],"knowledge.update":["更新知识库 离线知识包 检查更新",{check:true}],"knowledge.status":["知识库版本 知识包版本",{check:false}],"knowledge.rollback":["知识库回滚 还原 离线知识包 恢复旧版",{}],
  "skills.compare":["本地技能版本 差异对比 更新预览",{host:"codex",scope:"project",project}],
  "skills.read":["读取技能 工作流指导",{name:"deveco-mcp-workflow"},"Read the built-in by name only. Optional reference selects a listed file. For local project files inspect .agents/skills directly. Use compare with host=codex, scope=project and project, or path."],"skills.list":["内置技能列表",{}],
  "job.release_idle":["释放闲置进程 回收空闲内存 release idle workers",{},"Close idle checker, language server, scan and design browser caches in this process. Active requests, previews and debugging are excluded."],
  "job.metrics":["MCP 太慢 进程内存 空闲会话 工具耗时 工具调用速度 调用慢 统计 错误率 延迟 p50 p95 metrics",{}],"job.wait":["等待任务 等待结果 等待编译完成 running",{job_id,wait:45000},
    "wait is milliseconds. Use wait=45000 with the same job_id while queued or running. Returns immediately on completion. Never resubmit. Inspect status and result, including verdict and coverage for verify. Inspect effects before resuming needs_input."],
  "job.status":["任务状态 查看任务 进度 needs_input",{job_id}],"job.read":["读取日志制品 完整报告 批量看图 既有截图对比 局部裁剪",{artifact_id:"a_0000000000000000"},"Offline. Supply artifact_id or artifact_ids. Optional job_id checks that all artifacts belong to the same job. Omit it for mixed sources. Use gallery first. Read text or JSON using one artifact_id per read. Batch up to 12 missing image artifact_ids per read. Same image/tile in this reply means identical file bytes. images=originals for full images, images=changes for two same-size frames in order. For one image: artifact_id with optional originals or crop {x,y,width,height}, never both. Never replace missing originals with a live capture."],
  "job.resume":["恢复中断任务 继续执行中断的任务",{job_id},"Inspect effects first. Do not resume when resume_blocked is set."],"job.cancel":["取消任务",{job_id}],
  "run.patch":["应用热补丁 热重载 热修复 hot reload HQF",{project,target}],"run.reset_patch":["撤回 移除热修复补丁 恢复原包 reset hot reload",{project,target}],
  "sign.auto":["调试签名 自动签名证书",{project,team}], "sign.sign":["签名安装包",{project,file:"/absolute/unsigned.hap",out:"/absolute/signed.hap"}],
  "sign.verify":["验证签名 HAP 签名校验 验签 有效期 设备白名单 9568322",{file:"/absolute/signed.hap"},
    "For 9568322 add the original target and expected bundle to check the debug allowlist and profile. This cannot prove device trust. Do not switch devices, uninstall or cloud-sign automatically."], "sign.certificates":["证书列表",{team}],
  "sign.devices":["签名设备列表",{team}], "sign.register_device":["注册开发设备 UDID 登记",{team,target}],
  "sign.delete_certificate":["删除证书",{team,id:"<certificate>"}],
  "sign.keypair":["创建密钥对",{out:keystore,keystore_password}], "sign.csr":["生成证书请求",{keystore,keystore_password,out:csr}],
  "sign.certificate_create":["申请证书",{team,csr,name:"Test",out:"/absolute/debug.cer"}],
  "sign.profile_create":["创建签名描述文件",{team,id:"<certificate>",bundle,out:"/absolute/debug.p7b"}],
  "sign.profile_delete":["删除签名描述文件",{team,id:"<profile>"}],
  "auth.login":["登录账户 登录开发者账号 登录华为开发者账号 华为账号登录 开发者登录 developer login", {provider:"developer"}], "auth.status":["登录状态 当前开发者账号",{}],
  "auth.logout":["退出登录 清除凭据 登出 退出开发者账号 退出开发者帐号 退掉",{provider:"developer"}], "auth.teams":["开发者团队列表 开发团队",{}],
  "emulator.list":["模拟器 模拟器列表 虚拟设备",{}], "emulator.start":["启动模拟器 打开模拟器 开机 开起来",{name}], "emulator.stop":["停止模拟器",{name}],
  "emulator.create":["创建模拟器",{name,...image}], "emulator.delete":["删除模拟器",{name}],
  "emulator.images":["镜像列表",{}], "emulator.install_image":["安装镜像",image], "emulator.remove_image":["删除镜像",image],
  "emulator.license":["接受许可协议",{}], "emulator.license_view":["查看许可协议",{}],
  "emulator.scenario":["模拟器传感器 模拟器电量 电量",{name,scenario:"battery",level:25}],
  "project.stop_daemon":["停止构建守护进程 hvigor daemon",{project}],
  "ui.record_receipts":["录屏回执",{}], "ui.record_archive":["归档录屏",{target,name:"example.mp4",reason:"moved device"}],
  "ui.record_restore":["恢复录屏回执",{receipt_id:"<receipt>"}],
  "knowledge.catalog":["知识库目录",{}], "job.list":["任务列表",{}], "job.resources":["设备占用 工程占用 等待资源锁 设备繁忙 资源冲突",{},"Inspect the owner first. Pass the exact resource (project:<absolute path> or device:<connection>) with wait=20000 ms for a snapshot only. Recheck project version and preview before writing, or foreground and screen before input. Never take a live lock or repeat an uncertain action."],
  "job.release_resource":["清除已失效的锁",undefined,"Inspect effects and confirm a dead owner via job.resources. Supply the exact resource and owner_pid. For ui-control, the original connection is needed to verify and remove only its private resources."],
  "skills.export":["导出技能",{path:"/new/skills"}], "skills.install_mcp":["注册 MCP 工具",{host,scope:"project",project}],
  "skills.init":["初始化技能和工具",{host,scope:"project",project}], "skills.search":["技能市场搜索",{query:"ArkUI"}],
  "skills.install":["安装市场技能",{host,name:"example-skill"}], "skills.uninstall":["卸载技能",{host,name:"example-skill"}],
};

// Extra search terms stay out of the host prompt and result summaries.
const keywords: Record<string,string> = {
  "project.build": "编译 构建 打包 打个包 安装包 应用包 只编译 只构建 生成安装包 编译工程 构建工程 编译项目 构建项目",
  "diagnose.build": "编译失败 构建失败 打包失败 编译错误 打包报错",
  "ui_flow.migrate": "修好历史流程 旧版路径迁移 旧路线读不了 批量升级 预览改动 写回",
  "ui.test_start": "建立验收清单 按项验收 记录验收 逐项验证 记录检查 逐项留证 测试计划 checklist",
  "ui.test_finish": "结束验收 漏检 漏项 补验 未完成清单 待审 结束前 关闭测试 finish checklist",
  "ui.review": "审看原图 视觉复核 对应步骤 记录视觉结论 审查图片 review screenshot",
  "code.debug": "打断点 运行中取值 看局部变量 断点命中 读取调用栈 连接调试器 跟踪变量 breakpoint attach debugger",
  "job.resources": "设备被占用 设备忙 锁定资源 等待设备空闲 查看占用 工程被占用 等待工程锁 项目繁忙 device project busy lock",
  "device.compare_perf": "两次测量 掉帧对比 性能前后 前后帧率 改前改后 样本可信度 对照卡顿",
  "run.build_run": "改完复测 增量部署 保留数据 装到真机 热更后回到页面 自动选择部署方式",
  "ui.tree": "控件层级 节点层级 界面层级 组件层级 元素层级 节点树 视图树 列出控件",
  "project.preview": "预览页面 组件预览 多设备预览 电脑渲染 多尺寸布局 自动布局检查 页面布局 首页布局 调整布局 样式 配色 页面效果 深色模式 浅色 深浅色 主题适配 一张图 预览会话 弹窗样式 修改后重放 本地页面 看效果 preview pages dark mode responsive styles",
  "project.verify": "工程验收 自动验证 验证新项目 检查源码 注册页面 变更验证 检查改动 验证受影响 修改影响 影响其他页面 改动后检查 公共组件 检查引用 覆盖范围 输出证据包 verify affected pages edits regression",
  "ui.act": "操作手机 控制手机 控制真机 批量点击 同时采样 长按 长按控件 双击 双击按钮 拖动 滑到顶部 滑到底部 滚动到底 滚动到顶 long press scroll to top 单击 点按 点一下 手势 拖拽 连续点击 依次打开 点开 点进 再点 再打开 再返回 连续操作 点击后检查页面 检查多个页面布局 检查每一步 分步检查 逐步截图 每页留图 异常时截图 沿途 逐步布局 保存操作路径 保存步骤 自动保存导航 复查两次 学习路线 learn_flow device interactions multi-step phone interaction control phone open settings",
  "ui.observe": "只看手机 只看图 看图操作手机 当前画面 手机画面 手机投屏看图 查看截图和控件树 权限弹框 看图点击 像素点击 读取当前屏幕 动态帧 动态画面 动画画面 实时画面 查看当前页面 只看当前页面 控件和截图 当前屏幕状态 只按屏幕 只看屏幕 旧坐标 画面变化 无障碍描述为空 没有文字的图标 看图判断 根据画面 判断下一步 看界面 同意协议 自动授权 授权弹窗 取图失败 截图失败 没有回图 inspect screen observe screen phone screen unlabeled icon",
  "ui.session": "查看会话状态 会话恢复 恢复手机操作 关闭投屏 停止投屏 断开投屏 退出投屏 投屏",
  "device.app": "已安装应用 当前前台应用 查看前台 前台包名 是否在前台 已安装的应用 已安装包 包名列表 安装了哪些应用 installed apps foreground app",
  "ui.assert": "检查目标页 等待出现 检查控件 已到目标页 条件等待 wait for control",
  "ui_flow.list": "再次进入同一页面 反复进入 重复访问 反复走 查找路径 导航路径 之前录过 复用流程 下次复用 流程列表 操作流程 已存路线",
  "ui_flow.replay": "重新执行 再跑 再走 重走 重跑 走一遍 跑一遍 已存路线",
  "ui_flow.show": "流程的步骤 查看流程的步骤 查看已保存流程 核对流程步骤",
  "ui_flow.check": "已有流程 检查已有流程 检查旧流程 检查旧路径 流程迁移 流程是否能回放",
  "job.wait": "继续等 原任务 等原来的任务 等待原任务 长时间等待",
  "sign.verify": "安装签名失败 签名不受信任 调试签名安装失败 安装报错9568322",
  "ui.layout": "当前页面 当前页面布局 真机布局 设备布局 inspect layout device",
  "job.read": "制品 放大 查看制品 读取制品 artifact_id 多图复核 已有截图 历史图片 之前保存 截图总览 截图变化 对比两张截图 放大截图 对比截图 查看保存截图 变化区域 保存的截图 两张图 像素 compare saved screenshots crop zoom differences",
};

const workflows = new Set([
  "run.build_run", "run.deploy", "code.debug", "project.verify", "project.preview", "project.test",
  "project.export_page", "project.import_page", "ui.visual", "ui.layout", "ui.review", "ui.act", "ui.observe",
  "ui_flow.list", "ui_flow.check", "ui_flow.migrate", "ui_flow.replay", "ui.test_start", "ui.test_step", "ui.test_finish",
  "ui.perf", "device.profile", "device.memory", "device.trace", "device.compare_perf", "diagnose.crash", "diagnose.stack", "diagnose.symbolize",
]);

const imageTerms = /截图|看图|画面|原图|图片|已有图|存图|两张图|screenshot|image/i;
function skillFor(id: string, query: string) {
  if ((id === "code.debug" || id === "ui.act") && /cpu|采样/i.test(query)) return "hmos-performance";
  if (id === "job.read" && imageTerms.test(query)) return "hmos-ui-verification";
  if (/^device\.(profile|memory|compare_perf|trace)|^ui\.perf/.test(id)) return "hmos-performance";
  if (/^project\.(export|import)_page|^ui\.visual/.test(id)) return "hmos-design-to-arkui";
  if (id === "ui.test_start" || id === "ui.test_finish") return "hmos-test-design";
  if (/^ui/.test(id)) return "hmos-ui-verification";
  if (/^diagnose\.(crash|stack|symbolize)/.test(id)) return "hmos-runtime-fix-skill";
  if (/^project\.(test|verify)/.test(id)) return "hmos-test-design";
  if (/^code\.|^knowledge\.(search|read)|^project\.preview$/.test(id)) return "hmos-arkui-develop-skill";
  return "deveco-mcp-workflow";
}
const required: Record<string,string> = {
  "project.verify":"project", "project.preview":"project", "project.export_page":"project plan","project.import_page":"project plan",
  "project.create":"project app_name bundle_name","project.testing":"operation","code.impact":"project files","code.lsp":"project op",
  "ui_flow.migrate":"project","ui_flow.record":"id","ui_flow.show":"id","ui_flow.replay":"id","ui_flow.delete":"id","ui.test_start":"plan","ui.test_export":"test_id directory",
  "ui.diagnose":"bundle","device.memory":"memory","device.compare_perf":"before after","device.shell":"command",
  "device.sqlite":"db sql", "device.databases":"bundle", "device.send":"local remote", "device.recv":"remote local",
  "device.file":"operation remote", "ui.form":"form_action", "ui.record_restore":"receipt_id",
  "ui.record_archive":"name reason", "job.release_resource":"resource owner_pid",
  "diagnose.symbolize":"file build_id pc", "code.debug":"op",
  "skills.install_mcp":"host", "skills.init":"host", "skills.search":"query", "skills.install":"name", "skills.uninstall":"name",
  "sign.auto":"project", "sign.sign":"file out", "sign.verify":"file", "sign.delete_certificate":"id",
  "sign.keypair":"out keystore_password", "sign.csr":"keystore keystore_password out",
  "sign.certificate_create":"csr name out", "sign.profile_create":"id out", "sign.profile_delete":"id",
  "emulator.create":"name device_type os_version","emulator.delete":"name","emulator.scenario":"name scenario",
  "emulator.install_image":"device_type os_version","emulator.remove_image":"device_type os_version",
  "skills.read":"name","knowledge.search":"query","knowledge.read":"id",
};
function mandatory(id: string) {
  if (required[id]) return required[id]!.split(" ");
  if (/^(project\.(?!templates)|code\.(?!debug|api_versions))/.test(id)) return ["project"];
  if (/^device\.(app|clipboard|screen|system|font|location|network_sim|playback|scenario|fixture)$/.test(id)) return ["operation"];
  if (/^job\.(wait|status|resume|cancel)$/.test(id)) return ["job_id"];
  if (/^ui\.(review|test_finish|test_step|test_log)$/.test(id)) return ["test_id"];
  return [];
}

function terms(text: string) {
  const words = text.toLowerCase().match(/[a-z0-9]+(?:_[a-z0-9]+)*|[\p{Script=Han}]+/gu) ?? [];
  return words.flatMap(w => {
    if (w.includes("_")) return [w, ...w.split("_")];
    if (/^[a-z0-9]/.test(w) || w.length < 3) return [w];
    return Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2));
  });
}
type Item = { id:string; tool:ToolDef; action:string; tf:Map<string,number>; length:number; phrases:string[] };
let index: ReturnType<typeof createIndex> | undefined;
function createIndex() {
  const df = new Map<string, number>();
  const rows: Item[] = [];
  for (const tool of allTools) {
    if (tool.name === "discover") continue;
    for (const action of Object.keys(tool.params ?? {"":[] })) {
      const id = [tool.name,action].filter(Boolean).join(".");
      const fields = tool.params?.[action] ?? [];
      const title = [guides[id]?.[0] ?? tool.title, keywords[id]].join(" ");
      const words = terms([id,id,title,title,...fields].join(" "));
      const tf = new Map<string,number>();
      for (const word of words) tf.set(word,(tf.get(word) ?? 0)+1);
      for (const word of tf.keys()) df.set(word,(df.get(word) ?? 0)+1);
      const phrases = title.toLowerCase().match(/\p{Script=Han}{2,}|[a-z]{3,}/gu) ?? [];
      rows.push({id,tool,action,tf,length:words.length,phrases});
    }
  }
  return {df,rows,avg:rows.reduce((s,r)=>s+r.length,0)/rows.length, skills:new Set(bundledSkillNames())};
}
// A shared noun ("路径", "任务", "权限") alone must not suggest a mutation.
// Exact tool.action lookup is unaffected. Search is guidance, never authorization.
const intentRequired: Record<string, RegExp> = {
  "ui_flow.record": /录制|录下|\brecord\b/,
  "ui_flow.stop": /停止|结束|保存录制|放弃录制|\bstop\b/,
  "ui_flow.show": /流程|路线|操作步骤|路径|\bflow\b/,
  "ui_flow.migrate": /迁移|修[复好]|升级|批量转换|\bmigrate\b/,
  "device.scenario": /场景|转入后台|授予|撤销权限|\b(?:scenario|grant|revoke)\b/,
  "run.deploy": /部署|安装(?!包)|装到|装[已好上现进]|\b(?:deploy|install)\b/,
  "sign.auto": /签名|证书|\b(?:sign|certificate)\b/,
  "run.uninstall": /卸载|清除数据|\buninstall\b/,
  "job.cancel": /取消|中止|\bcancel\b/,
  "job.resume": /恢复|继续执行|\bresume\b/,
  "auth.logout": /退出.*(?:登录|[账帐]号|认证)|退掉.*[账帐]号|清除凭据|登出|\blog[ -]?out\b/,
  "skills.install_mcp": /(?:注册|配置|安装|接入|\b(?:register|configure|install)\b).*(?:mcp|工具)|mcp.*(?:注册|配置|安装|接入)/,
  "emulator.license": /接受|同意|\baccept\b/,
};

function searchIntent(query: string, rows: ReturnType<typeof createIndex>["rows"]) {
  // Keep an explicit exclusion out of the search without dropping the next clause.
  return query.toLowerCase().replace(/\ba_[0-9a-f]{16}\b/g," artifact_id ").split(/[，,。；;!！?？\n]|\.(?!\w)|(?=只看|只查|只读|只观察|仅查看|仅检查|[只仅]等)/u)
    .map(c => c.trim().replace(/(?:先别|请别|^别(?:用|(?=\s*\w+\.))|不要|(?<!能)不能|暂不|不想|不用|无需|请勿|禁止|避免|^[不别](?:读|安装|卸载|导出)|\b(?:do not|don't|without)\b).*/u,""))
    .filter(c => !/^[不别]/.test(c) || !rows.some(row => row.phrases.some(p => c.startsWith(p, 1))))
    .join(" ").trim();
}

// Only the bundled directory names are indexed. Never read a Skill body to answer discovery.
function namedSkill(intent: string, skills: Set<string>) {
  const explicit = /^skills(?:\.|\s+(?:action=)?)(\w+)\b/.exec(intent)?.[1];
  if (explicit && explicit !== "read") return;
  const tokens = intent.match(/\b[a-z0-9]+(?:-[a-z0-9]+)*\b/g) ?? [];
  const names = [...new Set(tokens.filter(t => skills.has(t) || /^(?:hmos|deveco-mcp)-/.test(t)))];
  const [name] = names;
  if (!name) {
    if ((explicit && /\bname=/.test(intent)) || /(?:读取|查看|阅读|read).*(?:内置|技能|\bskills?\b)\s*[a-z0-9]/.test(intent))
      return { id:"skills.list" };
    return;
  }
  const before = intent.slice(0, intent.indexOf(name));
  if (/(?:用|借助|参考|\buse)\s*$/.test(before)) return;
  if (!explicit && names.every(n => skills.has(n))) {
    if (/对比|比较|差异|本地.*过期|已安装|是否安装|\b(?:compare|installed)\b/.test(intent)) return { id:"skills.compare", args:{names} };
    // A request to read a guide can mention installation, e.g. "read X without installing".
    if (/卸载|\buninstall\b/.test(before)) return { id:"skills.uninstall", args:{name} };
    if (/导出|\bexport\b/.test(before)) return { id:"skills.export", args:{names} };
    if (/安装|\binstall\b/.test(before)) return { id:"skills.install", args:{name} };
  }
  if (!explicit && intent !== name && !/读|查看|查阅|只看|是什么|内置\s*skill|\b(?:read|show)\b/.test(intent)) return;
  return names.length === 1 && skills.has(name) ? { id:"skills.read", args:{name} } : { id:"skills.list" };
}

// A page name may itself contain an action. Prefer the verb about the saved
// route, and never infer execution from a question about compatibility.
function flowIntent(intent: string) {
  const saved = /(?:存|录)(?:好|过|的|制的)|已存|已有|已保存|上次|之前|旧版/.test(intent);
  const route = /流程|路线|(?:导航|操作|保存|录制|旧)的?路径|(?:跳转|导航|操作)脚本|录过|操作步骤|\bflow\b/.test(intent)
    || saved && /操作/.test(intent);
  if (route && /迁移|修[复好]|升级|批量转换|\bmigrate\b/.test(intent) && !/能否|是否|能不能|兼容|可不可以/.test(intent)) return "ui_flow.migrate";
  if (route && /哪些|列出|列一下|清单|有什么|有啥|流程列表|叫什么/.test(intent)) return "ui_flow.list";
  if (route && /能否|是否|能不能|检查|迁移|兼容|失效|失败|报错|过期|体检|校验/.test(intent)) return "ui_flow.check";
  if (route && /步骤|详情|断言/.test(intent) && /查看|看看|核对|列明/.test(intent)) return "ui_flow.show";
  if (route && (/(?:重|重新|再)(?:走|跑|执行)/.test(intent) || saved && /走一遍|跑一遍|执行/.test(intent))) return "ui_flow.replay";
  if (/回放|重放|\breplay\b|repeat .*flow/.test(intent) && !/录屏|录像|视频|预览/.test(intent)) return "ui_flow.replay";
}

function rank(intent: string, limit: number, { rows, df, avg }: ReturnType<typeof createIndex>) {
  const inspectOnly = /(?:只|仅)(?:读|看|想看|查|检查|核对|观察|等)|\bread[ -]?only\b/.test(intent);
  const visual = /(?:仅|只)(?:依据|按|看)(?:屏幕|画面)|旧坐标|画面(?:已经?|发生)变化|(?:无|没(?:有)?)(?:标签|文字|字)|只有图案|看图(?:点击|认|判断)|根据画面|看画面|unlabeled icon/.test(intent);
  const jobWait = /等.{0,12}(?:任务|编译|构建)|(?:编号|任务|构建).{0,24}等(?:待|到|它|结束)/.test(intent);
  // System dialogs require inspecting the foreground before choosing how to proceed.
  const permissionDialog = /(?:权限|授权)弹[窗框]/.test(intent);
  const uiWait = !jobWait && !permissionDialog && /(?:等|直到).{0,24}(?:出现|出来|消失|隐藏|可见|不见|关闭|显示)/.test(intent);
  const checklist = /(?:建立|新建|创建|做|列).{0,8}(?:验收|检查|测试)清单/.test(intent);
  const checkpoints = /沿途|途中|每(?:到)?(?:一|个)?页|各页|各留|每(?:走)?一步/.test(intent) && /截图|留一?[张个]?原?图|截一?张|检查|确认/.test(intent);
  const sequence = (checkpoints || /多步操作|再点|再打开|依次打开|点开|点进|点击后|打开.+后返回|输入.+(?:点|提交)|点.{1,18}(?:输入|填|输个|改成|最后点)/.test(intent)
    || uiWait && /点击|点按|双击|长按/.test(intent))
    && !visual && !permissionDialog && !/失败|闪退|卡死|白屏|崩溃|无响应|报错|看图/.test(intent);
  const tree = /(?:控件|节点|组件|界面|视图|元素|页面)的?(?:树|层级|层次|结构)|(?:控件|节点)信息/.test(intent) && !/源码/.test(intent);
  const treeTool = /截图|画面|截屏/.test(intent) ? "ui.observe" : "ui.tree";
  const flow = checkpoints && !/保存的|录制的|已存|回放/.test(intent) ? undefined : flowIntent(intent);
  const perfPair = /(?:帧率|帧耗时|卡顿|流畅|滑动|掉帧|性能|fps|jank)/.test(intent)
    && /改前|前后|两次|两份|对比|对照|比较|compare|artifact_id.*artifact_id/.test(intent);
  const edits = /改完|改动|改了|修改|变化|变更|受影响/.test(intent);
  const affected = edits && /页面|源码|文件/.test(intent) && /验收|检查|验证|只.{0,9}预览/.test(intent);
  const pngPair = /\.png\b.*\.png\b/.test(intent) || /\bpng\b/.test(intent) && /两张|两份|前后|2张/.test(intent);
  const capture = /截(?:取|一?张|个).*原图|截图并?保存|^(?:保存|重新|新)截图/.test(intent);
  // A navigation, checklist or design task can request originals as evidence along the way.
  const archived = !pngPair && !perfPair && !capture && (!sequence || inspectOnly) && !checkpoints &&
    !/清单|结案|对应步骤|第.{1,4}步|记录视觉结论|test_id|checklist_item|设计稿|导入页面|视觉还原/.test(intent) &&
    /原图|已有图|已存图|两张图|(?:已存|保存的|之前|昨天|历史|上次|已有|留存|两张|artifact_id).*(?:截图|画面|图片|基准图|结果图|变化区域|差异)|(?:截图|图片).*artifact_id|(?:saved|original|existing) (?:screenshots?|images?)/.test(intent);
  // An installation package can be the requested output without a device action.
  const building = /编译|构建|打包|打(?:一?个|份).{0,9}包|(?:生成|编成|输出|出个)\s*(?:安装包|应用包|hap)/.test(intent);
  const deploy = (building || edits && !/已有安装包|现成|已编译/.test(intent)) && /安装(?!包)|装机|装到|部署|启动|并运行|真机|手机上|热更新/.test(intent)
    && !/[别不勿].{0,4}(?:安装|装机|装到|部署|启动|运行)|失败|报错|错误/.test(intent);
  const tokens = new Set(terms(intent));
  // In a query like “启动应用后闪退”, keep both clauses searchable and emphasize the outcome.
  const focus = intent.split(/后(?:发生|出现)?/u).at(-1)!.trimStart();
  const firstWord = /^[a-z]+\b/.exec(focus)?.[0];
  return rows.filter(({id})=>{
    if (archived && /^(?:ui\.|ui_flow\.|run\.)/.test(id)) return false;
    if (intentRequired[id] && !intentRequired[id].test(intent)) return false;
    if ((id === "ui_flow.replay" || id === "ui_flow.migrate") && flow !== id) return false;
    if (building && !deploy && id.startsWith("run.") && !/热重载|热更新|补丁|hot.reload/.test(intent)) return false;
    if (id === "auth.login" && (flow || uiWait || intentRequired["auth.logout"]!.test(intent) || /点|输入|按钮/.test(intent))) return false;
    if (/(?:\.|_)delete(?:_|$)|\.remove_image$/.test(id) && !/删除|移除|\b(?:delete|remove)\b/.test(intent)) return false;
    if (inspectOnly && /^(?:ui\.(?:act|record_start|record_stop)|ui_flow\.(?:delete|record|stop|replay)|device\.scenario|auth\.(?:login|logout)|knowledge\.rollback|run\..+)$/.test(id)) return false;
    return true;
  }).map(row=>{
    // Preserve whole phrases lost by bigram tokenization, especially the leading verb.
    let score = 0;
    for (const phrase of row.phrases) {
      if (/^[a-z]/.test(phrase)) {
        if (phrase === firstWord) score = Math.max(score, 6);
      } else if (focus.startsWith(phrase)) score = Math.max(score, 8 + phrase.length);
      else if (focus.includes(phrase)) score = Math.max(score, phrase.length * 2);
    }
    for (const term of tokens) {
      const count = row.tf.get(term);
      // Preserve an explicit operator or field name even on a larger schema.
      if (count && term.includes("_")) score += 8;
      if (count) score += Math.log((rows.length+1)/(df.get(term)!+0.5))*count*2.2/(count+1.2*(0.25+0.75*row.length/avg));
    }
    // An intermediate action can precede the final condition ("点开…后确认…").
    if (row.id === "ui.test_start" && checklist) score += 30;
    if (row.id === "ui.act" && sequence) score += 22;
    if (row.id === "device.compare_perf" && perfPair) score += 30;
    if (row.id === "project.verify" && affected && !deploy) score += 22;
    if (row.id === "ui.assert" && uiWait) {
      if (sequence && !inspectOnly) score *= 0.5;
      else score += 18;
    }
    if (tree && row.id === treeTool) score += 18;
    if (row.id === flow || row.id === "job.wait" && jobWait || row.id === "ui.screenshot" && capture) score += 22;
    if (row.id === "job.read" && archived) score += 22;
    if (row.id === "run.build_run" && deploy && !jobWait) score += 32;
    if (row.id === "project.build" && building && !deploy && !jobWait && !/失败|报错|错误|诊断|签名/.test(intent)) score += 10;
    if (row.id === "project.preview" && /(?:本地|电脑|预览).*(?:尺寸|屏幕|大屏|小屏)/.test(intent)) score += 12;
    if (row.id === "ui.visual" && pngPair) score += 22;
    if (row.id === "ui.observe" && (visual || permissionDialog) && !pngPair) score += 18;
    if (row.id === "diagnose.crash" && /闪退|崩溃|白屏/.test(focus)) score += 12;
    return {row,score};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id)).slice(0,limit).map(r=>r.row);
}

function debugExample(op: string) {
  if (op === "attach" || op === "start") return { op, project, target };
  const session = { op, session_id: "<session_id>" };
  if (op === "break_add") return { ...session, file, line: 12 };
  if (["break_enable","break_disable","break_remove"].includes(op)) return { ...session, query: "<breakpointId>" };
  if (op === "set") return { ...session, symbol: "count", query: "1" };
  if (op === "eval") return { ...session, query: "count" };
  return session;
}

function imagePairExample(intent: string) {
  if (!imageTerms.test(intent)) return;
  const changes = /变化|差异|对比|比较|compare|changes|diff/.test(intent);
  const pair = /两张|两幅|前后|2张|两个\s*artifact_id|artifact_id.*artifact_id|\btwo\b|images=changes/.test(intent);
  if (!pair && !(changes && /(?:screenshots|images)\b/.test(intent))) return;
  return { artifact_ids:["a_0000000000000000","a_1111111111111111"], images:changes ? "changes" : "originals" };
}

export function discover(query:string, limit:number, detail = false) {
  const catalog = index ??= createIndex();
  // A misplaced field still asks about the named action. Only accept field tokens
  // from that tool here so a second action or a natural-language goal stays searchable.
  const intent = searchIntent(query, catalog.rows);
  const serverOnly = /\bserver_only\b|(?:\bmcp|\bserver|服务端)[ ._-]*(?:server\s*)?(?:版本|构建(?:标识|编号|指纹|号|id)|version\b|build[ _-]?id\b)|\bversion of (?:the )?(?:deveco )?mcp\b/.test(intent);
  const requested = namedSkill(intent, catalog.skills);
  // A negative suffix must not redirect a named observation to the input operation owning a field.
  // Never turn a negated write into an exact match by stripping its qualifier.
  const lookup = /^ui(?:\.|\s+(?:action=)?)(?:observe|find|tree|assert|inspector|windows|displays)\b/.test(intent) ? intent : query;
  const q = lookup.trim().toLowerCase().replace(/^(\w+)\s+(?:action=)?(?=\w+(?:\s|$))/,"$1.");
  const [id, ...fields] = q.split(/[\s,，]+/);
  const requestedId = requested?.id ?? (serverOnly ? "doctor" : undefined);
  const exact = catalog.rows.find(row => requestedId ? row.id === requestedId : row.id === id && fields.every(field => {
    const key = /^(\w+)(?:=[\w.-]+)?$/.exec(field)?.[1];
    return !!key && Object.values(row.tool.params ?? {}).some(keys => keys.includes(key));
  }));
  const ranked = exact ? [exact] : rank(intent, limit, catalog);
  const matches = ranked.map(({id,tool,action},i)=>{
    const [purpose,sample,note] = guides[id] ?? [tool.title];
    if (i > 0 && !detail) return { id, purpose };
    const operationKey = id === "code.debug" ? "op=" : "operation=";
    const ops = exact && (id === "code.debug" || id === "device.app") ? fields.filter(f => f.startsWith(operationKey)) : [];
    let op = ops.length === 1 ? ops[0]!.slice(operationKey.length) : undefined;
    if (!exact && id === "device.app" && /前台|\bforeground\b/.test(intent)) op = "foreground";
    const skill = id === "skills.read" && requested?.args?.name ? requested.args.name : skillFor(id,intent);
    const imagePair = id === "job.read" && imagePairExample(intent);
    let args = sample;
    if (requested?.args) args = { ...sample, ...requested.args };
    if (id === "code.debug" && op && debugContract(op)) args = debugExample(op);
    if (imagePair) args = imagePair;
    if (id === "device.app" && op === "foreground") args = { target, operation:op };
    if (id === "doctor" && serverOnly) args = { server_only:true };
    const schema = actionSchema(tool,action,mandatory(id),detail,op);
    return { id, tool:tool.name, action:action||undefined, purpose, skill,
      ...(i === 0 && (workflows.has(id) || imagePair) && catalog.skills.has(skill) &&
        { skill_read:{ tool:"skills", action:"read", name:skill } }), note,
      example:args && action ? { action, ...args } : args,
      ...(exact || detail ? { inputSchema:schema } : { required:schema.required }) };
  });
  return { profile, matches, ...(!matches.length ? {hint:"Try an English tool.action or shorter keywords."} : {}) };
}
