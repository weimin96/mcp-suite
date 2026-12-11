import {createHash} from 'node:crypto';
import {readFileSync,readdirSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const kernelDirectory=fileURLToPath(new URL('../crates/modra-kernel/',import.meta.url));
export const wasmRelativePath='wasm32-unknown-unknown/release/modra_kernel.wasm';
export const wasmArtifact=join(kernelDirectory,'target/web-preview',wasmRelativePath);
export const wasmStamp=wasmArtifact+'.sha256';

export function kernelSourceDigest(){
  const hash=createHash('sha256');
  const sources=['Cargo.toml','Cargo.lock',...readdirSync(join(kernelDirectory,'src'),{recursive:true})
    .map(path=>join('src',path)).filter(path=>statSync(join(kernelDirectory,path)).isFile())];
  for(const path of sources.sort()){
    hash.update(path+'\0');
    hash.update(createHash('sha256').update(readFileSync(join(kernelDirectory,path))).digest());
  }
  return hash.digest('hex');
}

export function artifactStamp(sourceDigest,bytes){
  return sourceDigest+' '+createHash('sha256').update(bytes).digest('hex')+'\n';
}

export function hasCurrentWasmArtifact(){
  try{
    return readFileSync(wasmStamp,'utf8')===artifactStamp(kernelSourceDigest(),readFileSync(wasmArtifact));
  }catch(error){
    if(error.code==='ENOENT')return false;
    throw error;
  }
}
