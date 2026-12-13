// Disposable server + two admin clients. Never copy a real registration or key.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {pluginManagementTag} from '@mcp-suite/plugin-sdk';

const random=()=>randomBytes(32).toString('hex');
const token=random(),session='suite-grants-'+random().slice(0,12);
const run=promisify(execFile);
const browser=async(...args)=>{
  try{
    const {stdout}=await run('agent-browser',args,{timeout:20_000,env:{...process.env,
      AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain',AGENT_BROWSER_DEFAULT_TIMEOUT:'7000'}});
    return stdout.trim();
  }catch(error){throw Error('Browser '+args[0]+' failed: '+(error.stderr||error.code));}
};
const wait=code=>browser('wait','--fn',code);
const el=selector=>'document.querySelector('+JSON.stringify(selector)+')';
const checked=id=>'[data-part=grants] input[value="'+id+'"]';
const save='[data-part=key-form] > button';
const output='[data-part=key-form-status]';
const issued='[data-part=issued]';
const temp=await mkdtemp(join(tmpdir(),'suite-grant-ui-'));
const server=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{
  PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'0',
  MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_MASTER_KEY:random(),MCP_CONTROL_SQLITE_PATH:join(temp,'control.sqlite'),
},stdio:['ignore','pipe','pipe']});
const stopped=once(server,'exit');
server.stderr.resume();
let origin;
const api=async(path,method='GET',body,record)=>{
  const reply=await fetch(origin+'/api/admin/'+path,{method,headers:{
    authorization:'Bearer '+token,'content-type':'application/json',...(record&&{'if-match':pluginManagementTag(record)})},
    body:body&&JSON.stringify(body),signal:AbortSignal.timeout(5000)});
  assert.ok(reply.ok,method+' '+path+' '+reply.status);
  return reply.status===204?null:reply.json();
};
const register=(id,name=id)=>api('plugins','POST',{schemaVersion:1,id,version:'1.0.0',name,capabilities:['mcp'],
  runtime:{kind:'remote',url:'http://127.0.0.1:8147/mcp'}});
async function dismissIssued(){
  await wait(el('[data-part=keys] article')+' && !'+el('[data-part=key-name]')+'.disabled');
  await browser('find','role','button','click','--name','已保存，隐藏','--exact');
  await wait(el(issued)+'.hidden && !'+el(save)+'.disabled');
}
async function exerciseLargeRegistry(){
  const listing='.plugin-list',grants='[data-part=grants]',registrySearch=listing+' input[type=search]',grantSearch=grants+' input[type=search]';
  const refresh='[data-part=refresh]',status='[data-part=status]';
  const count=async(selector,n)=>assert.equal(await browser('get','count',selector),String(n));
  await dismissIssued();
  for(let i=0;i<499;i++)await register('fixture.p'+String(i).padStart(3,'0'),i===498?'末页面板':undefined);
  await browser('click',refresh);
  await browser('wait',registrySearch);
  await browser('wait',grantSearch);
  assert.match(await browser('get','text',listing+' .registry-pages'),/500 项.*20 页/);
  await count(listing+' [aria-controls=plugin-details]',25);
  await count(grants+' input[type=checkbox]',25);
  await browser('fill',registrySearch,'末页');
  await count(listing+' [aria-controls=plugin-details]',1);
  await browser('click',listing+' [aria-controls=plugin-details]');
  await wait(el('#plugin-details > h3')+'?.textContent==="末页面板"');
  assert.equal(await browser('get','value',grantSearch),'');
  await browser('fill','[data-part=key-name]','cross-page draft');
  const first='fixture.p000',second='fixture.p024',last='fixture.p498';
  await browser('check',checked(first));
  await browser('click',grants+' .registry-pages button:last-child');
  await browser('check',checked(second));
  await browser('fill',grantSearch,last.toUpperCase());
  await browser('press','Enter');
  await browser('check',checked(last));
  assert.equal((await api('plugin-keys')).length,1,'search or navigation created a key');
  assert.match(await browser('get','text',grants+' summary'),/已选 3/);
  // Perform a filter change in the same event-loop turn as a real refresh,
  // before the new network snapshot can settle.
  const newFilter='fixture.p000';
  const started=await browser('eval','(()=>{'+el(refresh)+'.click();const q='+el(grantSearch)+';q.focus();q.value="'+newFilter+'";q.dispatchEvent(new Event("input"));return '+el(status)+'.textContent.includes("正在加载");})()');
  assert.equal(started,'true');
  await wait(el(status)+'.textContent===""');
  assert.equal(await browser('get','value',grantSearch),newFilter);
  assert.equal(await browser('eval','document.activeElement==='+el(grantSearch)),'true');
  assert.equal(await browser('is','checked',checked(first)),'true');
  await count(grants+' input[type=checkbox]',1);

  const endpoint=origin+'/api/admin/plugins';
  await browser('network','route',endpoint,'--abort');
  try{
    await browser('click',refresh);
    await browser('wait',status+' button');
    assert.match(await browser('get','text',status),/刷新失败/);
    assert.equal(await browser('is','checked',checked(first)),'true');
  }finally{await browser('network','unroute',endpoint);}
  await browser('click',status+' button');
  await wait(el(status)+'.textContent===""');
  assert.equal(await browser('get','value',registrySearch),'末页');
  assert.equal(await browser('get','value',grantSearch),newFilter);
  await browser('click',grants+' summary');
  await count(grants+' .registry-review button',3);
  await browser('click',grants+' .registry-review button:nth-child(2)');
  await count(grants+' .registry-review button',2);
  await browser('fill',grantSearch,second);
  assert.equal(await browser('is','checked',checked(second)),'false');
  await browser('fill',grantSearch,last);
  assert.equal(await browser('is','checked',checked(last)),'true');
  for(const width of [390,760,1260]){
    await browser('set','viewport',String(width),'850');
    assert.equal(await browser('eval','document.documentElement.scrollWidth<=innerWidth+1'),'true');
  }
  await browser('click',save);
  await wait('!'+el(issued)+'.hidden');
  const results=await api('plugin-keys');
  assert.equal(results.length,2);
  assert.deepEqual(results.find(row=>row.name==='cross-page draft')?.grants,[first,last]);
  // A replacement hidden by a different filter invalidates the entire draft.
  await dismissIssued();
  await browser('check',checked(last));
  await browser('fill',grantSearch,second);
  await browser('check',checked(second));
  const replaced='plugins/'+last;
  await api(replaced,'DELETE',undefined,await api(replaced));
  await register(last,'替换后的面板');
  await browser('click',refresh);
  await wait(el(output)+'.textContent.includes("重新选择")');
  assert.equal(await browser('is','checked',checked(second)),'false');
  await count(grants+' .registry-review button',0);
  assert.equal((await api('plugin-keys')).length,2);
  console.log('PASS 500 registrations: bounded rendering, current filters, failed refresh and retry, cross-page review, exact grants');
}

try{
  let log='';
  server.stdout.on('data',chunk=>log+=chunk);
  for(let i=0;i<100&&!origin;i++){
    await sleep(100);
    origin=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
  }
  assert.ok(origin);
  const id='fixture.grant',path='plugins/'+id;
  await register(id);
  await browser('open',origin+'/admin/plugins');
  await browser('fill','#token',token);
  await browser('click','#login button');
  await browser('wait',checked(id));
  await browser('fill','[data-part=key-name]','stale draft');
  await browser('check',checked(id));

  const selected=await api(path);
  await api(path,'DELETE',undefined,selected);
  await register(id);
  const current=await api(path);
  assert.notEqual(current.owner,selected.owner);
  assert.equal(current.configRevision,selected.configRevision);
  await browser('click',save);
  await wait('!'+el(issued)+'.hidden || !!'+el(output)+'.textContent');
  assert.equal((await api('plugin-keys')).length,0,'stale page issued a key to a new registration');
  assert.equal((await api('spaces')).length,0);
  assert.match(await browser('get','text',output),/重新/);
  assert.equal(await browser('get','value','[data-part=key-name]'),'stale draft');
  assert.equal(await browser('is','checked',checked(id)),'false');
  await browser('check',checked(id));
  await browser('click',save);
  await wait('!'+el(issued)+'.hidden');
  assert.deepEqual((await api('plugin-keys')).map(r=>r.grants),[[id]]);
  assert.equal((await api('spaces')).length,1);
  console.log('PASS stale grant rejected before key or space creation, explicit reselection and save');
  await exerciseLargeRegistry();
}finally{
  await browser('close').catch(()=>{});
  if(server.exitCode===null&&server.signalCode===null){
    server.kill('SIGTERM');
    if(!await Promise.race([stopped,sleep(3000,null,{ref:false})]))server.kill('SIGKILL');
  }
  await stopped;
  await rm(temp,{recursive:true,force:true});
}
