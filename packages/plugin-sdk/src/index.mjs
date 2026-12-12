import {createHash,timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createMcpHandler,McpServer} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {registerAppResource,registerAppTool,RESOURCE_MIME_TYPE} from '@modelcontextprotocol/ext-apps/server';
export {McpServer,registerAppResource,registerAppTool,RESOURCE_MIME_TYPE};
export {z} from 'zod';
const tokenPattern=/^[!-~]{1,4096}$/;
const idPattern=/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const digest=value=>createHash('sha256').update(value).digest();
export function pluginManagementTag({owner,configRevision}){
  if(typeof owner!=='string'||!/^[a-f0-9]{32}$/.test(owner)||!Number.isSafeInteger(configRevision)||configRevision<1)throw Error('Invalid plugin management snapshot');
  return '"'+owner+':'+configRevision+'"';
}
export function configFromEnv(env=process.env){
  const raw=env.PLUGIN_PORT??'8080',port=Number(raw),token=env.MCP_UPSTREAM_TOKEN;
  if(!/^\d{1,5}$/.test(raw)||port>65535||!token||!tokenPattern.test(token)||token.includes(','))throw Error('PLUGIN_PORT or MCP_UPSTREAM_TOKEN is invalid');
  return {host:env.PLUGIN_HOST??'127.0.0.1',port,token,
    resources:{postgres:env.MCP_RESOURCE_POSTGRES_URL,redis:env.MCP_RESOURCE_REDIS_URL,redisPrefix:env.MCP_RESOURCE_REDIS_PREFIX,dataDir:env.MCP_RESOURCE_DATA_DIR}};
}
export async function startPlugin({name,version,register,host='127.0.0.1',port=8080,token}){
  if(!token||!tokenPattern.test(token)||token.includes(','))throw Error('MCP_UPSTREAM_TOKEN is required');
  const hash=digest(token);
  const mcp=createMcpHandler(()=>{const server=new McpServer({name,version});register(server);return server;},{legacy:'stateless',maxRequestBodySize:256*1024});
  const handle=toNodeHandler(mcp,{maxRequestBodySize:256*1024});
  const server=createServer({headersTimeout:10000,requestTimeout:20000},(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'");
    const reject=(status,message)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify({error:message}));};
    if(req.headers.origin!==undefined)return reject(403,'Browser origin forbidden');
    if(req.url==='/health'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});res.end('{"ok":true}');return;}
    if(req.url!=='/mcp')return reject(404,'Not found');
    const supplied=/^Bearer ([!-~]+)$/i.exec(req.headers.authorization??'')?.[1];
    if(!supplied||!tokenPattern.test(supplied)||supplied.includes(',')||!timingSafeEqual(hash,digest(supplied)))return reject(401,'Unauthorized');
    const {authorization,...headers}=req.headers;
    void handle({headers,method:req.method,url:req.url,[Symbol.asyncIterator]:()=>req[Symbol.asyncIterator]()},res).catch(()=>{
      if(res.headersSent)res.destroy();else reject(500,'MCP request failed');
    });
  });
  server.listen(port,host);
  try{await once(server,'listening');}catch(e){await mcp.close();throw e;}
  const address=server.address();
  const origin='http://'+(address.family==='IPv6'?'['+address.address+']':address.address)+':'+address.port;
  let closing;
  return {origin,close(){return closing??=Promise.all([new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeIdleConnections();}),mcp.close()]).then(()=>undefined);}};
}
export function runPlugin(options){
  return startPlugin(options).then(runtime=>{
    console.log('Plugin listening at '+runtime.origin);
    for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{void runtime.close().catch(()=>{process.exitCode=1;});});
    return runtime;
  });
}
/** Calls are scoped by a distinct administrator-issued source→target credential. */
export async function callPlugin({gateway,pluginId,token,tool,arguments:args={},timeoutMs=15000}){
  if(!idPattern.test(pluginId)||pluginId.length>96||!/^mcpcall_[A-Za-z0-9_-]{43}$/.test(token)||typeof tool!=='string'||!tool||tool.length>128)throw Error('Invalid cross-plugin invocation');
  const origin=new URL(gateway);
  if(!['http:','https:'].includes(origin.protocol)||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('Invalid gateway origin');
  if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000)throw Error('Invalid timeout');
  const signal=AbortSignal.timeout(timeoutMs);
  const client=new Client({name:'mcp-suite-plugin-sdk',version:'0.5.0'},{versionNegotiation:{mode:'legacy'}});
  const transport=new StreamableHTTPClientTransport(new URL('/mcp/'+encodeURIComponent(pluginId),origin),{
    requestInit:{headers:{Authorization:'Bearer '+token}},
    fetch:(input,init)=>fetch(input,{...init,redirect:'error',signal:init?.method==='DELETE'?AbortSignal.timeout(2000):init?.signal?AbortSignal.any([signal,init.signal]):signal})
  });
  try{await client.connect(transport,{timeout:timeoutMs});return await client.callTool({name:tool,arguments:args},undefined,{timeout:timeoutMs});}
  finally{
    // Closing the transport alone does not release the gateway's MCP session.
    try{await transport.terminateSession();}catch{ /* A revoked/expired session is reclaimed by the gateway. */ }
    finally{await client.close();}
  }
}

