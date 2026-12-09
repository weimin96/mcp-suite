import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject} from '@modra/shared';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';

test('three analytically contained CSG through-holes remain below the quality budget',()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-through-hole-regression-'));
  try{
    const service=new ModraService(new ProjectRepository(root));
    const project=service.create('through-hole array');
    const target=project.objects[0];
    const cutter=createObject('cylinder','Through-hole cutter');
    cutter.position=[4,20,0];
    cutter.params.radius=7;
    cutter.params.height=60;
    cutter.params.segments=32;
    service.commit(project.id,1,'test',{commands:[
      {op:'add',object:cutter},
      {op:'add_boolean',targetId:target.id,toolId:cutter.id,
        featureId:crypto.randomUUID(),operation:'subtract'}
    ]});
    service.nativeCreate(project.id);
    const clone1=crypto.randomUUID(),clone2=crypto.randomUUID();
    const cloned=service.nativeCommit(project.id,1,[
      {op:'instantiate',sourceId:target.id,id:clone1,position:[120,20,0]},
      {op:'instantiate',sourceId:target.id,id:clone2,position:[240,20,0]}
    ]);
    assert.equal(cloned.document.geometry.length,2);
    assert.equal(cloned.document.scene.length,6);
    assert.equal(cloned.document.features.booleans.length,3);
    const mesh=service.nativeMesh(project.id);
    assert.equal(mesh.quality.valid,true);
    assert.equal(mesh.mesh.parts.length,3);
    assert.ok(mesh.mesh.parts.every(part=>part.indices.length/3<500),
      'through-hole mesh must not expand into tens of thousands of voxel triangles');
    assert.ok(mesh.mesh.triangles<1500);
    assert.equal(service.nativeExport(project.id,'glb').buffer.toString('ascii',0,4),'glTF');
    assert.equal(service.repo.get(project.id).revision,2);
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});
