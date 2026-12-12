import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp,stat,open,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validatePluginManifest,MAX_OFFLINE_IMAGE_BYTES} from '../dist/plugin-manifest.js';
import {createReleasePackage} from './release.mjs';

const docker=(args)=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:20*60_000,maxBuffer:256*1024}).trim();

/** Produce a single-file offline delivery from a complete local Docker image.
 * The image is identified by its immutable config digest, not a mutable tag. */
export async function packOfflinePlugin(input,privateKey,output){
  const base=validatePluginManifest(input);
  if(base.runtime.kind!=='container')throw Error('Offline delivery requires a container plugin');
  if(!output.endsWith('.mcpoffline'))throw Error('Offline output must end with .mcpoffline');
  const [image,platform]=docker(['image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}',base.runtime.image]).split(' ');
  if(!/^sha256:[a-f0-9]{64}$/.test(image)||!['linux/amd64','linux/arm64'].includes(platform))throw Error('Unsupported local image identity or platform');
  const scratch=await mkdtemp(join(tmpdir(),'mcp-offline-pack-'));
  let created=false,handle;
  try{
    const archive=join(scratch,'image.tar');
    try{docker(['image','save','--platform',platform,'--output',archive,image]);}
    catch{throw Error('Docker image save failed: ensure all image layers are present locally');}
    const length=(await stat(archive)).size;
    if(length<1024||length>MAX_OFFLINE_IMAGE_BYTES)throw Error('Offline image archive exceeds supported size');
    const hash=createHash('sha256');
    for await(const chunk of createReadStream(archive))hash.update(chunk);
    // Export selects one platform; the original daemon ID may refer to an
    // attested multi-platform index. Sign the portable manifest and config IDs.
    const json=(path)=>JSON.parse(execFileSync('tar',['-xOf',archive,path],{encoding:'utf8',timeout:120000,maxBuffer:1024*1024}));
    const index=json('index.json'),legacy=json('manifest.json');
    const portableId=index.manifests?.[0]?.digest,configPath=legacy[0]?.Config;
    if(index.manifests?.length!==1||legacy.length!==1||!/^sha256:[a-f0-9]{64}$/.test(portableId)||!/^blobs\/sha256\/[a-f0-9]{64}$/.test(configPath)||legacy[0].RepoTags!==null&&(!Array.isArray(legacy[0].RepoTags)||legacy[0].RepoTags.length))throw Error('Docker save did not produce a single untagged OCI image');
    const configId='sha256:'+configPath.split('/').at(-1);
    const oci=json('blobs/sha256/'+portableId.slice(7));
    if(oci.config?.digest!==configId)throw Error('Offline image config digest mismatch');
    const manifest=validatePluginManifest({...base,runtime:{...base.runtime,image:portableId,offlineImage:{sha256:hash.digest('hex'),bytes:length,platform,configId}}});
    const {envelope,digest}=createReleasePackage(manifest,privateKey);
    const header=Buffer.from(JSON.stringify(envelope)),prefix=Buffer.alloc(12);
    if(header.length>256*1024)throw Error('Offline package header exceeds limit');
    prefix.write('MCPBOX1\n',0,'ascii');prefix.writeUInt32BE(header.length,8);
    handle=await open(output,'wx',0o600);created=true;
    await handle.writeFile(Buffer.concat([prefix,header]));
    let position=12+header.length;
    for await(const chunk of createReadStream(archive)){
      let written=0;
      while(written<chunk.length){
        const {bytesWritten}=await handle.write(chunk,written,chunk.length-written,position+written);
        if(!bytesWritten)throw Error('Offline package write interrupted');
        written+=bytesWritten;
      }
      position+=written;
    }
    if(position!==12+header.length+length)throw Error('Offline image archive length changed');
    await handle.sync();await handle.close();handle=undefined;
    return {id:manifest.id,version:manifest.version,digest,imageId:portableId,configId,platform,bytes:length};
  }catch(error){
    await handle?.close().catch(()=>{});
    if(created)await unlink(output).catch(()=>{});
    throw error;
  }finally{await rm(scratch,{recursive:true,force:true});}
}
