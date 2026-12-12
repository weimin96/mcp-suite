import {CONTROL_SCHEMA_VERSION} from '../src/control-schema.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {chmod,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {makeApp,config} from '../src/app.js';
import {Store} from '../src/db.js';

test('plugin registration: real v5 migration, authorization, lifecycle intent, freeze and restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-plugins-test-')),file=join(dir,'control.sqlite');
  const legacy=new DatabaseSync(file);
  try {
    for(const name of ['001-registry.sql','002-default-layers.sql','003-spaces.sql','004-catalog-epoch.sql','005-shares.sql'])
      legacy.exec(await readFile(new URL('../sql/'+name,import.meta.url),'utf8'));
    legacy.exec('PRAGMA application_id=1296257107; PRAGMA user_version=5');
  }finally{legacy.close();}
  await chmod(file,0o600);
  const store=new Store(file),admin=randomBytes(32).toString('base64url'),adapter=randomBytes(32).toString('base64url');
  await store.init();
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:admin,MCP_CONTROL_MODRA_TOKEN:adapter})).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await store.close();await rm(dir,{recursive:true,force:true});});
  const addr=server.address();assert.ok(addr&&typeof addr==='object');
  const base='http://127.0.0.1:'+addr.port+'/api/admin/plugins';
  const req=(path='',method='GET',body?:unknown,token=admin)=>fetch(base+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  const manifest={schemaVersion:1,id:'external.database-mcp',name:'Database MCP',version:'1.2.0',capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:9876/mcp'},config:[{key:'password',type:'secret',required:true}]};
  assert.equal((await req('','GET',undefined,adapter)).status,401);
  assert.equal((await req('','POST',manifest,adapter)).status,401);
  assert.deepEqual(await (await req()).json(),[]);
  for(const bad of [{...manifest,schemaVersion:2},{...manifest,id:'../database-mcp'},{...manifest,version:'latest'},{...manifest,capabilities:['mcp','mcp']},{...manifest,capabilities:['app']},{...manifest,runtime:{kind:'container',image:'demo:1'}},{...manifest,runtime:{kind:'remote',url:'http://name:secret@localhost/mcp'}},{...manifest,runtime:{kind:'remote',url:'http://localhost/mcp?token=secret'}},{...manifest,config:[{key:'password',type:'secret',default:'secret'}]},{...manifest,runtime:{kind:'container',image:'database-mcp:1.2.0',privileged:true}}]){
    const response=await req('','POST',bad);assert.equal(response.status,400);assert.ok(!(await response.text()).includes('name:secret'));
  }
  const created=await req('','POST',manifest);assert.equal(created.status,201);assert.equal(created.headers.get('location'),'/api/admin/plugins/external.database-mcp');
  const record=await created.json();assert.deepEqual(record.manifest,manifest);assert.equal(record.desiredState,'disabled');assert.equal(record.observedState,'not_managed');
  assert.equal((await req('','POST',manifest)).status,409);
  assert.equal((await req('/missing')).status,404);
  assert.equal((await req('/INVALID')).status,400);
  const other={schemaVersion:1,id:'suite.ppt',version:'1.0.0',capabilities:['app','mcp'],runtime:{kind:'container',image:'registry.example.com/suite/ppt:1.0.0',port:8080},resources:{cpuMillis:500,memoryMiB:256}};
  assert.equal((await req('','POST',other)).status,201);
  const enabled=await req('/external.database-mcp/desired-state','PUT',{desiredState:'enabled'});assert.equal(enabled.status,200);assert.equal((await enabled.json()).observedState,'not_managed');
  assert.equal((await req('/external.database-mcp','DELETE')).status,409);
  assert.equal((await req('/external.database-mcp/desired-state','PUT',{desiredState:'running'})).status,400);
  await store.freezeAndExport();
  assert.equal((await req('/external.database-mcp/desired-state','PUT',{desiredState:'disabled'})).status,409);
  assert.equal((await req('/suite.ppt','DELETE')).status,409);
  assert.equal((await req('','POST',{...manifest,id:'another'})).status,409);
  await store.thaw();
  await store.close();await store.init();
  const restored=await (await req('/external.database-mcp')).json();assert.equal(restored.desiredState,'enabled');assert.deepEqual(restored.manifest,manifest);
  assert.equal((await req('/external.database-mcp/desired-state','PUT',{desiredState:'disabled'})).status,200);
  assert.equal((await req('/external.database-mcp','DELETE')).status,204);
  assert.equal((await req('/external.database-mcp')).status,404);
  assert.equal((await (await req()).json()).length,1);
  const db=new DatabaseSync(file,{readOnly:true});try{assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,CONTROL_SCHEMA_VERSION);assert.equal(db.prepare('SELECT count(*) AS count FROM mcp_plugins').get()?.count,1);}finally{db.close();}
});
