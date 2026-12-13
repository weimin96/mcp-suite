import {element,text,button,status,message,run,nameOf} from './ui.js';
import {registryWindow} from './registry-list.js';
import {managementTag} from './api.js';

export function renderGrants(state){
  const {grants}=state.parts;
  const selected=state.keySelection;
  const eligible=state.records;
  const versions=new Map(eligible.map(record=>[record.manifest.id,managementTag(record)]));
  if([...selected].some(([id,tag])=>versions.get(id)!==tag)){
    selected.clear();
    message(state.parts['key-form-status'],'已选插件发生变更，请重新选择后提交');
  }
  state.grantWindow??=registryWindow(grants,'搜索可授权插件',record=>{
    const {manifest}=record,id=manifest.id,tag=managementTag(record);
    const label=text('label',nameOf(manifest));
    const checkbox=element('input',{type:'checkbox',value:id,checked:selected.has(id)});
    checkbox.onchange=()=>{
      if(checkbox.checked&&selected.size>=32){
        checkbox.checked=false;
        message(state.parts['key-form-status'],'每把密钥最多授权 32 个插件');
        return;
      }
      if(checkbox.checked)selected.set(id,tag);
      else selected.delete(id);
      state.grantWindow.selectionChanged();
      message(state.parts['key-form-status'],'');
    };
    label.prepend(checkbox);
    if(manifest.name&&manifest.name!==id)label.append(text('small',' · '+id));
    return label;
  },{selection:selected,empty:'暂无可授权的插件'});
  state.grantWindow.update(eligible);
  state.parts['key-form'].querySelector(':scope > button').disabled=!eligible.length||state.creatingKey||!state.parts.issued.hidden;
}

export function renderCallGrants(state,detail){
  const {manifest}=detail.record;
  if(!manifest.permissions?.calls?.length)return;
  const root=element('section',{className:'plugin-call-grants'});
  const statusNode=status(),list=element('div'),issued=element('div');
  const select=element('select',{ariaLabel:'调用目标'});
  // Bind both endpoints to what was on screen when the user chose the target.
  const targets=detail.grantTargets;
  for(const id of manifest.permissions.calls){
    const target=targets.get(id);
    const reason=!target?'未登记':target.manifest.runtime.identity==='scoped-v2'?'不支持服务授权':
      !target.manifest.capabilities.includes('mcp')?'未提供 MCP':'';
    select.append(element('option',{value:id,textContent:reason?id+'（'+reason+'）':id,disabled:!!reason}));
  }
  const toolInput=element('input',{ariaLabel:'工具范围'});
  const mode=element('select',{ariaLabel:'凭据模式'});
  if(manifest.runtime.kind==='container')mode.append(element('option',{value:'workload',textContent:'托管工作负载'}));
  mode.append(element('option',{value:'direct',textContent:'直接调用密钥'}));
  if(manifest.runtime.kind==='remote')mode.append(element('option',{value:'lease',textContent:'外部分发登记凭据（短期租约）'}));
  mode.onchange=()=>{toolInput.placeholder=mode.value==='direct'?'工具名称，逗号分隔；留空为全部':'必填工具名称，逗号分隔';};
  mode.onchange();
  const ttl=element('select',{ariaLabel:'授权有效期'});
  for(const [value,label] of [[3600,'1 小时'],[86400,'24 小时'],[604800,'7 天'],[2592000,'30 天']])
    ttl.append(element('option',{value:String(value),textContent:label}));
  ttl.value='86400';
  let keyInput;
  const hide=()=>{if(keyInput)keyInput.value='';keyInput=undefined;issued.replaceChildren();};
  const load=async()=>{
    const read=state.read('grants',detail);
    try{
      const grants=await detail.api.callGrants(read.signal);
      if(!read.active())return;
      const rows=grants.filter(g=>g.sourceId===detail.id&&g.revokedAt===null&&(!g.expiresAt||Date.parse(g.expiresAt)>Date.now()));
      list.replaceChildren(...rows.map(g=>{
        const row=element('div',{className:'plugin-release-row'}),output=status();
        const revoke=button('撤销',event=>void run(state,event.currentTarget,output,async()=>{
          if(!confirm('撤销调用 '+g.targetId+' 的授权？'))return;
          await detail.api.revoke(g.id);
          hide();if(state.active(detail))await load();
        },detail));
        const facts=element('div');
        const label={workload:'工作负载身份',lease:'短期租约',direct:'直接调用'}[g.mode]??'直接调用';
        facts.append(text('strong',g.targetId));
        if(g.keyHint&&g.keyHint!==label)facts.append(text('small',g.keyHint));
        facts.append(text('small',label+(g.stale?' · 运行代际已失效':'')+' · '+(g.tools?.join('、')??'全部工具')+' · '+(g.expiresAt?new Date(g.expiresAt).toLocaleString():'旧版长期授权')),output);
        row.append(facts,revoke);return row;
      }));
      if(!rows.length)list.append(text('p','暂无调用授权'));
    }catch(error){if(read.active())message(statusNode,error.message);}
    finally{read.finish();}
  };
  const issue=button('创建授权',event=>void run(state,event.currentTarget,statusNode,async()=>{
    const target=targets.get(select.value);
    if(!target||select.selectedOptions[0]?.disabled)throw Error('请选择支持服务授权的目标插件');
    if(keyInput)throw Error('请先保存上一条凭据');
    const tools=toolInput.value.split(',').map(v=>v.trim()).filter(Boolean);
    if(mode.value!=='direct'&&!tools.length)throw Error(mode.value==='lease'?'租约模式必须明确授权工具':'工作负载必须明确授权工具');
    const requestedMode=mode.value;
    const result=await detail.api.grant(target,{mode:requestedMode,ttlSeconds:Number(ttl.value),...(tools.length?{tools}:{})});
    if(!state.active(detail))return;
    if(result?.record?.mode!==requestedMode)throw Error('授权结果与所选凭据模式不一致，请刷新后核对');
    if(requestedMode==='workload'){
      message(statusNode,'工作负载授权已创建');
    }else{
      if(typeof result.key!=='string'||!result.key)throw Error('未返回调用凭据，请核对授权状态');
      keyInput=element('input',{type:'password',value:result.key,readOnly:true,autocomplete:'off',ariaLabel:'调用密钥'});
      const copy=button('复制密钥',async()=>{
        const input=keyInput;
        try{await navigator.clipboard.writeText(input.value);if(keyInput===input)message(statusNode,'已复制');}
        catch{if(keyInput===input){input.type='text';input.focus();input.select();}}
      });
      issued.replaceChildren(text('p',requestedMode==='lease'?'登记凭据（仅显示一次，用于换取短期调用租约）':'调用密钥（仅显示一次）'),keyInput,copy,button('已保存',hide));
    }
    await load();
  },detail));
  issue.disabled=![...select.options].some(option=>!option.disabled);
  root.append(text('h4','跨插件调用权限'),select,mode,toolInput,ttl,issue,statusNode,issued,list);
  detail.links.append(root);
  detail.controller.signal.addEventListener('abort',hide,{once:true});
  void load();
}
async function refreshKeys(state,offset=state.keyOffset??0){
  const {keys,'keys-status':output,'key-form':form}=state.parts;
  const read=state.read('keys');
  message(output,'正在加载密钥…');
  try{
    const page=50;
    const [results,spaces]=await Promise.all([state.api.keys(offset,page+1,read.signal),state.api.spaces(read.signal)]);
    const records=results.slice(0,page);
    if(!read.active())return;
    const selector=state.parts['key-space'],selected=selector.value;
    selector.replaceChildren(element('option',{value:'',textContent:'创建新空间'}),...spaces.map(space=>element('option',{value:space.id,textContent:space.name+' · '+space.id.slice(0,8)})));
    if(spaces.some(space=>space.id===selected))selector.value=selected;
    const spaceNames=new Map(spaces.map(space=>[space.id,space.name]));
    keys.replaceChildren(...records.map(record=>{
      const row=element('article');
      const revoked=record.enabled===false||record.revokedAt;
      row.append(text('h3',record.name));
      if(record.keyHint||revoked)row.append(text('p',[record.keyHint,revoked?'已撤销':''].filter(Boolean).join(' · ')));
      row.append(text('p','空间：'+(spaceNames.get(record.spaceId)??record.spaceId)));
      row.append(text('p','授权：'+(record.grants.join('、')||'无')));
      if(!revoked){
        const error=status();
        row.append(button('撤销',event=>void run(state,event.currentTarget,error,async()=>{
          if(!confirm('撤销密钥 '+record.name+'？该密钥将立即失效。'))return;
          await state.api.revokeKey(record.id);
          if(state.active())await refreshKeys(state);
        })),error);
      }
      return row;
    }));
    state.keyOffset=offset;
    if(offset||results.length>page){
      const prev=button('上一页',()=>void refreshKeys(state,Math.max(0,offset-page)));
      const next=button('下一页',()=>void refreshKeys(state,offset+page));
      prev.disabled=!offset;
      next.disabled=results.length<=page;
      keys.append(prev,text('span','第 '+(Math.floor(offset/page)+1)+' 页 '),next);
    }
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
    form.querySelector(':scope > button').focus();
  }));
  issued.hidden=false;
  input.focus();
  input.select();
}

