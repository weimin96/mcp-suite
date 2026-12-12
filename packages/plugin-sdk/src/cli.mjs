#!/usr/bin/env node
import {readFileSync,statSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import {validatePluginManifest,MAX_PLUGIN_MANIFEST_BYTES} from '../dist/plugin-manifest.js';
import {packOfflinePlugin} from './offline.mjs';
import {createReleasePackage} from './release.mjs';

try{
  const [command,path,key,output,...extra]=process.argv.slice(2);
  const usage='Usage: mcp-plugin validate <manifest.json> | build-image <manifest.json> <build-context> | pack <manifest.json> <ed25519-private-key.pem> <new-file.mcpplug> | pack-offline <manifest.json> <ed25519-private-key.pem> <new-file.mcpoffline>';
  const validArgs=command==='validate'?!key&&!output:command==='build-image'?Boolean(key&&!output):['pack','pack-offline'].includes(command)&&Boolean(key&&output&&output.endsWith(command==='pack'?'.mcpplug':'.mcpoffline'));
  if(!path||extra.length||!validArgs)throw Error(usage);
  if(statSync(path).size>MAX_PLUGIN_MANIFEST_BYTES)throw Error('Manifest exceeds size limit');
  const manifest=validatePluginManifest(JSON.parse(readFileSync(path,'utf8')));
  if(command==='validate')console.log(JSON.stringify(manifest,null,2));
  else if(command==='build-image'){
    if(manifest.runtime.kind!=='container')throw Error('Image build requires a container runtime');
    const context=resolve(key);
    if(!statSync(context).isDirectory())throw Error('Build context must be a directory');
    execFileSync('docker',['build','-t',manifest.runtime.image,context],{stdio:'inherit'});
  }
  else{
    if(statSync(key).size>8192)throw Error('Signing key exceeds size limit');
    if(command==='pack-offline'){console.log(JSON.stringify(await packOfflinePlugin(manifest,readFileSync(key),output)));}
    else{
      const pkg=createReleasePackage(manifest,readFileSync(key));
      writeFileSync(output,pkg.compressed,{mode:0o600,flag:'wx'});
      console.log(JSON.stringify({id:manifest.id,version:manifest.version,digest:pkg.digest}));
    }
  }
}catch(error){console.error(error instanceof Error?error.message:'Plugin release failed');process.exitCode=1;}
