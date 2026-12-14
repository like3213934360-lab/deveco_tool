import { temporaryDirectory } from "../support/workspace.mjs";
// Actual LSP framing and pooled document synchronization against an offline language-server fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { buildFixture, importFixture } from "../support/bundle.mjs";
import { once } from "node:events";

const root = path.resolve(import.meta.dirname, "../.."), work = temporaryDirectory("deveco-lsp-");
process.env.DEVECO_STATE_DIR = path.join(work,"state");
const server = path.join(work,"server.cjs"), trace = path.join(work,"started"), bundle = path.join(work, "deveco-lsp-tests.mjs");
fs.writeFileSync(server, String.raw`#!/usr/bin/env node
const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(trace)},'started\n');fs.appendFileSync(${JSON.stringify(trace+'.pids')},process.pid+'\n');let buffer=Buffer.alloc(0);const docs=new Map();
const send=(m)=>{const body=Buffer.from(JSON.stringify({jsonrpc:'2.0',...m}));process.stdout.write(Buffer.concat([Buffer.from('Content-Length: '+body.length+'\r\n\r\n'),body]))};
process.stdin.on('data',chunk=>{buffer=Buffer.concat([buffer,chunk]);for(;;){const h=buffer.indexOf('\r\n\r\n');if(h<0)return;const n=Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0,h).toString())[1]);if(buffer.length<h+4+n)return;const m=JSON.parse(buffer.subarray(h+4,h+4+n));buffer=buffer.subarray(h+4+n);
if(m.method==='initialize'){if(process.argv.some(x=>x.startsWith('--compile-commands-dir='))&&!m.params.initializationOptions.clangdFileStatus)throw new Error("missing file status option");const mode=fs.existsSync(${JSON.stringify(trace+'.mode')})?fs.readFileSync(${JSON.stringify(trace+'.mode')},'utf8'):'';if(mode==='hang')continue;if(mode==='error')send({id:m.id,error:{code:-32000,message:'initialize rejected'}});else send({id:m.id,result:{capabilities:mode==='pull'?{diagnosticProvider:{}}:{}}})}
else if(m.method==='initialized')send({method:'aceProject/onModuleInitFinish',params:{}});
else if(m.method==='workspace/symbol')send({id:m.id,result:[]});
else if(m.method==='textDocument/signatureHelp'){
 const text=docs.get(m.params.textDocument.uri);
 send({id:m.id,result:text.includes('INVALID')?{signatures:[{label:3}]}:text.includes('NULL')?null:{signatures:[]}});
}
else if(m.method==='textDocument/hover'){
 fs.appendFileSync(${JSON.stringify(trace+'.hover')},'request\n');
 if(docs.get(m.params.textDocument.uri)?.includes('HOVER_FAIL'))send({id:m.id,error:{code:-32001,message:'hover unavailable'}});
 else if(docs.get(m.params.textDocument.uri)?.includes('BAD_HOVER'))send({id:m.id,result:{contents:'{"info":['}});
 else send({id:m.id,result:{contents:'@syscap SystemCapability.Test'}});
}
else if(m.method==='textDocument/references')send({id:m.id,result:[]});
else if(m.method==='textDocument/didOpen'||m.method==='textDocument/didChange'){
 const d=m.params.textDocument, text=d.text??m.params.contentChanges[0].text;docs.set(d.uri,text);
 if(d.languageId==='cpp')send({method:'textDocument/clangd.fileStatus',params:{uri:d.uri,state:'idle'}});
 const publish=(version,items)=>send({method:'textDocument/publishDiagnostics',params:{uri:d.uri,...(version===undefined?{}:{version}),diagnostics:items}});
 const errors=[{range:{start:{line:0,character:0},end:{line:0,character:1}},severity:1,message:'current source error'}];
 if(text.includes('SILENT'))continue;
 if(text.includes('STALE')){publish(d.version-1,[]);setTimeout(()=>publish(d.version,errors),30)}
 else publish(text.includes('UNVERSIONED')?undefined:d.version,text.includes('ERROR')?errors:[]);
 }else if(m.method==='textDocument/diagnostic'){
 fs.appendFileSync(${JSON.stringify(trace+'.pull')},'request\n');
 const text=docs.get(m.params.textDocument.uri);
 if(text.includes('PULL_FAIL')||text.includes('NO_METHOD'))send({id:m.id,error:{code:text.includes('PULL_FAIL')?-32001:-32601,message:'fixture pull rejection'}});
 else send({id:m.id,result:text.includes('INCOMPLETE')?{}:{items:[]}});
}
else if(m.method==='shutdown')send({id:m.id,result:null});else if(m.method==='exit'){
 const mode=fs.existsSync(${JSON.stringify(trace+'.exit-mode')})?fs.readFileSync(${JSON.stringify(trace+'.exit-mode')},'utf8'):'';
 if(mode==='delay')setTimeout(()=>process.exit(0),200);else if(mode!=='hang')process.exit(0);
}
}});`);
const m = await importFixture(bundle, {stdin:{contents:`export {lsp,cppCheck,restartLsp,lspStatus} from './src/domains/code.ts';export {verifyDeviceApis,summarizeVerified} from './src/domains/syscap.ts';export {killAll,spawnManaged} from './src/core/proc.ts';export {LspClient} from './src/core/lsp-client.ts';`,resolveDir:root},plugins:[{name:'offline-sdk',setup(b){
  b.onResolve({filter:/toolchain\.js$/},()=>({path:'toolchain',namespace:'fixture'}));
  b.onResolve({filter:/arktsModules\.js$/},()=>({path:'modules',namespace:'fixture'}));
  b.onLoad({filter:/.*/,namespace:'fixture'},a=>({contents:a.path==='modules'?`export const arktsInitializationOptions=()=>({});`:`export const sdkInfo=()=>({});export const toolchain=()=>({sdk:${JSON.stringify(work)}});export const component=(name)=>name==='node'?${JSON.stringify(process.execPath)}:${JSON.stringify(server)};export const toolCommand=()=>{throw new Error('unexpected SDK command')};`}));
}}]});
const signal = new AbortController().signal;
after(async()=>{await m.restartLsp(work);m.killAll();fs.rmSync(bundle,{force:true});fs.rmSync(work,{recursive:true,force:true})});
const source=(name,text)=>{const file=path.join(work,name);fs.writeFileSync(file,text);return file};
const diagnostics=(files,abort=signal)=>m.lsp({project:work,action:'diagnostics',files},abort);

