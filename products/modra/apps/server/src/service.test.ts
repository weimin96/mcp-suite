import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject,createTowerFromTemplate,towerTemplateIds,towerTemplates} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {ModraService,ConflictError} from './service.js';
import {meshFor} from './kernel.js';

test('project → preview → commit → conflict → restore → export',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-test-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const original=service.create('CAD 集成验收');
    assert.equal(original.revision,1);
    assert.equal(original.objects.length,1);
    const obj=createObject('tube');
    const commands=[{op:'add' as const,object:obj}];
    const preview=service.preview(original.id,1,commands);
    assert.equal(preview.mesh.parts.length,2);
    assert.equal(service.get(original.id).objects.length,1,'preview must not persist');
    const next=service.commit(original.id,1,'mcp',{previewId:preview.previewId});
    assert.equal(next.revision,2);
    assert.equal(service.get(original.id).objects.length,2);
    assert.throws(()=>service.commit(original.id,1,'web',{commands}),ConflictError);
    assert.throws(()=>service.commit(original.id,2,'web',{previewId:preview.previewId}),/预览已过期/);
    const glb=service.export(original.id,'glb');
    assert.equal(glb.toString('ascii',0,4),'glTF');
    assert.equal(glb.readUInt32LE(8),glb.length);
    assert.ok(service.export(original.id,'obj').toString().includes('o 立方体'));
    assert.equal(service.export(original.id,'stl').readUInt32LE(80)>0,true);
    const restored=service.restore(original.id,2,1);
    assert.equal(restored.revision,3);
    assert.equal(restored.objects.length,1);
    assert.deepEqual(service.repo.versions(original.id).map(v=>v.revision),[3,2,1]);
  } finally {rmSync(directory,{recursive:true,force:true});}
});

