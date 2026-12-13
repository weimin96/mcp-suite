import {mountAppPreview} from '/assets/plugin-apps.js';

const ticket=location.hash.slice(1);
history.replaceState(null,'','/');
const el=selector=>document.querySelector(selector);
const format=value=>JSON.stringify(value,null,2);
async function request(body){
  const response=await fetch('/session',{method:'POST',redirect:'error',credentials:'omit',
    headers:{authorization:'Bearer '+ticket,'content-type':'application/json'},body:JSON.stringify(body)});
  const data=await response.json();
  if(!response.ok)throw Error(data.error);
  return data;
}
async function mount(){
  const {manifest,tools,server,uiResources}=await request({action:'summary'});
  document.title=el('#title').textContent=manifest.id+' · '+manifest.version;
  el('#runtime').textContent='本地调试 · '+server.name+' · '+tools.length+' 个工具';
  el('#manifest').textContent=format(manifest);
  const select=el('#tool'),args=el('#args'),status=el('#status'),result=el('#result'),invoke=el('#invoke');
  const report=(message,error=false)=>{status.textContent=message;status.dataset.error=String(error);};
  for(const {name} of tools)select.add(new Option(name,name));
  const drafts=new Map();
  select.onchange=()=>{
    const tool=tools[select.selectedIndex];
    el('#schema').textContent=format(tool.inputSchema);
    el('#output').hidden=!tool.outputSchema;
    el('#output pre').textContent=format(tool.outputSchema)??'';
    report('');
    result.textContent='尚未调用';
    args.value=drafts.get(tool.name)??'{}';
  };
  args.oninput=()=>drafts.set(select.value,args.value);
  if(tools.length)select.onchange();
  else{invoke.disabled=true;report('没有可调试的工具');}
  el('#debug').onsubmit=async event=>{
    event.preventDefault();
    if(invoke.disabled)return;
    let input;
    try{input=JSON.parse(args.value);}
    catch{return report('请输入有效的 JSON 参数',true);}
    if(!input||typeof input!=='object'||Array.isArray(input))return report('调用参数必须是 JSON 对象',true);
    select.disabled=args.disabled=invoke.disabled=true;
    result.textContent='';
    report('正在调用…');
    try{
      const {result:reply,elapsedMs}=await request({action:'invoke',tool:select.value,arguments:input});
      result.textContent=format(reply);
      report((reply.isError?'工具返回业务错误':'调用完成')+' · '+elapsedMs+' ms',!!reply.isError);
    }catch(error){report(error.message,true);}
    finally{select.disabled=args.disabled=invoke.disabled=false;}
  };
  if(uiResources.length)mountAppPreview(el('#preview'),{request,active:()=>true,localSession:true});
  el('main').hidden=false;
}
mount().catch(error=>{el('#runtime').textContent=error.message;el('#runtime').dataset.error='true';});
