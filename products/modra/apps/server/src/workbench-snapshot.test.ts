import {test} from 'node:test';
import assert from 'node:assert/strict';
import {api} from './test-http-fixture.js';

// The workbench reads one revision-bound snapshot and defers only the mesh.
// These tests assert the HTTP contract: one revision per snapshot, a 409 for a
// stale expected revision, no legacy projection while v2 is primary, and no
// mesh payload inside the snapshot itself.
test('one workbench snapshot binds every projection to a single revision',{timeout:30000},async t=>{
  const request=await api(t,{MODRA_WORKERS:'1'});
  const created=await request('/api/projects','POST',undefined,{name:'workbench snapshot'});
  assert.equal(created.status,201);
  const project=await created.json();
  const path='/api/projects/'+project.id;
  const snapshot=async(query='')=>{
    const response=await request(path+'/workbench'+query);
    assert.equal(response.status,200);
    return response.json();
  };

  const initial=await snapshot();
  assert.equal(initial.projectId,project.id);
  assert.equal(initial.format,'v1');
  assert.equal(initial.revision,1);
  assert.equal(initial.legacyRevision,1);
  assert.equal(initial.meshDeferred,true);
  assert.equal(initial.project.id,project.id);
  assert.equal(initial.project.revision,1);
  assert.deepEqual(initial.project.objects.map((object:{id:string})=>object.id),
    project.objects.map((object:{id:string})=>object.id));
  assert.deepEqual(initial.versions.map((version:{revision:number})=>version.revision),[1]);
  assert.equal(initial.versions[0].objectCount,project.objects.length);
  assert.equal(initial.geometryStatus.revision,1);
  assert.equal(initial.featureGraph.revision,1);
  assert.equal(initial.featureGraph.impact,null);
  // The mesh is deferred, never embedded: no binary parts in the snapshot body.
  assert.ok(!('mesh' in initial));
  assert.ok(!JSON.stringify(initial).includes('"positions"'));
  assert.equal((await request(path+'/mesh.bin?revision=1')).status,200);

  const stale=await request(path+'/workbench?revision=999');
  assert.equal(stale.status,409);
  assert.equal((await stale.json()).actualRevision,1);

  const commit=await request(path+'/commit','POST',undefined,{
    baseRevision:1,commands:[{op:'rename_project',name:'v1 committed'}]
  });
  assert.equal(commit.status,200);
  assert.equal((await commit.json()).revision,2);

  const advanced=await snapshot();
  assert.equal(advanced.revision,2);
  assert.equal(advanced.legacyRevision,2);
  assert.equal(advanced.project.revision,2);
  assert.equal(advanced.project.name,'v1 committed');
  assert.deepEqual(advanced.versions.map((version:{revision:number})=>version.revision),[2,1]);
  assert.equal(advanced.geometryStatus.revision,2);
  assert.equal(advanced.featureGraph.revision,2);

  const oldRevision=await request(path+'/workbench?revision=1');
  assert.equal(oldRevision.status,409);
  assert.equal((await oldRevision.json()).actualRevision,2);
  assert.equal((await request(path+'/workbench?revision=2')).status,200);

  // A native draft that is not the primary format must not change the snapshot.
  assert.equal((await request(path+'/native-instances','POST',undefined,{})).status,201);
  const stillLegacy=await snapshot();
  assert.equal(stillLegacy.format,'v1');
  assert.equal(stillLegacy.revision,2);
  assert.equal(stillLegacy.versions.length,2);

  const activate=await request(path+'/primary-format/v2','POST',undefined,{
    legacyRevision:2,nativeRevision:1
  });
  assert.equal(activate.status,200);

  const native=await snapshot();
  assert.equal(native.format,'v2');
  assert.equal(native.revision,1);
  assert.equal(native.legacyRevision,2);
  assert.equal(native.project.revision,1);
  assert.equal(native.meshDeferred,true);
  // No v1 projection is recomputed or leaked while v2 is primary.
  assert.equal(native.versions,null);
  assert.equal(native.geometryStatus,null);
  assert.equal(native.featureGraph,null);
  assert.equal((await request(path+'/mesh.bin?revision=1')).status,200);
  const foreignRevision=await request(path+'/workbench?revision=2');
  assert.equal(foreignRevision.status,409,'a v1 revision is not a v2 snapshot');
  assert.equal((await foreignRevision.json()).actualRevision,1);

  const rollback=await request(path+'/primary-format/v1','POST',undefined,{nativeRevision:1});
  assert.equal(rollback.status,200);
  const restored=await snapshot();
  assert.equal(restored.format,'v1');
  assert.equal(restored.revision,2);
  assert.equal(restored.legacyRevision,2);
  assert.equal(restored.versions.length,2);
  assert.equal(restored.geometryStatus.revision,2);
  assert.equal(restored.featureGraph.revision,2);
});
