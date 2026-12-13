import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {createReadStream,mkdirSync,mkdtempSync,openSync,closeSync,readFileSync,writeFileSync,rmSync,lstatSync,constants} from 'node:fs';
import {join,resolve,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';

const runtimeLabel='io.mcp-suite.runtime.owner',resourceLabel='io.mcp-suite.resource.owner',kindLabel='io.mcp-suite.resource.kind';
type Volume={name:string;label:string;kind?:string;serviceImage?:string;file:string;sha256:string;bytes:number};
type Backup={schemaVersion:1;pluginId:string;owner:string;daemon:string;pluginVersion:string;createdAt:string;volumes:Volume[]};
const ownerPattern=/^[a-f0-9]{32}$/;
const hashPattern=/^[a-f0-9]{64}$/;
const sha=async(path:string)=>{const h=createHash('sha256');for await(const c of createReadStream(path))h.update(c);return h.digest('hex');};
const fail=(message:string):never=>{throw Error(message);};

type BackupRegistry=Pick<Store,'getPluginRuntime'|'pluginUpgrade'> & (
  Pick<Store,'pluginAccessRead'> | {resources(owner:string):Array<{kind:'postgres'|'redis';mode:'external'|'managed';daemon:string|null}>}
);
export async function pluginDataBackup(action:'backup'|'restore'|'restore-portable',database:string|BackupRegistry,id:string,directory:string,env:NodeJS.ProcessEnv=process.env,upgrade?:{operationId:string;signal:AbortSignal}){
  const internal=typeof database!=='string';
  if((!internal&&!isAbsolute(database))||!isAbsolute(directory)||!isPluginId(id)||internal!==Boolean(upgrade)||(internal&&action!=='backup'))throw Error('必须提供绝对数据库路径、插件 ID 和绝对备份目录');
  const socket=env.MCP_CONTROL_PLUGIN_DOCKER_HOST??'unix:///var/run/docker.sock';
  if(!/^unix:\/\/\/[^\s?#]+$/.test(socket))throw Error('必须使用本机 Docker Unix socket');
  // Only an explicit CLI restore/backup can own a writable Store. A Runner
  // checkpoint never initializes, migrates or writes the control database.
  const owned=typeof database==='string'?new (await import('./db.js')).Store(database,{mustExist:true}):undefined;
  const store:BackupRegistry=typeof database==='string'?owned!:database;
  await owned?.init();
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
    if(internal){
      if(upgrade!.signal.aborted||store.pluginUpgrade(id)?.status!=='running'||store.pluginUpgrade(id)?.operationId!==upgrade!.operationId)fail('升级备份上下文已失效');
    }else release=owned!.acquirePluginRuntime();
    const record=store.getPluginRuntime(id);
    if(record.registration.manifest.runtime.kind!=='container'||record.registration.desiredState!=='disabled'||record.containerDaemon)fail('请先停用容器插件并确认停止，再停止控制面');
    owned?.assertNoPluginUpgrade(id);
    const owner=record.owner;
    if(!ownerPattern.test(owner))fail('插件归属无效');
    const daemon=docker(['info','--format','{{.ID}}']);
    const portable=action==='restore-portable';
    const resources='resources' in store ? store.resources(owner) : store.pluginAccessRead(db=>
      db.prepare("SELECT kind,mode,daemon FROM mcp_plugin_resources WHERE runtime_owner=?").all(owner));
    if((portable||internal)&&resources.some(r=>r.mode==='external'))fail('外部或共享资源需要独立备份与恢复，拒绝物理迁移');
    const allocations=resources.filter(r=>r.mode==='managed');
    if(!portable&&allocations.some(row=>row.daemon!==daemon))fail('当前 Docker 守护进程与资源记录不一致');
    if(docker(['container','ls','--quiet','--filter','label='+runtimeLabel+'='+owner])||
       docker(['container','ls','--quiet','--filter','label='+resourceLabel+'='+owner]))fail('插件或业务资源仍在运行');
    // Use a pinned local helper image ID, never pull implicitly.
    const image=docker(['image','inspect','--format','{{.Id}}',env.MCP_CONTROL_BACKUP_IMAGE??'node:22-bookworm']);
    if(!/^sha256:[a-f0-9]{64}$/.test(image))fail('备份辅助镜像无效');
    const archive=async(volume:Volume,path:string,restore:boolean)=>{
      const fd=openSync(path,(restore?constants.O_RDONLY:constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL)|constants.O_NOFOLLOW,0o600);
      const name='mcp-data-backup-'+randomBytes(12).toString('hex');
      try{
        const command=['run','--rm','--pull','never','--name',name,'--network','none','--read-only','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--cap-add','CHOWN','--cap-add','FOWNER','--security-opt','no-new-privileges=true','--pids-limit','64','--user','0:0','--mount','type=volume,src='+volume.name+',dst=/data'+(restore?'':',readonly'),'-i',image,'tar','--numeric-owner','-C','/data',restore?'-xpf':'-cpf','-',...(restore?[]:['.'])];
        await new Promise<void>((resolve,reject)=>{
          const child=spawn('docker',[...args,...command],{stdio:restore?[fd,'ignore','ignore']:['ignore',fd,'ignore'],signal:upgrade?.signal,timeout:30*60*1000,killSignal:'SIGKILL',env:{PATH:process.env.PATH}});
          let failed=false;
          child.once('error',()=>{failed=true;});
          child.once('close',code=>{if(failed||code!==0)reject(Error('数据卷归档失败或已取消'));else resolve();});
        });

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
      if(!volumes.length&&internal)return {volumes:0,directory:null};
      if(!volumes.length||volumes.length>10)fail('没有可备份数据卷或数量超过限制');
      for(const allocation of allocations)if(!volumes.some(v=>v.kind===allocation.kind))fail('托管资源卷缺失');
      mkdirSync(directory,{mode:0o700});
      // Write manifest last. An interrupted backup is never accepted as a complete restore source.
      for(const v of volumes){
        const path=join(directory,v.file);
        if(upgrade?.signal.aborted)fail('升级备份已取消');
        await archive(v,path,false);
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
    if(manifest.schemaVersion!==1||manifest.pluginId!==id||manifest.owner!==owner||(!portable&&manifest.daemon!==daemon)||
      manifest.pluginVersion!==record.registration.manifest.version||!Array.isArray(manifest.volumes)||!manifest.volumes.length||manifest.volumes.length>10)fail('备份与当前插件实例、版本或 Docker 守护进程不匹配');
    if(portable&&(!/^[A-Za-z0-9:_-]{1,128}$/.test(manifest.daemon)||manifest.daemon===daemon||allocations.some(row=>row.daemon!==manifest.daemon)))fail('便携恢复要求源守护进程身份一致且与目标不同');
    if(portable&&(docker(['container','ls','--all','--quiet','--filter','label='+runtimeLabel+'='+owner])||docker(['container','ls','--all','--quiet','--filter','label='+resourceLabel+'='+owner])))fail('目标存在插件或业务容器，拒绝便携恢复');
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
        await archive(v,join(directory,v.file),true);
      }
      if(portable)owned!.pluginAccessWrite(db=>{
        const current=db.prepare("SELECT runtime_owner,runtime_revision,desired_state,container_daemon FROM mcp_plugins WHERE id=?").get(id);
        if(!current||current.runtime_owner!==owner||current.runtime_revision!==record.revision||current.desired_state!=='disabled'||current.container_daemon)fail('恢复过程中插件登记发生变化');
        const updated=db.prepare("UPDATE mcp_plugin_resources SET daemon=? WHERE runtime_owner=? AND mode='managed' AND daemon=?").run(daemon,owner,manifest.daemon);
        if(Number(updated.changes)!==allocations.length)fail('恢复过程中资源登记发生变化');
        db.prepare("UPDATE mcp_plugins SET runtime_revision=runtime_revision+1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(id);
        db.prepare("INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(?,?,?,?)").run(id,owner,'portable_restored',String(manifest.createdAt).slice(0,64));
      });
    }catch(error){
      // Only volumes created by this invocation are candidates for cleanup.
      // The original backup remains untouched, even if cleanup cannot complete.
      for(const v of created.reverse())try{proof(v,owner);docker(['volume','rm',v.name]);}catch{}
      throw error;
    }
    return {volumes:manifest.volumes.length,directory};
  }finally{release?.();await owned?.close();rmSync(configDir,{recursive:true,force:true});}
}

export async function runPluginDataBackupCli(args:string[]){
  const [action,database,id,directory,...extra]=args;
  if((action!=='backup'&&action!=='restore'&&action!=='restore-portable')||!database||!id||!directory||extra.length){
    console.error('用法：plugin-data-backup <backup|restore|restore-portable> <registry.sqlite> <plugin-id> <directory>');
    process.exitCode=1;
    return;
  }
  try{console.log(JSON.stringify(await pluginDataBackup(action,database,id,directory)));}
  catch(error){console.error(error instanceof Error?error.message:'数据备份/恢复失败');process.exitCode=1;}
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  void runPluginDataBackupCli(process.argv.slice(2));
}
