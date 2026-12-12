import {element,text,button,status,message,run} from './ui.js';

export async function loadResources(state,detail){
  const record=detail.record;
  const root=detail.resources;
  const active=()=>state.active(detail);
  const read=state.read('resources',detail);
  const output=status();
  root.replaceChildren(text('h4','资源'),button('刷新资源',()=>void loadResources(state,detail)),output);
  try{
    const [rows,policy]=await detail.api.resources(read.signal);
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
            await detail.api.bind(kind,{endpoint:address.value,credential:credential.value});
            credential.value='';
            if(active())await state.afterWrite(detail,'资源凭据已更新');
          },detail);
        };
        section.append(form);
      }else{
        const output=status();
        const rotate=button('轮换凭据',()=>void run(state,rotate,output,async()=>{
          if(!confirm('确认轮换 '+kind+' 的凭据？新凭据将在下次启用时生效。'))return;
          const result=await detail.api.rotate(kind);
          if(active())await state.afterWrite(detail,result.applyOnNextEnable?'凭据已更新，下次启用时生效':'凭据已更新');
        },detail));
        section.append(rotate,output);
      }
      root.append(section);
    }
    if(record.manifest.resources?.storage)root.append(text('p','持久存储 · '+record.manifest.resources.storage.mountPath));
  }catch(error){if(read.active())message(output,error.message);}
  finally{read.finish();}
}

export async function loadRetained(state,cursor=''){
  const parts=state.parts,output=parts['retained-status'],list=parts['retained-list'];
  const read=state.read('retained');
  message(output,'正在加载保留资源…');
  parts['retained-more'].hidden=true;
  try{
    const data=await state.api.retained(cursor,read.signal);
    if(!read.active())return;
    if(!Array.isArray(data.resources))throw new Error('资源清单无效');
    list.replaceChildren(...data.resources.map(resource=>{
      const row=element('div',{className:'plugin-resource-row'}),feedback=status();
      row.append(text('strong',resource.pluginId+' · '+resource.kind),text('small','资源编号 '+resource.resourceId+' · '+resource.mode));
      if(resource.archiveRef){
        row.append(text('p','归档 '+resource.archiveRef),text('code',resource.archiveSha256),text('small',resource.archiveVerifiedAt?'最近摘要校验 '+new Date(resource.archiveVerifiedAt).toLocaleString():'尚未校验实际归档文件'));
        row.append(button('校验归档',event=>void run(state,event.currentTarget,feedback,async()=>{
          const proof=await state.api.verifyArchive(resource.resourceId);
          if(!state.active())return;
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
            await state.api.archive(resource.resourceId,{owner:resource.owner,archiveRef:ref.value.trim(),sha256:sha.value.trim(),bytes:Number(size.value)});
            if(state.active())await loadRetained(state,cursor);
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
