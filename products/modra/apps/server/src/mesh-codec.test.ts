import {test} from 'node:test';
import assert from 'node:assert/strict';
import {decodeMeshBinary,encodeMeshBinary,type MeshResult} from '@modra/shared';

const sample:MeshResult={
  parts:[{
    id:crypto.randomUUID(),name:'测试几何体',color:'#829bb7',
    positions:[0,0,0,40,0,0,0,40,0],
    normals:[0,0,1,0,0,1,0,0,1],
    indices:[0,1,2]
  }],
  triangles:1,bounds:{min:[0,0,0],max:[40,40,0]}
};

test('binary mesh codec roundtrips geometry, indices and metadata',()=>{
  const packed=encodeMeshBinary(sample);
  assert.equal(new TextDecoder().decode(packed.subarray(0,4)),'MSH1');
  const result=decodeMeshBinary(packed.buffer as ArrayBuffer);
  assert.equal(result.triangles,1);
  assert.equal(result.parts.length,1);
  assert.equal(result.parts[0].name,'测试几何体');
  assert.deepEqual([...result.parts[0].positions],sample.parts[0].positions);
  assert.deepEqual([...result.parts[0].normals],sample.parts[0].normals);
  assert.deepEqual([...result.parts[0].indices],sample.parts[0].indices);
  assert.deepEqual(result.bounds,sample.bounds);
});

test('binary mesh codec retains architectural component identity and transparency',()=>{
  const model:MeshResult={
    ...sample,
    parts:[{...sample.parts[0],id:'tower:floors:12',ownerId:'tower',
      component:'floors',floor:12,opacity:0.18,color:'#77b5d1'}]
  };
  const encoded=encodeMeshBinary(model);
  const decoded=decodeMeshBinary(encoded.buffer as ArrayBuffer);
  assert.equal(decoded.parts[0].ownerId,'tower');
  assert.equal(decoded.parts[0].component,'floors');
  assert.equal(decoded.parts[0].floor,12);
  assert.equal(decoded.parts[0].opacity,0.18);
});

test('binary mesh decoder rejects invalid or truncated payloads',()=>{
  const packed=encodeMeshBinary(sample);
  assert.throws(()=>decodeMeshBinary(new ArrayBuffer(12)),/无效的网格格式/);
  const shortened=packed.slice(0,packed.length-4);
  assert.throws(()=>decodeMeshBinary(shortened.buffer as ArrayBuffer),/网格数据长度无效/);
  const oversized=packed.slice();
  new DataView(oversized.buffer).setUint32(4,2_000_000,true);
  assert.throws(()=>decodeMeshBinary(oversized.buffer as ArrayBuffer),/网格头部长度无效/);
});
