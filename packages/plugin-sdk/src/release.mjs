import {writeFileSync} from 'node:fs';
import {createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {validatePluginManifest,isImmutablePluginImage} from '../dist/plugin-manifest.js';

import {canonical,digest as sha256} from '../dist/plugin-release.js';

// A single deterministic regular ustar entry. No local source, secret, data,
// symlink or executable can accidentally be included in the published package.
function manifestTar(content){
  const header=Buffer.alloc(512);
  const field=(offset,length,value)=>header.write(value,offset,length,'ascii');
  const octal=(offset,length,value)=>field(offset,length,value.toString(8).padStart(length-1,'0')+'\0');
  field(0,100,'package/plugin-manifest.json');
  octal(100,8,0o644);octal(108,8,0);octal(116,8,0);octal(124,12,content.length);octal(136,12,0);
  header.fill(32,148,156);header[156]=48;field(257,6,'ustar\0');field(263,2,'00');
  field(148,8,header.reduce((sum,byte)=>sum+byte,0).toString(8).padStart(6,'0')+'\0 ');
  return Buffer.concat([header,content,Buffer.alloc((512-content.length%512)%512),Buffer.alloc(1024)]);
}
export function createReleasePackage(input,privateKey){
  const manifest=validatePluginManifest(input);
  if(manifest.runtime.kind==='container'&&!isImmutablePluginImage(manifest.runtime.image))throw Error('Container release requires an immutable image digest');
  const key=createPrivateKey(privateKey);
  if(key.asymmetricKeyType!=='ed25519')throw Error('Signing key must be Ed25519');
  const archive=gzipSync(manifestTar(Buffer.from(canonical(manifest))));
  const digest=sha256(archive);
  const envelope={package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),key).toString('base64'),publicKey:createPublicKey(key).export({type:'spki',format:'pem'}).toString()};
  return {manifest,digest,envelope,compressed:gzipSync(Buffer.from(JSON.stringify(envelope)))};
}

export function writeReleasePackage(input,privateKey,output){
  const {manifest,digest,envelope,compressed}=createReleasePackage(input,privateKey);
  const bytes=output.endsWith('.mcpplug')?compressed:JSON.stringify(envelope)+'\n';
  writeFileSync(output,bytes,{mode:0o600,flag:'wx'});
  return {id:manifest.id,version:manifest.version,digest};
}
