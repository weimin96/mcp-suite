import {element,text,button,status,message,run} from './ui.js';

import {isConflict} from './state.js';

export async function loadConfig(state,detail,fields){
  const root=detail.config;
  const active=()=>state.active(detail);
  const read=state.read('config',detail);
  const output=status();
  root.replaceChildren(text('h4','配置'),output);
  message(output,'正在加载配置…');
  try{
    const data=await detail.api.config(read.signal);
    if(!read.active())return;
    if(!data.values||!Array.isArray(data.secrets))throw new Error('接口未返回插件配置');
    message(output,'');
    const form=element('form',{autocomplete:'off'});
    const settings=element('fieldset');
    const entries=fields.map(field=>configEntry(field,data));
    const save=element('button',{textContent:'保存配置'});
    detail.dirty=()=>entries.some(entry=>entry.dirty());
    settings.append(...entries.map(entry=>entry.node),save);
    form.append(settings);
    form.onsubmit=event=>{
      event.preventDefault();
      void run(state,save,output,async()=>{
        const values=Object.fromEntries(entries.map(entry=>entry.patch()).filter(Boolean));
        if(!Object.keys(values).length){
          message(output,'没有修改');
          return;
        }
        settings.disabled=true;
        try{
          await detail.api.configure(values);
          if(!active())return;
          for(const entry of entries)entry.commit(values);
          message(output,'配置已保存');
          await state.afterWrite(detail,'配置已保存');
        }finally{settings.disabled=false;}
      },detail);
    };
    root.append(form);
  }catch(error){
    if(!read.active())return;
    if(isConflict(error)){state.conflict(detail);return;}
    message(output,'配置加载失败：'+error.message);
    root.append(button('重试',()=>void loadConfig(state,detail,fields)));
  }finally{read.finish();}
}

function configEntry(field,data){
  const {key,type,label=key,required}=field;
  const secret=type==='secret';
  let stored=secret?data.secrets.includes(key):Object.hasOwn(data.values,key);
  const choices=field.options??(type==='boolean'?[true,false]:undefined);
  const selectable=!!choices;
  const input=selectable?element('select'):element('input',{
    type:secret?'password':type==='number'?'number':'text',
    autocomplete:secret?'new-password':'off',
  });
  if(selectable){
    input.append(element('option',{value:'',textContent:'请选择'}));
    choices.forEach((choice,index)=>{
      const label=typeof choice==='boolean'?(choice?'是':'否'):String(choice);
      input.append(element('option',{value:String(index),textContent:label}));
    });
  }else if(type==='number'){
    input.step='any';
    if(typeof field.min==='number')input.min=field.min;
    if(typeof field.max==='number')input.max=field.max;
  }else input.maxLength=4096;

  function setInput(value){
    if(selectable){
      const index=choices.indexOf(value);
      input.value=index<0?'':String(index);
    }else input.value=value??'';
  }

  setInput(secret?undefined:stored?data.values[key]:field.default);
  let initial=input.value;
  const setting=element('div',{className:'plugin-setting'});
  const title=text('label',label+(required?'（必填）':''));
  title.append(input);
  const secretStatus=text('p','');
  const clearLabel=text('label','清除');
  const clear=element('input',{type:'checkbox'});
  clear.onchange=()=>{input.disabled=clear.checked;};
  clearLabel.prepend(clear);
  clear.setAttribute('aria-label','清除'+label);
  const reflect=()=>{
    clearLabel.hidden=required||!stored;
    if(secret){
      secretStatus.textContent=stored?'已配置':'未配置';
      input.placeholder=stored?'留空不修改':'';
    }
  };
  setting.append(title);
  if(secret)setting.append(secretStatus);
  setting.append(clearLabel);
  reflect();

  return {
    node:setting,
    dirty:()=>clear.checked||input.value!==initial,
    patch(){
      if(clear.checked)return [key,null];
      if(input.value===initial)return undefined;
      if((selectable||type==='number'||required)&&input.value===''){
        throw new Error('请填写'+label+(required?'':'，或选择清除'));
      }
      const value=selectable?choices[Number(input.value)]:type==='number'?input.valueAsNumber:input.value;
      return [key,value];
    },
    commit(values){
      if(!Object.hasOwn(values,key))return;
      const value=values[key];
      stored=value!==null;
      clear.checked=false;
      input.disabled=false;
      setInput(secret?undefined:stored?value:field.default);
      initial=input.value;
      reflect();
    },
  };
}
