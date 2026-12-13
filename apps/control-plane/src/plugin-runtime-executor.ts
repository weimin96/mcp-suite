import {join} from 'node:path';
import type {PluginRuntimeRecord as Registration} from './plugins.js';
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
  inspect(): Promise<string>;
  apply(record: Registration, env: Record<string,string>, resources: ManagedResource[], current: Fence): Promise<number>;
  stop(record: Registration, resources: ManagedResource[], current: Fence): Promise<void>;
  checkpoint(record: Registration, root:string, operationId:string, signal:AbortSignal): Promise<{volumes:number;directory:string|null}>;
  metrics(owner:string, kinds:ResourceKind[]): ReturnType<PluginDockerDriver['sample']>;
  logs(owner:string, tail:number): ReturnType<PluginDockerDriver['logs']>;
  volumeUsage(owner:string): ReturnType<PluginDockerDriver['volumeUsage']>;
  importOffline?: PluginRunnerClient['importOffline'];
  close(): void;
}

// Transport selection and its deployment flags stay outside the controller,
// which only sees the runtime executor contract after composition.
export function runtimeBackend(env:NodeJS.ProcessEnv):DockerBackend|undefined{
  const enabled=env.MCP_CONTROL_PLUGIN_DOCKER_ENABLED;
  if(enabled!==undefined&&enabled!=='0'&&enabled!=='1')throw Error('MCP_CONTROL_PLUGIN_DOCKER_ENABLED 须为 0 或 1');
  const flags=dockerFlags(env);
  if(flags.managed&&enabled!=='1')throw Error('托管资源需要启用 Docker');
  const runnerSocket=env.MCP_CONTROL_RUNNER_SOCKET||undefined;
  const desktop=env.MCP_CONTROL_DOCKER_DESKTOP;
  if(desktop!==undefined&&desktop!=='0'&&desktop!=='1')throw Error('MCP_CONTROL_DOCKER_DESKTOP 须为 0 或 1');
  if(desktop==='1'&&(!runnerSocket||enabled!=='1'))throw Error('MCP_CONTROL_DOCKER_DESKTOP 需要启用容器管理和独立 Runner');
  if(runnerSocket&&enabled!=='1')throw Error('独立 Runner 需要启用容器管理');
  if(enabled!=='1')return;
  return runnerSocket?new PluginRunnerClient(runnerSocket,flags.managed):localDocker(env,flags);
}

export function runtimeExecutor(backend:DockerBackend | undefined, store:BackupRegistry,
  egress?:EgressPolicy, env:NodeJS.ProcessEnv=process.env): RuntimeExecutor | undefined {
  if (!backend) return;
  const common = {
    managesResources:backend.managesResources === true,
    inspect:() => backend.daemon(),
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
    importOffline:(slot,signal) => backend.importOffline(slot,signal),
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
