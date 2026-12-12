export const text=(tag,value)=>Object.assign(document.createElement(tag),{textContent:value});
export const element=(tag,props)=>Object.assign(document.createElement(tag),props);
export const button=(label,run)=>element('button',{type:'button',textContent:label,onclick:run});
export const status=()=>element('p',{role:'status'});
export const message=(output,value)=>{output.textContent=value;};
export const nameOf=manifest=>manifest.name||manifest.id;

export async function run(state,control,output,task,detail){
  if(!state.active(detail)||!control||control.disabled)return;
  control.disabled=true;
  message(output,'');
  try{
    if(detail&&state.dirty()&&!detail.config.contains(control))throw Error('请先保存配置或放弃修改');
    if(detail)await state.transaction(detail,task);
    else await task();
  }catch(error){
    if(state.active(detail)&&output.isConnected)message(output,error.message||'请求失败');
  }finally{
    if(control.isConnected)control.disabled=false;
  }
}
