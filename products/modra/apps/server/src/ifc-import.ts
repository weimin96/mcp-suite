import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import type {
  IfcReferenceElement,IfcReferenceSpatial,IfcReferenceSummary,MeshResult,Vec3
} from '@modra/shared';

/** The Python parser is fixed next to the product sources, never supplied by a
 * request. Only the interpreter is configurable by the operator. */
export const IFC_PARSER_PATH=fileURLToPath(new URL('../../../ifc/ifc_parser.py',import.meta.url));
export const IFC_IMPORT_MAX_BYTES=32*1024*1024;
/** The MCP request body is JSON, so its inline Base64 payload has a smaller
 * explicit limit than the raw HTTP upload route. */
export const IFC_MCP_BASE64_MAX=1_500_000;
const MAX_OUTPUT_BYTES=64*1024*1024;
const MAX_STDERR_BYTES=64*1024;
const MIN_TIMEOUT_MS=100;
const MAX_TIMEOUT_MS=600_000;
const DEFAULT_TIMEOUT_MS=120_000;
const MAX_ELEMENTS=2_000;
const MAX_SPATIAL_NODES=2_000;
const MAX_VERTICES=500_000;
const MAX_TRIANGLES=250_000;
const MAX_PROPERTY_SETS=10_000;
const MAX_PROPERTIES=100_000;
const COORDINATE_TRANSFORM='ifc(x,y,z) -> modra(x*1000,z*1000,-y*1000)';

export class IfcImportError extends Error{
  constructor(readonly code:string,message:string,readonly status:number,readonly details?:unknown){
    super(message);
    this.name='IfcImportError';
  }
}