export function connectKeys(state){
  const {parts}=state;
  state.keySelection=new Map();
  parts['keys-refresh'].onclick=()=>void refreshKeys(state,0);
  parts['key-form'].onsubmit=event=>{
    event.preventDefault();
    if(state.creatingKey||!parts.issued.hidden)return;
    const save=event.submitter??parts['key-form'].querySelector(':scope > button');
    void run(state,save,parts['key-form-status'],async()=>{
      const grants=[...state.keySelection].map(([id,etag])=>({id,etag}));
      if(!grants.length)throw new Error('请至少选择一个插件');
      if(grants.length>32)throw new Error('每把密钥最多授权 32 个插件');
      const keyName=parts['key-name'];
      const grantFields=parts.grants.closest('fieldset');
      state.creatingKey=true;
      const spaceField=parts['key-space'];
      keyName.disabled=grantFields.disabled=spaceField.disabled=true;
      try{
        const {key}=await state.api.issueKey({name:keyName.value,grants,...(spaceField.value?{spaceId:spaceField.value}:{})});
        if(!state.active())return;
        if(typeof key!=='string'||!key)throw new Error('接口未返回密钥明文');
        revealKey(state,key);
        keyName.value='';
        state.keySelection.clear();
        await refreshKeys(state);
      }catch(error){
        if(error.status===412&&state.active()){
          state.keySelection.clear();
          await state.refresh();
          throw Error('插件已变更，未创建密钥。请重新选择后再提交');
        }
        throw error;
      }finally{
        state.creatingKey=false;
        keyName.disabled=grantFields.disabled=spaceField.disabled=false;
      }
    }).finally(()=>{if(state.active())renderGrants(state);});
  };
  void refreshKeys(state);
}
