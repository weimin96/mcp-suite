import type {MeshResult,ModelCommand,Project} from '@modra/shared';
import wasmUrl from 'virtual:modra-preview-wasm';
import {planBooleanPreview} from './booleanPreviewPlan';

type WorkerReply={id:number;ready?:boolean;response?:{version:number;mesh?:MeshResult;error?:unknown};error?:unknown};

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

export function warmLocalBooleanPreview(){
  void loadModule()?.catch(()=>{});
}

// The planner projects the full scene and rejects anything the portable
// kernel cannot evaluate. Domain validation, feature state and the candidate
// project belong to the server.
export async function localBooleanPreview(project:Project,commands:ModelCommand[],signal:AbortSignal){
  if(!wasmUrl)return;
  const objects=planBooleanPreview(project,commands);
  if(!objects||signal.aborted)return;
  const module=await loadModule();
  if(!module||signal.aborted)return;
  const worker=new Worker(new URL('../../../scripts/modra-wasm-worker.mjs',import.meta.url),{type:'module'});
  return new Promise<MeshResult|undefined>(resolve=>{
    const finish=(mesh?:MeshResult)=>{
      signal.removeEventListener('abort',cancel);
      worker.terminate();
      resolve(mesh);
    };
    const cancel=()=>finish();
    signal.addEventListener('abort',cancel,{once:true});
    worker.onerror=cancel;
    worker.onmessageerror=cancel;
    worker.onmessage=({data}:MessageEvent<WorkerReply>)=>{
      if(data?.id===1&&data.ready===true&&!data.error){
        try{worker.postMessage({id:2,type:'evaluate',request:{version:1,scene:{objects}}});}
        catch{finish();}
      }else{
        const response=data?.response;
        finish(data?.id===2&&!data.error&&response?.version===1&&!response.error&&
          Array.isArray(response.mesh?.parts)?response.mesh:undefined);
      }
    };
    try{worker.postMessage({id:1,type:'init',module});}
    catch{finish();}
  });
}
