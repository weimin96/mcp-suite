// Admin preview delegates a single selected tool with explicit human approval.
// The frame receives HTML and tool results, never platform or upstream credentials.
export function mountAppPreview(root,{request,active,localSession=false}){
 const el=(tag,text)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;return node;};
 const heading=el('summary','MCP Apps 预览'),details=el('details');details.append(heading);
 const label=el('label','插件访问密钥'),key=el('input');key.type='password';key.autocomplete='off';label.append(key);
 const discover=el('button','发现界面');discover.type='button';
 const select=el('select');select.setAttribute('aria-label','MCP App 工具');select.hidden=true;
 const open=el('button','打开界面');open.type='button';open.hidden=true;
 const status=el('p');status.setAttribute('role','status');
 const approval=el('div');approval.className='plugin-app-approval';approval.hidden=true;
 const stage=el('div');
 if(!localSession)details.append(label);
 details.append(discover,select,open,status,approval,stage);root.append(details);
 let frame,listener,selected,html,credential,epoch=0,busy=false;
 const dispose=()=>{
  epoch++;if(listener)removeEventListener('message',listener);listener=undefined;frame?.remove();frame=undefined;html=undefined;busy=false;discover.disabled=open.disabled=false;approval.replaceChildren();approval.hidden=true;stage.replaceChildren();
 };
 const valid=()=>active()&&details.isConnected&&details.open;
 select.onchange=()=>{dispose();status.textContent='';};
 details.addEventListener('toggle',()=>{if(!details.open){dispose();credential=undefined;key.value='';select.hidden=open.hidden=true;}});
 discover.onclick=async()=>{
  dispose();const generation=epoch;credential=localSession?undefined:key.value;key.value='';
  discover.disabled=true;select.hidden=open.hidden=true;status.textContent='';
  try{
   const result=await request({action:'discover',key:credential});
   if(!valid()||generation!==epoch)return;
   if(!Array.isArray(result.tools)||!result.tools.length){status.textContent='未发现 MCP Apps 界面';credential=undefined;return;}
   select.replaceChildren(...result.tools.map(tool=>{const option=el('option',tool.title);option.value=tool.name;return option;}));select.hidden=open.hidden=false;
  }catch(error){if(valid()&&generation===epoch){status.textContent=error.message;credential=undefined;}}
  finally{if(generation===epoch)discover.disabled=false;}
 };
 open.onclick=async()=>{
  dispose();const generation=epoch;selected=select.value;open.disabled=true;status.textContent='';
  try{
   const result=await request({action:'read',key:credential,tool:selected});
   if(!valid()||generation!==epoch)return;
   html=result.html;
   frame=el('iframe');frame.title='MCP Apps '+selected;frame.sandbox='allow-scripts';frame.referrerPolicy='no-referrer';frame.className='plugin-app-preview';
   const send=message=>{if(valid()&&generation===epoch)frame?.contentWindow.postMessage(message,'*');};
   listener=async event=>{
    if(!valid()||generation!==epoch||event.source!==frame?.contentWindow||event.origin!=='null')return;
    if(event.data?.kind==='ready'){if(typeof html==='string'){send({kind:'load',html});html=undefined;}return;}
    if(event.data?.kind!=='rpc')return;
    const m=event.data.message;
    if(!m||m.jsonrpc!=='2.0'||typeof m.method!=='string')return;
    const id=m.id;
    if(id===undefined)return; // notifications are optional in this limited preview
    if(typeof id!=='string'&&typeof id!=='number')return;
    const reply=(result,error)=>send({kind:'rpc',message:{jsonrpc:'2.0',id,...(error?{error:{code:-32000,message:error}}:{result})}});
    if(m.method==='ui/initialize'){status.textContent='界面已就绪';return reply({protocolVersion:'2026-01-26',hostInfo:{name:'MCP Suite Preview',version:'1.0.0'},hostCapabilities:{serverTools:{}},hostContext:{}});}
    if(m.method==='ping')return reply({});
    if(m.method!=='tools/call'||m.params?.name!==selected||!m.params.arguments||typeof m.params.arguments!=='object'||Array.isArray(m.params.arguments))return reply(null,'此预览仅允许调用已选工具');
    if(busy)return reply(null,'另一个工具调用正在执行');
    const encoded=JSON.stringify(m.params.arguments);
    if(encoded.length>64*1024)return reply(null,'工具参数超过预览限制');
    // Display exactly what will be sent, outside the sandbox. The plugin
    // cannot activate either approval button through its message channel.
    busy=true;
    const title=el('strong','调用 '+selected),parameters=el('pre',JSON.stringify(m.params.arguments,null,2));
    const approve=el('button','执行工具'),deny=el('button','拒绝');
    approve.type=deny.type='button';
    const clear=()=>{approve.disabled=deny.disabled=true;approval.replaceChildren();approval.hidden=true;};
    deny.onclick=()=>{if(generation!==epoch||deny.disabled||!valid())return;clear();busy=false;status.textContent='已拒绝工具调用';reply(null,'用户拒绝调用');};
    approve.onclick=async()=>{
      if(generation!==epoch||approve.disabled||!valid())return;
      clear();
      try{
        const response=await request({action:'call',key:credential,tool:selected,arguments:m.params.arguments});
        if(generation===epoch&&valid())status.textContent=response.result?.isError?'工具返回业务错误':'工具调用完成';
        reply(response.result);
      }catch(error){if(generation===epoch&&valid())status.textContent=error.message;reply(null,error.message);}
      finally{if(generation===epoch)busy=false;}
    };
    approval.replaceChildren(title,parameters,approve,deny);approval.hidden=false;approve.focus();
   };
   addEventListener('message',listener);frame.src='/plugin-app-frame';stage.replaceChildren(frame);
  }catch(error){if(valid()&&generation===epoch)status.textContent=error.message;}
  finally{if(generation===epoch)open.disabled=false;}
 };
 return ()=>{dispose();credential=undefined;key.value='';};
}
