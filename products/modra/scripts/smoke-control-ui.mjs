// Opt-in browser smoke; build both apps and install agent-browser before running.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const scratch=await mkdtemp(join(tmpdir(),'mcp-control-ui-'));
const session='modra-control-'+randomBytes(6).toString('hex');
const admin=randomBytes(32).toString('base64url');
const app=spawn(process.execPath,['dist/index.js'],{cwd:fileURLToPath(new URL('../apps/server/',import.meta.url)),
  env:{PATH:process.env.PATH,MODRA_ADMIN_TOKEN:admin,MODRA_PROJECT_ROOT:join(scratch,'projects'),
    MODRA_API_KEYS_FILE:join(scratch,'keys.json'),PORT:'0',HOST:'127.0.0.1',MODRA_WORKERS:'1'},
  stdio:['ignore','pipe','ignore']});
const exited=once(app,'exit');
async function browser(...args){
  try{return (await exec('agent-browser',['--session',session,...args],{timeout:25000})).stdout.trim();}
  catch(e){
    // Never include credentials, issued values, snapshots or a command containing a secret in failure output.
    throw new Error('Browser smoke failed at '+args[0]+' (exit '+(e.code??'unknown')+')');
  }
}
const step=s=>console.log('ok:',s);
try{
  let origin;
  for await(const line of createInterface({input:app.stdout})){
    const m=/listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(line);if(m){origin=m[1];break;}
  }
  assert.ok(origin,'compiled server did not start');
  await browser('open',origin+'/admin/keys');
  await browser('wait','#admin-token');
  await browser('fill','#admin-token',admin);
  await browser('click','.keys-login button[type=submit]');
  await browser('wait','#key-name');
  step('independent admin session entered management UI');
  await browser('set','viewport','390','844');
  await browser('fill','#key-name','Synthetic QA');
  const create='.control-key-create',edit='.control-key-edit';
  await browser('uncheck',create+' label:nth-of-type(1) input');
  await browser('check',create+' label:nth-of-type(2) input');
  assert.equal(await browser('eval','document.querySelector(".control-key-create").getBoundingClientRect().right <= innerWidth'), 'true');
  await browser('click',create+' button');
  await browser('wait','.keys-issued');
  assert.equal(await browser('get','text','.control-key-products'),'Cesium');
  await browser('click','.keys-issued-footer button');
  await browser('click','button[title="编辑产品授权"]');
  await browser('check',edit+' label:nth-of-type(3) input');
  await browser('click',edit+' button:first-of-type');
  await browser('wait','--text','Cesium · OpenLayers');
  step('mobile: create a Cesium-only key, close its one-time display, add OpenLayers');
  await browser('click','a[href="/admin/monitor"]');
  await browser('wait','.runtime-directory article');
  assert.equal(await browser('get','count','.runtime-directory article'),'3');
  const cards=await browser('get','text','.runtime-directory');
  assert.ok(cards.includes('Modra')&&cards.includes('Cesium')&&cards.includes('OpenLayers'));
  assert.ok(cards.includes('未配置')&&cards.includes('Viewer 已连接：—')&&cards.includes('可执行：—'));
  assert.equal(await browser('get','count','.monitor-client-row'),'0','map-only keys do not appear as offline Modra customers');
  assert.equal(await browser('eval','Array.from(document.querySelectorAll(".runtime-directory article")).every(a=>a.getBoundingClientRect().right <= innerWidth)'), 'true');
  step('three runtime cards; unconfigured is not zero viewers; map-only customer is not marked offline');
  await browser('set','viewport','1280','800');
  assert.equal(await browser('eval','new Set(Array.from(document.querySelectorAll(".runtime-directory article")).map(a=>a.getBoundingClientRect().top)).size===1'),'true');
  step('desktop: all three runtime cards appear on a single row');
}finally{
  await browser('close').catch(()=>{});
  if(app.exitCode===null&&app.signalCode===null){app.kill();await exited;}
  await rm(scratch,{recursive:true,force:true});
}
