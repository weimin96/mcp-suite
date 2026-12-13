import {join} from 'node:path';
import type {PluginRuntimeRecord as Registration} from './plugins.js';
import type {Store} from './db.js';
import {runnerPoolSpec,type RunnerTopology} from './plugin-runtime-topology.js';
import {LocalRunnerPool} from './plugin-runtime-pool.js';
import {Fault} from './model.js';
import {pluginDataBackup,type BackupRegistry} from './plugin-data-backup.js';
import {dockerFlags,localDocker,type PluginDockerDriver} from './plugin-docker.js';
import type {EgressPolicy} from './plugin-egress.js';
import type {ManagedResource} from './plugin-managed-resources.js';
import {runnerFence, type DockerBackend,PluginRunnerClient} from './plugin-runner-client.js';

type Fence = () => void;
type ResourceKind = ManagedResource['kind'];

/** The controller owns durable intent, admission and resource allocation. An
 * executor owns the side effects; a remote executor must recheck the fence. */
export interface RuntimeExecutor {
  readonly managesResources: boolean;
  readonly desktopLoopback?: boolean;
  inspect(owner:string): Promise<string>;
  topology?():RunnerTopology;
  poolStatus?:LocalRunnerPool['status'];
  apply(record: Registration, env: Record<string,string>, resources: ManagedResource[], current: Fence): Promise<number>;
  stop(record: Registration, resources: ManagedResource[], current: Fence): Promise<void>;
  checkpoint(record: Registration, root:string, operationId:string, signal:AbortSignal): Promise<{volumes:number;directory:string|null}>;
  metrics(owner:string, kinds:ResourceKind[]): ReturnType<PluginDockerDriver['sample']>;
  logs(owner:string, tail:number): ReturnType<PluginDockerDriver['logs']>;
  volumeUsage(owner:string): ReturnType<PluginDockerDriver['volumeUsage']>;
  importOffline?: PluginRunnerClient['importOffline'];
  close():void|Promise<void>;
}

// Transport selection and its deployment flags stay outside the controller,
// which only sees the runtime executor contract after composition.
type Backend=DockerBackend|LocalRunnerPool;
export function runtimeBackend(env:NodeJS.ProcessEnv):Backend|undefined{
  const enabled=env.MCP_CONTROL_PLUGIN_DOCKER_ENABLED;
  if(enabled!==undefined&&enabled!=='0'&&enabled!=='1')throw Error('MCP_CONTROL_PLUGIN_DOCKER_ENABLED 须为 0 或 1');
  const flags=dockerFlags(env);
  if(flags.managed&&enabled!=='1')throw Error('托管资源需要启用 Docker');
  const runnerSocket=env.MCP_CONTROL_RUNNER_SOCKET||undefined;
  const pool=runnerPoolSpec(env);
  if(pool&&(enabled!=='1'||runnerSocket))throw Error('固定 Runner 池需启用 Docker 且不得同时配置单一 Runner socket');
  if(pool&&env.MCP_CONTROL_OFFLINE_BUNDLE_DIR)throw Error('固定 Runner 池不提供离线镜像导入，请在同一 Docker 主机预装镜像');
  const desktop=env.MCP_CONTROL_DOCKER_DESKTOP;
  if(desktop!==undefined&&desktop!=='0'&&desktop!=='1')throw Error('MCP_CONTROL_DOCKER_DESKTOP 须为 0 或 1');
  if(desktop==='1'&&(!runnerSocket&&!pool||enabled!=='1'))throw Error('MCP_CONTROL_DOCKER_DESKTOP 需要启用容器管理和独立 Runner');
  if(runnerSocket&&enabled!=='1')throw Error('独立 Runner 需要启用容器管理');
  if(enabled!=='1')return;
  const connect=(path:string)=>PluginRunnerClient.fromEnvironment(path,flags.managed,env);
  if(pool)return new LocalRunnerPool(pool,flags.managed,connect);
  return runnerSocket?connect(runnerSocket):localDocker(env,flags);
}

export async function prepareRuntimeBackend(backend:Backend|undefined,store:Pick<Store,'runnerTopology'|'runnerRegistryIdentity'>){
  if(backend instanceof LocalRunnerPool)await backend.prepare(store.runnerTopology(),store.runnerRegistryIdentity());
  else if(backend?.managesResources)await backend.daemon();
}

export function runtimeExecutor(backend:Backend | undefined, store:BackupRegistry,
  egress?:EgressPolicy, env:NodeJS.ProcessEnv=process.env): RuntimeExecutor | undefined {
  if (!backend) return;
  const common = {
    managesResources:backend.managesResources === true,
    inspect:(owner:string) => backend.daemon(owner),
    metrics:(owner:string,kinds:ResourceKind[]) => backend.sample(owner,kinds),
    logs:(owner:string,tail:number) => backend.logs(owner,tail),
    volumeUsage:(owner:string) => backend.volumeUsage(owner),
    close:() => backend.close(),
  };
  // Composition is the sole place that selects a transport. The RPC wire
  // deliberately carries no manifest, network policy or Docker arguments.
  if ('stopRecord' in backend) return {
    ...common,
    desktopLoopback:env.MCP_CONTROL_DOCKER_DESKTOP==='1',
    apply:(record,values,resources) => backend.apply(runnerFence(record),values,resources),
    async stop(record) {await backend.stopRecord(runnerFence(record));},
    checkpoint:(record,_root,operationId,signal) => backend.checkpoint(runnerFence(record),operationId,signal),
    ...(backend instanceof LocalRunnerPool?{
      topology:()=>backend.topology(),
      poolStatus:(owners:readonly string[])=>backend.status(owners),
    }:{importOffline:(slot:string,signal:AbortSignal)=>backend.importOffline(slot,signal)}),
  };
  return {
    ...common,
    async apply({owner,revision,registration:{manifest}},values,resources,current) {
      if (manifest.runtime.kind !== 'container') throw new Fault(409,'仅可托管容器插件');
      const network=resources.length ? await backend.ensureResources(owner,resources,current) : undefined;
      current();
      return backend.ensure(owner,revision,manifest.runtime,manifest.resources,values,current,current,
        network,manifest.permissions?.network==='private',egress?.get(manifest.id) ?? []);
    },
    async stop({owner,registration:{manifest}},resources,current) {
      await backend.stop(owner,current,manifest.permissions?.network==='private');
      if (resources.length) await backend.stopResources(owner,resources,current);
    },
    checkpoint:(record,root,operationId,signal) => pluginDataBackup('backup',store,
      record.registration.manifest.id,join(root,operationId),env,{operationId,signal}),
  };
}
