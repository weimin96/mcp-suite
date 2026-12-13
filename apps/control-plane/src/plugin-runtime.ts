import {isAbsolute} from 'node:path';
import {mkdirSync,lstatSync} from 'node:fs';
import {runtimeExecutor,type RuntimeExecutor} from './plugin-runtime-executor.js';
import {PluginRepository} from './plugins.js';
import {verifyPluginReadiness,type ReadinessProof} from './plugin-upgrade-readiness.js';
import {UpgradeOperation} from './plugin-upgrade-operation.js';
import {isLegacyPlugin} from './compat/legacy-products.js';
import {setTimeout as sleep} from 'node:timers/promises';
import type {
  PluginDesiredState, PluginManifest, PluginObservedState, PluginRegistration,
} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import type {PluginPrecondition} from './plugin-preconditions.js';
import {Fault} from './model.js';
import {PluginConfig,pluginMasterKey} from './plugin-config.js';
import type {PluginTrustPolicy} from './plugin-trust.js';
import {ContainerReconciler} from './plugin-container-reconciler.js';
import {PluginResourcePool,resourcePoolKinds} from './plugin-resource-pool.js';
import type {ResourceKind} from './plugin-resource-address.js';
import {PluginDockerDriver} from './plugin-docker.js';
import {readEgressPolicy,type EgressPolicy} from './plugin-egress.js';
import {PluginRunnerClient,type DockerBackend} from './plugin-runner-client.js';

export type PluginTarget = {mcpUrl?: string; appUrl?: string; upstreamToken?: string};
export type PluginRuntimeOptions = {
  masterKey?: Buffer;
  poolKinds?:readonly ResourceKind[];
  egressPolicy?:EgressPolicy;
  upgradeBackupDir?:string;
  backupEnv?:NodeJS.ProcessEnv;
  docker?: DockerBackend;
  executor?: RuntimeExecutor;
  pollMs?: number;
  reconciliationMs?: number;
  healthTimeoutMs?: number;
  readinessTimeoutMs?: number;
  readinessIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  recoveryPollMs?:number;
  healthProbe?: typeof probe;
  assertCanRun?: (id:string)=>void;
  trustPolicy?:PluginTrustPolicy;
};

export function pluginRuntimeOptions(env: NodeJS.ProcessEnv): PluginRuntimeOptions {
  const enabled = env.MCP_CONTROL_PLUGIN_DOCKER_ENABLED;
  if (enabled !== undefined && enabled !== '0' && enabled !== '1') {
    throw new Error('MCP_CONTROL_PLUGIN_DOCKER_ENABLED 须为 0 或 1');
  }
  const offline=env.MCP_CONTROL_PLUGIN_OFFLINE;
  if(offline!==undefined&&offline!=='0'&&offline!=='1')throw new Error('MCP_CONTROL_PLUGIN_OFFLINE 须为 0 或 1');
  const managed=env.MCP_CONTROL_MANAGED_RESOURCES;
  if(managed!==undefined&&managed!=='0'&&managed!=='1')throw new Error('MCP_CONTROL_MANAGED_RESOURCES 须为 0 或 1');
  if(managed==='1'&&enabled!=='1')throw new Error('托管资源需要启用 Docker');
  const upgradeBackupDir=env.MCP_CONTROL_UPGRADE_BACKUP_DIR||undefined;
  if(upgradeBackupDir&&!isAbsolute(upgradeBackupDir))throw Error('升级备份目录须为绝对路径');
  const runnerSocket=env.MCP_CONTROL_RUNNER_SOCKET||undefined;
  const desktop=env.MCP_CONTROL_DOCKER_DESKTOP;
  if(desktop!==undefined&&desktop!=='0'&&desktop!=='1')throw Error('MCP_CONTROL_DOCKER_DESKTOP 须为 0 或 1');
  if(desktop==='1'&&(!runnerSocket||enabled!=='1'))throw Error('MCP_CONTROL_DOCKER_DESKTOP 需要启用容器管理和独立 Runner');
  if(runnerSocket&&enabled!=='1')throw Error('独立 Runner 需要启用容器管理');
  return {
    upgradeBackupDir,backupEnv:env,egressPolicy:readEgressPolicy(env.MCP_CONTROL_PRIVATE_EGRESS),
    masterKey: pluginMasterKey(env),
    poolKinds: resourcePoolKinds(env.MCP_CONTROL_RESOURCE_POOL_KINDS),
    docker: enabled === '1'
      ? runnerSocket?new PluginRunnerClient(runnerSocket,managed==='1'):new PluginDockerDriver(env.MCP_CONTROL_PLUGIN_DOCKER_HOST ?? 'unix:///var/run/docker.sock',undefined,managed==='1'?{postgres:env.MCP_CONTROL_POSTGRES_IMAGE??'postgres:16-alpine',redis:env.MCP_CONTROL_REDIS_IMAGE??'redis:7-alpine'}:undefined,offline==='1')
      : undefined,
  };
}

