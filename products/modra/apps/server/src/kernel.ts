import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
import {existsSync,statSync} from 'node:fs';
import type {Project,ModelObject,MeshResult,BrepBoundarySample,BrepShellTopology} from '@modra/shared';
import {evaluateGeometry} from './geometry-dependencies.js';
import {GeometryUnavailableError} from './geometry-capability.js';

const binaryName=process.platform==='win32'?'modra-kernel.exe':'modra-kernel';
const binary=process.env.MODRA_KERNEL_BIN??resolve(process.cwd(),'../../crates/modra-kernel/target/release',binaryName);
const debugBinary=resolve(process.cwd(),'../../crates/modra-kernel/target/debug',binaryName);

/** Development builds may replace the binary without restarting the API.
 * Cache keys must therefore include the compiled kernel generation.
 */
export function kernelSignature():string{
  const executable=existsSync(binary)?binary:debugBinary;
  if(!existsSync(executable))throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const stats=statSync(executable);
  return `${executable}:${stats.size}:${stats.mtimeMs}`;
}

function executeGeometry(objects:ModelObject[],mode:'mesh'|'glb'|'obj'|'stl'='mesh',
  selected?:{objectId:string;component:string;floor?:number}):Buffer {
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command)) throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const execution=spawnSync(command,[mode,...(selected?[selected.objectId,selected.component,
    ...(selected.floor===undefined?[]:[String(selected.floor)])]:[])],{
    input:JSON.stringify({objects}),
    maxBuffer:64*1024*1024,timeout:15000
  });
  if(execution.error) throw new Error('几何内核执行失败: '+execution.error.message);
  if(execution.status!==0) throw new Error('几何内核错误: '+execution.stderr.toString().trim());
  return execution.stdout;
}
export function runKernel(project:Project,mode:'mesh'|'glb'|'obj'|'stl'='mesh',
  selected?:{objectId:string;component:string;floor?:number}):Buffer {
  return executeGeometry(evaluateGeometry(project),mode,selected);
}

export function meshFor(project:Project):MeshResult{
  return JSON.parse(runKernel(project).toString('utf8')) as MeshResult;
}

/** Used only after source features have been resolved by evaluateDocument.
 * Cache misses now send their isolated evaluated geometry directly to Rust,
 * rather than rebuilding a fake partial Project and resolving it twice.
 */
export function meshForEvaluated(objects:ModelObject[]):MeshResult{
  return JSON.parse(executeGeometry(objects).toString('utf8')) as MeshResult;
}

/** Evaluate the persisted f64 rational curve/surface at raw knot-space
 * parameters. The return is in the owner's *local coordinate system*;
 * unlike tessellation no f32 vertex quantization is performed here.
 */
export function evaluateNurbs(project:Project,objectId:string,u:number,v?:number):{
  objectId:string;localPoint:[number,number,number];u:number;v?:number
}{
  if(!Number.isFinite(u)||(v!==undefined&&!Number.isFinite(v)))
    throw new Error('NURBS 参数必须为有限数');
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command))throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const execution=spawnSync(command,['nurbs-evaluate',objectId,String(u),
    ...(v===undefined?[]:[String(v)])],{
    input:JSON.stringify({objects:evaluateGeometry(project)}),
    maxBuffer:1024*1024,timeout:15000
  });
  if(execution.error)throw new Error('NURBS 求值失败: '+execution.error.message);
  if(execution.status!==0)throw new Error('NURBS 求值错误: '+execution.stderr.toString().trim());
  return JSON.parse(execution.stdout.toString()) as ReturnType<typeof evaluateNurbs>;
}

/** Boundary samples are evaluated by the Rust f64 rational surface kernel
 * and transformed into world coordinates in one process. No mesh vertex
 * welding or hidden topology mutation is performed.
 */
