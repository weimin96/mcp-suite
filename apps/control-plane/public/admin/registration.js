import {run,message} from './ui.js';

const manifestLimit=16*1024;
export function connectRegistration(state){
  const {parts}=state;
  parts['signed-import'].onsubmit=event=>{
    event.preventDefault();
    const file=parts['signed-file'].files[0];
    if(!file)return;
    void run(state,event.submitter,parts['signed-status'],async()=>{
      const result=await state.api.importPackage(file);
      if(!state.active())return;
      parts['signed-file'].value='';
      message(parts['signed-status'],'已导入 '+result.id+' · '+result.version);
      await state.refresh({selectId:result.id});
    });
  };
  parts.add.onclick=()=>{
    const form=parts['add-form'];
    form.hidden=!form.hidden;
    parts.add.setAttribute('aria-expanded',String(!form.hidden));
    if(!form.hidden)parts.manifest.focus();
  };
  parts.file.onchange=async()=>{
    const file=parts.file.files[0];
    if(!file)return;
    try{
      if(file.size>manifestLimit)throw new Error('Manifest 文件不能超过 16 KB');
      const contents=await file.text();
      if(!state.active()||parts.file.files[0]!==file)return;
      parts.manifest.value=contents;
      message(parts['add-status'],'');
    }catch(error){
      if(state.active()&&parts.file.files[0]===file)message(parts['add-status'],error.message);
    }finally{
      if(parts.file.files[0]===file)parts.file.value='';
    }
  };
  parts['add-form'].onsubmit=event=>{
    event.preventDefault();
    void run(state,event.submitter,parts['add-status'],async()=>{
      if(new TextEncoder().encode(parts.manifest.value).length>manifestLimit)throw new Error('Manifest 不能超过 16 KB');
      let manifest;
      try{manifest=JSON.parse(parts.manifest.value);}
      catch{throw new Error('请输入有效的 Manifest JSON');}
      if(!manifest||typeof manifest!=='object'||Array.isArray(manifest))throw new Error('Manifest 必须是 JSON 对象');
      await state.api.register(manifest);
      if(!state.active())return;
      parts.manifest.value='';
      parts['add-form'].hidden=true;
      parts.add.setAttribute('aria-expanded','false');
      await state.refresh({selectId:manifest.id});
    });
  };
}
