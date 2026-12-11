import type {MeshResult} from '@modra/shared';
import wasmUrl from 'virtual:modra-preview-wasm';
import type {NativeV2PreviewPlan} from './nativeV2PreviewPlan';

type WorkerReply={id:number;ready?:boolean;
  response?:{version:number;mesh?:MeshResult;error?:unknown};error?:unknown};

const previewTimeoutMs=15_000;
let compiled:Promise<WebAssembly.Module>|undefined;

function loadModule(){
  if(!compiled&&wasmUrl){
    compiled=fetch(wasmUrl).then(async response=>{
      if(!response.ok)throw new Error('WASM asset unavailable');
      return WebAssembly.compile(await response.arrayBuffer());
    }).catch(error=>{compiled=undefined;throw error;});
  }
  return compiled;
}

/** Starts fetching and compiling the optional preview kernel. A missing Web
 * build artifact is a supported state: no preview is shown. */
export function warmNativeV2Preview(){
  void loadModule()?.catch(()=>{});
}

function validMesh(mesh:MeshResult,plan:NativeV2PreviewPlan){
  if(!mesh||!Array.isArray(mesh.parts)||!Number.isInteger(mesh.triangles)||
    mesh.triangles<0)return false;
  if(mesh.bounds!==null&&(typeof mesh.bounds!=='object'||!mesh.bounds||
    !Array.isArray(mesh.bounds.min)||!Array.isArray(mesh.bounds.max)||
    mesh.bounds.min.length!==3||mesh.bounds.max.length!==3||
    [...mesh.bounds.min,...mesh.bounds.max].some(value=>!Number.isFinite(value))))
    return false;
  const requested=new Set(plan.request.scene.objects.map(object=>object.id));
  const tools=new Set(plan.request.scene.objects.flatMap(object=>
    object.modifiers?.map(modifier=>modifier.toolId)??[]));
  const visible=new Set(plan.request.scene.objects
    .filter(object=>object.visible&&!tools.has(object.id))
    .map(object=>object.id));
  const parts=new Set<string>();
  for(const part of mesh.parts){
    if(!part||typeof part.id!=='string'||!requested.has(part.id)||
      !visible.has(part.id)||parts.has(part.id)||typeof part.color!=='string'||
      !Array.isArray(part.positions)||!Array.isArray(part.normals)||
      !Array.isArray(part.indices)||part.positions.length%3!==0||
      part.normals.length!==part.positions.length||part.indices.length%3!==0)return false;
    if(part.positions.some(value=>!Number.isFinite(value))||
      part.normals.some(value=>!Number.isFinite(value)))return false;
    const vertexCount=part.positions.length/3;
    if(part.indices.some(index=>!Number.isInteger(index)||index<0||index>=vertexCount))
      return false;
    parts.add(part.id);
  }
  const triangles=mesh.parts.reduce((total,part)=>total+part.indices.length/3,0);
  return triangles===mesh.triangles;
}

/**
 * Evaluates the planned temporary mesh in the existing Rust WASM worker.
 * The promise resolves to undefined for unavailable artifacts, aborts, worker
 * failures, malformed responses and transport timeouts. Preview text is never
 * shown without a validated mesh from the actual WASM kernel.
 */
export async function nativeV2Preview(plan:NativeV2PreviewPlan,signal:AbortSignal){
  if(!wasmUrl||signal.aborted)return;
  const module=await loadModule();
  if(!module||signal.aborted)return;
  const worker=new Worker(new URL('../../../scripts/modra-wasm-worker.mjs',import.meta.url),{type:'module'});
  return new Promise<MeshResult|undefined>(resolve=>{
    let settled=false;
    let timeout:ReturnType<typeof setTimeout>|undefined;
    const finish=(mesh?:MeshResult)=>{
      if(settled)return;
      settled=true;
      if(timeout!==undefined)clearTimeout(timeout);
      signal.removeEventListener('abort',cancel);
      worker.terminate();
      resolve(mesh);
    };
    const cancel=()=>finish();
    signal.addEventListener('abort',cancel,{once:true});
    timeout=setTimeout(cancel,previewTimeoutMs);
    worker.onerror=cancel;
    worker.onmessageerror=cancel;
    worker.onmessage=({data}:MessageEvent<WorkerReply>)=>{
      if(data?.id===1&&data.ready===true&&!data.error){
        try{worker.postMessage({id:2,type:'evaluate',request:plan.request});}
        catch{finish();}
      }else if(data?.id===2){
        const response=data.response;
        finish(!data.error&&response?.version===1&&!response.error&&
          response.mesh&&validMesh(response.mesh,plan)?response.mesh:undefined);
      }else if(data?.error||data?.id===1){
        finish();
      }
    };
    try{worker.postMessage({id:1,type:'init',module});}
    catch{finish();}
  });
}
