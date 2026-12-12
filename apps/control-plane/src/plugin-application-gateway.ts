import {legacyViewerRequestHeaders} from './compat/legacy-products.js';
import {verifyScopedPluginIdentity,isScopedPluginSecret,signScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity';
import {randomBytes,createHash} from 'node:crypto';
import {request as httpRequest,type IncomingMessage,type Server,type ServerResponse} from 'node:http';
import {request as httpsRequest} from 'node:https';
import type {Duplex} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import type {Request,Response,NextFunction} from 'express';
import type {Store} from './db.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import type {PluginLicense} from './plugin-license.js';
import {Fault,digest} from './model.js';

const TICKET_TTL=60_000,SESSION_TTL=30*60_000,MAX_ENTRIES=512,MAX_REQUEST=32*1024*1024,MAX_RESPONSE=128*1024*1024;
const EXCHANGE='/__suite__/exchange/',NATIVE_EXCHANGE='/__suite__/native/';
type Binding={id:string;host:string;identity:string;expires:number;keyId?:string;spaceId?:string;sessionId?:string};
type Resolved={url:URL;identity:string;instance:string;upstreamToken?:string};
const token=()=>randomBytes(32).toString('base64url');
const tokenPattern=/^[A-Za-z0-9_-]{43}$/;
const parseOrigin=(raw:string)=>{
  const url=new URL(raw);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('应用网关须使用无路径的 HTTP(S) 来源');
  return url;
};
function appTarget(raw:string|undefined){
  if(!raw||raw.length>2048||/[\\\s\u0000-\u001f\u007f?#]/.test(raw))throw new Fault(503,'插件应用地址无效');
  let url:URL;
  try{url=new URL(raw);}catch{throw new Fault(503,'插件应用地址无效');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname.startsWith('//')||url.pathname.startsWith('/__suite__/'))throw new Fault(503,'插件应用地址无效');
  return url;
}
const requestPath=(raw:string|undefined,origin:URL)=>{
  if(!raw||raw.length>8192||!raw.startsWith('/')||raw.startsWith('//')||/[\\\u0000-\u001f\u007f]/.test(raw))throw new Fault(400,'应用请求路径无效');
  const url=new URL(raw,origin);
  if(url.origin!==origin.origin||url.pathname.startsWith('/__suite__/'))throw new Fault(404,'应用路径不可用');
  return url;
};
const allowedRequest=['accept','accept-language','content-type','content-length','range','if-match','if-none-match','if-modified-since','if-range','authorization',...legacyViewerRequestHeaders,'sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions'] as const;
const allowedResponse=['content-type','content-length','content-encoding','content-disposition','content-range','accept-ranges','etag','last-modified','vary','content-security-policy','cross-origin-resource-policy','cross-origin-opener-policy','cross-origin-embedder-policy'] as const;
const frameHeaders={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'};
const cleanError=(error:unknown)=>error instanceof Fault?error:new Fault(502,'应用网关请求失败');

export class PluginApplicationGateway {
  private readonly tickets=new Map<string,Binding>();
  private readonly sessions=new Map<string,Binding>();
  private readonly nativeUsed=new Map<string,number>();
  private readonly domain:URL;
  private readonly admin:URL;
  private readonly cookieName:string;
  private readonly active=new Map<string,number>();
  private readonly sockets=new Set<Duplex>();
  close(){for(const socket of this.sockets)socket.destroy();this.sockets.clear();this.tickets.clear();this.sessions.clear();this.nativeUsed.clear();}
  constructor(private readonly store:Store,private readonly controller:PluginRuntimeController,private readonly license:PluginLicense|undefined,raw:string,admin:string,private readonly controlSecrets:ReadonlySet<string>){
    this.domain=parseOrigin(raw);this.admin=parseOrigin(admin);
    if(!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(this.domain.hostname)||
      this.admin.hostname===this.domain.hostname||this.admin.hostname.endsWith('.'+this.domain.hostname))throw Error('应用网关域名须为独立域名后缀，不能包含管理后台');
    this.cookieName=this.domain.protocol==='https:'?'__Host-mcps-app':'mcps-app';
  }
  private origin(id:string){
    const label=createHash('sha256').update(id).digest('hex').slice(0,32);
    const url=new URL(this.domain.href);url.hostname=label+'.'+this.domain.hostname;return url;
  }
  publicOrigin(id:string){return this.origin(id).origin;}
  matches(host:string|undefined){
    if(!host||/[\\/@\s]/.test(host))return false;
    try{const url=new URL(this.domain.protocol+'//'+host);const hostname=url.hostname.replace(/\.$/,'');return hostname===this.domain.hostname||hostname.endsWith('.'+this.domain.hostname);}catch{return false;}
  }
  private expectedHost(host:string|undefined,id:string){
    return host?.toLowerCase()===this.origin(id).host;
  }
  private prune(){
    const now=Date.now();
    for(const [id,until] of this.nativeUsed)if(until<=now)this.nativeUsed.delete(id);
    for(const map of [this.tickets,this.sessions])for(const [key,value] of map)if(value.expires<=now)map.delete(key);
  }
  private async resolve(id:string):Promise<Resolved>{
    this.license?.assertAllowed(id);
    const current=this.store.getPluginRuntime(id);
    if(current.registration.desiredState!=='enabled'||!current.registration.manifest.capabilities.includes('app'))throw new Fault(503,'插件应用未就绪');
    const runtime=await this.controller.resolve(id);
    const url=appTarget(runtime.appUrl);
    const next=this.store.getPluginRuntime(id);
    if(next.owner!==current.owner||next.revision!==current.revision||next.registration.desiredState!=='enabled')throw new Fault(503,'插件应用运行代际已变更');
    if(url.origin===this.admin.origin||this.matches(url.host))throw new Fault(503,'插件应用上游不能指向管理后台或应用网关');
    return {url,identity:digest(JSON.stringify([current.owner,current.revision,url.href])),instance:digest(JSON.stringify([current.owner,current.revision])),upstreamToken:runtime.upstreamToken};
  }
  async issue(id:string){
    this.prune();const target=await this.resolve(id);
    if(this.tickets.size>=MAX_ENTRIES)throw new Fault(429,'应用访问票据数量已达上限');
    const secret=token(),origin=this.origin(id);
    this.tickets.set(digest(secret),{id,host:origin.host,identity:target.identity,expires:Date.now()+TICKET_TTL});
    return {url:new URL(EXCHANGE+secret,origin).href,expiresAt:new Date(Date.now()+TICKET_TTL).toISOString()};
  }
  private cookie(req:IncomingMessage){
    const matches=(req.headers.cookie??'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(this.cookieName+'='));
    return matches.length===1?matches[0]!.slice(this.cookieName.length+1):undefined;
  }
  private activeKey(id:string,keyId:string,spaceId?:string){
    return this.store.pluginAccessRead(db=>Boolean(db.prepare('SELECT 1 FROM mcp_plugin_keys k JOIN mcp_plugin_key_grants g ON g.key_id=k.id WHERE k.id=? AND k.revoked_at IS NULL AND k.space_id=? AND g.plugin_id=?').get(keyId,spaceId??'',id)));
  }
  private async admit(req:IncomingMessage){
    this.prune();
    const raw=this.cookie(req),entry=raw&&tokenPattern.test(raw)?this.sessions.get(digest(raw)):undefined;
    if(!entry||!this.expectedHost(req.headers.host,entry.id)||entry.expires<=Date.now())throw new Fault(401,'应用访问会话无效或已过期');
    if(entry.keyId&&!this.activeKey(entry.id,entry.keyId,entry.spaceId))throw new Fault(401,'插件授权已撤销');
    const target=await this.resolve(entry.id);
    if(target.identity!==entry.identity)throw new Fault(401,'插件运行状态已变更，请重新打开应用');
    return {entry,target,publicOrigin:this.origin(entry.id)};
  }
  private originCheck(req:IncomingMessage,origin:URL,upgrade=false){
    if(upgrade||!['GET','HEAD','OPTIONS'].includes(req.method??'')){
      if(req.headers.origin!==origin.origin)throw new Fault(403,'应用请求来源未通过');
    }else if(req.headers.origin!==undefined&&req.headers.origin!==origin.origin)throw new Fault(403,'应用请求来源未通过');
  }
  private requestHeaders(req:IncomingMessage,url:URL,upgrade=false,entry?:Binding,target?:Resolved){
    const headers:Record<string,string>={host:url.host};
    for(const key of allowedRequest){
      const value=req.headers[key];
      if(typeof value==='string'){
        if(key==='authorization'&&this.controlSecrets.has(value.replace(/^Bearer /i,'')))throw new Fault(403,'不能向插件应用传递管理凭据');
        if(!upgrade&&key.startsWith('sec-websocket-'))continue;
        headers[key]=value;
      }
    }
    const cookies=(req.headers.cookie??'').split(';').map(v=>v.trim()).filter(v=>v&&!v.startsWith(this.cookieName+'='));
    if(cookies.length)headers.cookie=cookies.join('; ');
    if(req.headers.origin!==undefined)headers.origin=url.origin;
    if(entry?.keyId){
      if(!entry.sessionId||!entry.spaceId||!target||!isScopedPluginSecret(target.upstreamToken))throw new Fault(401,'插件应用身份不可用');
      headers['x-mcp-suite-viewer-scope']=signScopedPluginIdentity(target.upstreamToken,{kind:'viewer-request',pluginId:entry.id,keyId:entry.keyId,spaceId:entry.spaceId,instance:target.instance,sessionId:entry.sessionId,appOrigin:this.publicOrigin(entry.id)});
    }
    if(upgrade){headers.connection='Upgrade';headers.upgrade='websocket';}
    return headers;
  }
  private responseCookies(values:string[]|undefined){
    return (values??[]).flatMap(value=>{
      const parts=value.split(';').map(v=>v.trim()),first=parts.shift()??'';
      if(!first.includes('=')||first.split('=',1)[0]?.trim()===this.cookieName||/[\r\n]/.test(first))return [];
      const attributes=parts.filter(v=>!/^domain=/i.test(v)&&!/^secure$/i.test(v));
      if(!attributes.some(v=>/^samesite=/i.test(v)))attributes.push('SameSite=Lax');
      if(this.domain.protocol==='https:')attributes.push('Secure');
      return [[first,...attributes].join('; ')];
    });
  }
  private acquire(id:string){
    const n=this.active.get(id)??0;if(n>=32)throw new Fault(429,'应用并发请求已达上限');
    this.active.set(id,n+1);let released=false;
    return ()=>{if(released)return;released=true;const left=(this.active.get(id)??1)-1;if(left)this.active.set(id,left);else this.active.delete(id);};
  }
  middleware=(req:Request,res:Response,next:NextFunction)=>{
    if(!this.matches(req.headers.host))return next();
    // No path on an application host is ever dispatched to the admin router.
    void this.serve(req,res).catch(error=>{
      if(res.headersSent||res.destroyed){res.destroy();return;}
      const failure=cleanError(error);res.set(frameHeaders).status(failure.status).json({error:failure.message});
    });
  };
  private async serve(req:Request,res:Response){
    res.set(frameHeaders);this.prune();
    if(req.path.startsWith(NATIVE_EXCHANGE)){
      const raw=req.path.slice(NATIVE_EXCHANGE.length);
      if(req.method!=='GET'||req.originalUrl!==req.path||raw.length>2048)throw new Fault(401,'应用访问票据无效');
      const registration=this.store.listPlugins().find(p=>this.expectedHost(req.headers.host,p.manifest.id));
      if(!registration||registration.manifest.runtime.kind!=='container'||registration.manifest.runtime.identity!=='scoped-v2')throw new Fault(401,'应用访问票据无效');
      const id=registration.manifest.id,state=this.store.getPluginRuntime(id);
      const runtime=await this.controller.resolve(id);
      const proof=isScopedPluginSecret(runtime.upstreamToken)?verifyScopedPluginIdentity(runtime.upstreamToken,raw,'viewer'):undefined;
      if(!proof||proof.pluginId!==id||proof.appOrigin!==this.publicOrigin(id)||proof.instance!==digest(JSON.stringify([state.owner,state.revision]))||!this.activeKey(id,proof.keyId,proof.spaceId))throw new Fault(401,'应用访问票据无效或授权已撤销');
      const hash=digest(raw);
      if(this.nativeUsed.has(hash)||this.nativeUsed.size>=MAX_ENTRIES||this.sessions.size>=MAX_ENTRIES)throw new Fault(401,'应用访问票据已使用或容量不足');
      this.nativeUsed.set(hash,proof.expiresAt);
      const target=await this.resolve(id),fresh=this.store.getPluginRuntime(id);
      if(fresh.owner!==state.owner||fresh.revision!==state.revision||!this.activeKey(id,proof.keyId,proof.spaceId))throw new Fault(401,'插件运行状态已变更');
      const session=token();
      this.sessions.set(digest(session),{id,keyId:proof.keyId,spaceId:proof.spaceId,sessionId:proof.sessionId,host:this.origin(id).host,identity:target.identity,expires:Date.now()+SESSION_TTL});
      res.set('Set-Cookie',this.cookieName+'='+session+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+SESSION_TTL/1000+(this.domain.protocol==='https:'?'; Secure':''));
      return res.redirect(303,target.url.pathname+'?'+new URLSearchParams({sessionId:proof.sessionId}));
    }
    if(req.path.startsWith(EXCHANGE)){
      const raw=req.path.slice(EXCHANGE.length),hash=tokenPattern.test(raw)?digest(raw):'',entry=this.tickets.get(hash);
      if(req.method!=='GET'||req.originalUrl!==req.path||!entry||!this.expectedHost(req.headers.host,entry.id)||entry.expires<=Date.now())throw new Fault(401,'应用访问票据无效或已过期');
      // Consume synchronously before awaiting anything, preventing ticket replay.
      this.tickets.delete(hash);
      const target=await this.resolve(entry.id);
      if(target.identity!==entry.identity)throw new Fault(401,'插件运行状态已变更');
      if(this.sessions.size>=MAX_ENTRIES)throw new Fault(429,'应用访问会话数量已达上限');
      const session=token();
      this.sessions.set(digest(session),{...entry,expires:Date.now()+SESSION_TTL});
      res.set('Set-Cookie',this.cookieName+'='+session+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+SESSION_TTL/1000+(this.domain.protocol==='https:'?'; Secure':''));
      return res.redirect(303,target.url.pathname);
    }
    const {entry,target,publicOrigin}=await this.admit(req);
    this.originCheck(req,publicOrigin);
    if(!['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'].includes(req.method))throw new Fault(405,'应用请求方法不支持');
    const url=requestPath(req.originalUrl,target.url),headers=this.requestHeaders(req,url,false,entry,target);
    const length=req.headers['content-length'];
    if(length!==undefined&&(!/^\d+$/.test(length)||Number(length)>MAX_REQUEST))throw new Fault(413,'应用请求超过大小限制');
    const release=this.acquire(entry.id);
    try{
      await new Promise<void>((resolve,reject)=>{
        let finished=false,watch:NodeJS.Timeout|undefined;
        const done=(error?:unknown)=>{if(finished)return;finished=true;clearTimeout(timer);clearTimeout(watch);req.off('aborted',abort);res.off('close',abort);error?reject(error):resolve();};
        const abort=()=>{if(res.writableFinished)return;upstream.destroy();done(new Fault(502,'应用连接已关闭'));};
        const timer=setTimeout(()=>{upstream.destroy();done(new Fault(504,'应用请求超时'));},60_000);
        const upstream=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{method:req.method,headers},response=>{
          void (async()=>{
            try{
              const status=response.statusCode??502;
              if(status===101)throw new Fault(502,'无效的 HTTP 应用响应');
              if(response.headers.location){
                const redirect=new URL(response.headers.location,url);
                if(redirect.origin!==url.origin)throw new Fault(502,'应用不允许跳转至外部来源');
                const location=new URL(publicOrigin.href);location.pathname=redirect.pathname;location.search=redirect.search;location.hash=redirect.hash;res.set('Location',location.href);
              }
              for(const key of allowedResponse){const value=response.headers[key];if(value!==undefined)res.set(key,Array.isArray(value)?value:String(value));}
              const csp=response.headers['content-security-policy'];
              res.set('Content-Security-Policy',[...(Array.isArray(csp)?csp:typeof csp==='string'?[csp]:[]),"frame-ancestors 'none'"]);
              const cookies=this.responseCookies(response.headers['set-cookie']);if(cookies.length)res.set('Set-Cookie',cookies);
              if(Number(response.headers['content-length']??0)>MAX_RESPONSE)throw new Fault(413,'应用响应超过大小限制');
              const fresh=await this.resolve(entry.id);if(fresh.identity!==entry.identity||entry.keyId&&!this.activeKey(entry.id,entry.keyId,entry.spaceId))throw new Fault(401,'插件运行状态已变更');
              if(entry.keyId&&String(response.headers['content-type']??'').startsWith('text/event-stream')){
                const keyId=entry.keyId;
                const check=async()=>{
                  try{
                    if(entry.expires<=Date.now()||!this.activeKey(entry.id,keyId,entry.spaceId)||(await this.resolve(entry.id)).identity!==entry.identity)throw new Fault(401,'应用授权已失效');
                    if(!finished)watch=setTimeout(()=>void check(),5000).unref();
                  }catch{response.destroy();upstream.destroy();res.destroy();done();}
                };
                watch=setTimeout(()=>void check(),5000).unref();
              }
              res.status(status);
              await pipeline(response,async function*(chunks){let size=0;for await(const chunk of chunks){size+=chunk.length;if(size>MAX_RESPONSE)throw new Fault(413,'应用响应超过大小限制');yield chunk;}},res);
              done();
            }catch(error){response.destroy();done(error);}
          })();
        });
        upstream.once('error',error=>done(cleanError(error)));
        req.once('aborted',abort);res.once('close',abort);
        void pipeline(req,async function*(chunks){let size=0;for await(const chunk of chunks){size+=chunk.length;if(size>MAX_REQUEST)throw new Fault(413,'应用请求超过大小限制');yield chunk;}},upstream).catch(error=>done(error));
      });
    }finally{release();}
  }
  attach(server:Server){
    server.on('upgrade',(req,socket,head)=>{
      if(!this.matches(req.headers.host)){socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');return;}
      this.sockets.add(socket);socket.once('close',()=>this.sockets.delete(socket));
      void this.upgrade(req,socket,head).catch(error=>{
        const status=cleanError(error).status;
        if(!socket.destroyed)socket.end('HTTP/1.1 '+status+' Rejected\r\nConnection: close\r\n\r\n');
      });
    });
  }
  private async upgrade(req:IncomingMessage,socket:Duplex,head:Buffer){
    if(req.method!=='GET'||req.headers.upgrade?.toLowerCase()!=='websocket')throw new Fault(400,'无效的应用 WebSocket 请求');
    const {entry,target,publicOrigin}=await this.admit(req);this.originCheck(req,publicOrigin,true);
    const url=requestPath(req.url,target.url),headers=this.requestHeaders(req,url,true,entry,target),release=this.acquire(entry.id);
    try{await new Promise<void>((resolve,reject)=>{
      let peer:Duplex|undefined,ended=false,checking=false,established=false;
      const end=(error?:unknown)=>{
        if(ended)return;ended=true;clearTimeout(handshake);clearInterval(watchdog);
        release();upstream.destroy();peer?.destroy();
        if(established)socket.destroy();
        error?reject(error):resolve();
      };
      const handshake=setTimeout(()=>end(new Fault(504,'应用 WebSocket 握手超时')),10_000);
      const watchdog=setInterval(()=>{
        if(checking)return;checking=true;
        void this.resolve(entry.id).then(fresh=>{if(fresh.identity!==entry.identity||entry.expires<=Date.now()||entry.keyId&&!this.activeKey(entry.id,entry.keyId,entry.spaceId))end();},()=>end()).finally(()=>{checking=false;});
      },5000);
      const upstream=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{headers,method:'GET'});
      socket.once('close',()=>end());socket.once('end',()=>end());socket.once('error',()=>end());
      upstream.once('error',()=>end(new Fault(502,'应用 WebSocket 连接失败')));
      upstream.once('response',response=>{response.resume();end(new Fault(502,'上游拒绝应用 WebSocket 握手'));});
      upstream.once('upgrade',(response,other,extra)=>{
        peer=other;clearTimeout(handshake);
        if(response.statusCode!==101||!response.headers['sec-websocket-accept']){end(new Fault(502,'应用 WebSocket 握手无效'));return;}
        established=true;
        const lines=['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade'];
        for(const key of ['sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions']){const value=response.headers[key];if(typeof value==='string')lines.push(key+': '+value);}
        socket.write(lines.join('\r\n')+'\r\n\r\n');if(extra.length)socket.write(extra);if(head.length)other.write(head);
        other.once('error',()=>end());other.once('close',()=>end());other.once('end',()=>end());
        socket.pipe(other).pipe(socket);
      });
      upstream.end();
    });}finally{release();}
  }
}
export function applicationGateway(store:Store,controller:PluginRuntimeController,license:PluginLicense|undefined,env:NodeJS.ProcessEnv,secrets:ReadonlySet<string>){
  const raw=env.MCP_CONTROL_APPLICATION_ORIGIN;
  if(!raw)return;
  if(!env.MCP_CONTROL_PUBLIC_ORIGIN)throw Error('应用网关须配置 MCP_CONTROL_PUBLIC_ORIGIN');
  return new PluginApplicationGateway(store,controller,license,raw,env.MCP_CONTROL_PUBLIC_ORIGIN,secrets);
}
