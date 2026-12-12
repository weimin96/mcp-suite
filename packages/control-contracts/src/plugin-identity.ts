import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';

export type ScopedPluginIdentity={
  kind:'request'|'viewer'|'viewer-request';
  pluginId:string;
  keyId:string;
  spaceId:string;
  instance:string;
  sessionId:string;
  appOrigin:string;
  expiresAt:number;
  nonce:string;
};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const isScopedPluginSecret=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function valid(value:unknown,now:number):value is ScopedPluginIdentity{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const p=value as ScopedPluginIdentity;
  if(Object.keys(p).sort().join(',')!=='appOrigin,expiresAt,instance,keyId,kind,nonce,pluginId,sessionId,spaceId')return false;
  if(!['request','viewer','viewer-request'].includes(p.kind)||typeof p.pluginId!=='string'||! /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(p.pluginId)||p.pluginId.length>96||
    typeof p.keyId!=='string'||!uuid.test(p.keyId)||typeof p.spaceId!=='string'||!uuid.test(p.spaceId)||typeof p.instance!=='string'||! /^[a-f0-9]{64}$/.test(p.instance)||
    typeof p.sessionId!=='string'||! /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(p.sessionId)||
    typeof p.nonce!=='string'||! /^[a-f0-9]{32}$/.test(p.nonce)||!Number.isSafeInteger(p.expiresAt)||p.expiresAt<=now||p.expiresAt>now+120000||
    typeof p.appOrigin!=='string'||p.appOrigin.length>256)return false;
  try{const u=new URL(p.appOrigin);return ['http:','https:'].includes(u.protocol)&&u.origin===p.appOrigin&&!u.username&&!u.password;}catch{return false;}
}
const mac=(secret:string,body:string)=>createHmac('sha256',Buffer.from(secret,'hex')).update('mcp-suite/scoped-v2\0'+body).digest();
export function signScopedPluginIdentity(secret:string,input:Omit<ScopedPluginIdentity,'expiresAt'|'nonce'>,now=Date.now()){
  const value={...input,expiresAt:now+60000,nonce:randomBytes(16).toString('hex')};
  if(!isScopedPluginSecret(secret)||!valid(value,now))throw Error('Invalid scoped plugin identity');
  const body=Buffer.from(JSON.stringify(value)).toString('base64url');
  return 'mcpscope_'+body+'.'+mac(secret,body).toString('base64url');
}
export function verifyScopedPluginIdentity(secret:string,token:unknown,kind:ScopedPluginIdentity['kind'],now=Date.now()):ScopedPluginIdentity|undefined{
  if(!isScopedPluginSecret(secret)||typeof token!=='string'||token.length>2048)return;
  const match=/^mcpscope_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(token);
  if(!match)return;
  const body=match[1]!,signature=match[2]!;
  const received=Buffer.from(signature,'base64url');
  if(received.length!==32||!timingSafeEqual(mac(secret,body),received))return;
  try{const value:unknown=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));if(valid(value,now)&&value.kind===kind)return value;}catch{}
}

/** Validate purpose and audience at the receiving product boundary. */
export function verifyPluginScope(secret:string,token:unknown,kind:ScopedPluginIdentity['kind'],pluginId:string,now=Date.now()){
  const identity=verifyScopedPluginIdentity(secret,token,kind,now);
  return identity?.pluginId===pluginId?identity:undefined;
}

/** Turn a verified MCP request scope into a one-use application entry.
 * Product-specific Viewer tickets belong in the URL fragment, not its query. */
export function createScopedViewerEntry(secret:string,identity:ScopedPluginIdentity,sessionId=identity.sessionId,fragment?:Record<string,string>,now=Date.now()){
  if(identity.kind!=='request'||!valid(identity,now))throw Error('Invalid or expired request identity');
  const proof=signScopedPluginIdentity(secret,{kind:'viewer',pluginId:identity.pluginId,keyId:identity.keyId,spaceId:identity.spaceId,instance:identity.instance,sessionId,appOrigin:identity.appOrigin},now);
  const url=new URL('/__suite__/native/'+proof,identity.appOrigin);
  if(fragment)url.hash=new URLSearchParams(fragment).toString();
  return url;
}
