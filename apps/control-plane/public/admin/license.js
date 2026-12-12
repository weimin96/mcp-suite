import {element,text,button,status,message,run} from './ui.js';

export async function loadLicense(state){
  const output=state.parts.license;
  const read=state.read('license');
  try{
    const result=await state.api.license(read.signal);
    if(!read.active())return;
    state.parts['license-renew'].hidden=!result.renewable;
    const label={development:'开发模式',licensed:'已授权',invalid:'许可无效'}[result.mode]??'未知';
    output.replaceChildren(text('strong',label));
    if(result.customer)output.append(text('p','客户：'+result.customer));
    if(result.installationId)output.append(text('p','安装 ID：'+result.installationId));
    if(result.expiresAt)output.append(text('p','有效期：'+new Date(result.expiresAt).toLocaleString()));
    if(result.reason)output.append(text('p',result.reason));
  }catch(error){if(read.active())message(output,'许可状态获取失败：'+error.message);}
  finally{read.finish();}
}

export function connectLicense(state){
  const {parts}=state;
  parts['license-refresh'].onclick=()=>void loadLicense(state);
  parts['license-renew'].onsubmit=event=>{
    event.preventDefault();
    const file=parts['license-file'].files[0];
    if(!file)return;
    void run(state,event.submitter,parts['license-status'],async()=>{
      if(file.size>128*1024)throw Error('许可文件超过大小限制');
      const payload=JSON.parse(await file.text());
      if(!state.active())return;
      await state.api.renew(payload);
      if(!state.active())return;
      parts['license-file'].value='';
      message(parts['license-status'],'许可已更新');
      await loadLicense(state);
      await state.refresh();
    });
  };
  void loadLicense(state);
}
