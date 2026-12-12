import {catalogEditor} from '/assets/catalog.js';
import {latestRead} from './latest-read.js';
import {pluginAdmin} from './plugins.js';

const $=id=>document.getElementById(id);
const labels={modra:'Modra',cesium:'Cesium',openlayers:'OpenLayers'};
const shareStatusLabels={active:'有效',revoked:'已撤销',expired:'已过期'};
const shareCapabilityLabels={view:'查看',interact:'交互',download:'下载',embed:'嵌入'};
const text=(tag,value)=>Object.assign(document.createElement(tag),{textContent:value});
const formError=error=>{$('status').textContent=error.message||'请求失败';};
let session,view,login;
let lastPath=location.pathname;

const hasView=scope=>!!scope&&view===scope&&session===scope.session;
function hideIssued(){
  $('plain').value='';
  $('issued').hidden=true;
}
function hideShareIssued(){
  $('share-link').value='';
  $('share-issued').hidden=true;
}
function leaveView(){
  const previous=view;
  view=undefined;
  clearTimeout(previous?.timer);
  previous?.read?.abort();
  editor.close();
  plugins.close();
  closeWorkspace();
  hideIssued();
  hideShareIssued();
  $('records').replaceChildren();
  $('runtimes').replaceChildren();
  $('share-records').replaceChildren();
  $('monitor-status').textContent='';
  $('monitor-sample').hidden=true;
  $('monitor-sampled-at').textContent='';
  $('monitor-sampled-at').removeAttribute('datetime');
}
function reset(){
  session=undefined;
  leaveView();
  login?.abort();
  login=undefined;
  $('catalog-link').hidden=$('catalog').hidden=true;
  $('token').value='';
  $('login').hidden=false;
  $('keys').hidden=$('monitor').hidden=$('shares').hidden=$('plugins').hidden=$('signout').hidden=true;
}
async function api(path,{credential,method='GET',payload,signal,headers}){
  const response=await fetch(path,{method,signal,cache:'no-store',headers:{
    ...headers,authorization:'Bearer '+credential,...(payload?{'content-type':payload instanceof Blob?(payload.name?.toLowerCase().endsWith('.mcpoffline')?'application/vnd.mcp-suite.offline':'application/vnd.mcp-suite.plugin+gzip'):'application/json'}:{}),
  },body:payload instanceof Blob?payload:payload?JSON.stringify(payload):undefined});
  if(response.status===204)return;
  let data;
  try{data=await response.json();}
  catch(error){
    if(signal?.aborted)throw error;
    throw Object.assign(Error('管理接口返回无效数据（HTTP '+response.status+'）'),{status:response.status});
  }
  if(!response.ok)throw Object.assign(Error(data?.error||'请求失败（HTTP '+response.status+'）'),{status:response.status});
  return data;
}
async function request(scope,path,method='GET',payload,signal,headers){
  try{
    return await api(path,{credential:scope.session.credential,method,payload,signal,headers});
  }catch(error){
    if(error.status===401&&hasView(scope)&&!signal?.aborted){
      reset();
      formError(error);
    }
    throw error;
  }
}

function boxes(root,products,values,disabled=false){
  root.replaceChildren();
  for(const product of products){
    const label=document.createElement('label');
    const checkbox=document.createElement('input');
    checkbox.type='checkbox';
    checkbox.value=product;
    checkbox.checked=values.includes(product);
    checkbox.disabled=disabled;
    label.append(checkbox,labels[product]);
    root.append(label);
  }
}
const editor=catalogEditor($('catalog'),(...args)=>request(view,...args),formError);
const plugins=pluginAdmin($('plugins'));
let workspace,workspaceLoad;
function closeWorkspace(){
  workspaceLoad?.abort();
  workspaceLoad=undefined;
  workspace?.close();
  workspace=undefined;
  $('collaboration').open=false;
  $('workspace').replaceChildren();
}
$('collaboration').ontoggle=async()=>{
  const scope=view;
  if(!$('collaboration').open||scope?.page!=='keys'){closeWorkspace();return;}
  workspaceLoad?.abort();
  const attempt=new AbortController();
  workspaceLoad=attempt;
  try{
    const {workspaceAdmin}=await import('./collaboration/workspace.js');
    if(!hasView(scope)||attempt.signal.aborted||!$('collaboration').open)return;
    workspace=workspaceAdmin($('workspace'),text);
    await workspace.open((path,method,body,signal,headers)=>request(scope,path,method,body,
      signal?AbortSignal.any([attempt.signal,signal]):attempt.signal,headers));
  }catch(error){
    if(hasView(scope)&&!attempt.signal.aborted)$('workspace').textContent='项目协作加载失败：'+error.message;
  }
};
const choices=root=>[...root.querySelectorAll('input:checked')].map(i=>i.value);