test('oversized explicit diagnostics fail before starting an SDK process',async()=>{
  await assert.rejects(m.cppCheck(work,Array.from({length:21},(_,i)=>`bad-${i}.cpp`),signal),{code:'INVALID_INPUT'});
  assert.equal(fs.existsSync(trace),false);
});
test('every accepted file is checked, including an error in the last file',async()=>{
  const files=Array.from({length:20},(_,i)=>source(`File${i}.ets`,i===19?'ERROR':'clean'));
  const r=await diagnostics(files);assert.equal(r.errors,1);assert.equal(r.diagnostics[0].file,'File19.ets');
});
test('status never launches an SDK, and a confirmed ArkTS module index is observable', async()=>{
  await m.restartLsp(work);
  const traceContents=()=>fs.existsSync(trace)?fs.readFileSync(trace,'utf8'):undefined;
  const before=traceContents();
  assert.ok(m.lspStatus(work).servers.every(s=>s.phase==='not_started'));
  assert.equal(traceContents(),before);
  const result=await m.lsp({project:work,action:'workspace_symbols',query:'x'},signal);
  assert.equal(result.partial,false);
  assert.equal(m.lspStatus(work,'arkts').servers[0].phase,'modules_loaded');
});

test('clangd file readiness and initialization never imply a complete index', {skip:process.platform==='win32'}, async()=>{
  fs.chmodSync(server,0o700);
  const db=source('compile_commands.json','[]');
  try {
    const file=source('Native.cpp','int sum();');
    const result=await m.lsp({project:work,action:'references',file,line:1,column:5},signal);
    assert.equal(result.partial,true);
    assert.equal(result.server.initialized,true);
    assert.equal(result.server.background_index,false);
    assert.equal(result.server.indexed,false);
    assert.equal(result.server.last_file.state,'idle');
    assert.equal(m.lspStatus(work,'cpp').servers[0].phase,'file_index');
    assert.equal((await m.lsp({project:work,action:'workspace_symbols',query:'sum',language:'cpp'},signal)).partial,true);
  } finally {await m.restartLsp(work,'cpp');fs.rmSync(db)}
  assert.equal(m.lspStatus(work,'cpp').servers[0].phase,'not_started');
});

