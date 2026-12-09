import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ModraService} from './service.js';
import {meshFor} from './kernel.js';
import {MeshCache} from './mesh-cache.js';
import {buildFeatureGraph,affectedFeatures} from './feature-graph.js';

function withService(check:(service:ModraService)=>void){
  const path=mkdtempSync(join(tmpdir(),'modra-feature-'));
  try{check(new ModraService(new ProjectRepository(path)));}
  finally{rmSync(path,{recursive:true,force:true});}
}

test('suppressing a Boolean step preserves its IDs and returns original uncut mesh',()=>withService(s=>{
  const initial=s.create('feature state');
  const target=initial.objects[0];
  const tool=createObject('cylinder','cutter');
  tool.params.height=65;tool.params.radius=6;
  const featureId=crypto.randomUUID();
  const altered=s.commit(initial.id,1,'test',{commands:[
    {op:'add',object:tool},
    {op:'add_boolean',targetId:target.id,toolId:tool.id,featureId,operation:'subtract'}
  ]});
  const cut=meshFor(altered);
  const disabled=s.commit(initial.id,2,'test',{commands:[{
    op:'set_boolean_enabled',targetId:target.id,featureId,enabled:false
  }]});
  assert.equal(disabled.objects[0].modifiers?.[0].enabled,false);
  assert.equal(s.featureGraph(initial.id).steps[0].enabled,false);
  const uncut=meshFor(disabled);
  const plain=meshFor({...disabled,objects:[{
    ...disabled.objects[0],modifiers:[]
  }]});
  assert.equal(uncut.parts.length,1,'disabled tools must remain hidden');
  assert.deepEqual(uncut.parts[0].positions,plain.parts[0].positions);
  assert.deepEqual(uncut.parts[0].indices,plain.parts[0].indices);
  assert.notDeepEqual(cut.parts[0].positions,uncut.parts[0].positions);
  const dormant=structuredClone(disabled);
  dormant.objects.find(object=>object.id===tool.id)!.params.radius=9;
  const cache=new MeshCache();
  const cold=cache.render(disabled);
  const warm=cache.render(dormant);
  assert.deepEqual(warm.stats.generated,[],
    'editing a suppressed cutter must not regenerate the target');
  assert.deepEqual(warm.mesh,cold.mesh);
  assert.deepEqual(affectedFeatures(buildFeatureGraph(disabled),[tool.id]).affected,[tool.id],
    'inactive Boolean edges must not propagate geometry rebuilds');
  const copied=s.commit(initial.id,3,'test',{commands:[{
    op:'duplicate',id:target.id,newId:crypto.randomUUID()
  }]});
  const duplicate=copied.objects.find(o=>o.name.endsWith('副本')&&o.kind==='box')!;
  assert.equal(duplicate.modifiers?.[0].enabled,false,
    'duplicate must retain a suppressed feature without re-enabling it');
  const enabled=s.commit(initial.id,4,'test',{commands:[{
    op:'set_boolean_enabled',targetId:target.id,featureId,enabled:true
  }]});
  assert.equal(enabled.objects[0].modifiers?.[0].enabled,undefined);
  assert.deepEqual(meshFor(enabled).parts.find(p=>p.id===target.id)?.positions,
    cut.parts[0].positions);
  const undone=s.travel(initial.id,5,'undo');
  assert.equal(undone.objects[0].modifiers?.[0].enabled,false);
  assert.equal(s.featureGraph(initial.id).steps[0].enabled,false);
}));

test('reordering sequential Boolean steps changes actual Rust CSG geometry and keeps feature IDs',()=>withService(s=>{
  const initial=s.create('sequential features');
  const target=initial.objects[0];
  const union=createObject('box','union tool');
  union.params.width=25;union.params.height=25;union.params.depth=25;
  union.position=[17,0,0];
  const subtract=createObject('cylinder','subtract tool');
  subtract.params.radius=7;subtract.params.height=60;
  subtract.position=[17,0,0];
  const firstId=crypto.randomUUID(),secondId=crypto.randomUUID();
  const added=s.commit(initial.id,1,'test',{commands:[
    {op:'add',object:union},{op:'add',object:subtract},
    {op:'add_boolean',targetId:target.id,toolId:union.id,featureId:firstId,operation:'union'},
    {op:'add_boolean',targetId:target.id,toolId:subtract.id,featureId:secondId,operation:'subtract'}
  ]});
  const before=meshFor(added);
  const reordered=s.commit(initial.id,2,'test',{commands:[{
    op:'move_boolean_feature',targetId:target.id,featureId:secondId,direction:'up'
  }]});
  assert.deepEqual(reordered.objects[0].modifiers?.map(f=>f.id),[secondId,firstId]);
  assert.deepEqual(s.featureGraph(initial.id).steps.map(f=>f.id),[secondId,firstId]);
  const after=meshFor(reordered);
  assert.notDeepEqual(after.parts[0].positions,before.parts[0].positions,
    'CSG must evaluate in modifier order, not sort by tool ID');
  assert.throws(()=>s.commit(initial.id,3,'test',{commands:[{
    op:'move_boolean_feature',targetId:target.id,featureId:secondId,direction:'up'
  }]}),/边界/);
  assert.throws(()=>s.commit(initial.id,3,'test',{commands:[{
    op:'set_boolean_enabled',targetId:target.id,featureId:crypto.randomUUID(),enabled:false
  }]}),/不存在/);
  assert.equal(s.get(initial.id).revision,3);
}));
