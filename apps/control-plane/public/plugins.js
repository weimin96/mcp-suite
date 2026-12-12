import {latestRead} from './latest-read.js';

const pluginPath='/api/admin/plugins';
const keyPath='/api/admin/plugin-keys';
const manifestLimit=16*1024;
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

export function pluginAdmin(root,text){
  let current;
  const element=(tag,props)=>Object.assign(document.createElement(tag),props);
  const button=(label,run)=>element('button',{type:'button',textContent:label,onclick:run});
  const status=()=>element('p',{role:'status'});
  const message=(output,value)=>{output.textContent=value;};
  const nameOf=manifest=>manifest.name||manifest.id;
  const endpoint=id=>pluginPath+'/'+encodeURIComponent(id);
  const listOf=data=>{
    const records=Array.isArray(data)?data:data.records;
    if(!Array.isArray(records))throw new Error('接口未返回记录列表');
    return records;
  };

  async function run(state,control,output,task){
    if(current!==state||control.disabled)return;
    control.disabled=true;
    message(output,'');
    try{await task();}
    catch(error){if(current===state)message(output,error.message||'请求失败');}
    finally{control.disabled=false;}
  }

  function copyAddress(state,path,label){
    const row=element('div',{className:'plugin-address'});
    const url=new URL(path,location.origin).href;
    const input=element('input',{value:url,readOnly:true,ariaLabel:label});
    const output=status();
    const copy=button('复制',async()=>{
      try{
        await navigator.clipboard.writeText(url);
        if(current===state)message(output,'已复制');
      }catch{
        if(current!==state)return;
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

  function renderGrants(state){
    const {grants}=state.parts;
    const selected=new Set([...grants.querySelectorAll('input:checked')].map(input=>input.value));
    const eligible=state.records;
    grants.replaceChildren(...eligible.map(({manifest})=>{
      const label=text('label',nameOf(manifest));
      label.prepend(element('input',{type:'checkbox',value:manifest.id,checked:selected.has(manifest.id)}));
      return label;
    }));
    if(!eligible.length)grants.append(text('p','暂无可授权的插件'));
    state.parts['key-form'].querySelector('button').disabled=!eligible.length||state.creatingKey||!state.parts.issued.hidden;
  }

  function renderList(state,revealDetail=false){
    const {list,detail}=state.parts;
    list.replaceChildren(...state.records.map(record=>{
      const {manifest}=record;
      const item=element('li');
      const select=button(nameOf(manifest),()=>{
        if(state.detail?.id===manifest.id)return;
        selectDetail(state,record);
        for(const entry of list.querySelectorAll('button'))entry.setAttribute('aria-pressed',String(entry===select));
        if(matchMedia('(max-width: 650px)').matches){
          detail.querySelector('h3').focus();
        }
      });
      select.setAttribute('aria-pressed',String(state.detail?.id===manifest.id));
      select.setAttribute('aria-controls','plugin-details');
      item.append(select,text('small',observedLabels[record.observedState]??record.observedState??'未知'));
      return item;
    }));
    const record=state.records.find(({manifest})=>manifest.id===state.detail?.id);
    if(record)renderDetails(state,state.detail,record);
    else if(revealDetail&&state.records.length)selectDetail(state,state.records[0]);
    else{
      state.detail?.configRead.read?.abort();
      state.detail=undefined;
      detail.hidden=true;
      detail.replaceChildren();
    }
  }

  async function refreshPlugins(state){
    const output=state.parts.status;
    const read=latestRead(state.pluginRead,()=>current===state);
    message(output,'正在加载插件…');
    try{
      const records=listOf(await state.request(pluginPath,'GET',undefined,read.signal));
      if(!read.active())return;
      const initial=!state.records.length&&!state.detail;
      state.records=records;
      if(state.selectId){
        const selected=records.find(({manifest})=>manifest.id===state.selectId);
        if(selected)selectDetail(state,selected);
        state.selectId=undefined;
      }
      renderList(state,initial);
      renderGrants(state);
      message(output,records.length?'':'暂无插件');
    }catch(error){
      if(read.active())message(output,(state.records.length?'刷新失败：':'插件列表加载失败：')+error.message);
    }finally{read.finish();}
  }

  function selectDetail(state,record){
    state.detail?.configRead.read?.abort();
    const panel=state.parts.detail;
    const heading=element('h3',{tabIndex:-1});
    const info=element('div');
    const actions=element('div',{className:'plugin-actions'});
    const output=status();
    const config=element('section');
    const links=element('div');
    const definition=element('details');
    const manifest=text('pre',JSON.stringify(record.manifest,null,2));
    definition.append(text('summary','Manifest'),manifest);
    const detail={id:record.manifest.id,heading,info,actions,output,config,links,manifest,configRead:{},busy:false};
    state.detail=detail;
    panel.replaceChildren(heading,info,actions,output,links,config,definition);
    panel.hidden=false;
    renderDetails(state,detail,record);
    if(record.manifest.capabilities.includes('mcp')){
      links.append(copyAddress(state,'/mcp/'+encodeURIComponent(detail.id),'插件 MCP 地址'));
    }
    if(record.manifest.capabilities.includes('app'))renderApplication(state,detail);
    if(record.manifest.config?.length)void loadConfig(state,detail,record.manifest.config);
  }

  function renderDetails(state,detail,record){
    const {manifest,desiredState,observedState,lastError,checkedAt}=record;
    const id=endpoint(detail.id);
    const enabled=desiredState==='enabled';
    detail.heading.textContent=nameOf(manifest);
    detail.manifest.textContent=JSON.stringify(manifest,null,2);
    const meta=text('p',manifest.id+' · '+manifest.version+' · '+manifest.capabilities.map(value=>value==='app'?'应用':'MCP').join(' / '));
    const runtime=text('p','期望状态：'+(enabled?'启用':'停用')+'　运行状态：'+(observedLabels[observedState]??observedState??'未知'));
    detail.info.replaceChildren(meta,runtime);
    if(checkedAt){
      const date=new Date(checkedAt);
      detail.info.append(text('p','最近检查：'+(Number.isNaN(date.getTime())?checkedAt:date.toLocaleString())));
    }
    if(lastError)detail.info.append(element('p',{className:'plugin-error',textContent:'最近错误：'+lastError}));

    const operate=(label,task)=>button(label,event=>{
      if(detail.busy)return;
      void run(state,event.currentTarget,detail.output,async()=>{
        detail.busy=true;
        for(const control of detail.actions.querySelectorAll('button'))control.disabled=true;
        try{
          await task();
          if(current===state)await refreshPlugins(state);
        }finally{
          detail.busy=false;
          const latest=state.records.find(item=>item.manifest.id===detail.id);
          if(current===state&&state.detail===detail&&latest)renderDetails(state,detail,latest);
        }
      });
    });
    const toggle=operate(enabled?'停用':'启用',()=>state.request(id+'/desired-state','PUT',{desiredState:enabled?'disabled':'enabled'}));
    const restart=operate('重启',async()=>{
      await state.request(id+'/restart','POST');
      if(current===state&&state.detail===detail)message(detail.output,'已请求重启');
    });
    const unregister=operate('注销',async()=>{
      if(confirm('注销插件 '+nameOf(manifest)+'？业务数据将保留。'))await state.request(id,'DELETE');
    });
    toggle.disabled=detail.busy;
    restart.disabled=!enabled||detail.busy;
    unregister.disabled=desiredState!=='disabled'||['ready','starting','stopping'].includes(observedState)||detail.busy;
    detail.actions.replaceChildren(toggle);
    if(manifest.runtime.kind==='container')detail.actions.append(restart);
    detail.actions.append(unregister);
    if(unregister.disabled&&!detail.busy)detail.actions.append(text('span','停用后可注销'));
  }

  function renderApplication(state,detail){
    const output=status();
    const active=()=>current===state&&state.detail===detail;
    const entry=button('重试获取应用链接',()=>void load());
    async function load(){
      entry.hidden=true;
      message(output,'正在获取应用链接…');
      try{
        const {url}=await state.request(endpoint(detail.id)+'/application');
        if(!active())return;
        const href=safeApplicationUrl(url,location.origin);
        const link=element('a',{href,target:'_blank',rel:'noopener noreferrer',textContent:'打开应用（新标签页）'});
        entry.replaceWith(link);
        message(output,'');
      }catch(error){
        if(!active())return;
        message(output,'应用链接加载失败：'+error.message);
        entry.hidden=false;
      }
    }
    detail.links.append(entry,output);
    void load();
  }

  async function loadConfig(state,detail,fields){
    const root=detail.config;
    const active=()=>current===state&&state.detail===detail;
    const read=latestRead(detail.configRead,active);
    const output=status();
    root.replaceChildren(text('h4','配置'),output);
    message(output,'正在加载配置…');
    try{
      const data=await state.request(endpoint(detail.id)+'/config','GET',undefined,read.signal);
      if(!read.active())return;
      if(!data.values||!Array.isArray(data.secrets))throw new Error('接口未返回插件配置');
      message(output,'');
      const form=element('form',{autocomplete:'off'});
      const settings=element('fieldset');
      const entries=fields.map(field=>configEntry(field,data));
      const save=element('button',{textContent:'保存配置'});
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
            await state.request(endpoint(detail.id)+'/config','PUT',{values});
            if(!active())return;
            for(const entry of entries)entry.commit(values);
            message(output,'配置已保存');
          }finally{settings.disabled=false;}
        });
      };
      root.append(form);
    }catch(error){
      if(!read.active())return;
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

  async function refreshKeys(state){
    const {keys,'keys-status':output,'key-form':form}=state.parts;
    const read=latestRead(state.keyRead,()=>current===state);
    message(output,'正在加载密钥…');
    try{
      const records=listOf(await state.request(keyPath,'GET',undefined,read.signal));
      if(!read.active())return;
      keys.replaceChildren(...records.map(record=>{
        const row=element('article');
        const revoked=record.enabled===false||record.revokedAt;
        row.append(text('h3',record.name));
        if(record.keyHint||revoked)row.append(text('p',[record.keyHint,revoked?'已撤销':''].filter(Boolean).join(' · ')));
        row.append(text('p','授权：'+(record.grants.join('、')||'无')));
        if(!revoked){
          const error=status();
          row.append(button('撤销',event=>void run(state,event.currentTarget,error,async()=>{
            if(!confirm('撤销密钥 '+record.name+'？该密钥将立即失效。'))return;
            await state.request(keyPath+'/'+encodeURIComponent(record.id),'DELETE');
            if(current===state)await refreshKeys(state);
          })),error);
        }
        return row;
      }));
      form.hidden=false;
      message(output,records.length?'':'暂无插件访问密钥');
    }catch(error){
      if(read.active())message(output,'密钥列表加载失败：'+error.message);
    }finally{read.finish();}
  }

  function revealKey(state,key){
    const {issued,'key-form':form}=state.parts;
    const label=text('label','新密钥（仅显示一次）');
    const input=element('input',{value:key,readOnly:true,autocomplete:'off'});
    label.append(input);
    issued.replaceChildren(label,button('已保存，隐藏',()=>{
      input.value='';
      issued.replaceChildren();
      issued.hidden=true;
      renderGrants(state);
      form.querySelector('button').focus();
    }));
    issued.hidden=false;
    input.focus();
    input.select();
  }

  function open(request){
    close();
    const template=document.getElementById('plugin-admin-template');
    root.append(template.content.cloneNode(true));
    const parts=Object.fromEntries([...root.querySelectorAll('[data-part]')].map(node=>[node.dataset.part,node]));
    const controller=new AbortController();
    const state={
      controller,parts,records:[],pluginRead:{},keyRead:{},creatingKey:false,
      request:(path,method='GET',payload,signal)=>request(path,method,payload,
        signal?AbortSignal.any([signal,controller.signal]):controller.signal),
    };
    current=state;
    parts.detail.id='plugin-details';
    parts.mcp.append(copyAddress(state,'/mcp','聚合 MCP 地址'));
    parts.refresh.onclick=()=>void refreshPlugins(state);
    parts['keys-refresh'].onclick=()=>void refreshKeys(state);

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
        if(current!==state||parts.file.files[0]!==file)return;
        parts.manifest.value=contents;
        message(parts['add-status'],'');
      }catch(error){
        if(current===state&&parts.file.files[0]===file)message(parts['add-status'],error.message);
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
        await state.request(pluginPath,'POST',manifest);
        if(current!==state)return;
        parts.manifest.value='';
        parts['add-form'].hidden=true;
        parts.add.setAttribute('aria-expanded','false');
        state.selectId=manifest.id;
        await refreshPlugins(state);
      });
    };
    parts['key-form'].onsubmit=event=>{
      event.preventDefault();
      if(state.creatingKey||!parts.issued.hidden)return;
      const save=event.submitter;
      void run(state,save,parts['key-form-status'],async()=>{
        const grants=[...parts.grants.querySelectorAll('input:checked')].map(input=>input.value);
        if(!grants.length)throw new Error('请至少选择一个插件');
        const keyName=parts['key-name'];
        const grantFields=parts.grants.closest('fieldset');
        state.creatingKey=true;
        keyName.disabled=grantFields.disabled=true;
        try{
          const {key}=await state.request(keyPath,'POST',{name:keyName.value,grants});
          if(current!==state)return;
          if(typeof key!=='string'||!key)throw new Error('接口未返回密钥明文');
          revealKey(state,key);
          keyName.value='';
          for(const input of parts.grants.querySelectorAll('input:checked'))input.checked=false;
          await refreshKeys(state);
        }finally{
          state.creatingKey=false;
          keyName.disabled=grantFields.disabled=false;
        }
      }).finally(()=>{if(current===state)renderGrants(state);});
    };
    void refreshPlugins(state);
    void refreshKeys(state);
  }

  function close(){
    current?.controller.abort();
    current=undefined;
    for(const input of root.querySelectorAll('input[type=password], [data-part=issued] input'))input.value='';
    root.replaceChildren();
  }

  return {open,close};
}
