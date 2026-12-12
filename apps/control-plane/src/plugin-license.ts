import {createPublicKey, verify, randomBytes} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync, lstatSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, constants} from 'node:fs';
import express, {type Express, type Request, type Response, type NextFunction} from 'express';
import {join} from 'node:path';
import {Fault} from './model.js';

type Claims = {customer: string; installationId: string; issuedAt: string; expiresAt: string; entitlements: string[]};
export type PluginLicense = {
  assertAllowed(id: string): void;
  assertCanEnable(id: string): void;
  renew?(raw:string):void;
  status(): {renewable?:boolean; issuedAt?:string; mode: 'development' | 'licensed' | 'invalid'; customer?: string; installationId?: string; expiresAt?: string; reason?: string};
};

function parseLicense(raw: string, publicPem: string, installationId?: string,allowExpired=false): Claims {
  if(Buffer.byteLength(raw)>128*1024)throw new Error('license 超出大小限制');
  const envelope = JSON.parse(raw) as {payload?: string; signature?: string};
  if (typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') throw new Error('license envelope 无效');
  const bytes = Buffer.from(envelope.payload, 'base64url');
  const key=createPublicKey(publicPem);
  if (key.asymmetricKeyType!=='ed25519'||!verify(null, bytes, key, Buffer.from(envelope.signature, 'base64url'))) throw new Error('license 签名无效');
  const c = JSON.parse(bytes.toString('utf8')) as Claims;
  if (!c || typeof c.customer !== 'string' || !c.customer || typeof c.installationId !== 'string' || !c.installationId ||
      !Number.isFinite(Date.parse(c.issuedAt)) || !Number.isFinite(Date.parse(c.expiresAt)) ||
      Date.parse(c.issuedAt) > Date.now() || (!allowExpired&&Date.parse(c.expiresAt) <= Date.now()) ||
      Date.parse(c.expiresAt) <= Date.parse(c.issuedAt) ||
      installationId !== undefined && c.installationId !== installationId || !Array.isArray(c.entitlements) ||
      !c.entitlements.length || !c.entitlements.every(id => typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(id))) {
    throw new Error('license claims 无效或已过期');
  }
  return c;
}

const maxLicenseBytes=128*1024;
function readLicenseFile(path:string){
  const st=lstatSync(path);
  if(!st.isFile()||st.size>maxLicenseBytes)throw Error('license 文件不可用');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{return readFileSync(fd,'utf8');}finally{closeSync(fd);}
}
function persistLicense(path:string,raw:string){
  const tmp=path+'.'+randomBytes(12).toString('hex')+'.tmp';
  const fd=openSync(tmp,'wx',0o600);
  try{
    try{writeFileSync(fd,raw);fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(tmp,path);
  }finally{if(existsSync(tmp))unlinkSync(tmp);}
}
export function pluginLicense(env: NodeJS.ProcessEnv): PluginLicense {
  const stateDir = env.MCP_CONTROL_DATA_DIR ?? '/var/lib/mcp-control';
  const marker=join(stateDir,'plugin-license.mode'),renewed=join(stateDir,'plugin-license.current.json');
  const configured=Boolean(env.MCP_CONTROL_PLUGIN_LICENSE||env.MCP_CONTROL_PLUGIN_LICENSE_FILE||env.MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY||existsSync(marker)||existsSync(renewed));
  if(!configured)return {assertAllowed(){},assertCanEnable(){},status:()=>({mode:'development',renewable:false})};
  const publicKey=env.MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY,installationId=env.MCP_CONTROL_INSTALLATION_ID;
  let claims:Claims|undefined,reason='license 无效',canRenew=false;
  try{
    if(!existsSync(marker))writeFileSync(marker,'licensed\n',{flag:'wx',mode:0o600});
    if(!publicKey)throw Error('公钥未配置');
    if(!installationId)throw Error('安装 ID 未配置');
    createPublicKey(publicKey);
    // A renewed signed envelope is authoritative on restart. Never fall back
    // to an older bootstrap file if the persisted renewal is damaged.
    canRenew=true;
    const file=env.MCP_CONTROL_PLUGIN_LICENSE_FILE;
    const raw=existsSync(renewed)?readLicenseFile(renewed):env.MCP_CONTROL_PLUGIN_LICENSE??(file?readLicenseFile(file):undefined);
    if(raw===undefined)throw Error('license 文件未配置');
    claims=parseLicense(raw,publicKey,installationId,true);
  }catch(error){
    // Do not expose JSON parser excerpts, signatures or filesystem paths.
    reason=error instanceof Error&&['公钥未配置','安装 ID 未配置','license 文件未配置','license 文件不可用'].includes(error.message)?error.message:'license 校验失败';
    if(existsSync(renewed))canRenew=false;
  }
  return {
    assertAllowed(id){
      if(!claims)throw new Fault(503,'插件许可校验失败');
      if(Date.parse(claims.expiresAt)<=Date.now()||!claims.entitlements.includes(id))throw new Fault(403,'插件许可未授权或已过期');
    },
    assertCanEnable(id){this.assertAllowed(id);},
    renew(raw){
      if(!canRenew||!publicKey||!installationId)throw new Fault(409,'当前安装不允许在线导入许可，请检查可信公钥与安装 ID');
      let next:Claims;
      try{next=parseLicense(raw,publicKey,installationId);}catch{throw new Fault(400,'新许可签名、安装 ID 或有效期无效');}
      if(claims&&(next.customer!==claims.customer||Date.parse(next.issuedAt)<=Date.parse(claims.issuedAt)))throw new Fault(409,'新许可必须属于同一客户且签发时间更新');
      try{persistLicense(renewed,raw);}catch{throw new Fault(503,'新许可持久化失败，旧许可未更改');}
      claims=next;
    },
    status:()=>claims?{mode:Date.parse(claims.expiresAt)<=Date.now()?'invalid':'licensed',customer:claims.customer,installationId:claims.installationId,issuedAt:claims.issuedAt,expiresAt:claims.expiresAt,renewable:canRenew,...(Date.parse(claims.expiresAt)<=Date.now()?{reason:'许可已过期'}:{})}:{mode:'invalid',reason,renewable:canRenew}
  };
}

/** Mount after JSON/error middleware setup; protects enablement and both gateway paths server-side. */
export function mountPluginLicense(app: Express, license: PluginLicense,onRenew?:()=>void) {
  app.get('/api/admin/plugin-license', (_req, res) => res.set('Cache-Control', 'no-store').json(license.status()));
  app.put('/api/admin/plugin-license',express.json({limit:'128kb',strict:true}),(req,res)=>{
    if(!license.renew)throw new Fault(409,'此安装不支持许可续期');
    if(!req.body||typeof req.body.payload!=='string'||typeof req.body.signature!=='string'||Object.keys(req.body).length!==2)throw new Fault(400,'需要签名许可文件');
    license.renew(JSON.stringify(req.body));
    onRenew?.();
    res.json(license.status());
  });
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      const state = /^\/api\/admin\/plugins\/([a-z0-9][a-z0-9._-]{0,127})\/desired-state$/.exec(req.path);
      if (state && req.method === 'PUT' && (req.body?.desiredState === 'enabled' || req.body?.state === 'enabled')) license.assertCanEnable(state[1]);
      const appEntry = /^\/api\/admin\/plugins\/([a-z0-9][a-z0-9._-]{0,127})\/application$/.exec(req.path);
      if (appEntry && req.method === 'GET') license.assertAllowed(appEntry[1]);
      const mcp = /^\/mcp\/([a-z0-9][a-z0-9._-]{0,127})$/.exec(req.path);
      if (mcp) license.assertAllowed(mcp[1]);
      next();
    } catch (error) { next(error); }
  });
}
