// Service tokens never reach this page. All content stays text/DOM; the editor never fetches a source URL.
const el=(tag,txt,cls)=>{const a=document.createElement(tag);if(txt!==undefined)a.textContent=txt;if(cls)a.className=cls;return a;};
const titles={openlayers:'OpenLayers',cesium:'Cesium'};
const button=(label,fn,disabled=false)=>{const b=el('button',label);b.type='button';b.disabled=disabled;b.onclick=fn;return b;};
const pick=(options,value,change)=>{const s=el('select');for(const [k,v] of options){const o=el('option',v);o.value=k;s.append(o);}s.value=value;s.onchange=()=>change(s.value);return s;};
function field(label,input){const l=el('label',label);l.append(input);return l;}
function input(value,change,type='text'){
  const i=el('input');i.type=type;i.value=value??'';i.oninput=()=>change(i.value);return i;
}
function list(nodes,parent=null,depth=0,out=[]){for(const n of nodes){out.push({n,parent,depth,siblings:nodes});if(n.kind==='group')list(n.children,n,depth+1,out);}return out;}
const uid=kind=>kind+'-'+(globalThis.crypto.randomUUID?.()??Array.from(crypto.getRandomValues(new Uint8Array(12)),x=>x.toString(16).padStart(2,'0')).join(''));
function newSource(kind){
  if(kind==='xyz')return {kind,url:''};
  if(kind==='wms')return {kind,url:'',layers:'',version:'1.3.0'};
  return {kind:'wmts',url:'',layer:'',style:'default',matrixSet:'',matrixIds:[]};
}

