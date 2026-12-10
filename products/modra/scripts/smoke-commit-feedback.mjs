import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec=promisify(execFile);
const scratch=await mkdtemp(join(tmpdir(),'modra-commit-feedback-'));
const session=`modra-commit-feedback-${randomUUID()}`;
const service=spawn(process.execPath,['dist/index.js'],{
  cwd:fileURLToPath(new URL('../apps/server/',import.meta.url)),
  env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',
    MODRA_PROJECT_ROOT:join(scratch,'projects'),MODRA_API_KEYS_FILE:join(scratch,'keys.json')},
  stdio:['ignore','pipe','inherit']
});
const serviceExited=once(service,'exit');
const browser=(...args)=>exec('agent-browser',['--session',session,'--args','--use-mock-keychain',
  '--allowed-domains','127.0.0.1',...args],{timeout:35_000});
const click=name=>browser('find','role','button','click','--name',name,'--exact');
const wait=text=>browser('wait','--text',text);
const waitFor=expression=>browser('wait','--fn',expression);
const sameVersion=async(path,revision,key='revision')=>assert.equal((await read(path))[key],revision);
const delayFailure=Promise.withResolvers();
let proxy;
let backend;
let browserStarted=false;
const failures=new Set();
const staleSnapshots=new Map();
const writes=[];
let delayPath;
let markDelayed;
const respondWithFailure=res=>res.writeHead(503,{'content-type':'application/json'})
  .end(JSON.stringify({error:'隔离验证：读请求失败'}));
