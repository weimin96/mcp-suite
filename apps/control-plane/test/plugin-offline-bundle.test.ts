import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {mkdtemp,writeFile,open,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';
import {canonical} from '../src/plugin-trust.js';
import {validatePluginManifest,MAX_OFFLINE_IMAGE_BYTES} from '@mcp-suite/control-contracts/plugin-manifest';
import {readOfflineBundle,verifyOfflineImage,openOfflineBundle} from '../src/plugin-offline-bundle.js';
const digest=(bytes:Buffer)=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const json=(v:unknown)=>Buffer.from(JSON.stringify(v));
const tar=(entries:Record<string,Buffer>)=>{
  const parts:Buffer[]=[];
  for(const [path,data] of Object.entries(entries)){
    const h=Buffer.alloc(512);
    const str=(at:number,n:number,v:string)=>h.write(v,at,n,'ascii');
    const oct=(at:number,n:number,v:number)=>str(at,n,v.toString(8).padStart(n-1,'0')+'\0');
    str(0,100,path);oct(100,8,0o644);oct(108,8,0);oct(116,8,0);oct(124,12,data.length);oct(136,12,0);
    h.fill(32,148,156);h[156]=48;str(257,6,'ustar\0');str(263,2,'00');
    str(148,8,h.reduce((sum,b)=>sum+b,0).toString(8).padStart(6,'0')+'\0 ');
    parts.push(h,data,Buffer.alloc((512-data.length%512)%512));
  }
  return Buffer.concat([...parts,Buffer.alloc(1024)]);
};
test('offline bundle signs both portable image IDs and bytes, rejects tags and inconsistent layers before load',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'offline-contract-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const pair=generateKeyPairSync('ed25519'),saved=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;
  process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  t.after(()=>{if(saved===undefined)delete process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS;else process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS=saved;});
  const layer=Buffer.from('fixture layer'),config=json({os:'linux',architecture:'arm64'}),configId=digest(config),layerId=digest(layer);
  const oci=json({schemaVersion:2,config:{digest:configId,size:config.length},layers:[{mediaType:'application/vnd.oci.image.layer.v1.tar+gzip',digest:layerId,size:layer.length}]}),image=digest(oci);
  const blob=(id:string)=>'blobs/sha256/'+id.slice(7);
  const archive=(tagged=false,wrongLayer=false)=>tar({
    'oci-layout':json({imageLayoutVersion:'1.0.0'}),
    'index.json':json({schemaVersion:2,manifests:[{mediaType:'application/vnd.oci.image.manifest.v1+json',digest:image,size:oci.length,platform:{os:'linux',architecture:'arm64'}}]}),
    'manifest.json':json([{Config:blob(configId),RepoTags:tagged?['fixture:latest']:null,Layers:[blob(layerId)]}]),
    [blob(configId)]:config,[blob(image)]:oci,[blob(layerId)]:wrongLayer?Buffer.alloc(layer.length,0):layer,
  });
  const make=(bytes:Buffer)=>{
    const manifest=validatePluginManifest({schemaVersion:1,id:'fixture.offline',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image,port:8080,offlineImage:{sha256:digest(bytes).slice(7),bytes:bytes.length,platform:'linux/arm64',configId}}});
    const inner=gzipSync(tar({'package/plugin-manifest.json':json(manifest)}));
    const envelope=json({package:inner.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest:digest(inner).slice(7)})),pair.privateKey).toString('base64'),publicKey:pair.publicKey.export({type:'spki',format:'pem'}).toString()});
    const prefix=Buffer.alloc(12);prefix.write('MCPBOX1\n');prefix.writeUInt32BE(envelope.length,8);
    return Buffer.concat([prefix,envelope,bytes]);
  };
  const verify=async(name:string,bytes:Buffer)=>{
    const path=join(dir,name);await writeFile(path,bytes,{mode:0o600});
    const file=await open(path,'r');
    try{const bundle=await readOfflineBundle(file);await verifyOfflineImage(file,bundle,AbortSignal.timeout(3000));return bundle;}
    finally{await file.close();}
  };
  const bytes=make(archive());
  assert.equal((await verify('valid',bytes)).runtime.image,image);
  const tampered=Buffer.from(bytes);tampered[tampered.length-1]^=1;
  await assert.rejects(verify('tampered',tampered),/摘要不符/);
  await assert.rejects(verify('tagged',make(archive(true))),/无标签/);
  await assert.rejects(verify('wrong-layer',make(archive(false,true))),/无标签/);
  await assert.rejects(verify('truncated',bytes.subarray(0,bytes.length-1)),/长度/);
  await assert.rejects(openOfflineBundle(dir,'../anything'),/编号/);
  const base={schemaVersion:1,id:'fixture.offline',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image,port:8080}};
  assert.throws(()=>validatePluginManifest(base),/离线/);
  assert.throws(()=>validatePluginManifest({...base,runtime:{...base.runtime,offlineImage:{sha256:'a'.repeat(64),bytes:MAX_OFFLINE_IMAGE_BYTES+1,platform:'linux/arm64',configId}}}));
});
