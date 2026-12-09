// Opt-in: build Modra and the Rust kernel first; requires agent-browser and Chromium.
// Opens an isolated browser session and a loopback-only server with disposable storage.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec=promisify(execFile),scratch=await mkdtemp(join(tmpdir(),'modra-review-')),session='modra-review-'+randomUUID();
const child=spawn(process.execPath,['dist/index.js'],{
  cwd:fileURLToPath(new URL('../apps/server/',import.meta.url)),stdio:['ignore','pipe','pipe'],
  env:{PATH:process.env.PATH,HOST:'127.0.0.1',PORT:'0',MODRA_WORKERS:'1',MODRA_PROJECT_ROOT:join(scratch,'projects'),
    MODRA_API_KEYS_FILE:join(scratch,'keys.json'),MODRA_KERNEL_BIN:process.env.MODRA_KERNEL_BIN}
});
const exit=once(child,'exit');child.stderr.resume();
const browser=async(...args)=>(await exec('agent-browser',['--session',session,...args],{timeout:30000})).stdout.trim();
try{
  let origin;
  for await(const line of createInterface({input:child.stdout})){
    const m=line.match(/listening at (http:\/\/127\.0\.0\.1:\d+)/);if(m){origin=m[1];break;}
  }
  assert.ok(origin,'compiled server did not start');
  const req=async(path,method='GET',body)=>{
    const response=await fetch(origin+path,{method,headers:body?{'content-type':'application/json'}:{},body:body&&JSON.stringify(body)});
    assert.ok(response.ok,path+': '+response.status);return response.json();
  };
  const p=await req('/api/projects','POST',{name:'Version review QA'}),path='/api/projects/'+p.id,obj=p.objects[0];
  await req(path+'/native-instances','POST',{});
  await req(path+'/commit','POST',{baseRevision:1,commands:[{op:'update',id:obj.id,patch:{position:[100,20,0]}}]});
  await req(path+'/native-instances/commands','POST',{baseRevision:1,commands:[{
    op:'instantiate',sourceId:obj.id,id:randomUUID(),position:[80,20,0]}]});
  await req(path+'/native-instances/commands','POST',{baseRevision:2,commands:[{
    op:'geometry_update',geometryId:obj.id,patch:{params:{...obj.params,width:obj.params.width+10}}}]});
  await browser('open',origin);await browser('wait','.sidebar-tabs');await browser('click','.sidebar-tabs button:nth-child(3)');
  for(const [source,row,rev,count,field] of [
    ['v1','.version-row',1,1,'位置'],['v2','.native-history',2,2,'宽度']
  ]){
    if(source==='v2')await browser('find','role','button','click','--name','共享实例','--exact');
    const button=row+' button[aria-label="查看 v'+rev+' 版本详情"]';
    await browser('wait',button);await browser('click',button);await browser('wait','.revision-review .review-counts');
    const text=await browser('get','text','.revision-review');assert.ok(text.includes('修改 '+count));assert.ok(text.includes(field));
    assert.equal(await browser('get','count','.revision-review li'),String(count));
    for(const format of ['glb','obj','stl']){
      const target=join(scratch,source+'.'+format);
      await browser('download','.revision-review a[href*="format='+format+'"]',target);
      const bytes=await readFile(target);
      if(format==='glb')assert.equal(bytes.toString('ascii',0,4),'glTF');
      else if(format==='obj')assert.match(bytes.toString(),/^v [\d.-]+ /m);
      else {assert.ok(bytes.readUInt32LE(80)>0);assert.equal(bytes.length,84+50*bytes.readUInt32LE(80));}
    }
    await browser('press','Escape');assert.equal(await browser('get','count','.revision-review[open]'),'0');
    console.log('PASS '+source+': history diff, GLB/OBJ/STL downloads, Escape closes review');
  }
  assert.equal((await req(path)).revision,2);assert.equal((await req(path+'/native-instances')).document.metadata.revision,3);
  console.log('PASS both heads unchanged');
}finally{
  await browser('close').catch(()=>{});
  if(child.exitCode===null&&child.signalCode===null){child.kill();await exit;}
  await rm(scratch,{recursive:true,force:true});
}
