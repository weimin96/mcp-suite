import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ModraService,ConflictError} from './service.js';
import {instanceCommandsSchema} from './native-instances.js';

function fixture(check:(service:ModraService,root:string)=>void){
  const root=mkdtempSync(join(tmpdir(),'modra-primary-v2-'));
  try{check(new ModraService(new ProjectRepository(root)),root);}
  finally{rmSync(root,{recursive:true,force:true});}
}

test('activating native v2 makes shared instances authoritative without rewriting v1 history',()=>fixture((service,root)=>{
  const legacy=service.create('source');
  const id=legacy.id,origin=legacy.objects[0].id,linked=crypto.randomUUID();
  const preview=service.preview(id,1,[{op:'rename_project',name:'old preview'}]);
  service.nativeCreate(id);
  const branch=service.nativeCommit(id,1,[{
    op:'instantiate',sourceId:origin,id:linked,position:[100,0,0],color:'#ffbb11'
  }]);
  assert.equal(service.get(id).objects.length,1);
  const primary=service.activatePrimaryV2(id,1,branch.document.metadata.revision);
  assert.deepEqual(primary,{projectId:id,format:'v2',revision:2,legacyRevision:1});
  assert.equal(service.primaryStatus(id).format,'v2');
  assert.equal(service.get(id).objects.length,2);
  assert.equal(service.list().find(item=>item.id===id)?.objects.length,2);
  assert.equal(service.mesh(id).parts.length,2);
  assert.equal(service.quality(id).revision,2);
  assert.equal(service.sceneHierarchy(id).instanceMode,'shared-geometry');
  assert.equal(service.modelDocument(id).schemaVersion,2);
  assert.deepEqual(service.versions(id).map(item=>item.revision),[2,1]);
  assert.equal(service.getVersion(id,2).objects.length,2);
  assert.equal(service.export(id,'glb').toString('ascii',0,4),'glTF');
  assert.equal(service.repo.get(id).revision,1);
  assert.equal(service.repo.get(id).objects.length,1);
  assert.throws(()=>service.commit(id,1,'mcp',{commands:[{
    op:'rename_project',name:'invalid legacy write'
  }]}),/v2 主格式/);
  assert.throws(()=>service.preview(id,1,[{
    op:'rename_project',name:'invalid preview'
  }]),/v2 主格式/);
  assert.throws(()=>service.commit(id,1,'web',{previewId:preview.previewId}),/v2 主格式/);
  assert.throws(()=>service.restore(id,1,1),/v2 主格式/);
  assert.throws(()=>service.travel(id,1,'undo'),/v2 主格式/);
  assert.throws(()=>service.repo.save({...legacy,revision:2,updatedAt:new Date().toISOString()},'forbidden'),/v2 已是项目权威格式/);
  assert.throws(()=>service.nativeDrop(id,2),/v2 主格式/);
  assert.throws(()=>service.activatePrimaryV2(id,1,2),/已经使用 v2/);

  const changed=service.nativeCommit(id,2,[{op:'scene_update',id:linked,patch:{
    position:[145,0,0],name:'live v2'
  }}]);
  assert.equal(changed.document.metadata.revision,3);
  assert.equal(service.get(id).objects.find(item=>item.id===linked)?.name,'live v2');
  const restarted=new ModraService(new ProjectRepository(root));
  assert.equal(restarted.primaryStatus(id).format,'v2');
  assert.equal(restarted.mesh(id).parts.length,2);
  assert.throws(()=>restarted.rollbackPrimaryV1(id,2),ConflictError);
  const old=restarted.rollbackPrimaryV1(id,3);
  assert.deepEqual(old,{projectId:id,format:'v1',revision:1,legacyRevision:1});
  assert.equal(restarted.get(id).objects.length,1);
  assert.deepEqual(restarted.versions(id).map(v=>v.revision),[1]);
  assert.equal(restarted.nativeRead(id).document.scene.length,2,
    'rollback must retain native geometry, history, and latest changes');
  assert.equal(restarted.repo.get(id).revision,1);
  const again=restarted.activatePrimaryV2(id,1,3);
  assert.equal(again.format,'v2');
  assert.equal(restarted.get(id).objects.find(item=>item.id===linked)?.name,'live v2');
}));

test('stale native sources and revision races cannot activate the primary pointer',()=>fixture(service=>{
  const initial=service.create('source changed');
  service.nativeCreate(initial.id);
  const newer=service.commit(initial.id,1,'web',{commands:[
    {op:'rename_project',name:'new source'}
  ]});
  assert.equal(newer.revision,2);
  assert.throws(()=>service.activatePrimaryV2(initial.id,2,1),/来源已过期/);
  assert.throws(()=>service.activatePrimaryV2(initial.id,1,1),ConflictError);
  assert.equal(service.primaryStatus(initial.id).format,'v1');
  assert.equal(service.get(initial.id).name,'new source');
}));