function reveal(scope,raw){
  if(!hasView(scope)||scope.page!=='keys')return false;
  $('plain').value=raw;
  $('issued').hidden=false;
  return true;
}
async function action(scope,button,run){
  if(!hasView(scope))return;
  if(button)button.disabled=true;
  $('status').textContent='';
  try{await run();}
  catch(error){if(hasView(scope))formError(error);}
  finally{if(button)button.disabled=false;}
}
function actionButton(scope,label,run){
  const button=text('button',label);
  button.onclick=()=>action(scope,button,run);
  return button;
}

function renderKeys(scope,records){
  const products=scope.session.products;
  const root=$('records');
  root.replaceChildren();
  if(!records.length){
    root.append(text('p','暂无 API Key'));
    return;
  }
  for(const record of records.slice().reverse()){
    const path='/api/admin/keys/'+record.id;
    const article=document.createElement('article');
    article.append(text('h3',record.name),text('p',record.keyHint+' · '+(record.enabled?'已启用':'已禁用')),text('code','Space '+record.spaceId));
    const grants=document.createElement('fieldset');
    grants.append(text('legend','产品授权'));
    const checks=document.createElement('div');
    boxes(checks,products,record.grants,!record.enabled);
    grants.append(checks);
    article.append(grants);
    if(record.enabled)article.append(
      actionButton(scope,'保存授权',async()=>{
        await request(scope,path+'/grants','PATCH',{grants:[...choices(checks),...record.grants.filter(p=>!products.includes(p))]});
        await refresh(scope);
      }),
      actionButton(scope,'轮换',async()=>{
        if(!confirm('轮换后原 Key 将失效，Space 保留。继续？'))return;
        const {key}=await request(scope,path+'/rotate','POST');
        if(reveal(scope,key))await refresh(scope);
      }),
      actionButton(scope,'禁用',async()=>{
        if(!confirm('禁用此 Key？'))return;
        await request(scope,path,'DELETE');
        await refresh(scope);
      })
    );
    root.append(article);
  }
}
const shareWhen=value=>value?new Date(value).toLocaleString():'—';
function localInput(value){
  if(!value)return '';
  const date=new Date(value),pad=number=>String(number).padStart(2,'0');
  return date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())+'T'+pad(date.getHours())+':'+pad(date.getMinutes());
}
function revealShare(scope,result){
  if(!hasView(scope)||scope.page!=='shares')return false;
  $('share-link').value=result.publicUrl;
  $('share-issued').hidden=false;
  return true;
}
function renderShares(scope,records){
  const root=$('share-records');
  root.replaceChildren();
  if(!records.length){
    root.append(text('p','暂无分享链接'));
    return;
  }
  for(const record of records){
    const article=document.createElement('article');
    article.append(
      text('h3',record.title+' · '+(shareStatusLabels[record.status]??record.status)),
      text('p',labels[record.product]+' · 修订 '+record.revision+' · 浏览 '+record.viewCount),
      text('p','能力：'+record.capabilities.map(capability=>shareCapabilityLabels[capability]??capability).join('、')),
      text('small','创建：'+shareWhen(record.createdAt)+' · 过期：'+shareWhen(record.expiresAt)+' · 最近访问：'+shareWhen(record.lastViewedAt)),
      text('code','Work '+record.workId+' · Space '+record.spaceId)
    );
    const form=document.createElement('form');
    const titleLabel=text('label','标题'),titleInput=document.createElement('input');
    titleInput.required=true;titleInput.maxLength=120;titleInput.value=record.title;
    titleLabel.append(titleInput);
    const expiryLabel=text('label','过期时间（留空为永久）'),expiryInput=document.createElement('input');
    expiryInput.type='datetime-local';expiryInput.value=localInput(record.expiresAt);
    expiryLabel.append(expiryInput);
    const capabilities=document.createElement('fieldset'),legend=text('legend','分享能力'),capabilityBoxes=document.createElement('div');
    for(const [capability,label] of Object.entries(shareCapabilityLabels)){
      const choice=text('label',label),checkbox=document.createElement('input');
      checkbox.type='checkbox';checkbox.value=capability;checkbox.checked=record.capabilities.includes(capability);
      choice.prepend(checkbox);capabilityBoxes.append(choice);
    }
    capabilities.append(legend,capabilityBoxes);
    const save=text('button','保存');
    save.type='submit';
    form.append(titleLabel,expiryLabel,capabilities,save);
    form.onsubmit=event=>{
      event.preventDefault();
      const current=view;
      void action(current,event.submitter,async()=>{
        const selected=[...capabilityBoxes.querySelectorAll('input:checked')].map(input=>input.value);
        await request(current,'/api/admin/shares/'+record.id,'PATCH',{
          title:titleInput.value,
          capabilities:selected,
          expiresAt:expiryInput.value?new Date(expiryInput.value).toISOString():null
        });
        await refresh(current);
      });
    };
    const actions=document.createElement('div');
    actions.className='share-actions';
    if(record.status==='revoked'){
      actions.append(actionButton(scope,'恢复',async()=>{
        await request(scope,'/api/admin/shares/'+record.id+'/restore','POST');
        await refresh(scope);
      }));
    }else{
      actions.append(actionButton(scope,'撤销',async()=>{
        if(!confirm('撤销后公开访问立即失效。继续？'))return;
        await request(scope,'/api/admin/shares/'+record.id+'/revoke','POST');
        await refresh(scope);
      }));
      actions.append(actionButton(scope,'轮换链接',async()=>{
        if(!confirm('轮换后旧链接立即失效，新链接只显示一次。继续？'))return;
        const result=await request(scope,'/api/admin/shares/'+record.id+'/rotate','POST');
        if(revealShare(scope,result))await refresh(scope);
      }));
    }
    article.append(form,actions);
    root.append(article);
  }
}
function renderMonitor(scope,runtimes,stale=false){
  const cards=runtimes.filter(r=>scope.session.products.includes(r.product)).map(runtime=>{
    const article=document.createElement('article');
    const state={reachable:'在线',unavailable:'无有效心跳',unconfigured:'未配置'}[runtime.state]??runtime.state;
    article.append(
      text('h3',labels[runtime.product]+' · '+(stale?'上次观测：':'')+state),
      text('p','MCP 会话 '+(runtime.mcpSessions??'未知')+'　Viewer '+(runtime.viewerConnected??'未知')+'　就绪 '+(runtime.viewerReady??'未知')+'　在途请求 '+(runtime.inFlightRequests??'未知')),
      text('small','最近心跳：'+(runtime.lastHeartbeatAt?new Date(runtime.lastHeartbeatAt).toLocaleString():'未收到'))
    );
    for(const instance of runtime.instances)article.append(text('p','实例 '+instance.instanceId));
    return article;
  });
  $('runtimes').replaceChildren(...cards);
}
async function refresh(scope){
  if(!hasView(scope)||scope.page==='catalog')return;
  const endpoint={keys:'/api/admin/keys',monitor:'/api/admin/monitor',shares:'/api/admin/shares'}[scope.page];
  if(!endpoint)return;
  clearTimeout(scope.timer);
  const read=latestRead(scope,()=>hasView(scope));
  const monitoring=scope.page==='monitor';
  const signal=monitoring?AbortSignal.any([read.signal,AbortSignal.timeout(10000)]):read.signal;
  try{
    const data=await request(scope,endpoint,'GET',undefined,signal);
    if(!read.active())return;
    if(monitoring){
      signal.throwIfAborted();
      renderMonitor(scope,data.runtimes);
      scope.lastRuntimes=data.runtimes;
      const sampledAt=new Date();
      $('monitor-sampled-at').dateTime=sampledAt.toISOString();
      $('monitor-sampled-at').textContent=sampledAt.toLocaleString();
      $('monitor-sample').hidden=false;
      $('monitor-status').textContent='';
    }else if(scope.page==='shares'){
      renderShares(scope,data);
      $('status').textContent='';
    }else renderKeys(scope,data);
  }catch(error){
    if(!read.active())return;
    if(monitoring){
      const detail=error.name==='TimeoutError'?'采样超时':error.status?error.message:'';
      const status=scope.lastRuntimes?'刷新失败，数据陈旧':'监控数据不可用';
      $('monitor-status').textContent=status+(detail?'（'+detail+'）':'')+(scope.lastRuntimes?' · ':'');
      if(scope.lastRuntimes)renderMonitor(scope,scope.lastRuntimes,true);
    }else formError(error);
  }finally{
    if(read.active()){
      read.finish();
      if(monitoring)scope.timer=setTimeout(()=>refresh(scope),10000);
    }
  }
}

