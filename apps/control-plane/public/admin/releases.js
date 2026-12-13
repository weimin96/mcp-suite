import {button,element,message,run,status,text} from './ui.js';
import {isConflict} from './state.js';

const phaseNames={
  stopping:'停止旧版本',checkpointing:'建立恢复点',switching:'切换版本',
  starting:'启动候选版本',verifying:'验证候选协议',rolling_back:'回滚旧版本',
  verifying_rollback:'验证回滚结果',completed:'已完成',
};
const resultNames={
  running:'升级中',succeeded:'升级成功',rolled_back:'升级失败，已回滚',
  failed:'升级失败',interrupted:'升级中断',manual_recovery:'需要人工恢复',
};
const schemaNames={legacy:'未声明',compatible:'兼容',migration_required:'需要迁移',unknown:'缺少合同'};
const changeNames={added:'新增',removed:'移除',changed:'变更',renamed:'重命名'};
const probeNames={health:'健康检查',initialize:'MCP 初始化','notifications/initialized':'初始化确认',
  'tools/list':'工具发现','prompts/list':'提示词发现','resources/list':'资源发现','resources/read':'界面读取',
  app:'应用检查','scoped-v2':'独立身份',selfTest:'只读自检'};
const diffNames={added:'新增工具',removed:'移除工具',changed:'合同变化',incompatible:'不兼容'};

const sampleFailures={unknown_tool:'基线没有该工具',unknown_field:'基线未声明该字段',missing_baseline_field:'缺少基线必填字段',
  removed_tool:'候选移除了工具',missing_candidate_field:'缺少候选必填字段',changed_contract:'工具合同已变化',changed_field:'字段已变化'};

function readSamples(value){
  const lines=value.trim().split(/\r?\n/).filter(line=>line.trim());
  if(!lines.length)return;
  if(lines.length>32)throw Error('最多检查 32 条样本');
  return lines.map((line,index)=>{
    const [tool,...fields]=line.trim().split(/\s+/);
    if(!/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)||fields.length>64||new Set(fields).size!==fields.length||
      fields.some(name=>!/^[$_\p{L}][$\p{L}\p{N}_.-]{0,127}$/u.test(name)))
      throw Error('第 '+(index+1)+' 条只填工具名和字段名，不填值');
    return {tool,fields};
  });
}

function renderProof(root,proof){
  if(!proof)return;
  for(const [key,label] of [['before','旧版本'],['candidate','候选版本'],['rollback','回滚版本']]){
    const item=proof[key];
    if(!item)continue;
    const group=element('details');
    group.append(text('summary',label+(item.version?' '+item.version:'')+' · '+item.tools+' 个工具 · '+item.resources+' 个资源'));
    const checks=(item.checks??[]).map(check=>probeNames[check]??check);
    group.append(text('p',[item.protocol,item.runtimeRevision!=null?'代际 '+item.runtimeRevision:null,item.uiResources!=null?item.uiResources+' 个界面资源':null,...checks].filter(Boolean).join(' · ')));
    root.append(group);
  }
  if(proof.toolDiff){
    const diff=element('dl',{className:'release-facts'});
    for(const [key,label] of Object.entries(diffNames)){
      const tools=proof.toolDiff[key]??[];
      const value=text('dd',tools.length?tools.length+'：'+tools.join('、'):'0');
      if(key==='incompatible'&&tools.length)value.className='plugin-error';
      diff.append(text('dt',label),value);
    }
    root.append(diff);
  }
}

function renderOperation(root,op){
  root.replaceChildren();
  if(!op)return;
  const title=text('strong',resultNames[op.status]??op.status);
  if(!['running','succeeded'].includes(op.status))title.className='plugin-error';
  root.append(title);
  if(op.fromVersion&&op.toVersion)root.append(text('span',' · '+op.fromVersion+' → '+op.toVersion));
  if(op.status==='running')root.append(text('p',phaseNames[op.phase]??op.phase));
  if(op.error)root.append(element('p',{className:'plugin-error',textContent:op.error}));
  if(op.checkpoint)root.append(text('p','已创建升级恢复点'));
  if(op.updatedAt)root.append(text('p','最后更新：'+new Date(op.updatedAt).toLocaleString()));
  renderProof(root,op.proof);
}

