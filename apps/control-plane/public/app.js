import {catalogEditor} from '/assets/catalog.js';
import {latestRead} from './latest-read.js';

const $=id=>document.getElementById(id);
const labels={modra:'Modra',cesium:'Cesium',openlayers:'OpenLayers'};
const text=(tag,value)=>Object.assign(document.createElement(tag),{textContent:value});
const formError=error=>{$('status').textContent=error.message||'请求失败';};
let session,view,login;
let lastPath=location.pathname;

const hasView=scope=>!!scope&&view===scope&&session===scope.session;
function hideIssued(){
  $('plain').value='';
  $('issued').hidden=true;
}
function leaveView(){
  const previous=view;
  view=undefined;
  clearTimeout(previous?.timer);
  previous?.read?.abort();
  editor.close();
  hideIssued();
  $('records').replaceChildren();
  $('runtimes').replaceChildren();
}
function reset(){
  session=undefined;
  leaveView();
  login?.abort();
  login=undefined;
  $('catalog-link').hidden=$('catalog').hidden=true;
  $('token').value='';
  $('login').hidden=false;
  $('keys').hidden=$('monitor').hidden=$('signout').hidden=true;
}
async function api(path,{credential,method='GET',payload,signal}){
  const response=await fetch(path,{method,signal,cache:'no-store',headers:{
    authorization:'Bearer '+credential,...(payload?{'content-type':'application/json'}:{}),
  },body:payload?JSON.stringify(payload):undefined});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw Object.assign(new Error(data.error||'请求失败'),{status:response.status});
  return data;
}
async function request(scope,path,method='GET',payload,signal){
  try{
    return await api(path,{credential:scope.session.credential,method,payload,signal});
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
function renderMonitor(scope,runtimes){
  const root=$('runtimes');
  root.replaceChildren();
  for(const runtime of runtimes.filter(r=>scope.session.products.includes(r.product))){
    const article=document.createElement('article');
    const state={reachable:'在线',unavailable:'无有效心跳',unconfigured:'未配置'}[runtime.state]??runtime.state;
    article.append(
      text('h3',labels[runtime.product]+' · '+state),
      text('p','MCP 会话 '+(runtime.mcpSessions??'未知')+'　Viewer '+(runtime.viewerConnected??'未知')+'　就绪 '+(runtime.viewerReady??'未知')+'　在途请求 '+(runtime.inFlightRequests??'未知')),
      text('small','最近心跳：'+(runtime.lastHeartbeatAt?new Date(runtime.lastHeartbeatAt).toLocaleString():'未收到'))
    );
    for(const instance of runtime.instances)article.append(text('p','实例 '+instance.instanceId));
    root.append(article);
  }
}
async function refresh(scope){
  if(!hasView(scope)||scope.page==='catalog')return;
  clearTimeout(scope.timer);
  const read=latestRead(scope,()=>hasView(scope));
  const monitoring=scope.page==='monitor';
  try{
    const data=await request(scope,monitoring?'/api/admin/monitor':'/api/admin/keys','GET',undefined,read.signal);
    if(!read.active())return;
    if(monitoring){
      renderMonitor(scope,data.runtimes);
      $('status').textContent='';
    }else renderKeys(scope,data);
  }catch(error){
    if(read.active())formError(error);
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
  const page=lastPath==='/admin/monitor'?'monitor':lastPath==='/admin/default-layers'?'catalog':'keys';
  const path={monitor:'/admin/monitor',catalog:'/admin/default-layers',keys:'/admin/keys'}[page];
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
  $('login').hidden=true;
  $('signout').hidden=false;
  if(page==='catalog'){
    try{await editor.open(session.products.filter(p=>p==='cesium'||p==='openlayers'));}
    catch(error){if(hasView(scope))formError(error);}
  }else await refresh(scope);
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
document.querySelectorAll('nav a').forEach(link=>link.onclick=event=>{
  event.preventDefault();
  if(link.pathname===location.pathname||!editor.canLeave())return;
  history.pushState(null,'',link.pathname);
  void route();
});
window.onpopstate=()=>{
  if(!editor.canLeave()){
    history.pushState(null,'',lastPath);
    return;
  }
  void route();
};
window.addEventListener('beforeunload',event=>{
  if(editor.isDirty()){event.preventDefault();event.returnValue='';}
});
void route();
