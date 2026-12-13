import {openOfflineBundle,readOfflineBundle,verifyOfflineImage} from './plugin-offline-bundle.js';
import {BoundaryTraces} from '@mcp-suite/control-contracts/plugin-otlp';
import {createServer} from 'node:http';
import {chmodSync,lstatSync,mkdirSync,unlinkSync,existsSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {readEgressPolicy} from './plugin-egress.js';
import {localDocker} from './plugin-docker.js';
import {PluginTrustPolicy} from './plugin-trust.js';
import {RunnerRegistry} from './plugin-runner-registry.js';
import {runnerPoolProbe} from './plugin-runtime-topology.js';
import {Fault} from './model.js';
import {pluginDataBackup} from './plugin-data-backup.js';
import type {ManagedResource} from './plugin-managed-resources.js';
import type {RunnerFence} from './plugin-runner-client.js';

const ownerPattern=/^[a-f0-9]{32}$/;
const operationPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const object=(v:unknown):Record<string,unknown>=>{
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.getPrototypeOf(v)!==Object.prototype)throw new Fault(400,'Runner 请求结构无效');
  return v as Record<string,unknown>;
};
const ownerOf=(value:unknown)=>{if(typeof value!=='string'||!ownerPattern.test(value))throw new Fault(400,'Runner 实例归属无效');return value;};
const fenceOf=(value:unknown):RunnerFence=>{
  const f=object(value);
  if(!isPluginId(f.id)||!Number.isSafeInteger(f.revision)||Number(f.revision)<0)throw new Fault(400,'Runner 运行代际无效');
  return {id:f.id,owner:ownerOf(f.owner),revision:Number(f.revision)};
};

/** The bearer is minted by the control plane. The Runner has no signing key;
 * it checks that the transmitted workload is scoped to this exact incarnation. */
export function assertRunnerWorkload(values:Record<string,unknown>,canCall:boolean,owner:string,revision:number){
  const token=values.MCP_WORKLOAD_IDENTITY;
  if(token===undefined)return; // no master key configured: no workload credential
  if(!canCall){
    throw new Fault(400,'未声明调用能力，不得分发工作负载身份');
  }
  const match=typeof token==='string'&&/^mcpwork_([a-f0-9]{32})\.(0|[1-9]\d{0,15})\.[A-Za-z0-9_-]{43}$/.exec(token);
  if(!match||match[1]!==owner||match[2]!==String(revision))throw new Fault(409,'Runner 工作负载身份与运行代际不一致');
}

