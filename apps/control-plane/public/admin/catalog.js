import {element,text,button,status,message,run} from './ui.js';

function compareVersions(left,right){
  const parse=value=>{
    const [core,...parts]=value.split('+',1)[0].split('-');
    return {core:core.split('.').map(BigInt),pre:parts.join('-').split('.')};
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
    if(an&&bn)return BigInt(a.pre[i])<BigInt(b.pre[i])?-1:1;
    if(an!==bn)return an?-1:1;
    return a.pre[i]<b.pre[i]?-1:1;
  }
  return 0;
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
      const result=await state.api.install({id:entry.id,version:entry.version,digest:entry.digest});
      if(!state.active())return;
      await state.refresh({selectId:result.id});
      if(state.active())await loadCatalog(state);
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
  const read=state.read('catalog');
  try{
    const result=await state.api.catalog(read.signal);
    if(!read.active())return;
    state.parts['catalog-filters'].hidden=!result.configured;
    if(!result.configured){message(output,'未配置私有仓库');return;}
    if(!Array.isArray(result.entries))throw new Error('仓库目录无效');
    state.catalogEntries=result.entries;
    renderCatalog(state);
  }catch(error){if(read.active())message(output,'仓库加载失败：'+error.message);}
  finally{read.finish();}
}

export function connectCatalog(state){
  const {parts}=state;
  parts['catalog-refresh'].onclick=()=>void loadCatalog(state);
  parts['catalog-search'].oninput=()=>renderCatalog(state);
  parts['catalog-category'].onchange=parts['catalog-installed'].onchange=()=>renderCatalog(state);
  void loadCatalog(state);
}