test('pointer is durable and fails closed if an old binary mutates the archived v1 snapshot',()=>fixture((service,root)=>{
  const source=service.create('guard old writers');
  service.nativeCreate(source.id);
  service.activatePrimaryV2(source.id,1,1);
  const file=join(root,source.id,'project.json');
  const snapshot=join(root,source.id,'versions','1.json');
  const newContent=readFileSync(file,'utf8').replace('guard old writers','mutated by old binary');
  writeFileSync(file,newContent);
  writeFileSync(snapshot,newContent);
  const restarted=new ModraService(new ProjectRepository(root));
  assert.throws(()=>restarted.primaryStatus(source.id),/主格式指针与旧项目快照不一致/);
  assert.throws(()=>restarted.get(source.id),/主格式指针与旧项目快照不一致/);
  assert.throws(()=>restarted.rollbackPrimaryV1(source.id,1),/主格式指针与旧项目快照不一致/);
}));

test('v2 primary history remains independent from the source project and can restore versions',()=>fixture(service=>{
  const source=service.create('version isolation');
  const id=source.id,other=createObject('box','second');
  const v1=service.commit(id,1,'web',{commands:[{op:'add',object:other}]});
  service.nativeCreate(id);
  service.nativeCommit(id,1,[{op:'instantiate',sourceId:other.id,
    id:crypto.randomUUID(),position:[120,0,0]}]);
  service.activatePrimaryV2(id,2,2);
  const restored=service.nativeRestore(id,2,1);
  assert.equal(restored.document.metadata.revision,3);
  assert.equal(service.get(id).objects.length,2);
  assert.deepEqual(service.versions(id).map(v=>v.revision),[3,2,1]);
  service.rollbackPrimaryV1(id,3);
  assert.equal(service.get(id).revision,v1.revision);
  assert.equal(service.get(id).objects.length,2);
  assert.deepEqual(service.versions(id).map(v=>v.revision),[2,1]);
}));

test('native primary accepts structural edits on shared geometry without flattening linked definitions',()=>fixture(service=>{
  const source=service.create('structural primary');
  const target=source.objects[0],copyId=crypto.randomUUID();
  service.nativeCreate(source.id);
  service.nativeCommit(source.id,1,[{
    op:'instantiate',sourceId:target.id,id:copyId,position:[120,20,0]
  }]);
  service.activatePrimaryV2(source.id,1,2);
  const cutter=createObject('cylinder','cutter');
  cutter.position=[0,20,0];cutter.params.radius=6;cutter.params.height=60;
  const featureId=crypto.randomUUID();
  const newVersion=service.nativeCommit(source.id,2,[
    {op:'model_command',command:{op:'add',object:cutter}},
    {op:'model_command',command:{
      op:'add_boolean',targetId:target.id,toolId:cutter.id,
      featureId,operation:'subtract'
    }},
    {op:'model_command',command:{op:'rename_project',name:'native authoritative'}},
    {op:'model_command',command:{
      op:'group_create',id:crypto.randomUUID(),name:'paired',objectIds:[target.id,copyId]
    }}
  ]);
  assert.equal(newVersion.document.metadata.name,'native authoritative');
  assert.equal(newVersion.document.geometry.length,2);
  assert.equal(newVersion.document.scene.length,3);
  assert.equal(newVersion.document.features.booleans.length,1);
  assert.equal(service.get(source.id).objects.length,3);
  assert.equal(service.get(source.id).name,'native authoritative');
  assert.equal(service.nativeSceneHierarchy(source.id).instanceMode,'shared-geometry');
  assert.equal(service.nativeMesh(source.id).quality.valid,true);
  assert.equal(service.repo.get(source.id).name,'structural primary');
  assert.equal(instanceCommandsSchema.safeParse([{
    op:'model_command',command:{op:'duplicate',id:copyId,newId:crypto.randomUUID()}
  }]).success,false,'v1-only duplicate must not pass the native compatibility schema');
  assert.equal(service.nativeRead(source.id).document.metadata.revision,3);
  const toggled=service.nativeCommit(source.id,3,[{op:'model_command',command:{
    op:'set_boolean_enabled',targetId:target.id,featureId,enabled:false
  }}]);
  assert.equal(toggled.document.features.booleans[0].enabled,false);
  assert.equal(service.nativeMesh(source.id).quality.valid,true);
  assert.equal(service.nativeTravel(source.id,4,'undo').document.features.booleans[0].enabled,
    undefined);
}));
