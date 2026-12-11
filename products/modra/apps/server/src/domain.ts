import {createObject, primitiveKinds, booleanOperations, towerLayerKinds,towerTemplateIds, type ModelCommand, type ModelObject, type Project} from '@modra/shared';
import {solveSketchConstraints,verifySketchConstraints} from './sketch-constraints.js';
import {evaluateGeometry} from './geometry-dependencies.js';
import {materializeObjects,normalizeProject,partitionGeometryObject,restoreLegacyProject} from './model-document.js';
import {mutateModelDocument} from './model-document-commands.js';
import {nurbsCurveSchema,nurbsSurfaceSchema,verifyNurbsCurve,verifyNurbsSurface} from './nurbs-validation.js';
import {verifyIfcReferenceSummaries} from './ifc-import.js';
import {z} from 'zod';

const vec3 = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const sketchPoint=z.tuple([z.number().finite().min(-100000).max(100000),z.number().finite().min(-100000).max(100000)]);
const sketchSchema=z.array(sketchPoint).min(3).max(32);
const pathCoordinate=z.number().finite().min(-100000).max(100000);
const pathSchema=z.array(z.tuple([pathCoordinate,pathCoordinate,pathCoordinate])).min(2).max(32);
const sectionsSchema=z.array(z.strictObject({
  height:z.number().finite().min(-100000).max(100000),
  points:sketchSchema
})).min(2).max(8);
const loftRefsSchema=z.array(z.strictObject({
  profileId:z.string().uuid(),
  height:z.number().finite().min(-100000).max(100000)
})).min(2).max(8);
const params = z.strictObject({
  width: z.number().positive().max(100000), depth: z.number().positive().max(100000),
  height: z.number().positive().max(100000), radius: z.number().positive().max(100000),
  topRadius: z.number().min(0).max(100000), innerRadius: z.number().positive().max(100000),
  segments: z.number().int().min(6).max(128),
  bevel:z.number().min(0).max(100000).optional()
});
export const towerSchema=z.strictObject({
  bodyHeight:z.number().positive().max(10000),
  antennaHeight:z.number().positive().max(4000),
  baseRadiusX:z.number().min(2).max(600),
  baseRadiusZ:z.number().min(2).max(600),
  waistRadiusX:z.number().min(2).max(600),
  waistRadiusZ:z.number().min(2).max(600),
  topRadiusX:z.number().min(2).max(600),
  topRadiusZ:z.number().min(2).max(600),
  waistLevel:z.number().min(0.15).max(0.85),
  twistDegrees:z.number().min(-360).max(360),
  columnCount:z.number().int().min(8).max(48),
  ringCount:z.number().int().min(4).max(80),
  columnRadius:z.number().min(0.05).max(40),
  ringRadius:z.number().min(0.05).max(40),
  coreRadiusX:z.number().min(0.5).max(300),
  coreRadiusZ:z.number().min(0.5).max(300),
  floorCount:z.number().int().min(0).max(120).optional(),
  floorThickness:z.number().min(0.1).max(3).optional(),
  floorRadiusRatio:z.number().min(0.4).max(0.95).optional()
});
export const towerLayerSchema=z.strictObject({
  visible:z.boolean(),
  color:z.string().regex(/^#[0-9a-fA-F]{6}$/),
  opacity:z.number().min(0.05).max(1)
});
export const towerLayersSchema=z.partialRecord(z.enum(towerLayerKinds),towerLayerSchema);
export const towerFloorOverrideSchema=z.strictObject({
  visible:z.boolean().optional(),
  offset:z.number().finite().min(-100).max(100).optional(),
  radiusRatio:z.number().min(0.4).max(0.95).optional(),
  thickness:z.number().min(0.1).max(3).optional(),
  color:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  opacity:z.number().min(0.05).max(1).optional()
});
export const towerFloorOverridesSchema=z.record(z.string().regex(/^[1-9][0-9]{0,2}$/),towerFloorOverrideSchema)
  .refine(record=>Object.keys(record).length<=120,'楼层独立配置数量超过限制');
const id = z.string().uuid();
const featureSchema=z.strictObject({
  id,toolId:id,operation:z.enum(booleanOperations),enabled:z.boolean().optional()
});
const brepShellSchema=z.strictObject({
  id,name:z.string().trim().min(1).max(80),
  objectIds:z.array(id).min(2).max(16),
  tolerance:z.number().finite().min(0.000001).max(1)
});
export const objectSchema = z.strictObject({
  id, name: z.string().trim().min(1).max(80), kind: z.enum(primitiveKinds),
  params, position: vec3, rotation: vec3,
  scale: vec3.refine(a=>a.every(v=>v>0 && v<=1000),'缩放必须大于 0'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/), visible: z.boolean(),
  modifiers:z.array(featureSchema).max(20).optional(),
  sketch:sketchSchema.optional(),
  sketchHoles:z.array(sketchSchema).max(8).optional(),
  sketchConstraints:z.array(z.strictObject({
    id,ring:z.number().int().min(0).max(8),
    edge:z.number().int().min(0).max(31),
    type:z.enum(['horizontal','vertical'])
  })).max(64).optional(),
  path:pathSchema.optional(),
  sections:sectionsSchema.optional(),
  nurbsCurve:nurbsCurveSchema.optional(),
  nurbsSurface:nurbsSurfaceSchema.optional(),
  profileRef:z.string().uuid().optional(),
  pathRef:z.string().uuid().optional(),
  loftRefs:loftRefsSchema.optional(),
  tower:towerSchema.optional(),
  towerTemplate:z.enum(towerTemplateIds).optional(),
  towerLayers:towerLayersSchema.optional(),
  towerFloorOverrides:towerFloorOverridesSchema.optional()
});
export const commandSchema=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('add'),object:objectSchema}),
  z.strictObject({op:z.literal('update'),id,patch:objectSchema.omit({id:true,kind:true,modifiers:true}).partial().extend({
    profileRef:id.nullable().optional(),pathRef:id.nullable().optional(),
    loftRefs:loftRefsSchema.nullable().optional()
  })}),
  z.strictObject({op:z.literal('remove'),id}),
  z.strictObject({op:z.literal('duplicate'),id,newId:id}),
  z.strictObject({op:z.literal('array'),id,count:z.number().int().min(1).max(20),offset:vec3}),
  z.strictObject({op:z.literal('group_create'),id,name:z.string().trim().min(1).max(80),
    objectIds:z.array(id).min(2).max(50)}),
  z.strictObject({op:z.literal('group_move'),id,offset:vec3}),
  z.strictObject({op:z.literal('group_remove'),id}),
  z.strictObject({op:z.literal('shell_create'),shell:brepShellSchema}),
  z.strictObject({op:z.literal('shell_update'),id,patch:brepShellSchema.omit({id:true}).partial()}),
  z.strictObject({op:z.literal('shell_remove'),id}),
  z.strictObject({op:z.literal('add_boolean'),targetId:id,toolId:id,operation:z.enum(booleanOperations),featureId:id}),
  z.strictObject({op:z.literal('remove_boolean'),targetId:id,featureId:id}),
  z.strictObject({op:z.literal('set_boolean_enabled'),targetId:id,
    featureId:id,enabled:z.boolean()}),
  z.strictObject({op:z.literal('move_boolean_feature'),targetId:id,
    featureId:id,direction:z.enum(['up','down'])}),
  z.strictObject({op:z.literal('rename_project'),name:z.string().trim().min(1).max(120)})
]) satisfies z.ZodType<ModelCommand>;
export const commandsSchema = z.array(commandSchema).min(1).max(80);