export function catalogEditor(root,api,onError){
  let products=[],product='',state=null,doc=null,selected=null,dirty=false,busy=false,epoch=0,notice='';
  const base=()=>'/api/admin/default-layers/'+product;
  const canLeave=()=>!dirty||confirm('离开后将丢弃本页尚未保存的修改。继续？');
  const close=()=>{epoch++;selected=null;state=null;doc=null;dirty=false;busy=false;notice='';root.replaceChildren();};
  const section=()=>list(doc.nodes);
  const active=()=>section().find(x=>x.n.id===selected);
  function loadState(data){
    state=data;doc=structuredClone(data.draft.tree);dirty=false;
    if(!active())selected=null;
  }
  async function load(p){
    close();product=p;const gen=epoch;root.append(el('p','正在读取图层树…'));
    try{const data=await api(base());if(gen!==epoch)return;loadState(data);draw();}
    catch(e){if(gen!==epoch)return;root.replaceChildren(el('p',e.message),button('重试',()=>load(p)));}
  }
  function update(){
    dirty=true;notice='';const status=root.querySelector('.catalog-status');
    if(status)status.textContent='尚未保存';const save=root.querySelector('[data-save]'),pub=root.querySelector('[data-publish]');
    if(save)save.disabled=busy;if(pub)pub.disabled=true;
  }
  function edit(fn){fn();update();draw();}
  async function mutation(path,method,payload,success){
    if(busy)return;busy=true;const gen=epoch;draw();
    try{const data=await api(base()+path,method,payload);if(gen!==epoch)return;loadState(data);notice=success;}
    catch(e){if(gen!==epoch)return;notice=e.message||'操作失败，修改仍保留';}
    finally{if(gen===epoch){busy=false;draw();}}
  }
  function drawTree(){
    const left=el('div',undefined,'catalog-tree');
    const tools=el('div',undefined,'catalog-tools');tools.append(el('h3','图层结构'));
    const add=kind=>{
      const row=active(),siblings=row?.n.kind==='group'?row.n.children:row?.siblings??doc.nodes;
      const n=kind==='group'?{kind,id:uid(kind),name:'新分组',children:[]}:{kind,id:uid(kind),name:'新图层',visible:true,opacity:1,source:newSource('xyz')};
      edit(()=>{siblings.push(n);selected=n.id;});root.querySelector('[data-name]')?.focus();
    };
    tools.append(button('+ 分组',()=>add('group')),button('+ 图层',()=>add('layer')));left.append(tools);
    if(!section().length)left.append(el('p','尚无默认图层。先添加一个分组或图层。','catalog-muted'));
    function branch(nodes){
      const ul=el('ul');for(const n of nodes){const li=el('li');const b=button((n.kind==='group'?'▾ ':'')+(n.name||'未命名'),()=>{selected=n.id;draw();root.querySelector('[data-name]')?.focus();});
        b.className='catalog-node';b.dataset.node=n.id;b.setAttribute('aria-pressed',String(selected===n.id));li.append(b);
        if(n.kind==='group'&&n.children.length)li.append(branch(n.children));ul.append(li);}return ul;
    }
    left.append(branch(doc.nodes));return left;
  }
  function detail(){
    const right=el('div',undefined,'catalog-detail'),row=active();
    if(!row){right.append(el('p','选择左侧节点以编辑属性。','catalog-muted'));return right;}
    const {n,parent,siblings}=row,idx=siblings.indexOf(n);
    const name=input(n.name,v=>{n.name=v;const b=[...root.querySelectorAll('[data-node]')].find(b=>b.dataset.node===n.id);if(b)b.textContent=(n.kind==='group'?'▾ ':'')+(v||'未命名');update();});
    name.dataset.name='';name.maxLength=200;right.append(el('h3',n.kind==='group'?'分组属性':'图层属性'),field('名称',name));
    const sub=new Set(n.kind==='group'?list(n.children).map(x=>x.n.id):[]);
    const options=[['','根目录'],...section().filter(x=>x.n.kind==='group'&&x.n!==n&&!sub.has(x.n.id)).map(x=>[x.n.id,'　'.repeat(x.depth)+x.n.name])];
    right.append(field('所属分组',pick(options,parent?.id??'',v=>edit(()=>{const dest=v?section().find(x=>x.n.id===v).n.children:doc.nodes;siblings.splice(idx,1);dest.push(n);}))));
    if(n.kind==='layer'){
      const types=[['xyz','XYZ / TMS']];if(product==='openlayers')types.push(['wms','WMS'],['wmts','WMTS']);
      right.append(field('来源类型',pick(types,n.source.kind,v=>edit(()=>{n.source=newSource(v);}))));
      const src=n.source;
      const url=input(src.url,v=>{src.url=v;update();});url.placeholder=src.kind==='xyz'?'https://tiles.example.org/{z}/{x}/{y}.png':'https://maps.example.org/service';url.autocomplete='off';
      right.append(field('公开服务地址（不含密钥）',url));
      const param=(label,key,optional=false)=>right.append(field(label,input(src[key],v=>{if(!v&&optional)delete src[key];else src[key]=v;update();})));
      if(src.kind==='xyz'){const z=input(src.maxZoom,v=>{if(v==='')delete src.maxZoom;else src.maxZoom=Number(v);update();},'number');z.min=0;z.max=28;z.step=1;right.append(field('最大层级（可选）',z));}
      if(src.kind==='wms'){param('图层标识','layers');right.append(field('WMS 版本',pick([['1.3.0','1.3.0'],['1.1.1','1.1.1']],src.version,v=>{src.version=v;update();})));param('样式（可选）','styles',true);}
      if(src.kind==='wmts'){param('图层标识','layer');param('样式','style');param('矩阵集','matrixSet');right.append(field('矩阵标识（按层级排序，以逗号分隔）',input(src.matrixIds.join(', '),v=>{src.matrixIds=v.split(',').map(x=>x.trim()).filter(Boolean);update();})));}
      if(src.kind!=='xyz')right.append(field('图片格式',pick([['','默认'],['image/png','PNG'],['image/jpeg','JPEG']],src.format??'',v=>{if(v)src.format=v;else delete src.format;update();})));
      const opacity=input(n.opacity,v=>{n.opacity=v===''?null:Number(v);update();},'number');opacity.min=0;opacity.max=1;opacity.step='0.01';
      const vis=el('input');vis.type='checkbox';vis.checked=n.visible;vis.onchange=()=>{n.visible=vis.checked;update();};
      right.append(field('不透明度（0–1）',opacity),field('默认显示 ',vis));
    }
    const actions=el('div',undefined,'catalog-tools');
    actions.append(button('上移',()=>edit(()=>{[siblings[idx-1],siblings[idx]]=[n,siblings[idx-1]];}),idx===0),
      button('下移',()=>edit(()=>{[siblings[idx+1],siblings[idx]]=[n,siblings[idx+1]];}),idx===siblings.length-1),
      button('移除',()=>{if(confirm('从草稿中移除“'+n.name+'”'+(n.kind==='group'?'及下属节点':'')+'？'))edit(()=>{siblings.splice(idx,1);selected=parent?.id??null;});}));
    right.append(actions);return right;
  }
  function draw(){
    root.replaceChildren();const header=el('div',undefined,'row');header.append(el('h2','默认图层树'));
    const selector=pick(products.map(v=>[v,titles[v]]),product,p=>{if(!canLeave()){selector.value=product;return;}load(p);});selector.disabled=busy;
    header.append(field('地图产品',selector));root.append(header);
    const status=el('p',notice||(dirty?'尚未保存':state.publishedRevision?'已发布 v'+state.publishedRevision:'尚未发布'),'catalog-status');
    status.setAttribute('role','status');root.append(status);
    const controls=el('fieldset');controls.disabled=busy;
    const actions=el('div',undefined,'catalog-tools');
    const save=button('保存草稿',()=>mutation('/draft','PUT',{expectedRevision:state.draft.revision,tree:doc},'草稿已保存'),!dirty);save.dataset.save='';
    const pub=button('发布草稿',()=>{if(confirm('向所有 '+titles[product]+' 地图端发布此草稿？'))mutation('/publish','POST',{expectedRevision:state.draft.revision},'已发布到 '+titles[product]);},dirty||state.draft.revision===0||state.draftMatchesPublished);pub.dataset.publish='';
    actions.append(save,pub,button('重新加载',()=>{if(canLeave())load(product);}));
    const columns=el('div',undefined,'catalog-layout');columns.append(drawTree(),detail());controls.append(actions,columns);
    const history=el('section',undefined,'catalog-history');history.append(el('h3','发布历史'));
    if(!state.history.items.length)history.append(el('p','此产品暂无发布记录。','catalog-muted'));
    for(const r of state.history.items){
      const item=el('div',undefined,'catalog-history-row'),when=new Date(r.publishedAt).toLocaleString();
      item.append(el('span','v'+r.revision+(r.revision===state.publishedRevision?' · 当前版本':'')+(r.restoredFrom?' · 从 v'+r.restoredFrom+' 恢复':'')+' · '+when));
      if(r.revision!==state.publishedRevision)item.append(button('回滚到 v'+r.revision,()=>{if(confirm('把 v'+r.revision+' 重新发布到 '+titles[product]+'？已保存的草稿不变。'))mutation('/rollback','POST',{expectedRevision:state.draft.revision,revision:r.revision},'回滚已发布，草稿未更改');},dirty));history.append(item);
    }
    if(state.history.nextBefore)history.append(button('更早版本',async()=>{const gen=epoch,cursor=state.history.nextBefore;try{const page=await api(base()+'/history?before='+cursor);if(gen===epoch&&state.history.nextBefore===cursor){state.history.items.push(...page.items);state.history.nextBefore=page.nextBefore;draw();}}catch(e){if(gen===epoch)onError(e);}}));
    controls.append(history);root.append(controls);
  }
  async function open(enabled){
    products=enabled;if(!products.length){root.replaceChildren(el('h2','默认图层树'),el('p','未配置地图产品。'));return;}
    await load(products.includes(product)?product:products[0]);
  }
  return {open,close,canLeave,isDirty:()=>dirty};
}
