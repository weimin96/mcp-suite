import {element,text,button,status,message,run} from './ui.js';

export function renderRuntimeHistory(state,detail){
  const section=element('details',{className:'plugin-runtime-history'}),output=element('div'),feedback=status();
  const labels={registered:'登记',intent_changed:'运行意图变更',unregistered:'注销',runtime_starting:'开始协调',runtime_ready:'就绪',runtime_error:'运行异常',runtime_stopping:'停止中',runtime_stopped:'已停止',call_granted:'签发调用授权',call_revoked:'撤销调用授权',release_imported:'导入版本',resource_bound:'绑定资源',resource_updated:'更新资源',resource_archive_receipt:'登记归档凭证',resource_archive_verified:'校验归档摘要',key_granted:'API Key 授权',key_revoked:'API Key 撤销'};
  let before;
  const load=async(reset=false)=>{
    const read=state.read('history',detail);
    if(reset){before=undefined;output.replaceChildren();}
    try{
      const result=await detail.api.history(before,read.signal);
      if(!read.active())return;
      for(const event of result.events){
        const line=element('div',{className:'plugin-release-row'});
        line.append(text('small',new Date(event.occurredAt).toLocaleString()),text('span',labels[event.event]??event.event),text('small',event.detail??''));
        output.append(line);
      }
      before=result.events.at(-1)?.seq;more.hidden=result.events.length<30;
      message(feedback,output.childElementCount?'':'暂无历史记录');
    }catch(error){if(read.active())message(feedback,error.message);}
    finally{read.finish();}
  };
  const refresh=button('刷新',()=>void load(true)),more=button('加载更多',()=>void load());
  more.hidden=true;
  section.append(text('summary','运行历史'),refresh,feedback,output,more);
  section.addEventListener('toggle',()=>{if(section.open&&!output.childElementCount)void load(true);});
  detail.monitor.after(section);
}

export function renderMonitor(state,detail){
  const root=detail.monitor;
  const active=()=>state.active(detail);
  const metrics=element('div'),volumes=element('div'),logs=element('pre',{className:'plugin-log-output'});
  const metricsStatus=status(),volumesStatus=status(),logsStatus=status();
  const kindName={application:'应用',postgres:'PostgreSQL',redis:'Redis'};
  const sample=button('采样',()=>void run(state,sample,metricsStatus,async()=>{
    const result=await detail.api.metrics();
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
    const result=await detail.api.volumes();
    if(!active())return;
    volumes.replaceChildren(...result.volumes.map(v=>text('p',(kindName[v.kind]??v.kind)+' · '+v.name+' · '+(v.size??'容量未知'))));
    message(volumesStatus,result.volumes.length?'采样时间：'+new Date(result.sampledAt).toLocaleString():'暂无数据卷');
  }));
  const readLogs=button('查看最近 100 行日志',()=>void run(state,readLogs,logsStatus,async()=>{
    const result=await detail.api.logs();
    if(!active())return;
    logs.textContent=result.text??'';
    logs.hidden=!result.available||!result.text;
    message(logsStatus,result.available?(result.text?'':'暂无日志'):result.reason);
  }));
  logs.hidden=true;
  root.replaceChildren(text('h4','运行监控'),sample,metricsStatus,metrics,disk,volumesStatus,volumes,readLogs,logsStatus,logs);
}

const stages={identity:'身份验证',authorization:'权限检查',discovery:'工具发现',routing:'路由',upstream:'插件响应',artifact:'成果处理',response:'返回结果'};
const outcomes={ok:'成功',rejected:'已拒绝',upstream_error:'上游失败',tool_error:'工具执行失败',partial:'部分完成',unverified:'结果未判定',cancelled:'已取消',failed:'失败'};
const routes={aggregate:'聚合',direct:'直连',artifact:'成果',preview:'预览',workspace:'项目协作'};
const elapsed=value=>Number.isFinite(value)?Number(value.toFixed(2))+' ms':'未记录';