/** One enrollment per target. Renew lazily before a new call; never replay a tool. */
export function createLeasedPluginCaller({gateway,pluginId,enrollment,ttlSeconds=300}){
  if(typeof enrollment!=='string'||!/^mcpenroll_[A-Za-z0-9_-]{43}$/.test(enrollment))throw Error('Invalid plugin enrollment');
  return leaseCaller(gateway,pluginId,enrollment,ttlSeconds,false);
}

/** An injected identity proves the current container generation, never scope.
 * Explicitly select the target; only the gateway decides which edge is live. */
export function createWorkloadPluginCaller({gateway,pluginId,identity=process.env.MCP_WORKLOAD_IDENTITY,ttlSeconds=300}){
  if(typeof identity!=='string'||!/^mcpwork_[a-f0-9]{32}\.(?:0|[1-9][0-9]{0,15})\.[A-Za-z0-9_-]{43}$/.test(identity))throw Error('Invalid workload identity');
  return leaseCaller(gateway,pluginId,identity,ttlSeconds,true);
}

function leaseCaller(gateway,pluginId,proof,ttlSeconds,workload){
  const origin=new URL(gateway);
  if(!['http:','https:'].includes(origin.protocol)||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('Invalid gateway origin');
  if(typeof pluginId!=='string'||!idPattern.test(pluginId)||pluginId.length>96||!Number.isInteger(ttlSeconds)||ttlSeconds<30||ttlSeconds>300)throw Error('Invalid plugin enrollment');
  let cached,inflight,closed=false;
  async function renew(){
    const response=await fetch(new URL('/api/plugin-call-leases',origin),{
      method:'POST',headers:{Authorization:'Bearer '+proof,'Content-Type':'application/json',Accept:'application/json'},
      body:JSON.stringify(workload?{targetId:pluginId,ttlSeconds}:{ttlSeconds}),redirect:'error',signal:AbortSignal.timeout(10000)
    });
    if(!response.ok){await response.body?.cancel();throw Error('Plugin lease exchange failed ('+response.status+')');}
    const reader=response.body?.getReader();
    if(!reader)throw Error('Invalid plugin lease response');
    const chunks=[];let size=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>8192){await reader.cancel();throw Error('Plugin lease response too large');}chunks.push(value);}}
    finally{reader.releaseLock();}
    let value;try{value=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Error('Invalid plugin lease response');}
    const expiresAt=Date.parse(value?.expiresAt);
    if(!/^mcpcall_[A-Za-z0-9_-]{43}$/.test(value?.key??'')||value.targetId!==pluginId||!Number.isFinite(expiresAt)||expiresAt<=Date.now()+1000||expiresAt>Date.now()+ttlSeconds*1000+5000)throw Error('Invalid plugin lease response');
    if(closed)throw Error('Plugin caller closed');
    return cached={key:value.key,expiresAt};
  }
  async function lease(minimum){
    if(closed)throw Error('Plugin caller closed');
    if(cached&&cached.expiresAt-Date.now()>minimum)return cached;
    const pending=inflight??=renew();
    try{
      const value=await pending;
      if(value.expiresAt-Date.now()<=minimum)throw Error('Plugin lease is too short for requested timeout');
      return value;
    }finally{if(inflight===pending)inflight=undefined;}
  }
  return {
    async call({tool,arguments:args={},timeoutMs=15000}){
      if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000||timeoutMs+2000>=ttlSeconds*1000)throw Error('Invalid timeout for plugin lease');
      const proof=await lease(timeoutMs+2000);
      if(closed)throw Error('Plugin caller closed');
      // Do not retry a tool on a transport/auth failure: it may have side effects.
      try{return await callPlugin({gateway,pluginId,token:proof.key,tool,arguments:args,timeoutMs});}
      catch(error){if(cached===proof)cached=undefined;throw error;}
    },
    close(){closed=true;cached=undefined;}
  };
}