const finite=z.number().finite();
const vec3=z.tuple([finite,finite,finite]);
const boundsSchema=z.object({min:vec3,max:vec3});
const entityRefSchema=z.object({
  ifcClass:z.string().min(1),globalId:z.string().min(1).optional(),name:z.string().optional()
});
const propertySchema=z.object({
  name:z.string(),ifcClass:z.string().min(1),description:z.string().optional(),
  valueType:z.string().nullable().optional(),value:z.unknown(),
  unit:entityRefSchema.optional(),
  valueStatus:z.literal('unsupported').optional(),valueError:z.string().optional()
});
const propertySetSchema=z.object({
  globalId:z.string().min(1),ifcClass:z.string().min(1),name:z.string().nullable(),
  description:z.string().optional(),properties:z.array(propertySchema)
});
const quantitySchema=z.object({
  name:z.string(),ifcClass:z.string().min(1),value:z.unknown(),
  formula:z.string().optional(),unit:entityRefSchema.optional()
});
const quantitySetSchema=z.object({
  globalId:z.string().min(1),ifcClass:z.string().min(1),name:z.string().nullable(),
  description:z.string().optional(),methodOfMeasurement:z.string().nullable().optional(),
  quantities:z.array(quantitySchema)
});
const typeObjectSchema=z.object({
  globalId:z.string().min(1),ifcClass:z.string().min(1),name:z.string().nullable(),
  description:z.string().nullable(),predefinedType:z.string().nullable(),
  propertySets:z.array(propertySetSchema),quantities:z.array(quantitySetSchema)
});
const tessellationSchema=z.object({
  positions:z.array(finite),normals:z.array(finite),indices:z.array(z.number().int().nonnegative()),
  color:z.string().regex(/^#[0-9a-f]{6}$/),
  vertices:z.number().int().nonnegative(),triangles:z.number().int().nonnegative(),
  droppedDegenerateTriangles:z.number().int().nonnegative(),
  bounds:boundsSchema
});
const elementSchema=z.object({
  globalId:z.string().min(1),ifcClass:z.string().min(1),
  name:z.string().nullable(),description:z.string().nullable(),
  objectType:z.string().nullable(),predefinedType:z.string().nullable(),tag:z.string().nullable(),
  propertySets:z.array(propertySetSchema),quantities:z.array(quantitySetSchema),
  typeObject:typeObjectSchema.nullable(),
  tessellation:tessellationSchema,
  containerGlobalId:z.string().nullable(),spatialPath:z.array(z.string())
});
const spatialNodeSchema=z.object({
  globalId:z.string().min(1),ifcClass:z.string().min(1),name:z.string().nullable(),
  description:z.string().nullable(),
  parentGlobalId:z.string().nullable(),children:z.array(z.string()),elements:z.array(z.string()),
  elevation:z.number().finite().optional()
});
const spatialSchema=z.object({
  rootGlobalId:z.string().min(1),nodes:z.array(spatialNodeSchema).max(MAX_SPATIAL_NODES)
});
const parsedPayloadSchema=z.object({
  format:z.literal('modra-ifc-parser'),version:z.literal(1),
  ok:z.literal(true),outcome:z.literal('parsed'),
  output:z.object({
    upAxis:z.literal('Y'),lengthUnit:z.literal('mm'),
    coordinateSystem:z.literal('Y_UP_MM'),ifcToModra:z.literal(COORDINATE_TRANSFORM)
  }),
  source:z.object({
    schema:z.string().refine(value=>value.startsWith('IFC4'),'仅支持 IFC4 系列模型'),
    timeStamp:z.string().nullable().optional(),
    originatingSystem:z.string().nullable().optional(),
    preprocessorVersion:z.string().nullable().optional(),
    author:z.array(z.string()).optional(),
    organization:z.array(z.string()).optional()
  }),
  project:z.object({
    globalId:z.string().min(1),ifcClass:z.string().min(1),
    name:z.string().nullable(),description:z.string().nullable(),
    lengthUnit:z.object({
      ifcClass:z.string().min(1),name:z.string().nullable(),
      prefix:z.string().nullable(),scaleToMm:z.number().finite().positive()
    })
  }),
  spatial:spatialSchema,
  elements:z.array(elementSchema).max(MAX_ELEMENTS),
  counts:z.object({
    elements:z.number().int().nonnegative(),propertySets:z.number().int().nonnegative(),
    vertices:z.number().int().nonnegative(),triangles:z.number().int().nonnegative(),
    spatialNodes:z.number().int().nonnegative()
  })
});
const parsedFailureSchema=z.object({
  format:z.literal('modra-ifc-parser'),version:z.literal(1),
  ok:z.literal(false),outcome:z.enum(['unsupported','rejected']),
  error:z.object({
    code:z.string().min(1),message:z.string(),
    details:z.unknown().optional()
  })
});
type ParsedPayload=z.infer<typeof parsedPayloadSchema>;
type ParsedFailure=z.infer<typeof parsedFailureSchema>;

export const ifcReferenceSummarySchema=z.strictObject({
  id:z.string().uuid(),
  digest:z.string().regex(/^[0-9a-f]{64}$/),
  fileName:z.string().min(1).max(160),
  byteLength:z.number().int().positive().max(IFC_IMPORT_MAX_BYTES),
  schema:z.string().refine(value=>value.startsWith('IFC4'),'仅支持 IFC4 系列模型'),
  importedAt:z.string().min(1).max(40),
  source:z.strictObject({
    originatingSystem:z.string().nullable().optional(),
    preprocessorVersion:z.string().nullable().optional(),
    timeStamp:z.string().nullable().optional()
  }),
  projectGlobalId:z.string().min(1),
  counts:z.strictObject({
    elements:z.number().int().nonnegative().max(MAX_ELEMENTS),
    spatialNodes:z.number().int().nonnegative().max(MAX_SPATIAL_NODES),
    vertices:z.number().int().nonnegative().max(MAX_VERTICES),
    triangles:z.number().int().nonnegative().max(MAX_TRIANGLES),
    propertySets:z.number().int().nonnegative().max(MAX_PROPERTY_SETS)
  }),
  bounds:boundsSchema.nullable()
});
export function verifyIfcReferenceSummaries(references:IfcReferenceSummary[]|undefined):void{
  if(references===undefined)return;
  if(references.length>16)throw new Error('每个项目最多附加 16 个 IFC 参考模型');
  const ids=new Set<string>(),digests=new Set<string>();
  for(const reference of references){
    ifcReferenceSummarySchema.parse(reference);
    if(ids.has(reference.id))throw new Error('IFC 参考模型 ID 重复');
    if(digests.has(reference.digest))throw new Error('IFC 参考模型内容摘要重复');
    ids.add(reference.id);digests.add(reference.digest);
  }
}

const envelopeSchema=z.object({
  format:z.literal('modra-ifc-reference'),version:z.literal(1),
  digest:z.string().regex(/^[0-9a-f]{64}$/),
  byteLength:z.number().int().positive().max(IFC_IMPORT_MAX_BYTES),
  parsed:parsedPayloadSchema
});
const metaSchema=z.object({
  format:z.literal('modra-ifc-reference-meta'),version:z.literal(1),
  digest:z.string().regex(/^[0-9a-f]{64}$/),
  byteLength:z.number().int().positive().max(IFC_IMPORT_MAX_BYTES),
  spatial:spatialSchema,
  elements:z.array(elementSchema.omit({tessellation:true})
    .extend({vertices:z.number().int().nonnegative(),triangles:z.number().int().nonnegative()}))
    .max(MAX_ELEMENTS)
});

export type ParsedIfcReference={
  summary:Omit<IfcReferenceSummary,'id'|'fileName'|'importedAt'>;
  spatial:IfcReferenceSpatial;
  elements:IfcReferenceElement[];
  /** Immutable full parser payload (with tessellation) for the mesh endpoint. */
  document:string;
  /** Immutable semantic index without vertex arrays. */
  metaDocument:string;
};

function unavailable(message='IFC 导入不可用：未配置 MODRA_IFC_PYTHON 或解析环境无效'):IfcImportError{
  return new IfcImportError('ifc_import_unavailable',message,503);
}
function configuredPython():string{
  const value=process.env.MODRA_IFC_PYTHON;
  if(!value||!value.trim()){
    throw unavailable('IFC 导入不可用：未配置 MODRA_IFC_PYTHON');
  }
  if(!value.startsWith('/')){
    throw unavailable('IFC 导入不可用：MODRA_IFC_PYTHON 必须是绝对路径');
  }
  if(!existsSync(value)){
    throw unavailable('IFC 导入不可用：MODRA_IFC_PYTHON 指向的解释器不存在');
  }
  return value;
}
function configuredTimeout():number{
  const raw=process.env.MODRA_IFC_TIMEOUT_MS;
  if(raw===undefined||raw==='')return DEFAULT_TIMEOUT_MS;
  const value=Number(raw);
  if(!Number.isInteger(value)||value<MIN_TIMEOUT_MS||value>MAX_TIMEOUT_MS){
    throw new IfcImportError('ifc_import_config_invalid',
      `MODRA_IFC_TIMEOUT_MS 必须是 ${MIN_TIMEOUT_MS}–${MAX_TIMEOUT_MS} 之间的整数`,503);
  }
  return value;
}
function invalidResult(message:string):IfcImportError{
  return new IfcImportError('ifc_import_invalid_result',message,502);
}
function statusForParserCode(code:string):number{
  if(code==='ifcopenshell_unavailable')return 503;
  if(code==='limit_exceeded'||code==='input_too_large')return 413;
  if(code==='empty_input')return 400;
  if(code==='internal_error'||code==='serialization_error')return 502;
  return 422;
}
function failureMessage(code:string,fallback:string):string{
  const messages:Record<string,string>={
    ifcopenshell_unavailable:'IFC 解析环境缺少 IfcOpenShell',
    unsupported_schema:'仅支持 IFC4 系列模型',
    unsupported_units:'IFC 缺少唯一可换算的长度单位',
    unsupported_geometry:'部分 IFC 构件无法生成有效三角网格',
    empty_input:'IFC 文件为空',
    input_too_large:`IFC 文件超过 ${IFC_IMPORT_MAX_BYTES/1024/1024} MiB 上限`,
    not_ifc:'文件不是 ISO-10303-21 STEP/IFC 文件',
    invalid_encoding:'IFC 文件不是有效的 UTF-8 STEP 文本',
    invalid_ifc:'IFC 文件无法解析',
    invalid_identity:'IFC 模型缺少有效的 GlobalId',
    invalid_spatial_hierarchy:'IFC 空间层级无效',
    orphan_spatial_structure:'IFC 空间节点未连接到 IfcProject',
    ambiguous_container:'IFC 构件存在冲突的空间容器',
    limit_exceeded:'IFC 模型超出解析上限',
    internal_error:'IFC 解析进程内部错误',
    serialization_error:'IFC 解析结果无法序列化'
  };
  return messages[code]??fallback;
}

/** Run the trusted parser in a bounded child process. It receives bytes on
 * stdin only: no request-controlled path, shell or temporary file is used. */
function runParser(python:string,input:Uint8Array):Promise<Buffer>{
  if(!existsSync(IFC_PARSER_PATH)){
    return Promise.reject(unavailable('IFC 导入不可用：解析脚本不存在'));
  }
  const timeout=configuredTimeout();
  return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(error?:Error,output?:Buffer)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(error)reject(error);else resolve(output??Buffer.alloc(0));
    };
    const child=spawn(python,[IFC_PARSER_PATH],{
      shell:false,
      // A separate process group lets the timeout kill the interpreter and
      // any child workers it started, instead of only the wrapper process.
      detached:process.platform!=='win32',
      cwd:dirname(IFC_PARSER_PATH),
      env:{
        PATH:process.env.PATH??'',
        PYTHONIOENCODING:'utf-8',
        PYTHONDONTWRITEBYTECODE:'1',
        PYTHONNOUSERSITE:'1',
        LANG:'C.UTF-8'
      },
      stdio:['pipe','pipe','pipe']
    });
    const chunks:Buffer[]=[];
    let outputBytes=0;
    let stderrBytes=0;
    const stderr:Buffer[]=[];
    let failure:IfcImportError|undefined;
    const fail=(error:IfcImportError)=>{
      if(failure||settled)return;
      failure=error;
      try{
        if(process.platform!=='win32'&&child.pid)process.kill(-child.pid,'SIGKILL');
        else child.kill('SIGKILL');
      }catch{/* The process may already have exited. */}
      child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();
      child.unref();
      finish(error);
    };
    const timer=setTimeout(()=>fail(new IfcImportError('ifc_import_timeout',
      `IFC 解析超时（${Math.round(timeout/1000)} 秒）`,504)),timeout);
    child.stdout.on('data',(chunk:Buffer)=>{
      outputBytes+=chunk.length;
      if(outputBytes>MAX_OUTPUT_BYTES){
        fail(new IfcImportError('ifc_import_output_limit',
          `IFC 解析输出超过 ${MAX_OUTPUT_BYTES/1024/1024} MiB 上限`,502));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data',(chunk:Buffer)=>{
      if(stderrBytes>=MAX_STDERR_BYTES)return;
      stderrBytes+=chunk.length;
      stderr.push(chunk.subarray(0,MAX_STDERR_BYTES));
    });
    child.on('error',()=>finish(unavailable('IFC 导入不可用：无法启动解析进程')));
    child.stdin.on('error',()=>{/* A parsing failure is reported through exit/stdout. */});
    child.on('close',(code)=>{
      if(failure){finish(failure);return;}
      if(stderr.length&&code!==0)console.error('IFC parser stderr:',Buffer.concat(stderr).toString('utf8').slice(0,2_000));
      const output=Buffer.concat(chunks);
      if(!output.length)finish(invalidResult('IFC 解析进程没有返回结果'));
      else finish(undefined,output);
    });
    child.stdin.end(Buffer.from(input));
  });
}