export function verifyObject(object:ModelObject):void {
  objectSchema.parse(object);
  if(object.kind==='nurbsCurve'){
    if(!object.nurbsCurve)throw new Error('NURBS 曲线缺少参数定义');
    verifyNurbsCurve(object.nurbsCurve);
  }else if(object.nurbsCurve)throw new Error('只有 NURBS 曲线对象可以使用曲线控制网');
  if(object.kind==='nurbsSurface'){
    if(!object.nurbsSurface)throw new Error('NURBS 曲面缺少参数定义');
    verifyNurbsSurface(object.nurbsSurface);
  }else if(object.nurbsSurface)throw new Error('只有 NURBS 曲面对象可以使用曲面控制网');
  if(object.kind==='latticeTower'){
    const t=object.tower;
    if(!t)throw new Error('空间网架塔缺少参数');
    if(t.waistRadiusX>=Math.min(t.baseRadiusX,t.topRadiusX)||
      t.waistRadiusZ>=Math.min(t.baseRadiusZ,t.topRadiusZ)){
      throw new Error('建筑塔体腰部半径必须小于顶部与底部半径');
    }
    if(t.coreRadiusX+t.columnRadius>=t.waistRadiusX||
      t.coreRadiusZ+t.columnRadius>=t.waistRadiusZ){
      throw new Error('建筑内部核心筒不得超出外部网架腰部');
    }
    if(t.columnRadius>=Math.min(t.waistRadiusX,t.waistRadiusZ)/4||
      t.ringRadius>=Math.min(t.waistRadiusX,t.waistRadiusZ)/4){
      throw new Error('网架杆件半径超过允许的塔身比例');
    }
    if(t.columnCount*t.ringCount>3000)throw new Error('建筑网架复杂度超出限制');
    if((t.floorCount??72)>0 &&
      Math.min(t.waistRadiusX,t.waistRadiusZ)*(t.floorRadiusRatio??0.8) <=
        Math.max(t.coreRadiusX,t.coreRadiusZ)*0.7){
      throw new Error('楼层板外侧范围必须大于核心筒');
    }
    for(const [key,override] of Object.entries(object.towerFloorOverrides??{})){
      const floor=Number(key),count=t.floorCount??72;
      if(floor>count||floor<1)throw new Error('楼层编号超出当前楼层数量');
      const fraction=(floor/(count+1));
      const x=fraction<=t.waistLevel?
        t.baseRadiusX+(t.waistRadiusX-t.baseRadiusX)*Math.min(fraction/t.waistLevel,1):
        t.waistRadiusX+(t.topRadiusX-t.waistRadiusX)*(fraction-t.waistLevel)/(1-t.waistLevel);
      const z=fraction<=t.waistLevel?
        t.baseRadiusZ+(t.waistRadiusZ-t.baseRadiusZ)*Math.min(fraction/t.waistLevel,1):
        t.waistRadiusZ+(t.topRadiusZ-t.waistRadiusZ)*(fraction-t.waistLevel)/(1-t.waistLevel);
      const ratio=override.radiusRatio??t.floorRadiusRatio??0.8;
      // Conservative envelope: dimensions remain outside the core at the waist.
      if(Math.min(x/t.coreRadiusX,z/t.coreRadiusZ)*ratio<=1.05||
        Math.min(t.waistRadiusX/t.coreRadiusX,t.waistRadiusZ/t.coreRadiusZ)*ratio<=1.05){
        throw new Error('独立楼板尺寸不能侵入核心筒');
      }
      if(Math.abs(override.offset??0)>t.bodyHeight/(count+1)*0.35){
        throw new Error('独立楼层偏移量不能超过层间距的 35%');
      }
    }
  }else if(object.tower){
    throw new Error('只有空间网架塔可以使用建筑参数');
  }
  if(object.kind!=='latticeTower'&&object.towerTemplate){
    throw new Error('只有建筑网架塔可以使用建筑模板');
  }
  if(object.kind!=='latticeTower'&&Object.keys(object.towerLayers??{}).length){
    throw new Error('只有建筑网架塔可以配置构件图层');
  }
  if(object.kind!=='latticeTower'&&Object.keys(object.towerFloorOverrides??{}).length){
    throw new Error('只有建筑网架塔可以配置楼层');
  }
  if(object.kind!=='box'&&(object.params.bevel??0)>0){
    throw new Error('目前只有立方体支持倒角');
  }
  if(object.profileRef&&!['extrusion','revolve','sweep'].includes(object.kind))
    throw new Error('仅拉伸、旋转成型和扫掠能够引用外部截面');
  if(object.pathRef&&object.kind!=='sweep')
    throw new Error('仅路径扫掠能够引用外部曲线');
  if(object.loftRefs&&object.kind!=='loft')
    throw new Error('仅放样能够引用外部截面序列');
  const sketches=['extrusion','profile','revolve','sweep'];
  if(!sketches.includes(object.kind)&&object.sketch?.length){
    throw new Error('当前对象类型不支持草图轮廓');
  }
  if(object.kind!=='extrusion'&&object.sketchHoles?.length){
    throw new Error('只有草图拉伸实体能够设置内孔');
  }
  if(object.kind!=='extrusion'&&object.sketchConstraints?.length){
    throw new Error('只有草图拉伸实体能够设置轮廓约束');
  }
  if(object.kind==='box'&& (object.params.bevel??0)*2>=Math.min(object.params.width,object.params.height,object.params.depth)&&object.params.bevel!==0){
    throw new Error('倒角半径必须小于最短边的一半');
  }
  if(object.kind==='extrusion'){
    if(!object.sketch)throw new Error('拉伸体必须包含封闭草图轮廓');
    validateSketch(object.sketch);
    if(object.sketchHoles?.length)validateSketchHoles(object.sketch,object.sketchHoles);
    verifySketchConstraints(object);
  }
  if(['profile','revolve','sweep'].includes(object.kind)){
    if(!object.sketch)throw new Error('截面轮廓不能为空');
    validateSketch(object.sketch);
    if(object.kind==='revolve'&&object.sketch.some(p=>p[0]<0))
      throw new Error('旋转截面半径不得小于零');
  }
  if(['polyline','spline','sweep'].includes(object.kind)){
    if(!object.path||object.path.length<2)throw new Error('路径至少需要两个控制点');
    if(object.kind==='spline'&&object.path.length<3)throw new Error('样条曲线至少需要三个控制点');
    for(let i=1;i<object.path.length;i++)
      if(Math.hypot(...object.path[i].map((v,j)=>v-object.path![i-1][j]))<1e-4)
        throw new Error('路径不能包含连续重复点');
  }else if(object.path?.length)throw new Error('当前对象类型不支持路径');
  if(object.kind==='loft'){
    const sections=object.sections;
    if(!sections)throw new Error('放样至少需要两个截面');
    for(let i=0;i<sections.length;i++){
      const section=sections[i];
      validateSketch(section.points);
      if(section.points.length!==sections[0].points.length)
        throw new Error('放样截面的顶点数必须一致');
      if(i>0&&section.height<=sections[i-1].height+1e-4)
        throw new Error('放样截面标高必须严格递增');
      if(i>0&&Math.sign(signedArea(section.points))!==Math.sign(signedArea(sections[0].points)))
        throw new Error('放样截面的顶点顺序必须一致');
    }
  }else if(object.sections?.length)throw new Error('仅放样对象支持多截面');
  if(object.kind==='tube' && object.params.innerRadius>=object.params.radius) {
    throw new Error('圆管内径必须小于外径');
  }
  if(object.kind==='torus' && object.params.innerRadius>=object.params.radius) {
    throw new Error('圆环截面半径必须小于主半径');
  }
}

