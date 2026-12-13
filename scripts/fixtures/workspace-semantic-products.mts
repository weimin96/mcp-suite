import assert from 'node:assert/strict';
import {fork,spawn,type ChildProcess} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {productTasks} from './workspace-semantic-product-tasks.mjs';

const host='127.0.0.1',catalog='/api/workspace/v1/capabilities';
const suite=fileURLToPath(new URL('../../',import.meta.url));
const round=(n:number)=>Number(n.toFixed(2));
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const weight=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
type Tool={name:string;title?:string;description?:string;_meta?:Record<string,unknown>;inputSchema:unknown};
type Hit={pluginId:string;name:string};
const key=(row:Hit)=>row.pluginId+':'+row.name;
const frozen:Record<string,string>={
  'openlayers.mcp':'7f5977213b46084a79a2203a9c236a54d9d8db99574a21e3f5c3083b6ad757dc',
  'modra.mcp':'2fb3851dc19d9e66ac9f887fe1fcfceff587369c4846cee116f82a491ff0b318',
  'product.ppt':'94546bd046889b2d1464bf1d4b42a7f3ce554d875e02c17e82ba970d909949eb',
};
function text(tool:Tool){
  const labels=tool._meta?.['mcp-suite.io/tags'];
  const tags=Array.isArray(labels)?labels.filter(t=>typeof t==='string'&&t.length>0&&t.length<=36).slice(0,8):[];
  return [tool.title?.slice(0,96),tool.description?.slice(0,160),...tags].filter(Boolean).join('。')||tool.name;
}
async function port(){
  const listener=createServer().listen(0,host);
  await once(listener,'listening');
  const address=listener.address();
  assert.ok(address&&typeof address==='object');
  await new Promise<void>(done=>listener.close(()=>done()));
  return address.port;
}
async function stop(child:ChildProcess){
  if(child.exitCode!==null||child.signalCode!==null)return;
  const exit=once(child,'exit');
  if(child.connected)child.disconnect();
  else child.kill('SIGTERM');
  const force=setTimeout(()=>child.kill('SIGKILL'),5000);
  try{await exit;}finally{clearTimeout(force);}
}