function invalid(message:string):never{
  throw invalidResult(message);
}
function sameBounds(a:Vec3,b:Vec3,label:string){
  if(a.some((value,index)=>Math.abs(value-b[index])>1e-6))
    invalid(`IFC 解析结果的 ${label} 包围盒与顶点数据不一致`);
}

/** Structural and numeric checks that the parser protocol itself promises but
 * the server must not trust blindly across a process boundary. */
function validateParsed(payload:ParsedPayload):void{
  const nodeIds=new Set<string>();
  for(const node of payload.spatial.nodes){
    if(nodeIds.has(node.globalId))invalid('IFC 解析结果包含重复的空间 GlobalId');
    nodeIds.add(node.globalId);
  }
  if(payload.spatial.nodes.length!==payload.counts.spatialNodes)
    invalid('IFC 解析结果的空间节点计数不一致');
  const root=payload.spatial.nodes.find(node=>node.globalId===payload.spatial.rootGlobalId);
  if(!root||root.parentGlobalId!==null)invalid('IFC 解析结果缺少唯一空间根节点');
  for(const node of payload.spatial.nodes){
    if(node.globalId===payload.spatial.rootGlobalId)continue;
    if(!node.parentGlobalId||!nodeIds.has(node.parentGlobalId))
      invalid('IFC 解析结果的空间节点父级无效');
    for(const child of node.children)if(!nodeIds.has(child))
      invalid('IFC 解析结果引用了不存在的空间子节点');
  }

  const elementIds=new Set<string>();
  let vertices=0,triangles=0,propertySets=0,properties=0;
  for(const element of payload.elements){
    if(elementIds.has(element.globalId))invalid('IFC 解析结果包含重复的构件 GlobalId');
    if(nodeIds.has(element.globalId))invalid('IFC 解析结果的构件与空间节点 GlobalId 冲突');
    elementIds.add(element.globalId);
    const tessellation=element.tessellation;
    if(tessellation.positions.length!==tessellation.vertices*3||
      tessellation.normals.length!==tessellation.vertices*3||
      tessellation.indices.length!==tessellation.triangles*3)
      invalid('IFC 解析结果的三角网格数组长度不一致');
    if(tessellation.vertices===0||tessellation.triangles===0)
      invalid('IFC 解析结果的构件没有有效三角面');
    if(tessellation.vertices>MAX_VERTICES||tessellation.triangles>MAX_TRIANGLES)
      invalid('IFC 解析结果的三角网格超过上限');
    for(const index of tessellation.indices)if(index>=tessellation.vertices)
      invalid('IFC 解析结果包含越界三角面索引');
    const min:[number,number,number]=[Infinity,Infinity,Infinity];
    const max:[number,number,number]=[-Infinity,-Infinity,-Infinity];
    for(let index=0;index<tessellation.positions.length;index+=3){
      for(let axis=0;axis<3;axis++){
        const value=tessellation.positions[index+axis];
        if(value<min[axis])min[axis]=value;
        if(value>max[axis])max[axis]=value;
      }
    }
    sameBounds(min,tessellation.bounds.min,'最小');
    sameBounds(max,tessellation.bounds.max,'最大');
    vertices+=tessellation.vertices;triangles+=tessellation.triangles;
    const sets=[...element.propertySets,...(element.typeObject?.propertySets??[])];
    propertySets+=sets.length;
    for(const set of sets)properties+=set.properties.length;
    if(element.containerGlobalId!==null&&!nodeIds.has(element.containerGlobalId))
      invalid('IFC 解析结果的构件容器不存在');
    for(const id of element.spatialPath)if(!nodeIds.has(id))
      invalid('IFC 解析结果的空间路径引用了不存在的节点');
  }
  if(payload.counts.elements!==payload.elements.length||
    payload.counts.vertices!==vertices||payload.counts.triangles!==triangles||
    payload.counts.propertySets!==propertySets)
    invalid('IFC 解析结果的汇总计数与构件数据不一致');
  if(vertices>MAX_VERTICES||triangles>MAX_TRIANGLES||propertySets>MAX_PROPERTY_SETS||
    properties>MAX_PROPERTIES)invalid('IFC 解析结果超过允许的模型上限');
}

