import type {Store} from './db.js';
import type {PluginObservedState} from '@mcp-suite/control-contracts/plugin-manifest';
import type {ReadinessProof} from './plugin-upgrade-readiness.js';
import type {PluginTarget} from './plugin-runtime-target.js';
import {Fault} from './model.js';

export type RuntimeRecord = ReturnType<Store['getPluginRuntime']> & {hasManaged?:boolean};
export type Observation = {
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

export function same(a: {owner: string; revision: number}, b: RuntimeRecord) {
  return a.owner === b.owner && a.revision === b.revision;
}

export class RuntimeScheduler {
  readonly observations=new Map<string,Observation>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly pending=new Set<string>();
  private readonly maxJobs=8;
  private nextReconciliation=0;
  private lastSequence=0;
  private timer?:ReturnType<typeof setInterval>;
  private shutdown?:AbortController;

  constructor(private readonly store:Store,
    private readonly options:{reconciliationMs?:number;pollMs:number},
    private readonly needsStopCheck:(record:RuntimeRecord)=>boolean,
    private readonly reconcile:(id:string,record:RuntimeRecord,observation:Observation,signal:AbortSignal)=>Promise<void>){}

  start(controller:AbortController){
    this.shutdown=controller;
    this.tick();
    this.timer=setInterval(()=>this.tick(),Math.min(this.options.pollMs,1000));
    this.timer.unref();
  }

  async stop(){
    clearInterval(this.timer);
    await Promise.allSettled(this.jobs.values());
    this.shutdown=undefined;
    this.observations.clear();
    this.pending.clear();
    this.nextReconciliation=0;
    this.lastSequence=0;
  }

  job(id:string){return this.jobs.get(id);}
  get saturated(){return this.jobs.size>=this.maxJobs;}

  private tick() {
    try {
      const now=Date.now();
      if(now>=this.nextReconciliation){
        // Registration snapshot and event watermark must refer to the same read.
        const {records,seq}=this.store.pluginRuntimeSnapshot();
        const ids=new Set(records.map(record=>record.registration.manifest.id));
        for(const id of this.observations.keys())if(!ids.has(id))this.forget(id);
        for(const record of records)this.schedule(record.registration.manifest.id,false,record);
        this.lastSequence=seq;
        this.nextReconciliation=now+(this.options.reconciliationMs??30_000);
      }else{
        // One indexed tail read on idle ticks, irrespective of registry size.
        // A retention gap is repaired by an immediate full snapshot.
        const events=this.store.pluginEventsAfter(this.lastSequence);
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

  forget(id:string){this.observations.delete(id);this.pending.delete(id);}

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

  schedule(id: string, force = false, snapshot?:RuntimeRecord) {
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

}