test('old versions and late unversioned diagnostics cannot certify changed code',async()=>{
  const file=source('Changing.ets','clean');assert.equal((await diagnostics([file])).errors,0);
  fs.writeFileSync(file,'STALE ERROR');assert.equal((await diagnostics([file])).errors,1);
  fs.writeFileSync(file,'UNVERSIONED');await assert.rejects(diagnostics([file],AbortSignal.timeout(200)),{name:'TimeoutError'});
  fs.writeFileSync(file,'SILENT');await assert.rejects(diagnostics([file]),{code:'EVIDENCE_MISSING'});
  assert.equal(fs.existsSync(trace+'.pull'),false,"a server without diagnosticProvider must never receive pull requests");
});

test("advertised diagnostic pulls cannot degrade to a successful push on protocol or server errors",async()=>{
  await m.restartLsp(work);
  fs.writeFileSync(trace+'.mode','pull');
  try {
    const file=source('Pull.ets','clean');
    assert.equal((await diagnostics([file])).errors,0);
    for (const [value,code] of [['PULL_FAIL','LSP_ERROR'],['NO_METHOD','CAPABILITY_UNAVAILABLE'],['INCOMPLETE','LSP_PROTOCOL_ERROR']]) {
      fs.writeFileSync(file,value);
      await assert.rejects(diagnostics([file]),{code});
    }
    assert.equal(fs.readFileSync(trace+'.pull','utf8').trim().split('\n').length,4);
  } finally {
    await m.restartLsp(work);
    fs.rmSync(trace+'.mode');
  }
});

