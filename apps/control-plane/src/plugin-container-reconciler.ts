import type {Store} from './db.js';
import type {PluginConfig} from './plugin-config.js';
import type {PluginResourcePool} from './plugin-resource-pool.js';
import type {PluginDockerDriver} from './plugin-docker.js';
import {Fault} from './model.js';

type RuntimeRecord=ReturnType<Store['getPluginRuntime']>;
type Outcome={state:'stopped'}|{state:'started';hostPort:number;configuration:ReturnType<PluginConfig['runtime']>};

// External side effects are confined to this boundary. The caller owns the
// durable intent, revision fence, scheduling, health and access decisions.
export class ContainerReconciler {
  constructor(private readonly store:Store,private readonly config:PluginConfig,private readonly pool:PluginResourcePool,private readonly docker?:PluginDockerDriver){}
  async reconcile(record:RuntimeRecord,current:()=>void,blocked:boolean):Promise<Outcome>{
    const {registration:{manifest,desiredState},owner,revision,containerDaemon}=record;
    if(manifest.runtime.kind!=='container'||!this.docker)throw new Fault(503,'未启用容器管理');
    const docker=this.docker,id=manifest.id;
    const daemon=await docker.daemon();current();
    if(containerDaemon&&containerDaemon!==daemon)throw new Fault(503,'当前 Docker 守护进程与登记记录不一致');
    const mark=(identity:string|null)=>{
      if(!this.store.notePluginContainer(id,owner,revision,identity))throw new Fault(409,'插件运行期望已变更');
    };
    if(desiredState==='disabled'||blocked){
      await docker.stop(owner,current,manifest.permissions?.network==='private');
      const resources=this.config.managed(id,daemon,false,false);
      if(resources.length)await docker.stopResources(owner,resources,current);
      current();if(containerDaemon)mark(null);
      return {state:'stopped'};
    }
    // Reserve resources before any external creation, then fence the daemon.
    // A later reconcile adopts only resources with the same owner and revision.
    this.pool.allocate(id,owner,revision);
    const resources=this.config.managed(id,daemon,docker.managesResources===true);
    if(resources.length&&!containerDaemon)mark(daemon);
    current();
    const configuration=this.config.runtime(id);
    const network=resources.length?await docker.ensureResources(owner,resources,current):undefined;
    current();
    const hostPort=await docker.ensure(owner,revision,manifest.runtime,manifest.resources,configuration.env,
      current,()=>{if(!containerDaemon)mark(daemon);},network,manifest.permissions?.network==='private');
    current();
    return {state:'started',hostPort,configuration};
  }
}
