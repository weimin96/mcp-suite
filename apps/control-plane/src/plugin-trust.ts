import {createHash,createPublicKey,verify} from 'node:crypto';
import {isImmutablePluginImage,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {controlProducts} from '@mcp-suite/control-contracts';
import {readReleaseProof, type ProofSource} from './access/release-proof.js';
import {Fault} from './model.js';

export const canonical=(value:unknown):string=>Array.isArray(value)?`[${value.map(canonical).join(',')}]`:value&&typeof value==='object'?`{${Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical((value as Record<string,unknown>)[k])).join(',')}}`:JSON.stringify(value);
type ReleaseProof={manifest:PluginManifest;digest:string;signer:string;signature:string;publicKey:string};
export function trustedPluginKeys(raw=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]'){
  let keys:unknown;
  try{keys=JSON.parse(raw);}catch{throw new Fault(503,'可信插件公钥配置无效');}
  if(!Array.isArray(keys)||!keys.every(k=>typeof k==='string'))throw new Fault(503,'可信插件公钥须为数组');
  return new Set<string>(keys);
}
export function verifyReleaseProof(proof:ReleaseProof,keys=trustedPluginKeys()){
  if(!keys.has(proof.publicKey))throw new Fault(403,'插件签名者不再受信任');
  let key;
  try{key=createPublicKey({key:Buffer.from(proof.publicKey,'base64'),type:'spki',format:'der'});}catch{throw new Fault(503,'插件签名公钥无效');}
  if(key.asymmetricKeyType!=='ed25519'||createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex')!==proof.signer||
      !/^[a-f0-9]{64}$/.test(proof.digest)||!verify(null,Buffer.from(canonical({manifest:proof.manifest,digest:proof.digest})),key,Buffer.from(proof.signature,'base64')))throw new Fault(403,'插件版本签名校验失败');
  if(proof.manifest.runtime.kind==='container'&&!isImmutablePluginImage(proof.manifest.runtime.image))throw new Fault(403,'生产容器必须固定镜像摘要');
}

export class PluginTrustPolicy {
  readonly requireSigned:boolean;
  private readonly legacy:ReadonlyMap<string,string>;
  private readonly verified = new Map<string, {fingerprint: string; expires: number}>();
  constructor(private readonly store:ProofSource,env:NodeJS.ProcessEnv){
    const flag=env.MCP_CONTROL_PLUGIN_REQUIRE_SIGNED;
    if(flag!==undefined&&flag!=='0'&&flag!=='1')throw Error('MCP_CONTROL_PLUGIN_REQUIRE_SIGNED 须为 0 或 1');
    this.requireSigned=flag==='1';
    this.legacy=new Map(controlProducts.flatMap(p=>{
      const endpoint=env['MCP_PLUGIN_'+p.toUpperCase()+'_MCP_URL'];
      return endpoint?[[('product.'+p),new URL(endpoint).href] as const]:[];
    }));
  }
  private trustedLegacy(manifest:PluginManifest){
    return manifest.runtime.kind==='remote'&&this.legacy.get(manifest.id)===new URL(manifest.runtime.url).href;
  }
  assertManualRegistration(manifest:PluginManifest){
    if(this.requireSigned&&!this.trustedLegacy(manifest))throw new Fault(403,'生产模式仅允许签名插件包安装');
  }
  assertRunnable(id:string, manifest?:PluginManifest){
    if(!this.requireSigned)return;
    const current=manifest??this.store.getPlugin(id).manifest;
    if(current.id!==id)throw new Fault(403,'签名插件身份不一致');
    if(this.trustedLegacy(current))return;
    const row=readReleaseProof(this.store,id,current.version);
    if(!row||typeof row.signature!=='string'||typeof row.publicKey!=='string')throw new Fault(403,'当前版本缺少可信签名证明，请重新导入签名包');
    // Never cache permission, the current proof row, or trust membership. A hit
    // only skips decoding and verifying unchanged, previously verified bytes.
    const keys=trustedPluginKeys();
    if(!keys.has(row.publicKey))throw new Fault(403,'插件签名者不再受信任');
    const normalized=canonical(current);
    const fingerprint=createHash('sha256').update(JSON.stringify([
      normalized,row.manifest,row.digest,row.signer,row.signature,row.publicKey,
    ])).digest('hex');
    const previous=this.verified.get(id);
    const now=performance.now();
    if(previous?.fingerprint===fingerprint&&previous.expires>now)return;
    if(canonical(JSON.parse(String(row.manifest)))!==normalized)throw new Fault(403,'当前插件清单与签名版本不一致');
    verifyReleaseProof({manifest:current,digest:String(row.digest),signer:String(row.signer),signature:row.signature,publicKey:row.publicKey},keys);
    this.verified.delete(id);
    if(this.verified.size>=128)this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(id,{fingerprint,expires:now+60_000});
  }
}
