import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const scratch=await mkdtemp(join(tmpdir(),'modra-web-wasm-smoke-'));
const session='modra-web-wasm-'+randomUUID();
const service=spawn(process.execPath,['dist/index.js'],{
  cwd:fileURLToPath(new URL('../apps/server/',import.meta.url)),
  env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',
    MODRA_PROJECT_ROOT:join(scratch,'projects'),MODRA_API_KEYS_FILE:join(scratch,'keys.json')},
  stdio:['ignore','pipe','inherit']
});
const exited=once(service,'exit');
const browser=(...args)=>promisify(execFile)('agent-browser',['--session',session,'--args','--use-mock-keychain',
  '--allowed-domains','127.0.0.1',...args],{timeout:35_000});
const click=name=>browser('find','role','button','click','--name',name,'--exact');
const wait=text=>browser('wait','--text',text);
const waitFor=expression=>browser('wait','--fn',expression);
const triangleCount='document.querySelector(".stage-status > span:last-of-type")?.textContent';
const localLabel='本地 WASM 预览 · 等待服务端确认';
let proxy,backend,releaseMesh;
let browserStarted=false;
let commitCount=0;
let wasmRequests=0;

async function read(path,body){
  const response=await fetch(backend+path,{signal:AbortSignal.timeout(8000),
    ...(body&&{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  assert.ok(response.ok,`${path}: ${response.status}`);
  return response.json();
}

try{
  backend=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('Modra startup timed out')),10000);
    exited.then(()=>{clearTimeout(timeout);reject(new Error('Modra exited before startup'));},reject);
    let output='';
    service.stdout.on('data',chunk=>{
      output+=chunk;
      const url=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if(url){clearTimeout(timeout);resolve(url);}
    });
  });
  const project=await read('/api/projects',{name:'WASM 预览验证'});
  const path='/api/projects/'+project.id;
  proxy=createServer((req,res)=>{
    const pathname=new URL(req.url,backend).pathname;
    if(pathname.endsWith('.wasm'))wasmRequests++;
    if(req.method==='POST'&&pathname===path+'/commit')commitCount++;
    const forward=()=>{
      const upstream=request(backend+req.url,{method:req.method,headers:req.headers},reply=>{
        res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);
      });
      res.once('close',()=>upstream.destroy());
      upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
      req.pipe(upstream);
    };
    if(req.method==='GET'&&pathname.startsWith(path+'/previews/')&&pathname.endsWith('/mesh.bin')){
      releaseMesh=fail=>{
        releaseMesh=undefined;
        if(fail)res.writeHead(503,{'content-type':'application/json'}).end(JSON.stringify({error:'隔离测试网格失败'}));
        else forward();
      };
      return;
    }
    forward();
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  browserStarted=true;
  await browser('open',`http://127.0.0.1:${proxy.address().port}`);
  await browser('set','viewport','1280','950');
  await waitFor('document.querySelector("canvas") && document.querySelector(".stage-status")?.textContent.includes("1 个可见网格")');

  const originalTriangles=(await browser('eval',triangleCount)).stdout;
  async function startPreview(){
    await click('布尔运算');
    await click('预览结果');
    await wait(localLabel);
    assert.ok(wasmRequests>0);
    assert.notEqual((await browser('eval',triangleCount)).stdout,originalTriangles);
    assert.equal(commitCount,0);
    assert.equal((await read(path)).revision,project.revision);
    await waitFor('!Array.from(document.querySelectorAll("button")).some(button=>button.textContent.includes("应用变更"))');
    for(let attempt=0;!releaseMesh&&attempt<100;attempt++)await new Promise(resolve=>setTimeout(resolve,50));
    assert.ok(releaseMesh,'Server preview reached the delayed mesh request');
  }

  await startPreview();
  releaseMesh(true);
  await wait('隔离测试网格失败');
  await waitFor('!document.body.innerText.includes("本地 WASM 预览")');
  assert.equal((await browser('eval',triangleCount)).stdout,originalTriangles);
  await click('关闭');
  assert.equal((await read(path)).revision,project.revision);

  await startPreview();
  await click('重新加载模型');
  await waitFor('!document.body.innerText.includes("本地 WASM 预览")');
  releaseMesh(false);
  await waitFor('!document.body.innerText.includes("正在计算") && !document.body.innerText.includes("应用变更")');
  await click('关闭');
  assert.equal((await read(path)).revision,project.revision);

  await startPreview();
  releaseMesh(false);
  await wait('预览变更 · 未保存');
  assert.equal((await read(path)).revision,project.revision);
  await click('应用变更');
  await waitFor(`!document.querySelector(".preview-actions") && document.querySelector(".stage-status-right")?.textContent.includes("v${project.revision+1}")`);
  const saved=await read(path);
  assert.equal(saved.revision,project.revision+1);
  assert.equal(saved.objects.find(object=>object.id===project.objects[0].id)?.modifiers?.length,1);
  assert.equal(commitCount,1);
  console.log('PASS real browser WASM preview, failed and stale server responses, and explicit server commit');
}finally{
  releaseMesh?.(true);
  if(browserStarted)await browser('close').catch(()=>{});
  if(proxy){
    proxy.closeAllConnections();
    await new Promise(resolve=>proxy.close(resolve));
  }
  service.kill();
  await exited.catch(()=>{});
  await rm(scratch,{recursive:true,force:true});
}
