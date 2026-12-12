import {latestRead} from '../latest-read.js';

const roles={'':'不参与协作',viewer:'只读',editor:'编辑与执行',approver:'审批'};
const states={pending:'等待审批',approved:'已批准',running:'执行中',uncertain:'等待核对',completed:'已交付',cancelled:'已取消'};
const shortType=type=>type.split('.').at(-1).replace('presentation','PPTX').replace('spreadsheet','XLSX').replace('document','DOCX');

export function workspaceAdmin(root,text){
  let active;
  const button=(name,action)=>Object.assign(text('button',name),{type:'button',onclick:action});
  const option=(name,value)=>Object.assign(text('option',name),{value});
  const select=label=>{
    const field=document.createElement('select');
    field.setAttribute('aria-label',label);
    return field;
  };
  function close(){
    const previous=active;
    active=undefined;
    previous?.read?.abort();
    previous?.write?.abort();
    root.replaceChildren();
  }
  async function open(request){
    close();
    const scope=active={};
    const spaces=select('工作空间'),status=text('p','读取项目中…'),body=text('div','');
    status.setAttribute('role','status');
    const tools=text('div','');
    tools.className='row';
    tools.append(text('strong','工作空间'),spaces,button('刷新',()=>load()));
    root.append(tools,status,body);
    const current=()=>active===scope;
    const issue=error=>{status.textContent=error.status===409?'信息已变化，请刷新后确认。':error.message||'操作失败';};
    async function load(offset=0,message=''){
      if(!current()||scope.write||!spaces.value)return;
      const read=latestRead(scope,current);
      const path='/api/admin/workspaces/'+encodeURIComponent(spaces.value);
      status.textContent='读取项目中…';
      body.replaceChildren();
      try{
        const data=await request(path+'?offset='+offset,'GET',undefined,read.signal);
        if(!read.active())return;
        status.textContent=message;
        render(data,path,offset);
      }catch(error){if(read.active())issue(error);}
      finally{read.finish();}
    }
    async function submit(path,method,payload,message){
      if(!current()||scope.write)return;
      const write=scope.write=new AbortController();
      spaces.disabled=true;
      body.inert=true;
      status.textContent='正在保存…';
      let success=false;
      try{
        await request(path,method,payload,write.signal);
        success=true;
      }catch(error){if(current())issue(error);}
      finally{
        if(current()){
          scope.write=undefined;
          spaces.disabled=false;
          body.inert=false;
          if(success)await load(0,message);
        }
      }
    }
    function render(data,path,offset){
      const members=text('section',''),records=text('section','');
      const description=Object.assign(document.createElement('input'),{value:data.description,maxLength:280,placeholder:'项目用途（选填）'});
      description.setAttribute('aria-label','项目说明');
      members.append(text('h3','成员与角色'),description,
        text('p','协作默认关闭。成员只能访问插件密钥已授权的成果。换绑保留成员身份，不会转移插件授权。'));
      const rows=[];
      for(const key of data.keys){
        const line=text('div','');
        line.className='workspace-member';
        const label=key.name+' · '+key.keyId.slice(0,8);
        const role=select(label+' 的角色');
        for(const [value,name] of Object.entries(roles))role.append(option(name,value));
        role.value=key.role||'';
        line.append(text('span',label+(key.enabled?'':'（已撤销）')),role);
        let binding;
        if(key.memberId){
          binding=select(label+' 绑定的密钥');
          binding.append(option(key.enabled?'保留当前绑定':'请换绑或取消角色',key.enabled?key.keyId:''));
          for(const replacement of data.keys.filter(k=>k.enabled&&!k.memberId))
            binding.append(option('换绑至 '+replacement.name+' · '+replacement.keyId.slice(0,8),replacement.keyId));
          line.append(binding);
        }
        rows.push({key,role,binding});
        members.append(line);
      }
      if(!rows.length)members.append(text('p','此空间还没有插件访问密钥。'));
      members.append(button('保存成员与说明',()=>{
        const members=rows.filter(r=>r.role.value).map(({key,role,binding})=>({
          keyId:binding?binding.value:key.keyId,role:role.value,...(key.memberId?{memberId:key.memberId}:{}),
        }));
        if(members.some(m=>!m.keyId)||new Set(members.map(m=>m.keyId)).size!==members.length){
          status.textContent='每个成员须绑定一个有效且不重复的插件密钥。';
          return;
        }
        if(window.confirm('保存「'+data.name+'」成员和说明？尚未执行的步骤将需要重新审批。'))
          void submit(path,'PUT',{expectedRevision:data.revision,description:description.value,members},'项目已保存');
      }));
      records.append(text('h3','工作流与交付'));
      if(!data.runs.length)records.append(text('p','暂无工作流。发起协作后可在这里逐步审批。'));
      for(const run of data.runs){
        const line=text('article',''),step=run.steps[run.step];
        line.append(text('strong',states[run.state]+' · 第 '+(run.step+1)+' / '+run.steps.length+' 步'),
          text('small','工作流 '+run.runId),text('p',[run.input.producer,...run.steps.map(s=>s.pluginId)].join(' → ')));
        const input=run.step===0?run.input:run.results[run.step-1];
        line.append(text('small','输入 '+input.artifactId+' · v'+input.revision+' · '+shortType(input.type)),
          text('small','目标 '+step.pluginId+' @ '+step.version+' · '+shortType(step.type)));
        if(run.delivery)line.append(text('code','交付 '+run.delivery.artifactId+' · v'+run.delivery.revision));
        if(run.canReconcile)line.append(text('small',run.inputRead?'创建人应核对已有结果，不会再次执行。':'输入交付未确认，请核实后结束该计划。'));
        if(run.state==='pending'||run.state==='approved'&&run.needsApproval){
          line.append(button('批准此步骤',()=>{
            if(window.confirm('允许 '+step.pluginId+' 读取这一版本的输入，并生成 '+shortType(step.type)+'？批准本身不会触发执行。'))
              void submit(path+'/runs/'+run.runId+'/approve','POST',{expectedRevision:run.revision},'已批准，等待创建人执行');
          }));
        }
        records.append(line);
      }
      if(offset>0)records.append(button('上一页',()=>load(offset-25)));
      if(data.runs.length===25)records.append(button('下一页',()=>load(offset+25)));
      const layout=text('div','');
      layout.className='workspace-layout';
      layout.append(members,records);
      body.replaceChildren(layout);
    }
    spaces.onchange=()=>load();
    const initial=latestRead(scope,current);
    try{
      const items=await request('/api/admin/spaces','GET',undefined,initial.signal);
      if(!initial.active())return;
      for(const item of items)spaces.append(option(item.name+' · '+item.id.slice(0,8),item.id));
      if(!items.length){status.textContent='请先创建 Space 或插件密钥。';return;}
      initial.finish();
      await load();
    }catch(error){if(initial.active())issue(error);}
    finally{initial.finish();}
  }
  return {open,close};
}
