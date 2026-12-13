// Independent, disposable scoped-v2 MCP server for the collector gate only.
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createMcpHandler,McpServer} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {z} from '@mcp-suite/plugin-sdk';
import {verifyPluginScope} from '@mcp-suite/plugin-sdk/identity';
import {createScopedPluginTelemetry} from '@mcp-suite/plugin-sdk/telemetry';

const {TEST_PRODUCT_ID:pluginId,TEST_PRODUCT_SECRET:secret,TEST_PRODUCT_OTLP:endpoint}=process.env;
const traces=createScopedPluginTelemetry({pluginId,secret,endpoint});
const mcp=createMcpHandler(()=>{
  const server=new McpServer({name:'fixture',version:'1.0.0'});
  server.registerTool('echo',{inputSchema:{text:z.string()}},async({text})=>({
    content:[{type:'text',text}],structuredContent:{text},
  }));
  return server;
},{legacy:'stateless',maxRequestBodySize:256*1024});
const handle=toNodeHandler(mcp,{maxRequestBodySize:256*1024});
const server=createServer((req,res)=>{
  const token=/^Bearer ([!-~]+)$/.exec(req.headers.authorization??'')?.[1];
  if(req.url!=='/mcp'||!verifyPluginScope(secret,token,'request',pluginId))return res.writeHead(401).end();
  traces.observe(req,res);
  const headers={};
  for(const name of ['accept','content-type','mcp-protocol-version','mcp-session-id']){
    if(req.headers[name])headers[name]=req.headers[name];
  }
  void handle({headers,method:req.method,url:req.url,[Symbol.asyncIterator]:()=>req[Symbol.asyncIterator]()},res)
    .catch(()=>{if(res.headersSent)res.destroy();else res.writeHead(500).end();});
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
process.once('SIGTERM',async()=>{
  await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections();});
  await mcp.close();
  await traces.close();
  if(traces.status().dropped||traces.status().pending)process.exitCode=1;
});
console.log('Product ready '+server.address().port);