type RuntimeRecord = ReturnType<Store['getPluginRuntime']> & {hasManaged?:boolean};
type Observation = {
  owner: string;
  revision: number;
  state: PluginObservedState;
  failures: number;
  due: number;
  exhausted?: boolean;
  checked?: number;
  error?: string;
  target?: PluginTarget;
  proof?:ReadinessProof;
  verifiedAt?:number;
  requiresProof?:boolean;
};

function same(a: {owner: string; revision: number}, b: RuntimeRecord) {
  return a.owner === b.owner && a.revision === b.revision;
}

function targets(manifest: PluginManifest, upstreamToken?: string, hostPort?: number, desktop=false) {
  const {runtime, capabilities} = manifest;
  const hasMcp = capabilities.includes('mcp');
  const hasApp = capabilities.includes('app');
  // The Runner only returns the inspected loopback port. No authority or
  // hostname is accepted from the plugin manifest or RPC response.
  if(runtime.kind==='container'&&(hostPort===undefined||!Number.isSafeInteger(hostPort)||hostPort<1||hostPort>65535))
    throw new Fault(503,'插件容器没有有效的随机回环端口');
  const host=desktop?'host.docker.internal':'127.0.0.1';
  const relative = (path: string) => 'http://' + host + ':' + hostPort + (path.startsWith('/') ? path : '/' + path);
  const mcpUrl = hasMcp ? runtime.kind === 'remote' ? runtime.url : relative(runtime.mcpPath ?? '/mcp') : undefined;
  const appUrl = hasApp ? runtime.kind === 'remote' ? runtime.appUrl : relative(runtime.appPath ?? '/') : undefined;
  if (!mcpUrl && !appUrl) throw new Fault(503, '插件未声明可用的服务地址');
  const healthUrl = runtime.kind === 'remote' ? runtime.healthUrl : runtime.healthPath && relative(runtime.healthPath);
  return {target: {mcpUrl, appUrl, upstreamToken}, healthUrl};
}

async function probe(url: string, target: PluginTarget, signal: AbortSignal) {
  const healthOrigin = new URL(url).origin;
  // An independently hosted Viewer is not an MCP credential recipient.
  const authenticatedOrigin = target.mcpUrl && new URL(target.mcpUrl).origin === healthOrigin;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET', redirect: 'manual', signal,
      headers: target.upstreamToken && authenticatedOrigin ? {authorization: 'Bearer ' + target.upstreamToken} : undefined,
    });
  } catch {
    throw new Fault(503, signal.aborted ? '插件健康检查超时或已取消' : '无法连接插件健康检查地址');
  }
  // Health is status-only. Never consume or store an upstream response body.
  void response.body?.cancel().catch(() => {});
  if (!response.ok) throw new Fault(503, '插件健康检查返回 HTTP ' + response.status);
}