function planFacts(plan){
  const fields=element('dl',{className:'release-facts'});
  const item=(label,value)=>fields.append(text('dt',label),text('dd',value));
  const changes=items=>items?.length?items.map(c=>(changeNames[c.kind]??c.kind)+' '+c.key+(c.to?' → '+c.to:'')).join('、'):'无变化';
  item('数据结构',(schemaNames[plan.status]??plan.status)+(plan.from!=null&&plan.to!=null?' · '+plan.from+' → '+plan.to:''));
  item('恢复点',plan.requiresCheckpoint?'需要':'不需要');
  item('配置变更',changes(plan.configChanges));
  item('能力变更',changes(plan.capabilityChanges));
  item('重新授权',plan.requiresReauthorization?'需要':'不需要');
  item('自动升级',plan.automaticAllowed?'可用':'不可用');
  item('手动激活',plan.manualAllowed?'可用':'不可用');
  return fields;
}

function blockers(plan){
  const reasons=new Map();
  for(const [label,items] of [['自动升级',plan.blockers],['手动激活',plan.manualBlockers]]){
    for(const {message,code} of items??[]){
      const reason=message||code;
      if(reason)reasons.set(reason,reasons.has(reason)?'':label+'：');
    }
  }
  return [...reasons].map(([reason,prefix])=>prefix+reason);
}

