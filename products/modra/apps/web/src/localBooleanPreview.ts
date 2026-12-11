import type {MeshResult,ModelCommand,ModelObject,Project} from '@modra/shared';
import wasmUrl from 'virtual:modra-preview-wasm';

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

// Only the dialog's new-tool intent on a single standalone solid is projected.
// Domain validation, feature state and the candidate project belong to the server.
export async function localBooleanPreview(project:Project,commands:ModelCommand[],signal:AbortSignal){
  const [add,feature]=commands;
  const [target]=project.objects;
  if(!wasmUrl||project.objects.length!==1||!target.visible||target.modifiers?.length||
    target.profileRef||target.pathRef||target.loftRefs?.length||project.brepShells?.length||
    commands.length!==2||add.op!=='add'||feature.op!=='add_boolean'||
    feature.targetId!==target.id||feature.toolId!==add.object.id||target.id===add.object.id)return;
  const objects:ModelObject[]=[{...target,modifiers:[
    {id:feature.featureId,toolId:feature.toolId,operation:feature.operation}
  ]},add.object];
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
