import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {createReadStream,mkdirSync,mkdtempSync,openSync,closeSync,readFileSync,writeFileSync,rmSync,lstatSync,constants} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {Store} from './db.js';

const runtimeLabel='io.mcp-suite.runtime.owner',resourceLabel='io.mcp-suite.resource.owner',kindLabel='io.mcp-suite.resource.kind';
type Volume={name:string;label:string;kind?:string;serviceImage?:string;file:string;sha256:string;bytes:number};
type Backup={schemaVersion:1;pluginId:string;owner:string;daemon:string;pluginVersion:string;createdAt:string;volumes:Volume[]};
const ownerPattern=/^[a-f0-9]{32}$/;
const hashPattern=/^[a-f0-9]{64}$/;
const sha=async(path:string)=>{const h=createHash('sha256');for await(const c of createReadStream(path))h.update(c);return h.digest('hex');};
const fail=(message:string):never=>{throw Error(message);};

export async function pluginDataBackup(action:'backup'|'restore',database:string,id:string,directory:string,env:NodeJS.ProcessEnv=process.env){
  if(!isAbsolute(database)||!isAbsolute(directory)||!isPluginId(id))throw Error('必须提供绝对数据库路径、插件 ID 和绝对备份目录');
  const socket=env.MCP_CONTROL_PLUGIN_DOCKER_HOST??'unix:///var/run/docker.sock';
  if(!/^unix:\/\/\/[^\s?#]+$/.test(socket))throw Error('必须使用本机 Docker Unix socket');
  const store=new Store(database,{mustExist:true});
  await store.init();
  let release:(()=>void)|undefined;
  const configDir=mkdtempSync(join(tmpdir(),'mcp-backup-docker-'));
  const args=['--config',configDir,'--host',socket];
  const docker=(command:string[])=>{
    try{return execFileSync('docker',[...args,...command],{encoding:'utf8',timeout:15000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH}}).trim();}
    catch{throw Error('Docker '+command.slice(0,2).join(' ')+' 操作失败');}
  };
  const lines=(value:string)=>value.split(/\r?\n/).filter(Boolean);
  const proof=(volume:{name:string;label:string;kind?:string},owner:string)=>{
    const actual=JSON.parse(docker(['volume','inspect','--format','{{json .}}',volume.name]));
    if(actual.Driver!=='local'||Object.keys(actual.Options??{}).length||actual.Labels?.[volume.label]!==owner||
      (volume.kind&&actual.Labels?.[kindLabel]!==volume.kind))fail('数据卷归属或驱动校验失败');
    const used=docker(['container','ls','--quiet','--filter','volume='+volume.name]);
    if(used)fail('数据卷正在被运行中的容器使用');
  };
  const validVolume=(v:Volume,owner:string)=>{
    if(v.label===runtimeLabel)return v.kind===undefined&&v.serviceImage===undefined&&new RegExp('^mcp-plugin-'+owner+'-[a-f0-9]{32}$').test(v.name);
    return v.label===resourceLabel&&['postgres','redis'].includes(v.kind??'')&&v.name==='mcp-resource-'+owner+'-'+v.kind+'-data'&&typeof v.serviceImage==='string'&&/^sha256:[a-f0-9]{64}$/.test(v.serviceImage);
  };
  try{
    // The lock must be obtained from the actual registry, not a copied snapshot.
    // This prevents the normal controller from restarting a volume during backup.
    release=store.acquirePluginRuntime();
    const record=store.getPluginRuntime(id);
    if(record.registration.manifest.runtime.kind!=='container'||record.registration.desiredState!=='disabled'||record.containerDaemon)fail('请先停用容器插件并确认停止，再停止控制面');
    store.assertNoPluginUpgrade(id);
    const owner=record.owner;
    if(!ownerPattern.test(owner))fail('插件归属无效');
    const daemon=docker(['info','--format','{{.ID}}']);
    const allocations=store.pluginAccessRead(db=>db.prepare("SELECT kind,daemon FROM mcp_plugin_resources WHERE runtime_owner=? AND mode='managed'").all(owner));
    if(allocations.some(row=>row.daemon!==daemon))fail('当前 Docker 守护进程与资源记录不一致');
    if(docker(['container','ls','--quiet','--filter','label='+runtimeLabel+'='+owner])||
       docker(['container','ls','--quiet','--filter','label='+resourceLabel+'='+owner]))fail('插件或业务资源仍在运行');
    // Use a pinned local helper image ID, never pull implicitly.
    const image=docker(['image','inspect','--format','{{.Id}}',env.MCP_CONTROL_BACKUP_IMAGE??'node:22-bookworm']);
    if(!/^sha256:[a-f0-9]{64}$/.test(image))fail('备份辅助镜像无效');
    const archive=(volume:Volume,path:string,restore:boolean)=>{
      const fd=openSync(path,(restore?constants.O_RDONLY:constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL)|constants.O_NOFOLLOW,0o600);
      const name='mcp-data-backup-'+randomBytes(12).toString('hex');
      try{
        const command=['run','--rm','--pull','never','--name',name,'--network','none','--read-only','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--cap-add','CHOWN','--cap-add','FOWNER','--security-opt','no-new-privileges=true','--pids-limit','64','--user','0:0','--mount','type=volume,src='+volume.name+',dst=/data'+(restore?'':',readonly'),'-i',image,'tar','--numeric-owner','-C','/data',restore?'-xpf':'-cpf','-',...(restore?[]:['.'])];
        const result=spawnSync('docker',[...args,...command],{stdio:restore?[fd,'ignore','pipe']:['ignore',fd,'pipe'],timeout:30*60*1000,killSignal:'SIGKILL',maxBuffer:128*1024,env:{PATH:process.env.PATH}});
        if(result.status!==0||result.error)fail('数据卷归档操作失败；检查辅助容器与磁盘容量');
      }finally{
        closeSync(fd);
        // A timed-out CLI must not leave an archiver using the data volume.
        try{if(docker(['container','ls','--all','--quiet','--filter','name=^/'+name+'$']))docker(['rm','-f',name]);}catch{}
      }
    };
    if(action==='backup'){
      const volumes:Volume[]=[];
      for(const label of [runtimeLabel,resourceLabel]){
        for(const name of lines(docker(['volume','ls','--quiet','--filter','label='+label+'='+owner]))){
          const kind=label===resourceLabel?name.split('-').at(-2):undefined;
          let serviceImage:string|undefined;
          if(kind){
            const container=name.slice(0,-5);
            const service=JSON.parse(docker(['container','inspect','--format','{{json .}}',container]));
            if(service.Config?.Labels?.[resourceLabel]!==owner||service.Config?.Labels?.[kindLabel]!==kind||service.State?.Running!==false)fail('无法确认停用资源容器的镜像');
            serviceImage=service.Image;
          }
          const v={name,label,...(kind?{kind,serviceImage}:{}),file:name+'.tar',sha256:'',bytes:0};
          if(!validVolume(v,owner))fail('发现非标准数据卷，拒绝自动备份');
          proof(v,owner);volumes.push(v);
        }
      }
      if(!volumes.length||volumes.length>10)fail('没有可备份数据卷或数量超过限制');
      for(const allocation of allocations)if(!volumes.some(v=>v.kind===allocation.kind))fail('托管资源卷缺失');
      mkdirSync(directory,{mode:0o700});
      // Write manifest last. An interrupted backup is never accepted as a complete restore source.
      for(const v of volumes){
        const path=join(directory,v.file);
        archive(v,path,false);
        v.bytes=lstatSync(path).size;
        v.sha256=await sha(path);
      }
      const manifest:Backup={schemaVersion:1,pluginId:id,owner,daemon,pluginVersion:record.registration.manifest.version,createdAt:new Date().toISOString(),volumes};
      writeFileSync(join(directory,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
      return {volumes:volumes.length,directory};
    }
    const meta=join(directory,'manifest.json');
    if(!lstatSync(meta).isFile()||lstatSync(meta).size>64*1024)fail('备份清单无效');
    const manifest=JSON.parse(readFileSync(meta,'utf8')) as Backup;
    if(manifest.schemaVersion!==1||manifest.pluginId!==id||manifest.owner!==owner||manifest.daemon!==daemon||
      manifest.pluginVersion!==record.registration.manifest.version||!Array.isArray(manifest.volumes)||!manifest.volumes.length||manifest.volumes.length>10)fail('备份与当前插件实例、版本或 Docker 守护进程不匹配');
    if(new Set(manifest.volumes.map(v=>v.name)).size!==manifest.volumes.length)fail('备份包含重复数据卷');
    for(const allocation of allocations)if(!manifest.volumes.some(v=>v.kind===allocation.kind))fail('备份缺少托管资源卷');
    // Preflight all archives before creating any volume. Refuse existing targets;
    // recovery never destroys or overwrites a live or retained data volume.
    const existing=new Set(lines(docker(['volume','ls','--quiet'])));
    for(const v of manifest.volumes){
      if(!validVolume(v,owner)||v.file!==v.name+'.tar'||!hashPattern.test(v.sha256)||!Number.isSafeInteger(v.bytes)||v.bytes<1||existing.has(v.name))fail('备份清单无效或恢复目标数据卷已存在');
      if(v.kind){
        const reference=v.kind==='postgres'?env.MCP_CONTROL_POSTGRES_IMAGE??'postgres:16-alpine':env.MCP_CONTROL_REDIS_IMAGE??'redis:7-alpine';
        if(docker(['image','inspect','--format','{{.Id}}',reference])!==v.serviceImage)fail('业务数据库镜像版本与备份不一致，拒绝物理恢复');
      }
      const path=join(directory,v.file),stat=lstatSync(path);
      if(!stat.isFile()||stat.size!==v.bytes||await sha(path)!==v.sha256)fail('数据卷归档校验失败');
    }
    const created:Volume[]=[];
    try{
      for(const v of manifest.volumes){
        const labels=['--label',v.label+'='+owner,...(v.kind?['--label',kindLabel+'='+v.kind]:[])];
        docker(['volume','create','--driver','local',...labels,v.name]);
        created.push(v);proof(v,owner);
        archive(v,join(directory,v.file),true);
      }
    }catch(error){
      // Only volumes created by this invocation are candidates for cleanup.
      // The original backup remains untouched, even if cleanup cannot complete.
      for(const v of created.reverse())try{proof(v,owner);docker(['volume','rm',v.name]);}catch{}
      throw error;
    }
    return {volumes:manifest.volumes.length,directory};
  }finally{release?.();await store.close();rmSync(configDir,{recursive:true,force:true});}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,database,id,directory,...extra]=process.argv.slice(2);
  if((action!=='backup'&&action!=='restore')||!database||!id||!directory||extra.length){
    console.error('用法：plugin-data-backup <backup|restore> <registry.sqlite> <plugin-id> <directory>');process.exitCode=1;
  }else pluginDataBackup(action,database,id,directory).then(result=>console.log(JSON.stringify(result))).catch(error=>{console.error(error instanceof Error?error.message:'数据备份/恢复失败');process.exitCode=1;});
}
