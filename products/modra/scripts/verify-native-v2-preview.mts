import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import type {
  GeometryDefinition,ModelDocument,ModelObject,PrimitiveParams,Project,SceneNode
} from '@modra/shared';
import {planNativeV2Preview} from '../apps/web/src/nativeV2PreviewPlan.ts';
import {materializeSharedObjects,normalizeProject} from '../apps/server/src/model-document.ts';
import {loadModraWasm} from './modra-wasm.mjs';
import {
  hasCurrentWasmArtifact,kernelDirectory,wasmArtifact
} from './modra-web-wasm-artifact.mjs';

// This parity check deliberately uses the checked-in Web artifact rather than
// rebuilding the kernel: it verifies the same bytes the optional workbench
// preview loads in a browser.
if(!hasCurrentWasmArtifact()){
  throw new Error('Current Web WASM artifact is missing or stale; run '+
    'node products/modra/scripts/build-modra-web-wasm.mjs first');
}
const nativeBinary=process.argv[2]??
  join(kernelDirectory,'target/release/modra-kernel');
if(!existsSync(nativeBinary)){
  throw new Error('Native kernel binary not found: '+nativeBinary+' (pass it as argv[2])');
}

const id=(value:number)=>`${String(value).padStart(8,'0')}-0000-4000-8000-000000000000`;
const projectId=id(1);
const revision=11;
const params=(width=40):PrimitiveParams=>({
  width,depth:30,height:20,radius:10,topRadius:0,innerRadius:3,segments:24,bevel:0
});
function object(value:number,kind:ModelObject['kind']='box',
  overrides:Partial<ModelObject>={}):ModelObject{
  return {
    id:id(value),name:kind+' '+value,kind,params:params(),
    position:[value*10,0,0],rotation:[0,0,0],scale:[1,1,1],
    color:'#829bb7',visible:true,...overrides
  };
}
function sceneNode(value:number,geometryValue=value):SceneNode{
  return {id:id(value),geometryId:id(geometryValue),name:'node '+value,
    position:[value*10,0,0],rotation:[0,0,0],scale:[1,1,1],
    color:'#829bb7',visible:true};
}
function definition(value:number,kind:GeometryDefinition['kind']='box'):
  GeometryDefinition{
  const sized=kind==='sphere'?{...params(),radius:14}:params();
  return {id:id(value),kind,type:'primitive',params:sized};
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
  scene:SceneNode[]):ModelDocument{
  return {
    schemaVersion:2,
    metadata:{id:projectId,name:'parity',revision,unit:'mm',
      createdAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-01T00:00:00.000Z'},
    geometry,scene,features:features(objects)
  };
}
function requestFor(objects:ModelObject[],geometry:GeometryDefinition[],
  scene:SceneNode[],commands:Parameters<typeof planNativeV2Preview>[0]['commands']){
  const result=planNativeV2Preview({projectId,revision,
    document:document(objects,geometry,scene),objects,commands});
  assert.ok(result,'expected a supported projection');
  return result;
}
function native(command:string,input:Buffer){
  const result=spawnSync(nativeBinary,[command],{input,encoding:'utf8',
    maxBuffer:32*1024*1024});
  if(result.error)throw result.error;
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
const encode=(value:unknown)=>Buffer.from(JSON.stringify(value));
function compareFloats(actual:number[],expected:number[],label:string){
  assert.equal(actual.length,expected.length,label);
  for(let index=0;index<actual.length;index++){
    const tolerance=2e-5*Math.max(1,Math.abs(expected[index]));
    if(!Number.isFinite(actual[index])||!Number.isFinite(expected[index])||
      Math.abs(actual[index]-expected[index])>tolerance)
      assert.fail(`${label}[${index}]: ${actual[index]} vs ${expected[index]}, tolerance ${tolerance}`);
  }
}
function compareMesh(actual:any,expected:any,label:string){
  assert.equal(actual.triangles,expected.triangles,label);
  assert.equal(actual.parts.length,expected.parts.length,label);
  if(expected.bounds){
    compareFloats(actual.bounds.min,expected.bounds.min,label+' min bounds');
    compareFloats(actual.bounds.max,expected.bounds.max,label+' max bounds');
  }else assert.equal(actual.bounds,null,label);
  for(const [index,part] of actual.parts.entries()){
    const {positions,normals,...exact}=part;
    const {positions:expectedPositions,normals:expectedNormals,...expectedExact}=
      expected.parts[index];
    assert.deepEqual(exact,expectedExact,`${label} part ${index} metadata and topology`);
    compareFloats(positions,expectedPositions,`${label} part ${index} positions`);
    compareFloats(normals,expectedNormals,`${label} part ${index} normals`);
  }
}

const module=await WebAssembly.compile(await readFile(wasmArtifact));
const wasm=await loadModraWasm(module);

function verify(name:string,plan:ReturnType<typeof requestFor>){
  const nativeRequest=encode(plan.request);
  const portable=native('mesh-v1',nativeRequest);
  assert.equal(portable.version,1,name);
  assert.ok(!portable.error,`${name}: ${JSON.stringify(portable.error)}`);
  const legacy=native('mesh',encode(plan.request.scene));
  compareMesh(portable.mesh,legacy,`${name} portable/legacy native`);
  const wasmMesh=wasm.evaluate(plan.request);
  assert.equal(wasmMesh.version,1,name);
  assert.ok(!wasmMesh.error,`${name}: ${JSON.stringify(wasmMesh.error)}`);
  compareMesh(wasmMesh.mesh,portable.mesh,`${name} wasm/native`);
  // The projected world projection must describe the exact scene sent to the
  // kernel, including every retained instance and hidden Boolean tool.
  assert.deepEqual(plan.request.scene.objects.map(item=>item.id),
    plan.objects.map(item=>item.id),`${name} scene membership`);
  return portable.mesh;
}

const sharedA=object(2),sharedB=object(3),
  other=object(4,'sphere',{params:{...params(),radius:14}});
const sharedGeometry=[definition(2),definition(4,'sphere')];
const sharedScene=[sceneNode(2),sceneNode(3,2),sceneNode(4)];
const shared=requestFor([sharedA,sharedB,other],sharedGeometry,sharedScene,[{
  op:'geometry_update',geometryId:id(2),patch:{params:params(75)}
}]);
assert.deepEqual(shared.affectedObjectIds,[id(2),id(3)]);
const sharedMesh=verify('shared geometry update',shared);
assert.deepEqual(sharedMesh.parts.map((part:{id:string})=>part.id),[id(2),id(3),id(4)]);
console.log(`PASS shared geometry update native/WASM parity (${sharedMesh.triangles} triangles)`);

const moved=object(2,undefined,{position:[80,10,-20],rotation:[25,-40,15],
  scale:[2,0.5,1.7]});
const movedPlan=requestFor([moved,object(3)],[definition(2),definition(3)],
  [sceneNode(2),sceneNode(3)],[{op:'scene_update',id:moved.id,patch:{
    position:[12,34,56],rotation:[10,70,-30],scale:[1.5,2,0.75]
  }}]);
const movedMesh=verify('scene transform update',movedPlan);
assert.deepEqual(movedMesh.parts[0].positions.slice(0,3).length,3);
console.log(`PASS scene transform update native/WASM parity (${movedMesh.triangles} triangles)`);

const tool=object(3,'sphere',{params:{...params(),radius:14}});
const booleanObjects=[object(2),tool,object(4)];
const booleanPlan=requestFor(booleanObjects,[definition(2),definition(3,'sphere'),
  definition(4)],[sceneNode(2),sceneNode(3),sceneNode(4)],[{
  op:'add_boolean',targetId:id(2),toolId:id(3),operation:'subtract',featureId:id(99)
}]);
const booleanMesh=verify('Boolean addition',booleanPlan);
assert.deepEqual(booleanMesh.parts.map((part:{id:string})=>part.id),[id(2),id(4)]);
console.log(`PASS Boolean addition native/WASM parity (${booleanMesh.triangles} triangles)`);

const rejected=planNativeV2Preview({projectId,revision,
  document:{...document([sharedA,sharedB],[definition(2),definition(3)],
    [sceneNode(2),sceneNode(3)]),features:{...features([sharedA,sharedB]),
    sources:[{type:'profile',targetId:sharedA.id,sourceId:sharedB.id}]}},
  objects:[sharedA,sharedB],commands:[{
    op:'geometry_update',geometryId:id(2),patch:{params:params(75)}
  }]});
assert.equal(rejected,undefined,'source-linked scenes must not produce a preview');
console.log('PASS unsupported source-linked scene is rejected without a false preview');

// Verify the projection through the real server document adapter instead of a
// hand-built document. The Web preview must consume exactly the world objects
// that `api.native.objects` serves for a grouped shared-geometry branch.
const groupedObjects=[object(2),object(3),
  object(4,'sphere',{params:{...params(),radius:14}})];
const sourceProject:Project={
  id:projectId,name:'server projection',revision:1,unit:'mm',
  objects:groupedObjects,groups:[{id:id(9),name:'group',objectIds:[id(2),id(3)]}],
  brepShells:[],undoStack:[],redoStack:[],
  createdAt:'2025-01-01T00:00:00.000Z',updatedAt:'2025-01-01T00:00:00.000Z'
};
const serverDocument=normalizeProject(sourceProject);
serverDocument.metadata.revision=revision;
// Two scene nodes share the first definition and no longer own a second one.
serverDocument.geometry=serverDocument.geometry.filter(item=>item.id!==id(3));
serverDocument.scene.find(node=>node.id===id(3))!.geometryId=id(2);
serverDocument.groupTransforms={[id(9)]:{position:[5,6,7],rotation:[0,45,0],scale:2}};
const serverObjects=materializeSharedObjects(serverDocument);
const serverPlan=planNativeV2Preview({projectId,revision,
  document:serverDocument,objects:serverObjects,commands:[{
    op:'geometry_update',geometryId:id(2),patch:{params:params(88)}
  }]});
assert.ok(serverPlan,'server-projected shared geometry must be previewable');
assert.deepEqual(serverPlan.objects.map(item=>item.position),
  serverObjects.map(item=>item.position));
assert.deepEqual(serverPlan.objects.map(item=>item.params),
  serverObjects.map((item,index)=>index<2?params(88):item.params));
const serverMesh=verify('server-adapter grouped shared geometry',serverPlan);
assert.deepEqual(serverMesh.parts.map((part:{id:string})=>part.id),
  [id(2),id(3),id(4)]);
console.log(`PASS server document projection native/WASM parity (${serverMesh.triangles} triangles)`);