export class PluginRuntimeController {
  readonly config: PluginConfig;
  readonly pool:PluginResourcePool;
  private readonly container:ContainerReconciler;
  private readonly executor?:RuntimeExecutor;
  private readonly observations = new Map<string, Observation>();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly checkpoints=new Set<Promise<unknown>>();
  private applicationOrigin?:(id:string)=>string;
  private readonly maxJobs=8;
  private readonly pending = new Set<string>();
  private nextReconciliation = 0;
  private lastSequence = 0;
  private readonly pollMs: number;
  private readonly healthTimeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private timer?: ReturnType<typeof setInterval>;
  private shutdown?: AbortController;
  private release?: () => void;

  constructor(private readonly store: Store, private readonly options: PluginRuntimeOptions = {}) {
    this.config = new PluginConfig(store, options.masterKey);
    this.pool=new PluginResourcePool(store,this.config,options.poolKinds??[]);
    this.executor=options.executor??runtimeExecutor(options.docker,store,options.egressPolicy,options.backupEnv);
    this.container=new ContainerReconciler(store,this.config,this.pool,this.executor);
    this.pollMs = options.pollMs ?? 5000;
    this.healthTimeoutMs = options.healthTimeoutMs ?? 2000;
    this.retryDelaysMs = options.retryDelaysMs ?? [1000, 3000, 10_000];
  }

  bindApplicationOrigin(resolve:(id:string)=>string){this.applicationOrigin=resolve;}
  assertManualRegistration(manifest:PluginManifest){this.options.trustPolicy?.assertManualRegistration(manifest);}
  private assertRunnable(id:string,manifest?:PluginManifest){
    this.options.assertCanRun?.(id);
    this.options.trustPolicy?.assertRunnable(id,manifest);
    if(this.options.egressPolicy?.has(id)&&(manifest??this.store.getPlugin(id).manifest).permissions?.network!=='private')throw new Fault(403,'出口白名单要求插件使用 private 网络模式');
  }

  start() {
    if (this.shutdown) return;
    this.release = this.store.acquirePluginRuntime();
    try{this.store.interruptPluginUpgrades();}catch(error){this.release();this.release=undefined;throw error;}
    this.shutdown = new AbortController();
    this.tick();
    this.timer = setInterval(() => this.tick(), Math.min(this.pollMs, 1000));
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    if (!this.shutdown || this.shutdown.signal.aborted) return;
    this.shutdown.abort();
    try {
      await Promise.allSettled([...this.jobs.values(),...this.checkpoints]);
      this.executor?.close();
    } finally {
      this.release?.();
      this.release = undefined;
      this.shutdown = undefined;
      this.observations.clear();
      this.pending.clear();
      this.nextReconciliation=0;
      this.lastSequence=0;
    }
  }