type Point2=[number,number];
function signedArea(ring:Point2[]):number{
  return ring.reduce((sum,p,i)=>sum+p[0]*ring[(i+1)%ring.length][1]-ring[(i+1)%ring.length][0]*p[1],0)/2;
}
function cross2(a:Point2,b:Point2,c:Point2):number{
  return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
}
function onSegment(a:Point2,b:Point2,p:Point2):boolean{
  return Math.abs(cross2(a,b,p))<1e-6 &&
    p[0]>=Math.min(a[0],b[0])-1e-6&&p[0]<=Math.max(a[0],b[0])+1e-6&&
    p[1]>=Math.min(a[1],b[1])-1e-6&&p[1]<=Math.max(a[1],b[1])+1e-6;
}
function segmentsIntersect(a:Point2,b:Point2,c:Point2,d:Point2):boolean{
  const a1=cross2(a,b,c),a2=cross2(a,b,d);
  const b1=cross2(c,d,a),b2=cross2(c,d,b);
  return (a1*a2<0&&b1*b2<0)||
    onSegment(a,b,c)||onSegment(a,b,d)||onSegment(c,d,a)||onSegment(c,d,b);
}
function ringsIntersect(a:Point2[],b:Point2[]):boolean{
  for(let i=0;i<a.length;i++){
    for(let j=0;j<b.length;j++){
      if(segmentsIntersect(a[i],a[(i+1)%a.length],b[j],b[(j+1)%b.length]))return true;
    }
  }
  return false;
}
function pointInsideRing(point:Point2,ring:Point2[]):boolean{
  let inside=false;
  for(let i=0,j=ring.length-1;i<ring.length;j=i++){
    const a=ring[i],b=ring[j];
    if(onSegment(a,b,point))return false;
    if((a[1]>point[1])!==(b[1]>point[1])&&
      point[0]<(b[0]-a[0])*(point[1]-a[1])/(b[1]-a[1])+a[0])inside=!inside;
  }
  return inside;
}
export function validateSketchHoles(outer:Point2[],holes:Point2[][]):void{
  if(holes.reduce((n,ring)=>n+ring.length,outer.length)>128){
    throw new Error('草图内外轮廓最多允许 128 个顶点');
  }
  for(let i=0;i<holes.length;i++){
    const hole=holes[i];
    validateSketch(hole);
    if(ringsIntersect(outer,hole)||!hole.every(p=>pointInsideRing(p,outer))){
      throw new Error('内孔必须完全位于外轮廓内部，且不能接触边界');
    }
    for(let j=0;j<i;j++){
      const prior=holes[j];
      if(ringsIntersect(prior,hole)||pointInsideRing(hole[0],prior)||pointInsideRing(prior[0],hole)){
        throw new Error('内孔之间不能相交、接触或相互嵌套');
      }
    }
  }
}

