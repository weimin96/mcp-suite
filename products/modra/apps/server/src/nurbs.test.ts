import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,type NurbsCurve,type NurbsSurface} from '@modra/shared';
import {ModraService} from './service.js';
import {ProjectRepository} from './repository.js';
import {verifyNurbsCurve,verifyNurbsSurface} from './nurbs-validation.js';

const within=(value:number,expected:number,tolerance=1e-10)=>
  assert.ok(Math.abs(value-expected)<tolerance,
    'expected '+value+' to equal '+expected+' ± '+tolerance);
function withService(action:(service:ModraService)=>void){
  const directory=mkdtempSync(join(tmpdir(),'modra-nurbs-'));
  try{action(new ModraService(new ProjectRepository(directory)));}
  finally{rmSync(directory,{recursive:true,force:true});}
}
test('NURBS curve keeps rational weights, precise evaluation, persistence and GLB export',()=>{
  withService(service=>{
    let p=service.create('rational curve');
    const curve=createObject('nurbsCurve');
    p=service.commit(p.id,1,'test',{commands:[{op:'add',object:curve}]});
    assert.equal(p.objects.find(item=>item.id===curve.id)?.nurbsCurve?.degree,2);
    const inspected=service.inspect(p.id);
    const curveSummary=inspected.objects.find(item=>item.id===curve.id);
    assert.equal(curveSummary?.role,'parametric_curve');
    assert.deepEqual(curveSummary?.parameterDomain,[0,1]);
    const midpoint=service.nurbsPoint(p.id,curve.id,0.5);
    within(midpoint.localPoint[0],20*Math.SQRT1_2);
    within(midpoint.localPoint[1],20*Math.SQRT1_2);
    assert.equal(midpoint.v,undefined);
    const initial=service.mesh(p.id);
    assert.ok(initial.parts.find(part=>part.id===curve.id));
    const revised=structuredClone(curve.nurbsCurve!);
    revised.controls[1].weight=1;
    const preview=service.preview(p.id,p.revision,[{
      op:'update',id:curve.id,patch:{nurbsCurve:revised}
    }]);
    assert.ok(preview.mesh.triangles>initial.triangles-5);
    p=service.commit(p.id,p.revision,'test',{previewId:preview.previewId});
    const moved=service.nurbsPoint(p.id,curve.id,0.5);
    within(moved.localPoint[0],15);
    within(moved.localPoint[1],15);
    assert.deepEqual(service.get(p.id).objects.find(o=>o.id===curve.id)?.nurbsCurve,revised);
    assert.equal(service.export(p.id,'glb').toString('ascii',0,4),'glTF');
    const undo=service.travel(p.id,p.revision,'undo');
    assert.equal(undo.objects.find(o=>o.id===curve.id)?.nurbsCurve?.controls[1].weight,
      Math.SQRT1_2);
    within(service.nurbsPoint(p.id,curve.id,0.5).localPoint[0],20*Math.SQRT1_2);
  });
});

test('NURBS surface has a separately editable U×V control net and independent f64 query',()=>{
  withService(service=>{
    let p=service.create('rational surface');
    const surface=createObject('nurbsSurface');
    surface.params.segments=12;
    p=service.commit(p.id,1,'test',{commands:[{op:'add',object:surface}]});
    assert.equal(service.quality(p.id).quality.valid,true,
      'open parametric surfaces are previews, not closed solids');
    const inspected=service.inspect(p.id);
    const surfaceSummary=inspected.objects.find(item=>item.id===surface.id);
    assert.equal(surfaceSummary?.role,'parametric_surface');
    assert.deepEqual(surfaceSummary?.parameterDomain,{u:[0,1],v:[0,1]});
    const point=service.nurbsPoint(p.id,surface.id,0.5,0.5).localPoint;
    assert.ok(point[1]>0);
    const first=surface.nurbsSurface!.controls[0][0].point;
    const last=surface.nurbsSurface!.controls.at(-1)!.at(-1)!.point;
    assert.deepEqual(service.nurbsPoint(p.id,surface.id,0,0).localPoint,first);
    assert.deepEqual(service.nurbsPoint(p.id,surface.id,1,1).localPoint,last);
    const changed=structuredClone(surface.nurbsSurface!);
    changed.controls[1][1].point[1]+=20;
    const updated=service.commit(p.id,p.revision,'test',{commands:[{
      op:'update',id:surface.id,patch:{nurbsSurface:changed}
    }]});
    const after=service.nurbsPoint(p.id,surface.id,0.5,0.5).localPoint;
    assert.ok(after[1]>point[1]);
    assert.equal(updated.objects.find(o=>o.id===surface.id)?.nurbsSurface?.controls[1][1].point[1],
      changed.controls[1][1].point[1]);
    assert.ok(service.mesh(p.id).parts.find(part=>part.id===surface.id));
    assert.equal(service.export(p.id,'obj').includes(Buffer.from('v ')),true);
    const extended=structuredClone(changed);
    extended.controls.push(extended.controls.at(-1)!.map(control=>({
      point:[control.point[0]+20,control.point[1],control.point[2]],
      weight:control.weight
    })));
    extended.knotsU=[0,0,0,0,0.5,1,1,1,1];
    const grown=service.commit(p.id,updated.revision,'test',{commands:[{
      op:'update',id:surface.id,patch:{nurbsSurface:extended}
    }]});
    assert.equal(grown.objects.find(o=>o.id===surface.id)?.nurbsSurface?.controls.length,5);
    assert.ok(Number.isFinite(service.nurbsPoint(p.id,surface.id,0.25,0.5).localPoint[1]));
    const reverted=service.travel(p.id,grown.revision,'undo');
    assert.equal(reverted.objects.find(o=>o.id===surface.id)?.nurbsSurface?.controls.length,4);
  });
});

