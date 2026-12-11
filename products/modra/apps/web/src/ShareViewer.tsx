import {useEffect,useState} from 'react';
import {Box,Eye} from 'lucide-react';
import {decodeMeshBinary,type MeshResult,type Project} from '@modra/shared';
import {ModelPreview} from './ModelPreview';

type SnapshotResponse={
  product:'modra';
  work:{workId:string;title:string;revision:number};
  revision:number;
  format:'v1'|'v2';
  project:Project;
  capabilities:string[];
  snapshotRef:string;
  snapshotDigest:string;
};
type ShareState={status:'loading'}|{status:'ready';snapshot:SnapshotResponse;mesh:MeshResult}|{status:'error';message:string};

async function jsonError(response:Response){
  const body=await response.json().catch(()=>null) as {error?:string}|null;
  return body?.error??'分享链接不可用';
}

export function ShareViewer(){
  const [state,setState]=useState<ShareState>({status:'loading'});
  useEffect(()=>{
    const reload=()=>window.location.reload();
    window.addEventListener('hashchange',reload);
    return()=>window.removeEventListener('hashchange',reload);
  },[]);
  useEffect(()=>{
    let active=true;
    const token=window.location.hash.replace(/^#/,'');
    if(!token){
      setState({status:'error',message:'分享链接缺少访问令牌'});
      return;
    }
    void (async()=>{
      const session=await fetch('/api/share/session',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({token}),cache:'no-store'
      });
      if(!session.ok)throw new Error(await jsonError(session));
      const [snapshotResponse,meshResponse]=await Promise.all([
        fetch('/api/share/snapshot',{cache:'no-store'}),
        fetch('/api/share/mesh.bin',{cache:'no-store'})
      ]);
      if(!snapshotResponse.ok)throw new Error(await jsonError(snapshotResponse));
      if(!meshResponse.ok)throw new Error(await jsonError(meshResponse));
      const snapshot=await snapshotResponse.json() as SnapshotResponse;
      const mesh=decodeMeshBinary(await meshResponse.arrayBuffer());
      if(!active)return;
      document.title=`${snapshot.work.title} v${snapshot.revision} · Modra 分享`;
      setState({status:'ready',snapshot,mesh});
    })().catch(error=>{
      if(active)setState({status:'error',message:(error as Error).message});
    });
    return()=>{active=false;};
  },[]);
  if(state.status==='loading')return <div className="share-shell share-centered" role="status">正在打开分享…</div>;
  if(state.status==='error')return <div className="share-shell share-centered">
    <div className="share-error" role="alert">
      <strong>无法打开分享</strong>
      <span>{state.message}</span>
    </div>
  </div>;
  const {snapshot,mesh}=state;
  return <div className="share-shell">
    <header className="share-header">
      <div className="brand"><div className="brand-symbol"><Box size={18}/></div><span>Modra</span></div>
      <div className="share-title" title={snapshot.work.title}>{snapshot.work.title}</div>
      <span className="share-revision">v{snapshot.revision}</span>
      <span className="share-readonly"><Eye size={14}/>只读</span>
    </header>
    <main className="share-stage">
      <ModelPreview mesh={mesh} projectId={snapshot.work.workId} revision={snapshot.revision}/>
    </main>
  </div>;
}