function semanticElements(payload:ParsedPayload):IfcReferenceElement[]{
  return payload.elements.map(element=>({
    globalId:element.globalId,ifcClass:element.ifcClass,
    name:element.name,description:element.description,
    objectType:element.objectType,predefinedType:element.predefinedType,tag:element.tag,
    containerGlobalId:element.containerGlobalId,spatialPath:element.spatialPath,
    propertySets:element.propertySets,quantities:element.quantities,
    typeObject:element.typeObject,
    vertices:element.tessellation.vertices,triangles:element.tessellation.triangles
  }));
}
function summaryBounds(payload:ParsedPayload):{min:Vec3;max:Vec3}|null{
  let min:Vec3|undefined,max:Vec3|undefined;
  for(const element of payload.elements){
    const bounds=element.tessellation.bounds;
    if(!min||!max){min=[...bounds.min] as Vec3;max=[...bounds.max] as Vec3;continue;}
    for(let axis=0;axis<3;axis++){
      if(bounds.min[axis]<min[axis])min[axis]=bounds.min[axis];
      if(bounds.max[axis]>max[axis])max[axis]=bounds.max[axis];
    }
  }
  return min&&max?{min,max}:null;
}

function decodeFailure(output:Buffer):ParsedFailure|undefined{
  let value:unknown;
  try{value=JSON.parse(output.toString('utf8'));}
  catch{invalid('IFC 解析进程返回了非 JSON 输出');}
  if(!value||typeof value!=='object'||(value as {format?:unknown}).format!=='modra-ifc-parser')
    invalid('IFC 解析进程返回了未知协议');
  if((value as {ok?:unknown}).ok!==false)return undefined;
  const parsed=parsedFailureSchema.safeParse(value);
  if(!parsed.success)invalid('IFC 解析失败响应格式无效');
  return parsed.data;
}

