import {lstatSync} from 'node:fs';
import {dirname} from 'node:path';
import {Fault} from './model.js';
import {assertRunnerTopology,runnerProbeFingerprint,runnerSlot,type RunnerPoolSpec,type RunnerTopology} from './plugin-runtime-topology.js';
import type {PluginRunnerClient,RunnerFence} from './plugin-runner-client.js';
import type {ManagedResource} from './plugin-managed-resources.js';

type State='unknown'|'available'|'unavailable'|'wrong-daemon'|'wrong-topology';
type Member={client:PluginRunnerClient;state:State;checkedAt?:number;flight?:Promise<string>};
const unavailable=()=>new Fault(503,'指定 Runner 分区不可用，不会将运行归属转交其他分区');

// One host, one Docker daemon, one registry writer. The hash chooses the
// only eligible Unix endpoint; errors never trigger a speculative reroute.
export class LocalRunnerPool {
  readonly #nodes:Member[];
  #enrolled?:RunnerTopology;
  #expectedProbe?:string;
  constructor(readonly spec:RunnerPoolSpec,readonly managesResources:boolean,connect:(path:string)=>PluginRunnerClient){
    this.#nodes=spec.sockets.map(path=>({client:connect(path),state:'unknown'}));
  }

  async prepare(saved:RunnerTopology|undefined,registryIdentity:string){
    if(saved)assertRunnerTopology(saved,this.spec);
    this.#enrolled=saved;
    this.#expectedProbe=runnerProbeFingerprint(this.spec,registryIdentity);
    const results=await Promise.allSettled(this.#nodes.map((_,slot)=>this.#probe(slot)));
    // A restart can serve unaffected slots. First enrolment requires every
    // worker to prove it is using the very same daemon before binding owners.
    if(saved)return;
    const ids=new Set(results.flatMap(item=>item.status==='fulfilled'?[item.value]:[]));
    if(results.some(item=>item.status==='rejected')||ids.size!==1)throw new Fault(503,'首次启用 Runner 池须全部就绪并共享同一 Docker 守护进程');
    this.#enrolled={fingerprint:this.spec.fingerprint,members:this.#nodes.length,daemon:[...ids][0]};
  }

  topology():RunnerTopology {
    if(!this.#enrolled)throw unavailable();
    return this.#enrolled;
  }
  #socket(slot:number){
    const path=this.spec.sockets[slot];
    const dir=lstatSync(dirname(path)),socket=lstatSync(path);
    if(!dir.isDirectory()||dir.uid!==process.getuid?.()||(dir.mode&0o077)!==0||
       !socket.isSocket()||socket.uid!==dir.uid||(socket.mode&0o077)!==0)throw unavailable();
    return this.#nodes[slot].client;
  }
  #probe(slot:number) {
    const node=this.#nodes[slot];
    if(node.flight)return node.flight;
    node.flight=(async()=>{
      let failure:State='unavailable';
      try{
        const proof=await this.#socket(slot).poolProbe();
        if(!this.#expectedProbe||proof?.fingerprint!==this.#expectedProbe||proof.slot!==slot){
          failure='wrong-topology';
          throw unavailable();
        }
        const id=proof.daemon;
        if(typeof id!=='string'||!/^[A-Za-z0-9:_-]{1,128}$/.test(id))throw unavailable();
        if(this.#enrolled&&id!==this.#enrolled.daemon){
          failure='wrong-daemon';
          throw unavailable();
        }
        node.state='available';
        return id;
      }catch{
        node.state=failure;
        throw unavailable();
      }finally{node.checkedAt=Date.now();}
    })().finally(()=>{node.flight=undefined;});
    return node.flight;
  }
  daemon(owner?:string){
    this.topology();
    if(!owner)throw unavailable();
    return this.#probe(runnerSlot(owner,this.#nodes.length));
  }
  #member(owner:string){
    const count=this.topology().members,slot=runnerSlot(owner,count);
    if(this.#nodes[slot].state!=='available')throw unavailable();
    try{return this.#socket(slot);}
    catch{this.#nodes[slot].state='unavailable';throw unavailable();}
  }

  apply(fence:RunnerFence,env:Record<string,string>,resources:ManagedResource[]){
    return this.#member(fence.owner).apply(fence,env,resources);
  }
  stopRecord(fence:RunnerFence){return this.#member(fence.owner).stopRecord(fence);}
  sample(owner:string,kinds:ManagedResource['kind'][]){return this.#member(owner).sample(owner,kinds);}
  volumeUsage(owner:string){return this.#member(owner).volumeUsage(owner);}
  logs(owner:string,tail:number){return this.#member(owner).logs(owner,tail);}
  checkpoint(fence:RunnerFence,operationId:string,signal:AbortSignal){
    return this.#member(fence.owner).checkpoint(fence,operationId,signal);
  }

  async status(owners:readonly string[]){
    const counts=this.#nodes.map(()=>0);
    for(const owner of owners)counts[runnerSlot(owner,counts.length)]++;
    await Promise.allSettled(this.#nodes.map((node,slot)=>
      node.checkedAt!==undefined&&Date.now()-node.checkedAt<2_000?undefined:this.#probe(slot)));
    return {mode:'fixed-unix' as const,members:this.#nodes.map(({state,checkedAt},slot)=>({
      slot,state,registrations:counts[slot],checkedAt:checkedAt?new Date(checkedAt).toISOString():null,
    }))};
  }
  async close(){await Promise.all(this.#nodes.map(node=>node.client.close()));}
}
