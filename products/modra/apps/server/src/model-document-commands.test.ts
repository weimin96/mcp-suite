import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createObject,type ModelDocument} from '@modra/shared';
import {applyCommands,newProject} from './domain.js';
import {editModelDocument} from './model-document-commands.js';
import {normalizeProject,restoreLegacyProject} from './model-document.js';

test('mixed scene and geometry patch edits only their respective v2 partitions',()=>{
  const project=newProject('editable');
  const original=normalizeProject(project);
  const id=project.objects[0].id;
  const geometryBefore=structuredClone(original.geometry[0]);
  const update=editModelDocument(original,{
    op:'update',id,patch:{
      name:'Updated in scene',position:[2,3,4],
      color:'#aabbcc',visible:false
    }
  });
  assert.deepEqual(update.geometry[0],geometryBefore);
  assert.equal(update.scene[0].name,'Updated in scene');
  assert.deepEqual(update.scene[0].position,[2,3,4]);
  assert.equal(original.scene[0].name,project.objects[0].name);
  const combined=editModelDocument(update,{
    op:'update',id,patch:{
      params:{...project.objects[0].params,width:70},
      rotation:[0,30,0],scale:[2,2,2]
    }
  });
  assert.equal(combined.geometry[0].params.width,70);
  assert.deepEqual(combined.scene[0].rotation,[0,30,0]);
  assert.deepEqual(combined.scene[0].scale,[2,2,2]);
  assert.deepEqual(restoreLegacyProject(combined).objects[0],
    applyCommands(project,[
      {op:'update',id,patch:{
        name:'Updated in scene',position:[2,3,4],
        color:'#aabbcc',visible:false
      }},
      {op:'update',id,patch:{
        params:{...project.objects[0].params,width:70},
        rotation:[0,30,0],scale:[2,2,2]
      }}
    ]).objects[0]);
});

test('source links and geometry fields are independently editable with null unlink semantics',()=>{
  const project=newProject('feature edits');
  const profile=createObject('profile','profile');
  const path=createObject('spline','spline');
  const sweep=createObject('sweep','sweep');
  const loft=createObject('loft','loft');
  const second=createObject('profile','second');
  project.objects.push(profile,path,sweep,loft,second);
  const original=normalizeProject(project);
  let draft=editModelDocument(original,{
    op:'update',id:sweep.id,patch:{profileRef:profile.id,pathRef:path.id}
  });
  assert.deepEqual(draft.features.sources.filter(item=>item.targetId===sweep.id)
    .map(item=>item.type),['profile','path']);
  draft=editModelDocument(draft,{
    op:'update',id:loft.id,patch:{loftRefs:[
      {profileId:profile.id,height:-10},{profileId:second.id,height:15}
    ]}
  });
  assert.deepEqual(restoreLegacyProject(draft).objects.find(o=>o.id===loft.id)?.loftRefs,[
    {profileId:profile.id,height:-10},{profileId:second.id,height:15}
  ]);
  assert.throws(()=>editModelDocument(draft,{
    op:'update',id:sweep.id,patch:{sketch:[[0,0],[1,0],[1,1]]}
  }),/引用外部截面/);
  draft=editModelDocument(draft,{
    op:'update',id:sweep.id,patch:{
      profileRef:null,pathRef:null,
      sketch:[[-10,-10],[10,-10],[10,10],[-10,10]]
    }
  });
  assert.deepEqual(draft.features.sources.filter(item=>item.targetId===sweep.id),[]);
  assert.equal(restoreLegacyProject(draft).objects.find(o=>o.id===sweep.id)?.profileRef,
    undefined);
  assert.deepEqual(original.features.sources,[],'failed and successful draft edits must not mutate source');
});

test('v2 Boolean steps preserve stable IDs, ordering and suppressed states',()=>{
  const project=newProject('Boolean commands');
  const target=project.objects[0];
  const cutter1=createObject('cylinder'),cutter2=createObject('sphere');
  project.objects.push(cutter1,cutter2);
  const feature1=crypto.randomUUID(),feature2=crypto.randomUUID();
  let doc=normalizeProject(project);
  doc=editModelDocument(doc,{
    op:'add_boolean',targetId:target.id,toolId:cutter1.id,
    featureId:feature1,operation:'subtract'
  });
  doc=editModelDocument(doc,{
    op:'add_boolean',targetId:target.id,toolId:cutter2.id,
    featureId:feature2,operation:'union'
  });
  doc=editModelDocument(doc,{
    op:'set_boolean_enabled',targetId:target.id,featureId:feature1,enabled:false
  });
  doc=editModelDocument(doc,{
    op:'move_boolean_feature',targetId:target.id,featureId:feature2,direction:'up'
  });
  const features=restoreLegacyProject(doc).objects[0].modifiers!;
  assert.deepEqual(features.map(item=>item.id),[feature2,feature1]);
  assert.equal(features[1].enabled,false);
  assert.deepEqual(doc.features.booleans.filter(item=>item.targetId===target.id)
    .map(item=>item.index),[1,0]);
  assert.throws(()=>editModelDocument(doc,{
    op:'move_boolean_feature',targetId:target.id,featureId:feature2,direction:'up'
  }),/边界/);
  const removed=editModelDocument(doc,{
    op:'remove_boolean',targetId:target.id,featureId:feature1
  });
  assert.deepEqual(restoreLegacyProject(removed).objects[0].modifiers?.map(i=>i.id),[feature2]);
  assert.equal(removed.features.booleans[0].index,0);
  assert.equal(doc.features.booleans.length,2);
});

test('invalid mixed commands leave the originating v1 project and v2 document unchanged',()=>{
  const project=newProject('atomicity');
  const start=normalizeProject(project);
  const fingerprint=JSON.stringify(start);
  const id=project.objects[0].id;
  assert.throws(()=>editModelDocument(start,{
    op:'update',id,patch:{name:'changed',foo:'unknown'} as never
  }),/不支持的对象修改字段/);
  assert.equal(JSON.stringify(start),fingerprint);
  assert.throws(()=>applyCommands(project,[
    {op:'update',id,patch:{name:'changed'}},
    {op:'add_boolean',targetId:id,toolId:id,featureId:crypto.randomUUID(),operation:'union'}
  ]),/不能用自身进行布尔运算/);
  assert.equal(project.objects[0].name,'立方体');
});
