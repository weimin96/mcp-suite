import test from 'node:test';
import assert from 'node:assert/strict';
import {pluginManagementTag,createWorkloadPluginCaller} from '../src/index.mjs';

test('management tags require a registration owner and positive safe revision',()=>{
  const owner='c'.repeat(32);
  assert.equal(pluginManagementTag({owner,configRevision:1}),'"'+owner+':1"');
  for(const invalid of [0,-1,Number.MAX_SAFE_INTEGER+1,'1',null]){
    assert.throws(()=>pluginManagementTag({owner,configRevision:invalid}),/snapshot/);
  }
  assert.throws(()=>pluginManagementTag({owner:'',configRevision:1}),/snapshot/);
});

test('a workload caller cannot be initialized with an enrollment key or unknown target',()=>{
  const gateway='http://127.0.0.1:65000',pluginId='fixture.target';
  const identity='mcpwork_'+'a'.repeat(32)+'.1.'+'b'.repeat(43);
  assert.throws(()=>createWorkloadPluginCaller({gateway,pluginId,identity:'mcpenroll_'+'a'.repeat(43)}),/identity/);
  assert.throws(()=>createWorkloadPluginCaller({gateway,pluginId:'',identity}));
  assert.throws(()=>createWorkloadPluginCaller({gateway:gateway+'/private',pluginId,identity}));
  const caller=createWorkloadPluginCaller({gateway,pluginId,identity});
  caller.close();
  return assert.rejects(caller.call({tool:'echo'}),/closed/);
});
