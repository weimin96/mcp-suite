import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readdir,rm} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const serverDirectory=fileURLToPath(new URL('../apps/server/',import.meta.url));
const webAssets=fileURLToPath(new URL('../apps/web/dist/assets/',import.meta.url));
const scratch=await mkdtemp(join(tmpdir(),'modra-native-v2-preview-smoke-'));
const session='modra-native-v2-'+randomUUID();

const assets=await readdir(webAssets).catch(()=>[]);
if(!assets.some(name=>name.startsWith('modra_kernel-')&&name.endsWith('.wasm'))){
  throw new Error('Web build has no preview WASM asset; run '+
    'MODRA_WEB_WASM_PREVIEW=1 npm run build -w @modra/web first');
}
const service=spawn(process.execPath,['dist/index.js'],{
  cwd:serverDirectory,
  env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',
    MODRA_PROJECT_ROOT:join(scratch,'projects'),
    MODRA_API_KEYS_FILE:join(scratch,'api-keys.json')},
  stdio:['ignore','pipe','inherit']
});
const exited=once(service,'exit');
const browser=(...args)=>promisify(execFile)('agent-browser',['--session',session,
  '--args','--use-mock-keychain','--allowed-domains','127.0.0.1',...args],{
  timeout:45_000
});
const click=name=>browser('find','role','button','click','--name',name,'--exact');
const wait=text=>browser('wait','--text',text);
const waitFor=expression=>browser('wait','--fn',expression);

let proxy,backend,releaseCommand;
let browserStarted=false;
let commitCount=0,wasmRequests=0;

async function read(path,body){
  const response=await fetch(backend+path,{signal:AbortSignal.timeout(8000),
    ...(body&&{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(body)})});
  assert.ok(response.ok,`${path}: ${response.status}`);
  return response.json();
}

try{
  backend=await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(new Error('Modra startup timed out')),10_000);
    exited.then(()=>{clearTimeout(timeout);reject(new Error('Modra exited before startup'));},reject);
    let output='';
    service.stdout.on('data',chunk=>{
      output+=chunk;
      const url=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
      if(url){clearTimeout(timeout);resolve(url);}
    });
  });
  const project=await read('/api/projects',{name:'v2 WASM 预览验证'});
  const base='/api/projects/'+project.id;
  const forward=(req,res)=>{
    const upstream=request(backend+req.url,{method:req.method,headers:req.headers},
      reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
    res.once('close',()=>upstream.destroy());
    upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
    req.pipe(upstream);
  };
  proxy=createServer((req,res)=>{
    const pathname=new URL(req.url,backend).pathname;
    if(pathname.endsWith('.wasm'))wasmRequests++;
    if(req.method==='POST'&&pathname===base+'/native-instances/commands'){
      // Hold the commit request so the local preview is observable before the
      // server has changed the authoritative branch revision.
      commitCount++;
      const chunks=[];
      req.on('data',chunk=>chunks.push(chunk));
      req.on('end',()=>{
        const body=Buffer.concat(chunks);
        releaseCommand=()=>{
          releaseCommand=undefined;
          const upstream=request(backend+req.url,{method:req.method,
            headers:{...req.headers,'content-length':String(body.length)}},
          reply=>{res.writeHead(reply.statusCode,reply.headers);reply.pipe(res);});
          res.once('close',()=>upstream.destroy());
          upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
          upstream.end(body);
        };
      });
      return;
    }
    forward(req,res);
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  browserStarted=true;
  await browser('open',`http://127.0.0.1:${proxy.address().port}`);
  await browser('set','viewport','1280','950');
  await waitFor('document.querySelector("canvas") && Array.from(document.querySelectorAll("button")).some(button=>button.textContent.trim()==="共享实例")');
  await click('共享实例');
  await wait('尚未创建原生实例分支');
  await click('从当前项目创建分支');
  await waitFor('!!document.querySelector(\'input[aria-label="几何宽度"]\')');
  const before=await read(base+'/native-instances');
  assert.equal(before.document.metadata.revision,1);
  const width=before.document.geometry[0].params.width;

  await waitFor('!document.querySelector(\'input[aria-label="几何宽度"]\')?.disabled');
  await browser('fill','input[aria-label="几何宽度"]',String(width+15));
  await browser('press','Tab');
  await wait('本地 WASM 预览 · 等待服务端确认');
  assert.ok(wasmRequests>0,'browser requested the optional WASM asset');
  assert.ok(releaseCommand,'commit request is held before reaching the server');
  assert.equal((await read(base+'/native-instances')).document.metadata.revision,1,
    'server revision is still authoritative while the preview is shown');

  releaseCommand();
  await waitFor('!document.body.innerText.includes("本地 WASM 预览")');
  let after;
  for(let attempt=0;attempt<100;attempt++){
    after=await read(base+'/native-instances');
    if(after.document.metadata.revision===2)break;
    await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.equal(after.document.metadata.revision,2);
  assert.equal(after.document.geometry[0].params.width,width+15);
  assert.equal(commitCount,1);
  console.log('PASS real browser v2 primitive geometry WASM preview, held server commit, and authoritative refresh');
}catch(error){
  console.error('diagnostics',JSON.stringify({commitCount,wasmRequests,held:!!releaseCommand}));
  if(browserStarted)console.error((await browser('snapshot','-i').catch(()=>({stdout:''}))).stdout.slice(0,3000));
  throw error;
}finally{
  releaseCommand?.();
  if(browserStarted)await browser('close').catch(()=>{});
  if(proxy){
    proxy.closeAllConnections();
    await new Promise(resolve=>proxy.close(resolve));
  }
  service.kill();
  await exited.catch(()=>{});
  await rm(scratch,{recursive:true,force:true});
}