// One read transaction supplies registration, selected release, history and latest
// operation. Only a live operation is polled; a network interruption is not a rollback.
export function renderReleases(state,detail){
  const section=detail.releases;
  const list=element('div'),summary=element('div',{className:'release-operation',ariaLive:'polite'});
  const panel=element('section',{className:'release-plan',hidden:true,tabIndex:-1});
  const statusNode=status(),progress=status();
  const refresh=button('刷新版本',()=>void load());
  const heading=element('div',{className:'row'});
  heading.append(text('h4','签名版本'),refresh);
  section.append(heading,statusNode,summary,progress,list,panel);
  let timer,executing=false,planEpoch=0,finished=false;
  const stop=()=>{clearTimeout(timer);timer=undefined;};
  detail.controller.signal.addEventListener('abort',stop,{once:true});

  function watch(){
    stop();
    if(!state.active(detail)||finished)return;
    timer=setTimeout(async()=>{
      const read=state.read('operation',detail);
      try{
        const op=await detail.api.operation(read.signal);
        if(!read.active()||finished)return;
        if(op){
          renderOperation(summary,op);
          message(progress,'');
        }
        if(executing||op?.status==='running')watch();
        else await state.afterWrite(detail);
      }catch(error){
        if(read.active()&&!finished){
          message(progress,'状态更新失败，保留上次结果：'+error.message);
          if(executing)watch();
        }
      }finally{read.finish();}
    },1200);
  }

  async function execute(plan){
    const auto=plan.automaticAllowed===true;
    if(!auto&&plan.manualAllowed!==true)throw Error('该版本暂时无法切换');
    if(!confirm(auto?'切换到 '+plan.toVersion+' 将短暂停止服务。确认业务数据向后兼容且可安全回滚？':'确认在停用状态下切换到 '+plan.toVersion+'？'))return;
    executing=true;
    finished=false;
    refresh.disabled=true;
    list.inert=true;
    panel.inert=true;
    message(progress,auto?'正在提交升级…':'正在切换版本…');
    if(auto)watch();
    let failure;
    try{
      await detail.api.switchVersion(plan.toVersion,auto);
    }catch(error){
      if(isConflict(error))throw error;
      failure=error;
    }finally{
      finished=true;
      stop();
      executing=false;
      refresh.disabled=false;
      list.inert=false;
      panel.inert=false;
      message(progress,'');
    }
    if(!state.active(detail))return;
    // Never infer a successful activation from the POST alone. The refreshed
    // registration and operation report are the authority, even on a lost response.
    await state.afterWrite(detail,failure?'版本操作未确认：'+failure.message:undefined);
  }

  async function preview(version,baselineDigest,candidateDigest){
    const epoch=++planEpoch;
    const read=state.read('plan',detail);
    panel.hidden=false;
    panel.replaceChildren(text('p','正在检查 '+version+'…'));
    try{
      const plan=await detail.api.plan(version,read.signal);
      if(!read.active()||epoch!==planEpoch)return;
      if(plan.fromVersion!==detail.record.manifest.version||plan.toVersion!==version)
        throw Object.assign(Error('版本基线已变更'),{status:412});
      const output=status(),shadow=element('div');
      const confirmVersion=button(plan.automaticAllowed?'确认升级':'确认激活',event=>
        void run(state,event.currentTarget,output,()=>execute(plan),detail));
      const actions=element('div',{className:'plugin-actions'});
      panel.replaceChildren(text('h4',plan.fromVersion+' → '+plan.toVersion),planFacts(plan));
      const reasons=blockers(plan);
      if(reasons.length){
        const ul=element('ul');
        ul.append(...reasons.map(value=>text('li',value)));panel.append(ul);
      }
      if(plan.shadowAllowed){
        let sampleEpoch=0;
        const input=element('textarea',{ariaLabel:'工具与字段名',rows:3,maxLength:8192,spellcheck:false,placeholder:'search query limit\nstatus'});
        if(detail.record.manifest.capabilities.includes('mcp')){
          const samples=element('details');
          const label=text('label','每行一个工具，空格后只填字段名，不填参数值');
          label.append(input);
          samples.append(text('summary','参数结构回归（可选）'),label);
          panel.append(samples);
          input.oninput=()=>{
            sampleEpoch++;
            confirmVersion.disabled=true;
            shadow.replaceChildren();
            message(output,'样本已更改，请重新验证');
          };
        }
        const probe=button('影子验证',event=>void run(state,event.currentTarget,output,async()=>{
          confirmVersion.disabled=true;
          shadow.replaceChildren();
          const submitted=sampleEpoch,samples=readSamples(input.value);
          message(output,'正在验证候选版本…');
          const result=await detail.api.shadow(version,samples?{baselineDigest,candidateDigest,samples}:undefined);
          if(!state.active(detail)||epoch!==planEpoch||submitted!==sampleEpoch)return;
          if(result.version!==version)throw Error('影子验证返回了其他版本');
          renderProof(shadow,result.proof);
          const report=result.regression;
          if(samples){
            if(report?.baselineDigest!==baselineDigest||report?.candidateDigest!==candidateDigest||
              report.baselineVersion!==plan.fromVersion||report.candidateVersion!==version||
              !Number.isSafeInteger(report.runtimeRevision)||report.runtimeRevision!==result.proof?.before?.runtimeRevision||
              report.runtimeRevision!==result.proof?.candidate?.runtimeRevision||
              report.count!==samples.length||!Array.isArray(report.failures)||report.failures.length>report.count||
              report.passed!==report.count-report.failures.length||result.compatible===true&&report.failures.length)
              throw Error('未取得当前版本的样本结果');
            shadow.append(text('p','参数结构匹配 '+report.passed+' / '+report.count));
            for(const {index,reason} of report.failures)shadow.append(element('p',{className:'plugin-error',
              textContent:'第 '+index+' 条：'+(sampleFailures[reason]??'未通过')}));
          }
          confirmVersion.disabled=result.compatible!==true;
          message(output,result.compatible?'协议验证通过':'验证未通过，已阻止切换');
        },detail));
        actions.append(probe);
      }
      if(plan.automaticAllowed===true||plan.manualAllowed===true)actions.append(confirmVersion);
      actions.append(button('收起',()=>{planEpoch++;panel.hidden=true;}));
      panel.append(actions,output,shadow);
      panel.focus();
    }catch(error){
      if(!read.active()||epoch!==planEpoch)return;
      if(isConflict(error))state.conflict(detail);
      else panel.replaceChildren(text('p','版本检查失败：'+error.message),button('重试',()=>void preview(version,baselineDigest,candidateDigest)));
    }finally{read.finish();}
  }

  async function load(){
    if(executing||!state.active(detail))return;
    stop();
    planEpoch++;
    finished=false;
    const read=state.read('overview',detail);
    panel.hidden=true;
    list.inert=true;
    message(statusNode,'正在加载版本…');
    try{
      const overview=await detail.api.overview(read.signal);
      if(!read.active())return;
      const {releases,installedVersion,previousVersion,operation}=overview;
      if(!Array.isArray(releases))throw Error('接口未返回版本列表');
      if(installedVersion!==detail.record.manifest.version){state.conflict(detail);return;}
      renderOperation(summary,operation);
      const running=operation?.status==='running';
      const baselineDigest=releases.find(item=>item.version===installedVersion)?.digest;
      list.replaceChildren(...releases.map(item=>{
        const row=element('div',{className:'plugin-release-row'}),facts=element('div');
        const current=item.version===installedVersion;
        facts.append(text('strong',item.version+(current?' · 当前':item.version===previousVersion?' · 上一版本':'')));
        const metadata=element('details');
        metadata.append(text('summary','签名信息'),text('p','SHA-256 '+item.digest),text('p','签名者 '+item.signer));
        if(item.createdAt)metadata.append(text('time',new Date(item.createdAt).toLocaleString()));
        facts.append(metadata);row.append(facts);
        if(!current)row.append(button(item.version===previousVersion?'检查回滚':'检查版本',()=>void preview(item.version,baselineDigest,item.digest)));
        return row;
      }));
      list.inert=running;
      message(statusNode,releases.length?'':'暂无签名版本');
      if(running)watch();
    }catch(error){
      if(!read.active())return;
      if(isConflict(error))state.conflict(detail);
      else message(statusNode,'版本加载失败：'+error.message);
    }finally{read.finish();}
  }
  detail.refreshReleases=load;
  void load();
}
