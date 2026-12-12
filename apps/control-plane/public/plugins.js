import {mountAppPreview} from './plugin-apps.js';
import {sameRegistration} from './admin/api.js';
import {pluginSession} from './admin/state.js';
import {element,text,button,status,message,run,nameOf} from './admin/ui.js';
import {connectRegistration} from './admin/registration.js';
import {connectLicense,loadLicense} from './admin/license.js';
import {connectCatalog} from './admin/catalog.js';
import {connectKeys,renderGrants,renderCallGrants} from './admin/credentials.js';
import {loadConfig} from './admin/configuration.js';
import {loadResources,loadRetained} from './admin/resources.js';
import {renderMonitor,renderRuntimeHistory,renderTraces} from './admin/monitoring.js';
import {renderReleases} from './admin/releases.js';

const observedLabels={
  not_managed:'未托管', ready:'运行中', starting:'启动中', stopping:'停用中', stopped:'已停止', error:'错误',
};

export function safeApplicationUrl(value,adminOrigin){
  if(typeof value!=='string'||!/^https?:\/\/[^/@?#]+(?:\/|$)/i.test(value)
    ||/[\\\s?#\u0000-\u001f\u007f]/.test(value))throw new Error('应用地址无效');
  const url=new URL(value);
  if(!['https:','http:'].includes(url.protocol)||url.origin===adminOrigin||url.username||url.password){
    throw new Error('应用必须使用独立 HTTP(S) 来源');
  }
  return url.href;
}

function copyAddress(state,path,label){
  const row=element('div',{className:'plugin-address'});
  const url=new URL(path,location.origin).href;
  const input=element('input',{value:url,readOnly:true,ariaLabel:label});
  const output=status();
  const copy=button('复制',async()=>{
    try{
      await navigator.clipboard.writeText(url);
      if(state.active())message(output,'已复制');
    }catch{
      if(!state.active())return;
      input.focus();
      input.select();
      message(output,'请手动复制已选中的地址');
    }
  });
  copy.setAttribute('aria-label','复制'+label);
  row.append(text('span',label),element('div',{className:'row'}),output);
  row.children[1].append(input,copy);
  return row;
}

function renderList(state){
  const {list}=state.parts;
  list.replaceChildren(...state.records.map(record=>{
    const {manifest}=record;
    const item=element('li');
    const select=button(nameOf(manifest),()=>{
      if(!state.active()||state.detail?.id===manifest.id||!state.canLeave())return;
      const selected=state.records.find(entry=>entry.manifest.id===manifest.id);
      if(!selected)return;
      showDetail(state,selected);
      for(const entry of list.querySelectorAll('button'))entry.setAttribute('aria-pressed',String(entry===select));
      if(matchMedia('(max-width: 650px)').matches)state.detail.heading.focus();
    });
    select.setAttribute('aria-pressed',String(state.detail?.id===manifest.id));
    select.setAttribute('aria-controls','plugin-details');
    item.append(select,text('small',observedLabels[record.observedState]??record.observedState??'未知'));
    return item;
  }));
}

async function refreshPlugins(state,{selectId,force,notice}={}){
  const previous=state.detail;
  const output=state.parts.status;
  const read=state.read('plugins');
  message(output,'正在加载插件…');
  try{
    const records=await state.api.list(read.signal);
    if(!read.active())return;
    const selected=state.detail;
    // Do not let a delayed action or catalog install jump away from a more
    // recent selection. Drafts keep the original optimistic concurrency tag.
    const requested=previous===selected&&selectId&&!state.dirty()?selectId:selected?.id;
    const found=records.find(row=>row.manifest.id===requested);
    const record=found??(!selected?records[0]:undefined);
    state.records=records;
    if(!selected&&record)showDetail(state,record);
    else if(selected){
      const forceReload=force===selected;
      const targetChanged=selected.record.manifest.permissions?.calls?.some(id=>{
        const before=selected.grantTargets.get(id),after=records.find(row=>row.manifest.id===id);
        return (before||after)&&!sameRegistration(before,after);
      });
      if(!forceReload&&selected.stale){ /* Only explicit reload discards a conflicted form. */ }
      else if(!forceReload&&!targetChanged&&sameRegistration(selected.record,record)&&selected.record.manifest.version===record.manifest.version){
        selected.record=record;
        renderDetails(state,selected,record);
        if(selectId===record.manifest.id)void selected.refreshReleases();
      }else if(!forceReload&&state.dirty())state.conflict(selected);
      else if(record)showDetail(state,record);
      else{
        state.clear();
        state.parts.detail.hidden=true;
        state.parts.detail.replaceChildren();
      }
    }
    renderList(state);
    renderGrants(state);
    message(output,records.length?'':'暂无插件');
    if(notice&&selected===previous&&state.detail)message(state.detail.output,notice);
  }catch(error){
    if(!read.active())return;
    message(output,(state.records.length?'刷新失败：':'插件列表加载失败：')+error.message);
    if(force&&force===state.detail)state.conflict(force);
  }finally{read.finish();}
}


function showDetail(state,record){
  const panel=state.parts.detail;
  const warning=element('div',{role:'alert',className:'plugin-conflict',hidden:true});
  const body=element('div',{className:'plugin-detail-body'});
  const heading=element('h3',{tabIndex:-1});
  const info=element('div'),actions=element('div',{className:'plugin-actions'}),output=status();
  const config=element('section'),resources=element('section',{className:'plugin-resources'});
  const monitor=element('section',{className:'plugin-monitor'}),links=element('div');
  const releases=element('section',{className:'plugin-releases'});
  const definition=element('details'),manifest=text('pre',JSON.stringify(record.manifest,null,2));
  definition.append(text('summary','Manifest'),manifest);
  const detail=state.select(record,{heading,info,actions,output,config,resources,monitor,links,releases,manifest});
  const reload=button('重新加载',()=>{
    if(state.canLeave())void state.refresh({force:detail});
  });
  detail.showConflict=()=>{
    body.inert=true;
    warning.replaceChildren(text('span','插件登记或配置已变更，原修改不会写入。'),reload);
    warning.hidden=false;
    reload.focus();
  };
  detail.busy=value=>{
    body.setAttribute('aria-busy',String(value));
    actions.inert=value;
  };
  body.append(info,actions,output,links,config,monitor,resources,releases,definition);
  panel.replaceChildren(heading,warning,body);
  panel.hidden=false;
  renderDetails(state,detail,record);
  let disposePreview;
  if(record.manifest.capabilities.includes('mcp')){
    links.append(copyAddress(state,'/mcp/'+encodeURIComponent(detail.id),'插件 MCP 地址'));
    disposePreview=mountAppPreview(links,{active:()=>state.active(detail),request:detail.api.preview});
  }
  detail.controller.signal.addEventListener('abort',()=>{
    disposePreview?.();
    for(const input of body.querySelectorAll('input[type=password]'))input.value='';
  },{once:true});
  if(record.manifest.capabilities.includes('app')&&record.manifest.runtime.identity!=='scoped-v2')renderApplication(state,detail);
  if(record.manifest.config?.length)void loadConfig(state,detail,record.manifest.config);
  renderReleases(state,detail);
  renderCallGrants(state,detail);
  if(record.manifest.runtime.kind==='container')renderMonitor(state,detail);
  renderRuntimeHistory(state,detail);
  renderTraces(state,detail);
  if(record.manifest.resources?.services?.length||record.manifest.resources?.storage)void loadResources(state,detail);
  appendPackageForm(state,detail);
}

function appendPackageForm(state,detail){
  const form=element('form',{autocomplete:'off'});
  const fileInput=element('input',{type:'file',accept:'.mcpoffline,.mcpplug,.json,application/json,application/vnd.mcp-suite.plugin+gzip,application/vnd.mcp-suite.offline',required:true});
  const label=text('label','签名插件包');
  const output=status();
  const submit=element('button',{textContent:'导入签名包'});
  label.append(fileInput);
  form.append(label,submit,output);
  detail.releases.append(form);
  form.onsubmit=event=>{
    event.preventDefault();
    const file=fileInput.files[0];
    if(!file)return;
    void run(state,submit,output,async()=>{
      const result=await state.api.importPackage(file);
      if(!state.active(detail))return;
      fileInput.value='';
      await state.refresh({selectId:result.id,force:detail,notice:'已导入 '+result.id+' · '+result.version});
    },detail);
  };
}

function renderDetails(state,detail,record){
  const {manifest,desiredState,observedState,lastError,checkedAt}=record;
  const enabled=desiredState==='enabled';
  detail.heading.textContent=nameOf(manifest);
  detail.manifest.textContent=JSON.stringify(manifest,null,2);
  const meta=text('p',manifest.id+' · '+manifest.version+' · '+(manifest.runtime.engine?manifest.runtime.engine.toUpperCase()+' · ':'')+manifest.capabilities.map(value=>value==='app'?'应用':'MCP').join(' / '));
  const runtime=text('p','期望状态：'+(enabled?'启用':'停用')+'　运行状态：'+(observedLabels[observedState]??observedState??'未知'));
  detail.info.replaceChildren(meta,runtime);
  if(manifest.runtime.kind==='container')detail.info.append(text('p','网络：'+(manifest.permissions?.network==='private'?'私有隔离':'允许出站')+' · 根文件系统只读'));
  if(checkedAt){
    const date=new Date(checkedAt);
    detail.info.append(text('p','最近检查：'+(Number.isNaN(date.getTime())?checkedAt:date.toLocaleString())));
  }
  if(lastError)detail.info.append(element('p',{className:'plugin-error',textContent:'最近错误：'+lastError}));

  const operate=(label,action)=>button(label,event=>void run(state,event.currentTarget,detail.output,async()=>{
    if(await action()===false)return;
    if(state.active(detail))await state.afterWrite(detail);
  },detail));
  const toggle=operate(enabled?'停用':'启用',()=>detail.api.changeState(enabled?'disabled':'enabled'));
  const restart=operate('重启',()=>detail.api.restart());
  const unregister=operate('注销',async()=>{
    if(!confirm('注销插件 '+nameOf(manifest)+'？业务数据将保留。'))return false;
    await detail.api.unregister();
  });
  restart.disabled=!enabled;
  unregister.disabled=desiredState!=='disabled'||['ready','starting','stopping'].includes(observedState);
  detail.actions.replaceChildren(toggle);
  if(manifest.runtime.kind==='container')detail.actions.append(restart);
  detail.actions.append(unregister);
  if(unregister.disabled)detail.actions.append(text('span','停用后可注销'));
}

function renderApplication(state,detail){
  const output=status();
  const active=()=>state.active(detail);
  const entry=button('打开应用（新标签页）',()=>{
    // A fresh one-time ticket is requested at the click, not on page load.
    const tab=window.open('about:blank','_blank');
    if(tab)tab.opener=null;
    void run(state,entry,output,async()=>{
      try{
        const {url}=await detail.api.application();
        if(!active()){tab?.close();return;}
        const href=safeApplicationUrl(url,location.origin);
        if(tab)tab.location.replace(href);
        else{const link=element('a',{href,target:'_blank',rel:'noopener noreferrer',textContent:'打开应用'});output.replaceChildren(link);}
      }catch(error){tab?.close();throw error;}
    });
  });
  detail.links.append(entry,output);
}

export function pluginAdmin(root){
  let current;
  function open(request){
    close();
    const template=document.getElementById('plugin-admin-template');
    root.append(template.content.cloneNode(true));
    const parts=Object.fromEntries([...root.querySelectorAll('[data-part]')].map(node=>[node.dataset.part,node]));
    const state=pluginSession(request,parts);
    current=state;
    state.refresh=options=>refreshPlugins(state,options);
    state.afterWrite=(detail,notice)=>state.active(detail)?state.refresh({force:detail,notice}):undefined;
    parts.detail.id='plugin-details';
    parts.mcp.append(copyAddress(state,'/mcp','聚合 MCP 地址'));
    parts.refresh.onclick=()=>{void state.refresh();void loadLicense(state);};
    parts['retained-panel'].ontoggle=()=>{if(parts['retained-panel'].open)void loadRetained(state);};
    parts['retained-refresh'].onclick=()=>void loadRetained(state);
    connectRegistration(state);
    connectCatalog(state);
    connectLicense(state);
    connectKeys(state);
    void state.refresh();
  }

  function close(){
    current?.close();
    current=undefined;
    for(const input of root.querySelectorAll('input[type=password], [data-part=issued] input'))input.value='';
    root.replaceChildren();
  }
  return {open,close,canLeave:()=>current?.canLeave()??true,isDirty:()=>current?.dirty()??false};
}
