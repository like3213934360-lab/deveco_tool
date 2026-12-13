import { allTools } from "../tools/index.js";
import { actionSchema, packExample, profile } from "../tools/contracts.js";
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
  "project.templates":["项目模板列表",{}], "project.create":["创建新项目",{project,app_name:"Example",bundle_name:bundle}], "project.clean":["清理构建缓存",{project}],
  "project.sync":["同步依赖 ohpm install dependencies", {project}],
  "project.build":["编译构建打包 无需先检查 build compile hap", {project,wait:20000}],
  "project.test":["本地单元测试 仪器测试 hypium local instrument test",{project,kind:"local"},"Instrument uninstalls the app. Explicit data reset consent required."],
  "project.testing":["DevEco Testing 服务稳定性测试",{operation:"services"}], "project.verify":["工程验收 测试计划 输出证据包 regression verify",{project,plan:"/absolute/plan.json",output:"/new/evidence"}],
  "project.export_page":["本地 HTML 设计稿 转换 ArkUI 导出还原 dark light theme",{project,plan:"/absolute/design.json"},"HTML needs source.viewport {width,height}. Omit output for a summary. Export to a new directory, review candidate_page, then export arkts_plan to another new directory for the import plan."],
  "project.import_page":["导入页面 ArkTS 预览",{project,plan:"/absolute/import.json"},"Review preview before apply."],
  "run.build_run":["编译安装到手机 部署后回到页面 部署后返回页面 真机部署运行 启动 自动热更新 deploy build and run",{project,target,wait:20000},"Already checks edits. Revisit via then_flow after checking ui_flow show. Verify flow.passed separately."],
  "run.deploy":["部署已有安装包 不重新编译 install existing package",{project,target}],
  "run.launch":["打开已安装应用 launch",{project,target}], "run.stop":["停止应用",{project,target}], "run.uninstall":["卸载应用 清除数据",{project,target}],
  "code.map":["工程结构 项目画像 模块依赖 文件目录 页面概览 codebaseMap overview",{project}],
  "code.query":["工程代码搜索 查找符号 资源引用 调用方 谁调用 codebaseQuery reference callers",{project,query:"Index"},"Pass query for symbol/resource or text for literal. include_code adds declarations and resource values. Static matches need LSP confirmation."],
  "code.impact":["修改影响范围 依赖关系 回归推荐 受影响文件 blast radius",{project,files}],
  "code.lsp":["语言服务 精确签名 SDK 签名 SDK signature 定义 类型 引用 调用层级 索引进度 hover definition symbols clangd",{project,op:"hover",file,symbol:"Index"}],
  "code.lsp_restart":["重启语言服务",{project,language:"arkts"}], "code.debug":["断点调试 变量 堆栈 debugger",{op:"status"}],
  "code.check":["仅静态检查 语法错误 ArkTS C++",{project,files}], "code.lint":["代码风格检查 linter",{project}],
  "code.origin":["来源定位 git blame",{project,key:"settings"}], "code.api_scan":["兼容性扫描 SDK 升级 API",{project}], "code.api_versions":["API 版本",{}],
  "device.profile":["冷启动太慢 冷启动性能分析 首帧耗时 启动慢 CPU 热点 真机采集内存 快照 堆快照 原生分配 内存采集 snapshot allocation cold start",{bundle,target},"Cold launch can restart the app. For memory collection pass capture=snapshot or allocation."],
  "device.compare_perf":["性能优化前后对比 比较两次滑动 冷启动 compare performance",{before:"a_0000000000000000",after:"a_1111111111111111"}],
  "device.profiler":["性能工具能力 缓存统计 profiler describe cache",{operation:"info"}],
  "device.memory":["离线内存分析 可疑泄漏 句柄 火焰图 heap leak mem-analyzer",{memory:{kind:"jsleak",inputs:["/absolute/snapshot.rawheap"]}}],
  "device.list":["设备列表 已连接手机 hdc targets",{}], "device.info":["设备信息 屏幕分辨率 系统型号",{target}],
  "device.log":["设备日志 hilog 排查日志",{target,bundle,level:"E"}],
  "device.sqlite":["数据库查询 SQL RDB",{target,bundle,db:"app.db",sql:"SELECT name FROM sqlite_master LIMIT 5"}], "device.databases":["列出应用数据库",{target,bundle}],
  "device.trace":["系统跟踪 hitrace",{target,seconds:3,categories:["ace"]}], "device.shell":["只读命令 查看设备文件 列出目录 读取文件 hdc shell ls cat",{target,command:"uname -a"}], "device.file":["设备文件存在 删除 exists delete",{target,operation:"exists",remote}],
  "device.recv":["从设备接收文件 下载 pull",{target,local,remote}], "device.send":["发送文件 上传到设备 push",{target,local,remote}],
  "device.location":["模拟定位 GPS",{target,operation:"set",latitude:1.3,longitude:103.8}], "device.network_sim":["弱网模拟 断网 网络延迟",{target,operation:"status"}], "device.clipboard":["剪贴板",{target,operation:"read"}],
  "device.app":["应用包管理",{target,operation:"list"}], "device.screen":["屏幕控制 旋转",{target,operation:"status"}], "device.system":["系统设置",{target,operation:"timezone"}], "device.font":["字体大小",{target,operation:"info",local:"/absolute/test.ttf"}],
  "device.playback":["媒体播放",{target,operation:"list"}], "device.scenario":["权限场景",{target,operation:"background"}], "device.fixture":["数据库测试数据",{target,operation:"prepare",bundle,module:"entry",db:"test.db",rows:[{status:"pending"}]}],
  "ui.tree":["控件树 页面元素 组件树 快照短引用 layout tree",{target,refs:true}],
  "ui.inspector":["ArkUI Inspector 组件源码行 页面源码位置 debugLine",{target,depth:4},"Source lines need API 26+ and a debug_line build."],
  "ui.find":["查找多个控件 批量定位元素 selector",{target,selectors:[selector,{text:"确定"}]}],
  "ui.act":["点击滑动 手势 输入文本 拖拽 连续操作 批量交互 click tap swipe",{target,steps:[{op:"click",selector}],assert:{visible:{key:"settings-page"}}},"Use fresh selectors or one current ref. Check stopped_at before continuing."],
  "ui.assert":["控件可见 断言 等待出现 校验隐藏",{target,visible:selector}],
  "ui.observe":["观察当前界面 截图加控件",{target}], "ui.screenshot":["截屏 截图保存",{target,format:"png"}],
  "ui.windows":["窗口列表",{target}], "ui.displays":["显示器 刷新率 屏幕密度 VPR",{target,all:true}], "ui.diagnose":["界面诊断 现场证据",{target,bundle}],
  "ui.perf":["快速连续滑动 掉帧 帧率 流畅 列表滚动性能 卡顿 jank scroll fps fling",{target,steps:[swipe],repeat:3},"Use coordinates and speed measured for the screen. Verify actual motion and coverage."],
  "ui.layout":["布局检查 遮挡重叠 折叠屏 多设备 平板 适配",{target}], "ui.visual":["视觉检查 视觉对比 还原评分 图片差异 基线",{reference_image:"/absolute/reference.png",candidate_image:"/absolute/candidate.png"}],
  "ui.form":["桌面卡片 清点",{target,bundle,form_action:"inventory"}],
  "ui.record_start":["开始录屏 视频",{target}], "ui.record_stop":["结束录屏 MP4 保存视频",{target}], "ui.record_status":["录屏状态",{target}],
  "ui.test_start":["交互验收 测试会话 创建检查清单",{target,plan:"打开设置，确认主题选项可见"}],
  "ui.test_step":["测试步骤 检查项",{test_id:"<test_id>",op:"click",selector}],
  "ui.review":["视觉审查 人工评审",{test_id,requirement:"图标与标题对齐"}], "ui.test_finish":["结束测试",{test_id}], "ui.test_log":["测试日志",{test_id}], "ui.test_export":["测试记录 导出报告 截图",{test_id,directory:"/new/evidence"}],
  "ui_flow.list":["复用路径 已保存流程 匹配回归路径 查找页面 flow search",{project,query:"设置"}],
  "ui_flow.show":["查看操作步骤 流程详情",{project,id:"open-settings"}],
  "ui_flow.replay":["回放已保存路径 重复进入页面",{project,target,id:"open-settings"},"Check start, steps, assertions and variables before replay."],
  "ui_flow.record":["录制操作路径",{project,target,id:"open-settings"}],"ui_flow.stop":["保存操作路径",{project,target,assert:{visible:selector}}],"ui_flow.delete":["删除操作路径",{project,id:"obsolete"}],
  "diagnose.crash":["崩溃日志 闪退 白屏 异常 崩溃堆栈 栈回溯 原生崩溃 ArkTS jscrash cppcrash appfreeze crash faultlog stacktrace",{file:"/absolute/fault.log"},"Use one offline input (log, file or directory) without device filters. For live crashes use target and bundle instead."],
  "diagnose.build":["编译报错 构建错误诊断",{diagnostics:[{message:"Type mismatch"}]}],"diagnose.stack":["采样栈",{file:"/absolute/stacks.txt"}],"diagnose.symbolize":["符号化 native ELF so 偏移地址",{file:"/absolute/library.so",pc:["00001cb4"],build_id:"<build id>"}],
  "knowledge.search":["查文档 查 API 查询官方文档 官网文档 鸿蒙 API 搜索 知识库 docs",{query:"ArkUI Navigation"}],
  "knowledge.read":["阅读官方文档",{id:"<document_id>"}],"knowledge.update":["更新知识库",{check:true}],"knowledge.status":["知识库版本",{check:false}],"knowledge.rollback":["回滚知识库",{}],
  "skills.compare":["本地技能版本 差异对比 更新预览",{host:"codex",scope:"project",project}],
  "skills.read":["读取技能 工作流指导",{name:"deveco-mcp-workflow"}],"skills.list":["内置技能列表",{}],
  "job.metrics":["MCP 太慢 工具耗时 工具调用速度 调用慢 统计 错误率 延迟 p50 p95 metrics",{}],"job.wait":["等待任务",{job_id,wait:30000}],
  "job.status":["任务状态 进度",{job_id}],"job.read":["读取日志制品 完整报告",{artifact_id:"a_0000000000000000"}],
  "job.resume":["恢复中断任务",{job_id},"Inspect effects first."],"job.cancel":["取消任务",{job_id}],
  "hot_reload.apply":["应用热补丁 热重载",{project,target}],"hot_reload.reset":["恢复原包",{project,target}],
  "sign.auto":["自动签名证书",{project,team}], "sign.sign":["签名安装包",{project,file:"/absolute/unsigned.hap",out:"/absolute/signed.hap"}],
  "sign.verify":["验证签名",{file:"/absolute/signed.hap"}], "sign.certificates":["证书列表",{team}],
  "sign.devices":["签名设备列表",{team}], "sign.register_device":["注册开发设备",{team,target}],
  "sign.delete_certificate":["删除证书",{team,id:"<certificate>"}],
  "sign.keypair":["创建密钥对",{out:keystore,keystore_password}], "sign.csr":["生成证书请求",{keystore,keystore_password,out:csr}],
  "sign.certificate_create":["申请证书",{team,csr,name:"Test",out:"/absolute/debug.cer"}],
  "sign.profile_create":["创建签名描述文件",{team,id:"<certificate>",bundle,out:"/absolute/debug.p7b"}],
  "sign.profile_delete":["删除签名描述文件",{team,id:"<profile>"}],
  "auth.login":["登录账户 登录开发者帐号 开发者登录 developer login", {provider:"developer"}], "auth.status":["登录状态",{}],
  "auth.logout":["退出登录清除凭据",{provider:"developer"}], "auth.teams":["开发者团队列表",{}],
  "emulator.list":["模拟器列表",{}], "emulator.start":["启动模拟器",{name}], "emulator.stop":["停止模拟器",{name}],
  "emulator.create":["创建模拟器",{name,...image}], "emulator.delete":["删除模拟器",{name}],
  "emulator.images":["镜像列表",{}], "emulator.install_image":["安装镜像",image], "emulator.remove_image":["删除镜像",image],
  "emulator.license":["接受许可协议",{}], "emulator.license_view":["查看许可协议",{}],
  "emulator.scenario":["传感器 电量模拟",{name,scenario:"battery",level:25}],
  "hot_reload.stop_daemon":["停止构建守护进程",{project}],
  "ui.record_receipts":["录屏回执",{}], "ui.record_archive":["归档录屏",{target,name:"example.mp4",reason:"moved device"}],
  "ui.record_restore":["恢复录屏回执",{receipt_id:"<receipt>"}],
  "knowledge.catalog":["知识库目录",{}], "job.list":["任务列表",{}], "job.resources":["资源锁占用",{}],
  "job.release_resource":["清除已失效的锁",undefined,"Inspect effects and confirm a dead owner via job.resources. Supply the exact resource and owner_pid."],
  "skills.export":["导出技能",{path:"/new/skills"}], "skills.install_mcp":["注册 MCP 工具",{host,scope:"project",project}],
  "skills.init":["初始化技能和工具",{host,scope:"project",project}], "skills.search":["技能市场搜索",{query:"ArkUI"}],
  "skills.install":["安装市场技能",{host,name:"example-skill"}], "skills.uninstall":["卸载技能",{host,name:"example-skill"}],
};

