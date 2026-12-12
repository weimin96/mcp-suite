#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {chmodSync,copyFileSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync,createReadStream} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {resolve,join} from 'node:path';
const files=['images.tar','compose.yml','install.sh'];
const [command,output,...extra]=process.argv.slice(2);
function run(bin,args){const r=spawnSync(bin,args,{stdio:'inherit'});if(r.error)throw r.error;if(r.status!==0)throw new Error(bin+' exited '+r.status);}
async function hash(file){const h=createHash('sha256');for await(const chunk of createReadStream(file))h.update(chunk);return h.digest('hex');}
async function verify(dir){
  const expected=await Promise.all(files.map(async name=>(await hash(join(dir,name)))+'  '+name));
  if(readFileSync(join(dir,'SHA256SUMS'),'utf8')!==expected.join('\n')+'\n')throw new Error('离线包 SHA-256 校验失败');
}
if(!output)throw new Error('build|build-managed <new-directory> [additional-local-image...] | verify <directory>');
const root=resolve(output);
if(command==='build'||command==='build-managed'){
  const managed=command==='build-managed';
  if(existsSync(root))throw new Error('目标目录已存在');
  if(extra.some(ref=>!(/^[a-zA-Z0-9][a-zA-Z0-9./_:@-]{0,511}$/.test(ref))))throw new Error('镜像引用无效');
  mkdirSync(root,{mode:0o700});
  try{
    const image=managed?'mcp-suite/control-plane:managed-offline':'mcp-suite/control-plane:offline';
    run('docker',['build','--target',managed?'managed':'standard','-f','apps/control-plane/Dockerfile','-t',image,'.']);
    const bundled=[...new Set([image,...(managed?['postgres:16-alpine','redis:7-alpine','node:22-bookworm']:[]),...extra])];
    run('docker',['save','-o',join(root,'images.tar'),...bundled]);
    copyFileSync(managed?'deploy/plugin-compose-managed.yml':'deploy/plugin-compose.yml',join(root,'compose.yml'));
    copyFileSync('deploy/plugin-install.sh',join(root,'install.sh'));
    chmodSync(join(root,'install.sh'),0o700);
    const sums=await Promise.all(files.map(async name=>(await hash(join(root,name)))+'  '+name));
    writeFileSync(join(root,'SHA256SUMS'),sums.join('\n')+'\n',{flag:'wx',mode:0o600});
    await verify(root);
    console.log('离线镜像包校验通过：'+root);
  }catch(e){rmSync(root,{recursive:true,force:true});throw e;}
}else if(command==='verify'&&!extra.length){
  await verify(root);console.log('离线包 SHA-256 校验通过');
}else throw new Error('无效命令');
