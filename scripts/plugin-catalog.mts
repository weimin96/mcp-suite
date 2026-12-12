// Build a static registry from trusted signed packages. Serve it behind the organization's HTTPS server.
import {gunzipSync} from 'node:zlib';
import {mkdir,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {parsePluginReleasePackage} from '../apps/control-plane/src/plugin-release-routes.js';
import {catalogEntries} from '../apps/control-plane/src/plugin-registry.js';
const [target,...files]=process.argv.slice(2);
if(!target||!files.length||files.length>2000)throw Error('node --import tsx scripts/plugin-catalog.mts <new-directory> <signed-package.json|signed-package.mcpplug...>');
const entries=[],packages=[];
for(const file of files){
  const limit=Math.ceil(16*1024*1024*4/3)+16384;
  if((await stat(file)).size>limit)throw Error('插件包超过大小限制');
  const raw=await readFile(file);
  const text=(file.endsWith('.mcpplug')?gunzipSync(raw,{maxOutputLength:limit}):raw).toString('utf8');
  const pkg=parsePluginReleasePackage(JSON.parse(text));
  const {id,version,name,capabilities}=pkg.manifest;
  entries.push({id,version,name,capabilities,digest:pkg.digest});
  packages.push({id,version,text});
}
const index={schemaVersion:1,entries:catalogEntries({schemaVersion:1,entries})};
const root=resolve(target);
await mkdir(root,{mode:0o700});
try{
  for(const pkg of packages){
    const dir=join(root,pkg.id);
    await mkdir(dir,{recursive:true,mode:0o700});
    await writeFile(join(dir,pkg.version),pkg.text,{flag:'wx',mode:0o600});
  }
  await writeFile(join(root,'index.json'),JSON.stringify(index,null,2)+'\n',{flag:'wx',mode:0o600});
  console.log('已生成签名插件仓库目录：'+root);
}catch(e){await rm(root,{recursive:true,force:true});throw e;}
