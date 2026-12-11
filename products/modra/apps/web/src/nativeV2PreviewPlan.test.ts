/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BooleanFeature,GeometryDefinition,ModelDocument,ModelObject,PrimitiveParams,SceneNode,Vec3
} from '@modra/shared';
import {planNativeV2Preview} from './nativeV2PreviewPlan';

const id=(value:number)=>`${String(value).padStart(8,'0')}-0000-4000-8000-000000000000`;
const projectId=id(1);
const revision=7;
const boxParams=(width=40):PrimitiveParams=>({
  width,depth:30,height:20,radius:10,topRadius:0,innerRadius:3,segments:24,bevel:0
});

function object(value:number,kind:ModelObject['kind']='box',
  params=boxParams(),extra:Partial<ModelObject>={}):ModelObject{
  return {
    id:id(value),name:kind+' '+value,kind,params,
    position:[value*10,0,0],rotation:[0,0,0],scale:[1,1,1],
    color:'#829bb7',visible:true,...extra
  };
}
function sceneNode(value:number,geometryValue=value,
  extra:Partial<SceneNode>={}):SceneNode{
  return {
    id:id(value),geometryId:id(geometryValue),name:'node '+value,
    position:[value*10,0,0],rotation:[0,0,0],scale:[1,1,1],
    color:'#829bb7',visible:true,...extra
  };
}
function definition(value:number,kind:GeometryDefinition['kind']='box',
  params=boxParams(),extra:Partial<GeometryDefinition>={}):GeometryDefinition{
  return {id:id(value),kind,type:'primitive',params,...extra} as GeometryDefinition;
}
function features(objects:ModelObject[]):ModelDocument['features']{
  return {
    sources:[],
    booleans:objects.flatMap(value=>(value.modifiers??[]).map((modifier,index)=>({
      type:'boolean' as const,id:modifier.id,targetId:value.id,toolId:modifier.toolId,
      operation:modifier.operation,index,
      ...(modifier.enabled!==undefined?{enabled:modifier.enabled}:{})
    }))),
    modifierListOwners:objects.filter(value=>value.modifiers!==undefined).map(value=>value.id)
  };
}
function document(objects:ModelObject[],geometry:GeometryDefinition[],
  scene:SceneNode[],extra:Partial<ModelDocument>={}):ModelDocument{
  return {
    schemaVersion:2,
    metadata:{id:projectId,name:'preview',revision,unit:'mm',
      createdAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-01T00:00:00.000Z'},
    geometry,scene,features:features(objects),...extra
  };
}
function plan(objects:ModelObject[],geometry:GeometryDefinition[],scene:SceneNode[],
  commands:Parameters<typeof planNativeV2Preview>[0]['commands'],
  extra:Partial<ModelDocument>={},overrides:Partial<Parameters<typeof planNativeV2Preview>[0]>={}){
  return planNativeV2Preview({projectId,revision,document:document(objects,geometry,scene,extra),
    objects,commands,...overrides});
}

test('shared primitive geometry preview updates every linked instance only',()=>{
  const a=object(2),b=object(3),other=object(4,'sphere',{...boxParams(),radius:12});
  const objects=[a,b,other];
  const geometry=[definition(2),definition(4,'sphere',{...boxParams(),radius:12})];
  // a and b share geometry 2; other owns geometry 4.
  const scene=[sceneNode(2),sceneNode(3,2),sceneNode(4)];
  const next=boxParams(75);
  const result=plan(objects,geometry,scene,[{
    op:'geometry_update',geometryId:id(2),patch:{params:next}
  }]);
  assert.ok(result);
  assert.equal(result.kind,'geometry_update');
  assert.equal(result.baseRevision,revision);
  assert.deepEqual(result.affectedObjectIds,[id(2),id(3)]);
  assert.equal(result.objects.length,3);
  assert.deepEqual(result.objects[0].params,next);
  assert.deepEqual(result.objects[1].params,next);
  assert.deepEqual(result.objects[2].params,other.params);
  assert.deepEqual(result.request.scene.objects.map(value=>value.id),[id(2),id(3),id(4)]);
  assert.deepEqual(result.request.scene.objects[0].params,next);
  assert.deepEqual(result.request.scene.objects[1].params,next);
  // Inputs stay authoritative and are never mutated.
  assert.deepEqual(a.params,boxParams());
  assert.deepEqual(b.params,boxParams());
  assert.deepEqual(geometry[0].params,boxParams());
  // A shared instance keeps its own world presentation.
  assert.deepEqual(result.objects[0].position,[20,0,0]);
  assert.deepEqual(result.objects[1].position,[30,0,0]);
});

test('authoritative world objects are used instead of reimplementing group transforms',()=>{
  const world=object(2,undefined,boxParams(),{position:[100,20,30],rotation:[10,20,30],scale:[2,2,2]});
  const other=object(3,undefined,boxParams(),{position:[0,0,0]});
  const objects=[world,other];
  const geometry=[definition(2),definition(3)];
  const groups=[{id:id(9),name:'group',objectIds:[world.id]}];
  const groupTransforms={[id(9)]:{position:[100,20,30] as Vec3,rotation:[0,0,0] as Vec3,scale:1}};
  // Document-local scene values deliberately differ from the server projection.
  const scene=[sceneNode(2,2,{position:[0,0,0]}),sceneNode(3)];
  const result=plan(objects,geometry,scene,[{
    op:'geometry_update',geometryId:id(2),patch:{params:boxParams(90)}
  }],{groups,groupTransforms});
  assert.ok(result);
  assert.deepEqual(result.objects[0].position,[100,20,30]);
  assert.deepEqual(result.objects[0].rotation,[10,20,30]);
  assert.deepEqual(result.objects[0].scale,[2,2,2]);
  assert.deepEqual(result.request.scene.objects[0].position,[100,20,30]);
  assert.deepEqual(groupTransforms[id(9)],{position:[100,20,30],rotation:[0,0,0],scale:1});
});

test('scene transform preview uses the authoritative world patch',()=>{
  const target=object(2),other=object(3);
  const result=plan([target,other],[definition(2),definition(3)],
    [sceneNode(2),sceneNode(3)],[{op:'scene_update',id:target.id,patch:{
      position:[12,3,4],rotation:[0,90,0],scale:[2,1,1]
    }}]);
  assert.ok(result);
  assert.equal(result.kind,'scene_update');
  assert.deepEqual(result.affectedObjectIds,[target.id]);
  assert.deepEqual(result.objects[0].position,[12,3,4]);
  assert.deepEqual(result.objects[0].rotation,[0,90,0]);
  assert.deepEqual(result.objects[0].scale,[2,1,1]);
  assert.deepEqual(result.request.scene.objects[0].position,[12,3,4]);
  assert.deepEqual(target.position,[20,0,0]);
  // Name-only edits have no geometry to preview.
  assert.equal(plan([target,other],[definition(2),definition(3)],
    [sceneNode(2),sceneNode(3)],[{op:'scene_update',id:target.id,patch:{name:'新名称'}}]),
  undefined);
});

test('Boolean addition is projected without dropping the tool or other instances',()=>{
  const target=object(2),tool=object(3,'sphere',{...boxParams(),radius:14}),other=object(4);
  const featureId=id(99);
  const result=plan([target,tool,other],[definition(2),definition(3,'sphere',{...boxParams(),radius:14}),definition(4)],
    [sceneNode(2),sceneNode(3),sceneNode(4)],[{
      op:'add_boolean',targetId:target.id,toolId:tool.id,operation:'subtract',featureId
    }]);
  assert.ok(result);
  assert.equal(result.kind,'add_boolean');
  assert.deepEqual(result.affectedObjectIds,[target.id]);
  assert.equal(result.objects.length,3);
  assert.deepEqual(result.objects[0].modifiers,[{
    id:featureId,toolId:tool.id,operation:'subtract'
  }]);
  assert.deepEqual(result.objects[1].modifiers,undefined);
  assert.deepEqual(result.request.scene.objects[0].modifiers,[{
    id:featureId,toolId:tool.id,operation:'subtract'
  }]);
  // The tool remains in the bounded request because the kernel hides it.
  assert.equal(result.request.scene.objects[1].id,tool.id);
  assert.equal(target.modifiers,undefined);
});

test('rejects documents with sources, shells, unsupported geometry or stale projections',()=>{
  const a=object(2),b=object(3);
  const source={type:'profile' as const,targetId:a.id,sourceId:b.id};
  assert.equal(plan([a,b],[definition(2),definition(3)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}],
    {features:{...features([a,b]),sources:[source]}}),undefined);
  assert.equal(plan([a,b],[definition(2),definition(3)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}],
    {shells:[{id:id(8),name:'shell',objectIds:[a.id,b.id],tolerance:0.01}]}),undefined);
  const nurbs=object(2,'nurbsCurve');
  assert.equal(plan([nurbs],[{id:nurbs.id,kind:'nurbsCurve',type:'nurbs_curve',
    params:boxParams(),nurbsCurve:{degree:2,knots:[0,0,0,1,1,1],controls:[]}} as GeometryDefinition],
  [sceneNode(2)],[{op:'geometry_update',geometryId:nurbs.id,patch:{params:boxParams(50)}}]),
  undefined);
  // Object params must match the shared geometry definition at this revision.
  assert.equal(plan([object(2,undefined,boxParams(41))],[definition(2)],[sceneNode(2)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}]),undefined);
  assert.equal(plan([a,b],[definition(2),definition(3)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}],
    {metadata:{...document([a,b],[],[]).metadata,revision:revision+1}}),undefined);
  assert.equal(plan([a,b],[definition(2),definition(3)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}],
    {metadata:{...document([a,b],[],[]).metadata,id:id(5)}}),undefined);
  // Missing or duplicated scene/object membership is rejected.
  assert.equal(plan([a,b],[definition(2),definition(3)],[sceneNode(2),sceneNode(2)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}]),undefined);
  assert.equal(plan([a],[definition(2),definition(3)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}]),undefined);
  // Unused geometry definitions are ambiguous and rejected.
  assert.equal(plan([a,b],[definition(2),definition(3),definition(5)],[sceneNode(2),sceneNode(3)],
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}]),undefined);
});

