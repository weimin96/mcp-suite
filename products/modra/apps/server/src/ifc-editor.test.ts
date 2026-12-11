import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {chmodSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import type {IfcEditOperation} from '@modra/shared';
import {editIfcBytes,IfcEditError} from './ifc-editor.js';
import {parseIfcBytes} from './ifc-import.js';

const fixture=fileURLToPath(new URL('../../../ifc/fixtures/valid-IFC4.ifc',import.meta.url));
const rejectionFixture=fileURLToPath(new URL('../../../ifc/fixtures/edit-rejections-IFC4.ifc',import.meta.url));
const python=process.env.MODRA_IFC_PYTHON??process.env.MODRA_IFC_VALIDATION_PYTHON;
if(!process.env.MODRA_IFC_PYTHON&&python)process.env.MODRA_IFC_PYTHON=python;
const skip=python?false:'set MODRA_IFC_PYTHON to an isolated Python with IfcOpenShell';
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');

function withEnv<T>(values:Record<string,string|undefined>,run:()=>Promise<T>):Promise<T>{
  const previous=Object.fromEntries(Object.keys(values).map(key=>[key,process.env[key]]));
  for(const [key,value] of Object.entries(values)){
    if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  return run().finally(()=>{
    for(const [key,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  });
}
function fixtureRoot(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'modra-ifc-editor-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('IFC editor changes Name/Description/Tag and existing typed scalar properties',{
  skip,timeout:120_000
},async()=>{
  const source=readFileSync(fixture);
  const before=await parseIfcBytes(source);
  const wall=before.elements.find(element=>element.ifcClass==='IfcWall');
  assert.ok(wall);
  const propertySet=wall.propertySets.find(set=>set.name==='Pset_WallCommon');
  assert.ok(propertySet);
  const thermal=propertySet.properties.find(property=>property.name==='ThermalTransmittance');
  const fireRating=propertySet.properties.find(property=>property.name==='FireRating');
  const isExternal=propertySet.properties.find(property=>property.name==='IsExternal');
  assert.ok(thermal?.valueType&&fireRating?.valueType&&isExternal?.valueType);

  const operations:IfcEditOperation[]=[
    {kind:'setElementAttribute',globalId:wall.globalId,attribute:'Name',value:'Edited fixture wall'},
    {kind:'setElementAttribute',globalId:wall.globalId,attribute:'Description',value:'Edited by adapter'},
    {kind:'setElementAttribute',globalId:wall.globalId,attribute:'Tag',value:'W-EDIT'},
    {kind:'setElementProperty',globalId:wall.globalId,
      propertySetGlobalId:propertySet.globalId,property:'ThermalTransmittance',
      valueType:thermal.valueType,value:0.32},
    {kind:'setElementProperty',globalId:wall.globalId,
      propertySetName:'Pset_WallCommon',property:'FireRating',
      valueType:fireRating.valueType,value:'3h'},
    {kind:'setElementProperty',globalId:wall.globalId,
      propertySetGlobalId:propertySet.globalId,property:'IsExternal',
      valueType:isExternal.valueType,value:false}
  ];
  const result=await editIfcBytes(source,operations);
  const editedBytes=Buffer.from(result.bytes);
  assert.notDeepEqual(editedBytes,source);
  assert.equal(digest(editedBytes),result.parsed.summary.digest);
  assert.equal(editedBytes.length,result.parsed.summary.byteLength);
  assert.deepEqual(readFileSync(fixture),source,'the source file must not be modified');

  const editedWall=result.parsed.elements.find(element=>element.globalId===wall.globalId);
  assert.ok(editedWall);
  assert.equal(editedWall.name,'Edited fixture wall');
  assert.equal(editedWall.description,'Edited by adapter');
  assert.equal(editedWall.tag,'W-EDIT');
  assert.equal(editedWall.ifcClass,wall.ifcClass);
  assert.deepEqual(editedWall.spatialPath,wall.spatialPath);
  assert.equal(editedWall.containerGlobalId,wall.containerGlobalId);
  const editedSet=editedWall.propertySets.find(set=>set.globalId===propertySet.globalId);
  assert.ok(editedSet);
  assert.equal(editedSet.properties.find(property=>property.name==='ThermalTransmittance')?.value,0.32);
  assert.equal(editedSet.properties.find(property=>property.name==='FireRating')?.value,'3h');
  assert.equal(editedSet.properties.find(property=>property.name==='IsExternal')?.value,false);
  assert.equal(editedSet.properties.find(property=>property.name==='ThermalTransmittance')?.valueType,
    thermal.valueType);

  assert.deepEqual(result.parsed.spatial,before.spatial);
  assert.deepEqual(result.parsed.summary.counts,before.summary.counts);
  assert.deepEqual(result.parsed.summary.bounds,before.summary.bounds);
  const unchangedSlab=result.parsed.elements.find(element=>element.ifcClass==='IfcSlab');
  const sourceSlab=before.elements.find(element=>element.ifcClass==='IfcSlab');
  assert.deepEqual(unchangedSlab,sourceSlab,'unrelated elements must keep their parsed semantics');
});

test('IFC editor rejects strict request violations before running a process',async()=>{
  const bytes=Buffer.from('ISO-10303-21;');
  const invalid:unknown[]=[
    [],
    [{kind:'setElementAttribute',globalId:'1lN$yzQvT4CPFWdCnNuRNi',attribute:'Name',value:'x',extra:true}],
    [{kind:'setElementAttribute',globalId:'1lN$yzQvT4CPFWdCnNuRNi',attribute:'ObjectType',value:'x'}],
    [{kind:'setElementProperty',globalId:'1lN$yzQvT4CPFWdCnNuRNi',
      property:'ThermalTransmittance',valueType:'IfcThermalTransmittanceMeasure',value:0.3}],
    [{kind:'setElementProperty',globalId:'1lN$yzQvT4CPFWdCnNuRNi',
      propertySetGlobalId:'109oj_91TFWuy_xOOg3NbI',property:'ThermalTransmittance',
      valueType:'NotAnIfcType',value:0.3}],
    Array.from({length:65},()=>({
      kind:'setElementAttribute',globalId:'1lN$yzQvT4CPFWdCnNuRNi',attribute:'Name',value:'x'
    }))
  ];
  for(const operations of invalid){
    await assert.rejects(()=>editIfcBytes(bytes,operations as IfcEditOperation[]),
      error=>error instanceof IfcEditError&&error.code==='invalid_request'&&error.status===400);
  }
});

test('IFC editor surfaces Python semantic rejections with explicit codes',{
  skip,timeout:120_000
},async()=>{
  const source=readFileSync(rejectionFixture);
  const parsed=await parseIfcBytes(source);
  const wall=parsed.elements.find(element=>element.ifcClass==='IfcWall');
  assert.ok(wall);
  const shared=wall.propertySets.find(set=>set.name==='Pset_Shared');
  assert.ok(shared);
  await assert.rejects(()=>editIfcBytes(source,[{
    kind:'setElementProperty',globalId:wall.globalId,
    propertySetGlobalId:shared.globalId,property:'SharedValue',
    valueType:'IfcLabel',value:'changed'
  }]),error=>error instanceof IfcEditError&&error.code==='shared_property_set'&&
    error.status===422&&error.outcome==='rejected');

  const valid=readFileSync(fixture);
  const validParsed=await parseIfcBytes(valid);
  const validWall=validParsed.elements.find(element=>element.ifcClass==='IfcWall');
  const validSet=validWall?.propertySets.find(set=>set.name==='Pset_WallCommon');
  assert.ok(validWall&&validSet);
  await assert.rejects(()=>editIfcBytes(valid,[{
    kind:'setElementProperty',globalId:validWall.globalId,
    propertySetGlobalId:validSet.globalId,property:'ThermalTransmittance',
    valueType:'IfcReal',value:0.4
  }]),error=>error instanceof IfcEditError&&error.code==='property_type_mismatch'&&
    error.status===422);
});

test('IFC editor reports explicit unavailability when the interpreter is not configured',{
  skip,timeout:120_000
},async()=>{
  const source=readFileSync(fixture);
  await withEnv({MODRA_IFC_PYTHON:undefined,MODRA_IFC_TIMEOUT_MS:undefined},async()=>{
    await assert.rejects(()=>editIfcBytes(source,[{
      kind:'setElementAttribute',globalId:'1lN$yzQvT4CPFWdCnNuRNi',attribute:'Name',value:'x'
    }]),error=>error instanceof IfcEditError&&error.code==='ifc_edit_unavailable'&&
      error.status===503);
  });
});

test('IFC editor process is killed by the configured bounded timeout',{
  skip,timeout:120_000
},async t=>{
  const root=fixtureRoot(t);
  const script=join(root,'slow-python');
  writeFileSync(script,'#!/bin/sh\nsleep 10\n');
  chmodSync(script,0o755);
  const source=readFileSync(fixture);
  await withEnv({MODRA_IFC_PYTHON:script,MODRA_IFC_TIMEOUT_MS:'200'},async()=>{
    const started=Date.now();
    await assert.rejects(()=>editIfcBytes(source,[{
      kind:'setElementAttribute',globalId:'1lN$yzQvT4CPFWdCnNuRNi',attribute:'Name',value:'x'
    }]),error=>error instanceof IfcEditError&&error.code==='ifc_edit_timeout'&&
      error.status===504);
    assert.ok(Date.now()-started<5_000,'timeout must stop the editor process promptly');
  });
});

test('IFC editor rejects a response whose edited digest does not match its bytes',{
  skip,timeout:120_000
},async t=>{
  const root=fixtureRoot(t);
  const source=readFileSync(fixture);
  const globalId='1lN$yzQvT4CPFWdCnNuRNi';
  const payload={
    format:'modra-ifc-editor',version:1,ok:true,outcome:'edited',
    source:{sha256:digest(source),bytes:source.length,schema:'IFC4'},
    edited:{ifcBase64:source.toString('base64'),sha256:'0'.repeat(64),
      bytes:source.length,schema:'IFC4'},
    output:{upAxis:'Y',lengthUnit:'mm',coordinateSystem:'Y_UP_MM',
      ifcToModra:'ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)'},
    counts:{elements:2,propertySets:2,vertices:16,triangles:24,spatialNodes:4},
    operations:[{kind:'setElementAttribute',globalId,ifcClass:'IfcWall',
      attribute:'Name',previous:'Fixture wall',value:'x'}],
    editedElementIds:[globalId],
    preservation:{entityIdsUnchanged:true,entityAttributesUnchanged:true,
      tessellationUnchanged:true,spatialUnchanged:true,semanticUnchanged:true,
      parserRevalidated:true,schemaValidated:true},
    digests:{tessellationSha256:'1'.repeat(64),spatialSha256:'2'.repeat(64)}
  };
  const script=join(root,'tampered-python');
  writeFileSync(script,`#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify(payload)}'\n`);
  chmodSync(script,0o755);
  await withEnv({MODRA_IFC_PYTHON:script},async()=>{
    await assert.rejects(()=>editIfcBytes(source,[{
      kind:'setElementAttribute',globalId,attribute:'Name',value:'x'
    }]),error=>error instanceof IfcEditError&&error.code==='ifc_edit_invalid_result'&&
      error.status===502);
  });
});
