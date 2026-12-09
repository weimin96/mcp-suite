import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createObject,type TrimLoop,type Vec2} from '@modra/shared';
import {brepTopology,validateTrimLoops} from './brep-topology.js';
import {verifyNurbsSurface} from './nurbs-validation.js';

function loop(role:'outer'|'hole',points:Vec2[]):TrimLoop{
  return {id:crypto.randomUUID(),role,vertices:points.map(uv=>({id:crypto.randomUUID(),uv}))};
}
const outer=()=>loop('outer',[[0.05,0.05],[0.95,0.05],[0.95,0.95],[0.05,0.95]]);
const hole=()=>loop('hole',[[0.4,0.4],[0.4,0.6],[0.6,0.6],[0.6,0.4]]);

test('untrimmed NURBS surface has one stable implicit domain wire, not a closed solid',()=>{
  const o=createObject('nurbsSurface');
  const graph=brepTopology(o.id,o.nurbsSurface!);
  assert.equal(graph.kind,'open_shell');
  assert.equal(graph.faces.length,1);
  assert.equal(graph.loops.length,1);
  assert.equal(graph.vertices.length,4);
  assert.equal(graph.edges.length,4);
  assert.equal(graph.faces[0].outerLoopId,graph.loops[0].id);
  for(const [i,edge] of graph.edges.entries()){
    assert.equal(edge.startVertexId,graph.vertices[i].id);
    assert.equal(edge.endVertexId,graph.vertices[(i+1)%4].id);
  }
  assert.deepEqual(graph,brepTopology(o.id,structuredClone(o.nurbsSurface!)));
});

test('explicit trimmed face preserves wire and edge IDs across geometric edits',()=>{
  const o=createObject('nurbsSurface');
  const source=o.nurbsSurface!;
  source.trimLoops=[outer(),hole()];
  verifyNurbsSurface(source);
  const before=brepTopology(o.id,source);
  assert.equal(before.faces[0].holeLoopIds.length,1);
  assert.equal(before.edges.length,8);
  assert.equal(before.vertices.length,8);
  const revised=structuredClone(source);
  revised.trimLoops![0].vertices[1].uv=[0.9,0.05];
  revised.controls[1][1].point[1]+=10;
  const after=brepTopology(o.id,revised);
  assert.deepEqual(after.edges,before.edges);
  assert.deepEqual(after.loops,before.loops);
  assert.equal(after.vertices[1].uv[0],0.9);
  assert.equal(after.faces[0].surfaceId,o.id);
});

test('rejects self crossings, inversions, holes touching the boundary, overlaps and nesting',()=>{
  const base=createObject('nurbsSurface').nurbsSurface!;
  const invalid:TrimLoop[][]=[
    [loop('hole',[[0.2,0.2],[0.2,0.3],[0.3,0.3],[0.3,0.2]])],
    [loop('outer',[[0.1,0.1],[0.9,0.9],[0.1,0.9],[0.9,0.1]])],
    [loop('outer',[[0.1,0.9],[0.9,0.9],[0.9,0.1],[0.1,0.1]])],
    [outer(),loop('hole',[[0.2,0.2],[0.3,0.2],[0.3,0.3],[0.2,0.3]])],
    [outer(),loop('hole',[[0.9,0.3],[0.95,0.3],[0.95,0.6],[0.9,0.6]])],
    [outer(),loop('hole',[[0.9,0.4],[0.9,0.6],[1.2,0.6],[1.2,0.4]])],
    [outer(),hole(),loop('hole',[[0.45,0.45],[0.45,0.5],[0.5,0.5],[0.5,0.45]])],
    [outer(),hole(),loop('hole',[[0.5,0.5],[0.5,0.8],[0.7,0.8],[0.7,0.5]])],
  ];
  for(const loops of invalid){
    assert.throws(()=>validateTrimLoops({...base,trimLoops:loops}),
      {message:/.+/},JSON.stringify(loops));
  }
});

test('rejects coincident/duplicate IDs, degenerate ring, and out of-domain points',()=>{
  const base=createObject('nurbsSurface').nurbsSurface!;
  const duplicated=outer();
  duplicated.vertices[1].id=duplicated.vertices[0].id;
  assert.throws(()=>validateTrimLoops({...base,trimLoops:[duplicated]}),/ID/);
  const repeated=outer();
  repeated.vertices[1].uv=[...repeated.vertices[0].uv];
  assert.throws(()=>validateTrimLoops({...base,trimLoops:[repeated]}));
  const outside=outer();
  outside.vertices[1].uv=[1.1,0.05];
  assert.throws(()=>validateTrimLoops({...base,trimLoops:[outside]}),/参数域/);
  const crossed=outer();
  crossed.vertices[2].uv=[0.02,0.02];
  assert.throws(()=>validateTrimLoops({...base,trimLoops:[crossed]}));
});
