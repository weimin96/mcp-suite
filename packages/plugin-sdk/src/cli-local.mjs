import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {RESOURCE_MIME_TYPE} from '@modelcontextprotocol/ext-apps/server';
import {fingerprintToolSchema,isMcpToolName} from '../dist/plugin-release.js';
import {contractSnapshot} from './cli-contract.mjs';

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
  for(let page=0;page<8;page++){
    const result=await read(cursor?{cursor}:undefined);
    items.push(...result[label]);
    if(items.length>512)throw Error('Too many '+label);
    cursor=result.nextCursor;
    if(cursor===undefined)return items;
    if(typeof cursor!=='string'||!cursor||cursor.length>2048||seen.has(cursor))throw Error('Invalid or repeated '+label+' cursor');
    seen.add(cursor);
  }
  throw Error('Too many '+label+' pages');
}

export const probeProject=(dir,manifest)=>withLocalProject(dir,manifest,({snapshot})=>snapshot);

// Probe and studio deliberately share startup, authenticated transport,
// discovery and teardown. Only the studio callback can request a live call.
export async function withLocalProject(dir,manifest,run){
  assertLocalProject(manifest);
  const token=randomBytes(32).toString('hex');
  const child=spawn(process.execPath,['app.mjs'],{
    cwd:dir,stdio:['ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,PLUGIN_PORT:'0',PLUGIN_HOST:'127.0.0.1',MCP_UPSTREAM_TOKEN:token},
  });
  const outcome=once(child,'close');
  child.stderr.resume();
  const lifetime=new AbortController();
  const stop=()=>lifetime.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  outcome.then(stop,stop);
  const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(15000)]);
  const client=new Client({name:'mcp-plugin-probe',version:'1.0.0'},{
    versionNegotiation:{mode:'legacy'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[RESOURCE_MIME_TYPE]}}}
  });
  try{
    const origin=await new Promise((resolve,reject)=>{
      let log='';
      const timeout=()=>reject(Error(lifetime.signal.aborted?'Local plugin stopped before listening':'Local plugin startup timed out'));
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
    const localUrl=(path,fallback)=>new URL('/'+(path||fallback).replace(/^\//,''),origin);
    const health=await fetch(localUrl(manifest.runtime.healthPath,'health'),{signal,redirect:'error'});
    await health.body?.cancel();
    if(!health.ok)throw Error('Plugin /health failed: '+health.status);
    const transport=new StreamableHTTPClientTransport(localUrl(manifest.runtime.mcpPath,'mcp'),{
      requestInit:{headers:{authorization:'Bearer '+token}},
      fetch:(url,init)=>fetch(url,{...init,redirect:'error',
        signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(15000),...(init?.signal?[init.signal]:[])])}),
    });
    await client.connect(transport,options);
    const capabilities=client.getServerCapabilities();
    const tools=capabilities?.tools?await discover(p=>client.listTools(p,options),'tools'):[];
    const resources=capabilities?.resources?await discover(p=>client.listResources(p,options),'resources'):[];
    if(manifest.capabilities.includes('mcp')&&!tools.length)throw Error('No MCP tools discovered');
    const names=new Set(),ui=new Set(manifest.readiness?.uiResources??[]),views=new Map(),html=new Map();
    for(const {uri} of resources)if(uri.startsWith('ui://'))ui.add(uri);
    for(const tool of tools){
      if(!isMcpToolName(manifest.id,tool.name)||names.has(tool.name))throw Error('Invalid or duplicate tool name');
      fingerprintToolSchema(tool.inputSchema,tool.outputSchema);
      names.add(tool.name);
      const uri=tool._meta?.ui?.resourceUri??tool._meta?.['ui/resourceUri'];
      if(uri!==undefined){ui.add(uri);views.set(tool.name,uri);}
    }
    for(const name of manifest.readiness?.requiredTools??[])if(!names.has(name))throw Error('Missing required tool: '+name);
    if(ui.size>16)throw Error('Too many MCP App resources');
    const uiResources=[];
    let totalBytes=0;
    for(const uri of ui){
      if(typeof uri!=='string'||!/^ui:\/\/[^\s\u0000-\u001f\u007f]{1,1019}$/.test(uri)||!capabilities?.resources)throw Error('Invalid MCP App resource declaration');
      const {contents}=await client.readResource({uri},options);
      const item=contents.length===1?contents[0]:undefined;
      if(item?.uri!==uri||item.mimeType!==RESOURCE_MIME_TYPE||typeof item.text===typeof item.blob)
        throw Error('Invalid MCP App resource: '+uri);
      // Keep the UI bytes private to this session. The non-interactive
      // probe never prints or executes them.
      const bytes=typeof item.text==='string'?Buffer.from(item.text):Buffer.from(item.blob,'base64');
      totalBytes+=bytes.length;
      if(!bytes.length||totalBytes>8*1024*1024)throw Error('Empty or oversized MCP App resources');
      if(bytes.includes(token))throw Error('App contains an upstream credential');
      html.set(uri,bytes);
      uiResources.push({uri,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
    }
    const snapshot={
      contract:contractSnapshot(manifest),
      id:manifest.id,version:manifest.version,server:client.getServerVersion(),health:health.status,
      tools:tools.map(({name,inputSchema,outputSchema})=>({name,inputSchema,outputSchema,...(views.has(name)&&{uiResource:views.get(name)})})),
      uiResources,resources:resources.map(({uri,mimeType})=>({uri,mimeType})),
    };
    const encoded=JSON.stringify(snapshot);
    if(encoded.includes(token)||Buffer.byteLength(encoded)>8*1024*1024)throw Error('Unsafe or oversized local plugin metadata');
    const result=await run({snapshot,signal:lifetime.signal,
      preview(name){
        const bytes=html.get(views.get(name));
        if(!bytes||bytes.length>256*1024)throw Error('MCP App is missing or exceeds the preview limit');
        return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
      },
      async call(name,args){
        if(!names.has(name)||lifetime.signal.aborted)throw Error('Unavailable tool');
        const result=await client.callTool({name,arguments:args},undefined,{timeout:15000,signal:lifetime.signal});
        const encoded=JSON.stringify(result);
        if(encoded.includes(token)||Buffer.byteLength(encoded)>512*1024)throw Error('Unsafe or oversized result');
        return result;
      },
    });
    if(child.exitCode!==null||child.signalCode!==null)throw Error('Local plugin stopped unexpectedly');
    return result;
  }finally{
    process.off('SIGINT',stop);process.off('SIGTERM',stop);
    lifetime.abort();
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