test('NURBS invalid knots, weights, degrees and non-rectangular grids fail atomically',()=>{
  withService(service=>{
    const p=service.create('nurbs constraints');
    const source=createObject('nurbsCurve');
    const errors:(keyof NurbsCurve)[]=['degree','knots','controls'];
    for(const key of errors){
      const broken=structuredClone(source);
      if(key==='degree')broken.nurbsCurve!.degree=4;
      if(key==='knots')broken.nurbsCurve!.knots=[0,0,0,2,1,1];
      if(key==='controls')broken.nurbsCurve!.controls[0].weight=-1;
      assert.throws(()=>service.commit(p.id,1,'test',{
        commands:[{op:'add',object:broken}]
      }));
      assert.equal(service.get(p.id).revision,1);
    }
    const discontinuous=structuredClone(source.nurbsCurve!);
    discontinuous.degree=1;
    discontinuous.knots=[0,0,0.5,1,1,1];
    assert.throws(()=>verifyNurbsCurve(discontinuous));
    const shape=createObject('nurbsSurface');
    const malformed=structuredClone(shape.nurbsSurface!);
    malformed.controls[1].pop();
    assert.throws(()=>verifyNurbsSurface(malformed),/规则 U×V 网格/);
    assert.throws(()=>service.commit(p.id,1,'test',{
      commands:[{op:'add',object:{...shape,nurbsSurface:malformed}}]
    }),/规则 U×V 网格/);
    const zeroKnots=structuredClone(shape.nurbsSurface!);
    zeroKnots.knotsV=[0,0,0,0,0,0,0,0];
    assert.throws(()=>verifyNurbsSurface(zeroKnots),/有效参数区间/);
    const unbounded=structuredClone(shape.nurbsSurface!);
    unbounded.controls[0][0].weight=0.001;
    assert.throws(()=>verifyNurbsSurface(unbounded));
    assert.equal(service.repo.versions(p.id).length,1);
  });
});

test('NURBS feature cannot be used as a Boolean cutter or target',()=>{
  withService(service=>{
    const p=service.create('strict surface topology');
    const shape=createObject('nurbsSurface');
    const candidate=service.commit(p.id,1,'test',{commands:[{
      op:'add',object:shape
    }]});
    assert.throws(()=>service.commit(p.id,candidate.revision,'test',{commands:[{
      op:'add_boolean',targetId:candidate.objects[0].id,toolId:shape.id,
      operation:'subtract',featureId:crypto.randomUUID()
    }]}),/NURBS/);
    assert.equal(service.get(p.id).revision,candidate.revision);
  });
});

test('NURBS validation allows interior knot spacing and positive rational weights',()=>{
  const curve:NurbsCurve={
    degree:2,knots:[0,0,0,0.25,0.75,1,1,1],
    controls:[0,1,2,3,4].map(index=>({
      point:[index*5,index%2,0],weight:index+1
    }))
  };
  assert.doesNotThrow(()=>verifyNurbsCurve(curve));
  const surface:NurbsSurface={
    degreeU:1,degreeV:1,knotsU:[0,0,1,1],knotsV:[0,0,1,1],
    controls:[0,1].map(u=>[0,1].map(v=>({
      point:[u*10,0,v*10],weight:1
    })))
  };
  assert.doesNotThrow(()=>verifyNurbsSurface(surface));
});