test('malformed and oversized LSP messages reject pending calls and terminate the owned process', async () => {
  for (const frame of ['Content-Length: 4\r\n\r\nnull', 'Content-Length: 999999999\r\n\r\n', 'x'.repeat(8200)]) {
    const child = m.spawnManaged({ file: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(frame)});setInterval(()=>{},1000)`] });
    const exited = once(child, 'exit'), client = new m.LspClient(child);
    await assert.rejects(client.request('probe', {}, 3000), { code: 'LSP_PROTOCOL_ERROR' });
    await exited;
    await assert.rejects(client.request('after', {}), { code: 'LSP_EXITED' });
  }
});

test('LSP close waits for process and pipe closure, including forced termination', {timeout:10000}, async () => {
  for (const mode of ['delay','hang']) {
    fs.writeFileSync(trace+'.exit-mode',mode);
    const child=m.spawnManaged({file:process.execPath,args:[server],cwd:work});
    let closed=false;const exited=once(child,'close').then(()=>{closed=true});
    const client=new m.LspClient(child);
    try {
      await Promise.all([client.close(),client.close()]);
      assert.equal(closed,true,'close must not leave the project directory held by its child');
    } finally {child.kill('SIGKILL');await exited;fs.rmSync(trace+'.exit-mode')}
  }
});


test('failed and cancelled LSP initialization terminates owned children and releases sessions',async()=>{
  await m.restartLsp(work);
  for(const mode of ['error','hang','error']) {
    fs.writeFileSync(trace+'.mode',mode);const controller=new AbortController();
    const request=diagnostics([source('Init.ets','clean')],controller.signal);
    let timer;if(mode==='hang')timer=setTimeout(()=>controller.abort(),200);
    try{await assert.rejects(request, mode==='error'?/initialize rejected/:/Cancel|abort/i)}finally{clearTimeout(timer)}
    const pid=Number(fs.readFileSync(trace+'.pids','utf8').trim().split('\n').at(-1));
    await new Promise(r=>setTimeout(r,100));assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  }
  fs.rmSync(trace+'.mode');assert.equal((await diagnostics([source('Init.ets','clean')])).errors,0);
});

test('LSP sessions distinguish products and restart closes every product session',async()=>{
  await m.restartLsp(work);
  const profile=path.join(work,'build-profile.json5');fs.writeFileSync(profile,JSON.stringify({app:{products:[{name:'default'},{name:'watch'}]},modules:[]}));
  const started=()=>fs.readFileSync(trace,'utf8').trim().split('\n').length, before=started();
  const file=source('Product.ets','clean');
  try {
    await m.lsp({project:work,product:'default',action:'diagnostics',file},signal);
    await m.lsp({project:work,product:'watch',action:'diagnostics',file},signal);
    await m.lsp({project:work,action:'diagnostics',file},signal);
    assert.equal(started()-before,2);
    await m.restartLsp(work);await m.lsp({project:work,product:'watch',action:'diagnostics',file},signal);assert.equal(started()-before,3);
  } finally {await m.restartLsp(work);fs.rmSync(profile)}
});

test('serve-lsp frames exit, reports invalid input and cleans descendants after parent exit', {timeout:18000,skip:process.platform==='win32'}, async()=>{
  const {spawn,execFileSync}=await import('node:child_process'), cli=path.join(work,'cli.mjs'), serverFile=path.join(work,'proxy-server.cjs'), pidFile=path.join(work,'proxy-grandchild.pid');
  const descendant="process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));console.log('ready');setInterval(()=>{},1000)";
  fs.writeFileSync(serverFile,"require('node:child_process').spawn(process.execPath,['-e',"+JSON.stringify(descendant)+","+JSON.stringify(pidFile)+"],{stdio:'inherit'});process.stdin.resume();process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)");
  await buildFixture(cli, {entryPoints:[path.join(root,'src/cli.ts')],plugins:[{name:'lsp-command',setup(b){
    b.onResolve({filter:/domains\/code\.js$/},a=>a.importer.endsWith('/cli.ts')?{path:'command',namespace:'fixture'}:undefined);
    b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const lspCommand=()=>({file:'+JSON.stringify(process.execPath)+',args:['+JSON.stringify(serverFile)+'],cwd:'+JSON.stringify(work)+'})'}));
  }}]});
  for(const mode of ['fragmented-exit','sigterm','invalid']){
    const child=spawn(process.execPath,[cli,'serve-lsp','--project',work],{stdio:['pipe','pipe','pipe']});let error='';child.stderr.on('data',b=>error+=b);const result=once(child,'exit');
    const timer=setTimeout(()=>child.kill('SIGKILL'),5000);
    try{
      await once(child.stdout,'data');
      if(mode==='fragmented-exit'){
        const body=JSON.stringify({jsonrpc:'2.0',method:'exit'}),split=body.indexOf('exit')+2;
        child.stdin.write('Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body.slice(0,split));
        await new Promise(r=>setTimeout(r,100));child.stdin.write(body.slice(split));
      }else if(mode==='sigterm')child.kill('SIGTERM');else child.stdin.write('Content-Length: 1\r\n\r\nx');
      const [code]=await result;assert.equal(code,mode==='invalid'?1:0,error);
      const pid=Number(fs.readFileSync(pidFile,'utf8'));
      const alive=()=>{try{return !execFileSync('ps',['-o','stat=','-p',String(pid)],{encoding:'utf8'}).trim().startsWith('Z')}catch{return false}};
      for(let i=0;i<50&&alive();i++)await new Promise(r=>setTimeout(r,20));assert.equal(alive(),false,mode);
    }finally{clearTimeout(timer);child.kill('SIGKILL');if(fs.existsSync(pidFile)){try{process.kill(Number(fs.readFileSync(pidFile)),'SIGKILL')}catch(e){if(e.code!=='ESRCH')throw e}}}
  }
});

test('syscap failures group by SDK path and cause, preserving counts and retrying on the next verification', async () => {
  const definitions = path.join(work, 'default/openharmony/ets/api/device-define');
  fs.mkdirSync(definitions, { recursive: true });
  const sdkFile = path.join(definitions, 'default.json');
  fs.writeFileSync(sdkFile, '{}');
  fs.writeFileSync(path.join(definitions, 'tablet.json'), '{}');
  const project = { root: work, modules: [
    { root: path.join(work, 'phone'), deviceTypes: ['default'] },
    { root: path.join(work, 'tablet'), deviceTypes: ['tablet'] },
  ] };
  for (const mod of project.modules) fs.mkdirSync(mod.root);
  source('phone/Page.ets', 'foo()\n'.repeat(12));
  source('tablet/Page.ets', 'foo()');
  source('phone/Fail.ets', 'HOVER_FAIL');
  const calls = Array.from({ length: 12 }, (_, i) => ({ file: 'phone/Page.ets', line: i + 1, column: 1, api: 'foo' }));
  const failed = await m.verifyDeviceApis(project, [
    ...calls, { ...calls[0], file: 'tablet/Page.ets' }, { ...calls[0], file: 'phone/Fail.ets' },
    { ...calls[0], file: 'unknown/Page.ets' },
  ], signal);
  const result = m.summarizeVerified(failed, 3, 10, 2);
  assert.equal(result.unverified, 15);
  assert.equal(result.verification_error_count, 14);
  assert.equal(result.verification_errors.length, 3);
  assert.equal(result.unguarded_calls, 0);
  const [phone, tablet, hover] = result.verification_errors;
  assert.equal(phone.count, 12);
  assert.equal(phone.details.file, sdkFile);
  assert.equal(phone.details.cause.message, 'Invalid SysCaps array');
  assert.deepEqual(phone.at, ['phone/Page.ets:1:1 (foo)', 'phone/Page.ets:2:1 (foo)']);
  assert.equal(phone.more_locations, 10);
  assert.equal(tablet.details.file, path.join(definitions, 'tablet.json'));
  assert.match(hover.message, /hover unavailable/);
  const limited = m.summarizeVerified(failed, 3, 1, 2);
  assert.equal(limited.more_verification_errors, 2);
  assert.equal(limited.verification_error_count, 14);
  fs.writeFileSync(sdkFile, '{');
  const changed = await m.verifyDeviceApis(project, [calls[0]], signal);
  assert.equal(m.summarizeVerified({ ...failed, unverified: [...failed.unverified, ...changed.unverified] }, 0).verification_errors.length, 4);
  fs.writeFileSync(sdkFile, JSON.stringify({ SysCaps: ['SystemCapability.Test'] }));
  const fixed = m.summarizeVerified(await m.verifyDeviceApis(project, calls, signal), 0);
  assert.equal(fixed.compiler_false_positives, 12);
  assert.equal(fixed.verification_errors, undefined);
});

test('malformed structured hover fails before displaying documentation', async () => {
  const file = source('BadHover.ets', 'BAD_HOVER');
  await assert.rejects(m.lsp({ project: work, action: 'hover', file, line: 1, column: 2 }, signal), { code: 'LSP_PROTOCOL_ERROR' });
});

test("empty signatures stay empty and malformed replies cannot turn hover text into a signature", async () => {
  const count = () => fs.existsSync(trace + ".hover") ? fs.statSync(trace + ".hover").size : 0;
  const before = count();
  const signature = text => m.lsp({ project:work, action:"signature", file:source("Sig.ets", text), line:1, column:1 }, signal);
  for (const text of ["empty()", "NULL()"]) assert.deepEqual((await signature(text)).signatures, []);
  await assert.rejects(signature("INVALID()"), {code:"LSP_PROTOCOL_ERROR"});
  assert.equal(count(), before);
});
