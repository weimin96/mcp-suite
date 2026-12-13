import {Fault} from './model.js';
import {MAX_TOOLS,TOOL_NAME} from './plugin-gateway-protocol.js';
import {fields,granted,plain,pluginId,scoped,type WorkspaceContext,type WorkspaceKey} from './workspace-policy.js';

type Capability={pluginId:string;name:string;title:string;summary:string;tags:string[]};
type Tool=Record<string,unknown>&{name:string};
const lower=(value:string)=>value.normalize('NFKC').toLowerCase();
const validName=(name:unknown):name is string=>typeof name==='string'&&TOOL_NAME.test(name);

function lexical(text:string) {
  const tokens=text.slice(0,600).normalize('NFKC').replace(/([a-z0-9])([A-Z])/g,'$1 $2')
    .toLowerCase().match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu)??[];
  const terms=new Set<string>();
  for(const word of tokens){
    if(!/^\p{Script=Han}/u.test(word)){terms.add(word);continue;}
    const chars=[...word];
    if(chars.length<3)terms.add(word);
    else for(let i=1;i<chars.length;i++)terms.add(chars[i-1]+chars[i]);
  }
  return terms;
}
function tags(tool:Tool){
  const value=plain(tool._meta)?tool._meta['mcp-suite.io/tags']:undefined;
  return Array.isArray(value)?value.filter((t):t is string=>typeof t==='string'&&t.length>0&&t.length<=36).slice(0,8):[];
}
function describe(id:string,tool:Tool):Capability{
  return {pluginId:id,name:tool.name,title:typeof tool.title==='string'?tool.title.slice(0,96):'',
    summary:typeof tool.description==='string'?tool.description.slice(0,160):'',tags:tags(tool)};
}
function byId(a:{pluginId:string},b:{pluginId:string}){return a.pluginId.localeCompare(b.pluginId);}
function byName(a:Capability,b:Capability){return byId(a,b)||a.name.localeCompare(b.name);}

// Rank only the live, authorized corpus. A repeated boilerplate term must not
// outweigh a rarer subject, and an isolated mention in a long description
// isn't enough to propose a tool for a multi-term task.
function rank(entries:Capability[],terms:Set<string>,query:string,limit:number){
  if(!terms.size)return entries.sort(byName).slice(0,limit).map(entry=>({...entry,score:0}));
  const exact=lower(query.trim());
  const frequency=new Map<string,number>();
  const pool=[];
  const exactPriority=4*terms.size*Math.log1p(entries.length)+1;
  for(const entry of entries){
    const names=lexical(entry.name+' '+entry.title+' '+entry.tags.join(' '));
    const description=lexical(entry.summary+' '+entry.pluginId);
    const evidence=[];
    for(const term of terms){
      const weight=names.has(term)?4:description.has(term)?1:0;
      if(!weight)continue;
      frequency.set(term,(frequency.get(term)??0)+1);
      evidence.push({term,weight});
    }
    const match=lower(entry.name)===exact;
    if(!match&&(!evidence.length||terms.size>=4&&evidence.length===1&&evidence[0].weight===1))continue;
    pool.push({entry,evidence,priority:match?exactPriority:0});
  }
  for(const [term,count] of frequency)frequency.set(term,Math.log1p(entries.length/count));
  for(const {evidence} of pool)for(const item of evidence)item.weight*=frequency.get(item.term)!;
  // Discount terms already covered by higher-ranked tools. A task can ask
  // for several distinct operations; avoid filling the shortlist with near
  // duplicates of the first hit. Limit is at most 32 and terms at most 128.
  const covered=new Set<string>(),results=[];
  while(pool.length&&results.length<limit){
    let best=-1,index=0;
    for(const [i,{entry,evidence,priority}] of pool.entries()){
      let value=priority;
      for(const {term,weight} of evidence)value+=covered.has(term)?weight/2:weight;
      if(value>best||value===best&&byName(entry,pool[index].entry)<0){
        best=value;index=i;
      }
    }
    const [{entry,evidence}]=pool.splice(index,1);
    for(const {term} of evidence)covered.add(term);
    results.push({...entry,score:Math.round(best*100)/100});
  }
  return results;
}

function unavailable(failure:unknown){
  return failure instanceof Fault&&[403,404,409,429,502,503,504].includes(failure.status)||
    failure instanceof Error&&['AbortError','TimeoutError'].includes(failure.name);
}

