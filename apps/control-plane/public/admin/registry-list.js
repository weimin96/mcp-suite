import {element,text,button,nameOf} from './ui.js';

const observedLabels={
  not_managed:'未托管', ready:'运行中', starting:'启动中', stopping:'停用中', stopped:'已停止', error:'错误',
};

export const observedLabel=value=>observedLabels[value]??value??'未知';
const pageSize=25;

// Use the same complete registration snapshot as the detail editor and
// cross-plugin grants. A page is a projection, never an authorization source.
// A refresh replaces the rows, not the live filter, focus or current page.
export function registryWindow(host,label,render,{selection,empty}={}){
  const list=host.tagName==='UL';
  const itemTag=list?'li':'div';
  let rows=[],page=0;
  const controls=element(itemTag,{className:'registry-window'});
  const filter=element('input',{type:'search',ariaLabel:label,placeholder:'搜索名称或插件 ID',autocomplete:'off',maxLength:96});
  const previous=button('上一页',()=>{page--;paint();});
  const next=button('下一页',()=>{page++;paint();});
  const summary=element('small',{role:'status'});
  const pager=element('div',{className:'registry-pages'});
  pager.append(previous,summary,next);
  controls.append(filter,pager);
  filter.oninput=()=>{page=0;paint();};
  // Enter in the grant search must never issue a key.
  filter.onkeydown=event=>{if(event.key==='Enter')event.preventDefault();};

  const review=element('details',{className:'registry-review'});
  const count=element('summary'),picked=element('div');
  if(selection){
    review.append(count,picked);
    controls.append(review);
  }
  function selectionChanged(){
    if(!selection)return;
    count.textContent='已选 '+selection.size+' / 32 个插件（含其他页）';
    picked.replaceChildren(...[...selection.keys()].map(id=>button(id+' ×',()=>{
      selection.delete(id);
      paint();
    })));
    review.hidden=!selection.size;
    if(review.hidden)review.open=false;
  }

  function paint(){
    const query=filter.value.trim().toLowerCase();
    const visible=query?rows.filter(({manifest})=>manifest.id.includes(query)||nameOf(manifest).toLowerCase().includes(query)):rows;
    const pages=Math.max(1,Math.ceil(visible.length/pageSize));
    page=Math.max(0,Math.min(page,pages-1));
    const showControls=rows.length>pageSize||filter.value!=='';
    if(showControls&&controls.parentNode!==host)host.prepend(controls);
    if(!showControls)controls.remove();
    previous.disabled=!page;
    next.disabled=page+1>=pages;
    summary.textContent=visible.length+' 项 · '+(page+1)+' / '+pages+' 页';
    selectionChanged();
    while(host.lastChild&&host.lastChild!==controls)host.lastChild.remove();
    const slice=visible.slice(page*pageSize,(page+1)*pageSize);
    host.append(...slice.map(render));
    if(!visible.length&&(query||empty))host.append(text(itemTag,query?'没有匹配的插件':empty));
  }
  return {update(records){rows=records;paint();},selectionChanged};
}

export function renderRegistry(state,open){
  const {list}=state.parts;
  state.registry??=registryWindow(list,'搜索插件列表',record=>{
    const {manifest}=record;
    const item=element('li');
    const select=button(nameOf(manifest),()=>{
      if(!state.active()||state.detail?.id===manifest.id||!state.canLeave())return;
      const selected=state.records.find(entry=>entry.manifest.id===manifest.id);
      if(!selected)return;
      open(state,selected);
      for(const entry of list.querySelectorAll('[aria-controls="plugin-details"]'))
        entry.setAttribute('aria-pressed',String(entry===select));
      if(matchMedia('(max-width: 650px)').matches)state.detail.heading.focus();
    });
    select.setAttribute('aria-pressed',String(state.detail?.id===manifest.id));
    select.setAttribute('aria-controls','plugin-details');
    const identity=element('div',{className:'registry-identity'});
    identity.append(select);
    if(manifest.name&&manifest.name!==manifest.id)identity.append(text('small',manifest.id));
    item.append(identity,text('small',observedLabel(record.observedState)));
    return item;
  });
  state.registry.update(state.records);
}
