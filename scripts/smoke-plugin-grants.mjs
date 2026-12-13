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
const register=id=>api('plugins','POST',{schemaVersion:1,id,version:'1.0.0',name:id,capabilities:['mcp'],
  runtime:{kind:'remote',url:'http://127.0.0.1:8147/mcp'}});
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
}finally{
  await browser('close').catch(()=>{});
  if(server.exitCode===null&&server.signalCode===null){
    server.kill('SIGTERM');
    if(!await Promise.race([stopped,sleep(3000,null,{ref:false})]))server.kill('SIGKILL');
  }
  await stopped;
  await rm(temp,{recursive:true,force:true});
}