async function route(){
  leaveView();
  $('status').textContent='';
  lastPath=location.pathname;
  const paths={monitor:'/admin/monitor',catalog:'/admin/default-layers',shares:'/admin/shares',keys:'/admin/keys',plugins:'/admin/plugins'};
  const page=Object.keys(paths).find(page=>paths[page]===lastPath)??'keys';
  const path=paths[page];
  document.querySelectorAll('nav a').forEach(link=>{
    if(link.pathname===path)link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  });
  if(!session)return;
  const scope={session,page};
  view=scope;
  $('keys').hidden=page!=='keys';
  $('monitor').hidden=page!=='monitor';
  $('catalog').hidden=page!=='catalog';
  $('shares').hidden=page!=='shares';
  $('plugins').hidden=page!=='plugins';
  $('login').hidden=true;
  $('signout').hidden=false;
  if(page==='catalog'){
    try{await editor.open(session.products.filter(p=>p==='cesium'||p==='openlayers'));}
    catch(error){if(hasView(scope))formError(error);}
  }else if(page==='plugins'){
    plugins.open((...args)=>request(scope,...args));
  }else{
    if(page==='monitor')$('monitor-status').textContent='正在采样…';
    if(page==='shares')$('status').textContent='正在加载分享链接…';
    await refresh(scope);
  }
}
$('login').onsubmit=async event=>{
  event.preventDefault();
  if(session)return;
  login?.abort();
  const attempt=new AbortController();
  login=attempt;
  const credential=$('token').value;
  try{
    const {products}=await api('/api/admin/products',{credential,signal:attempt.signal});
    if(login!==attempt)return;
    session={credential,products};
    boxes($('grants'),products,products.slice(0,1));
    $('create').querySelector('button').disabled=!products.length;
    $('catalog-link').hidden=!products.some(p=>p==='cesium'||p==='openlayers');
    $('token').value='';
    await route();
  }catch(error){
    if(login===attempt)formError(error);
  }finally{
    if(login===attempt)login=undefined;
  }
};
$('create').onsubmit=event=>{
  event.preventDefault();
  const scope=view;
  void action(scope,event.submitter,async()=>{
    const {key}=await request(scope,'/api/admin/keys','POST',{name:$('name').value,grants:choices($('grants'))});
    if(reveal(scope,key)){
      $('name').value='';
      await refresh(scope);
    }
  });
};
$('dismiss').onclick=hideIssued;
$('signout').onclick=()=>{reset();$('status').textContent='';};
$('refresh').onclick=()=>refresh(view);
$('share-refresh').onclick=()=>refresh(view);
$('share-dismiss').onclick=hideShareIssued;
$('share-copy').onclick=async()=>{
  const input=$('share-link');
  if(!input.value)return;
  try{
    await navigator.clipboard.writeText(input.value);
    $('status').textContent='已复制公开链接';
  }catch{
    input.select();
    $('status').textContent='请手动复制已选中的链接';
  }
};
document.querySelectorAll('nav a').forEach(link=>link.onclick=event=>{
  event.preventDefault();
  if(link.pathname===location.pathname||!editor.canLeave()||!plugins.canLeave())return;
  history.pushState(null,'',link.pathname);
  void route();
});
window.onpopstate=()=>{
  if(!editor.canLeave()||!plugins.canLeave()){
    history.pushState(null,'',lastPath);
    return;
  }
  void route();
};
window.addEventListener('beforeunload',event=>{
  if(editor.isDirty()||plugins.isDirty()){event.preventDefault();event.returnValue='';}
});
void route();
