import {spawnSync} from 'node:child_process';
import {existsSync,lstatSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import type {ModelObject,Vec3} from '@modra/shared';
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
  z.strictObject({op:z.literal('inspect'),id}),
  z.strictObject({op:z.literal('topology'),id})
]);
export const cadCommands=z.array(command).min(1).max(63);
export type CadCommands=z.infer<typeof cadCommands>;
const pin='8.0.2';
export const cadExecutable=()=>process.env.MODRA_CAD_KERNEL_BIN??resolve(process.cwd(),
  '../../crates/modra-cad-kernel/target/occt-8.0.2/release',
  process.platform==='win32'?'modra-cad-kernel.exe':'modra-cad-kernel');
const engineInfo=z.object({engine:z.literal('OCCT'),version:z.literal(pin),license_notice:z.string()});
const reply=z.discriminatedUnion('ok',[
  z.object({version:z.literal(1),ok:z.literal(true),results:z.array(z.unknown())}),
  z.object({version:z.literal(1),ok:z.literal(false),error:z.object({
    code:z.string(),message:z.string(),command_index:z.number().int().nonnegative().optional()
  })})
]);

function runCad(commands:CadCommands,target?:{id:string;path:string}){
  const executable=cadExecutable();
  if(!existsSync(executable))throw new GeometryUnavailableError('精确 CAD 不可用：未安装 OCCT '+pin+' CLI');
  const input=JSON.stringify({version:1,commands:[
    {op:'kernel_info'},...commands,...(target?[{op:'export_step',id:target.id}]:[])
  ]});
  if(Buffer.byteLength(input)>256*1024)throw new Error('CAD 命令超过 256 KiB');
  const run=spawnSync(executable,target?['--step-out',target.path]:[],{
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

export function inspectCad(input:unknown){
  return runCad(cadCommands.parse(input));
}

export function exactBoxCommands(object:ModelObject){
  if(object.kind!=='box'||!object.visible||(object.params.bevel??0)!==0||
    object.modifiers?.length||object.rotation.some(angle=>angle!==0)||
    object.scale.some(scale=>scale<=0))
    throw new Error('精确 STEP 仅支持可见、无旋转、无圆角和布尔特征的各轴正缩放方盒');
  const [x,y,z]=object.position;
  const {width,height,depth}=object.params;
  const [sx,sy,sz]=object.scale;
  // Modra centers boxes in Y-up. Rotate into Z-up using (x, -z, y).
  const size:Vec3=[width*sx,depth*sz,height*sy];
  const origin:Vec3=[x-size[0]/2,-z-size[1]/2,y-size[2]/2];
  return cadCommands.parse([{op:'box',id:'object',size,origin},{op:'inspect',id:'object'}]);
}

export function exportCadBox(object:ModelObject){
  const commands=exactBoxCommands(object);
  const directory=mkdtempSync(join(tmpdir(),'modra-step-'));
  try{
    const path=join(directory,'object.step');
    const result=runCad(commands,{id:'object',path});
    const inspection=z.object({
      valid:z.literal(true),kind:z.literal('solid'),volume:z.number().positive(),
      bounds:z.object({min:z.tuple([z.number(),z.number(),z.number()]),max:z.tuple([z.number(),z.number(),z.number()])})
    }).passthrough()
      .parse(result.results[1]);
    const length=z.object({byte_length:z.number().int().positive().max(32*1024*1024)})
      .parse(result.results[2]).byte_length;
    const file=lstatSync(path);
    if(!file.isFile()||file.size!==length)throw new Error('STEP 文件大小与 CLI 响应不一致');
    const buffer=readFileSync(path);
    if(buffer.subarray(0,13).toString()!=='ISO-10303-21;')throw new Error('无效的 STEP 文件');
    return {buffer,engine:result.engine,inspection};
  }finally{rmSync(directory,{recursive:true,force:true});}
}
