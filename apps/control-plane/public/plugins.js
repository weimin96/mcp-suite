import {mountAppPreview} from './plugin-apps.js';
import {latestRead} from './latest-read.js';

const pluginPath='/api/admin/plugins';
const keyPath='/api/admin/plugin-keys';
const manifestLimit=16*1024;
const packageJsonLimit=Math.ceil(16*1024*1024*4/3)+16384;
async function importSignedPlugin(state,file){
  if(file.name.toLowerCase().endsWith('.mcpoffline')){
    if(file.size>2*1024*1024*1024+256*1024+12)throw new Error('离线插件包超过大小限制');
    return state.request('/api/admin/plugin-packages/offline','POST',file);
  }
  if(file.size>packageJsonLimit)throw new Error('签名包文件超过大小限制');
  if(file.name.toLowerCase().endsWith('.mcpplug'))return state.request('/api/admin/plugin-packages/archive','POST',file);
  let pkg;try{pkg=JSON.parse(await file.text());}catch{throw new Error('签名包文件不是有效 JSON');}
  if(!pkg||typeof pkg!=='object'||Array.isArray(pkg))throw new Error('签名包必须是 JSON 对象');
  return state.request('/api/admin/plugin-packages','POST',{package:pkg});
}
const observedLabels={
  not_managed:'未托管', ready:'运行中', starting:'启动中', stopping:'停用中', stopped:'已停止', error:'错误',
};
function compareVersions(left,right){
  const parse=value=>{
    const [core,pre='']=value.split('-',2);
    return {core:core.split('+',1)[0].split('.').map(Number),pre:pre.split('+',1)[0].split('.')};
  };
  const a=parse(left),b=parse(right);
  for(let i=0;i<3;i++)if(a.core[i]!==b.core[i])return a.core[i]<b.core[i]?-1:1;
  if(!a.pre[0]&&!b.pre[0])return 0;
  if(!a.pre[0])return 1;
  if(!b.pre[0])return -1;
  for(let i=0;i<Math.max(a.pre.length,b.pre.length);i++){
    if(a.pre[i]===undefined)return -1;
    if(b.pre[i]===undefined)return 1;
    if(a.pre[i]===b.pre[i])continue;
    const an=/^\d+$/.test(a.pre[i]),bn=/^\d+$/.test(b.pre[i]);
    if(an&&bn)return Number(a.pre[i])<Number(b.pre[i])?-1:1;
    if(an!==bn)return an?-1:1;
    return a.pre[i]<b.pre[i]?-1:1;
  }
  return 0;
}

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
    state.detail?.resourceRead?.read?.abort();
    state.detail?.releasesRead?.read?.abort();
      state.detail?.disposePreview?.();
      state.detail?.disposeCallGrants?.();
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
    state.detail?.resourceRead?.read?.abort();
    state.detail?.releasesRead?.read?.abort();
    state.detail?.disposePreview?.();
    state.detail?.disposeCallGrants?.();
    const panel=state.parts.detail;
    const heading=element('h3',{tabIndex:-1});
    const info=element('div');
    const actions=element('div',{className:'plugin-actions'});
    const output=status();
    const config=element('section');
    const resources=element('section',{className:'plugin-resources'});
    const monitor=element('section',{className:'plugin-monitor'});
    const links=element('div');
    const releases=element('section',{className:'plugin-releases'});
    const releaseHeading=text('h4','版本');
    const releaseStatus=status();
    const releaseList=element('div');
    const releaseRefresh=button('刷新版本',()=>void loadReleases(state,detail,record));
    const packageForm=element('form',{autocomplete:'off'});
    const packageFile=element('input',{type:'file',accept:'.mcpoffline,.mcpplug,.json,application/json,application/vnd.mcp-suite.plugin+gzip,application/vnd.mcp-suite.offline',required:true});
    const packageLabel=text('label','签名插件包');
    const packageStatus=status();
    const packageSubmit=element('button',{textContent:'导入签名包'});
    packageLabel.append(packageFile);
    packageForm.append(packageLabel,packageSubmit,packageStatus);
    releases.append(releaseHeading,releaseRefresh,releaseStatus,releaseList,packageForm);
    const definition=element('details');
    const manifest=text('pre',JSON.stringify(record.manifest,null,2));
    definition.append(text('summary','Manifest'),manifest);
    const detail={id:record.manifest.id,heading,info,actions,output,config,resources,monitor,links,releases,releaseStatus,releaseList,releaseRefresh,packageForm,packageFile,packageStatus,packageSubmit,manifest,configRead:{},resourceRead:{},releasesRead:{},busy:false};
    state.detail=detail;
    panel.replaceChildren(heading,info,actions,output,links,config,monitor,resources,releases,definition);
    panel.hidden=false;
    renderDetails(state,detail,record);
    if(record.manifest.capabilities.includes('mcp')){
      links.append(copyAddress(state,'/mcp/'+encodeURIComponent(detail.id),'插件 MCP 地址'));
    }
    if(record.manifest.capabilities.includes('app')&&record.manifest.runtime.identity!=='scoped-v2')renderApplication(state,detail);
    if(record.manifest.capabilities.includes('mcp')){
      detail.disposePreview=mountAppPreview(links,{active:()=>current===state&&state.detail===detail,request:payload=>state.request(endpoint(detail.id)+'/mcp-preview','POST',payload)});
    }
    if(record.manifest.config?.length)void loadConfig(state,detail,record.manifest.config);
    void loadReleases(state,detail,record);
    renderCallGrants(state,detail,record);
    if(record.manifest.runtime.kind==='container')renderMonitor(state,detail);
    renderRuntimeHistory(state,detail);
    if(record.manifest.resources?.services?.length||record.manifest.resources?.storage)void loadResources(state,detail,record);
    packageForm.onsubmit=event=>{
      event.preventDefault();
      const file=packageFile.files[0];
      if(!file)return;
      void run(state,packageSubmit,packageStatus,async()=>{
        const imported=await importSignedPlugin(state,file);
        if(current!==state||state.detail!==detail)return;
        packageFile.value='';
        const result=imported&&typeof imported==='object'?imported:{};
        message(packageStatus,'签名包已导入'+(typeof result.version==='string'?' · '+result.version:''));
        if(typeof result.id==='string')state.selectId=result.id;
        await refreshPlugins(state);
        const selected=state.records.find(item=>item.manifest.id===state.detail?.id);
        if(current===state&&selected&&state.detail)await loadReleases(state,state.detail,selected);
      });
    };
  }

  async function loadReleases(state,detail,record){
    const active=()=>current===state&&state.detail===detail;
    const read=latestRead(detail.releasesRead,active);
    message(detail.releaseStatus,'正在加载版本…');
    detail.releaseList.replaceChildren();
    try{
      const [data,versionState,operation]=await Promise.all([state.request(endpoint(detail.id)+'/releases','GET',undefined,read.signal),state.request(endpoint(detail.id)+'/releases/state','GET',undefined,read.signal),state.request(endpoint(detail.id)+'/releases/upgrade','GET',undefined,read.signal)]);
      if(!read.active())return;
      const releases=Array.isArray(data)?data:data.releases;
      if(!Array.isArray(releases))throw new Error('接口未返回版本列表');
      const currentVersion=record.manifest.version;
      if(!releases.length){message(detail.releaseStatus,'暂无签名版本');return;}
      const previous=versionState.previousVersion;
      detail.releaseList.replaceChildren(...releases.map(item=>{
        if(!item||typeof item.version!=='string')throw new Error('版本记录格式无效');
        const row=element('div',{className:'plugin-release-row'});
        const facts=element('div');
        facts.append(text('strong',item.version+(item.version===currentVersion?' · 当前':'')));
        const metadata=[item.digest&&'SHA-256 '+item.digest,item.signer&&'签名者 '+item.signer,item.createdAt&&new Date(item.createdAt).toLocaleString()].filter(Boolean);
        if(metadata.length)facts.append(text('small',metadata.join(' · ')));
        row.append(facts);
        const direction=compareVersions(item.version,currentVersion);
        if(item.version!==currentVersion){
          const action=item.version===previous?'回滚':direction>0?'升级':'激活';
          const control=button(action==='回滚'?'回滚到此版本':action,event=>void activateRelease(state,detail,item.version,action,event.currentTarget));
          control.disabled=operation?.status==='running';
          row.append(control);
        }
        return row;
      }));
      const labels={running:'升级中',succeeded:'升级成功',rolled_back:'升级失败，已回滚',failed:'升级失败，插件已停用',interrupted:'升级中断，插件已停用'};
      const phases={stopping:'停止旧版本',switching:'切换版本',starting:'等待新版本就绪',rolling_back:'正在回滚'};
      message(detail.releaseStatus,operation?[labels[operation.status],operation.status==='running'?phases[operation.phase]:null,operation.error,operation.checkpoint?'已创建升级恢复点':null].filter(Boolean).join(' · '):'');
    }catch(error){
      if(read.active())message(detail.releaseStatus,'版本加载失败：'+error.message);
    }finally{read.finish();}
  }

  async function activateRelease(state,detail,version,action,control){
    if(!control)return;
    void run(state,control,detail.releaseStatus,async()=>{
      for(const button of detail.releaseList.querySelectorAll('button'))button.disabled=true;
      try{
        const latestRecord=await state.request(endpoint(detail.id),'GET');
        const dataPlan=await state.request(endpoint(detail.id)+'/releases/'+encodeURIComponent(version)+'/data-plan');
        if(current!==state||state.detail!==detail)return;
        if(!dataPlan.automaticAllowed)throw new Error(dataPlan.status==='unknown'?'新旧版本数据结构合同不完整，需建立可信基线':dataPlan.status==='migration_required'?'数据结构不兼容，请先制定专用迁移及恢复流程':'缺少可用的升级恢复点配置');
        if(dataPlan.requiresCheckpoint&&latestRecord.desiredState!=='enabled')throw new Error('数据写入版本变更必须通过带冷备份的自动升级流程');
        if(latestRecord.desiredState==='enabled'&&latestRecord.observedState==='ready'){
          if(!confirm('切换到 '+version+' 将短暂停止服务。确认新旧版本业务数据向后兼容，可安全回滚？'))return;
          message(detail.releaseStatus,'正在停止、切换及检查新版本…');
          try{await state.request(endpoint(detail.id)+'/releases/upgrade','POST',{version,confirmBackwardCompatible:true});}
          catch(error){
            if(current!==state||state.detail!==detail)return;
            await refreshPlugins(state);
            const latest=state.records.find(item=>item.manifest.id===detail.id);
            if(current===state&&state.detail===detail&&latest){
              selectDetail(state,latest);await loadReleases(state,state.detail,latest);
              const operation=await state.request(endpoint(latest.manifest.id)+'/releases/upgrade','GET').catch(()=>null);
              if(current===state&&state.detail?.id===latest.manifest.id&&!operation?.error)message(state.detail.releaseStatus,error.message);
            }
            return;
          }
        }else{
          if(latestRecord.desiredState!=='disabled'||!['stopped','not_managed'].includes(latestRecord.observedState))throw new Error('请等待插件就绪或确认停用后再切换版本');
          await state.request(endpoint(detail.id)+'/releases/activate','POST',{version});
        }
        if(current!==state||state.detail!==detail)return;
        await refreshPlugins(state);
        const latest=state.records.find(item=>item.manifest.id===detail.id);
        if(current===state&&state.detail===detail&&latest){
          selectDetail(state,latest);
          const updated=state.detail;
          await loadReleases(state,updated,latest);
          if(current===state&&state.detail===updated){
            message(updated.releaseStatus,latest.manifest.version===version?'当前版本已更新为 '+version:'操作完成，当前版本：'+latest.manifest.version);
          }
        }
      }finally{
        if(current===state&&state.detail===detail){
          for(const button of detail.releaseList.querySelectorAll('button'))button.disabled=false;
        }
      }
    });
  }

  function renderCatalog(state){
    const output=state.parts.catalog,entries=state.catalogEntries??[];
    const search=state.parts['catalog-search'].value.trim().toLocaleLowerCase();
    const category=state.parts['catalog-category'].value,installed=state.parts['catalog-installed'].value;
    const groups=new Map();
    for(const entry of entries){
      if(category&&!entry.capabilities.includes(category))continue;
      const group=groups.get(entry.id)??[];
      group.push(entry);groups.set(entry.id,group);
    }
    const rows=[];
    for(const versions of groups.values()){
      versions.sort((a,b)=>compareVersions(b.version,a.version));
      const latest=versions[0],currentVersion=latest.installedVersion;
      const update=!!currentVersion&&versions.some(v=>compareVersions(v.version,currentVersion)>0);
      if(installed==='new'&&currentVersion||installed==='installed'&&!currentVersion||installed==='update'&&!update)continue;
      const matches=versions.filter(v=>!search||[v.id,v.name??'',v.version].some(value=>value.toLocaleLowerCase().includes(search)));
      if(!matches.length)continue;
      const row=element('div',{className:'plugin-release-row plugin-market-row'}),facts=element('div'),actions=element('div',{className:'plugin-market-actions'});
      facts.append(text('strong',latest.name??latest.id),text('small',latest.id+' · '+latest.capabilities.map(c=>c==='app'?'Web 应用':'MCP').join(' / ')));
      if(currentVersion)facts.append(text('small','已安装 '+currentVersion+(update?' · 有新版本':'')));
      const select=element('select',{ariaLabel:'选择 '+latest.id+' 版本'});
      for(const version of matches)select.append(element('option',{value:version.version,textContent:version.version+(version.version===currentVersion?'（当前）':'')}));
      const outcome=status();
      const install=button('安装',event=>void run(state,event.currentTarget,outcome,async()=>{
        const entry=matches.find(v=>v.version===select.value);
        if(!entry)return;
        const result=await state.request('/api/admin/plugin-catalog/install','POST',{id:entry.id,version:entry.version,digest:entry.digest});
        if(current!==state)return;
        state.selectId=result.id;
        await refreshPlugins(state);await loadCatalog(state);
      }));
      const updateAction=()=>{install.textContent=select.value===currentVersion?'已安装':currentVersion?'导入版本':'安装';install.disabled=select.value===currentVersion;};
      select.onchange=updateAction;updateAction();
      actions.append(select,install);facts.append(outcome);row.append(facts,actions);rows.push(row);
    }
    if(!rows.length){message(output,entries.length?'未找到符合条件的插件':'仓库暂无插件');return;}
    output.replaceChildren(...rows);
  }

  async function loadCatalog(state){
    const output=state.parts.catalog;
    const read=latestRead(state.catalogRead,()=>current===state);
    try{
      const result=await state.request('/api/admin/plugin-catalog','GET',undefined,read.signal);
      if(!read.active())return;
      state.parts['catalog-filters'].hidden=!result.configured;
      if(!result.configured){message(output,'未配置私有仓库');return;}
      if(!Array.isArray(result.entries))throw new Error('仓库目录无效');
      state.catalogEntries=result.entries;
      renderCatalog(state);
    }catch(error){if(read.active())message(output,'仓库加载失败：'+error.message);}
    finally{read.finish();}
  }

  function renderCallGrants(state,detail,record){
    const targets=record.manifest.permissions?.calls??[];
    if(!targets.length)return;
    const root=element('section',{className:'plugin-call-grants'});
    const statusNode=status(),list=element('div'),issued=element('div');
    const select=element('select',{ariaLabel:'调用目标'});
    for(const target of targets)select.append(element('option',{value:target,textContent:target}));
    const toolInput=element('input',{placeholder:'工具名称，逗号分隔；留空为全部',ariaLabel:'工具范围'});
    const mode=element('select',{ariaLabel:'凭据模式'});
    mode.append(element('option',{value:'direct',textContent:'直接调用密钥（兼容）'}),element('option',{value:'lease',textContent:'运行代际登记凭据（短期租约）'}));
    mode.onchange=()=>{toolInput.placeholder=mode.value==='lease'?'必填工具名称，逗号分隔':'工具名称，逗号分隔；留空为全部';};
    const ttl=element('select',{ariaLabel:'授权有效期'});
    for(const [value,label] of [[3600,'1 小时'],[86400,'24 小时'],[604800,'7 天'],[2592000,'30 天']])ttl.append(element('option',{value:String(value),textContent:label}));
    ttl.value='86400';
    const active=()=>current===state&&state.detail===detail;
    let keyInput;
    const hide=()=>{if(keyInput)keyInput.value='';keyInput=undefined;issued.replaceChildren();};
    const load=async()=>{
      try{
        const grants=await state.request('/api/admin/plugin-call-grants');
        if(!active())return;
        const rows=grants.filter(g=>g.sourceId===detail.id&&g.revokedAt===null&&(!g.expiresAt||Date.parse(g.expiresAt)>Date.now()));
        list.replaceChildren(...rows.map(g=>{
          const row=element('div',{className:'plugin-release-row'}),output=status();
          const revoke=button('撤销',event=>void run(state,event.currentTarget,output,async()=>{
            if(!confirm('撤销调用 '+g.targetId+' 的授权？'))return;
            await state.request('/api/admin/plugin-call-grants/'+g.id,'DELETE');
            hide();if(active())await load();
          }));
          const facts=element('div');facts.append(text('strong',g.targetId),text('small',g.keyHint),text('small',(g.mode==='lease'?'短期租约':'直接调用')+(g.stale?' · 运行代际已失效':'')+' · '+(g.tools?.join('、')??'全部工具')+' · '+(g.expiresAt?new Date(g.expiresAt).toLocaleString():'旧版长期授权')),output);
          row.append(facts,revoke);return row;
        }));
        if(!rows.length)list.append(text('p','暂无调用授权'));
      }catch(error){if(active())message(statusNode,error.message);}
    };
    const issue=button('创建授权',event=>void run(state,event.currentTarget,statusNode,async()=>{
      hide();
      const targetId=select.value;
      const tools=toolInput.value.split(',').map(v=>v.trim()).filter(Boolean);
      if(mode.value==='lease'&&!tools.length)throw new Error('租约模式必须明确授权工具');
      const result=await state.request('/api/admin/plugin-call-grants','POST',{sourceId:detail.id,targetId,mode:mode.value,ttlSeconds:Number(ttl.value),...(tools.length?{tools}:{})});
      if(!active())return;
      keyInput=element('input',{type:'password',value:result.key,readOnly:true,autocomplete:'off',ariaLabel:'调用密钥'});
      const copy=button('复制密钥',async()=>{try{await navigator.clipboard.writeText(keyInput.value);message(statusNode,'已复制');}catch{keyInput.type='text';keyInput.focus();keyInput.select();}});
      issued.replaceChildren(text('p',result.record.mode==='lease'?'登记凭据（仅显示一次，用于换取短期调用租约）':'调用密钥（仅显示一次）'),keyInput,copy,button('已保存',hide));
      await load();
    }));
    root.append(text('h4','跨插件调用权限'),select,mode,toolInput,ttl,issue,statusNode,issued,list);
    detail.links.append(root);
    detail.disposeCallGrants=hide;
    void load();
  }

  function renderRuntimeHistory(state,detail){
    const section=element('details',{className:'plugin-runtime-history'}),output=element('div'),feedback=status();
    const labels={registered:'登记',intent_changed:'运行意图变更',unregistered:'注销',runtime_starting:'开始协调',runtime_ready:'就绪',runtime_error:'运行异常',runtime_stopping:'停止中',runtime_stopped:'已停止',call_granted:'签发调用授权',call_revoked:'撤销调用授权',release_imported:'导入版本',resource_bound:'绑定资源',resource_updated:'更新资源',resource_archive_receipt:'登记归档凭证',resource_archive_verified:'校验归档摘要',key_granted:'API Key 授权',key_revoked:'API Key 撤销'};
    let before,loading=false;
    const active=()=>current===state&&state.detail===detail;
    const load=async(reset=false)=>{
      if(loading)return;loading=true;
      if(reset){before=undefined;output.replaceChildren();}
      try{
        const result=await state.request(endpoint(detail.id)+'/history?limit=30'+(before?'&before='+before:''));
        if(!active())return;
        for(const event of result.events){
          const line=element('div',{className:'plugin-release-row'});
          line.append(text('small',new Date(event.occurredAt).toLocaleString()),text('span',labels[event.event]??event.event),text('small',event.detail??''));
          output.append(line);
        }
        before=result.events.at(-1)?.seq;more.hidden=result.events.length<30;
        message(feedback,output.childElementCount?'':'暂无历史记录');
      }catch(error){if(active())message(feedback,error.message);}
      finally{loading=false;}
    };
    const refresh=button('刷新',()=>void load(true)),more=button('加载更多',()=>void load());
    more.hidden=true;
    section.append(text('summary','运行历史'),refresh,feedback,output,more);
    section.addEventListener('toggle',()=>{if(section.open&&!output.childElementCount)void load(true);});
    detail.monitor.after(section);
  }

  function renderMonitor(state,detail){
    const root=detail.monitor;
    const active=()=>current===state&&state.detail===detail;
    const metrics=element('div'),volumes=element('div'),logs=element('pre',{className:'plugin-log-output'});
    const metricsStatus=status(),volumesStatus=status(),logsStatus=status();
    const kindName={application:'应用',postgres:'PostgreSQL',redis:'Redis'};
    const sample=button('采样',()=>void run(state,sample,metricsStatus,async()=>{
      const result=await state.request(endpoint(detail.id)+'/metrics');
      if(!active())return;
      metrics.replaceChildren(...result.containers.map(item=>{
        const values=element('dl',{className:'plugin-metrics'});
        const fields=item.state==='running'?[['CPU',item.cpu],['内存',item.memory],['内存占比',item.memoryPercent],['网络 I/O',item.network],['磁盘 I/O',item.blockIO],['进程数',item.pids]]:[['状态',item.state==='stopped'?'已停止':'未创建']];
        for(const [label,value] of fields)values.append(text('dt',label),text('dd',value??'不可用'));
        const section=element('div');
        section.append(text('strong',kindName[item.kind]??item.kind),values);
        return section;
      }));
      message(metricsStatus,'采样时间：'+new Date(result.sampledAt).toLocaleString());
    }));
    const disk=button('查看数据卷',()=>void run(state,disk,volumesStatus,async()=>{
      const result=await state.request(endpoint(detail.id)+'/volumes');
      if(!active())return;
      volumes.replaceChildren(...result.volumes.map(v=>text('p',(kindName[v.kind]??v.kind)+' · '+v.name+' · '+(v.size??'容量未知'))));
      message(volumesStatus,result.volumes.length?'采样时间：'+new Date(result.sampledAt).toLocaleString():'暂无数据卷');
    }));
    const readLogs=button('查看最近 100 行日志',()=>void run(state,readLogs,logsStatus,async()=>{
      const result=await state.request(endpoint(detail.id)+'/logs?tail=100');
      if(!active())return;
      logs.textContent=result.text??'';
      logs.hidden=!result.available||!result.text;
      message(logsStatus,result.available?(result.text?'':'暂无日志'):result.reason);
    }));
    logs.hidden=true;
    root.replaceChildren(text('h4','运行监控'),sample,metricsStatus,metrics,disk,volumesStatus,volumes,readLogs,logsStatus,logs);
  }

  async function loadLicense(state){
    const output=state.parts.license;
    const read=latestRead(state.licenseRead,()=>current===state);
    try{
      const result=await state.request('/api/admin/plugin-license','GET',undefined,read.signal);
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

  async function loadResources(state,detail,record){
    const root=detail.resources;
    const active=()=>current===state&&state.detail===detail;
    const read=latestRead(detail.resourceRead,active);
    const output=status();
    root.replaceChildren(text('h4','资源'),button('刷新资源',()=>void loadResources(state,detail,state.records.find(item=>item.manifest.id===detail.id)??record)),output);
    try{
      const [rows,policy]=await Promise.all([state.request(endpoint(detail.id)+'/resources','GET',undefined,read.signal),state.request(endpoint(detail.id)+'/resources/policy','GET',undefined,read.signal)]);
      if(!read.active())return;
      if(!Array.isArray(rows))throw new Error('资源列表无效');
      for(const kind of record.manifest.resources?.services??[]){
        const resource=rows.find(row=>row.kind===kind);
        const section=element('div',{className:'plugin-resource-row'});
        section.append(text('strong',kind==='postgres'?'PostgreSQL':'Redis'));
        section.append(text('p',resource?resource.mode==='pool'?'共享资源池 · 已分配':resource.mode==='managed'?'平台托管 · 已分配':'外部绑定 · 已分配':policy.poolKinds?.includes(kind)?'未分配 · 启用时从共享池分配':policy.managedKinds?.includes(kind)?'未分配 · 启用时自动创建':'未分配 · 请绑定外部资源'));
        if(resource?.endpoint)section.append(text('code',resource.endpoint));
        if(resource?.namespace)section.append(text('code',resource.namespace));
        if(resource?.mode==='pool'){ /* Pool credentials cannot be overwritten by individual plugins. */ }
        else if(resource?.mode!=='managed'){
          const form=element('form',{autocomplete:'off'});
          const address=element('input',{required:true,autocomplete:'off',value:resource?.endpoint??'',placeholder:kind==='postgres'?'postgresql://plugin@db:5432/database':'redis://plugin@cache:6379/0'});
          const credential=element('input',{type:'password',required:true,autocomplete:'new-password'});
          const addressLabel=text('label','资源地址（不含密码）');addressLabel.append(address);
          const secretLabel=text('label','独立账户密码');secretLabel.append(credential);
          const save=element('button',{textContent:resource?'更新凭据':'绑定外部资源'});
          const statusNode=status();
          form.append(addressLabel,secretLabel,save,statusNode);
          form.onsubmit=event=>{
            event.preventDefault();
            void run(state,save,statusNode,async()=>{
              const latest=state.records.find(item=>item.manifest.id===detail.id);
              if(latest?.desiredState!=='disabled'||!['stopped','not_managed'].includes(latest?.observedState))throw new Error('请先停用插件并等待停止');
              await state.request(endpoint(detail.id)+'/resources/'+kind,'PUT',{endpoint:address.value,credential:credential.value});
              credential.value='';
              if(active())await loadResources(state,detail,latest);
            });
          };
          section.append(form);
        }else{
          const output=status();
          const rotate=button('轮换凭据',()=>void run(state,rotate,output,async()=>{
            if(!confirm('确认轮换 '+kind+' 的凭据？新凭据将在下次启用时生效。'))return;
            const result=await state.request(endpoint(detail.id)+'/resources/'+kind+'/rotate','POST');
            if(active()&&result.applyOnNextEnable)message(output,'凭据已更新，下次启用时生效');
          }));
          section.append(rotate,output);
        }
        root.append(section);
      }
      if(record.manifest.resources?.storage)root.append(text('p','持久存储 · '+record.manifest.resources.storage.mountPath));
    }catch(error){if(read.active())message(output,error.message);}
    finally{read.finish();}
  }

  function renderDetails(state,detail,record){
    const {manifest,desiredState,observedState,lastError,checkedAt}=record;
    const id=endpoint(detail.id);
    const enabled=desiredState==='enabled';
    detail.heading.textContent=nameOf(manifest);
    detail.manifest.textContent=JSON.stringify(manifest,null,2);
    const meta=text('p',manifest.id+' · '+manifest.version+' · '+(manifest.runtime.engine?manifest.runtime.engine.toUpperCase()+' · ':'')+manifest.capabilities.map(value=>value==='app'?'应用':'MCP').join(' / '));
    const runtime=text('p','期望状态：'+(enabled?'启用':'停用')+'　运行状态：'+(observedLabels[observedState]??observedState??'未知'));
    detail.info.replaceChildren(meta,runtime);
    if(manifest.runtime.kind==='container')detail.info.append(text('p','网络：'+(manifest.permissions?.network==='private'?'私有隔离':'允许出站')+' · 根文件系统只读'));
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
    const entry=button('打开应用（新标签页）',()=>{
      // A fresh one-time ticket is requested at the click, not on page load.
      const tab=window.open('about:blank','_blank');
      if(tab)tab.opener=null;
      void run(state,entry,output,async()=>{
        try{
          const {url}=await state.request(endpoint(detail.id)+'/application');
          if(!active()){tab?.close();return;}
          const href=safeApplicationUrl(url,location.origin);
          if(tab)tab.location.replace(href);
          else{const link=element('a',{href,target:'_blank',rel:'noopener noreferrer',textContent:'打开应用'});output.replaceChildren(link);}
        }catch(error){tab?.close();throw error;}
      });
    });
    detail.links.append(entry,output);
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
      const [records,spaces]=await Promise.all([state.request(keyPath,'GET',undefined,read.signal).then(listOf),state.request('/api/admin/spaces','GET',undefined,read.signal).then(listOf)]);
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

  async function loadRetained(state,cursor=''){
    const parts=state.parts,output=parts['retained-status'],list=parts['retained-list'];
    const read=latestRead(state.retainedRead,()=>current===state);
    message(output,'正在加载保留资源…');
    parts['retained-more'].hidden=true;
    try{
      const data=await state.request('/api/admin/plugin-resources?state=retained&limit=50&after='+encodeURIComponent(cursor),'GET',undefined,read.signal);
      if(!read.active())return;
      if(!Array.isArray(data.resources))throw new Error('资源清单无效');
      list.replaceChildren(...data.resources.map(resource=>{
        const row=element('div',{className:'plugin-resource-row'}),feedback=status();
        row.append(text('strong',resource.pluginId+' · '+resource.kind),text('small','资源编号 '+resource.resourceId+' · '+resource.mode));
        const path='/api/admin/plugin-resources/'+encodeURIComponent(resource.resourceId);
        if(resource.archiveRef){
          row.append(text('p','归档 '+resource.archiveRef),text('code',resource.archiveSha256),text('small',resource.archiveVerifiedAt?'最近摘要校验 '+new Date(resource.archiveVerifiedAt).toLocaleString():'尚未校验实际归档文件'));
          row.append(button('校验归档',event=>void run(state,event.currentTarget,feedback,async()=>{
            const proof=await state.request(path+'/verify-archive','POST');
            if(current!==state)return;
            if(proof.verified!==true)throw new Error('归档校验未完成');
            await loadRetained(state,cursor);
          })),feedback);
        }else{
          const form=element('form',{autocomplete:'off'});
          const ref=element('input',{required:true,maxLength:128,placeholder:'归档文件名',ariaLabel:'归档编号'});
          const sha=element('input',{required:true,maxLength:64,placeholder:'SHA-256',ariaLabel:'归档摘要'});
          const size=element('input',{required:true,type:'number',min:'1',step:'1',placeholder:'文件字节数',ariaLabel:'归档大小'});
          const submit=element('button',{textContent:'登记归档凭证'});
          form.append(ref,sha,size,submit,feedback);
          form.onsubmit=event=>{
            event.preventDefault();
            void run(state,submit,feedback,async()=>{
              await state.request(path+'/archive-receipt','POST',{owner:resource.owner,archiveRef:ref.value.trim(),sha256:sha.value.trim(),bytes:Number(size.value)});
              if(current===state)await loadRetained(state,cursor);
            });
          };
          row.append(form);
        }
        return row;
      }));
      if(!data.resources.length)list.append(text('p','暂无保留资源'));
      parts['retained-more'].hidden=!data.nextCursor;
      parts['retained-more'].onclick=()=>void loadRetained(state,data.nextCursor);
      message(output,'归档凭证及摘要校验不释放原有资源。');
    }catch(error){if(read.active())message(output,error.message||'加载失败');}
    finally{read.finish();}
  }

  function open(request){
    close();
    const template=document.getElementById('plugin-admin-template');
    root.append(template.content.cloneNode(true));
    const parts=Object.fromEntries([...root.querySelectorAll('[data-part]')].map(node=>[node.dataset.part,node]));
    const controller=new AbortController();
    const state={
      controller,parts,records:[],pluginRead:{},keyRead:{},licenseRead:{},catalogRead:{},retainedRead:{},creatingKey:false,
      request:(path,method='GET',payload,signal)=>request(path,method,payload,
        signal?AbortSignal.any([signal,controller.signal]):controller.signal),
    };
    current=state;
    parts.detail.id='plugin-details';
    parts.mcp.append(copyAddress(state,'/mcp','聚合 MCP 地址'));
    parts.refresh.onclick=()=>{void refreshPlugins(state);void loadLicense(state);};
    parts['license-refresh'].onclick=()=>void loadLicense(state);
    parts['license-renew'].onsubmit=event=>{
      event.preventDefault();
      const file=parts['license-file'].files[0];
      if(!file)return;
      void run(state,event.submitter,parts['license-status'],async()=>{
        if(file.size>128*1024)throw Error('许可文件超过大小限制');
        const payload=JSON.parse(await file.text());
        if(current!==state)return;
        await state.request('/api/admin/plugin-license','PUT',payload);
        if(current!==state)return;
        parts['license-file'].value='';
        message(parts['license-status'],'许可已更新');
        await loadLicense(state);
        await refreshPlugins(state);
      });
    };
    parts['catalog-refresh'].onclick=()=>void loadCatalog(state);
    parts['retained-panel'].ontoggle=()=>{if(parts['retained-panel'].open)void loadRetained(state);};
    parts['retained-refresh'].onclick=()=>void loadRetained(state);
    parts['catalog-search'].oninput=()=>renderCatalog(state);
    parts['catalog-category'].onchange=parts['catalog-installed'].onchange=()=>renderCatalog(state);
    void loadCatalog(state);
    parts['signed-import'].onsubmit=event=>{
      event.preventDefault();
      const file=parts['signed-file'].files[0];
      if(!file)return;
      void run(state,event.submitter,parts['signed-status'],async()=>{
        const result=await importSignedPlugin(state,file);
        if(current!==state)return;
        parts['signed-file'].value='';
        state.selectId=result.id;
        message(parts['signed-status'],'已导入 '+result.id+' · '+result.version);
        await refreshPlugins(state);
      });
    };
    void loadLicense(state);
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
        const spaceField=parts['key-space'];
        keyName.disabled=grantFields.disabled=spaceField.disabled=true;
        try{
          const {key}=await state.request(keyPath,'POST',{name:keyName.value,grants,...(spaceField.value?{spaceId:spaceField.value}:{})});
          if(current!==state)return;
          if(typeof key!=='string'||!key)throw new Error('接口未返回密钥明文');
          revealKey(state,key);
          keyName.value='';
          for(const input of parts.grants.querySelectorAll('input:checked'))input.checked=false;
          await refreshKeys(state);
        }finally{
          state.creatingKey=false;
          keyName.disabled=grantFields.disabled=spaceField.disabled=false;
        }
      }).finally(()=>{if(current===state)renderGrants(state);});
    };
    void refreshPlugins(state);
    void refreshKeys(state);
  }

  function close(){
    current?.detail?.disposePreview?.();
    current?.detail?.disposeCallGrants?.();
    current?.controller.abort();
    current=undefined;
    for(const input of root.querySelectorAll('input[type=password], [data-part=issued] input'))input.value='';
    root.replaceChildren();
  }

  return {open,close};
}
