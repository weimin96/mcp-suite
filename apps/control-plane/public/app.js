import {catalogEditor} from '/assets/catalog.js';
const $=id=>document.getElementById(id),labels={modra:'Modra',cesium:'Cesium',openlayers:'OpenLayers'};
let products=[],secret='',timer,lastPath=location.pathname,viewEpoch=0;
const text=(tag,value)=>Object.assign(document.createElement(tag),{textContent:value});
const formError=e=>{$('status').textContent=e.message||'请求失败'};
const reset=()=>{viewEpoch++;secret='';products=[];editor.close();$('catalog-link').hidden=$('catalog').hidden=true;clearInterval(timer);$('token').value='';$('plain').value='';$('issued').hidden=true;$('login').hidden=false;$('keys').hidden=$('monitor').hidden=$('signout').hidden=true;$('records').replaceChildren();$('runtimes').replaceChildren();};
async function api(path,method='GET',payload,credential=secret){
  const r=await fetch(path,{method,cache:'no-store',headers:{authorization:'Bearer '+credential,...(payload?{'content-type':'application/json'}:{})},body:payload?JSON.stringify(payload):undefined});
  const b=await r.json().catch(()=>({}));if(!r.ok){if(r.status===401&&credential===secret)reset();throw new Error(b.error||'请求失败');}return b;
}
function boxes(root,values,disabled=false){
  root.replaceChildren();for(const p of products){const l=document.createElement('label'),c=document.createElement('input');c.type='checkbox';c.value=p;c.checked=values.includes(p);c.disabled=disabled;l.append(c,labels[p]);root.append(l);}
}
const editor=catalogEditor($('catalog'),api,formError);
const choices=root=>[...root.querySelectorAll('input:checked')].map(i=>i.value);
function reveal(raw,epoch){if(!secret||epoch!==viewEpoch||$('keys').hidden)return false;$('plain').value=raw;$('issued').hidden=false;return true;}
function action(label,fn){const b=text('button',label);b.onclick=async()=>{b.disabled=true;$('status').textContent='';try{await fn();}catch(e){formError(e);}finally{b.disabled=false;}};return b;}
async function keys(){
  const identity=secret,records=await api('/api/admin/keys');if(!identity||identity!==secret)return;
  const box=$('records');box.replaceChildren();
  if(!records.length){box.append(text('p','暂无 API Key'));return;}
  for(const r of records.slice().reverse()){
    const a=document.createElement('article');a.append(text('h3',r.name),text('p',r.keyHint+' · '+(r.enabled?'已启用':'已禁用')),text('code','Space '+r.spaceId));
    const grants=document.createElement('fieldset');grants.append(text('legend','产品授权'));const checks=document.createElement('div');boxes(checks,r.grants,!r.enabled);grants.append(checks);a.append(grants);
    if(r.enabled){a.append(action('保存授权',async()=>{await api('/api/admin/keys/'+r.id+'/grants','PATCH',{grants:[...choices(checks),...r.grants.filter(p=>!products.includes(p))]});await keys();}),action('轮换',async()=>{if(!confirm('轮换后原 Key 将失效，Space 保留。继续？'))return;const epoch=viewEpoch,k=await api('/api/admin/keys/'+r.id+'/rotate','POST');if(reveal(k.key,epoch))await keys();}),action('禁用',async()=>{if(!confirm('禁用此 Key？'))return;await api('/api/admin/keys/'+r.id,'DELETE');await keys();}));}box.append(a);
  }
}
async function monitor(){
  const identity=secret,{runtimes}=await api('/api/admin/monitor');if(!identity||identity!==secret)return;const root=$('runtimes');root.replaceChildren();
  for(const r of runtimes.filter(r=>products.includes(r.product))){const a=document.createElement('article'),state={reachable:'在线',unavailable:'无有效心跳',unconfigured:'未配置'}[r.state]??r.state;
    a.append(text('h3',labels[r.product]+' · '+state),text('p','MCP 会话 '+(r.mcpSessions??'未知')+'　Viewer '+(r.viewerConnected??'未知')+'　就绪 '+(r.viewerReady??'未知')+'　在途请求 '+(r.inFlightRequests??'未知')),text('small','最近心跳：'+(r.lastHeartbeatAt?new Date(r.lastHeartbeatAt).toLocaleString():'未收到')));
    for(const i of r.instances)a.append(text('p','实例 '+i.instanceId));root.append(a);
  }
}
async function route(){
  viewEpoch++;clearInterval(timer);editor.close();$('status').textContent='';const mon=location.pathname==='/admin/monitor',cat=location.pathname==='/admin/default-layers';
  document.querySelectorAll('nav a').forEach(a=>{if(a.pathname===(cat?'/admin/default-layers':mon?'/admin/monitor':'/admin/keys'))a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');});
  if(!secret)return;
  if(lastPath!==location.pathname){$('plain').value='';$('issued').hidden=true;}lastPath=location.pathname;
  $('keys').hidden=mon||cat;$('monitor').hidden=!mon;$('catalog').hidden=!cat;$('login').hidden=true;$('signout').hidden=false;
  if(cat){await editor.open(products.filter(p=>p==='cesium'||p==='openlayers'));return;}
  if(mon){const epoch=viewEpoch;await monitor();if(epoch!==viewEpoch||!secret)return;timer=setInterval(()=>monitor().catch(formError),10000);}else await keys();
}
$('login').onsubmit=async e=>{e.preventDefault();const v=$('token').value;try{const result=await api('/api/admin/products','GET',undefined,v);products=result.products;secret=v;boxes($('grants'),products.slice(0,1));$('create').querySelector('button').disabled=!products.length;$('catalog-link').hidden=!products.some(p=>p==='cesium'||p==='openlayers');$('token').value='';await route();}catch(err){formError(err);}};
$('create').onsubmit=async e=>{e.preventDefault();const b=e.submitter;if(b)b.disabled=true;try{const epoch=viewEpoch,{key}=await api('/api/admin/keys','POST',{name:$('name').value,grants:choices($('grants'))});if(reveal(key,epoch)){$('name').value='';await keys();}}catch(err){formError(err);}finally{if(b)b.disabled=false;}};
$('dismiss').onclick=()=>{$('plain').value='';$('issued').hidden=true;};$('signout').onclick=()=>{reset();$('status').textContent='';};
$('refresh').onclick=()=>monitor().catch(formError);
document.querySelectorAll('nav a').forEach(a=>a.onclick=e=>{e.preventDefault();if(a.pathname===location.pathname||!editor.canLeave())return;history.pushState(null,'',a.pathname);route().catch(formError);});
window.onpopstate=()=>{if(!editor.canLeave()){history.pushState(null,'',lastPath);return;}route().catch(formError);};
window.addEventListener('beforeunload',e=>{if(editor.isDirty()){e.preventDefault();e.returnValue='';}});route().catch(formError);
