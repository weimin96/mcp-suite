import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import type {ModelObject,Project,Vec3} from '@modra/shared';
import {sourceFeaturesOf} from './model-document.js';
import {GeometryUnavailableError} from './geometry-capability.js';

const id=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const coordinate=z.number().min(-1e6).max(1e6);
const dimension=z.number().positive().max(1e6);
const radius=z.number().nonnegative().max(1e6);
const point=z.tuple([coordinate,coordinate,coordinate]);
const outputId={id};
const uniqueList=(schema:z.ZodString)=>z.array(schema).min(1).max(32)
  .refine(items=>new Set(items).size===items.length);
const edges=uniqueList(z.string().min(1).refine(value=>Buffer.byteLength(value)<=192));
const command=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('kernel_info')}),
  z.strictObject({op:z.literal('box'),...outputId,size:z.tuple([dimension,dimension,dimension]),origin:point}),
  z.strictObject({op:z.literal('cylinder'),...outputId,radius:dimension,height:dimension,origin:point}),
  z.strictObject({op:z.literal('cone'),...outputId,base_radius:radius,top_radius:radius,height:dimension,origin:point}),
  z.strictObject({op:z.literal('sphere'),...outputId,radius:dimension,center:point}),
  z.strictObject({op:z.literal('torus'),...outputId,major_radius:dimension,minor_radius:dimension,center:point}),
  z.strictObject({op:z.literal('boolean'),...outputId,operation:z.enum(['union','subtract','intersect']),target:id,tools:uniqueList(id)}),
  z.strictObject({op:z.literal('fillet'),...outputId,source:id,edges,radius:dimension}),
  z.strictObject({op:z.literal('chamfer'),...outputId,source:id,edges,distance:dimension}),
  z.strictObject({op:z.literal('distance'),a:id,b:id}),
  z.strictObject({op:z.literal('translate'),...outputId,source:id,offset:point}),
  z.strictObject({op:z.literal('rotate'),...outputId,source:id,origin:point,
    axis:point.refine(axis=>axis.some(component=>component!==0)),angle_radians:coordinate}),
  z.strictObject({op:z.literal('scale'),...outputId,source:id,center:point,factor:dimension}),
  z.strictObject({op:z.literal('import_step'),id}),
  z.strictObject({op:z.literal('inspect'),id}),
  z.strictObject({op:z.literal('topology'),id})
]);
export const cadCommands=z.array(command).min(1).max(63);
export type CadCommands=z.infer<typeof cadCommands>;
const pin='8.0.2';
// Resolve the workspace default relative to this module, not process.cwd().
// The same URL depth works for source (tsx) and tsup's bundled dist output.
const defaultCadExecutable=()=>fileURLToPath(new URL(
  '../../../crates/modra-cad-kernel/target/occt-8.0.2/release/'+
  (process.platform==='win32'?'modra-cad-kernel.exe':'modra-cad-kernel'),
  import.meta.url));
export const cadExecutable=()=>process.env.MODRA_CAD_KERNEL_BIN||defaultCadExecutable();
const engineInfo=z.object({engine:z.literal('OCCT'),version:z.literal(pin),license_notice:z.string()});
const reply=z.discriminatedUnion('ok',[
  z.object({version:z.literal(1),ok:z.literal(true),results:z.array(z.unknown())}),
  z.object({version:z.literal(1),ok:z.literal(false),error:z.object({
    code:z.string(),message:z.string(),command_index:z.number().int().nonnegative().optional()
  })})
]);

