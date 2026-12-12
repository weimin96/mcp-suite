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
export function configFromEnv(env=process.env){
  const raw=env.PLUGIN_PORT??'8080',port=Number(raw),token=env.MCP_UPSTREAM_TOKEN;
  if(!/^\d{1,5}$/.test(raw)||port>65535||!token||!tokenPattern.test(token)||token.includes(','))throw Error('PLUGIN_PORT or MCP_UPSTREAM_TOKEN is invalid');
  return {host:env.PLUGIN_HOST??'127.0.0.1',port,token,
    resources:{postgres:env.MCP_RESOURCE_POSTGRES_URL,redis:env.MCP_RESOURCE_REDIS_URL,dataDir:env.MCP_RESOURCE_DATA_DIR}};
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
  const client=new Client({name:'mcp-suite-plugin-sdk',version:'0.1.0'},{versionNegotiation:{mode:'legacy'}});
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