  private tick() {
    try {
      const now=Date.now();
      if(now>=this.nextReconciliation){
        // Registration snapshot and event watermark must refer to the same read.
        const {records,seq}=this.store.pluginAccessRead(db=>({
          records:new PluginRepository(db).runtimes(),
          seq:Number(db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM mcp_plugin_events').get()?.seq),
        }));
        const ids=new Set(records.map(record=>record.registration.manifest.id));
        for(const id of this.observations.keys())if(!ids.has(id))this.forget(id);
        for(const record of records)this.schedule(record.registration.manifest.id,false,record);
        this.lastSequence=seq;
        this.nextReconciliation=now+(this.options.reconciliationMs??30_000);
      }else{
        // One indexed tail read on idle ticks, irrespective of registry size.
        // A retention gap is repaired by an immediate full snapshot.
        const events=this.store.pluginAccessRead(db=>db.prepare(
          'SELECT seq,plugin_id,event FROM mcp_plugin_events WHERE seq>? ORDER BY seq LIMIT 1024'
        ).all(this.lastSequence));
        if(events.length&&Number(events[0].seq)>this.lastSequence+1){this.nextReconciliation=0;return;}
        for(const row of events){
          if(row.event==='release_imported'){
            const observed=this.observations.get(String(row.plugin_id));
            if(observed&&observed.requiresProof===false){observed.requiresProof=undefined;observed.due=0;}
          }
          if(row.event==='unregistered'||row.event==='registered'||row.event==='intent_changed'||row.event==='release_imported')
            this.pending.add(String(row.plugin_id));
          this.lastSequence=Number(row.seq);
        }
        for(const [id,observed] of this.observations)if(observed.due<=now&&!this.jobs.has(id))this.pending.add(id);
      }
      this.drain();
    } catch {
      // A failed read cannot grant traffic. Retry from a complete snapshot.
      this.nextReconciliation=0;
    }
  }

  private forget(id:string){this.observations.delete(id);this.pending.delete(id);}
  reconcileIntent(id:string){this.schedule(id,true);}

  private drain(){
    for(const id of this.pending){
      if(this.jobs.size>=this.maxJobs||this.shutdown?.signal.aborted)return;
      if(this.jobs.has(id))continue;
      this.pending.delete(id);
      try{this.schedule(id);}
      catch(error){
        if(error instanceof Fault&&error.status===404)this.forget(id);
        else {this.nextReconciliation=0;return;}
      }
    }
  }

  refreshLicense(){
    for(const record of this.store.listPluginRuntimes())if(record.registration.desiredState==='enabled')
      this.schedule(record.registration.manifest.id,true,record);
  }

  get managesResources(){return this.executor?.managesResources===true;}

  private needsStopCheck(record: RuntimeRecord) {
    return record.registration.manifest.runtime.kind === 'container' &&
      (Boolean(record.containerDaemon) || Boolean(this.executor)||(record.hasManaged??this.config.hasManaged(record.owner)));
  }

  private schedule(id: string, force = false, snapshot?:RuntimeRecord) {
    if (!this.shutdown || this.shutdown.signal.aborted) return;
    const record = snapshot??this.store.getPluginRuntime(id);
    const previous = this.observations.get(id);
    let observation = previous && same(previous, record) ? previous : undefined;
    if (!observation) {
      observation = {
        owner: record.owner,
        revision: record.revision,
        state: record.registration.desiredState === 'enabled' ? 'starting' : this.needsStopCheck(record) ? 'stopping' : 'stopped',
        failures: 0,
        due: 0,
      };
      this.observations.set(id, observation);
      if(observation.state==='stopped')this.store.notePluginObservation(id,record.owner,record.revision,'stopped',0);
    }
    if (force) {
      observation.failures = 0;
      observation.exhausted = false;
      observation.due = 0;
    }
    if (record.registration.desiredState === 'disabled' &&
        (!this.needsStopCheck(record) || observation.state === 'stopped')) {
      observation.due=Infinity;this.pending.delete(id);return;
    }
    if (observation.due>Date.now())return;
    if (this.jobs.has(id)||this.jobs.size>=this.maxJobs){this.pending.add(id);return;}
    this.pending.delete(id);
    const signal = this.shutdown.signal;
    const job = this.reconcile(id, record, observation, signal).finally(() => {
      this.jobs.delete(id);
      if (signal.aborted) return;
      if(this.observations.get(id)!==observation)this.pending.add(id);
      this.drain();
    });
    this.jobs.set(id, job);
  }

  private async reconcile(id: string, record: RuntimeRecord, observed: Observation, signal: AbortSignal) {
    const current = () => {
      if (signal.aborted || !same(record, this.store.getPluginRuntime(id))) throw new Fault(409, '插件运行期望已变更');
    };
    const {registration: {manifest, desiredState}, owner, revision} = record;
    const docker = this.executor;
    try {
      let hostPort: number | undefined;
      if (manifest.runtime.kind === 'container') {
        if (desiredState === 'enabled' && !manifest.runtime.port) throw new Fault(503, '容器运行时须声明 runtime.port');
        if (!docker) throw new Fault(503, '未启用容器管理（MCP_CONTROL_PLUGIN_DOCKER_ENABLED）');
      }
      let blocked:unknown;
      if(desiredState==='enabled')try{this.assertRunnable(id,manifest);}catch(error){blocked=error;}
      if(blocked&&manifest.runtime.kind==='remote')throw blocked;
      // Persist intent before any external side effect. The revision fence
      // prevents a late completion from replacing a newer observation.
      if(observed.state!=='ready'){
        const phase=desiredState==='disabled'||blocked?'stopping':'starting';
        if(!this.store.notePluginObservation(id,owner,revision,phase,observed.failures))throw new Fault(409,'插件运行期望已变更');
      }
      let configuration:ReturnType<PluginConfig['runtime']>|undefined;
      if(manifest.runtime.kind==='container'&&docker){
        const outcome=await this.container.reconcile(record,current,Boolean(blocked));
        if(outcome.state==='stopped'){
          if(blocked)throw blocked;
          if(!this.store.notePluginObservation(id,owner,revision,'stopped',0))throw new Fault(409,'插件运行期望已变更');
          Object.assign(observed,{state:'stopped',due:Infinity,checked:Date.now(),error:undefined});
          return;
        }
        hostPort=outcome.hostPort;configuration=outcome.configuration;
      }
      if(manifest.runtime.kind==='remote'&&desiredState==='enabled')configuration=this.config.runtime(id);
      const {target, healthUrl} = targets(manifest, configuration?.upstreamToken, hostPort, docker?.desktopLoopback);
      // A user-bound legacy adapter can only be tested using a user's key.
      // All native plugins, signed versions and explicit readiness contracts
      // must pass the protocol gate, including manually activated versions.
      observed.requiresProof??=!isLegacyPlugin(id)||Boolean(manifest.readiness)||this.store.pluginAccessRead(db=>Boolean(
        db.prepare('SELECT 1 FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,manifest.version)));
      const fallback=observed.requiresProof?undefined:target.mcpUrl??target.appUrl;
      const endpoint=healthUrl??fallback;
      if(endpoint){
        const healthTarget=manifest.runtime.kind==='container'&&manifest.runtime.identity==='scoped-v2'
          ? {...target,upstreamToken:undefined}:target;
        await (this.options.healthProbe ?? probe)(endpoint,healthTarget,AbortSignal.any([signal,AbortSignal.timeout(this.healthTimeoutMs)]));
      }
      current();
      if(observed.requiresProof&&(!observed.proof||!healthUrl||target.mcpUrl!==observed.target?.mcpUrl||
        target.appUrl!==observed.target?.appUrl||Date.now()-(observed.verifiedAt??0)>=(this.options.readinessIntervalMs??60_000))){
        if(!this.store.notePluginObservation(id,owner,revision,'checking',observed.failures))throw new Fault(409,'插件运行期望已变更');
        UpgradeOperation.verifying(this.store,id,owner,revision);
        const verified=await this.verify(manifest,target,record,signal,current);
        if(healthUrl)verified.summary.checks.unshift('health');
        observed.proof=verified;observed.verifiedAt=Date.now();
      }
      current();
      this.assertRunnable(id,manifest);
      if(!this.store.notePluginObservation(id,owner,revision,'ready',0))throw new Fault(409,'插件运行期望已变更');
      Object.assign(observed, {
        state: 'ready', target, checked: Date.now(), failures: 0, exhausted:false, due: Date.now() + this.pollMs, error: undefined,
      });
    } catch (error) {
      if (signal.aborted || this.observations.get(id) !== observed) return;
      const delay = this.retryDelaysMs[observed.failures++];
      // A bounded immediate retry budget is not a permanent suspension.
      // Continue slow recovery probes; synchronous upgrade waits still fail fast.
      const slow=Math.max(this.pollMs,this.options.recoveryPollMs??30_000);
      const retry=delay??Math.round(slow*(1+Math.random()*0.2));
      const message=error instanceof Fault && (error.status===503||error.status===403) ? error.message : '无法核对插件运行状态';
      Object.assign(observed, {
        state: 'error', target: undefined,proof:undefined,verifiedAt:undefined,checked: Date.now(),
        due: Date.now() + retry, exhausted:delay===undefined,
        error: message,
      });
      // Keep routing closed even if persistence itself is unavailable.
      try{this.store.notePluginObservation(id,owner,revision,'error',observed.failures,message);}catch{observed.error='无法保存插件运行状态';}
    }
  }

  private view(record: RuntimeRecord): PluginRegistration {
    const {registration} = record;
    if (!this.shutdown || this.shutdown.signal.aborted) return registration;
    const observed = this.observations.get(registration.manifest.id);
    if (!observed || !same(observed, record)) {
      return {...registration, observedState: registration.desiredState === 'enabled' ? 'starting'
        : this.needsStopCheck(record) ? 'stopping' : 'stopped'};
    }
    const stale = observed.state === 'ready' && !this.isFresh(observed);
    return {
      ...registration,
      observedState: stale ? 'error' : observed.state,
      ...(observed.checked !== undefined && {checkedAt: new Date(observed.checked).toISOString()}),
      ...(stale ? {lastError: '插件健康检查结果已过期'} : observed.error && {lastError: observed.error}),
    };
  }

  private verify(manifest:PluginManifest,target:PluginTarget,record:RuntimeRecord,signal:AbortSignal,current:()=>void){
    const scope={owner:record.owner,revision:record.revision,appOrigin:this.applicationOrigin?.(manifest.id)};
    return verifyPluginReadiness(manifest,target,scope,
      AbortSignal.any([signal,AbortSignal.timeout(this.options.readinessTimeoutMs??15_000)]),current);
  }

  /** Live, generation-bound protocol evidence. A stored status, completed
   * operation or old health check never authorizes a candidate or rollback. */
  hasReadiness(record:RuntimeRecord){
    const observed=this.observations.get(record.registration.manifest.id);
    return Boolean(this.shutdown&&!this.shutdown.signal.aborted&&observed?.proof&&same(observed,record)&&
      record.registration.desiredState==='enabled'&&observed.state==='ready'&&this.isFresh(observed));
  }

  readiness(id:string){
    const record=this.store.getPluginRuntime(id),observed=this.observations.get(id);
    if(!observed?.proof||!this.hasReadiness(record))throw new Fault(503,'插件缺少当前运行代际的就绪验证');
    this.assertRunnable(id,record.registration.manifest);
    return observed.proof;
  }

  async shadow(id:string,manifest:PluginManifest){
    const record=this.store.getPluginRuntime(id),runtime=record.registration.manifest.runtime;
    if(!this.shutdown||runtime.kind!=='remote'||manifest.runtime.kind!=='remote'||manifest.id!==id||
      new URL(runtime.url).origin!==new URL(manifest.runtime.url).origin)throw new Fault(409,'不支持该影子目标');
    const {upstreamToken}=this.resolveCurrent(id,record);
    const {target,healthUrl}=targets(manifest,upstreamToken);
    const current=()=>{this.resolveCurrent(id,record);};
    const signal=this.shutdown.signal;
    if(healthUrl){
      if(new URL(healthUrl).origin!==new URL(runtime.url).origin)throw new Fault(409,'影子验证拒绝跨来源健康探测');
      await (this.options.healthProbe??probe)(healthUrl,target,AbortSignal.any([signal,AbortSignal.timeout(this.healthTimeoutMs)]));
    }
    if(target.appUrl&&new URL(target.appUrl).origin!==new URL(runtime.appUrl??runtime.url).origin)
      throw new Fault(409,'影子验证拒绝跨来源应用探测');
    const result=await this.verify(manifest,target,record,signal,current);
    if(healthUrl)result.summary.checks.unshift('health');
    current();
    return result;
  }

  private isFresh(observed: Observation) {
    return observed.checked !== undefined && Date.now() - observed.checked <= this.pollMs * 2 + this.healthTimeoutMs;
  }

  private async monitorDocker<T>(id:string,operation:(docker:RuntimeExecutor,record:RuntimeRecord,kinds:('postgres'|'redis')[])=>Promise<T>){
    const record=this.store.getPluginRuntime(id);
    if(record.registration.manifest.runtime.kind!=='container'||!this.executor)throw new Fault(409,'该插件不由本平台管理 Docker 容器');
    const docker=this.executor,daemon=await docker.inspect();
    if(record.containerDaemon&&record.containerDaemon!==daemon)throw new Fault(503,'当前 Docker 守护进程与登记记录不一致');
    const kinds=this.config.managed(id,daemon,false,false).map(r=>r.kind);
    const result=await operation(docker,record,kinds);
    if(!same(record,this.store.getPluginRuntime(id)))throw new Fault(409,'插件运行状态已变更，请刷新');
    return result;
  }
  async rotateResource(id:string,kind:'postgres'|'redis',expected?:PluginPrecondition){
    this.store.assertNoPluginUpgrade(id);
    if(!this.managesResources)throw new Fault(409,'未启用托管资源');
    const record=this.store.getPluginRuntime(id);
    if(record.registration.desiredState!=='disabled'||record.containerDaemon||this.get(id).observedState!=='stopped')throw new Fault(409,'请先停用插件并确认资源停止');
    const metrics=await this.metrics(id);
    if(metrics.containers.some(item=>item.state==='running'))throw new Fault(409,'插件或资源仍在运行');
    return this.config.rotateManaged(id,kind,record.owner,record.revision,expected);
  }
  metrics(id:string){return this.monitorDocker(id,(docker,record,kinds)=>docker.metrics(record.owner,kinds));}
  volumeUsage(id:string){return this.monitorDocker(id,(docker,record)=>docker.volumeUsage(record.owner));}
  async logs(id:string,tail:number){
    const result=await this.monitorDocker(id,(docker,record)=>docker.logs(record.owner,tail));
    return {...result,text:this.config.redactLog(id,result.text)};
  }

  list(window?:{limit:number;offset:number}) {
    return this.store.listPluginRuntimes(window).map(record => this.view(record));
  }

  get(id: string) {
    return this.view(this.store.getPluginRuntime(id));
  }

  async resolve(id: string): Promise<PluginTarget> {
    return this.resolveCurrent(id);
  }

  resolveCurrent(id:string,expected?:{owner:string;revision:number}):PluginTarget {
    if(this.store.pluginUpgrade(id)?.status==='running')throw new Fault(503,'插件正在升级');
    const record = this.store.getPluginRuntime(id);
    if(expected&&!same(expected,record))throw new Fault(503,'插件运行状态已变更');
    this.assertRunnable(id,record.registration.manifest);
    const observed = this.observations.get(id);
    if (!this.shutdown || this.shutdown.signal.aborted || record.registration.desiredState !== 'enabled' ||
        !observed || !same(observed, record) || observed.state !== 'ready' || !this.isFresh(observed) || !observed.target) {
      throw new Fault(503, '插件未就绪');
    }
    return {...observed.target};
  }

  setDesiredState(id: string, state: PluginDesiredState,operationId?:string,expected?:PluginPrecondition) {
    if(operationId===undefined)this.store.assertNoPluginUpgrade(id);
    if(state==='enabled')this.assertRunnable(id);
    if(operationId===undefined)this.store.setPluginDesiredState(id,state,expected);
    else this.store.pluginAccessWrite(db=>{
      const repo=new PluginRepository(db),record=repo.runtime(id);
      const active=new UpgradeOperation(id,record.owner,operationId).ensure(db);
      if(state==='enabled'?(active.phase!=='starting'&&active.phase!=='rolling_back'):
        (active.phase!=='stopping'&&active.phase!=='rolling_back'))throw new Fault(409,'升级操作阶段不允许切换运行意图');
      repo.setDesiredState(id,state);
    });
    this.schedule(id, true);
    return this.get(id);
  }

  updateConfig(id: string, body: unknown,expected?:PluginPrecondition) {
    this.store.assertNoPluginUpgrade(id);
    const result = this.config.update(id, body,expected);
    this.schedule(id);
    return result;
  }

  async recover(id: string) {
    this.schedule(id, true);
    const record = this.store.getPluginRuntime(id);
    const deadline=Date.now()+60_000;
    while(same(record,this.store.getPluginRuntime(id))){
      const job=this.jobs.get(id);
      if(job){await job;continue;}
      if(this.jobs.size<this.maxJobs||Date.now()>=deadline||!this.shutdown||this.shutdown.signal.aborted)break;
      await sleep(25);this.schedule(id);
    }
    return this.get(id);
  }

  async waitForState(id:string,wanted:'ready'|'stopped',timeoutMs=60_000){
    if(!this.shutdown||this.shutdown.signal.aborted)throw new Fault(503,'插件运行控制器未启动');
    const record=this.store.getPluginRuntime(id),signal=this.shutdown.signal,deadline=Date.now()+timeoutMs;
    // Observe the existing retry schedule; do not reset the failure budget.
    this.schedule(id);
    while(true){
      if(signal.aborted||!same(record,this.store.getPluginRuntime(id)))throw new Fault(409,'插件运行期望已变更');
      const result=this.get(id);
      if(result.observedState===wanted)return result;
      const observation=this.observations.get(id);
      if(Date.now()>=deadline||observation?.exhausted)throw new Fault(503,result.lastError??'插件未达到期望状态');
      try{await sleep(100,undefined,{signal});}catch{throw new Fault(409,'插件运行控制器已停止');}
      this.schedule(id);
    }
  }

  get offlineImportConfigured(){return Boolean(this.executor?.importOffline);}
  async importOfflineBundle(slot:string,signal:AbortSignal){
    if(!this.executor?.importOffline)throw new Fault(503,'离线插件导入需要独立 Runner');
    return this.executor.importOffline(slot,signal);
  }

  get upgradeCheckpointConfigured(){return Boolean(this.options.upgradeBackupDir&&this.executor);}

  async checkpointUpgrade(id:string,operationId:string){
    const root=this.options.upgradeBackupDir;
    if(!root||this.store.getPlugin(id).manifest.runtime.kind!=='container')return null;
    if(!this.shutdown||this.shutdown.signal.aborted||!this.release)throw new Fault(503,'运行控制器未启动');
    if(!/^[a-f0-9-]{36}$/.test(operationId))throw new Fault(400,'升级操作 ID 无效');
    mkdirSync(root,{recursive:true,mode:0o700});
    const stat=lstatSync(root);
    if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw new Fault(503,'升级备份目录必须是仅所有者可访问的目录');
    if(!this.executor)throw new Fault(503,'未配置插件执行器');
    const task=this.executor.checkpoint(this.store.getPluginRuntime(id),root,operationId,this.shutdown.signal);
    this.checkpoints.add(task);
    try{return await task;}catch{throw new Fault(503,'升级前冷备份失败，未切换插件版本');}
    finally{this.checkpoints.delete(task);}
  }

  async restart(id: string,expected?:PluginPrecondition) {
    this.store.assertNoPluginUpgrade(id);
    this.assertRunnable(id);
    if (!this.shutdown || this.shutdown.signal.aborted) throw new Fault(503, '插件运行控制器未启动');
    this.store.restartPlugin(id,expected);
    this.schedule(id,true);
    return this.waitForState(id,'ready',45_000);
  }

  unregister(id: string,expected?:PluginPrecondition) {
    this.store.assertNoPluginUpgrade(id);
    const record = this.store.getPluginRuntime(id);
    if (record.registration.desiredState === 'disabled' &&
        this.needsStopCheck(record) && this.view(record).observedState !== 'stopped') {
      throw new Fault(409, '请等待插件容器确认停止');
    }
    this.store.unregisterPlugin(id, record.owner, record.revision,expected);
    this.forget(id);
  }
}