async function read(path,body){
  const response=await fetch(backend+path,{signal:AbortSignal.timeout(8000),
    ...(body&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  assert.ok(response.ok,`${path}: ${response.status}`);
  return response.json();
}

try{
  for await(const line of createInterface({input:service.stdout})){
    const [,url]=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line)??[];
    if(url){backend=url;break;}
  }
  assert.ok(backend,'Modra did not start');
  const project=await read('/api/projects',{name:'恢复验证'});
  const second=await read('/api/projects',{name:'另一项目'});
  const path=`/api/projects/${project.id}`;
  proxy=createServer((req,res)=>{
    const pathname=new URL(req.url,backend).pathname;
    if(req.method==='GET'&&pathname===delayPath){
      delayPath=undefined;
      markDelayed();
      void delayFailure.promise.then(()=>respondWithFailure(res));
      return;
    }
    if(req.method==='GET'&&failures.has(pathname)){
      respondWithFailure(res);return;
    }
    if(req.method==='GET'&&staleSnapshots.has(pathname)){
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(staleSnapshots.get(pathname)));
      return;
    }
    if(req.method==='POST'||req.method==='DELETE')writes.push(`${req.method} ${pathname}`);
    const upstream=request(backend+req.url,{method:req.method,headers:req.headers},reply=>{
      res.writeHead(reply.statusCode,reply.headers);
      reply.pipe(res);
    });
    res.once('close',()=>upstream.destroy());
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
    req.pipe(upstream);
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  browserStarted=true;
  await browser('open',`http://127.0.0.1:${proxy.address().port}`);
  await waitFor('document.querySelector(".project-switcher select")?.options.length===2');
  await browser('select','select[aria-label="切换项目"]',project.id);
  await waitFor('document.querySelector(".project-name-button")?.textContent.includes("恢复验证")');
  await waitFor('document.querySelector(".stage-status-right")?.textContent.includes("v1")');

  const workbench=path+'/workbench';
  const mesh=path+'/mesh.bin';
  const snapshotV1=await read(workbench);
  failures.add(workbench);
  failures.add('/api/projects');
  await click('添加几何体');
  await browser('click','.add-menu button');
  await wait('已保存，模型刷新失败');
  await wait('项目列表刷新失败');
  await sameVersion(path,2);
  await waitFor('document.querySelector(".stage-status-right")?.textContent.includes("v2") && document.querySelector(".add-main")?.disabled');
  const afterAdd=writes.length;

  await browser('set','viewport','390','844');
  const {stdout:narrow}=await browser('eval',`JSON.stringify([...document.querySelectorAll('.projection-status button')].every(button=>{
    const rect=button.getBoundingClientRect();return rect.left>=0&&rect.right<=innerWidth&&rect.height>0;
  }))`);
  assert.match(narrow,/true/,'retry actions are visible at 390 px');
  failures.delete('/api/projects');
  await click('重试列表刷新');
  await waitFor('!document.body.innerText.includes("项目列表刷新失败")');
  assert.equal(writes.length,afterAdd);

  await browser('set','viewport','900','900');
  failures.delete(workbench);
  staleSnapshots.set(workbench,snapshotV1);
  await click('重试模型刷新');
  await wait('读取的模型版本早于已确认的版本');
  await waitFor('document.querySelector(".stage-status-right")?.textContent.includes("v2")');
  staleSnapshots.delete(workbench);
  failures.add(mesh);
  await click('重试模型刷新');
  await wait('视口网格刷新失败');
  await waitFor('!document.body.innerText.includes("模型刷新失败") && !document.querySelector(".add-main")?.disabled');
  failures.delete(mesh);
  await click('重试网格刷新');
  await waitFor('!document.body.innerText.includes("视口网格刷新失败") && document.querySelector(".stage-status")?.textContent.includes("2 个可见网格")');
  assert.equal(writes.length,afterAdd);
  await sameVersion(path,2);
  console.log('PASS v1 commit, independent model/list/mesh retries, 390px and 900px action recovery');

  await browser('set','viewport','1280','950');
  await click('布尔运算');
  await click('预览结果');
  await wait('预览变更 · 未保存');
  failures.add(workbench);
  await click('应用变更');
  await wait('已保存，模型刷新失败');
  const committedPreview=await read(path);
  assert.equal(committedPreview.revision,3);
  assert.ok(committedPreview.objects.some(object=>object.modifiers?.length===1));
  await waitFor('!document.querySelector(".preview-actions")');
  assert.equal(writes.filter(entry=>entry.startsWith('DELETE')).length,0);
  failures.delete(workbench);
  await click('重试模型刷新');
  await waitFor('!document.body.innerText.includes("模型刷新失败") && !document.querySelector(".add-main")?.disabled');
  await click('撤销 (⌘Z)');
  await waitFor('document.querySelector(".stage-status-right")?.textContent.includes("v4") && !document.querySelector(".add-main")?.disabled');
  await sameVersion(path,4);
  await click('重做 (⌘⇧Z)');
  await waitFor('document.querySelector(".stage-status-right")?.textContent.includes("v5") && !document.querySelector(".add-main")?.disabled');
  await sameVersion(path,5);
  console.log('PASS preview confirmation survives failed read, with no cancellation; v1 undo/redo continue');

  const native=path+'/native-instances';
  await click('共享实例');
  await wait('尚未创建原生实例分支');
  failures.add(native+'/render-plan');
  await click('从当前项目创建分支');
  await wait('v1 已保存，实例工作台刷新失败');
  assert.equal((await read(native)).document.metadata.revision,1);
  await waitFor('!document.body.innerText.includes("尚未创建原生实例分支")');
  failures.delete(native+'/render-plan');
  await click('重试实例刷新');
  await waitFor('!!document.querySelector(".native-project-name") && !document.querySelector(".native-project-name").disabled');
  failures.add(workbench);
  await click('设为主模型');
  await browser('dialog','accept');
  await waitFor('!!document.querySelector(".native-integrated .native-project-name") && !document.querySelector(".native-integrated .native-project-name").disabled');
  assert.equal((await read(path+'/primary-format')).format,'v2');
  await wait('已保存，模型刷新失败');
  failures.delete(workbench);
  await click('重试模型刷新');
  await waitFor('!document.body.innerText.includes("模型刷新失败")');
  const branchBefore=await read(native);
  const revision=branchBefore.document.metadata.revision+1;
  failures.add(native+'/render-plan');
  await click('添加新几何体');
  await wait(`v${revision} 已保存，实例工作台刷新失败`);
  const branch=await read(native);
  assert.equal(branch.document.metadata.revision,revision);
  assert.equal(branch.document.scene.length,branchBefore.document.scene.length+1);
  await waitFor('document.querySelector(".native-project-name")?.disabled');
  const afterNative=writes.length;
  failures.delete(native+'/render-plan');
  await click('重试实例刷新');
  await waitFor(`document.querySelector('.native-stats')?.textContent.includes('v${revision}') && !document.querySelector('.native-project-name')?.disabled`);
  assert.equal(writes.length,afterNative);
  await sameVersion(path+'/primary-format',revision);
  await click('切回 v1');
  await browser('dialog','accept');
  await waitFor('!!document.querySelector(".add-main") && !document.querySelector(".add-main").disabled');
  assert.equal((await read(path+'/primary-format')).format,'v1');
  await sameVersion(path,5);
  console.log('PASS v2 activation, failed render plan, retry without mutation, and v1 rollback');

  const delayed=Promise.withResolvers();
  delayPath=workbench;
  markDelayed=delayed.resolve;
  await click('重新加载模型');
  await Promise.race([delayed.promise,new Promise((_,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('expected delayed workbench request')),5000);
    timeout.unref();
  })]);
  await browser('select','select[aria-label="切换项目"]',second.id);
  await waitFor('document.querySelector(".project-name-button")?.textContent.includes("另一项目")');
  delayFailure.resolve();
  await waitFor(`performance.getEntriesByType('resource').some(entry=>entry.name.endsWith('${workbench}') && entry.responseStatus===503)`);
  await waitFor('document.querySelector(".project-name-button")?.textContent.includes("另一项目") && !document.body.innerText.includes("模型刷新失败")');
  console.log('PASS late read failure is discarded after switching projects');
}finally{
  delayFailure.resolve();
  if(browserStarted)await browser('close').catch(error=>console.error('browser cleanup:',error.message));
  if(proxy){proxy.closeAllConnections();await new Promise(resolve=>proxy.close(resolve));}
  if(service.exitCode===null&&service.signalCode===null){service.kill();await serviceExited;}
  assert.equal(join(tmpdir(),scratch.split('/').at(-1)),scratch);
  assert.match(scratch.split('/').at(-1),/^modra-commit-feedback-/);
  await rm(scratch,{recursive:true,force:true});
}
