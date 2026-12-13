import type {Store} from './db.js';
import type {PluginConfig} from './plugin-config.js';
import type {PluginResourcePool} from './plugin-resource-pool.js';
import type {RuntimeExecutor} from './plugin-runtime-executor.js';
import {Fault} from './model.js';

type RuntimeRecord=ReturnType<Store['getPluginRuntime']>;
type Outcome={state:'stopped'}|{state:'started';hostPort:number;configuration:ReturnType<PluginConfig['runtime']>};

// External side effects are confined to this boundary. The caller owns the
// durable intent, revision fence, scheduling, health and access decisions.
export class ContainerReconciler {
  constructor(private readonly store:Pick<Store,'notePluginContainer'>,
    private readonly config:Pick<PluginConfig,'managed'|'runtime'>,private readonly pool:Pick<PluginResourcePool,'allocate'>,
    private readonly executor?:Pick<RuntimeExecutor,'inspect'|'managesResources'|'stop'|'apply'>){}
  async reconcile(record:RuntimeRecord,current:()=>void,blocked:boolean):Promise<Outcome>{
    const {registration:{manifest,desiredState},owner,revision,containerDaemon}=record;
    if(manifest.runtime.kind!=='container'||!this.executor)throw new Fault(503,'未启用容器管理');
    const {executor}=this,id=manifest.id;
    const daemon=await executor.inspect(owner);current();
    if(containerDaemon&&containerDaemon!==daemon)throw new Fault(503,'当前 Docker 守护进程与登记记录不一致');
    const mark=(identity:string|null)=>{
      if(!this.store.notePluginContainer(id,owner,revision,identity))throw new Fault(409,'插件运行期望已变更');
    };
    if(desiredState==='disabled'||blocked){
      const resources=this.config.managed(id,daemon,false,false);
      await executor.stop(record,resources,current);
      current();if(containerDaemon)mark(null);
      return {state:'stopped'};
    }
    // Reserve resources before any external creation, then fence the daemon.
    // A later reconcile adopts only resources with the same owner and revision.
    this.pool.allocate(id,owner,revision);
    const resources=this.config.managed(id,daemon,executor.managesResources);
    current();
    const configuration=this.config.runtime(id);
    if(!containerDaemon)mark(daemon);
    const hostPort=await executor.apply(record,configuration.env,resources,current);
    current();
    return {state:'started',hostPort,configuration};
  }
}
