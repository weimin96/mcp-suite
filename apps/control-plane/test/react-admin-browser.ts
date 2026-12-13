// Real browser, disposable SQLite and actual admin HTTP endpoints.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';

test('React admin: keys, monitor, layer publishing and share lifecycle',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-react-admin-')),db=new Store(join(dir,'db'));
  await db.init();
  const admin=randomBytes(32).toString('base64url'),ol=randomBytes(32).toString('base64url');
  const server=makeApp(db,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_OPENLAYERS_TOKEN:ol,MCP_SHARE_PUBLIC_ORIGIN:'https://share.example.test/apps'})).listen(0,'127.0.0.1');
  await once(server,'listening');const address=server.address();assert.ok(address&&typeof address==='object');
  const origin='http://127.0.0.1:'+address.port;
  const api=async(path:string,method='GET',body?:unknown,token=admin)=>{
    const result=await fetch(origin+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.ok(result.ok,path+' '+result.status);return await result.json();
  };
  const session='react-admin-'+randomUUID(),run=promisify(execFile);
  const b=async(...args:string[])=>(await run('agent-browser',args,{timeout:25000,env:{...process.env,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'}})).stdout.trim();
  const click=async(name:string)=>{await b('find','role','button','click','--name',name,'--exact');};
  const confirm=async()=>{await b('wait','--fn',`(()=>{const b=[...document.querySelectorAll('[role=dialog] button')].find(e=>e.textContent==='确认');if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);await click('确认');await b('wait','--fn','!document.querySelector("[role=dialog]")');};
  t.after(async()=>{try{await b('close')}finally{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await db.close();await rm(dir,{recursive:true,force:true});}});
  const space=await api('/api/admin/spaces','POST',{name:'浏览器空间'}),workId=randomUUID(),now=new Date().toISOString();
  const created=await api('/api/control/v1/shares','POST',{product:'openlayers',spaceId:space.id,work:{workId,title:'作品',headRevision:1,createdAt:now,updatedAt:now},snapshotRef:'works/'+workId+'/1.json',snapshotDigest:'a'.repeat(64),title:'公开地图',revision:1,capabilities:['view'],expiresAt:null},ol);
  await b('open',origin+'/admin/keys');await b('fill','#token',admin);await b('click','#login button');
  await b('wait','#create input');await b('fill','#create input','React 验收');await click('创建 Key');
  await b('wait','#plain');assert.match(await b('get','value','#plain'),/^mcpctl_/);
  await click('已保存，隐藏');await b('wait','--text','React 验收');
  const keys=await api('/api/admin/keys');assert.equal(keys.find((k:{name:string})=>k.name==='React 验收').grants[0],'openlayers');
  await b('click','nav a[href="/admin/monitor"]');await b('wait','#runtimes');await b('wait','--text','OpenLayers');
  await b('click','nav a[href="/admin/default-layers"]');await b('wait','--text','图层结构');await click('分组');await b('wait','--text','新分组');
  await click('保存草稿');await b('wait','--text','草稿已保存');await click('发布草稿');await confirm();await b('wait','--text','已发布到 OpenLayers');
  const layers=await api('/api/admin/default-layers/openlayers');assert.equal(layers.publishedRevision,1);assert.equal(layers.draft.tree.nodes[0].name,'新分组');
  await b('click','nav a[href="/admin/shares"]');await b('wait','--text','公开地图');
  await click('撤销');await confirm();await b('wait','--text','已撤销');
  assert.equal((await api('/api/admin/shares/'+created.share.id)).status,'revoked');
  await click('恢复');await b('wait','--text','有效');
  assert.equal((await api('/api/admin/shares/'+created.share.id)).status,'active');
  await b('click','#signout');await b('wait','#token');assert.equal(await b('get','value','#token'),'');
});