async function toolsFor(context:WorkspaceContext,key:WorkspaceKey,id:string,signal:AbortSignal) {
  const binding=scoped(context,key,false,undefined,(_db,who)=>granted(who,id));
  const check=()=>scoped(context,key,false,undefined,(_db,who)=>{
    if(granted(who,id,binding.owner).version!==binding.version)throw new Fault(409,'能力所属版本已更改');
  });
  const result=await context.gateway.runPluginTool(key,id,{method:'tools/list'},signal,check);
  check();
  if(!Array.isArray(result.tools)||result.tools.length>MAX_TOOLS)throw new Fault(502,'插件工具声明无效或过多');
  const tools=result.tools.filter((tool):tool is Tool=>plain(tool)&&validName(tool.name)&&plain(tool.inputSchema));
  if(new Set(tools.map(t=>t.name)).size!==tools.length)throw new Fault(502,'插件工具名称重复');
  return tools;
}
export async function contract(context:WorkspaceContext,key:WorkspaceKey,id:string,name:string,signal:AbortSignal){
  if(!validName(name))throw new Fault(400,'工具名无效');
  const tool=(await toolsFor(context,key,id,signal)).find(tool=>tool.name===name);
  if(!tool)throw new Fault(404,'未找到授权工具');
  return {pluginId:id,tool};
}

// Optional discovery: never changes tools/list, populates a cross-key cache or
// sends a user's search text upstream. Fanout, time, snippets and output are bounded.
export async function catalog(context:WorkspaceContext,key:WorkspaceKey,input:unknown,signal:AbortSignal){
  const body=input===undefined?undefined:fields(input,['query','pluginId','limit','tags']);
  const filter=body?.pluginId===undefined?undefined:pluginId(body.pluginId);
  const limit=body?.limit===undefined?12:body.limit;
  const task=body?.query??'',requestedTags=body?.tags??[];
  if(typeof task!=='string'||task.length>128||typeof limit!=='number'||!Number.isInteger(limit)||limit<1||limit>32||
    !Array.isArray(requestedTags)||requestedTags.length>8||!requestedTags.every(t=>typeof t==='string'&&t.trim().length>0&&t.length<=36))
    throw new Fault(400,'任务查询参数无效');
  const terms=lexical(task),expected=requestedTags.map(tag=>lower(tag.trim()));
  if(body&&!terms.size&&!expected.length&&!filter)throw new Fault(400,'请指定任务、标签或插件');
  const grants=scoped(context,key,false,undefined,(_db,who)=>filter?[granted(who,filter)]:Array.from(who.grants.values()));
  const plugins:{pluginId:string;name:string;toolCount:number;tags:string[]}[]=[];
  const matches:Capability[]=[],generations=new Map<string,string>();
  let offset=0;
  const started=performance.now();
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
  async function worker(){
    while(offset<grants.length){
      const {pluginId:id}=grants[offset++];
      if(deadline.aborted)break;
      try{
        const {identity}=await context.gateway.targetFor(id,key,'catalog');
        const tools=await toolsFor(context,key,id,AbortSignal.any([deadline,AbortSignal.timeout(4_000)]));
        const labels=new Set<string>();
        for(const tool of tools){
          const entry=describe(id,tool);
          for(const label of entry.tags)if(labels.size<12)labels.add(label);
          if(body&&expected.every(t=>entry.tags.some(label=>lower(label.trim())===t)))matches.push(entry);
        }
        const manifest=context.store.getPlugin(id).manifest;
        plugins.push({pluginId:id,name:manifest.name??id,toolCount:tools.length,tags:[...labels]});
        generations.set(id,identity);
      }catch(failure){
        if(!unavailable(failure))throw failure;
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(4,grants.length)},worker));
  // A fast result may be stale by the time a slow peer finishes. Revision,
  // workload health and upgrades can change without a version/owner change.
  await Promise.all([...generations].map(async([id,identity])=>{
    try{
      if((await context.gateway.targetFor(id,key,'catalog')).identity!==identity)generations.delete(id);
    }catch(failure){
      if(!unavailable(failure))throw failure;
      generations.delete(id);
    }
  }));
  const ids=scoped(context,key,false,undefined,(_db,who)=>new Set(grants.filter(g=>{
    const actual=who.grants.get(g.pluginId);
    return generations.has(g.pluginId)&&actual?.owner===g.owner&&actual.version===g.version;
  }).map(g=>g.pluginId)));
  const missing=grants.length-ids.size;
  if(missing)context.trace?.mark(ids.size?'partial':'failed');
  const summary=()=>({unavailable:missing,elapsedMs:Math.round(performance.now()-started)});
  if(!body)return {plugins:plugins.filter(p=>ids.has(p.pluginId)).sort(byId),...summary()};
  const results=rank(matches.filter(m=>ids.has(m.pluginId)),terms,task,limit);
  return {results,...summary()};
}
