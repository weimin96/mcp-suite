import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer,request} from 'node:http';
import type {Duplex} from 'node:stream';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/db.js';
import {makeApp,config} from '../src/app.js';
import {PluginRuntimeController} from '../src/plugin-runtime.js';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';

test('application gateway uses independent virtual hosts, single-use tickets, revision-bound sessions, HTTP and WebSocket',{timeout:15000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),'mcp-app-proxy-'));
 const store=new Store(join(dir,'control.sqlite'));await store.init();
 const token=randomBytes(32).toString('hex');
 const oldOrigin=process.env.MCP_CONTROL_APPLICATION_ORIGIN,oldAdmin=process.env.MCP_CONTROL_PUBLIC_ORIGIN;
 process.env.MCP_CONTROL_APPLICATION_ORIGIN='http://apps.example.test';
 process.env.MCP_CONTROL_PUBLIC_ORIGIN='http://admin.example.test';
 const upstream=createServer(async(req,res)=>{
  if(req.url==='/health'){res.end('ok');return;}
  if(req.url==='/start'){res.setHeader('content-type','text/html');res.setHeader('set-cookie','appCookie=fixture; Domain=example.test; Path=/');res.end('<html>Application fixture</html>');return;}
  if(req.url==='/redirect'){res.writeHead(302,{Location:'/start'});res.end();return;}
  if(req.url==='/external'){res.writeHead(302,{Location:'https://external.invalid/'});res.end();return;}
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  res.setHeader('etag','"7"');res.setHeader('content-type','application/json');res.end(JSON.stringify({path:req.url,body:Buffer.concat(chunks).toString(),cookie:req.headers.cookie,authorization:req.headers.authorization,origin:req.headers.origin,ifMatch:req.headers['if-match']}));
 });
 const peers=new Set<Duplex>();
 upstream.on('upgrade',(req,socket)=>{
  peers.add(socket);socket.once('close',()=>peers.delete(socket));socket.once('end',()=>socket.destroy());
  assert.equal(req.url,'/socket');
  const proof=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+proof+'\r\n\r\n');
  socket.on('data',bytes=>socket.write(bytes)); // test byte transparency only
 });
 upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
 const up=upstream.address();assert.ok(up&&typeof up==='object');
 const controller=new PluginRuntimeController(store,{pollMs:50});controller.start();
 const app=makeApp(store,config({MCP_CONTROL_ADMIN_TOKEN:token}),controller);
 const server=app.listen(0,'127.0.0.1');app.locals.pluginApplicationGateway.attach(server);await once(server,'listening');
 const addr=server.address();assert.ok(addr&&typeof addr==='object');const base='http://127.0.0.1:'+addr.port;
 try{
  for(const id of ['fixture.app-a','fixture.app-b']){
   store.registerPlugin(validatePluginManifest({schemaVersion:1,id,version:'1.0.0',capabilities:['app'],runtime:{kind:'remote',url:'http://127.0.0.1:'+up.port+'/mcp',appUrl:'http://127.0.0.1:'+up.port+'/start',healthUrl:'http://127.0.0.1:'+up.port+'/health'}}));
   controller.setDesiredState(id,'enabled');await controller.waitForState(id,'ready',3000);
  }
  const issue=async(id:string)=>{
   const r=await fetch(base+'/api/admin/plugins/'+id+'/application',{headers:{authorization:'Bearer '+token}});assert.equal(r.status,200,await r.clone().text());return new URL((await r.json()).url);
  };
  const a=await issue('fixture.app-a'),b=await issue('fixture.app-b');
  assert.notEqual(a.host,b.host);assert.match(a.host,/^[a-f0-9]{32}\.apps\.example\.test$/);
  // Fetch implementations may overwrite Host; use the actual HTTP wire header.
  const get=(path:string,host=a.host,cookie?:string,init:RequestInit={})=>new Promise<Response>((resolve,reject)=>{
   const headers={host,...(cookie?{cookie}:{}),...Object.fromEntries(new Headers(init.headers))};
   const q=request(base+path,{method:init.method??'GET',headers},r=>{
    const chunks:Buffer[]=[];r.on('data',b=>chunks.push(b));r.on('error',reject);r.on('end',()=>{
      const out=new Headers();for(let i=0;i<r.rawHeaders.length;i+=2)out.append(r.rawHeaders[i]!,r.rawHeaders[i+1]!);
      resolve(new Response(new Uint8Array(Buffer.concat(chunks)),{status:r.statusCode,headers:out}));
    });
   });q.setTimeout(3000,()=>q.destroy(Error('request timeout '+path)));q.on('error',reject);q.end(typeof init.body==='string'?init.body:undefined);
  });
  assert.equal((await get('/api/admin/plugins',a.host,undefined,{headers:{authorization:'Bearer '+token}})).status,401,'no admin routing on plugin host');
  assert.equal((await get(a.pathname,b.host)).status,401);
  const exchange=await get(a.pathname);
  assert.equal(exchange.status,303);assert.equal(exchange.headers.get('location'),'/start');
  const session=exchange.headers.get('set-cookie')!.split(';')[0]!;
  assert.match(exchange.headers.get('set-cookie')!,/HttpOnly/);assert.doesNotMatch(exchange.headers.get('set-cookie')!,/Domain=/i);
  assert.equal((await get(a.pathname)).status,401,'ticket consumed');
  assert.equal((await get('/start',b.host,session)).status,401,'session scoped to host');
  const page=await get('/start',a.host,session);
  assert.equal(page.status,200);assert.match(await page.text(),/Application fixture/);
  assert.doesNotMatch(page.headers.get('set-cookie')!,/Domain=/i);
  const api=await get('/api/echo?x=1',a.host,session+'; appCookie=fixture',{method:'POST',headers:{origin:a.origin,'content-type':'text/plain','if-match':'"6"'},body:'proof'});
  assert.equal(api.status,200,await api.clone().text());
  assert.equal(api.headers.get('etag'),'"7"');
  assert.deepEqual(await api.json(),{path:'/api/echo?x=1',body:'proof',cookie:'appCookie=fixture',origin:'http://127.0.0.1:'+up.port,ifMatch:'"6"'});
  assert.equal((await get('/api/echo',a.host,session,{method:'POST',headers:{origin:b.origin},body:'deny'})).status,403);
  assert.equal((await get('/api/echo',a.host,session,{headers:{authorization:'Bearer '+token}})).status,403);
  assert.equal((await get('/redirect',a.host,session)).headers.get('location'),a.origin+'/start');
  assert.equal((await get('/external',a.host,session)).status,502);
  await new Promise<void>((resolve,reject)=>{
   const req=request(base+'/socket',{headers:{host:a.host,cookie:session,origin:a.origin,connection:'Upgrade',upgrade:'websocket','sec-websocket-key':randomBytes(16).toString('base64'),'sec-websocket-version':'13'}});
   req.once('error',reject);req.once('response',r=>{r.resume();reject(Error('upgrade rejected '+r.statusCode));});
   req.once('upgrade',(r,socket)=>{
    assert.equal(r.statusCode,101);
    const timer=setTimeout(()=>{socket.destroy();reject(Error('tunnel timeout'));},2000);
    socket.once('data',chunk=>{clearTimeout(timer);assert.equal(chunk.toString(),'websocket-proof');socket.destroy();resolve();});
    socket.write('websocket-proof');
   });req.end();
  });
  controller.setDesiredState('fixture.app-a','disabled');
  assert.equal((await get('/start',a.host,session)).status,503);
 }finally{
  app.locals.pluginApplicationGateway.close();for(const peer of peers)peer.destroy();await controller.close();server.closeAllConnections();upstream.closeAllConnections();
  await Promise.all([new Promise<void>(r=>server.close(()=>r())),new Promise<void>(r=>upstream.close(()=>r()))]);
  await store.close();await rm(dir,{recursive:true,force:true});
  if(oldOrigin===undefined)delete process.env.MCP_CONTROL_APPLICATION_ORIGIN;else process.env.MCP_CONTROL_APPLICATION_ORIGIN=oldOrigin;
  if(oldAdmin===undefined)delete process.env.MCP_CONTROL_PUBLIC_ORIGIN;else process.env.MCP_CONTROL_PUBLIC_ORIGIN=oldAdmin;
 }
});
