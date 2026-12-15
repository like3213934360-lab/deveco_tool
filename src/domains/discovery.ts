import { allTools } from "../tools/index.js";
import { actionSchema, profile } from "../tools/contracts.js";
import type { ToolDef } from "../registry.js";

type Args = Record<string, unknown>;
const project = "/absolute/project", target = "<device>", bundle = "com.example.app", job_id = "<job_id>";
const file = "entry/src/main/ets/pages/Index.ets", files = [file];
const swipe = { op:"swipe", x:480, y:1500, x2:480, y2:300, speed:10000 };
const selector = { key:"settings" };
const test_id = "<test_id>", team = "<team>", name = "TestPhone", host = "codex";
const remote = "/data/local/tmp/example.txt", local = "/absolute/example.txt";
const image = { device_type:"phone", os_version:"<installed version>" };
const keystore = "/absolute/debug.p12", keystore_password = "<secret>", csr = "/absolute/debug.csr";

// Editorial vocabulary only. Contracts, operation names and executable validation come from the registry.
const guides: Record<string, [string, Args?, string?]> = {
  doctor:["环境检查 工具链 设备连接 SDK 安装 是否可用 environment setup", {project}],
  "project.info":["项目工程信息 产品 模块 SDK 版本", {project}],
  "project.entries":["应用入口 卡片声明 ability extension 表单", {project}],
  "project.templates":["项目模板列表 模板 scaffold",{}], "project.create":["创建新项目 新建工程",{project,app_name:"Example",bundle_name:bundle}], "project.clean":["清理构建缓存 清理产物 clean",{project}],
  "project.sync":["同步依赖 ohpm install dependencies", {project}],
  "project.build":["编译构建打包 无需先检查 build compile hap", {project,wait:20000}],
  "project.test":["本地单元测试 仪器测试 设备测试签名预检 hypium local instrument test",{project,kind:"local"},"instrument_check verifies both packages offline. instrument requires explicit data reset consent."],
  "project.testing":["DevEco Testing 服务稳定性测试",{operation:"services"}],
  "project.verify":["新工程检查 增量验收 测试计划 受影响页面 regression",{project},"Local diagnostics + registered pages. Limit with files or changed_only + base. Check result.verdict and coverage. Custom plan: reviewed JSON."],
  "project.preview":["ArkUI 本地预览 多页面预览 主题 尺寸 改码刷新 Previewer",{project,page:"pages/Index",images:"overview"},"Batch variants [{id,page,theme,device}] per build. Use session=refresh + session_id after edits (≤10 steps). Tap by Button id or x/y. Component samples need previewData: string."],
  "project.export_page":["本地 HTML 设计稿 转换 ArkUI 页面还原 导出 dark light theme",{project,plan:"/absolute/design.json"},"HTML needs source.viewport {width,height}. section=screens lists frames. source.screen isolates one frame. source.scroll opts one clipped #id or .class into native scrolling. Omit output for a summary. Export to a new directory, review candidate_page, then export arkts_plan to another new directory for the import plan."],
  "project.import_page":["导入页面 ArkTS 导入预览",{project,plan:"/absolute/import.json"},"Review preview before apply."],
  "run.build_run":["编译安装 构建并运行 部署后回到页面 部署后返回页面 运行应用 真机部署运行 启动 自动热更新 deploy build and run",{project,target,wait:20000},"Already checks edits. Revisit via then_flow after checking ui_flow show. Flow failure stops the job before the final assertion."],
  "run.deploy":["部署已有安装包 打好 装到手机 HAP 已编译 install existing package",{project,target}],
  "run.launch":["打开已安装应用 启动应用 launch",{project,target}], "run.stop":["停止应用 停止运行 关闭应用 stop",{project,target}], "run.uninstall":["卸载应用 清除数据",{project,target}],
  "code.map":["工程结构 项目画像 模块依赖 文件目录 页面概览 codebaseMap overview",{project}],
  "code.query":["工程代码搜索 查找符号 资源引用 调用方 谁调用 codebaseQuery reference callers",{project,query:"Index"},"Pass query for symbol/resource or text for literal. include_code adds declarations and resource values. Static matches need LSP confirmation."],
  "code.impact":["改动 影响范围 影响 依赖关系 受影响文件 回归推荐 blast radius",{project,files},"Lists candidates only. Test affected pages via project.verify with files."],
  "code.lsp":["语言服务 精确声明 精确签名 SDK 签名 SDK signature 定义 类型 引用 调用层级 索引进度 hover definition symbols clangd",{project,op:"hover",file,symbol:"Index"}],
  "code.lsp_restart":["重启语言服务",{project,language:"arkts"}], "code.debug":["断点调试 变量 堆栈 debugger 调试会话 实时采样 调试器采样 cpu_profile",{op:"status"},"Use cpu_profile for a running main thread. For UI steps pass this debug session as ui.act cpu_session."],
  "code.check":["仅静态检查 语法错误 ArkTS C++",{project,files}], "code.lint":["代码风格检查 linter",{project}],
  "code.origin":["来源定位 git blame",{project,key:"settings"}], "code.api_scan":["兼容性扫描 SDK 升级 API",{project}], "code.api_versions":["API 版本",{}],
  "device.profile":["冷启动太慢 冷启动性能分析 首帧耗时 启动慢 CPU 热点 真机采集内存 快照 堆快照 原生分配 内存采集 snapshot allocation cold start",{bundle,target},"Cold launch can restart the app. cpu=false selects trace only. For memory collection pass capture=snapshot or allocation."],
  "device.compare_perf":["性能优化前后对比 比较两次滑动 冷启动 compare performance",{before:"a_0000000000000000",after:"a_1111111111111111"}],
  "device.profiler":["性能工具能力 缓存统计 profiler describe cache",{operation:"info"}],
  "device.memory":["离线内存分析 可疑泄漏 句柄 火焰图 heap leak mem-analyzer",{memory:{kind:"jsleak",inputs:["/absolute/snapshot.rawheap"]}}],
  "device.capabilities":["设备能力探测 可用性预检 硬件采样 support probes",{target},"Read-only binary, CPU event and display checks. No capture, launch or gesture."],
  "device.list":["设备列表 列出设备 连接手机 在线设备 鸿蒙手机 hdc targets",{}], "device.info":["设备信息 屏幕分辨率 系统型号",{target}],
  "device.log":["设备日志 hilog 排查日志",{target,bundle,level:"E"}],
  "device.sqlite":["数据库查询 SQL RDB",{target,bundle,db:"app.db",sql:"SELECT name FROM sqlite_master LIMIT 5"}], "device.databases":["列出应用数据库 结构指纹 schema digest",{target,bundle}],
  "device.trace":["系统跟踪 hitrace",{target,seconds:3,categories:["ace"]}], "device.shell":["只读命令 查看设备文件 列出目录 读取文件 hdc shell ls cat",{target,command:"uname -a"}], "device.file":["设备文件存在 删除 exists delete",{target,operation:"exists",remote}],
  "device.recv":["接收文件 从设备下载 拉回 导出到电脑 pull",{target,local,remote}], "device.send":["发送文件 传文件 上传到设备 文件推送 push",{target,local,remote}],
  "device.location":["模拟定位 GPS",{target,operation:"set",latitude:1.3,longitude:103.8}], "device.network_sim":["弱网 断网 网速 网络延迟",{target,operation:"status"}], "device.clipboard":["剪贴板",{target,operation:"read"}],
  "device.app":["应用包管理",{target,operation:"list"}], "device.screen":["屏幕控制 旋转",{target,operation:"status"}], "device.system":["系统设置",{target,operation:"timezone"}], "device.font":["字体大小",{target,operation:"info",local:"/absolute/test.ttf"}],
  "device.playback":["媒体播放",{target,operation:"list"}], "device.scenario":["权限场景",{target,operation:"background"}], "device.fixture":["数据库测试数据",{target,operation:"prepare",bundle,module:"entry",db:"test.db",rows:[{status:"pending"}]}],
  "ui.tree":["控件树 界面树 UI树 页面元素 组件树 快照短引用 layout tree",{target,refs:true}],
  "ui.inspector":["ArkUI Inspector 组件源码行 页面源码位置 按钮源码 代码行号 debugLine",{target,depth:4},"Source lines need API 26+ and a debug_line build."],
  "ui.find":["查找多个控件 批量定位元素 selector",{target,selectors:[selector,{text:"确定"}]}],
  "ui.act":["点击 滑动 输入文本 连续操作 智能操作 批量交互 多页巡检 关键帧 click tap swipe",{target,smart:"auto",steps:[{op:"click",selector}],assert:{visible:{key:"settings-page"}},selectors:[{key:"theme"},{key:"language"}]},"Prefer smart=auto. Only pass grant for explicit user authorization of bundle, permission and scope. Use selector.key for ArkUI .id(). selector.state=covered explains modal overlap. Check action_completed and text_observation. Batch steps + assert. For layout add zero-based checkpoints, screenshots=all for every frame. Inspect stopped_at."],
  "ui.assert":["控件可见 是否可见 是否存在 断言 等待出现 显示 失败断言 校验隐藏",{target,visible:selector}],
  "ui.session":["投屏会话 暂停 接管 交还 断线恢复 停止 浏览器实时投屏 browser takeover",{session_op:"show",session_id:"38cd3875-37d6-4313-8224-fc97ab0c67df"},"Use the actual session_id. Find a running task with status and its exact target. show returns a single-use loopback URL. interactive=true enables explicit takeover. Release then resume only after checking progress. stop closes the stream."],
  "ui.observe":["观察当前界面 截图加控件 只读 视频流 无标签图标 关键帧 HOScrcpy",{target,smart:"frame"},"Without smart: screenshot and tree. smart=frame starts read-only, returns a live JPEG or job_id to wait. Use the matching session_id and frame_id for a single gesture in image pixels. Stop the session after use."], "ui.screenshot":["截屏 截图 保存画面",{target,format:"png"}],
  "ui.windows":["窗口列表",{target}], "ui.displays":["显示器 刷新率 屏幕密度 VPR",{target,all:true}], "ui.diagnose":["界面诊断 现场证据",{target,bundle}],
  "ui.perf":["快速连续滑动 掉帧 帧率 流畅 列表滚动性能 卡顿 jank scroll fps fling",{target,steps:[swipe],repeat:3},"Use coordinates and speed measured for the screen. Verify actual motion and coverage."],
  "ui.layout":["布局检查 布局异常源码定位 遮挡重叠 越界 文字裁切 系统栏 状态栏 手势条 占位文本 点击区域 折叠屏 多设备 平板 适配",{target},"bar_checks checks system bands. text_checks flags placeholders. state_checks asserts per form or fold state."], "ui.visual":["视觉检查 视觉对比 截图基准 还原评分 图片差异 基线",{reference_image:"/absolute/reference.png",candidate_image:"/absolute/candidate.png"}],
  "ui.form":["桌面卡片 清点 系统卡片声明 FormMgr",{target,bundle,form_action:"inventory"},"platform reads providers and storage by bundle without touching the launcher. inventory observes desktop pages."],
  "ui.record_start":["开始录屏 视频",{target}], "ui.record_stop":["结束录屏 MP4 保存视频",{target}], "ui.record_status":["录屏状态",{target}],
  "ui.test_start":["交互验收 测试会话 创建检查清单",{target,plan:"打开设置，确认主题选项可见"}],
  "ui.test_step":["测试步骤 检查项",{test_id:"<test_id>",op:"click",selector}],
  "ui.review":["视觉审查 人工评审 复核历史截图",{test_id,requirement:"图标与标题对齐"},"Use step for existing evidence. Omit to capture live."], "ui.test_finish":["结束测试",{test_id}], "ui.test_log":["测试日志",{test_id}], "ui.test_export":["测试记录 导出报告 截图",{test_id,directory:"/new/evidence"}],
  "ui_flow.list":["复用路径 已保存流程 匹配回归路径 查找页面 flow search",{project,query:"设置"}],
  "ui_flow.check":["流程体检 检查流程 选择器兼容性 检查录制 脆弱路径 flow health positional selectors",{project},"Read-only. Supply id and target to check initial selectors on one screen."],
  "ui_flow.show":["查看操作步骤 流程详情",{project,id:"open-settings"}],
  "ui_flow.replay":["回放已保存路径 重放 录制的操作步骤 重复进入页面",{project,target,smart:"auto",id:"open-settings"},"Check start, steps, assertions and variables before replay."],
  "ui_flow.record":["录制操作路径",{project,target,id:"open-settings"}],"ui_flow.stop":["保存操作路径",{project,target,assert:{visible:selector}}],"ui_flow.delete":["删除操作路径",{project,id:"obsolete"}],
  "diagnose.crash":["崩溃日志 闪退 闪退原因 白屏 异常 崩溃堆栈 栈回溯 原生崩溃 ArkTS jscrash cppcrash appfreeze app crash crashed faultlog stacktrace",{file:"/absolute/fault.log"},"Use one offline input (log, file or directory) without device filters. For live crashes use target and bundle instead."],
  "diagnose.build":["编译报错 构建错误诊断",{diagnostics:[{message:"Type mismatch"}]}],"diagnose.stack":["采样栈 离线热点 ArkTS CPU profile JSON hidebug startJsCpuProfiling sample stack hotspots",{file:"/absolute/stacks.txt"},"Supply file or artifact_id. Add project for source mapping. Samples are not CPU time."],"diagnose.symbolize":["符号化 native ELF so 偏移地址 解析函数名",{file:"/absolute/library.so",pc:["00001cb4"],build_id:"<build id>"}],
  "knowledge.search":["查文档 查 API 官方文档 官方说明 官网文档 鸿蒙 API 搜索 知识库 docs",{query:"ArkUI Navigation"}],
  "knowledge.read":["阅读指定文档",{id:"<document_id>"}],"knowledge.update":["更新知识库 离线知识包 检查更新",{check:true}],"knowledge.status":["知识库版本 知识包版本",{check:false}],"knowledge.rollback":["知识库回滚 还原 离线知识包 恢复旧版",{}],
  "skills.compare":["本地技能版本 差异对比 更新预览",{host:"codex",scope:"project",project}],
  "skills.read":["读取技能 工作流指导",{name:"deveco-mcp-workflow"}],"skills.list":["内置技能列表",{}],
  "job.release_idle":["释放闲置进程 回收空闲内存 release idle workers",{},"Close idle checker, language server, scan and design browser caches in this process. Active requests, previews and debugging are excluded."],
  "job.metrics":["MCP 太慢 进程内存 空闲会话 工具耗时 工具调用速度 调用慢 统计 错误率 延迟 p50 p95 metrics",{}],"job.wait":["等待任务 等待结果 running",{job_id,wait:30000}],
  "job.status":["任务状态 查看任务 进度 needs_input",{job_id}],"job.read":["读取日志制品 完整报告 批量看图 既有截图对比 局部裁剪",{artifact_id:"a_0000000000000000"},"Offline. artifact_ids for overview, images=changes for two same-size frames in order, artifact_id + crop {x,y,width,height} in pixels."],
  "job.resume":["恢复中断任务",{job_id},"Inspect effects first."],"job.cancel":["取消任务",{job_id}],
  "run.patch":["应用热补丁 热重载 热修复 hot reload HQF",{project,target}],"run.reset_patch":["撤回 移除热修复补丁 恢复原包 reset hot reload",{project,target}],
  "sign.auto":["调试签名 自动签名证书",{project,team}], "sign.sign":["签名安装包",{project,file:"/absolute/unsigned.hap",out:"/absolute/signed.hap"}],
  "sign.verify":["验证签名 HAP 签名校验 有效性",{file:"/absolute/signed.hap"}], "sign.certificates":["证书列表",{team}],
  "sign.devices":["签名设备列表",{team}], "sign.register_device":["注册开发设备 UDID 登记",{team,target}],
  "sign.delete_certificate":["删除证书",{team,id:"<certificate>"}],
  "sign.keypair":["创建密钥对",{out:keystore,keystore_password}], "sign.csr":["生成证书请求",{keystore,keystore_password,out:csr}],
  "sign.certificate_create":["申请证书",{team,csr,name:"Test",out:"/absolute/debug.cer"}],
  "sign.profile_create":["创建签名描述文件",{team,id:"<certificate>",bundle,out:"/absolute/debug.p7b"}],
  "sign.profile_delete":["删除签名描述文件",{team,id:"<profile>"}],
  "auth.login":["登录账户 登录开发者账号 开发者登录 developer login", {provider:"developer"}], "auth.status":["登录状态 当前开发者账号",{}],
  "auth.logout":["退出登录 清除凭据 登出 退出开发者帐号 退掉",{provider:"developer"}], "auth.teams":["开发者团队列表 开发团队",{}],
  "emulator.list":["模拟器 模拟器列表 虚拟设备",{}], "emulator.start":["启动模拟器 打开模拟器 开机 开起来",{name}], "emulator.stop":["停止模拟器",{name}],
  "emulator.create":["创建模拟器",{name,...image}], "emulator.delete":["删除模拟器",{name}],
  "emulator.images":["镜像列表",{}], "emulator.install_image":["安装镜像",image], "emulator.remove_image":["删除镜像",image],
  "emulator.license":["接受许可协议",{}], "emulator.license_view":["查看许可协议",{}],
  "emulator.scenario":["模拟器传感器 模拟器电量 电量",{name,scenario:"battery",level:25}],
  "project.stop_daemon":["停止构建守护进程 hvigor daemon",{project}],
  "ui.record_receipts":["录屏回执",{}], "ui.record_archive":["归档录屏",{target,name:"example.mp4",reason:"moved device"}],
  "ui.record_restore":["恢复录屏回执",{receipt_id:"<receipt>"}],
  "knowledge.catalog":["知识库目录",{}], "job.list":["任务列表",{}], "job.resources":["资源锁占用",{}],
  "job.release_resource":["清除已失效的锁",undefined,"Inspect effects and confirm a dead owner via job.resources. Supply the exact resource and owner_pid. For ui-control, the original connection is needed to verify and remove only its private resources."],
  "skills.export":["导出技能",{path:"/new/skills"}], "skills.install_mcp":["注册 MCP 工具",{host,scope:"project",project}],
  "skills.init":["初始化技能和工具",{host,scope:"project",project}], "skills.search":["技能市场搜索",{query:"ArkUI"}],
  "skills.install":["安装市场技能",{host,name:"example-skill"}], "skills.uninstall":["卸载技能",{host,name:"example-skill"}],
};