test('rejects unsupported patches, values, feature conflicts and kernel limits',()=>{
  const a=object(2),b=object(3);
  const geometry=[definition(2),definition(3)];
  const scene=[sceneNode(2),sceneNode(3)];
  // Non-parameter geometry edits are outside the primitive-only preview.
  assert.equal(plan([a,b],geometry,scene,[{op:'geometry_update',geometryId:id(2),
    patch:{sketch:[[0,0],[10,0],[0,10]]}}]),undefined);
  assert.equal(plan([a,b],geometry,scene,[{op:'geometry_update',geometryId:id(2),
    patch:{params:boxParams(50),sketch:[[0,0],[10,0],[0,10]]}}]),undefined);
  // Server-lower or kernel-upper parameter bounds.
  assert.equal(plan([a,b],geometry,scene,[{op:'geometry_update',geometryId:id(2),
    patch:{params:{...boxParams(50),segments:5}}}]),undefined);
  assert.equal(plan([a,b],geometry,scene,[{op:'geometry_update',geometryId:id(2),
    patch:{params:{...boxParams(50),width:-1}}}]),undefined);
  // No-op and multi-command previews are not real changes.
  assert.equal(plan([a,b],geometry,scene,[{op:'geometry_update',geometryId:id(2),
    patch:{params:a.params}}]),undefined);
  assert.equal(plan([a,b],geometry,scene,[
    {op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}},
    {op:'geometry_update',geometryId:id(3),patch:{params:boxParams(50)}}
  ]),undefined);
  // Boolean scenes cannot have two expensive objects in the portable kernel.
  const feature=(value:number):BooleanFeature=>({
    id:id(value),toolId:b.id,operation:'subtract'
  });
  const first={...object(2),modifiers:[feature(51)]};
  const second={...object(3),modifiers:[feature(52)]};
  const other=object(4);
  assert.equal(plan([first,second,other],
    [definition(2),definition(3),definition(4)],
    [sceneNode(2),sceneNode(3),sceneNode(4)],
    [{op:'geometry_update',geometryId:id(4),patch:{params:boxParams(50)}}]),undefined);
  // A Boolean target/tool cannot be moved through the world preview because
  // the server also moves world-space cutters with their target.
  assert.equal(plan([first,second,other],
    [definition(2),definition(3),definition(4)],
    [sceneNode(2),sceneNode(3),sceneNode(4)],
    [{op:'scene_update',id:first.id,patch:{position:[1,2,3]}}]),undefined);
  // Scene values use the same server bounds.
  assert.equal(plan([a,b],geometry,scene,[{op:'scene_update',id:a.id,
    patch:{scale:[0,1,1]}}]),undefined);
  assert.equal(plan([a,b],geometry,scene,[{op:'scene_update',id:a.id,
    patch:{color:'blue'}}]),undefined);
});

test('rejects scenes beyond the bounded portable object count',()=>{
  const objects=Array.from({length:17},(_,index)=>object(index+2));
  const geometry=Array.from({length:17},(_,index)=>definition(index+2));
  const scene=Array.from({length:17},(_,index)=>sceneNode(index+2));
  assert.equal(plan(objects,geometry,scene,
    [{op:'geometry_update',geometryId:id(2),patch:{params:boxParams(50)}}]),undefined);
});
