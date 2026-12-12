import {gunzipSync} from 'node:zlib';
import {mkdir,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {MAX_ENVELOPE,parsePluginReleasePackage,catalogEntries} from '../dist/plugin-release.js';

export async function publishCatalog(target,files){
  if(!target||!files.length||files.length>2000)throw Error('publish <signed-package> <new-registry-directory> [more-packages]');
  const trusted=process.env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]';
  const entries=[],packages=[];
  for(const file of files){
    const limit=MAX_ENVELOPE;
    if((await stat(file)).size>limit)throw Error('插件包超过大小限制');
    const raw=await readFile(file);
    const text=(file.endsWith('.mcpplug')?gunzipSync(raw,{maxOutputLength:limit}):raw).toString('utf8');
    const pkg=parsePluginReleasePackage(JSON.parse(text),trusted);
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
}
