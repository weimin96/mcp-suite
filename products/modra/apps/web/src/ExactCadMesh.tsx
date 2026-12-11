import {Suspense,lazy,useEffect,useMemo,useState} from 'react';
import {Box,X} from 'lucide-react';
import {decodeMeshBinary,type MeshResult,type ModelObject} from '@modra/shared';

const Viewport=lazy(async()=>({default:(await import('./Viewport')).Viewport}));

type ViewerState=
  |{status:'loading'}
  |{status:'ready';mesh:MeshResult}
  |{status:'error';message:string};

/** Small, isolated exact tessellation viewer. It creates its own Viewport and
 * never merges the exact mesh into the ordinary project scene. */
export function ExactCadMesh({projectId,revision,outputId,onClose}:{
  projectId:string;revision:number;outputId:string;onClose:()=>void;
}){
  const [state,setState]=useState<ViewerState>({status:'loading'});
  const ownerId=outputId;
  const objects=useMemo<ModelObject[]>(()=>[{
    id:ownerId,name:outputId,kind:'box',
    params:{width:1,depth:1,height:1,radius:1,topRadius:1,innerRadius:0,segments:4},
    position:[0,0,0],rotation:[0,0,0],scale:[1,1,1],
    color:'#7fc8ff',visible:true
  }],[ownerId,outputId]);

  useEffect(()=>{
    const controller=new AbortController();
    setState({status:'loading'});
    const query=new URLSearchParams({revision:String(revision),outputId});
    void (async()=>{
      try{
        const response=await fetch(
          `/api/projects/${projectId}/exact-cad/mesh.bin?${query}`,
          {signal:controller.signal,cache:'no-store'});
        if(!response.ok){
          const body=await response.json().catch(()=>({error:response.statusText}));
          throw new Error(typeof body.error==='string'?body.error:'精确三角化读取失败');
        }
        const mesh=decodeMeshBinary(await response.arrayBuffer());
        if(!controller.signal.aborted)setState({status:'ready',mesh});
      }catch(error){
        if(controller.signal.aborted)return;
        setState({status:'error',
          message:(error as Error).message||'精确三角化读取失败'});
      }
    })();
    return()=>controller.abort();
  },[projectId,revision,outputId]);

  return <section className="exact-cad-mesh">
    <div className="exact-cad-mesh-header">
      <Box size={14}/>
      <strong>精确三角化</strong>
      <span title={outputId}>{outputId}</span>
      <button type="button" className="icon-button" title="关闭精确三角化"
        aria-label="关闭精确三角化" onClick={onClose}><X size={14}/></button>
    </div>
    {state.status==='ready'
      ?<div className="exact-cad-mesh-canvas">
        <Suspense fallback={<div className="exact-cad-mesh-state" role="status">正在加载查看器…</div>}>
          <Viewport mesh={state.mesh} ghostMesh={null} objects={objects}
            selectedId={null} selectedComponent={null} selectedFloor={null}
            mode={null} projectId={`${projectId}:exact:${outputId}`}
            fitToken={revision} onSelect={()=>{}} onTransform={()=>{}}/>
        </Suspense>
      </div>
      :<div className="exact-cad-mesh-state"
        role={state.status==='error'?'alert':'status'}>
        {state.status==='error'?state.message:'正在三角化…'}
      </div>}
  </section>;
}