export async function startPluginRunner(env:NodeJS.ProcessEnv=process.env){
  const socket=env.MCP_CONTROL_RUNNER_SOCKET;
  if(!socket||!isAbsolute(socket)||Buffer.byteLength(socket)>100||/[\x00-\x1f]/.test(socket))throw Error('Runner socket 路径无效');
  const egressPolicy=readEgressPolicy(env.MCP_CONTROL_PRIVATE_EGRESS);
  // Validate driver configuration before taking the process lease. Invalid
  // options must not keep a subsequent corrected startup locked out.
  const driver=localDocker(env);
  const root=dirname(socket);
  mkdirSync(root,{recursive:true,mode:0o700});
  const stat=lstatSync(root);
  if(!stat.isDirectory()||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.())throw Error('Runner socket 目录必须仅所有者可访问');
  // A process-scoped exclusive SQLite lock prevents two runners replacing
  // the same socket after a crash. It is independent of the registry lock.
  const lock=new DatabaseSync(socket+'.lock');
  try{
    chmodSync(socket+'.lock',0o600);
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  }catch(error){
    lock.close();
    if((error as {errcode?:number}).errcode===5)throw Error('Runner 已在运行');
    throw error;
  }
  let listening=false;
  let store:RunnerRegistry|undefined;
  const registry=()=>{
    if(!env.MCP_CONTROL_SQLITE_PATH||env.MCP_CONTROL_DATABASE_URL)throw new Fault(503,'未配置 Runner 只读登记文件');
    return store??=new RunnerRegistry(env.MCP_CONTROL_SQLITE_PATH,env);
  };
  let importing=false;
  const active=new Set<string>(),jobs=new Set<Promise<void>>(),shutdown=new AbortController();
  const handle=async(method:unknown,raw:unknown,signal:AbortSignal)=>{
    const args=object(raw);
    if(method==='daemon'){
      if(!Object.keys(args).length)return driver.daemon();
      if(Object.keys(args).length!==1||args.poolProbe!==true)throw new Fault(400,'Runner 状态参数无效');
      return runnerPoolProbe(env,await driver.daemon());
    }
    if(method==='importOffline'){
      if(env.MCP_CONTROL_RUNNER_POOL!==undefined)throw new Fault(409,'固定 Runner 池不提供离线镜像导入');
      if(importing)throw new Fault(429,'Runner 正在导入离线镜像');
      if(Object.keys(args).join(',')!=='slot'||typeof args.slot!=='string')throw new Fault(400,'离线导入参数无效');
      importing=true;
      let file:Awaited<ReturnType<typeof openOfflineBundle>>|undefined;
      try{
        file=await openOfflineBundle(env.MCP_CONTROL_OFFLINE_BUNDLE_DIR,args.slot);
        const bundle=await readOfflineBundle(file,env.MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS??'[]');
        await verifyOfflineImage(file,bundle,signal);
        return await driver.importOfflineImage(file,bundle,signal);
      }finally{try{await file?.close();}finally{importing=false;}}
    }
    if(!['apply','stop','checkpoint','sample','volumes','logs'].includes(String(method)))throw new Fault(400,'Runner 操作不受支持');
    const db=registry();
    const fenced=method==='apply'||method==='stop'||method==='checkpoint';
    const fence=fenced?fenceOf(args.fence):undefined;
    const owner=fence?.owner??ownerOf(args.owner);
    const id=fence?.id??db.idFor(owner);
    if(!isPluginId(id))throw new Fault(404,'Runner 实例未登记');
    const initial=db.getPluginRuntime(id);
    const revision=fence?.revision??initial.revision;
    const current=()=>{
      if(signal.aborted||shutdown.signal.aborted)throw new Fault(409,'Runner 操作已取消');
      const r=db.getPluginRuntime(id);
      if(r.owner!==owner||r.revision!==revision||r.registration.manifest.runtime.kind!=='container')throw new Fault(409,'Runner 实例或运行代际已变更');
      if(r.containerDaemon!==initial.containerDaemon)throw new Fault(409,'Runner 守护进程归属已变更');
      if(method==='apply'&&r.registration.desiredState!=='enabled')throw new Fault(409,'Runner 启动意图已变更');
      return r;
    };
    const r=current(),manifest=r.registration.manifest;
    if(manifest.runtime.kind!=='container')throw new Fault(409,'Runner 仅管理容器');
    const daemon=await driver.daemon();current();db.assertDaemon(daemon);
    if(r.containerDaemon&&r.containerDaemon!==daemon)throw new Fault(503,'Runner 守护进程身份不一致');
    const kinds=db.resources(owner).filter(row=>row.mode==='managed');
    if(kinds.some(k=>k.daemon!==daemon))throw new Fault(503,'Runner 资源守护进程身份不一致');
    const managed=kinds.map(k=>k.kind);
    const checked=async<T>(task:Promise<T>)=>{const result=await task;current();return result;};
    if(method==='sample')return checked(driver.sample(owner,managed));
    if(method==='volumes')return checked(driver.volumeUsage(owner));
    if(method==='logs'){
      if(!Number.isInteger(args.tail)||Number(args.tail)<1||Number(args.tail)>200)throw new Fault(400,'Runner 日志范围无效');
      return checked(driver.logs(owner,Number(args.tail)));
    }
    if(active.has(owner)||active.size>=8)throw new Fault(503,'Runner 操作正在进行或并发已满');
    active.add(owner);
    try{
      current();
      if(method==='stop'){
        await driver.stop(owner,current,manifest.permissions?.network==='private');
        await driver.stopResources(owner,managed.map(kind=>({kind,password:''})),current);
        current();return null;
      }
      if(method==='checkpoint'){
        const operationId=args.operationId,backupRoot=env.MCP_CONTROL_UPGRADE_BACKUP_DIR;
        if(typeof operationId!=='string'||!operationPattern.test(operationId)||!backupRoot||!isAbsolute(backupRoot))throw new Fault(400,'Runner 恢复点配置无效');
        mkdirSync(backupRoot,{recursive:true,mode:0o700});
        const proof=lstatSync(backupRoot);if(!proof.isDirectory()||(proof.mode&0o077)!==0)throw new Fault(503,'Runner 恢复点目录权限无效');
        const operation=db.pluginUpgrade(id);
        if(operation?.operationId!==operationId||operation.phase!=='checkpointing'||operation.status!=='running')
          throw new Fault(409,'Runner 恢复点操作已变化');
        return await checked(pluginDataBackup('backup',db,id,join(backupRoot,operationId),env,{operationId,signal}));
      }
      if(r.containerDaemon!==daemon)throw new Fault(409,'Runner 启动前须持久化守护进程归属');
      // A configured allowlist must never be silently ignored by an outbound plugin.
      if(egressPolicy.has(id)&&manifest.permissions?.network!=='private'){
        await driver.stop(owner,current,false);
        await driver.stopResources(owner,managed.map(kind=>({kind,password:''})),current);
        throw new Fault(403,'出口白名单要求插件使用 private 网络模式');
      }
      new PluginTrustPolicy(db,env).assertRunnable(id);
      const values=object(args.env),allowed=new Set([...(manifest.config??[]).map(f=>f.key),'MCP_RESOURCE_POSTGRES_URL','MCP_RESOURCE_REDIS_URL','MCP_RESOURCE_REDIS_PREFIX','MCP_RESOURCE_DATA_DIR']);
      const canCall=Boolean(manifest.permissions?.calls?.length);
      assertRunnerWorkload(values,canCall,owner,revision);
      if(canCall)allowed.add('MCP_WORKLOAD_IDENTITY');
      if(Object.keys(values).length>40||Object.entries(values).some(([key,value])=>!allowed.has(key)||typeof value!=='string'||value.length>8192||/[\x00\r\n]/.test(value)))throw new Fault(400,'Runner 环境变量不符合插件声明');
      if(!Array.isArray(args.resources)||args.resources.length!==managed.length)throw new Fault(400,'Runner 托管资源不匹配');
      const resources:ManagedResource[]=args.resources.map(value=>{
        const item=object(value);
        if((item.kind!=='postgres'&&item.kind!=='redis')||!managed.includes(item.kind)||typeof item.password!=='string'||!/^[a-f0-9]{64}$/.test(item.password))throw new Fault(400,'Runner 资源凭据无效');
        return {kind:item.kind,password:item.password};
      });
      if(new Set(resources.map(x=>x.kind)).size!==managed.length)throw new Fault(400,'Runner 资源重复');
      const network=await driver.ensureResources(owner,resources,current);
      current();
      return await checked(driver.ensure(owner,revision,manifest.runtime,manifest.resources,values as Record<string,string>,current,()=>{current();},network,manifest.permissions?.network==='private',egressPolicy.get(id)??[]));
    }finally{active.delete(owner);}
  };
  const telemetry=new BoundaryTraces(env.MCP_CONTROL_TRACE_OTLP,'runner');
  const server=createServer({requestTimeout:10000,headersTimeout:5000},(req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/operation'||req.headers['content-type']!=='application/json'){res.writeHead(404).end();return;}
    if(jobs.size>=32){res.writeHead(503).end();return;}
    const cancel=new AbortController();res.once('close',()=>{if(!res.writableFinished)cancel.abort();});
    const signal=AbortSignal.any([shutdown.signal,cancel.signal]);
    const task=(async()=>{
      let span:ReturnType<BoundaryTraces['start']>;
      try{
        const chunks:Buffer[]=[];let size=0;
        for await(const chunk of req){size+=chunk.length;if(size>256*1024)throw new Fault(413,'Runner 请求超过限制');chunks.push(chunk);}
        const payload=object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        // UDS ownership and all operation fences are unchanged. This optional
        // header never participates in selection, admission or authorization.
        span=telemetry.start(payload.method,req.headers.traceparent);
        const result=await handle(payload.method,payload.args,signal);
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true,result}));
        span?.finish(signal.aborted);
      }catch(error){
        span?.finish(true);
        if(!res.destroyed)res.writeHead(error instanceof Fault?error.status:503,{'content-type':'application/json'}).end(JSON.stringify({ok:false,error:error instanceof Fault?error.message:'Runner 操作失败'}));
      }
    })();jobs.add(task);void task.finally(()=>jobs.delete(task));
  });
  let closing:Promise<void>|undefined;
  const close=()=>closing??=(async()=>{
    try{
      shutdown.abort();
      // Stop accepting requests before closing active connections. net.Server
      // removes its Unix endpoint on close; do not unlink a replacement file.
      const stopped=listening?new Promise<void>(resolve=>server.close(()=>resolve())):undefined;
      server.closeAllConnections();
      await stopped;
      await Promise.allSettled([...jobs]);
      await telemetry.close();
      try{store?.close();}finally{driver.close();}
    }finally{lock.close();}
  })();
  try{
    if(existsSync(socket)){
      if(!lstatSync(socket).isSocket())throw Error('Runner 路径不是 socket');
      // Check a stale socket without ever unlinking a live endpoint.
      const dead=await new Promise<boolean>(resolve=>{const c=createConnection(socket);c.once('connect',()=>{c.destroy();resolve(false);});c.once('error',(e:NodeJS.ErrnoException)=>resolve(e.code==='ECONNREFUSED'));});
      if(!dead)throw Error('Runner socket 已被占用');
      unlinkSync(socket);
    }
    await driver.daemon();
    server.listen(socket);await once(server,'listening');listening=true;chmodSync(socket,0o600);
    return {close,traceStatus:()=>telemetry.status()};
  }catch(e){await close();throw e;}
}

if(process.argv[1]?.endsWith('/plugin-runner.js')||process.argv[1]?.endsWith('/plugin-runner.ts')){
  startPluginRunner().then(r=>{
    console.log('Plugin Runner ready');
    let stopping=false;const close=()=>{if(stopping)return;stopping=true;void r.close().catch(()=>{process.exitCode=1;});};
    process.once('SIGTERM',close);process.once('SIGINT',close);
  }).catch(()=>{console.error('Plugin Runner initialization failed');process.exitCode=1;});
}
