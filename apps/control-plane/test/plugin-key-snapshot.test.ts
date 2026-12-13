import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {test} from 'node:test';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {config, makeApp} from '../src/app.js';
import {issuePluginKey, pluginKeys, MAX_PLUGIN_GRANTS} from '../src/plugin-access.js';
import {pluginManagementTag} from '../src/plugin-preconditions.js';
import {isolated} from './plugin-list-fixture.js';

const fixture=(id:string)=>validatePluginManifest({schemaVersion:1,id,version:'1.0.0',
  capabilities:['mcp'],runtime:{kind:'remote',url:'https://fixture.invalid/mcp'}});

test('a multi-plugin key targets the registrations the admin selected, atomically',()=>isolated(async store=>{
  const token=randomBytes(32).toString('hex');
  const first='fixture.first',second='fixture.second';
  const target=(id:string)=>({id,etag:pluginManagementTag(store.getPlugin(id))});
  store.registerPlugin(fixture(first));
  store.registerPlugin(fixture(second));
  const left=target(first),right=target(second);
  const server=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:token})).listen(0,'127.0.0.1');
  try{
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address==='object');
    const issue=async(grants:unknown,status:number)=>{
      const res=await fetch('http://127.0.0.1:'+address.port+'/api/admin/plugin-keys',{method:'POST',
        headers:{'content-type':'application/json',authorization:'Bearer '+token},
        body:JSON.stringify({name:'approval',grants}),signal:AbortSignal.timeout(5000)});
      assert.equal(res.status,status);
      assert.equal(res.headers.get('cache-control'),'no-store');
      const data=await res.json();
      if(status!==201)assert.equal(Object.hasOwn(data,'key'),false);
      return data.record;
    };
    for(const bad of [[right,first],[left,left],[null],[{id:first}],[{...left,extra:false}],
      ...[null,'*','W/'+left.etag,left.etag+', '+right.etag,[left.etag],left.etag.replace(':1',':0')].map(etag=>[{id:first,etag}])])
      await issue(bad,400);

    store.unregisterPlugin(second);
    await issue([left,right],412);
    store.registerPlugin(fixture(second));
    assert.notEqual(target(second).etag,right.etag);
    await issue([left,right],412);
    store.setPluginDesiredState(first,'enabled');
    await issue([left,target(second)],412);
    assert.equal(pluginKeys(store).length,0);
    assert.equal((await store.listSpaces()).length,0);
    assert.deepEqual((await issue([target(second),target(first)],201)).grants,[first,second]);
    assert.deepEqual((await issue([second],201)).grants,[second]);
    assert.equal(pluginKeys(store).length,2);
    assert.equal((await store.listSpaces()).length,2);
  }finally{
    server.closeAllConnections();
    await new Promise<void>(done=>server.close(()=>done()));
  }
}));

test('tagged grants enforce the same cardinality and fit the bounded key request',()=>isolated(async store=>{
  const targets=Array.from({length:MAX_PLUGIN_GRANTS},(_,i)=>{
    const id=('fixture.'+i).padEnd(96,'a');
    return {id,etag:pluginManagementTag(store.registerPlugin(fixture(id)))};
  });
  assert.throws(()=>issuePluginKey(store,'many',[...targets,targets[0]]),{status:400});
  const name='测'.repeat(80);
  assert.ok(Buffer.byteLength(JSON.stringify({name,grants:targets}))<6*1024);
  assert.equal(issuePluginKey(store,name,targets).record.grants.length,MAX_PLUGIN_GRANTS);
}));