// Extra search terms stay out of the host prompt and result summaries.
const keywords: Record<string,string> = {
  "project.preview": "预览页面 组件预览 多设备预览 电脑渲染 多尺寸布局 自动布局检查 页面布局 首页布局 调整布局 样式 配色 页面效果 深色模式 浅色 深浅色 主题适配 一张图 预览会话 弹窗样式 修改后重放 本地页面 看效果 preview pages dark mode responsive styles",
  "project.verify": "工程验收 自动验证 验证新项目 检查源码 注册页面 变更验证 检查改动 验证受影响 修改影响 影响其他页面 改动后检查 公共组件 检查引用 覆盖范围 输出证据包 verify affected pages edits regression",
  "ui.act": "批量点击 同时采样 单击 点按 点一下 手势 拖拽 连续点击 点击后检查页面 检查多个页面布局 检查每一步 分步检查 逐页检查 逐步截图 异常时截图 沿途 逐步布局 device interactions",
  "ui.layout": "当前页面 真机布局 设备布局 inspect layout device",
  "job.read": "制品 放大 查看制品 读取制品 artifact_id 多图复核 已有截图 历史图片 之前保存 截图总览 截图变化 对比两张截图 放大截图 对比截图 变化区域 保存的截图 两张图 像素 compare saved screenshots crop zoom differences",
};