function traceView(trace){
  const row=element('details',{className:'plugin-trace'});
  const title=element('summary');
  const status=text('strong',outcomes[trace.status]??trace.status);
  if(trace.status!=='ok'&&trace.status!=='unverified')status.className='plugin-error';
  title.append(status,text('span',trace.method),text('span',elapsed(trace.durationMs)),text('time',new Date(trace.startedAt).toLocaleString()));
  row.append(title,text('p',(routes[trace.route]??trace.route)+(trace.httpStatus?' · HTTP '+trace.httpStatus:'')),text('code',trace.traceId));
  const timing=element('dl',{className:'trace-timing'});
  for(const {stage,count,durationMs,failures} of trace.stages){
    const label=text('dt',stages[stage]??stage);
    const value=text('dd',elapsed(durationMs)+(count>1?' · '+count+' 次':'')+(failures?' · '+failures+' 次失败':''));
    if(failures)value.className='plugin-error';
    timing.append(label,value);
  }
  row.append(timing);
  for(const item of trace.plugins??[]){
    const line=element('div',{className:'trace-upstream'});
    line.append(text('strong',item.pluginId+' · '+item.version),
      text('span','代际 '+item.revision+' · 上游请求 '+item.upstreamCalls+' 次 · '+elapsed(item.upstreamMs)+(item.failures?' · '+item.failures+' 次失败':'')));
    if(item.toolDispatches){
      line.append(text('span','派发工具 '+item.toolDispatches+' 次'));
      for(const id of item.toolFingerprints)line.append(text('code','工具指纹 '+id.slice(0,12)));
    }
    row.append(line);
  }
  return row;
}

function traceHealth(node,{storage,exporter,restored,skipped,retentionMs,capacity}){
  const values=[{sqlite:'本机 SQLite',memory:'仅内存',invalid:'存储配置无效，仅内存',unavailable:'存储不可用，仅内存'}[storage.mode],
    '保留 '+retentionMs/60000+' 分钟，最多 '+capacity+' 条'];
  if(restored)values.push('启动恢复 '+restored+' 条');
  if(skipped)values.push('跳过异常记录 '+skipped+' 条');
  if(storage.mode==='sqlite'&&storage.degraded)values.push('追踪存储异常');
  if(storage.dropped)values.push('未持久化 '+storage.dropped+' 条');
  if(exporter.mode!=='off'){
    values.push(exporter.mode==='invalid'?'OTLP 配置无效':exporter.degraded?'本机 OTLP 异常':'本机 OTLP');
    if(exporter.dropped)values.push('未导出 '+exporter.dropped+' 条');
  }
  node.textContent=values.join(' · ');
  node.classList.toggle('plugin-error',Boolean(storage.degraded||storage.dropped||exporter.degraded||exporter.dropped||skipped));
}

export function renderTraces(state,detail){
  const section=element('details',{className:'plugin-traces'});
  const form=element('form',{className:'row'});
  const input=element('input',{type:'search',placeholder:'追踪 ID',ariaLabel:'追踪 ID',maxLength:128});
  const output=element('div'),feedback=status(),health=element('p',{className:'trace-health'});
  const search=element('button',{type:'submit',textContent:'查询'});
  const load=async()=>{
    const read=state.read('traces',detail);
    feedback.textContent='正在查询…';
    try{
      const [traces,metrics]=await Promise.all([detail.api.traces(input.value.trim(),read.signal),detail.api.traceStatus(read.signal)]);
      if(!read.active())return;
      traceHealth(health,metrics);
      output.replaceChildren(...traces.map(traceView));
      feedback.textContent=traces.length?'最近 '+traces.length+' 条':'暂无匹配的调用记录';
    }catch(error){
      if(read.active())feedback.textContent=(output.childElementCount?'刷新失败，保留上次结果：':'查询失败：')+error.message;
    }finally{read.finish();}
  };
  form.append(input,search);
  form.onsubmit=event=>{event.preventDefault();void load();};
  section.append(text('summary','调用追踪'),health,form,feedback,output);
  section.ontoggle=()=>{if(section.open)void load();};
  detail.monitor.after(section);
}