function runCad(commands:CadCommands,target?:{id:string;path:string},stepIn?:string){
  const executable=cadExecutable();
  if(!existsSync(executable))throw new GeometryUnavailableError('精确 CAD 不可用：未安装 OCCT '+pin+' CLI');
  const input=JSON.stringify({version:1,commands:[
    {op:'kernel_info'},...commands,...(target?[{op:'export_step',id:target.id}]:[])
  ]});
  if(Buffer.byteLength(input)>256*1024)throw new Error('CAD 命令超过 256 KiB');
  const run=spawnSync(executable,[...(stepIn?['--step-in',stepIn]:[]),...(target?['--step-out',target.path]:[])],{
    input,maxBuffer:8*1024*1024,timeout:12000,killSignal:'SIGKILL'
  });
  if(run.error){
    const {code}=run.error as NodeJS.ErrnoException;
    if(code==='ENOENT'||code==='EACCES')
      throw new GeometryUnavailableError('精确 CAD 不可用：无法启动 OCCT CLI');
    throw new Error('精确 CAD 执行失败：'+run.error.message);
  }
  let decoded:unknown;
  try{decoded=JSON.parse(run.stdout.toString('utf8'));}
  catch{throw new GeometryUnavailableError('精确 CAD 不可用：CLI 未返回协议响应，请检查原生库');}
  const parsed=reply.safeParse(decoded);
  if(!parsed.success)throw new GeometryUnavailableError('精确 CAD 不可用：CLI 响应协议不匹配');
  const result=parsed.data;
  if(!result.ok){
    const {code,message,command_index:index}=result.error;
    throw new Error(`精确 CAD ${index===undefined||index===0?'':`命令 ${index-1} `}${code}：${message.slice(0,1000)}`);
  }
  const [info,...results]=result.results;
  const engine=engineInfo.safeParse(info);
  if(!engine.success)throw new GeometryUnavailableError('精确 CAD 不可用：需要 OCCT '+pin);
  if(run.status!==0||results.length!==commands.length+(target?1:0))
    throw new Error('精确 CAD CLI 返回不完整的执行结果');
  return {engine:engine.data,results};
}

export const cadStepInput=z.base64().min(1).max(1024*1024);
const surfaceKind=z.enum(['plane','cylinder','cone','sphere','torus','spline','other']);
const curveKind=z.enum(['line','circle','ellipse','spline','other']);
const center=z.tuple([z.number(),z.number(),z.number()]);
const selectorFields={id,center:point.optional(),tolerance:dimension.default(1e-5)};
export const cadSelector=z.discriminatedUnion('kind',[
  z.strictObject({...selectorFields,kind:z.literal('face'),surfaceKind,area:z.number().positive().optional()}),
  z.strictObject({...selectorFields,kind:z.literal('edge'),curveKind,length:z.number().positive().optional()})
]);
export const cadIntersection=z.strictObject({target:id,tool:id}).refine(pair=>pair.target!==pair.tool);
export type CadSelector=z.input<typeof cadSelector>;
export type CadIntersection=z.infer<typeof cadIntersection>;

const topologySnapshot=z.object({
  faces:z.array(z.object({id:z.string(),index:z.number(),center,area:z.number(),surface_kind:surfaceKind})),
  edges:z.array(z.object({id:z.string(),index:z.number(),center,length:z.number(),curve_kind:curveKind})),
  vertices:z.array(z.unknown())
});

function selectTopology(snapshot:unknown,selector:z.output<typeof cadSelector>){
  const {faces,edges}=topologySnapshot.parse(snapshot);
  const requestedCenter=selector.center;
  const nearCenter=(actual:Vec3)=>!requestedCenter||
    Math.hypot(...actual.map((value,index)=>value-requestedCenter[index]))<=selector.tolerance;
  const matches=selector.kind==='face'
    ?faces.filter(face=>face.surface_kind===selector.surfaceKind&&nearCenter(face.center)&&
      (selector.area===undefined||Math.abs(face.area-selector.area)<=selector.tolerance))
    :edges.filter(edge=>edge.curve_kind===selector.curveKind&&nearCenter(edge.center)&&
      (selector.length===undefined||Math.abs(edge.length-selector.length)<=selector.tolerance));
  if(matches.length!==1)throw new Error(matches.length?'CAD 拓扑选择有歧义':'未找到匹配的 CAD 拓扑');
  return matches[0]!;
}