function skillFor(id: string) {
  if (/^device\.(profile|memory|compare_perf|trace)|^ui\.perf/.test(id)) return "hmos-performance";
  if (/^project\.(export|import)_page|^ui\.visual/.test(id)) return "hmos-design-to-arkui";
  if (/^ui/.test(id)) return "hmos-ui-verification";
  if (/^diagnose\.(crash|stack|symbolize)/.test(id)) return "hmos-runtime-fix-skill";
  if (/^project\.(test|verify)/.test(id)) return "hmos-test-design";
  if (/^code\.|^knowledge\.(search|read)/.test(id)) return "hmos-arkui-develop-skill";
  return "deveco-mcp-workflow";
}
const required: Record<string,string> = {
  "project.verify":"project plan output", "project.export_page":"project plan","project.import_page":"project plan",
  "project.create":"project app_name bundle_name","project.testing":"operation","code.impact":"project files","code.lsp":"project op",
  "ui_flow.record":"id","ui_flow.show":"id","ui_flow.replay":"id","ui_flow.delete":"id","ui.test_start":"plan","ui.test_export":"test_id directory",
  "ui.diagnose":"bundle","device.memory":"memory","device.compare_perf":"before after","device.shell":"command",
  "device.sqlite":"db sql", "device.databases":"bundle", "device.send":"local remote", "device.recv":"remote local",
  "device.file":"operation remote", "ui.form":"form_action", "ui.record_restore":"receipt_id",
  "ui.record_archive":"name reason", "job.release_resource":"resource owner_pid",
  "diagnose.stack":"file", "diagnose.symbolize":"file build_id pc", "code.debug":"op",
  "skills.install_mcp":"host", "skills.init":"host", "skills.search":"query", "skills.install":"name", "skills.uninstall":"name",
  "sign.auto":"project", "sign.sign":"file out", "sign.verify":"file", "sign.delete_certificate":"id",
  "sign.keypair":"out keystore_password", "sign.csr":"keystore keystore_password out",
  "sign.certificate_create":"csr name out", "sign.profile_create":"id out", "sign.profile_delete":"id",
  "emulator.create":"name device_type os_version","emulator.delete":"name","emulator.scenario":"name scenario",
  "emulator.install_image":"device_type os_version","emulator.remove_image":"device_type os_version",
  "skills.read":"name","knowledge.search":"query","knowledge.read":"id","job.read":"artifact_id",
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
  const words = text.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  return words.flatMap(w=>/^[a-z0-9]/.test(w) || w.length < 3 ? [w] : Array.from({ length:w.length-1 },(_,i)=>w.slice(i,i+2)));
}
type Item = { id:string; tool:ToolDef; action:string; tf:Map<string,number>; length:number };
let index: ReturnType<typeof createIndex> | undefined;
function createIndex() {
  const df = new Map<string, number>();
  const rows: Item[] = [];
  for (const tool of allTools) {
    if (tool.name === "discover") continue;
    for (const action of Object.keys(tool.params ?? {"":[] })) {
      const id = [tool.name,action].filter(Boolean).join(".");
      const fields = tool.params?.[action] ?? [];
      const title = guides[id]?.[0] ?? tool.title;
      const words = terms([id,id,title,title,...fields].join(" "));
      const tf = new Map<string,number>();
      for (const word of words) tf.set(word,(tf.get(word) ?? 0)+1);
      for (const word of tf.keys()) df.set(word,(df.get(word) ?? 0)+1);
      rows.push({id,tool,action,tf,length:words.length});
    }
  }
  return {df,rows,avg:rows.reduce((s,r)=>s+r.length,0)/rows.length};
}
export function discover(query:string, limit:number, detail = false) {
  const {rows,df,avg} = index ??= createIndex();
  const q = query.trim().toLowerCase().replace(/\s+(?:action=)?(?=\w+$)/,".");
  const tokens = new Set(terms(query));
  const exact = rows.find(r=>r.id===q);
  const ranked = exact ? [exact] : rows.map(row=>{
    let score = 0;
    for (const term of tokens) {
      const count = row.tf.get(term);
      if (count) score += Math.log((rows.length+1)/(df.get(term)!+0.5))*count*2.2/(count+1.2*(0.25+0.75*row.length/avg));
    }
    return {row,score};
  }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.row.id.localeCompare(b.row.id)).slice(0,limit).map(r=>r.row);
  const matches = ranked.map(({id,tool,action},i)=>{
    const [purpose,sample,note] = guides[id] ?? [tool.title];
    const schema = actionSchema(tool,action,mandatory(id));
    return { id, tool:tool.name, action:action||undefined, purpose, skill:skillFor(id), note,
      example:sample ? packExample(schema.properties,action ? {action,...sample} : sample) : undefined,
      ...(i===0||detail ? { inputSchema:schema } : {}) };
  });
  return { profile, matches, ...(!matches.length ? {hint:"Try an English tool.action or shorter keywords."} : {}) };
}
