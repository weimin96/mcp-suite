#!/usr/bin/env node
import {readFileSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {resolve,join} from 'node:path';
import {validatePluginManifest,MAX_PLUGIN_MANIFEST_BYTES} from '../dist/plugin-manifest.js';
import {packOfflinePlugin} from './offline.mjs';
import {writeReleasePackage} from './release.mjs';
import {createProject,buildProject} from './cli-project.mjs';
import {inspectManifest,readSnapshot,compareSnapshots} from './cli-contract.mjs';

const usage=`Usage: mcp-plugin
  create <new-directory> <id> [js|binary|wasm]
  dev <project-directory> [--studio]
  test <project-directory>
  compare <baseline.json> <candidate.json> [--check]
  validate | inspect <manifest.json|project-directory>
  build <project-directory> [--check]
  build-image <manifest.json> <build-context>
  pack <manifest.json|project-directory> <ed25519-private-key.pem> <new-file.mcpplug>
  pack-offline <manifest.json> <ed25519-private-key.pem> <new-file.mcpoffline>
  publish <signed-package> <new-local-catalog-directory> [more-signed-packages]`;

function read(path){
  const file=statSync(path).isDirectory()?join(path,'package','plugin-manifest.json'):path;
  const st=statSync(file);
  if(!st.isFile()||st.size>MAX_PLUGIN_MANIFEST_BYTES)throw Error('Invalid manifest file or exceeds size limit');
  return validatePluginManifest(JSON.parse(readFileSync(file,'utf8')));
}

async function main([command,path,...args]){
  if(command==='--help'||command==='help'){console.log(usage);return;}
  const counts={create:[1,2],init:[1,2],dev:[0,1],test:[0],compare:[1,2],inspect:[0],validate:[0],build:[0,1],
    'build-image':[1],pack:[2],sign:[2],'pack-offline':[2],install:[1]};
  if(!path||!(command==='publish'?args.length>0:Object.hasOwn(counts,command)&&counts[command].includes(args.length)))throw Error(usage);
  const absolute=resolve(path);
  if(command==='create'||command==='init')return createProject(absolute,args);
  if(command==='compare'){
    if(args.length===2&&args[1]!=='--check')throw Error(usage);
    const report=compareSnapshots(readSnapshot(absolute),readSnapshot(resolve(args[0])));
    if(args[1]==='--check'&&report.requiresReview)process.exitCode=2;
    return report;
  }
  if(command==='publish'){
    const {publishCatalog}=await import('./cli-catalog.mjs');
    return publishCatalog(args[0],[absolute,...args.slice(1)]);
  }
  if(command==='install'){
    const {install}=await import('./cli-install.mjs');
    return install(absolute,args);
  }
  const manifest=read(absolute);
  const [key,output]=args;
  switch(command){
    case 'validate':return manifest;
    case 'inspect':return inspectManifest(manifest);
    case 'test':
    case 'dev': {
      if(!statSync(absolute).isDirectory())throw Error('Expected a local plugin project directory');
      if(command==='dev'&&args.length){
        if(args[0]!=='--studio')throw Error(usage);
        const {launchStudio}=await import('./devtools/server.mjs');
        return launchStudio(absolute,manifest);
      }
      const {devProject,probeProject}=await import('./cli-local.mjs');
      return command==='test'?probeProject(absolute,manifest):devProject(absolute,manifest);
    }
    case 'build':
      if(key&&key!=='--check')throw Error(usage);
      return buildProject(absolute,manifest,key==='--check');
    case 'build-image': {
      if(manifest.runtime.kind!=='container')throw Error('Image build requires a container runtime');
      const context=resolve(key);
      if(!statSync(context).isDirectory())throw Error('Build context must be a directory');
      execFileSync('docker',['build','-t',manifest.runtime.image,context],{stdio:'inherit',timeout:300000});
      return;
    }
    default:{
      if(command==='pack'&&!output.endsWith('.mcpplug')||command==='pack-offline'&&!output.endsWith('.mcpoffline'))throw Error(usage);
      const keyFile=statSync(key);
      if(!keyFile.isFile()||keyFile.size>8192)throw Error('Invalid signing key file or exceeds size limit');
      return command==='pack-offline'?packOfflinePlugin(manifest,readFileSync(key),output):writeReleasePackage(manifest,readFileSync(key),output);
    }
  }
}
try{
  const result=await main(process.argv.slice(2));
  if(result!==undefined)console.log(JSON.stringify(result,null,2));
}catch(error){console.error(error instanceof Error?error.message:'Plugin command failed');process.exitCode=1;}
