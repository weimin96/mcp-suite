import {Fault} from './model.js';
import {fields,granted,plain,pluginId,scoped,type WorkspaceContext,type WorkspaceKey} from './workspace-policy.js';

type Capability={pluginId:string;name:string;title:string;summary:string;tags:string[]};
type Tool=Record<string,unknown>&{name:string};
const lower=(value:string)=>value.normalize('NFKC').toLowerCase();
const validName=(name:unknown):name is string=>typeof name==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(name);

function lexical(text:string) {
  const tokens=lower(text.slice(0,600).replace(/([a-z])([A-Z])/g,'$1 $2')).match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)??[];
  const terms=new Set<string>();
  for(const word of tokens){
    if(!/^\p{Script=Han}+$/u.test(word)||word.length<3)terms.add(word);
    else for(let i=1;i<word.length;i++)terms.add(word.slice(i-1,i+1));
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
function rank(entry:Capability,terms:Set<string>){
  const names=lexical(entry.name+' '+entry.title+' '+entry.tags.join(' '));
  const description=lexical(entry.summary+' '+entry.pluginId);
  let score=0;
  for(const term of terms)score+=names.has(term)?4:description.has(term)?1:0;
  return score;
}

async function toolsFor(context:WorkspaceContext,key:WorkspaceKey,id:string,signal:AbortSignal) {
  const binding=scoped(context,key,false,undefined,(_db,who)=>granted(who,id));
  const check=()=>scoped(context,key,false,undefined,(_db,who)=>{
    if(granted(who,id,binding.owner).version!==binding.version)throw new Fault(409,'能力所属版本已更改');
  });
  const result=await context.gateway.runPluginTool(key,id,{method:'tools/list'},signal,check);
  check();
  if(!Array.isArray(result.tools)||result.tools.length>512)throw new Fault(502,'插件工具声明无效或过多');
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
  const terms=lexical(task),expected=requestedTags.map(lower);
  if(body&&!terms.size&&!expected.length&&!filter)throw new Fault(400,'请指定任务、标签或插件');
  const grants=scoped(context,key,false,undefined,(_db,who)=>filter?[granted(who,filter)]:Array.from(who.grants.values()));
  const plugins:{pluginId:string;name:string;toolCount:number;tags:string[]}[]=[];
  const matches:(Capability&{score:number})[]=[];
  let offset=0,unavailable=0;
  const started=performance.now();
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(12_000)]);
  async function worker(){
    while(offset<grants.length){
      const {pluginId:id}=grants[offset++];
      if(deadline.aborted){unavailable++;continue;}
      try{
        const tools=await toolsFor(context,key,id,AbortSignal.any([deadline,AbortSignal.timeout(4_000)]));
        const labels=new Set<string>();
        for(const tool of tools){
          const entry=describe(id,tool);
          for(const label of entry.tags)if(labels.size<12)labels.add(label);
          if(!body||!expected.every(t=>entry.tags.map(lower).includes(t)))continue;
          const score=rank(entry,terms);
          if(!terms.size||score)matches.push({...entry,score});
        }
        const manifest=context.store.getPlugin(id).manifest;
        plugins.push({pluginId:id,name:manifest.name??id,toolCount:tools.length,tags:[...labels]});
      }catch(failure){
        if(failure instanceof Fault&&[403,404,409,429,502,503,504].includes(failure.status)||failure instanceof Error&&['AbortError','TimeoutError'].includes(failure.name)){
          unavailable++;continue;
        }
        throw failure;
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(4,grants.length)},worker));
  const ids=scoped(context,key,false,undefined,(_db,who)=>new Set(grants.filter(g=>{
    const actual=who.grants.get(g.pluginId);
    return actual?.owner===g.owner&&actual.version===g.version;
  }).map(g=>g.pluginId)));
  const byId=(a:{pluginId:string},b:{pluginId:string})=>a.pluginId.localeCompare(b.pluginId);
  const elapsedMs=Math.round(performance.now()-started);
  if(!body)return {plugins:plugins.filter(p=>ids.has(p.pluginId)).sort(byId),unavailable,elapsedMs};
  const results=matches.filter(m=>ids.has(m.pluginId)).sort((a,b)=>b.score-a.score||byId(a,b)||a.name.localeCompare(b.name)).slice(0,limit);
  return {results,unavailable,elapsedMs};
}