export function sampleBrepBoundaries(project:Project,objectIds:string[],tolerance:number):{
  samples:BrepBoundarySample[];sourceEdgeCount:number;virtualCuts:number
}{
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command))throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const execution=spawnSync(command,['brep-boundaries','--tolerance',String(tolerance),...objectIds],{
    input:JSON.stringify({objects:evaluateGeometry(project)}),
    maxBuffer:16*1024*1024,timeout:15000
  });
  if(execution.error)throw new Error('B-rep 边界求值失败: '+execution.error.message);
  if(execution.status!==0)throw new Error('B-rep 边界求值错误: '+execution.stderr.toString().trim());
  return JSON.parse(execution.stdout.toString()) as ReturnType<typeof sampleBrepBoundaries>;
}

/** Mesh generation uses persistent source surfaces and derived sewn halfedge
 * constraints, not f32 meshes. All shared seam vertices are generated in one
 * Rust invocation and emitted with identical world coordinates on each face.
 * The kernel explicitly refuses unsupported complex UV trim domains.
 */
export function conformalBrepShellMesh(project:Project,topology:BrepShellTopology,
  tolerance:number):{
  mesh:MeshResult;sharedBoundarySegments:number;
  maxBoundaryChordErrorMm:number;boundaryDivisions:number;
  maxInteriorErrorMm:number;interiorRefinementRounds:number
}{
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command))throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const execution=spawnSync(command,['brep-conformal-mesh'],{
    input:JSON.stringify({objects:evaluateGeometry(project),topology,tolerance}),
    maxBuffer:64*1024*1024,timeout:15000
  });
  if(execution.error)throw new Error('B-rep 共享边参数网格生成失败：'+execution.error.message);
  if(execution.status!==0)throw new Error('B-rep 共享边参数网格生成失败：'+
    execution.stderr.toString().trim());
  return JSON.parse(execution.stdout.toString()) as ReturnType<typeof conformalBrepShellMesh>;
}

/** Serialize an already evaluated/cached mesh without running the CAD engine
 * again. Geometry and export share the same Rust writer and node metadata.
 */
export function exportMesh(mesh:MeshResult,format:'glb'|'obj'|'stl',
  selected?:{objectId:string;component:string;floor?:number}):Buffer{
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command))throw new Error('未找到 Rust 几何内核，请先运行 npm run build:kernel');
  const execution=spawnSync(command,['pack-'+format,...(selected?[
    selected.objectId,selected.component,...(selected.floor===undefined?[]:[String(selected.floor)])
  ]:[])],{input:JSON.stringify(mesh),maxBuffer:64*1024*1024,timeout:15000});
  if(execution.error)throw new Error('几何导出失败: '+execution.error.message);
  if(execution.status!==0)throw new Error('几何导出错误: '+execution.stderr.toString().trim());
  return execution.stdout;
}

export function runMeshOutput(mesh:MeshResult,operation:
  | ['pack-render-v1',number] | ['pack-svg-v1','top'|'front'|'right']
  | ['pack-3mf-v1'] | ['pack-clearance-v1',number]):Buffer{
  const command=existsSync(binary)?binary:debugBinary;
  if(!existsSync(command))throw new GeometryUnavailableError('未找到支持网格产物的 Rust 几何内核');
  const input=JSON.stringify(mesh);
  if(Buffer.byteLength(input)>32*1024*1024)throw new Error('网格产物输入超过 32 MiB');
  const execution=spawnSync(command,operation.map(String),{
    input,maxBuffer:64*1024*1024,timeout:15000,killSignal:'SIGKILL'
  });
  if(execution.error)throw new Error('网格产物生成失败：'+execution.error.message);
  if(execution.status!==0)throw new Error('网格产物生成失败：'+execution.stderr.toString('utf8').trim().slice(0,1000));
  const signature={
    'pack-render-v1':Buffer.from('89504e470d0a1a0a','hex'),
    'pack-svg-v1':Buffer.from('<svg '),
    'pack-3mf-v1':Buffer.from('504b0304','hex'),
    'pack-clearance-v1':Buffer.from('{')
  }[operation[0]];
  if(!execution.stdout.subarray(0,signature.length).equals(signature))
    throw new Error('网格产物生成失败：Rust 几何内核响应格式不匹配');
  return execution.stdout;
}
