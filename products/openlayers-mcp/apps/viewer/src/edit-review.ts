import {randomUuidV4} from '@openlayers-mcp/core'
import type {SessionChannel} from './session-channel.js'
type Id=string|number
type Meta={id:string;title:string;layerId:string;status:string;version:number}
type Doc=Meta&{changes:{featureId:Id;before:unknown;after:unknown}[];audit:{action:string;at:string;via:string;note?:string;mapRevision:number}[]}
const $=<T extends HTMLElement>(id:string)=>document.getElementById(id) as T
const labels:Record<string,string>={draft:'草稿',submitted:'待审核',approved:'已批准',rejected:'已拒绝',reverted:'已回滚',create:'保存草稿',submit:'提交审核',approve:'批准并应用',reject:'拒绝',revert:'回滚本次变更'}
const run=(fn:()=>Promise<void>)=>{void fn().catch(e=>{$('review-error').textContent=e instanceof Error?e.message:String(e)})}
const el=<T extends keyof HTMLElementTagNameMap>(tag:T,t:string)=>{const n=document.createElement(tag);n.textContent=t;return n}
export function mountEditReview(session:SessionChannel){
  const dlg=$<HTMLDialogElement>('review-dialog'),sel=$<HTMLSelectElement>('review-list'),form=$<HTMLFormElement>('review-form'),record=$('review-record'),
    title=$<HTMLInputElement>('review-name'),layer=$<HTMLInputElement>('review-layer'),json=$<HTMLTextAreaElement>('review-json'),note=$<HTMLInputElement>('review-note')
  let current:Doc|undefined,base=0,request='',generation=0,next:number|null=null
  const clear=()=>{$('review-error').textContent=''}
  const read=(tool:string,params:unknown)=>session.requestReview(tool,params)
  function display(doc:Doc){
    current=doc;form.hidden=true;record.hidden=false;note.value='';clear()
    $('review-label').textContent=doc.title+' · '+labels[doc.status]+' · '+doc.layerId
    $('review-diff').replaceChildren(...doc.changes.map(c=>{
      const d=el('details','');d.append(el('summary',JSON.stringify(c.featureId)+' · '+(c.before===null?'新增':c.after===null?'删除':'修改')))
      for(const [label,v] of [['修改前',c.before],['修改后',c.after]] as const){
        const pre=el('pre',JSON.stringify(v,null,2));pre.style.whiteSpace='pre-wrap';pre.style.overflowWrap='anywhere';d.append(el('strong',label),pre)
      }return d
    }))
    $('review-audit').replaceChildren(...doc.audit.map(a=>el('li',new Date(a.at).toLocaleString()+' · '+labels[a.action]+' · '+(a.via==='viewer'?'Viewer':'MCP')+' · 地图 v'+a.mapRevision+(a.note?' · '+a.note:''))))
    const actions=doc.status==='draft'?['submit','reject']:doc.status==='submitted'?['approve','reject']:doc.status==='approved'?['revert']:[]
    note.disabled=actions.length===0
    $('review-actions').replaceChildren(...actions.map(action=>{
      const b=el('button',labels[action]!);b.type='button';b.dataset.action=action
      b.onclick=()=>{const epoch=++generation;clear();$('review-actions').inert=true;run(async()=>{
        try{
          const updated=await read('transition_edit_review',{reviewId:doc.id,expectedVersion:doc.version,action,...(note.value.trim()?{note:note.value.trim()}:{})}) as Doc
          if(epoch!==generation)return;display(updated);const o=Array.from(sel.options).find(o=>o.value===doc.id);if(o)o.text=updated.title+' · '+labels[updated.status]
        }finally{$('review-actions').inert=false}
      })};return b
    }))
  }
  async function list(append=false){
    const epoch=++generation;const offset=append?next:0;if(offset===null)return
    clear();const r=await read('list_edit_reviews',{offset,limit:25}) as {items:Meta[];nextOffset:number|null}
    if(epoch!==generation||!dlg.open)return
    if(!append)sel.replaceChildren()
    for(const d of r.items)sel.add(new Option(d.title+' · '+labels[d.status],d.id))
    next=r.nextOffset;$('review-more').hidden=next===null
    if(!append){current=undefined;record.hidden=true;form.hidden=true;if(sel.value)await one(sel.value);else $('review-label').textContent=''}
  }
  async function one(id:string){const epoch=++generation;const doc=await read('get_edit_review',{reviewId:id}) as Doc;if(epoch===generation&&dlg.open)display(doc)}
  function openNew(baseRevision:number,layerId='',changes:unknown=[]){
    generation++;current=undefined;clear();record.hidden=true;form.hidden=false;title.value='';layer.value=layerId;json.value=JSON.stringify(changes,null,2)
    base=baseRevision;request=randomUuidV4();if(!dlg.open)dlg.showModal();title.focus()
  }
  dlg.onclose=()=>{generation++;current=undefined;record.hidden=true;form.hidden=true;sel.replaceChildren();clear()}
  $('review-open').onclick=()=>{if(!dlg.open)dlg.showModal();run(()=>list())}
  $('review-close').onclick=()=>dlg.close();$('review-refresh').onclick=()=>run(()=>list());$('review-more').onclick=()=>run(()=>list(true))
  $('review-new').onclick=()=>openNew(session.mapRevision);sel.onchange=()=>run(()=>one(sel.value))
  form.onsubmit=event=>{event.preventDefault();const epoch=++generation;clear();run(async()=>{
    let changes:unknown;try{changes=JSON.parse(json.value)}catch{throw new Error('修改项不是有效的 JSON 数组')}
    const doc=await read('create_edit_review',{requestId:request,title:title.value,expectedRevision:base,layerId:layer.value,changes}) as Doc
    if(epoch!==generation)return;sel.add(new Option(doc.title+' · '+labels[doc.status],doc.id));sel.value=doc.id;display(doc)
  })}
  return {availability:()=>{$('review-open').hidden=!session.reviewEnabled},draft:(baseRevision:number,p:Record<string,unknown>)=>{
    const changes=(p.targets as {featureId:Id}[]).map(t=>({op:'patch',featureId:t.featureId,...(p.set?{set:p.set}:{}),...(p.unset?{unset:p.unset}:{})}))
    openNew(baseRevision,String(p.layerId),changes)
  }}
}
