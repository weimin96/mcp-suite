import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createObject,type MeshPart,type MeshResult,type Project} from '@modra/shared';
import {exportIfc} from './ifc-export.js';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';
import {mcpServer} from './mcp.js';
import {createRemoteService} from './remote-service.js';
import {artifactOptions} from './artifact-contract.js';
import {rootFor} from './test-http-fixture.js';

const object=createObject('box',"构件𠮷'\\");
const project:Project={id:crypto.randomUUID(),name:'IFC 校验',unit:'mm',revision:1,
  objects:[object],createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'};
const closed:MeshPart={id:'closed',ownerId:object.id,name:'Closed part',color:object.color,
  positions:[1,2,3,5,2,3,1,8,3,1,2,10],indices:[0,2,1,0,1,3,0,3,2,1,2,3],normals:[]};
const open:MeshPart={id:'open',ownerId:object.id,name:'Open part',color:object.color,
  positions:new Float32Array([10,20,30,20,20,30,10,23,30]),indices:new Uint32Array([0,1,2]),normals:[]};
const mesh:MeshResult={parts:[closed,open],triangles:5,bounds:null};

test('IFC exports deterministic data and rejects malformed or oversize mesh input',()=>{
  assert.deepEqual(exportIfc(project,mesh),exportIfc(project,mesh));
  const withPart=(part:MeshPart)=>()=>exportIfc(project,{...mesh,parts:[part]});
  assert.throws(withPart({...open,indices:[0,1,3]}),/索引/);
  assert.throws(withPart({...open,indices:[0,1,1]}),/退化/);
  assert.throws(withPart({...open,ownerId:'unknown'}),/所属对象/);
  assert.throws(withPart({...open,positions:[NaN,0,0,0,1,0,0,0,1]}),/有限数/);
  assert.throws(withPart({...open,positions:new Float32Array(500_001*3)}),/上限/);
  assert.throws(()=>exportIfc(project,{...mesh,parts:Array(2_001).fill(open)}),/上限/);
});

test('MCP generates an IFC download link through the scoped project worker',async t=>{
  const pool=createRemoteService({projectRoot:rootFor(t)});
  const owner=pool.forSpace('default'),other=pool.forSpace(crypto.randomUUID());
  const server=mcpServer(owner);
  const client=new Client({name:'ifc-export-test',version:'1.0.0'});
  t.after(async()=>{await client.close();await server.close();await pool.close();});
  const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
  await server.connect(serverWire);
  await client.connect(clientWire);
  const saved=await owner.create('IFC worker test');
  const result=await client.callTool({name:'model_export_ifc',arguments:{projectId:saved.id}});
  assert.ok(!result.isError,JSON.stringify(result));
  const [item]=(result.content as {text:string}[]);
  const metadata=JSON.parse(item!.text);
  const url=new URL(metadata.downloadPath,'http://localhost');
  assert.equal(url.pathname,`/api/projects/${saved.id}/artifacts`);
  const options=artifactOptions(Object.fromEntries(url.searchParams));
  assert.deepEqual(options,{format:'ifc'});
  assert.deepEqual(Object.fromEntries(url.searchParams),{
    format:'ifc',revision:'1',source:'v1',digest:metadata.digest
  });
  assert.match(metadata.digest,/^[a-f0-9]{64}$/);
  const output=await owner.projectArtifact(saved.id,options,metadata,true);
  assert.equal(output.buffer!.byteLength,metadata.byteLength);
  await assert.rejects(()=>other.projectArtifact(saved.id,options,metadata,true),/项目不存在/);
});

const python=process.env.MODRA_IFC_VALIDATION_PYTHON;
test('IfcOpenShell validates IFC4 schema, spatial structure, tessellation and stable identities',{
  skip:python?false:'set MODRA_IFC_VALIDATION_PYTHON to an isolated Python with IfcOpenShell'
},t=>{
  const dir=rootFor(t);
  writeFileSync(join(dir,'original.ifc'),exportIfc(project,mesh));
  writeFileSync(join(dir,'updated.ifc'),exportIfc({...project,revision:2,name:'Renamed',
    objects:[{...object,name:'Renamed object'}]},{...mesh,parts:[open,closed]}));
  writeFileSync(join(dir,'other.ifc'),exportIfc({...project,id:crypto.randomUUID()},mesh));
  const service=new ModraService(new ProjectRepository(join(dir,'projects')));
  const saved=service.createProject(crypto.randomUUID(),'Saved head');
  service.commit(saved.id,1,'test',{commands:[{
    op:'update',id:saved.objects[0]!.id,patch:{position:[10,25,30],scale:[1,2,3]}
  }]});
  const artifact={format:'ifc'} as const;
  const v1=service.projectArtifact(saved.id,artifact,undefined,true);
  assert.equal(v1.source,'v1');
  assert.equal(v1.revision,2);
  writeFileSync(join(dir,'saved-v1.ifc'),v1.buffer!);
  service.nativeCreate(saved.id);
  const instanceId=crypto.randomUUID();
  service.nativeCommit(saved.id,1,[{
    op:'instantiate',sourceId:saved.objects[0]!.id,id:instanceId,position:[150,25,30]
  }]);
  service.activatePrimaryV2(saved.id,2,2);
  assert.throws(()=>service.projectArtifact(saved.id,artifact,v1,true));
  const v2=service.projectArtifact(saved.id,artifact,undefined,true);
  assert.equal(v2.source,'v2');
  assert.equal(v2.revision,2);
  writeFileSync(join(dir,'saved-v2.ifc'),v2.buffer!);
  const result=spawnSync(python!,['-c',String.raw`
import sys
from pathlib import Path
import ifcopenshell
import ifcopenshell.guid
import ifcopenshell.geom
import ifcopenshell.validate

root, expected_id, expected_name = Path(sys.argv[1]), sys.argv[2], sys.argv[3]

def validate(name):
    model = ifcopenshell.open(str(root / name))
    assert model.schema == "IFC4"
    logger = ifcopenshell.validate.json_logger()
    ifcopenshell.validate.validate(model, logger)
    assert not logger.statements, logger.statements
    return model

model = validate("original.ifc")
project, = model.by_type("IfcProject")
site, = model.by_type("IfcSite")
building, = model.by_type("IfcBuilding")
storey, = model.by_type("IfcBuildingStorey")
assert project.Name == "IFC 校验"
assert {(rel.RelatingObject, tuple(rel.RelatedObjects))
        for rel in model.by_type("IfcRelAggregates")} == {
            (project, (site,)), (site, (building,)), (building, (storey,))}
unit, = project.UnitsInContext.Units
assert (unit.UnitType, unit.Prefix, unit.Name) == ("LENGTHUNIT", "MILLI", "METRE")
proxy, = model.by_type("IfcElement")
assert proxy.is_a() == "IfcBuildingElementProxy" and proxy.PredefinedType == "NOTDEFINED"
assert proxy.Name == expected_name and proxy.Tag == expected_id
containment, = model.by_type("IfcRelContainedInSpatialStructure")
assert containment.RelatingStructure == storey and containment.RelatedElements == (proxy,)
assert proxy.ObjectPlacement.PlacementRelTo == storey.ObjectPlacement
pset, = model.by_type("IfcPropertySet")
assert pset.Name == "ModraObject"
properties = {prop.Name: prop.NominalValue.wrappedValue for prop in pset.HasProperties}
assert properties["ObjectId"] == expected_id and properties["Kind"] == "box"
assert properties["Color"] == "#829bb7" and properties["Parameter.width"] == 40
representation, = proxy.Representation.Representations
assert representation.RepresentationType == "Tessellation"
tetrahedron, triangle = representation.Items
assert tetrahedron.Coordinates.CoordList == ((1., -3., 2.), (5., -3., 2.), (1., -3., 8.), (1., -10., 2.))
assert triangle.Coordinates.CoordList == ((10., -30., 20.), (20., -30., 20.), (10., -30., 23.))
assert tetrahedron.CoordIndex == ((1, 3, 2), (1, 2, 4), (1, 4, 3), (2, 3, 4))
assert triangle.CoordIndex == ((1, 2, 3),)
assert all(item.Closed is None for item in representation.Items)
settings = ifcopenshell.geom.settings()
settings.set("use-world-coords", True)
geometry = ifcopenshell.geom.create_shape(settings, proxy)
assert len(geometry.geometry.faces) == 15
assert abs(max(geometry.geometry.verts[2::3]) - .023) < 1e-9

ids = [entity.GlobalId for entity in model.by_type("IfcRoot")]
assert len(ids) == len(set(ids))
assert all(ifcopenshell.guid.compress(ifcopenshell.guid.expand(guid)) == guid for guid in ids)
updated = validate("updated.ifc")
assert {entity.GlobalId for entity in updated.by_type("IfcRoot")} == set(ids)
other = validate("other.ifc")
assert not set(ids) & {entity.GlobalId for entity in other.by_type("IfcRoot")}
legacy = validate("saved-v1.ifc")
native = validate("saved-v2.ifc")
original, = legacy.by_type("IfcBuildingElementProxy")
by_tag = {item.Tag: item for item in native.by_type("IfcBuildingElementProxy")}
assert set(by_tag) == {original.Tag, sys.argv[4]}
assert by_tag[original.Tag].GlobalId == original.GlobalId

def bounds(element):
    shape = ifcopenshell.geom.create_shape(settings, element)
    points = shape.geometry.verts
    return [(round(min(points[i::3]), 6), round(max(points[i::3]), 6)) for i in range(3)]

assert bounds(original) == [(-.01, .03), (-.09, .03), (-.015, .065)]
assert bounds(by_tag[original.Tag]) == bounds(original)
assert bounds(by_tag[sys.argv[4]]) == [(.13, .17), (-.09, .03), (-.015, .065)]
`,dir,object.id,object.name,instanceId],{encoding:'utf8',timeout:25000});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr||result.stdout);
});