/** Reject degenerate/self-intersecting polygons at the API boundary. */
export function validateSketch(points: [number,number][]):void{
  const cross=(a:[number,number],b:[number,number],c:[number,number])=>
    (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const area=points.reduce((sum,p,i)=>{const q=points[(i+1)%points.length];return sum+p[0]*q[1]-q[0]*p[1];},0)/2;
  if(Math.abs(area)<1e-5)throw new Error('草图面积必须大于零');
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length];
    if(Math.hypot(b[0]-a[0],b[1]-a[1])<1e-4)throw new Error('草图不能有重合的相邻点');
    if(Math.abs(cross(points[(i+points.length-1)%points.length],a,b))<1e-5){
      throw new Error('草图连续三点不能共线');
    }
    for(let j=i+1;j<points.length;j++){
      if(j===i+1||(i===0&&j===points.length-1))continue;
      const c=points[j],d=points[(j+1)%points.length];
      const o1=cross(a,b,c),o2=cross(a,b,d),o3=cross(c,d,a),o4=cross(c,d,b);
      if(o1*o2<0&&o3*o4<0)throw new Error('草图轮廓不能自相交');
      // Endpoints lying on a non-adjacent segment also invalidate a simple outline.
      const on=(p:[number,number],q:[number,number],r:[number,number])=>
        Math.abs(cross(p,q,r))<1e-6&&
        r[0]>=Math.min(p[0],q[0])-1e-6&&r[0]<=Math.max(p[0],q[0])+1e-6&&
        r[1]>=Math.min(p[1],q[1])-1e-6&&r[1]<=Math.max(p[1],q[1])+1e-6;
      if(on(a,b,c)||on(a,b,d)||on(c,d,a)||on(c,d,b))throw new Error('草图线段不能交叠或接触');
    }
  }
}