/** Parse exact source bytes. Never accepts a filesystem path. */
export async function parseIfcBytes(bytes:Uint8Array):Promise<ParsedIfcReference>{
  if(!bytes.length)throw new IfcImportError('empty_input','IFC 文件为空',400);
  if(bytes.length>IFC_IMPORT_MAX_BYTES)
    throw new IfcImportError('input_too_large',
      `IFC 文件超过 ${IFC_IMPORT_MAX_BYTES/1024/1024} MiB 上限`,413);
  const python=configuredPython();
  const output=await runParser(python,bytes);
  const failure=decodeFailure(output);
  if(failure){
    const code=failure.error.code;
    if(code==='ifcopenshell_unavailable'){
      throw new IfcImportError(code,failureMessage(code,failure.error.message),503,failure.error.details);
    }
    throw new IfcImportError(code,failureMessage(code,failure.error.message),
      statusForParserCode(code),failure.error.details);
  }
  let value:unknown;
  try{value=JSON.parse(output.toString('utf8'));}
  catch{invalid('IFC 解析进程返回了非 JSON 输出');}
  const parsed=parsedPayloadSchema.safeParse(value);
  if(!parsed.success){
    throw new IfcImportError('ifc_import_invalid_result',
      'IFC 解析结果未通过协议校验',502,{issues:parsed.error.issues.slice(0,8)});
  }
  validateParsed(parsed.data);
  const digest=createHash('sha256').update(bytes).digest('hex');
  const summary:Omit<IfcReferenceSummary,'id'|'fileName'|'importedAt'>={
    digest,byteLength:bytes.length,schema:parsed.data.source.schema,
    source:{
      ...(parsed.data.source.originatingSystem!==undefined?
        {originatingSystem:parsed.data.source.originatingSystem}:{}),
      ...(parsed.data.source.preprocessorVersion!==undefined?
        {preprocessorVersion:parsed.data.source.preprocessorVersion}:{}),
      ...(parsed.data.source.timeStamp!==undefined?{timeStamp:parsed.data.source.timeStamp}:{})
    },
    projectGlobalId:parsed.data.project.globalId,
    counts:{
      elements:parsed.data.counts.elements,
      spatialNodes:parsed.data.counts.spatialNodes,
      vertices:parsed.data.counts.vertices,
      triangles:parsed.data.counts.triangles,
      propertySets:parsed.data.counts.propertySets
    },
    bounds:summaryBounds(parsed.data)
  };
  const elements=semanticElements(parsed.data);
  return {
    summary,
    spatial:parsed.data.spatial,
    elements,
    document:JSON.stringify({
      format:'modra-ifc-reference',version:1,digest,byteLength:bytes.length,parsed:parsed.data
    }),
    metaDocument:JSON.stringify({
      format:'modra-ifc-reference-meta',version:1,digest,byteLength:bytes.length,
      spatial:parsed.data.spatial,elements
    })
  };
}

