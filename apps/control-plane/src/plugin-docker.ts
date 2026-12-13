import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {pipeline} from 'node:stream/promises';
import type {FileHandle} from 'node:fs/promises';
import {offlineImageChunks,type OfflineBundle} from './plugin-offline-bundle.js';
import {runtimeVolumeName} from './plugin-runtime-volumes.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PLUGIN_RESOURCE_LIMITS,isLocalPluginImage,type OfflineImage,type PluginResources,type PluginRuntime} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import {PrivateEgress,type EgressRoute} from './plugin-egress.js';
import {PrivateNetwork,OutboundNetwork} from './plugin-private-network.js';
import {checkLegacyLoopbackGuard} from './plugin-docker-guard.js';
import {PluginManagedResources,type ManagedImages,type ManagedResource} from './plugin-managed-resources.js';

const OWNER = 'io.mcp-suite.runtime.owner';
const REVISION = 'io.mcp-suite.runtime.revision';
const containerId = /^[a-f0-9]{64}$/;
const volumePath = /^\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

type ContainerRuntime = Extract<PluginRuntime, {kind: 'container'}>;
export type DockerCommand = (args: readonly string[], input?: string, timeout?: number) => Promise<string>;

export const runDocker: DockerCommand = (args, input, timeout = 5000) => new Promise((resolve, reject) => {
  // Node's subprocess stdin may be a socket. Docker reopens the env-file by path,
  // so give it an actual pipe. The script is constant and Docker args stay positional.
  const command = input === undefined ? 'docker' : '/bin/bash';
  const argv = input === undefined ? args : ['-c', 'exec docker "$@" < <(/bin/cat)', 'docker', ...args];
  const child = execFile(command, argv, {
    timeout, killSignal: 'SIGKILL', maxBuffer: 128 * 1024, env: {PATH: process.env.PATH},
  }, (error, stdout, stderr) => {
    if (error) reject(new Error('Docker CLI 调用失败'));
    else resolve((args[args.indexOf('--host')+2]==='logs'?stdout+'\n'+stderr:stdout).trim());
  });
  child.stdin?.on('error', () => {
    // Child exit is reported by execFile. A failed input write must never start the container.
    child.kill('SIGKILL');
  });
  child.stdin?.end(input);
});

export function dockerFlags(env:NodeJS.ProcessEnv){
  const enabled=(name:string)=>{
    const flag=env[name];
    if(flag!==undefined&&flag!=='0'&&flag!=='1')throw Error(name+' 须为 0 或 1');
    return flag==='1';
  };
  return {managed:enabled('MCP_CONTROL_MANAGED_RESOURCES'),offline:enabled('MCP_CONTROL_PLUGIN_OFFLINE')};
}

export function localDocker(env:NodeJS.ProcessEnv,flags=dockerFlags(env)){
  const images=flags.managed?{
    postgres:env.MCP_CONTROL_POSTGRES_IMAGE??'postgres:16-alpine',
    redis:env.MCP_CONTROL_REDIS_IMAGE??'redis:7-alpine',
  }:undefined;
  return new PluginDockerDriver(env.MCP_CONTROL_PLUGIN_DOCKER_HOST??'unix:///var/run/docker.sock',undefined,images,flags.offline);
}

export class PluginDockerDriver {
  private cliConfig?: string;
  private legacyEngine=false;