test('invalid geometry is rejected before a project version is written',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-test-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('Invalid test');
    const tube=createObject('tube');
    tube.params.innerRadius=tube.params.radius+1;
    assert.throws(()=>service.commit(project.id,1,'web',{commands:[{op:'add',object:tube}]}),/圆管内径/);
    assert.equal(service.get(project.id).revision,1);
    assert.throws(()=>service.commit(project.id,1,'web',{commands:[{
      op:'update',id:project.objects[0].id,patch:{scale:[0,1,1]}
    }]}));
    assert.equal(service.repo.versions(project.id).length,1);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('non-destructive Boolean features survive revision changes and tool editing',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-csg-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const p=service.create('带圆孔的底座');
    const targetId=p.objects[0].id;
    const cutter=createObject('cylinder','切孔圆柱');
    cutter.params.radius=5;
    cutter.params.height=80;
    cutter.position=[0,20,0];
    const first=service.commit(p.id,1,'web',{commands:[{op:'add',object:cutter}]});
    const featureId=crypto.randomUUID();
    const preview=service.preview(p.id,2,[{
      op:'add_boolean',targetId,toolId:cutter.id,operation:'subtract',featureId
    }]);
    assert.equal(service.get(p.id).objects[0].modifiers,undefined,'预览不应写入正式版本');
    assert.equal(preview.mesh.parts.length,1,'切割工具只参与计算，不单独导出');
    assert.ok(preview.mesh.triangles>12);
    const combined=service.commit(p.id,2,'mcp',{previewId:preview.previewId});
    assert.equal(combined.objects[0].modifiers?.[0].toolId,cutter.id);
    const initial=meshFor(combined);
    const altered=service.commit(p.id,3,'web',{commands:[{
      op:'update',id:cutter.id,patch:{params:{...cutter.params,radius:9}}
    }]});
    assert.equal(meshFor(altered).parts.length,1);
    assert.notDeepEqual(meshFor(altered).parts[0].positions,initial.parts[0].positions,
      '改变切刀半径必须改变实际顶点坐标；不应依赖三角面数量作为几何变化证据');
    assert.throws(()=>service.commit(p.id,4,'mcp',{commands:[{
      op:'remove',id:cutter.id
    }]}),/布尔特征/);
    assert.throws(()=>service.commit(p.id,4,'mcp',{commands:[{
      op:'add_boolean',targetId,toolId:cutter.id,operation:'union',featureId:crypto.randomUUID()
    }]}),/工具对象只能/);
    const restored=service.commit(p.id,4,'web',{commands:[{
      op:'remove_boolean',targetId,featureId
    }]});
    assert.equal(meshFor(restored).parts.length,2);
    assert.equal(service.get(p.id).revision,5);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('cancelled previews cannot be read or committed',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-preview-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('预览生命周期');
    const preview=service.preview(project.id,project.revision,[{op:'rename_project',name:'候选项目'}]);
    assert.equal(service.previewMesh(project.id,preview.previewId).triangles,12);
    service.cancelPreview(project.id,preview.previewId);
    assert.throws(()=>service.previewMesh(project.id,preview.previewId),/预览不存在/);
    assert.throws(()=>service.commit(project.id,1,'web',{previewId:preview.previewId}),/预览已过期/);
    assert.equal(service.get(project.id).name,'预览生命周期');
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('duplicating a Boolean solid copies its editable feature and cutter independently',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-duplicate-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('布尔复制');
    const cutter=createObject('cylinder','切割器');
    cutter.position=[0,20,0];
    cutter.params.radius=6;
    cutter.params.height=60;
    const withTool=service.commit(project.id,1,'web',{commands:[{op:'add',object:cutter}]});
    const targetId=withTool.objects[0].id;
    const withFeature=service.commit(project.id,2,'web',{commands:[{
      op:'add_boolean',targetId,toolId:cutter.id,featureId:crypto.randomUUID(),operation:'subtract'
    }]});
    const duplicateId=crypto.randomUUID();
    const copy=service.commit(project.id,3,'web',{commands:[{
      op:'duplicate',id:targetId,newId:duplicateId
    }]});
    assert.equal(copy.objects.length,4);
    const cloned=copy.objects.find(o=>o.id===duplicateId)!;
    assert.equal(cloned.modifiers?.length,1);
    assert.notEqual(cloned.modifiers?.[0].toolId,cutter.id);
    assert.equal(cloned.position[0],withFeature.objects[0].position[0]+15);
    const clonedTool=copy.objects.find(o=>o.id===cloned.modifiers?.[0].toolId)!;
    assert.equal(clonedTool.position[0],cutter.position[0]+15);
    const before=meshFor(copy);
    assert.equal(before.parts.length,2);
    const updated=service.commit(project.id,4,'web',{commands:[{
      op:'update',id:clonedTool.id,patch:{params:{...clonedTool.params,radius:10}}
    }]});
    const after=meshFor(updated);
    assert.deepEqual(after.parts[0].indices,before.parts[0].indices,'修改副本工具不应改变原实体');
    assert.deepEqual(after.parts[0].positions,before.parts[0].positions);
    assert.notDeepEqual(after.parts[1].positions,before.parts[1].positions,
      '修改副本切刀必须改变副本的真实几何坐标，即使网格面数保持稳定');
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('sketch extrusion is editable, exported and rejects invalid outlines without advancing revision',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-sketch-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const base=service.create('拉伸实体');
    const shape=createObject('extrusion','L 形支架');
    shape.params.height=12;
    shape.position=[0,6,0];
    const updated=service.commit(base.id,base.revision,'web',{commands:[{op:'add',object:shape}]});
    const inspected=service.inspect(base.id);
    assert.equal(inspected.objects.length,2);
    const stl=service.export(base.id,'stl');
    assert.ok(stl.length>84);
    const changed=service.commit(base.id,updated.revision,'web',{commands:[{
      op:'update',id:shape.id,patch:{sketch:[[-15,-15],[15,-15],[15,10],[-15,10]]}
    }]});
    assert.deepEqual(changed.objects[1].sketch,[[-15,-15],[15,-15],[15,10],[-15,10]]);
    assert.throws(()=>service.commit(base.id,changed.revision,'web',{commands:[{
      op:'update',id:shape.id,patch:{sketch:[[-10,-10],[10,10],[-10,10],[10,-10]]}
    }]}),/草图/);
    assert.equal(service.get(base.id).revision,changed.revision);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('box bevel is bounded, stored and modifies geometry',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-bevel-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const base=service.create('圆角盒');
    const before=service.inspect(base.id);
    const original=base.objects[0];
    const changed=service.commit(base.id,base.revision,'mcp',{commands:[{
      op:'update',id:original.id,patch:{params:{...original.params,bevel:2}}
    }]});
    const after=service.inspect(base.id);
    assert.ok(after.triangles>before.triangles);
    assert.throws(()=>service.commit(base.id,changed.revision,'web',{commands:[{
      op:'update',id:original.id,patch:{params:{...original.params,bevel:21}}
    }]}),/倒角半径/);
    assert.equal(service.get(base.id).revision,changed.revision);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('extrusion holes persist, export, and reject overlap, escape, and nesting without changing revision',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-sketch-holes-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const base=service.create('多孔拉伸件');
    const shape=createObject('extrusion','带孔面板');
    shape.sketch=[[-20,-20],[20,-20],[20,20],[-20,20]];
    shape.sketchHoles=[[[-12,-8],[-2,-8],[-2,2],[-12,2]]];
    shape.params.height=12;
    const candidate=service.preview(base.id,1,[{op:'add',object:shape}]);
    assert.equal(service.get(base.id).revision,1,'preview does not persist');
    const saved=service.commit(base.id,1,'mcp',{previewId:candidate.previewId});
    assert.deepEqual(saved.objects[1].sketchHoles,shape.sketchHoles);
    const rendered=meshFor(saved);
    assert.equal(rendered.parts.length,2);
    assert.ok(rendered.parts[1].indices.length>0);
    assert.equal(service.inspect(base.id).objects[1].sketchHoles?.length,1);
    const glb=service.export(base.id,'glb');
    assert.equal(glb.toString('ascii',0,4),'glTF');
    const validHoles=[...shape.sketchHoles,[[4,-8],[14,-8],[14,2],[4,2]]];
    const updated=service.commit(base.id,2,'web',{commands:[{
      op:'update',id:shape.id,patch:{sketchHoles:validHoles}
    }]});
    assert.equal(updated.revision,3);
    const invalid: Array<[string,number[][][]]>= [
      ['外轮廓越界',[[[18,-2],[28,-2],[28,8],[18,8]]]],
      ['触碰外边界',[[[15,0],[20,0],[20,5],[15,5]]]],
      ['内孔相交',[[[-12,-8],[-2,-8],[-2,2],[-12,2]],[[-6,-4],[6,-4],[6,6],[-6,6]]]],
      ['内孔嵌套',[[[-12,-12],[12,-12],[12,12],[-12,12]],[[-3,-3],[3,-3],[3,3],[-3,3]]]]
    ];
    for(const [reason,sketchHoles] of invalid){
      assert.throws(()=>service.commit(base.id,updated.revision,'mcp',{commands:[{
        op:'update',id:shape.id,patch:{sketchHoles:sketchHoles as [number,number][][]}
      }]}),/内孔/,reason);
    }
    assert.equal(service.get(base.id).revision,updated.revision);
    const reverted=service.commit(base.id,updated.revision,'web',{commands:[{
      op:'update',id:shape.id,patch:{sketchHoles:[]}
    }]});
    assert.deepEqual(reverted.objects[1].sketchHoles,[]);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('sketch H/V constraints persist and propagate edited vertices without changing unrelated coordinates',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-constraints-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const base=service.create('草图线段约束');
    const shape=createObject('extrusion');
    shape.sketch=[[-20,-20],[20,-17],[20,20],[-20,20]];
    shape.sketchConstraints=[
      {id:crypto.randomUUID(),ring:0,edge:0,type:'horizontal'},
      {id:crypto.randomUUID(),ring:0,edge:1,type:'vertical'}
    ];
    const added=service.commit(base.id,1,'mcp',{commands:[{op:'add',object:shape}]});
    assert.equal(added.objects[1].sketch?.[1][1],-20,'adding horizontal constraint should align edge');
    const changed=service.commit(base.id,2,'web',{commands:[{
      op:'update',id:shape.id,patch:{
        sketch:[[-20,-20],[27,-20],[20,20],[-20,20]]
      }
    }]});
    assert.equal(changed.objects[1].sketch?.[2][0],27,'editing the constrained end propagates X');
    assert.equal(changed.objects[1].sketch?.[0][0],-20,'unrelated point stays unchanged');
    const moved=service.commit(base.id,3,'web',{commands:[{
      op:'update',id:shape.id,patch:{
        sketch:[[-20,-24],[27,-20],[27,20],[-20,20]]
      }
    }]});
    assert.equal(moved.objects[1].sketch?.[1][1],-24,'editing the first point propagates Z');
    assert.throws(()=>service.commit(base.id,4,'mcp',{commands:[{
      op:'update',id:shape.id,patch:{
        sketch:[[-20,-30],[27,-21],[27,20],[-20,20]]
      }
    }]}),/草图约束冲突/);
    assert.throws(()=>service.commit(base.id,4,'mcp',{commands:[{
      op:'update',id:shape.id,patch:{
        sketchConstraints:[{id:crypto.randomUUID(),ring:5,edge:0,type:'horizontal'}]
      }
    }]}),/约束/);
    assert.equal(service.get(base.id).revision,4);
    assert.deepEqual(service.get(base.id).objects[1].sketch,moved.objects[1].sketch);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('Canton Tower architectural preset remains editable and exports GLB at 1:1000 scale',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-architecture-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const p=service.create('广州塔概念模型');
    const tower=createObject('latticeTower');
    assert.ok(tower.tower);
    const preview=service.preview(p.id,1,[
      {op:'remove',id:p.objects[0].id},
      {op:'add',object:tower}
    ]);
    assert.equal(service.get(p.id).objects.length,1,'preview cannot persist');
    assert.equal(preview.project.objects[0].kind,'latticeTower');
    assert.ok(preview.mesh.triangles>30_000);
    const saved=service.commit(p.id,1,'mcp',{previewId:preview.previewId});
    assert.equal(saved.revision,2);
    const inspected=service.inspect(p.id);
    assert.ok(inspected.bounds);
    // Tube radii protrude slightly beyond the centerlines at the base and tip.
    assert.ok(Math.abs(inspected.bounds!.min[1])<2);
    assert.ok(Math.abs(inspected.bounds!.max[1]-600)<2);
    assert.equal(inspected.objects[0].kind,'latticeTower');
    const glb=service.export(p.id,'glb');
    assert.equal(glb.toString('ascii',0,4),'glTF');
    const updated=service.commit(p.id,2,'web',{commands:[{
      op:'update',id:tower.id,patch:{tower:{...tower.tower!,twistDegrees:120}}
    }]});
    assert.equal(updated.objects[0].tower?.twistDegrees,120);
    assert.equal(service.repo.versions(p.id).length,3);
    const restored=service.restore(p.id,3,2);
    assert.equal(restored.objects[0].tower?.twistDegrees,85);
    assert.equal(restored.revision,4);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('architectural tower invalid envelope and Boolean operations are rejected atomically',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-architecture-invalid-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const p=service.create('塔形参数边界');
    const tower=createObject('latticeTower');
    assert.throws(()=>service.commit(p.id,1,'web',{commands:[
      {op:'add',object:{...tower,tower:{...tower.tower!,waistRadiusX:35}}}
    ]}),/腰部半径/);
    assert.throws(()=>service.commit(p.id,1,'web',{commands:[
      {op:'add',object:{...tower,tower:{...tower.tower!,columnCount:3}}}
    ]}));
    assert.equal(service.get(p.id).revision,1);
    service.commit(p.id,1,'web',{commands:[{op:'add',object:tower}]});
    assert.throws(()=>service.commit(p.id,2,'web',{commands:[{
      op:'add_boolean',targetId:p.objects[0].id,toolId:tower.id,
      featureId:crypto.randomUUID(),operation:'subtract'
    }]}),/空间网架塔/);
    assert.equal(service.get(p.id).revision,2);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('tower component visibility, materials, selective export and revision recovery',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-layer-test-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const p=service.create('建筑分层测试');
    const tower=createObject('latticeTower');
    const created=service.commit(p.id,1,'web',{commands:[
      {op:'remove',id:p.objects[0].id},{op:'add',object:tower}
    ]});
    const full=meshFor(created);
    assert.equal(full.parts.length,78);
    assert.equal(full.parts.find(part=>part.component==='facade')?.opacity,0.18);
    assert.ok(full.parts.filter(part=>part.component==='floors').reduce((n,part)=>n+part.indices.length,0)>1000);
    const facade=service.export(p.id,'glb',{objectId:tower.id,component:'facade'});
    assert.equal(facade.toString('ascii',0,4),'glTF');
    assert.ok(facade.length<service.export(p.id,'glb').length);
    const layer=service.export(p.id,'obj',{objectId:tower.id,component:'rings'}).toString();
    assert.ok(layer.includes('水平环梁')&&!layer.includes('玻璃幕墙'));
    const change=service.commit(p.id,2,'mcp',{commands:[{
      op:'update',id:tower.id,patch:{towerLayers:{
        ...tower.towerLayers!,
        facade:{visible:false,color:'#123abc',opacity:0.35},
        columns:{visible:true,color:'#c96532',opacity:1}
      }}
    }]});
    const rendered=meshFor(change);
    assert.equal(rendered.parts.length,77);
    assert.equal(rendered.parts.some(part=>part.component==='facade'),false);
    assert.equal(rendered.parts.find(part=>part.component==='columns')?.color,'#c96532');
    assert.throws(()=>service.export(p.id,'glb',{objectId:tower.id,component:'facade'}),/隐藏/);
    assert.throws(()=>service.export(p.id,'glb',{objectId:tower.id,component:'fake' as 'facade'}),/有效/);
    const inspect=service.inspect(p.id);
    assert.equal(inspect.objects[0].towerLayers?.facade?.visible,false);
    assert.equal(inspect.objects[0].components?.length,7);
    assert.equal(inspect.objects[0].components?.find(c=>c.key==='facade')?.triangles,0);
    assert.ok((inspect.objects[0].components?.find(c=>c.key==='floors')?.triangles??0)>1000);
    const recovered=service.restore(p.id,3,2);
    assert.equal(recovered.objects[0].towerLayers?.facade?.visible,true);
    assert.equal(meshFor(recovered).parts.length,78);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('independent tower floor overrides keep other floors unchanged and roundtrip exports',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-floor-level-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const initial=service.create('楼层独立控制');
    const tower=createObject('latticeTower');
    const created=service.commit(initial.id,1,'web',{commands:[
      {op:'remove',id:initial.objects[0].id},{op:'add',object:tower}
    ]});
    const before=meshFor(created);
    const allFloors=before.parts.filter(p=>p.component==='floors');
    assert.equal(allFloors.length,72);
    assert.equal(allFloors[11].floor,12);
    assert.equal(allFloors[12].floor,13);
    const base13=allFloors[12];
    const preview=service.preview(initial.id,2,[{op:'update',id:tower.id,patch:{
      towerFloorOverrides:{'12':{offset:1,radiusRatio:0.9,thickness:0.85,color:'#b4894f',opacity:0.55}}
    }}]);
    assert.equal(service.get(initial.id).revision,2,'preview must not persist floor changes');
    const changed=service.commit(initial.id,2,'mcp',{previewId:preview.previewId});
    const after=meshFor(changed);
    assert.equal(after.parts.filter(p=>p.component==='floors').length,72);
    const level12=after.parts.find(p=>p.floor===12)!;
    assert.equal(level12.color,'#b4894f');
    assert.ok(Math.abs((level12.opacity??0)-0.55)<0.0001);
    assert.notDeepEqual(level12.positions,allFloors[11].positions);
    assert.deepEqual(after.parts.find(p=>p.floor===13)!.positions,base13.positions);
    const single=service.export(initial.id,'glb',{objectId:tower.id,component:'floors',floor:12});
    const group=service.export(initial.id,'glb',{objectId:tower.id,component:'floors'});
    assert.equal(single.toString('ascii',0,4),'glTF');
    assert.ok(single.byteLength<group.byteLength);
    const check=service.inspect(initial.id);
    assert.equal(check.objects[0].floors?.length,72);
    assert.equal(check.objects[0].floors?.[11].floor,12);
    assert.ok((check.objects[0].floors?.[11].triangles??0)>0);
    const hidden=service.commit(initial.id,3,'web',{commands:[{
      op:'update',id:tower.id,patch:{towerFloorOverrides:{
        ...changed.objects[0].towerFloorOverrides,'12':{visible:false}
      }}
    }]});
    assert.equal(meshFor(hidden).parts.filter(p=>p.component==='floors').length,71);
    assert.throws(()=>service.export(initial.id,'glb',{objectId:tower.id,component:'floors',floor:12}),/隐藏/);
    assert.throws(()=>service.commit(initial.id,4,'mcp',{commands:[{
      op:'update',id:tower.id,patch:{towerFloorOverrides:{'73':{visible:false}}}
    }]}),/楼层编号/);
    assert.throws(()=>service.commit(initial.id,4,'mcp',{commands:[{
      op:'update',id:tower.id,patch:{towerFloorOverrides:{'12':{offset:100}}}
    }]}),/偏移/);
    assert.equal(service.get(initial.id).revision,4);
    const restored=service.restore(initial.id,4,3);
    assert.equal(restored.objects[0].towerFloorOverrides?.['12'].color,'#b4894f');
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('all architectural templates generate different editable scenes without sharing mutable defaults',()=>{
  assert.equal(towerTemplates.length,towerTemplateIds.length);
  const ids=new Set(towerTemplates.map(template=>template.id));
  assert.equal(ids.size,towerTemplates.length);
  const directory=mkdtempSync(join(tmpdir(),'modra-template-test-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const results: number[]=[];
    for(const template of towerTemplates){
      const project=service.create(template.name);
      const tower=createTowerFromTemplate(template.id);
      assert.equal(tower.towerTemplate,template.id);
      assert.equal(tower.name,template.name);
      assert.equal(tower.position[1],template.tower.bodyHeight/2);
      const changed=service.commit(project.id,1,'mcp',{commands:[
        {op:'remove',id:project.objects[0].id},{op:'add',object:tower}
      ]});
      const mesh=meshFor(changed);
      assert.ok(mesh.triangles>20_000,`${template.id} should generate substantial geometry`);
      assert.equal(mesh.parts.filter(part=>part.component==='floors').length,template.tower.floorCount);
      assert.equal(service.inspect(project.id).objects[0].towerTemplate,template.id);
      results.push(mesh.triangles);
      if(template.id==='twisted'){
        const clone=createTowerFromTemplate(template.id);
        clone.tower!.twistDegrees=1;
        clone.towerLayers!.columns!.color='#ffffff';
        assert.equal(tower.tower!.twistDegrees,170);
        assert.equal(tower.towerLayers!.columns!.color,'#d5e1ec');
      }
    }
    assert.ok(new Set(results).size>=3,'templates must not collapse to the same geometry');
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('curve, profile, revolve, loft and sweep support preview, editing and GLB export',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-parametric-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('几何生成');
    const objects=['polyline','spline','profile','revolve','loft','sweep'] as const;
    let revision=project.revision;
    for(const kind of objects){
      const object=createObject(kind);
      const preview=service.preview(project.id,revision,[{op:'add',object}]);
      assert.ok(preview.mesh.parts.some(p=>p.id===object.id),kind);
      assert.equal(service.get(project.id).revision,revision,'preview does not write');
      const committed=service.commit(project.id,revision,'mcp',{previewId:preview.previewId});
      revision=committed.revision;
      assert.equal(committed.objects.at(-1)?.kind,kind);
    }
    assert.equal(service.inspect(project.id).objects.length,7);
    const glb=service.export(project.id,'glb');
    assert.equal(glb.toString('ascii',0,4),'glTF');
    const sweep=service.get(project.id).objects.find(o=>o.kind==='sweep')!;
    const changed=service.commit(project.id,revision,'web',{commands:[{
      op:'update',id:sweep.id,patch:{path:[[0,0,0],[0,80,0],[25,100,0]]}
    }]});
    assert.deepEqual(changed.objects.find(o=>o.id===sweep.id)?.path,
      [[0,0,0],[0,80,0],[25,100,0]]);
    assert.throws(()=>service.commit(project.id,changed.revision,'mcp',{commands:[{
      op:'update',id:sweep.id,patch:{path:[[0,0,0],[0,0,0]]}
    }]}),/路径不能包含连续重复点/);
    const loft=changed.objects.find(o=>o.kind==='loft')!;
    assert.throws(()=>service.commit(project.id,changed.revision,'mcp',{commands:[{
      op:'update',id:loft.id,patch:{sections:[
        {height:5,points:[[-1,-1],[1,-1],[1,1],[-1,1]]},
        {height:1,points:[[-1,-1],[1,-1],[1,1],[-1,1]]}
      ]}
    }]}),/标高/);
    const revolve=changed.objects.find(o=>o.kind==='revolve')!;
    assert.throws(()=>service.commit(project.id,changed.revision,'mcp',{commands:[{
      op:'update',id:revolve.id,patch:{sketch:[[-2,-10],[10,-10],[10,10],[-2,10]]}
    }]}),/半径/);
    assert.equal(service.get(project.id).revision,changed.revision);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('array and groups preserve independent IDs, boolean tools and group motion',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-array-groups-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('阵列分组');
    const cutter=createObject('cylinder');
    cutter.params.radius=4;
    cutter.params.height=55;
    cutter.position=[0,20,0];
    const base=service.commit(project.id,1,'web',{commands:[{op:'add',object:cutter},{
      op:'add_boolean',targetId:project.objects[0].id,toolId:cutter.id,
      featureId:crypto.randomUUID(),operation:'subtract'
    }]});
    const before=service.preview(project.id,base.revision,[{
      op:'array',id:project.objects[0].id,count:2,offset:[60,0,0]
    }]);
    assert.equal(service.get(project.id).objects.length,2);
    const array=service.commit(project.id,base.revision,'mcp',{previewId:before.previewId});
    assert.equal(array.objects.length,6);
    const copies=array.objects.filter(o=>o.kind==='box');
    assert.equal(copies.length,3);
    assert.equal(new Set(copies.map(o=>o.modifiers?.[0].toolId)).size,3);
    const groupId=crypto.randomUUID();
    const grouped=service.commit(project.id,array.revision,'web',{commands:[{
      op:'group_create',id:groupId,name:'三件支架',objectIds:copies.map(o=>o.id)
    }]});
    assert.equal(grouped.groups?.[0].objectIds.length,3);
    const moved=service.commit(project.id,grouped.revision,'mcp',{commands:[{
      op:'group_move',id:groupId,offset:[0,10,0]
    }]});
    for(const object of copies){
      const updated=moved.objects.find(o=>o.id===object.id)!;
      assert.equal(updated.position[1],object.position[1]+10);
      const oldTool=grouped.objects.find(o=>o.id===object.modifiers![0].toolId)!;
      const newTool=moved.objects.find(o=>o.id===oldTool.id)!;
      assert.equal(newTool.position[1],oldTool.position[1]+10);
    }
    assert.throws(()=>service.commit(project.id,moved.revision,'web',{commands:[{
      op:'group_create',id:crypto.randomUUID(),name:'重复组',objectIds:copies.slice(0,2).map(o=>o.id)
    }]}),/分组只能包含/);
    const ungrouped=service.commit(project.id,moved.revision,'web',{commands:[{
      op:'group_remove',id:groupId
    }]});
    assert.deepEqual(ungrouped.groups,[]);
    assert.equal(ungrouped.objects.length,moved.objects.length);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('undo/redo persist through service restarts and new commits clear redo',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-travel-'));
  try{
    const first=new ModraService(new ProjectRepository(directory));
    const p=first.create('可撤销项目');
    const extra=createObject('sphere');
    const added=first.commit(p.id,1,'web',{commands:[{op:'add',object:extra}]});
    const changed=first.commit(p.id,2,'web',{commands:[{
      op:'update',id:extra.id,patch:{color:'#ff0000'}
    }]});
    assert.equal(changed.objects.length,2);
    const restarted=new ModraService(new ProjectRepository(directory));
    const undo=restarted.travel(p.id,3,'undo');
    assert.equal(undo.objects[1].color,extra.color);
    assert.equal(undo.revision,4);
    const undo2=restarted.travel(p.id,4,'undo');
    assert.equal(undo2.objects.length,1);
    const redo=restarted.travel(p.id,5,'redo');
    assert.equal(redo.objects.length,2);
    assert.equal(redo.objects[1].color,extra.color);
    assert.throws(()=>restarted.travel(p.id,5,'redo'),ConflictError);
    const branch=restarted.commit(p.id,6,'web',{commands:[{
      op:'rename_project',name:'分支之后'
    }]});
    assert.deepEqual(branch.redoStack,[]);
    assert.throws(()=>restarted.travel(p.id,7,'redo'),/没有可重做的操作/);
    assert.equal(restarted.travel(p.id,7,'undo').name,'可撤销项目');
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('source profile edits propagate atomically to extrusion, revolve and sweep and survive history',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-linked-profile-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('linked profiles');
    const profile=createObject('profile','shared section');
    profile.sketch=[[0,-10],[12,-10],[12,10],[0,10]];
    const extrude=createObject('extrusion','linked extrusion');
    extrude.profileRef=profile.id;
    const revolve=createObject('revolve','linked revolve');
    revolve.profileRef=profile.id;
    const sweep=createObject('sweep','linked sweep');
    sweep.profileRef=profile.id;
    const path=createObject('polyline','shared centerline');
    sweep.pathRef=path.id;
    const saved=service.commit(project.id,1,'mcp',{commands:[
      {op:'add',object:profile},{op:'add',object:path},
      {op:'add',object:extrude},{op:'add',object:revolve},{op:'add',object:sweep}
    ]});
    assert.equal(saved.revision,2);
    const before=meshFor(saved).parts;
    const beforeById=new Map(before.map(part=>[part.id,part.positions]));
    const edited=[...profile.sketch!.map(([x,z])=>[x*1.4,z] as [number,number])];
    const preview=service.preview(project.id,2,[{
      op:'update',id:profile.id,patch:{sketch:edited}
    }]);
    assert.equal(service.get(project.id).revision,2,'source preview must not persist');
    const affected=preview.mesh.parts.filter(part=>[extrude.id,revolve.id,sweep.id].includes(part.id));
    assert.equal(affected.length,3);
    for(const part of affected)
      assert.notDeepEqual(part.positions,beforeById.get(part.id),'linked mesh must regenerate');
    const committed=service.commit(project.id,2,'mcp',{previewId:preview.previewId});
    assert.deepEqual(committed.objects.find(o=>o.id===extrude.id)?.sketch,extrude.sketch,
      'consumer must retain its own fallback parameters');
    assert.equal(service.dependencies(project.id).edges.filter(e=>e.role==='profile').length,3);
    const glb=service.export(project.id,'glb');
    assert.equal(glb.toString('ascii',0,4),'glTF');
    const beforeCurveChange=meshFor(committed).parts.find(p=>p.id===sweep.id)?.positions;
    const movedCurve=service.commit(project.id,3,'mcp',{commands:[{
      op:'update',id:path.id,patch:{path:[[0,0,0],[0,60,0],[35,100,0]]}
    }]});
    assert.notDeepEqual(meshFor(movedCurve).parts.find(p=>p.id===sweep.id)?.positions,
      beforeCurveChange,'editing a linked curve must regenerate the sweep');
    const undoneCurve=service.travel(project.id,4,'undo');
    assert.deepEqual(undoneCurve.objects.find(o=>o.id===path.id)?.path,path.path);
    const undone=service.travel(project.id,5,'undo');
    assert.deepEqual(undone.objects.find(o=>o.id===profile.id)?.sketch,profile.sketch);
    const redone=service.travel(project.id,6,'redo');
    assert.deepEqual(redone.objects.find(o=>o.id===profile.id)?.sketch,edited);
    assert.deepEqual(meshFor(redone).parts.find(p=>p.id===extrude.id)?.positions,
      preview.mesh.parts.find(p=>p.id===extrude.id)?.positions);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('linked geometry rejects invalid references and changes without corrupting revisions',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-linked-reject-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('link invariants');
    const profile=createObject('profile');
    profile.sketch=[[0,-10],[12,-10],[12,10],[0,10]];
    const revolve=createObject('revolve');
    revolve.profileRef=profile.id;
    const created=service.commit(project.id,1,'web',{commands:[
      {op:'add',object:profile},{op:'add',object:revolve}
    ]});
    assert.throws(()=>service.commit(project.id,2,'mcp',{commands:[
      {op:'remove',id:profile.id}
    ]}),/参数化特征引用/);
    assert.throws(()=>service.commit(project.id,2,'web',{commands:[{
      op:'update',id:revolve.id,patch:{sketch:[[0,-5],[5,-5],[5,5],[0,5]]}
    }]}),/请编辑源截面/);
    assert.throws(()=>service.commit(project.id,2,'web',{commands:[{
      op:'update',id:profile.id,patch:{sketch:[[-1,-10],[12,-10],[12,10],[-1,10]]}
    }]}),/旋转截面半径/,'source update must validate downstream revolve');
    assert.throws(()=>service.commit(project.id,2,'web',{commands:[{
      op:'update',id:revolve.id,patch:{profileRef:created.objects[0].id}
    }]}),/错误的几何源类型/);
    assert.equal(service.get(project.id).revision,2);
    const detached=service.commit(project.id,2,'web',{commands:[{
      op:'update',id:revolve.id,patch:{profileRef:null}
    }]});
    assert.equal(detached.objects.find(o=>o.id===revolve.id)?.profileRef,undefined);
    const deleted=service.commit(project.id,3,'web',{commands:[{op:'remove',id:profile.id}]});
    assert.equal(deleted.objects.length,2);
  }finally{rmSync(directory,{recursive:true,force:true});}
});

test('loft references and spline sweep remain live through duplication and selective tool mesh',()=>{
  const directory=mkdtempSync(join(tmpdir(),'modra-linked-loft-'));
  try{
    const service=new ModraService(new ProjectRepository(directory));
    const project=service.create('live loft');
    const a=createObject('profile','lower');
    const b=createObject('profile','upper');
    b.sketch=[[-8,-8],[8,-8],[8,8],[-8,8]];
    const loft=createObject('loft');
    loft.loftRefs=[{profileId:a.id,height:-20},{profileId:b.id,height:20}];
    const spline=createObject('spline');
    const sweep=createObject('sweep');
    sweep.pathRef=spline.id;
    const created=service.commit(project.id,1,'mcp',{commands:[
      {op:'add',object:a},{op:'add',object:b},{op:'add',object:loft},
      {op:'add',object:spline},{op:'add',object:sweep}
    ]});
    const before=meshFor(created);
    const duplicateId=crypto.randomUUID();
    const copied=service.commit(project.id,2,'web',{commands:[{
      op:'duplicate',id:loft.id,newId:duplicateId
    }]});
    assert.deepEqual(copied.objects.find(o=>o.id===duplicateId)?.loftRefs,loft.loftRefs);
    const updated=service.commit(project.id,3,'web',{commands:[{
      op:'update',id:b.id,patch:{sketch:[[-6,-6],[6,-6],[6,6],[-6,6]]}
    }]});
    assert.notDeepEqual(meshFor(updated).parts.find(part=>part.id===loft.id)?.positions,
      before.parts.find(part=>part.id===loft.id)?.positions);
    assert.equal(service.dependencies(project.id).edges.filter(e=>e.role==='loft').length,4);
    assert.throws(()=>service.commit(project.id,4,'mcp',{commands:[{
      op:'update',id:b.id,patch:{sketch:[[-10,-10],[10,-10],[0,12]]}
    }]}),/顶点数必须一致/);
    assert.throws(()=>service.commit(project.id,4,'mcp',{commands:[{
      op:'update',id:loft.id,patch:{loftRefs:[{profileId:a.id,height:30},{profileId:b.id,height:20}]}
    }]}),/标高必须严格递增/);
    const ghost=service.objectMesh(project.id,sweep.id);
    assert.ok(ghost.triangles>0);
    assert.equal(ghost.parts[0].id,sweep.id);
  }finally{rmSync(directory,{recursive:true,force:true});}
});