/** Validate and read the immutable semantic index. */
export function readIfcReferenceMeta(text:string,digest:string,byteLength:number){
  let value:unknown;
  try{value=JSON.parse(text);}
  catch{throw new IfcImportError('ifc_reference_corrupt','IFC 参考模型索引文件损坏',500);}
  const parsed=metaSchema.safeParse(value);
  if(!parsed.success||parsed.data.digest!==digest||parsed.data.byteLength!==byteLength)
    throw new IfcImportError('ifc_reference_corrupt','IFC 参考模型索引文件校验失败',500);
  return {spatial:parsed.data.spatial,elements:parsed.data.elements};
}

/** Validate the stored full payload and turn it into actual renderable meshes.
 * Parts are grouped by source color so the overlay never pretends to be an
 * editable native object. */
export function readIfcReferenceMesh(text:string,referenceId:string,digest:string,byteLength:number):MeshResult{
  let value:unknown;
  try{value=JSON.parse(text);}
  catch{throw new IfcImportError('ifc_reference_corrupt','IFC 参考模型网格文件损坏',500);}
  const parsed=envelopeSchema.safeParse(value);
  if(!parsed.success||parsed.data.digest!==digest||parsed.data.byteLength!==byteLength)
    throw new IfcImportError('ifc_reference_corrupt','IFC 参考模型网格文件校验失败',500);
  validateParsed(parsed.data.parsed);
  return meshForReference(parsed.data.parsed,referenceId);
}
function meshForReference(payload:ParsedPayload,referenceId:string):MeshResult{
  const groups=new Map<string,{positions:number[];normals:number[];indices:number[];triangles:number}>();
  // Keep the binary mesh decoder's 200-part limit: preserve per-color groups
  // when they fit, otherwise merge everything into one neutral overlay part.
  const colors=new Set(payload.elements.map(element=>element.tessellation.color));
  const groupFor=(color:string)=>{
    const key=colors.size<=200?color:'#b8c0cc';
    let group=groups.get(key);
    if(!group){group={positions:[],normals:[],indices:[],triangles:0};groups.set(key,group);}
    return group;
  };
  for(const element of payload.elements){
    const tessellation=element.tessellation;
    const group=groupFor(tessellation.color);
    const offset=group.positions.length/3;
    for(const value of tessellation.positions)group.positions.push(value);
    for(const value of tessellation.normals)group.normals.push(value);
    for(const index of tessellation.indices)group.indices.push(index+offset);
    group.triangles+=tessellation.triangles;
  }
  let bounds:{min:Vec3;max:Vec3}|null=null;
  const parts=[...groups.entries()].map(([color,group],index)=>{
    for(let offset=0;offset<group.positions.length;offset+=3){
      const x=group.positions[offset],y=group.positions[offset+1],z=group.positions[offset+2];
      if(!bounds)bounds={min:[x,y,z],max:[x,y,z]};
      else{
        if(x<bounds.min[0])bounds.min[0]=x;
        if(y<bounds.min[1])bounds.min[1]=y;
        if(z<bounds.min[2])bounds.min[2]=z;
        if(x>bounds.max[0])bounds.max[0]=x;
        if(y>bounds.max[1])bounds.max[1]=y;
        if(z>bounds.max[2])bounds.max[2]=z;
      }
    }
    return {
      id:`ifc:${referenceId}:${index}`,name:`IFC 参考 ${index+1}`,color,
      positions:group.positions,normals:group.normals,indices:group.indices
    };
  });
  return {parts,triangles:payload.counts.triangles,bounds};
}

/** Display-only basename. It is never used to build a filesystem path. */
export function safeIfcFileName(name:string|undefined,digest:string):string{
  const base=(name??'').split(/[\\/]/).pop()??'';
  const cleaned=base.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,120);
  if(!cleaned)return `ifc-${digest.slice(0,8)}.ifc`;
  return cleaned.toLowerCase().endsWith('.ifc')?cleaned:`${cleaned}.ifc`;
}
