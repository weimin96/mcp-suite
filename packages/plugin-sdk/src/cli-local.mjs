import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {RESOURCE_MIME_TYPE} from '@modelcontextprotocol/ext-apps/server';

function assertLocalProject(manifest){
  if(manifest.runtime.kind!=='container'||manifest.runtime.engine||manifest.runtime.identity==='scoped-v2')
    throw Error('Use the isolated native fixture for binary, WASI, scoped or remote runtimes');
}

// Run only an explicitly selected local JS project. Never execute paths or commands
// supplied by a manifest, signed archive, catalog, or tool response.
export async function devProject(dir,manifest){
  assertLocalProject(manifest);
  if(!process.env.MCP_UPSTREAM_TOKEN)throw Error('Set MCP_UPSTREAM_TOKEN before dev');
  const app=spawn(process.execPath,['app.mjs'],{cwd:dir,stdio:'inherit',env:{...process.env,PLUGIN_HOST:'127.0.0.1'}});
  const stop=()=>app.kill('SIGTERM');
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  try{
    const [status,signal]=await once(app,'exit');
    if(status!==0&&signal!=='SIGTERM'&&signal!=='SIGINT')throw Error('Development server exited: '+(signal??status));
  }finally{process.off('SIGTERM',stop);process.off('SIGINT',stop);}
}

async function discover(read,label){
  const seen=new Set(),items=[];
  let cursor;
  for(let page=0;page<32;page++){
    const result=await read(cursor?{cursor}:undefined);
    items.push(...result[label]);
    if(items.length>2048)throw Error('Too many '+label);
    cursor=result.nextCursor;
    if(!cursor)return items;
    if(seen.has(cursor))throw Error('Repeated '+label+' cursor');
    seen.add(cursor);
  }
  throw Error('Too many '+label+' pages');
}

export async function probeProject(dir,manifest){
  assertLocalProject(manifest);
  const token=randomBytes(32).toString('hex');
  const child=spawn(process.execPath,['app.mjs'],{
    cwd:dir,stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,PLUGIN_PORT:'0',PLUGIN_HOST:'127.0.0.1',MCP_UPSTREAM_TOKEN:token},
  });
  const outcome=once(child,'close');
  child.stderr.resume();
  const signal=AbortSignal.timeout(15000);
  const client=new Client({name:'mcp-plugin-probe',version:'1.0.0'},{
    versionNegotiation:{mode:'legacy'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[RESOURCE_MIME_TYPE]}}}
  });
  try{
    const origin=await new Promise((resolve,reject)=>{
      let log='';
      const timeout=()=>reject(Error('Local plugin startup timed out'));
      signal.addEventListener('abort',timeout,{once:true});
      const done=()=>{signal.removeEventListener('abort',timeout);child.stdout.off('data',read);child.stdout.resume();};
      const read=chunk=>{
        log+=chunk;
        const match=/(?:^|\n)Plugin listening at (http:\/\/127\.0\.0\.1:\d{1,5})\r?\n/.exec(log);
        if(match){done();resolve(match[1]);}
        else if(log.length>65536){done();reject(Error('Local plugin did not report a loopback port'));}
      };
      child.stdout.on('data',read);
      outcome.then(()=>{done();reject(Error('Local plugin exited before listening. Install dependencies in the project first.'));},reject);
    });
    const options={signal,timeout:15000};
    const health=await fetch(origin+'/health',{signal,redirect:'error'});
    await health.body?.cancel();
    if(!health.ok)throw Error('Plugin /health failed: '+health.status);
    const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{
      requestInit:{headers:{authorization:'Bearer '+token}},
      fetch:(url,init)=>fetch(url,{...init,redirect:'error',signal:init?.signal?AbortSignal.any([signal,init.signal]):signal}),
    });
    await client.connect(transport,options);
    const capabilities=client.getServerCapabilities();
    const tools=capabilities?.tools?await discover(p=>client.listTools(p,options),'tools'):[];
    const resources=capabilities?.resources?await discover(p=>client.listResources(p,options),'resources'):[];
    if(manifest.capabilities.includes('mcp')&&!tools.length)throw Error('No MCP tools discovered');
    const names=new Set();
    for(const tool of tools){
      if(names.has(tool.name)||tool.inputSchema?.type!=='object')throw Error('Invalid or duplicate tool contract: '+tool.name);
      names.add(tool.name);
      const uri=tool._meta?.ui?.resourceUri;
      if(uri&&!resources.some(r=>r.uri===uri&&r.mimeType===RESOURCE_MIME_TYPE))throw Error('Missing declared MCP App resource: '+uri);
    }
    return {
      id:manifest.id,version:manifest.version,server:client.getServerVersion(),health:health.status,
      tools:tools.map(({name,inputSchema,outputSchema})=>({name,inputSchema,outputSchema})),
      resources:resources.map(({uri,mimeType})=>({uri,mimeType})),
    };
  }finally{
    try{await client.close();}
    finally{
      if(child.exitCode===null&&child.signalCode===null){
        child.kill('SIGTERM');
        await Promise.race([outcome,sleep(2000,undefined,{ref:false})]);
        if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      }
      await outcome;
    }
  }
}