export function verifyProject(project:Project):void {
  verifyIfcReferenceSummaries(project.ifcReferences);
  const byId=new Map(project.objects.map(o=>[o.id,o]));
  if(byId.size!==project.objects.length)throw new Error('存在重复的对象 ID');
  const usedTools=new Set<string>();
  const featureIds=new Set<string>();
  for(const object of project.objects){
    verifyObject(object);
    for(const modifier of object.modifiers??[]){
      if(!byId.has(modifier.toolId))throw new Error('布尔运算引用的工具对象不存在');
      if(['latticeTower','nurbsCurve','nurbsSurface'].includes(object.kind)||
        ['latticeTower','nurbsCurve','nurbsSurface'].includes(byId.get(modifier.toolId)!.kind)){
        throw new Error('空间网架塔与开放 NURBS 几何暂不支持参与实体布尔运算');
      }
      if(modifier.toolId===object.id)throw new Error('布尔运算不能引用自身');
      if((byId.get(modifier.toolId)?.modifiers?.length??0)>0)throw new Error('工具对象不能再包含布尔特征');
      if(usedTools.has(modifier.toolId))throw new Error('工具对象只能参与一个布尔特征');
      if(featureIds.has(modifier.id))throw new Error('布尔特征 ID 重复');
      usedTools.add(modifier.toolId);
      featureIds.add(modifier.id);
    }
  }
  for(const object of project.objects){
    if(usedTools.has(object.id) && object.modifiers?.length)throw new Error('布尔目标不能同时作为工具');
  }
  const groupIds=new Set<string>(),members=new Set<string>();
  for(const group of project.groups??[]){
    if(!z.string().uuid().safeParse(group.id).success||groupIds.has(group.id))
      throw new Error('分组 ID 无效或重复');
    if(!group.name.trim()||group.name.length>80||group.objectIds.length<2||group.objectIds.length>50)
      throw new Error('分组名称或成员数量无效');
    groupIds.add(group.id);
    for(const member of group.objectIds){
      if(!byId.has(member)||usedTools.has(member)||members.has(member))
        throw new Error('分组只能包含有效、互不重复的普通对象');
      members.add(member);
    }
  }
  const shellIds=new Set<string>(),shellMembers=new Set<string>();
  if((project.brepShells?.length??0)>20)throw new Error('每个项目最多支持 20 个 B-rep 壳体');
  for(const shell of project.brepShells??[]){
    brepShellSchema.parse(shell);
    if(shellIds.has(shell.id))throw new Error('B-rep 壳体 ID 重复');
    shellIds.add(shell.id);
    if(new Set(shell.objectIds).size!==shell.objectIds.length)
      throw new Error('B-rep 壳体不能重复引用相同曲面');
    for(const objectId of shell.objectIds){
      const member=byId.get(objectId);
      if(!member||member.kind!=='nurbsSurface')
        throw new Error('B-rep 壳体只能引用已有的 NURBS 曲面');
      if(shellMembers.has(objectId))
        throw new Error('同一曲面只能属于一个 B-rep 壳体');
      shellMembers.add(objectId);
    }
  }
  // The original objects are the source of truth. Validate the *effective*
  // linked geometry too, so editing a source cannot silently break consumers.
  for(const {pathMode:_,...evaluated} of evaluateGeometry(project))verifyObject(evaluated);
}