function skillFor(id: string) {
  if (/^device\.(profile|memory|compare_perf|trace)|^ui\.perf/.test(id)) return "hmos-performance";
  if (/^project\.(export|import)_page|^ui\.visual/.test(id)) return "hmos-design-to-arkui";
  if (/^ui/.test(id)) return "hmos-ui-verification";
  if (/^diagnose\.(crash|stack|symbolize)/.test(id)) return "hmos-runtime-fix-skill";
  if (/^project\.(test|verify)/.test(id)) return "hmos-test-design";
  if (/^code\.|^knowledge\.(search|read)|^project\.preview$/.test(id)) return "hmos-arkui-develop-skill";
  return "deveco-mcp-workflow";
}
const required: Record<string,string> = {
  "project.verify":"project", "project.preview":"project", "project.export_page":"project plan","project.import_page":"project plan",
  "project.create":"project app_name bundle_name","project.testing":"operation","code.impact":"project files","code.lsp":"project op",
  "ui_flow.record":"id","ui_flow.show":"id","ui_flow.replay":"id","ui_flow.delete":"id","ui.test_start":"plan","ui.test_export":"test_id directory",
  "ui.session":"session_id","ui.diagnose":"bundle","device.memory":"memory","device.compare_perf":"before after","device.shell":"command",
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
  return {df,rows,avg:rows.reduce((s,r)=>s+r.length,0)/rows.length};
}
function rank(query: string, limit: number, { rows, df, avg }: ReturnType<typeof createIndex>) {
  // Keep an explicit exclusion out of the search without dropping the next clause.
  const intent = query.toLowerCase().replace(/\ba_[0-9a-f]{16}\b/g," artifact_id ").split(/[，,。；;.!！?？\n]/u)
    .map(c => c.trim().replace(/(?:先别|不要|暂不|不想|不用|无需|请勿|禁止|避免|\b(?:do not|don't|without)\b).*/u,""))
    .filter(c => !/^[不别]/.test(c) || !rows.some(row => row.phrases.some(p => c.startsWith(p, 1))))
    .join(" ").trim();
  const tokens = new Set(terms(intent));
  // In a query like “启动应用后闪退”, keep both clauses searchable and emphasize the outcome.
  const focus = intent.split(/后(?:发生|出现)?/u).at(-1)!.trimStart();
  const firstWord = /^[a-z]+\b/.exec(focus)?.[0];
  return rows.map(row=>{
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
    return {row,score};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id)).slice(0,limit).map(r=>r.row);
}

export function discover(query:string, limit:number, detail = false) {
  const catalog = index ??= createIndex();
  const q = query.trim().toLowerCase().replace(/\s+(?:action=)?(?=\w+$)/,".");
  const exact = catalog.rows.find(r=>r.id===q);
  const ranked = exact ? [exact] : rank(query, limit, catalog);
  const matches = ranked.map(({id,tool,action},i)=>{
    const [purpose,sample,note] = guides[id] ?? [tool.title];
    if (i > 0 && !detail) return { id, purpose };
    const schema = actionSchema(tool,action,mandatory(id),detail);
    return { id, tool:tool.name, action:action||undefined, purpose, skill:skillFor(id), note,
      example:sample && action ? { action, ...sample } : sample,
      ...(exact || detail ? { inputSchema:schema } : { required:schema.required }) };
  });
  return { profile, matches, ...(!matches.length ? {hint:"Try an English tool.action or shorter keywords."} : {}) };
}
