#!/usr/bin/env node
import {createHash,randomBytes} from 'node:crypto';
import {chmodSync,copyFileSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync,createReadStream} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {resolve,join} from 'node:path';
const files=['images.tar','compose.yml','install.sh'];
const [command,output,...extra]=process.argv.slice(2);
function run(bin,args){const r=spawnSync(bin,args,{stdio:'inherit'});if(r.error)throw r.error;if(r.status!==0)throw new Error(bin+' exited '+r.status);}
async function hash(file){const h=createHash('sha256');for await(const chunk of createReadStream(file))h.update(chunk);return h.digest('hex');}
async function verify(dir){
  const expected=await Promise.all(files.map(async name=>(await hash(join(dir,name)))+'  '+name));
  if(readFileSync(join(dir,'SHA256SUMS'),'utf8')!==expected.join('\n')+'\n')throw new Error('离线包 SHA-256 校验失败');
}
// Flatten only the selected templates. Never interpolate the build machine's
// environment or leak its host paths into an offline customer installation.
function compose(managed,desktop,image){
  const args=['compose','-p','mcp-bundle','--env-file','/dev/null',
    '-f',managed?'deploy/plugin-compose-managed.yml':'deploy/plugin-compose.yml',
    ...(desktop?['-f','deploy/plugin-compose-desktop.yml']:[]),
    'config','--no-interpolate','--no-path-resolution','--no-normalize','--format','json'];
  const config=JSON.parse(execFileSync('docker',args,{encoding:'utf8'}));
  config.services['control-plane'].image=image;
  if(managed)config.services.runner.image=image;
  return JSON.stringify(config,null,2)+'\n';
}
if(!output)throw new Error('build|build-managed|build-managed-desktop <new-directory> [additional-local-image...] | verify <directory>');
const root=resolve(output);
if(['build','build-managed','build-managed-desktop'].includes(command)){
  const managed=command!=='build',desktop=command==='build-managed-desktop';
  if(existsSync(root))throw new Error('目标目录已存在');
  if(extra.some(ref=>!(/^[a-zA-Z0-9][a-zA-Z0-9./_:@-]{0,511}$/.test(ref))))throw new Error('镜像引用无效');
  mkdirSync(root,{mode:0o700});
  try{
    // A package owns a unique local tag. Replacing 'managed-offline' in
    // place would silently redirect the previous Compose file to the new image.
    const image='mcp-suite/control-plane:'+(managed?'managed-offline-':'offline-')+randomBytes(12).toString('hex');
    writeFileSync(join(root,'compose.yml'),compose(managed,desktop,image),{flag:'wx',mode:0o600});
    run('docker',['build','--target',managed?'managed':'standard','-f','apps/control-plane/Dockerfile','-t',image,'.']);
    const bundled=[...new Set([image,...(managed?['postgres:16-alpine','redis:7-alpine','node:22-bookworm']:[]),...extra])];
    try{run('docker',['save','-o',join(root,'images.tar'),...bundled]);}
    finally{run('docker',['image','rm',image]);}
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
