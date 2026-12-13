import {once} from 'node:events';
import {createConnection} from 'node:net';
import {chmodSync,lstatSync,mkdirSync,unlinkSync} from 'node:fs';
import {createServer,request,type IncomingMessage,type RequestListener,type Server,type ServerResponse} from 'node:http';
import {dirname,isAbsolute,normalize} from 'node:path';
import {legacyViewerRequestHeaders} from './compat/legacy-products.js';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';

const bodyLimit=1024*1024;
const requestFields=['authorization','accept','content-type','content-length','mcp-session-id','mcp-protocol-version',
  'last-event-id','mcp-method','mcp-name','traceparent',...legacyViewerRequestHeaders];
const responseFields=['content-type','cache-control','mcp-session-id','mcp-protocol-version','x-mcp-trace-id',
  'content-security-policy','referrer-policy','x-frame-options','www-authenticate','retry-after','allow','x-accel-buffering'];

function checkSocket(path:string,creating=false){
  if(!isAbsolute(path)||normalize(path)!==path||!path.endsWith('.sock')||Buffer.byteLength(path)>100||
    /[\x00-\x1f]/.test(path))throw Error('MCP_CONTROL_MCP_SOCKET 须为本机绝对 Unix socket 路径');
  if(creating)mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const dir=lstatSync(dirname(path));
  if(!dir.isDirectory()||dir.uid!==process.getuid?.()||(dir.mode&0o077)!==0)throw Error('MCP 入口目录必须为仅所有者可访问的私有目录');
  if(!creating){
    const info=lstatSync(path);
    if(!info.isSocket()||info.uid!==dir.uid||(info.mode&0o077)!==0)throw Error('MCP 入口只允许使用同一账户的私有 Unix socket');
  }
}

// Deliberately not a general reverse proxy. Never resolve a client-supplied
// URL, fold dot segments or decode an encoded path before the route gate.
function admit(req:IncomingMessage):number {
  const match=/^\/mcp(?:\/([^/?#]+))?(?:\?sessionId=([A-Za-z0-9._:%-]{1,384}))?$/.exec(req.url??'');
  if(!match||match[1]&&!isPluginId(match[1]))return 404;
  // Accept encoding of selector values (e.g. ':' as '%3A') but never
  // decode or normalize the actual HTTP route.
  if(match[2]!==undefined){
    const selector=new URLSearchParams('sessionId='+match[2]).get('sessionId');
    if(!selector||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(selector))return 404;
  }
  if(!['POST','GET','DELETE'].includes(req.method??''))return 405;
  const headers=req.headers;
  if(headers.origin!==undefined)return 403;
  if(headers.upgrade||headers.expect||headers['content-encoding']&&headers['content-encoding']!=='identity')return 400;
  if(requestFields.some(field=>(req.headersDistinct[field]?.length??0)>1))return 400;
  if(req.method!=='POST'&&(headers['transfer-encoding']||Number(headers['content-length']??0)!==0))return 400;
  if(Number(headers['content-length']??0)>bodyLimit)return 413;
  return 0;
}
function reject(res:ServerResponse,status:number){
  if(res.destroyed||res.writableEnded)return;
  if(res.headersSent){res.destroy();return;}
  res.writeHead(status,{'cache-control':'no-store','connection':'close','content-type':'application/json'}).end(JSON.stringify({error:'MCP 入口请求不可用'}));
}
async function stop(server:Server){
  const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
  server.closeAllConnections();
  await closed;
}

// Runs in the control process. The same route handlers and session object
// serve direct and ingress traffic: no separate auth cache or second writer.
export async function startMcpSocket(app:RequestListener,socket:string|undefined){
  if(socket===undefined)return;
  checkSocket(socket,true);
  // SIGKILL can leave a socket inode even after the lifecycle lease is gone.
  // Only unlink a verified dead endpoint, never a live listener or a file
  // substituted while the probe was outstanding.
  const old=lstatSync(socket,{throwIfNoEntry:false,bigint:true});
  if(old){
    checkSocket(socket);
    const refused=await new Promise<boolean>(resolve=>{
      const client=createConnection(socket);
      client.setTimeout(1000,()=>{client.destroy();resolve(false);});
      client.once('connect',()=>{client.destroy();resolve(false);});
      client.once('error',(error:NodeJS.ErrnoException)=>resolve(error.code==='ECONNREFUSED'));
    });
    const latest=lstatSync(socket,{bigint:true});
    if(!refused||old.dev!==latest.dev||old.ino!==latest.ino)throw Error('MCP 入口 socket 已被占用或发生变化');
    unlinkSync(socket);
  }
  const server=createServer({requestTimeout:30_000,headersTimeout:10_000},(req,res)=>{
    const status=admit(req);
    if(status)return reject(res,status);
    req.headers.host='localhost';
    app(req,res);
  });
  server.listen(socket);
  await once(server,'listening');
  try{chmodSync(socket,0o600);}catch(e){await stop(server);throw e;}
  return {close:()=>stop(server)};
}

// Runs without control tokens, a registry, plugin configuration or Docker.
// A disconnected authority returns 503; dispatches are NEVER replayed.
export async function startMcpIngress(socket:string,port:number){
  checkSocket(socket);
  if(!Number.isInteger(port)||port<0||port>65535)throw Error('MCP_INGRESS_PORT 无效');
  let active=0;
  const server=createServer({requestTimeout:30_000,headersTimeout:10_000},(req,res)=>{
    const status=admit(req);
    if(status)return reject(res,status);
    if(active>=64)return reject(res,429);
    try{checkSocket(socket);}catch{return reject(res,503);}
    ++active;
    const headers:Record<string,string>={host:'localhost'};
    for(const key of requestFields){
      const value=req.headers[key];
      if(typeof value==='string')headers[key]=value;
    }
    const upstream=request({socketPath:socket,agent:false,path:req.url,method:req.method,headers},reply=>{
      if(res.destroyed||res.writableEnded){reply.destroy();return;}
      for(const key of responseFields){
        const value=reply.headers[key];
        if(value!==undefined)res.setHeader(key,value);
      }
      res.setHeader('x-content-type-options','nosniff');
      res.setHeader('cache-control','no-store');
      res.writeHead(reply.statusCode??502);
      res.flushHeaders();
      reply.once('error',()=>reject(res,502));
      reply.once('aborted',()=>reject(res,502));
      reply.pipe(res);
    });
    upstream.once('error',()=>reject(res,503));
    upstream.setTimeout(75_000,()=>{reject(res,504);upstream.destroy();});
    let bytes=0;
    req.on('data',(chunk:Buffer)=>{
      bytes+=chunk.length;
      if(bytes>bodyLimit){req.unpipe(upstream);reject(res,413);upstream.destroy();}
    });
    req.once('error',()=>upstream.destroy());
    res.once('close',()=>{--active;upstream.destroy();});
    req.pipe(upstream);
  });
  server.maxConnections=96;
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  if(!addr||typeof addr==='string'){await stop(server);throw Error('无法取得独立 MCP 入口地址');}
  return {origin:'http://127.0.0.1:'+addr.port,close:()=>stop(server)};
}
