import {useEffect,useRef,useState} from 'react';
import {ListChecks,X} from 'lucide-react';
import {versionExportPath,type RevisionFieldValue,type RevisionObjectComparison} from '@modra/shared';
import {api} from './api';

type VersionRef={source:'v1';digest?:string}|{source:'v2';digest:string};
type Selection={projectId:string;store:VersionRef;revision:number;head:number;headDigest?:string};
const fieldNames:Record<string,string>={name:'名称',kind:'类型',position:'位置',rotation:'旋转',scale:'缩放',visible:'可见',color:'颜色',
  geometryId:'关联几何',groupIds:'所属分组','params.width':'宽度','params.height':'高度','params.depth':'深度','params.radius':'半径'};
const value=(v:RevisionFieldValue):string=>v===null?'无':Array.isArray(v)?'['+v.join(', ')+']':
  typeof v==='object'?v.count+(v.collection==='array'?' 项':' 个字段'):typeof v==='boolean'?(v?'是':'否'):String(v);

export function VersionReviewButton(props:Selection){
  // Keep both revisions (and native hashes) fixed while the dialog is open.
  // A live edit may update the surrounding history, but not the review's target.
  const [selection,setSelection]=useState<Selection|null>(null);
  return <>
    <button type="button" className="icon-button" title={`查看 v${props.revision} 版本详情`}
      aria-label={`查看 v${props.revision} 版本详情`} onClick={()=>setSelection({...props})}><ListChecks size={15}/></button>
    {selection&&<Review selection={selection} onClose={()=>setSelection(null)}/>}
  </>;
}
function Review({selection:s,onClose}:{selection:Selection;onClose:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [offset,setOffset]=useState(0),[data,setData]=useState<RevisionObjectComparison|null>(null);
  const [error,setError]=useState(''),[attempt,retry]=useState(0);
  useEffect(()=>{dialog.current?.showModal();},[]);
  useEffect(()=>{
    const cancel=new AbortController();
    setData(null);setError('');
    api.compareVersions(s.projectId,{source:s.store.source,fromRevision:s.revision,toRevision:s.head,
      fromDigest:s.store.digest,toDigest:s.headDigest,offset,limit:12},cancel.signal)
      .then(result=>{if(!cancel.signal.aborted)setData(result);})
      .catch((e:Error)=>{if(!cancel.signal.aborted)setError(e.message);});
    return ()=>cancel.abort();
  },[s,offset,attempt]);
  const counts=data?.counts;
  return <dialog className="revision-review" ref={dialog} onClose={onClose} aria-label="模型版本详情">
    <header><div><small>{s.store.source==='v2'?'原生分支':'旧版项目'} · 版本详情</small><h2>v{s.revision} → v{s.head}</h2></div>
      <button type="button" className="icon-button" aria-label="关闭版本详情" onClick={()=>dialog.current?.close()}><X size={18}/></button></header>
    <nav aria-label="导出此快照"><span>下载 v{s.revision}</span>{(['glb','obj','stl'] as const).map(format=>
      <a key={format} download href={versionExportPath(s.projectId,s.revision,format,s.store)}>{format.toUpperCase()}</a>)}</nav>
    <p>对比两个已保存版本的场景对象。不会恢复或修改模型，也不比较生成的网格。</p>
    {error?<p role="alert">{error} <button onClick={()=>retry(n=>n+1)}>重试</button></p>:
      !data||!counts?<p role="status">正在读取快照…</p>:<>
      <p className="review-counts">新增 {counts.added} · 删除 {counts.removed} · 修改 {counts.modified} · 未变 {counts.unchanged}</p>
      {data.items.length===0?<p>这两个版本的场景对象没有变化。</p>:<ul>{data.items.map(item=>
        <li key={item.id}><b>{item.name}</b> <small>{({added:'新增',removed:'删除',modified:'修改'} as const)[item.status]}</small>
          {item.fields.length>0&&<dl>{item.fields.map(d=><div key={d.field}><dt>{fieldNames[d.field]??d.field}</dt>
            <dd>{value(d.before)} → {value(d.after)}{typeof d.before==='object'&&d.before!==null&&!Array.isArray(d.before)
              &&value(d.before)===value(d.after)?'（内容不同）':''}</dd></div>)}</dl>}</li>)}</ul>}
      {(offset>0||data.nextOffset!==null)&&<footer><button disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-12))}>上一页</button>
        <span>{offset+1}–{offset+data.items.length} / {counts.added+counts.removed+counts.modified}</span>
        <button disabled={data.nextOffset===null} onClick={()=>setOffset(data.nextOffset!)}>下一页</button></footer>}
    </>}
  </dialog>;
}