export function applyCommands(project:Project, raw:unknown):Project {
  const commands = commandsSchema.parse(raw);
  // One normalized draft per transaction. Structural edits never materialize
  // the entire legacy Project between commands. Object and sketch validation
  // retain the existing compatibility semantics.
  const draft=normalizeProject(project);
  for(const command of commands){
    switch(command.op){
      case 'add':
        {
          const added=structuredClone(command.object);
          objectSchema.parse(added);
          if(added.kind==='extrusion')solveSketchConstraints(added,null);
          verifyObject(added);
          mutateModelDocument(draft,{op:'add',object:added});
        }
        break;
      case 'update': {
        const previous=materializeObjects(draft).find(o=>o.id===command.id);
        if(!previous)throw new Error('找不到要修改的对象');
        mutateModelDocument(draft,command);
        const item=materializeObjects(draft).find(o=>o.id===command.id)!;
        objectSchema.parse(item);
        if(item.kind==='extrusion'&&('sketch' in command.patch||
          'sketchHoles' in command.patch||'sketchConstraints' in command.patch)){
          solveSketchConstraints(item,previous);
          const definition=draft.geometry.findIndex(g=>g.id===item.id);
          draft.geometry[definition]=partitionGeometryObject(item);
        }
        verifyObject(item);
        break;
      }
      case 'remove':
      case 'duplicate':
      case 'array':
      case 'group_create':
      case 'group_move':
      case 'group_remove':
      case 'shell_create':
      case 'shell_update':
      case 'shell_remove':
      case 'add_boolean':
      case 'remove_boolean':
      case 'set_boolean_enabled':
      case 'move_boolean_feature':
      case 'rename_project':
        mutateModelDocument(draft,command);
        break;
    }
    if(draft.scene.length>200) throw new Error('单项目最多允许 200 个对象');
  }
  const result=restoreLegacyProject(draft);
  verifyProject(result);
  return result;
}

export function newProject(name='未命名项目',id:string=crypto.randomUUID()):Project{
  const now=new Date().toISOString();
  const object=createObject('box');
  return {
    id,name,revision:1,unit:'mm',objects:[object],groups:[],undoStack:[],redoStack:[],
    brepShells:[],
    createdAt:now,updatedAt:now
  };
}