export function inspectCad(input:CadCommands,stepBase64?:string,selection?:CadSelector,
  intersection?:CadIntersection){
  const commands=cadCommands.parse(input);
  const imports=commands.filter(command=>command.op==='import_step').length;
  if(imports!==(stepBase64===undefined?0:1))throw new Error('STEP 字节必须对应一条 import_step 命令');
  const selector=selection&&cadSelector.parse(selection);
  const pair=intersection&&cadIntersection.parse(intersection);
  const step=stepBase64===undefined?undefined:Buffer.from(cadStepInput.parse(stepBase64),'base64');
  if(step&&step.subarray(0,13).toString()!=='ISO-10303-21;')throw new Error('无效的 STEP 文件');
  const directory=step?mkdtempSync(join(tmpdir(),'modra-step-')):undefined;
  try{
    const path=directory&&join(directory,'input.step');
    if(path&&step)writeFileSync(path,step,{flag:'wx',mode:0o600});
    const batch:CadCommands=[...commands];
    const selectionIndex=selector?batch.push({op:'topology',id:selector.id})-1:undefined;
    // The CLI IDs are caller-controlled. Reserve a fresh shape ID for the Common result.
    let common='intersection';
    while(commands.some(command=>'id' in command&&command.id===common))common+='_';
    if(pair)batch.push({op:'boolean',id:common,operation:'intersect',target:pair.target,tools:[pair.tool]},
      {op:'topology',id:common});
    const {engine,results}=runCad(cadCommands.parse(batch),undefined,path);
    const selected=selector&&selectionIndex!==undefined?selectTopology(results[selectionIndex],selector):undefined;
    let volumeMm3:number|undefined;
    if(pair){
      const {faces,edges,vertices}=topologySnapshot.parse(results.at(-1));
      // An empty Common has no bounding box, so the CLI inspect command cannot measure it.
      volumeMm3=0;
      if(faces.length||edges.length||vertices.length){
        batch[batch.length-1]={op:'inspect',id:common};
        const measured=runCad(batch,undefined,path).results.at(-1);
        volumeMm3=z.object({valid:z.literal(true),volume:z.number().nonnegative()}).parse(measured).volume;
      }
    }
    return {engine,results:results.slice(0,commands.length),
      ...(selected?{selection:selected}:{}),
      ...(volumeMm3!==undefined?{intersection:{method:'occt-common',volumeMm3}}:{})};
  }finally{if(directory)rmSync(directory,{recursive:true,force:true});}
}

function exactUnrotatedPrimitive(commands:CadCommands,object:ModelObject){
  const id='shape'+commands.length;
  const add=(command:CadCommands[number])=>{
    if(commands.length>=61)throw new Error('精确 STEP 特征超出 CAD 命令上限');
    commands.push(command);
  };
  const {kind,params}=object;
  const [x,y,z]=object.position;
  const [sx,sy,sz]=object.scale;
  if(object.scale.some(scale=>scale<=0))
    throw new Error('精确 STEP 仅支持各轴正缩放的对象');
  if(sourceFeaturesOf(object).length)throw new Error('精确 STEP 不支持依赖其他几何源的对象');
  const center:Vec3=[x,-z,y];
  if(kind==='box'){
    if((params.bevel??0)!==0)throw new Error('精确 STEP 不支持方盒圆角');
    const size:Vec3=[params.width*sx,params.depth*sz,params.height*sy];
    add({op:'box',id,size,origin:[x-size[0]/2,-z-size[1]/2,y-size[2]/2]});
    return id;
  }
  if(kind!=='sphere'&&kind!=='torus'&&kind!=='cylinder'&&kind!=='cone'&&kind!=='tube')
    throw new Error('精确 STEP 不支持此对象类型：'+kind);
  if(sx!==sz||((kind==='sphere'||kind==='torus')&&sx!==sy))
    throw new Error('精确 STEP 无法用当前图元表示此非均匀缩放：'+kind);
  const radius=params.radius*sx;
  const innerRadius=params.innerRadius*sx;
  const height=params.height*sy;
  const origin:Vec3=[x,-z,y-height/2];
  if(kind==='sphere')add({op:'sphere',id,radius,center});
  else if(kind==='torus')add({op:'torus',id,major_radius:radius,minor_radius:innerRadius,center});
  else if(kind==='cone'&&params.topRadius!==params.radius)
    add({op:'cone',id,base_radius:radius,top_radius:params.topRadius*sx,height,origin});
  else add({op:'cylinder',id,radius,height,origin});
  if(kind!=='tube')return id;
  if(innerRadius>=radius)throw new Error('精确 STEP 圆管内半径必须小于外半径');
  const bore=id+'_bore',tube=id+'_tube';
  add({op:'cylinder',id:bore,radius:innerRadius,height,origin});
  add({op:'boolean',id:tube,operation:'subtract',target:id,tools:[bore]});
  return tube;
}

