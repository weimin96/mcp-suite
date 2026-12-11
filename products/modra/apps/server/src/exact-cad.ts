/** Integration between the bounded exact CAD document and the project
 * revision authority. This module owns no mutable store: callers pass a
 * document in, replay it through the existing `@modra/cad-features` compiler
 * and real OCCT CLI, then commit the returned immutable metadata with their
 * existing revision mechanism.
 */
import {existsSync,lstatSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {
  CadError,MAX_MESH_LINEAR_DEFLECTION_MM,applyParameterPatch,createCadSnapshot,
  createCliInvoker,parseCadDocument,replayDocument,replaySnapshot,tessellateDocument,
  type CadCliInvoker,type CadDocument,type CadParameterPatch
} from '@modra/cad-features';
import {
  exactCadStepPath,type ExactCadDocumentView,type ExactCadOutputMetadata,
  type ExactCadSnapshot,type ExactCadView,type MeshPart,type MeshResult
} from '@modra/shared';
import {cadExecutable} from './cad-kernel.js';
import {GeometryUnavailableError} from './geometry-capability.js';

export class ExactCadError extends Error{
  readonly code:string;
  readonly status:number;
  readonly details?:Readonly<Record<string,unknown>>;
  constructor(code:string,message:string,status=400,details?:Readonly<Record<string,unknown>>){
    super(message);
    this.name='ExactCadError';
    this.code=code;
    this.status=status;
    this.details=details;
  }
}

const nonNegative=z.number().finite().nonnegative();
const vec3=z.tuple([z.number().finite(),z.number().finite(),z.number().finite()]);
const outputSchema=z.strictObject({
  outputId:z.string().min(1).max(128),
  featureId:z.string().min(1).max(128),
  kind:z.string().min(1).max(80),
  volumeMm3:nonNegative,
  areaMm2:nonNegative,
  centerOfMassMm:vec3,
  bounds:z.strictObject({min:vec3,max:vec3}),
  topology:z.strictObject({
    faces:z.number().int().nonnegative(),
    edges:z.number().int().nonnegative(),
    vertices:z.number().int().nonnegative()
  })
});
const snapshotSchema=z.strictObject({
  schemaVersion:z.literal(1),
  document:z.unknown(),
  outputs:z.array(outputSchema).min(1).max(12),
  replay:z.strictObject({
    probeCommands:z.number().int().nonnegative(),
    buildCommands:z.number().int().positive(),
    validatedAt:z.string().refine(value=>Number.isFinite(Date.parse(value)),
      'validatedAt must be an ISO timestamp')
  })
});

function cadFailure(error:unknown):never{
  if(error instanceof GeometryUnavailableError)throw error;
  if(error instanceof CadError){
    if(error.code==='executor_unavailable'||error.code==='timeout'||error.code==='process_failure')
      throw new GeometryUnavailableError(`精确 CAD 执行不可用（${error.code}）：${error.message}`);
    if(error.code==='revision_conflict')
      throw new ExactCadError(error.code,error.message,409,error.details);
    if(error.code==='feature_not_found')
      throw new ExactCadError(error.code,error.message,404,error.details);
    throw new ExactCadError(error.code,error.message,400,error.details);
  }
  throw error;
}

function invoker():CadCliInvoker{
  const binaryPath=cadExecutable();
  if(!existsSync(binaryPath))
    throw new GeometryUnavailableError(`精确 CAD 不可用：未找到 OCCT CLI（${binaryPath}）`);
  try{
    return createCliInvoker({binaryPath,timeoutMs:120_000});
  }catch(error){
    return cadFailure(error);
  }
}

/** Validate and replay one document without assigning a project revision.
 * The caller must re-read the authoritative head after this promise resolves
 * before it writes anything.
 */
export async function replayExactCadDocument(document:unknown):Promise<ExactCadSnapshot>{
  let parsed:CadDocument;
  try{
    parsed=parseCadDocument(document);
  }catch(error){
    return cadFailure(error);
  }
  let result;
  try{
    result=await replayDocument(invoker(),parsed);
  }catch(error){
    return cadFailure(error);
  }
  const outputs:ExactCadOutputMetadata[]=result.outputs.map(output=>({
    outputId:output.outputId,
    featureId:output.featureId,
    kind:output.inspection.kind,
    volumeMm3:output.inspection.volume,
    areaMm2:output.inspection.area,
    centerOfMassMm:[...output.inspection.center_of_mass],
    bounds:{min:[...output.inspection.bounds.min],max:[...output.inspection.bounds.max]},
    topology:output.inspection.topology
  }));
  return {
    schemaVersion:1,document:parsed,outputs,
    replay:{
      probeCommands:result.commandCounts.probe,
      buildCommands:result.commandCounts.build,
      validatedAt:new Date().toISOString()
    }
  };
}

/** Apply a typed parameter patch, then run the same complete document
 * validation as a full replacement. IDs and feature kinds are not patchable. */
export function patchExactCadDocument(document:CadDocument,patch:CadParameterPatch):CadDocument{
  try{
    return applyParameterPatch(document,patch);
  }catch(error){
    return cadFailure(error);
  }
}

/** Validate a value read from a committed snapshot before exposing or
 * replaying it. Unknown envelope versions fail closed instead of being treated
 * as an older document with missing semantics. */
export function parseExactCadSnapshot(value:unknown):ExactCadSnapshot{
  const parsed=snapshotSchema.safeParse(value);
  if(!parsed.success)
    throw new ExactCadError('exact_cad_invalid_snapshot',
      '已保存的精确 CAD 元数据无效',500,{issues:parsed.error.issues.slice(0,8)});
  let document:CadDocument;
  try{
    document=parseCadDocument(parsed.data.document);
  }catch(error){
    if(error instanceof CadError)
      throw new ExactCadError('exact_cad_invalid_snapshot',
        `已保存的精确 CAD 文档无效：${error.message}`,500,error.details);
    throw error;
  }
  if(document.outputs.length!==parsed.data.outputs.length)
    throw new ExactCadError('exact_cad_invalid_snapshot',
      '输出测量数量与精确 CAD 文档不一致',500);
  const expected=new Map(document.outputs.map(output=>[output.id,output.featureId]));
  const measured=new Set<string>();
  for(const output of parsed.data.outputs){
    const featureId=expected.get(output.outputId);
    if(featureId===undefined||featureId!==output.featureId||measured.has(output.outputId))
      throw new ExactCadError('exact_cad_invalid_snapshot',
        `输出测量与精确 CAD 文档不一致：${output.outputId}`,500);
    measured.add(output.outputId);
  }
  if(measured.size!==expected.size)
    throw new ExactCadError('exact_cad_invalid_snapshot',
      '精确 CAD 文档输出没有完整的真实测量',500);
  return {...parsed.data,document};
}

export function exactCadView(projectId:string,revision:number,source:'v1'|'v2',
  snapshot:ExactCadSnapshot|null):ExactCadView{
  if(!snapshot)return {projectId,revision,source,exactCad:null};
  const stored=parseExactCadSnapshot(snapshot);
  const exactCad:ExactCadDocumentView={
    schemaVersion:1,document:stored.document,replay:stored.replay,
    outputs:stored.outputs.map(output=>({
      ...output,exact:true,
      stepDownloadPath:exactCadStepPath(projectId,revision,output.outputId),
      mesh:null
    })),
    // The ordinary project mesh is a separate representation and must not be
    // presented as the exact shape. The explicit exact tessellation is served
    // by the separate bounded mesh endpoint instead of this metadata view.
    mesh:null
  };
  return {projectId,revision,source,exactCad};
}

export interface ExactCadStepResult{
  buffer:Buffer;
  revision:number;
  outputId:string;
  featureId:string;
}

/** Regenerate one committed output as STEP. The only path accepted by the
 * kernel is a server-owned absolute temporary file; the caller never supplies
 * a filesystem path. The scratch directory is always removed. */
export async function replayExactCadStep(projectId:string,revision:number,
  outputId:string,snapshot:ExactCadSnapshot):Promise<ExactCadStepResult>{
  const stored=parseExactCadSnapshot(snapshot);
  const output=stored.document.outputs.find(candidate=>candidate.id===outputId);
  if(!output)
    throw new ExactCadError('exact_cad_output_not_found',
      `精确 CAD 输出不存在：${outputId}`,404,{projectId,revision,outputId});
  const directory=mkdtempSync(join(tmpdir(),'modra-exact-step-'));
  try{
    const path=join(directory,'output.step');
    let result;
    try{
      const cadSnapshot=createCadSnapshot(stored.document,String(revision));
      result=await replaySnapshot(invoker(),cadSnapshot,{
        expectedRevision:String(revision),stepOutput:outputId,stepOutPath:path
      });
    }catch(error){
      return cadFailure(error);
    }
    if(!result.step||result.step.outputId!==outputId||result.step.featureId!==output.featureId)
      throw new ExactCadError('exact_cad_step_mismatch',
        'STEP 结果与要求的精确 CAD 输出不一致',500,{outputId});
    const file=lstatSync(path);
    if(!file.isFile()||file.size!==result.step.byteLength)
      throw new ExactCadError('exact_cad_step_mismatch',
        'STEP 文件大小与内核响应不一致',500,{outputId});
    const buffer=readFileSync(path);
    if(buffer.subarray(0,13).toString('ascii')!=='ISO-10303-21;')
      throw new ExactCadError('exact_cad_step_mismatch',
        '内核返回的文件不是 STEP',500,{outputId});
    return {buffer,revision,outputId,featureId:output.featureId};
  }finally{
    rmSync(directory,{recursive:true,force:true});
  }
}

export interface ExactCadMeshResult{
  projectId:string;
  revision:number;
  outputId:string;
  featureId:string;
  mesh:MeshResult;
}

const EXACT_MESH_MIN_DEFLECTION_MM=0.2;
const EXACT_MESH_BOUNDING_DIVISIONS=1024;
const EXACT_MESH_ANGULAR_DEFLECTION_RADIANS=0.35;

/** Re-validate the committed revision with a real replay, then tessellate only
 * the selected output in an independent kernel process. The result is a real
 * OCCT triangle mesh converted from CAD Z-up to Modra Y-up; it never reuses the
 * ordinary project mesh. */
export async function replayExactCadMesh(projectId:string,revision:number,
  outputId:string,snapshot:ExactCadSnapshot):Promise<ExactCadMeshResult>{
  const stored=parseExactCadSnapshot(snapshot);
  const output=stored.document.outputs.find(candidate=>candidate.id===outputId);
  if(!output)
    throw new ExactCadError('exact_cad_output_not_found',
      `精确 CAD 输出不存在：${outputId}`,404,{projectId,revision,outputId});
  const cadInvoker=invoker();
  const validation=await replaySnapshot(cadInvoker,
    createCadSnapshot(stored.document,String(revision)),
    {expectedRevision:String(revision)}).catch(cadFailure);
  const measured=validation.outputs.find(candidate=>candidate.outputId===outputId);
  if(!measured)
    throw new ExactCadError('exact_cad_mesh_mismatch',
      '精确 CAD 回放没有返回要求的输出',500,{projectId,revision,outputId});
  const bounds=measured.inspection.bounds;
  const extent=Math.max(
    bounds.max[0]-bounds.min[0],
    bounds.max[1]-bounds.min[1],
    bounds.max[2]-bounds.min[2]
  );
  const linearDeflection=Math.min(MAX_MESH_LINEAR_DEFLECTION_MM,
    Math.max(EXACT_MESH_MIN_DEFLECTION_MM,extent/EXACT_MESH_BOUNDING_DIVISIONS));
  const tessellation=await tessellateDocument(cadInvoker,stored.document,{
    outputId,linearDeflection,
    angularDeflection:EXACT_MESH_ANGULAR_DEFLECTION_RADIANS
  }).catch(cadFailure);
  if(tessellation.outputId!==outputId||
    tessellation.featureId!==output.featureId)
    throw new ExactCadError('exact_cad_mesh_mismatch',
      '三角化结果与要求的精确 CAD 输出不一致',500,{outputId});
  return {projectId,revision,outputId,featureId:output.featureId,
    mesh:toMeshResult(outputId,tessellation.positions,tessellation.normals,
      tessellation.indices)};
}

type CadVector=readonly [number,number,number];

function toMeshResult(outputId:string,positions:readonly CadVector[],
  normals:readonly CadVector[],indices:readonly number[]):MeshResult{
  const vertexCount=positions.length;
  const modraPositions=new Float32Array(vertexCount*3);
  const modraNormals=new Float32Array(vertexCount*3);
  const min:[number,number,number]=[Infinity,Infinity,Infinity];
  const max:[number,number,number]=[-Infinity,-Infinity,-Infinity];
  for(let index=0;index<vertexCount;index++){
    const position=positions[index]!;
    const normal=normals[index]!;
    // CAD kernel coordinates are Z-up millimeters; Modra world is Y-up.
    const value:[number,number,number]=[position[0],position[2],-position[1]];
    modraPositions[index*3]=value[0];
    modraPositions[index*3+1]=value[1];
    modraPositions[index*3+2]=value[2];
    modraNormals[index*3]=normal[0];
    modraNormals[index*3+1]=normal[2];
    modraNormals[index*3+2]=-normal[1];
    for(let axis=0;axis<3;axis++){
      if(value[axis]<min[axis])min[axis]=value[axis];
      if(value[axis]>max[axis])max[axis]=value[axis];
    }
  }
  const part:MeshPart={
    id:outputId,name:outputId,ownerId:outputId,color:'#7fc8ff',
    positions:modraPositions,normals:modraNormals,
    indices:Uint32Array.from(indices)
  };
  return {parts:[part],triangles:indices.length/3,bounds:{min,max}};
}
