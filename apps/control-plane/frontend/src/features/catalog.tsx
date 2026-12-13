import {useEffect,useRef,useState} from 'react'
import type {DefaultLayerNode,DefaultLayerSource,DefaultLayerTree,MapProduct,ControlProduct} from '@mcp-suite/control-contracts'
import {Folder,Layers,Plus,ArrowUp,ArrowDown} from 'lucide-react'
import {Button} from '@/components/ui/button'
import {Input} from '@/components/ui/input'
import {Checkbox} from '@/components/ui/checkbox'
import {ConfirmButton,EmptyState,ErrorNotice,Field,Loading,PageHeader,Panel,SelectControl,StatusBadge} from '@/components/common'
import {formatDate,productNames,type Request} from '@/lib/api'
import {useAction,useResource} from '@/hooks/use-resource'
import {type LeaveGuard} from '@/hooks/use-leave-guard'
import {cn} from '@/lib/utils'
type History={items:{revision:number;publishedAt:string;restoredFrom:number|null}[];nextBefore:number|null}
type CatalogState={product:MapProduct;draft:{revision:number;tree:DefaultLayerTree;updatedAt:string|null};publishedRevision:number;draftMatchesPublished:boolean;history:History}
type NodeRow={node:DefaultLayerNode;parent:DefaultLayerNode|null;siblings:DefaultLayerNode[];depth:number}
function flatten(nodes:DefaultLayerNode[],parent:DefaultLayerNode|null=null,depth=0,out:NodeRow[]=[]):NodeRow[]{
  for(const node of nodes){out.push({node,parent,siblings:nodes,depth});if(node.kind==='group')flatten(node.children,node,depth+1,out)}
  return out
}
function newSource(kind:DefaultLayerSource['kind']):DefaultLayerSource{
  if(kind==='xyz')return {kind,url:''}
  if(kind==='wms')return {kind,url:'',layers:'',version:'1.3.0'}
  return {kind,url:'',layer:'',style:'default',matrixSet:'',matrixIds:[]}
}
function Tree({nodes,selected,select,depth=0}:{nodes:DefaultLayerNode[];selected:string;select:(id:string)=>void;depth?:number}){
  return <ul className="grid gap-0.5">{nodes.map(n=><li key={n.id}><Button size="sm" type="button" variant="ghost" data-node={n.id} aria-pressed={selected===n.id} className={cn('w-full justify-start text-left whitespace-normal h-auto min-h-8 px-2',selected===n.id&&'bg-accent text-foreground')} style={{paddingInlineStart:8+depth*14}} onClick={()=>select(n.id)}>{n.kind==='group'?<Folder/>:<Layers/>}<span className="min-w-0 break-all">{n.name||'未命名'}</span></Button>{n.kind==='group'&&<Tree nodes={n.children} selected={selected} select={select} depth={depth+1}/>}</li>)}</ul>
}
function LayerFields({node,product,update}:{node:Extract<DefaultLayerNode,{kind:'layer'}>;product:MapProduct;update:(fn:(n:Extract<DefaultLayerNode,{kind:'layer'}>)=>void)=>void}){
  const source=node.source
  const text=(label:string,value:string,onChange:(v:string)=>void)=><Field label={label}>{id=><Input id={id} value={value} onChange={e=>onChange(e.target.value)}/>}</Field>
  return <div className="grid gap-3">
    <Field label="来源类型">{id=><SelectControl id={id} label="来源类型" value={source.kind} options={product==='cesium'?[['xyz','XYZ / TMS']]:[['xyz','XYZ / TMS'],['wms','WMS'],['wmts','WMTS']]} onChange={v=>update(n=>{n.source=newSource(v)})}/>}</Field>
    <Field label="公开服务地址（不含密钥）">{id=><Input id={id} autoComplete="off" value={source.url} placeholder={source.kind==='xyz'?'https://tiles.example.org/{z}/{x}/{y}.png':'https://maps.example.org/service'} onChange={e=>update(n=>{n.source.url=e.target.value})}/>}</Field>
    {source.kind==='xyz'&&<Field label="最大层级（可选）">{id=><Input id={id} type="number" min={0} max={28} step={1} value={source.maxZoom??''} onChange={e=>update(n=>{if(n.source.kind==='xyz'){if(e.target.value==='')delete n.source.maxZoom;else n.source.maxZoom=Number(e.target.value)}})}/>}</Field>}
    {source.kind==='wms'&&<>{text('图层标识',source.layers,v=>update(n=>{if(n.source.kind==='wms')n.source.layers=v}))}<Field label="WMS 版本">{id=><SelectControl id={id} label="WMS 版本" value={source.version} options={[[ '1.3.0','1.3.0'],['1.1.1','1.1.1']]} onChange={v=>update(n=>{if(n.source.kind==='wms')n.source.version=v})}/>}</Field>{text('样式（可选）',source.styles??'',v=>update(n=>{if(n.source.kind==='wms'){if(v)n.source.styles=v;else delete n.source.styles}}))}</>}
    {source.kind==='wmts'&&<>{text('图层标识',source.layer,v=>update(n=>{if(n.source.kind==='wmts')n.source.layer=v}))}{text('样式',source.style,v=>update(n=>{if(n.source.kind==='wmts')n.source.style=v}))}{text('矩阵集',source.matrixSet,v=>update(n=>{if(n.source.kind==='wmts')n.source.matrixSet=v}))}<MatrixIds key={node.id} value={source.matrixIds} onChange={v=>update(n=>{if(n.source.kind==='wmts')n.source.matrixIds=v})}/></>}
    {source.kind!=='xyz'&&<Field label="图片格式">{id=><SelectControl id={id} label="图片格式" value={source.format??''} options={[[ '','默认'],['image/png','PNG'],['image/jpeg','JPEG']]} onChange={v=>update(n=>{if(n.source.kind!=='xyz'){if(v)n.source.format=v;else delete n.source.format}})}/>}</Field>}
    <Field label="不透明度（0–1）">{id=><Input id={id} type="number" min={0} max={1} step="0.01" value={Number.isFinite(node.opacity)?node.opacity:''} onChange={e=>update(n=>{n.opacity=e.target.value===''?NaN:Number(e.target.value)})}/>}</Field>
    <label className="flex items-center gap-2"><Checkbox checked={node.visible} onCheckedChange={v=>update(n=>{n.visible=v===true})}/>默认显示</label>
  </div>
}
function MatrixIds({value,onChange}:{value:string[];onChange:(v:string[])=>void}){
  const [text,setText]=useState(value.join(', '))
  return <Field label="矩阵标识（按层级排序，以逗号分隔）">{id=><Input id={id} value={text} onChange={e=>{setText(e.target.value);onChange(e.target.value.split(',').map(x=>x.trim()).filter(Boolean))}}/>}</Field>
}
function CatalogEditor({initial,request,guard,reload,onBusy}:{initial:CatalogState;request:Request;guard:LeaveGuard;reload:()=>void;onBusy:(v:boolean)=>void}){
  const [state,setState]=useState(initial),[doc,setDoc]=useState(()=>structuredClone(initial.draft.tree)),[selected,setSelected]=useState(''),[dirty,setDirty]=useState(false),[notice,setNotice]=useState('')
  const action=useAction()
  const guardState=useRef({dirty:false,busy:false});guardState.current={dirty,busy:action.busy}
  useEffect(()=>{
    const handle={open:()=>{},close:()=>{},canLeave:()=>!guardState.current.busy&&(!guardState.current.dirty||window.confirm('离开后将丢弃本页尚未保存的修改。继续？')),isDirty:()=>guardState.current.dirty||guardState.current.busy}
    guard.current=handle;return()=>{if(guard.current===handle)guard.current=null}
  },[guard])
  const path='/api/admin/default-layers/'+state.product
  const rows=flatten(doc.nodes),current=rows.find(x=>x.node.id===selected)
  function edit(fn:(tree:DefaultLayerTree,row:NodeRow|undefined)=>void){
    const next=structuredClone(doc);fn(next,flatten(next.nodes).find(x=>x.node.id===selected));setDoc(next);setDirty(true);setNotice('')
  }
  function add(kind:'layer'|'group'){
    const id=kind+'-'+(globalThis.crypto.randomUUID?.()??Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join(''))
    const n:DefaultLayerNode=kind==='group'?{kind,id,name:'新分组',children:[]}:{kind,id,name:'新图层',visible:true,opacity:1,source:newSource('xyz')}
    edit((tree,row)=>{(row?.node.kind==='group'?row.node.children:row?.siblings??tree.nodes).push(n)})
    setSelected(id)
  }
  const update=(fn:(node:DefaultLayerNode)=>void)=>edit((_tree,row)=>{if(row)fn(row.node)})
  const mutate=(suffix:string,method:string,payload:unknown,message:string)=>void action.run(async()=>{onBusy(true);try{const result=await request<CatalogState>(path+suffix,method,payload);setState(result);setDoc(structuredClone(result.draft.tree));setDirty(false);setNotice(message)}finally{onBusy(false)}})
  const move=(direction:number)=>edit((_tree,row)=>{if(!row)return;const idx=row.siblings.indexOf(row.node),dest=idx+direction;if(dest<0||dest>=row.siblings.length)return;[row.siblings[idx],row.siblings[dest]]=[row.siblings[dest]!,row.node]})
  const status=dirty?'尚未保存':notice||(state.publishedRevision?'已发布 v'+state.publishedRevision:'尚未发布')
  return <div className="grid gap-4"><div className="flex flex-wrap gap-2 items-center"><StatusBadge active={!dirty&&state.publishedRevision>0}>{status}</StatusBadge><Button data-save="" disabled={action.busy||!dirty} onClick={()=>mutate('/draft','PUT',{expectedRevision:state.draft.revision,tree:doc},'草稿已保存')}>保存草稿</Button><ConfirmButton label="发布草稿" description={'向所有 '+productNames[state.product]+' 地图端发布此草稿？'} disabled={action.busy||dirty||state.draft.revision===0||state.draftMatchesPublished} onConfirm={()=>mutate('/publish','POST',{expectedRevision:state.draft.revision},'已发布到 '+productNames[state.product])}/><Button variant="outline" disabled={action.busy} onClick={()=>{if(guard.current?.canLeave?.()!==false)reload()}}>重新加载</Button></div><ErrorNotice message={action.error}/>
    <fieldset disabled={action.busy} className="grid gap-4 min-w-0 lg:grid-cols-[minmax(15rem,1fr)_minmax(20rem,2fr)]"><Panel title="图层结构" actions={<div className="flex gap-1"><Button size="sm" variant="outline" onClick={()=>add('group')}><Plus/>分组</Button><Button size="sm" variant="outline" onClick={()=>add('layer')}><Plus/>图层</Button></div>}>{doc.nodes.length?<Tree nodes={doc.nodes} selected={selected} select={setSelected}/>:<EmptyState>尚无默认图层</EmptyState>}</Panel>
      <Panel title={current?.node.kind==='group'?'分组属性':'图层属性'}>{current?<div className="grid gap-3"><Field label="名称">{id=><Input data-name="" id={id} maxLength={200} value={current.node.name} onChange={e=>update(n=>{n.name=e.target.value})}/>}</Field>
        <Field label="所属分组">{id=>{
          const node=current.node,sub=new Set(node.kind==='group'?flatten(node.children).map(x=>x.node.id):[])
          return <SelectControl id={id} label="所属分组" value={current.parent?.id??''} options={[[ '','根目录'],...rows.filter(x=>x.node.kind==='group'&&x.node.id!==node.id&&!sub.has(x.node.id)).map(x=>[x.node.id,'　'.repeat(x.depth)+x.node.name] as const)]} onChange={v=>edit((tree,row)=>{if(!row)return;const dest=v?flatten(tree.nodes).find(x=>x.node.id===v)?.node:undefined;if(dest&&dest.kind!=='group')return;row.siblings.splice(row.siblings.indexOf(row.node),1);(dest?.kind==='group'?dest.children:tree.nodes).push(row.node)})}/>
        }}</Field>{current.node.kind==='layer'&&<LayerFields key={current.node.id+':'+current.node.source.kind} node={current.node} product={state.product} update={fn=>update(n=>{if(n.kind==='layer')fn(n)})}/>}
        <div className="flex gap-2 flex-wrap"><Button size="sm" variant="outline" disabled={current.siblings.indexOf(current.node)===0} onClick={()=>move(-1)}><ArrowUp/>上移</Button><Button size="sm" variant="outline" disabled={current.siblings.indexOf(current.node)===current.siblings.length-1} onClick={()=>move(1)}><ArrowDown/>下移</Button><ConfirmButton label="移除" destructive description={'从草稿中移除“'+current.node.name+'”'+(current.node.kind==='group'?'及下属节点':'')+'？'} onConfirm={()=>{edit((_tree,row)=>{if(row)row.siblings.splice(row.siblings.indexOf(row.node),1)});setSelected(current.parent?.id??'')}}/></div>
      </div>:<EmptyState>选择节点以编辑属性</EmptyState>}</Panel>
    </fieldset>
    <Panel title="发布历史">{state.history.items.length?<div className="grid divide-y">{state.history.items.map(r=><div key={r.revision} className="py-2 flex items-center justify-between gap-2 flex-wrap"><span>v{r.revision}{r.revision===state.publishedRevision?' · 当前版本':''}{r.restoredFrom?' · 从 v'+r.restoredFrom+' 恢复':''} · {formatDate(r.publishedAt)}</span>{r.revision!==state.publishedRevision&&<ConfirmButton label={'回滚到 v'+r.revision} description={'把 v'+r.revision+' 重新发布到 '+productNames[state.product]+'？已保存的草稿不变。'} disabled={dirty||action.busy} onConfirm={()=>mutate('/rollback','POST',{expectedRevision:state.draft.revision,revision:r.revision},'回滚已发布，草稿未更改')}/>}</div>)}</div>:<EmptyState>此产品暂无发布记录</EmptyState>}{state.history.nextBefore&&<Button variant="outline" size="sm" disabled={action.busy} onClick={()=>void action.run(async()=>{onBusy(true);try{const page=await request<History>(path+'/history?before='+state.history.nextBefore);setState(s=>({...s,history:{items:[...s.history.items,...page.items],nextBefore:page.nextBefore}}))}finally{onBusy(false)}})}>更早版本</Button>}</Panel>
  </div>
}
function ProductCatalog({product,request,guard,busy,setBusy}:{product:MapProduct;request:Request;guard:LeaveGuard;busy:boolean;setBusy:(b:boolean)=>void}){
  const resource=useResource<CatalogState>(request,'/api/admin/default-layers/'+product)
  const [generation,setGeneration]=useState(0)
  const reload=()=>{setGeneration(g=>g+1);void resource.refresh()}
  return <><ErrorNotice message={resource.error}/>{resource.loading?<Loading/>:resource.data?<CatalogEditor key={generation} initial={resource.data} request={request} guard={guard} reload={reload} onBusy={setBusy}/>:<Button variant="outline" onClick={()=>void resource.refresh()} disabled={busy}>重试</Button>}</>
}
export function CatalogPage({products,request,guard}:{products:ControlProduct[];request:Request;guard:LeaveGuard}){
  const maps=products.filter((p):p is MapProduct=>p!=='modra')
  const [product,setProduct]=useState<MapProduct|undefined>(maps[0]),[busy,setBusy]=useState(false)
  return <div id="catalog"><PageHeader title="默认图层树" actions={product&&<SelectControl label="地图产品" value={product} options={maps.map(p=>[p,productNames[p]])} disabled={busy} onChange={v=>{if(guard.current?.canLeave?.()!==false)setProduct(v)}}/>}/>{product?<ProductCatalog key={product} product={product} request={request} guard={guard} busy={busy} setBusy={setBusy}/>:<Panel><EmptyState>未配置地图产品</EmptyState></Panel>}</div>
}