  constructor(private readonly socket: string, private readonly run: DockerCommand = runDocker, private readonly managedImages?:ManagedImages,private readonly offline=false,private readonly legacyGuard=checkLegacyLoopbackGuard) {
    if (!/^unix:\/\/\/[^\s?#]+$/.test(socket)) {
      throw new Error('MCP_CONTROL_PLUGIN_DOCKER_HOST 须为本机 unix:/// 形式的 Docker 地址');
    }
  }

  close() {
    if (this.cliConfig) rmSync(this.cliConfig, {recursive: true, force: true});
    this.cliConfig = undefined;
  }

  private async command(message: string, args: string[], input?: string, timeout?: number) {
    try {
      // A blank client config prevents implicit proxy environment injection and credential helpers.
      const config = this.run === runDocker ? ['--config', this.cliConfig ??= mkdtempSync(join(tmpdir(), 'mcp-plugin-docker-'))] : [];
      return await this.run([...config, '--host', this.socket, ...args], input, timeout);
    } catch {
      // Docker error output can contain configuration values. Only expose a fixed operation message.
      throw new Fault(503, message);
    }
  }

  get managesResources(){return this.managedImages!==undefined;}
  private resourceDriver(){
    if(!this.managedImages)throw new Fault(503,'未启用 Docker 托管资源');
    return new PluginManagedResources(this.command.bind(this),this.managedImages,this.legacyEngine);
  }
  async ensureResources(owner:string,resources:ManagedResource[],check:()=>void){
    return resources.length?this.resourceDriver().ensure(owner,resources,check):undefined;
  }
  async stopResources(owner:string,resources:ManagedResource[],check:()=>void){
    if(resources.length)await new PluginManagedResources(this.command.bind(this),this.managedImages??{postgres:'',redis:''}).stop(owner,resources,check);
  }

  async daemon() {
    const output = await this.command('Docker 守护进程不可用', ['info','--format','{{.ID}} {{.ServerVersion}}']);
    const [id, version] = output.split(/\s+/);
    if (!id || !version || !/^[A-Za-z0-9:_-]{1,128}$/.test(id)) throw new Fault(503, 'Docker 守护进程身份不可用');
    const match=/^(\d+)\.(\d+)(?:\.|$)/.exec(version);
    if(!match||Number(match[1])<20||Number(match[1])===20&&Number(match[2])<10)
      throw new Fault(503,'容器管理需要 Docker Engine 20.10 或更新版本');
    const legacy=Number(match[1])<28;
    if(legacy)await this.legacyGuard(id);
    this.legacyEngine=legacy;
    return id;
  }

  private async inspectOfflineImage(image:string,offline:OfflineImage){
    for(const id of new Set([image,offline.configId])){
      let found:string;
      try{found=await this.command('无法核对离线镜像',['image','inspect','--format','{{.Id}} {{.Os}}/{{.Architecture}}',id]);}catch{continue;}
      if(found!==id+' '+offline.platform)throw new Fault(409,'离线镜像身份或架构不匹配');
      return id;
    }
  }
  async importOfflineImage(file:FileHandle,bundle:OfflineBundle,signal:AbortSignal){
    const {runtime}=bundle;
    const platform=await this.command('无法读取 Docker 架构',['info','--format','{{.OSType}}/{{.Architecture}}']);
    const normalized=platform.replace('/aarch64','/arm64').replace('/x86_64','/amd64');
    if(normalized!==runtime.offlineImage.platform)throw new Fault(409,'离线镜像架构与目标 Docker 不匹配');
    const inspect=()=>this.inspectOfflineImage(runtime.image,runtime.offlineImage);
    const found=await inspect();
    if(found)return {imageId:runtime.image,daemonImageId:found,alreadyPresent:true};
    if(this.run!==runDocker)throw new Fault(503,'离线导入需要实际 Docker 执行器');
    const cancel=AbortSignal.any([signal,AbortSignal.timeout(20*60_000)]);
    cancel.throwIfAborted();
    const config=this.cliConfig??=mkdtempSync(join(tmpdir(),'mcp-plugin-docker-'));
    const child=spawn('docker',['--config',config,'--host',this.socket,'image','load','--quiet'],{
      stdio:['pipe','ignore','ignore'],env:{PATH:process.env.PATH},signal:cancel,killSignal:'SIGKILL',
    });
    const exited=once(child,'close');
    try{
      const [code]=await Promise.all([exited,pipeline(offlineImageChunks(file,bundle,cancel),child.stdin!,{signal:cancel})]).then(([status])=>status);
      const loaded=code===0?await inspect():undefined;
      if(!loaded)throw new Fault(503,'离线镜像导入后身份校验失败');
      return {imageId:runtime.image,daemonImageId:loaded,alreadyPresent:false};
    }catch(error){
      child.kill('SIGKILL');await exited.catch(()=>{});
      if(error instanceof Fault)throw error;
      throw new Fault(503,'离线镜像导入失败或已取消');
    }
  }

  private async locate(owner: string) {
    const output = await this.command('无法读取插件容器状态', [
      'container','ls','--all','--quiet','--no-trunc','--filter','label=' + OWNER + '=' + owner,
    ]);
    if (!output) return undefined;
    if (!containerId.test(output)) throw new Fault(503, '插件容器归属不唯一或状态无效');
    return output;
  }

  private async inspect(id: string, owner: string, port: number, privateMode=false) {
    const format = '{{index .Config.Labels "' + OWNER + '"}} {{index .Config.Labels "' + REVISION +
      '"}} {{.State.Running}} {{json (index .NetworkSettings.Ports "' + port + '/tcp")}}';
    const proof = await this.command('无法核对插件容器状态', ['container','inspect','--format',format,id]);
    const [, actualOwner, revision, running, bindings] = /^(\S+) (\d+) (true|false) (.+)$/.exec(proof) ?? [];
    if (actualOwner !== owner) throw new Fault(503, '插件容器归属校验失败');
    const ports: unknown = JSON.parse(bindings);
    const binding = Array.isArray(ports) && ports.length === 1 ? ports[0] : undefined;
    const hostPort = binding?.HostIp === '127.0.0.1' && /^\d{1,5}$/.test(binding.HostPort)
      ? Number(binding.HostPort)
      : 0;
    if (running === 'true' && !privateMode && !(hostPort >= 1 && hostPort <= 65535)) {
      throw new Fault(503, '插件容器没有有效的随机回环端口');
    }
    return {revision: Number(revision), running: running === 'true', hostPort};
  }

  private async ownedContainer(owner:string,kind:'application'|'postgres'|'redis'){
    if(!/^[a-f0-9]{32}$/.test(owner))throw new Fault(503,'插件实例归属无效');
    const label=kind==='application'?OWNER:'io.mcp-suite.resource.owner';
    const id=kind==='application'?await this.locate(owner):await this.command('无法读取资源容器',['container','ls','--all','--quiet','--no-trunc','--filter','label='+label+'='+owner,'--filter','label=io.mcp-suite.resource.kind='+kind]);
    if(!id)return undefined;
    if(!containerId.test(id))throw new Fault(503,'容器身份不唯一');
    const proof=await this.command('无法核对监控目标',['container','inspect','--format','{{index .Config.Labels "'+label+'"}} {{.State.Running}} {{.HostConfig.LogConfig.Type}}'+(kind==='application'?'':' {{index .Config.Labels "io.mcp-suite.resource.kind"}}'),id]);
    const [actual,running,logDriver,resourceKind]=proof.split(' ');
    if(actual!==owner||!['true','false'].includes(running)||kind!=='application'&&resourceKind!==kind)throw new Fault(503,'监控目标归属校验失败');
    return {id,running:running==='true',logDriver};
  }

  async sample(owner:string,kinds:('postgres'|'redis')[]){
    const items=await Promise.all((['application',...kinds] as const).map(async kind=>{
      const container=await this.ownedContainer(owner,kind);
      if(!container)return {kind,state:'absent' as const};
      if(!container.running)return {kind,state:'stopped' as const};
      const raw=await this.command('无法采集容器运行指标',['stats','--no-stream','--format','{{json .}}',container.id],undefined,8000);
      const value=JSON.parse(raw) as Record<string,unknown>;
      const field=(key:string)=>typeof value[key]==='string'?value[key]:null;
      return {kind,state:'running' as const,cpu:field('CPUPerc'),memory:field('MemUsage'),memoryPercent:field('MemPerc'),network:field('NetIO'),blockIO:field('BlockIO'),pids:field('PIDs')};
    }));
    return {sampledAt:new Date().toISOString(),containers:items};
  }

  async logs(owner:string,tail:number){
    const target=await this.ownedContainer(owner,'application');
    if(!target)return {available:false,reason:'插件容器不存在',text:''};
    if(target.logDriver!=='local'&&target.logDriver!=='json-file')return {available:false,reason:'当前容器未启用受限日志；重启以应用新策略',text:''};
    const text=await this.command('日志读取失败或超过输出限制',['logs','--timestamps','--tail',String(tail),target.id],undefined,8000);
    return {available:true,text:text.slice(-64*1024)};
  }

  async volumeUsage(owner:string){
    if(!/^[a-f0-9]{32}$/.test(owner))throw new Fault(503,'插件实例归属无效');
    const list=await Promise.all([OWNER,'io.mcp-suite.resource.owner'].map(async label=>{
      const names=(await this.command('无法读取插件数据卷',['volume','ls','--quiet','--filter','label='+label+'='+owner])).split(/\r?\n/).filter(Boolean);
      return Promise.all(names.map(async name=>{
        const proof=await this.command('无法核对数据卷归属',['volume','inspect','--format','{{index .Labels "'+label+'"}}',name]);
        if(proof!==owner)throw new Fault(503,'数据卷归属校验失败');
        return {name,kind:label===OWNER?'application':name.endsWith('-postgres-data')?'postgres':name.endsWith('-redis-data')?'redis':'unknown'};
      }));
    }));
    const volumes=list.flat();
    if(!volumes.length)return {sampledAt:new Date().toISOString(),volumes:[]};
    // Docker's daemon-wide disk accounting is queried only on explicit request.
    // Return only owner-verified names, never other tenants' paths or labels.
    const raw=await this.command('无法采集数据卷容量',['system','df','--verbose','--format','{{json .Volumes}}'],undefined,15000);
    const sizes=new Map<string,string>();
    for(const item of JSON.parse(raw)??[])if(typeof item.Name==='string'&&typeof item.Size==='string')sizes.set(item.Name,item.Size);
    return {sampledAt:new Date().toISOString(),volumes:volumes.map(({name,kind})=>({name,kind,size:sizes.get(name)??null}))};
  }

  async stop(owner: string, assertCurrent: () => void, privateMode=false) {
    const isolation=new PrivateNetwork(this.command.bind(this));
    const outbound=new OutboundNetwork(this.command.bind(this));
    if(privateMode){await new PrivateEgress(this.command.bind(this)).stop(owner,assertCurrent);await isolation.removeProxy(owner,assertCurrent);}
    const id = await this.locate(owner);
    if (!id){if(privateMode)await isolation.stop(owner,assertCurrent);else await outbound.remove(owner,assertCurrent);return;}
    const label = await this.command('无法核对停止目标的归属', [
      'container','inspect','--format','{{index .Config.Labels "' + OWNER + '"}}',id,
    ]);
    if (label !== owner) throw new Fault(503, '插件容器归属校验失败');
    await this.remove(id, assertCurrent);
    if (await this.locate(owner)) throw new Fault(503, '插件容器尚未停止');
    if(privateMode)await isolation.stop(owner,assertCurrent);else await outbound.remove(owner,assertCurrent);
  }

  private async remove(id: string, assertCurrent: () => void) {
    assertCurrent();
    await this.command('停止插件容器失败', ['container','stop','--timeout','10',id], undefined, 15_000);
    assertCurrent();
    // No --volumes. Image-declared storage is reattached under the same name on replacement.
    await this.command('移除插件容器失败', ['container','rm',id]);
  }

  private async image(image: string,offlineImage?:OfflineImage) {
    if(offlineImage){
      const found=await this.inspectOfflineImage(image,offlineImage);
      if(!found)throw new Fault(503,'离线模式：插件镜像尚未导入');
      image=found;
    }
    const inspect = () => this.command('无法核对插件镜像', [
      'image','inspect','--format','{{.Id}} {{json (index .Config "Volumes")}}',image,
    ]);
    let proof: string;
    try {
      proof = await inspect();
    } catch {
      if(this.offline||isLocalPluginImage(image))throw new Fault(503,'离线模式：插件镜像尚未导入');
      await this.command('无法拉取插件镜像', ['image','pull',image], undefined, 45_000);
      proof = await inspect();
    }
    const [, id, volumes] = /^(sha256:[a-f0-9]{64}) (.+)$/.exec(proof) ?? [];
    if (!id||isLocalPluginImage(image)&&id!==image) throw new Fault(503, '插件镜像身份无效');
    const paths = Object.keys(JSON.parse(volumes) ?? {});
    if (paths.length > 8 || paths.some(path => !volumePath.test(path) || path.split('/').includes('docker.sock'))) {
      throw new Fault(503, '插件镜像声明了不受支持的数据卷路径');
    }
    return {id, paths};
  }

  private async volume(owner: string, path: string) {
    const name = runtimeVolumeName(owner,path);
    await this.command('无法准备插件数据卷', ['volume','create','--driver','local','--label',OWNER+'='+owner,name]);
    const proof = await this.command('无法核对插件数据卷', [
      'volume','inspect','--format','{{.Driver}} {{index .Labels "' + OWNER + '"}} {{json .Options}}',name,
    ]);
    if (proof !== 'local ' + owner + ' null' && proof !== 'local ' + owner + ' {}') {
      throw new Fault(503, '插件数据卷归属或驱动无效');
    }
    return 'type=volume,src=' + name + ',dst=' + path;
  }

  async ensure(
    owner: string, revision: number, runtime: ContainerRuntime, resources: PluginResources | undefined,
    env: Record<string, string>, assertCurrent: () => void, markAttempted: () => void, network?:string,privateMode=false,egress:readonly EgressRoute[]=[],
  ) {
    if (!runtime.port) throw new Fault(503, '容器运行时须声明 runtime.port');
    const {port} = runtime;
    const cpu=resources?.cpuMillis??PLUGIN_RESOURCE_LIMITS.cpuMillis.default;
    const memory=resources?.memoryMiB??PLUGIN_RESOURCE_LIMITS.memoryMiB.default;
    if(!Number.isSafeInteger(cpu)||cpu<1||cpu>PLUGIN_RESOURCE_LIMITS.cpuMillis.max||!Number.isSafeInteger(memory)||memory<1||memory>PLUGIN_RESOURCE_LIMITS.memoryMiB.max)throw new Fault(503,'插件资源配额超出平台限制');
    const isolation=new PrivateNetwork(this.command.bind(this));
    if(privateMode&&this.legacyEngine)throw new Fault(503,'私有隔离网络需要 Docker Engine 28 或更新版本');
    if(privateMode){assertCurrent();markAttempted();network=await isolation.network(owner,assertCurrent);await new PrivateEgress(this.command.bind(this)).ensure(owner,revision,egress,assertCurrent);}
    else if(!network){assertCurrent();markAttempted();network=await new OutboundNetwork(this.command.bind(this),this.legacyEngine).ensure(owner,assertCurrent);}
    const expectedNetwork=network;
    const conforms=async(id:string,running:boolean)=>{
      const proof=await this.command('无法核对插件网络及配额',['container','inspect','--format','{{.HostConfig.NetworkMode}} {{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{json .NetworkSettings.Networks}}',id]);
      const m=/^(\S+) (\d+) (\d+) (.+)$/.exec(proof);
      return Boolean(m&&m[1]===expectedNetwork&&Number(m[2])===cpu*1_000_000&&Number(m[3])===memory*1024*1024&&(!running||Object.keys(JSON.parse(m[4])).join(',')===expectedNetwork));
    };
    const privatePort=async(id:string)=>{
      const proof=await this.command('无法核对应用网络',['container','inspect','--format','{{json .NetworkSettings.Networks}} {{json .HostConfig.PortBindings}}',id]);
      const m=/^(\{.*\}) (.+)$/.exec(proof);
      if(!m||Object.keys(JSON.parse(m[1])).join(',')!==network||Object.keys(JSON.parse(m[2])??{}).length)throw new Fault(503,'应用私有网络校验失败');
      return isolation.ensureProxy(owner,revision,port,assertCurrent);
    };
    let id = await this.locate(owner);
    let outdated: string | undefined;
    if (id) {
      const found = await this.inspect(id, owner, port,privateMode);
      assertCurrent();
      markAttempted();
      if (found.revision === revision&&await conforms(id,found.running)) {
        if (found.running) return privateMode?await privatePort(id):found.hostPort;
      } else {
        outdated = id;
        id = undefined;
      }
    }
    if (!id) {
      const image = await this.image(runtime.image,runtime.offlineImage);
      const args = [
        'container','create','--name','mcp-plugin-'+owner,'--label',OWNER+'='+owner,'--label',REVISION+'='+revision,
        ...(privateMode?[]:['--publish','127.0.0.1::'+port+'/tcp']),'--network',expectedNetwork,'--restart','no','--pull','never',
        '--cap-drop','ALL','--security-opt','no-new-privileges=true','--read-only','--no-healthcheck',
        '--log-driver','local','--log-opt','max-size=1m','--log-opt','max-file=3','--pids-limit','256',
      ];
      args.push('--cpus',String(cpu/1000),'--memory',memory+'m');
      for (const path of new Set([...image.paths, ...(resources?.storage ? [resources.storage.mountPath] : [])])) {
        assertCurrent();
        args.push('--mount', await this.volume(owner, path));
      }
      const entries = Object.entries(env);
      const input = entries.length ? entries.map(([key, value]) => key + '=' + value).join('\n') + '\n' : undefined;
      if (input !== undefined) args.push('--env-file','/dev/stdin');
      if (outdated){if(privateMode)await isolation.removeProxy(owner,assertCurrent);await this.remove(outdated, assertCurrent);}
      assertCurrent();
      markAttempted();
      id = await this.command('创建插件容器失败', [...args, image.id], input, 15_000);
      if (!containerId.test(id)) throw new Fault(503, '新建插件容器身份无效');
    }
    assertCurrent();
    await this.command('启动插件容器失败', ['container','start',id], undefined, 15_000);
    const ready = await this.inspect(id, owner, port,privateMode);
    if (!ready.running || ready.revision !== revision || !await conforms(id,true)) throw new Fault(503, 'Docker 未确认插件容器及网络配额已就绪');
    return privateMode?await privatePort(id):ready.hostPort;
  }
}
