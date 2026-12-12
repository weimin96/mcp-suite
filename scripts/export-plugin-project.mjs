// Produce an independently buildable source checkout, never a customer package.
import {execFileSync} from 'node:child_process';
import {readFile,mkdir,lstat,copyFile,chmod,writeFile,rm} from 'node:fs/promises';
import {resolve,dirname,basename,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const specs={
 cesium:{tree:'products/cesium-mcp',docker:'products/cesium-mcp/Dockerfile',extra:['packages','scripts/dev-cesium.sh']},
 openlayers:{tree:'products/openlayers-mcp',docker:'products/openlayers-mcp/Dockerfile',extra:['packages','scripts/openlayers-snapshot.mjs','scripts/verify-sqlite-recovery.mjs']},
 modra:{tree:'products/modra',docker:'products/modra/Dockerfile',extra:['packages/control-client','packages/control-contracts','packages/share-contracts']},
};
export async function exportPluginProject(name,destination){
 if(!Object.hasOwn(specs,name))throw Error('Unknown product');
 const spec=specs[name],dest=resolve(destination);
 // mkdir without recursive is the exclusive claim; never overwrite a checkout.
 await mkdir(dest,{mode:0o700});
 try{
  const paths=['package.json','package-lock.json','.dockerignore','.gitignore',spec.tree,...spec.extra];
  const tracked=execFileSync('git',['ls-files','-z','--',...paths],{cwd:root,encoding:'utf8'}).split('\0').filter(Boolean);
  for(const rel of tracked){
   const parts=rel.split('/'),base=basename(rel);
   if(parts.some(p=>['..','dist','target','node_modules','.git','data','secrets'].includes(p))||base!=='.env.example'&&/^\.env($|\.)/.test(base)||/\.(sqlite|sqlite3|db)(-wal|-shm)?$|\.(pem|key|p12|pfx)$/i.test(base))throw Error('Unsafe tracked input: '+rel);
   const source=join(root,rel),target=join(dest,rel),stat=await lstat(source);
   if(!stat.isFile()||stat.isSymbolicLink())throw Error('Non-regular build input: '+rel);
   await mkdir(dirname(target),{recursive:true});await copyFile(source,target);await chmod(target,stat.mode&0o777);
  }
  // Keep the original lockfile and relative layout: npm ci resolves only the
  // exported workspaces. The product can later own its own lockfile/repository.
  const manifest=JSON.parse(await readFile(join(dest,'package.json'),'utf8'));
  const scripts=manifest.scripts;
  const own=key=>key.endsWith(':'+name)||key.includes(':'+name+':')||key.includes(':'+name+'-')||key.endsWith(':'+name+'-runtime')||name==='modra'&&key.includes(':cad-features:modra');
  const common=key=>new RegExp(':(control-client|share-contracts'+(name==='modra'?'':'|viewer-ui|map-connection|plugin-sdk')+')$').test(key);
  manifest.name='mcp-suite-'+name+'-project';
  manifest.workspaces=manifest.workspaces.filter(pattern=>pattern==='packages/*'||pattern.startsWith(spec.tree+'/'));
  manifest.scripts=Object.fromEntries(Object.entries(scripts).filter(([key])=>own(key)||common(key)));
  for(const action of ['dev','build','test','typecheck'])manifest.scripts[action]='npm run '+action+':'+name;
  // npm ci expects the lockfile root to describe the actual root workspace.
  const lock=JSON.parse(await readFile(join(dest,'package-lock.json'),'utf8'));
  lock.name=manifest.name;lock.packages[''].name=manifest.name;lock.packages[''].workspaces=manifest.workspaces;
  await writeFile(join(dest,'package.json'),JSON.stringify(manifest,null,2)+'\n');
  await writeFile(join(dest,'package-lock.json'),JSON.stringify(lock,null,2)+'\n');
  await writeFile(join(dest,'PLUGIN_PROJECT.md'),'# '+name+' independent development checkout\n\nRun npm ci, npm run build, npm test, npm run typecheck.\nDocker: docker build -f '+spec.docker+' .\nThis is a source checkout, not a customer delivery package. '+(name==='modra'?'The share integration tests require MCP_SUITE_CONTROL_FIXTURE pointing to a separately built control-plane dist/main.js. ':'')+' Shared packages are exported from the authoritative suite revision; do not maintain forks. The original product authorization and deployment contract is unchanged.\n');
  return {product:name,directory:dest,dockerfile:spec.docker,files:tracked.length};
 }catch(error){await rm(dest,{recursive:true,force:true});throw error;}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 const [name,dest,...rest]=process.argv.slice(2);
 if(!name||!dest||rest.length)throw Error('usage: node scripts/export-plugin-project.mjs <cesium|openlayers|modra> <new-directory>');
 console.log(JSON.stringify(await exportPluginProject(name,dest),null,2));
}