// The shell wrapper checks out *only* pinned archives under a temporary root.
// Product keys, tenant, model endpoint, data dirs and control DB are ephemeral.
export async function nativeCatalog(t:TestContext,endpoint:string,model:string){
  assert.ok(process.env.MCP_DISCOVERY_PRODUCT_BUILD,'run via scripts/bench-workspace-semantic-products.sh');
  const built=resolve(process.env.MCP_DISCOVERY_PRODUCT_BUILD);
  const products=[
    {id:'openlayers.mcp',folder:'openlayers-mcp',entry:'apps/runtime/dist/cli.js',env:(p:string)=>({
      OPENLAYERS_NATIVE_PLUGIN:'1',OPENLAYERS_RUNTIME_PORT:p,OPENLAYERS_HOST:host})},
    {id:'modra.mcp',folder:'modra',cwd:'apps/server',entry:'dist/index.js',env:(p:string)=>({
      MODRA_NATIVE_PLUGIN:'1',PORT:p,HOST:host,MODRA_WORKERS:'1'})},
    {id:'product.ppt',folder:'ppt-mcp',entry:'dist/cli.js',env:(p:string)=>({PPT_MCP_PORT:p,PPT_MCP_HOST:host})},
  ];
  const bindings=[];
  for(const {id} of products)bindings.push({id,port:await port()});
  const dir=await mkdtemp(join(tmpdir(),'discovery-products-'));
  const children:ChildProcess[]=[];
  const isolated=(home:string)=>({PATH:process.env.PATH,HOME:home,TMPDIR:home,NODE_ENV:'production'});
  const control=fork(join(suite,'scripts/smoke-workspace-local.mjs'),[],{
    cwd:suite,env:isolated(dir),execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc']});
  t.after(async()=>{
    await stop(control);
    await Promise.all(children.map(stop));
    await rm(dir,{recursive:true,force:true});
  });
  const hello=once(control,'message',{signal:AbortSignal.timeout(15_000)});
  control.send({bindings,endpoint,model});
  const [{origin,admin}]=await hello;
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  async function api(path:string,token:string,method='GET',body?:unknown,status=200,match?:string){
    const response=await fetch(origin+path,{method,headers:{authorization:'Bearer '+token,
      ...(match&&{'if-match':match}),...(body!==undefined&&{'content-type':'application/json'})},
      body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(20_000)});
    assert.equal(response.status,status,method+' '+path+': HTTP '+response.status);
    return {body:await response.json(),etag:response.headers.get('etag')};
  }
  for(const [index,p] of products.entries()){
    const root=join(built,p.folder),home=join(dir,p.id);
    await mkdir(home,{mode:0o700});
    const manifest=JSON.parse(await readFile(join(root,'plugin/plugin-manifest.json'),'utf8'));
    assert.equal(manifest.id,p.id);
    const values={MCP_UPSTREAM_TOKEN:randomBytes(32).toString('hex'),
      ...(manifest.config.some((s:{key:string})=>s.key==='MCP_WORKSPACE_GATEWAY')&&{MCP_WORKSPACE_GATEWAY:origin})};
    const child:ChildProcess=spawn(process.execPath,[p.entry],{cwd:join(root,p.cwd??''),stdio:'ignore',
      env:{...isolated(home),...p.env(String(bindings[index].port)),...values,MCP_RESOURCE_DATA_DIR:home}});
    children.push(child);
    for(let i=0;;i++){
      assert.equal(child.exitCode??child.signalCode,null,p.id+' exited during startup');
      try{
        const response=await fetch('http://'+host+':'+bindings[index].port+manifest.runtime.healthPath,{
          headers:{authorization:'Bearer '+values.MCP_UPSTREAM_TOKEN},redirect:'error',signal:AbortSignal.timeout(1000)});
        await response.body?.cancel();
        assert.ok(response.ok,p.id+' health '+response.status);
        break;
      }catch(error){
        if((error as {cause?:{code?:string}}).cause?.code!=='ECONNREFUSED')throw error;
        assert.ok(i<140,p.id+' startup timeout');
        await delay(75);
      }
    }
    const path='/api/admin/plugins/'+p.id;
    await api('/api/admin/plugins',admin,'POST',manifest,201);
    for(const [suffix,body] of [['/config',{values}],['/desired-state',{desiredState:'enabled'}]] as const){
      const before=await api(path+(suffix==='/config'?suffix:''),admin);
      assert.ok(before.etag);
      await api(path+suffix,admin,'PUT',body,200,before.etag);
    }
    for(let i=0;;i++){
      assert.equal(child.exitCode??child.signalCode,null,p.id+' exited');
      const state=(await api(path,admin)).body;
      if(state.observedState==='ready')break;
      assert.ok(i<160,p.id+' readiness timeout: '+state.lastError);
      await delay(100);
    }
  }
  const grants=products.map(p=>p.id);
  const issue=async(name:string,scope:string[],spaceId?:string)=>
    (await api('/api/admin/plugin-keys',admin,'POST',{name,grants:scope,spaceId},201)).body;
  const editor=await issue('fixture: all',grants);
  const {spaceId}=editor.record;
  const narrow=await issue('fixture: model only',[grants[1]],spaceId);
  await api('/api/admin/workspaces/'+spaceId,admin,'PUT',{expectedRevision:0,description:'',
    members:[editor,narrow].map(({record})=>({keyId:record.id,role:'viewer'}))});

  // Read actual MCP declarations. No product tool is ever called, not even
  // those claiming to be read-only. All approved labels must come from here.
  const {Client,StreamableHTTPClientTransport}=createRequire(join(built,'ppt-mcp/package.json'))('@modelcontextprotocol/client');
  const full:{pluginId:string;tools:Tool[]}[]=[];
  const declarations=new Map<string,Tool>();
  for(const pluginId of grants){
    const client=new Client({name:'discovery-only',version:'1.0'});
    const tools:Tool[]=[];
    try{
      await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/'+pluginId,origin),{
        requestInit:{headers:{authorization:'Bearer '+editor.key}},
      }),{versionNegotiation:{mode:'legacy'}});
      let cursor:string|undefined;
      do{
        const list=await client.listTools({cursor});
        tools.push(...list.tools);
        assert.ok(tools.length<=512);
        cursor=list.nextCursor;
      }while(cursor);
    }finally{await client.close();}
    full.push({pluginId,tools});
    for(const tool of tools)declarations.set(pluginId+':'+tool.name,tool);
  }
  const inventory=(await api(catalog,editor.key)).body;
  assert.equal(inventory.unavailable,0);
  for(const {pluginId,tools} of full){
    assert.equal(inventory.plugins.find((p:Hit)=>p.pluginId===pluginId)?.toolCount,tools.length);
    const labelsSha256=hash(tools.map(d=>[d.name,text(d)]));
    assert.equal(labelsSha256,frozen[pluginId],pluginId+' discovery labels changed; report as a new catalog');
    t.diagnostic(JSON.stringify({pluginId,tools:tools.length,labelsSha256}));
  }
  for(const task of productTasks)for(const name of task.expected)assert.ok(declarations.has(name),'target unavailable: '+name);
  const labels=new Set([...declarations.values()].map(text));
  const queries=new Set(productTasks.map(q=>q.query));
  return {queries,labels,async evaluate(hybrid:boolean,measure?:(x:unknown)=>number){
    const mode=hybrid?{mode:'hybrid'}:{};
    const missed:number[]=[],falseRecommendations:number[]=[],latency:number[]=[],details:number[]=[];
    const falseCandidates:Record<number,string[]>={};
    let targets=0,found=0,positives=0,selected=0,wrong=0,accepted=0,modelQueries=0,bytes=0,tokens=0;
    for(const [index,{query,expected}] of productTasks.entries()){
      const start=performance.now();
      const {body:{results,unavailable,ranking}}=await api(catalog+'/search',editor.key,'POST',{query,...mode,limit:3});
      latency.push(performance.now()-start);
      assert.equal(unavailable,0);
      if(hybrid&&ranking.mode==='hybrid'){modelQueries++;if(ranking.accepted)accepted++;}
      if(!hybrid)assert.equal(ranking,undefined);
      const ranked=results.map(key);
      targets+=expected.length;
      found+=expected.filter(name=>ranked.includes(name)).length;
      if(!expected.length){
        if(results.length){falseRecommendations.push(index+1);falseCandidates[index+1]=ranked;}
        continue;
      }
      positives++;
      const contracts=[];
      for(const hit of results.slice(0,expected.length)){
        selected++;
        if(!expected.includes(key(hit)))wrong++;
        const detail=(await api(catalog+'/'+hit.pluginId+'/'+hit.name,editor.key)).body;
        assert.equal(detail.tool.name,hit.name);
        assert.deepEqual(detail.tool.inputSchema,declarations.get(key(hit))?.inputSchema);
        contracts.push(detail);
      }
      details.push(performance.now()-start);
      if(!expected.every(name=>ranked.slice(0,expected.length).includes(name)))missed.push(index+1);
      const payload={catalog:inventory.plugins,results,contracts};
      bytes+=weight(payload);
      if(measure)tokens+=measure(payload);
    }
    let denied=0;
    for(const pluginId of [grants[0],grants[2]]){
      const query=full.find(p=>p.pluginId===pluginId)!.tools[0].name;
      await api(catalog+'/search',narrow.key,'POST',{query,pluginId,...mode},403);
      await api(catalog+'/'+pluginId+'/'+query,narrow.key,'GET',undefined,403);
      denied+=2;
    }
    const traces=(await api('/api/admin/plugin-traces?limit=100',admin)).body;
    assert.ok(traces.some((r:{method:string})=>r.method==='capabilities/search'));
    assert.ok(traces.every((r:{plugins:{toolDispatches:number}[]})=>r.plugins.every(p=>p.toolDispatches===0)));
    function times(values:number[]){
      values.sort((a,b)=>a-b);
      return {p50:round(values[Math.ceil(.5*values.length)-1]),p95:round(values[Math.ceil(.95*values.length)-1])};
    }
    return {queries:productTasks.length,targets,found,positives,allContracts:positives-missed.length,
      selected,wrong,missed,negatives:productTasks.length-positives,falseRecommendations,falseCandidates,accepted,modelQueries,
      denied,toolCalls:0,fullBytes:weight(full),meanSelectedBytes:Math.round(bytes/positives),
      ...(measure&&{fullTokens:measure(full),meanSelectedTokens:Math.round(tokens/positives)}),
      searchMs:times(latency),searchAndDetailsMs:times(details)};
  }};
}