function exactPrimitive(commands:CadCommands,object:ModelObject){
  let source=exactUnrotatedPrimitive(commands,object);
  const [x,y,z]=object.position;
  const origin:Vec3=[x,-z,y];
  // The Rust model kernel applies local scale, then X, Y, Z rotations.
  // Mapping (x, y, z) to (x, -z, y) sends those axes to +X, +Z, -Y.
  const axes:Vec3[]=[[1,0,0],[0,0,1],[0,-1,0]];
  for(const [index,angle] of object.rotation.entries()){
    const degrees=angle%360;
    if(degrees===0)continue;
    const id='shape'+commands.length;
    commands.push({op:'rotate',id,source,origin,axis:axes[index]!,angle_radians:degrees*Math.PI/180});
    source=id;
  }
  return source;
}

function exactObjectCommands(project:Project,object:ModelObject){
  if(!object.visible)throw new Error('精确 STEP 不支持隐藏对象');
  if(project.objects.some(candidate=>candidate.modifiers?.some(step=>step.toolId===object.id)))
    throw new Error('精确 STEP 不支持独立导出布尔工具对象');
  const commands:CadCommands=[];
  let result=exactPrimitive(commands,object);
  const objects=new Map(project.objects.map(candidate=>[candidate.id,candidate]));
  for(const feature of object.modifiers??[]){
    if(feature.enabled===false)continue;
    const tool=objects.get(feature.toolId);
    if(!tool||tool.id===object.id||tool.modifiers?.length)
      throw new Error('精确 STEP 的布尔工具缺失或包含嵌套特征：'+feature.id);
    const operand=exactPrimitive(commands,tool);
    const output='shape'+commands.length;
    commands.push({op:'boolean',id:output,operation:feature.operation,target:result,tools:[operand]});
    result=output;
  }
  commands.push({op:'inspect',id:result});
  return {commands:cadCommands.max(62).parse(commands),id:result};
}

export function exportCadObject(project:Project,object:ModelObject){
  const {commands,id}=exactObjectCommands(project,object);
  const directory=mkdtempSync(join(tmpdir(),'modra-step-'));
  try{
    const path=join(directory,'object.step');
    const result=runCad(commands,{id,path});
    const inspection=z.object({
      valid:z.literal(true),kind:z.enum(['solid','compound','comp_solid']),volume:z.number().positive(),
      bounds:z.object({min:z.tuple([z.number(),z.number(),z.number()]),max:z.tuple([z.number(),z.number(),z.number()])})
    }).passthrough()
      .parse(result.results.at(-2));
    const length=z.object({byte_length:z.number().int().positive().max(32*1024*1024)})
      .parse(result.results.at(-1)).byte_length;
    const file=lstatSync(path);
    if(!file.isFile()||file.size!==length)throw new Error('STEP 文件大小与 CLI 响应不一致');
    const buffer=readFileSync(path);
    if(buffer.subarray(0,13).toString()!=='ISO-10303-21;')throw new Error('无效的 STEP 文件');
    return {buffer,engine:result.engine,inspection};
  }finally{rmSync(directory,{recursive:true,force:true});}
}
