import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {artifactStamp,kernelDirectory,kernelSourceDigest,wasmArtifact,wasmRelativePath,wasmStamp} from './modra-web-wasm-artifact.mjs';

const sourceDigest=kernelSourceDigest();
const target=mkdtempSync(join(tmpdir(),'modra-web-wasm-'));
try{
  execFileSync('cargo',['build','--locked','--release','--lib','--target','wasm32-unknown-unknown',
    '--target-dir',target,'--manifest-path',join(kernelDirectory,'Cargo.toml')],{stdio:'inherit'});
  const bytes=readFileSync(join(target,wasmRelativePath));
  if(kernelSourceDigest()!==sourceDigest)throw new Error('Kernel sources changed while building WASM');
  mkdirSync(dirname(wasmArtifact),{recursive:true});
  // Publish the digest last. A reader during publication must see a matching pair.
  for(const [path,data] of [[wasmArtifact,bytes],[wasmStamp,artifactStamp(sourceDigest,bytes)]]){
    const temporary=path+'.'+process.pid+'.tmp';
    writeFileSync(temporary,data);
    renameSync(temporary,path);
  }
}finally{
  rmSync(target,{recursive:true,force:true});
}
