import {lstatSync,realpathSync} from 'node:fs';
import {Worker} from 'node:worker_threads';
import {ensurePrivateDatabase} from './db.js';
import type {TraceEntry} from './plugin-gateway-trace.js';
import {TraceQueue} from '@mcp-suite/control-contracts/plugin-otlp';

type Row={at:number;entry:TraceEntry};
type SavedRow={at:number;payload:string|null};
type Failure='file_unavailable'|'worker_failed'|'worker_timeout'|'worker_exited';

export class TraceJournal {
  private worker?:Worker;
  private pending?:(ok:boolean)=>void;
  private sweepingFailed=false;
  private sweepFailures=0;
  private closing=false;
  private failure?:Failure;
  private readonly queue=new TraceQueue<Row>(batch=>this.write(batch));
  constructor(private readonly controlDatabase:string){}

  async start(limit:number,ttlMs:number):Promise<SavedRow[]>{
    try{
      const filename=realpathSync(this.controlDatabase)+'.gateway-traces.sqlite';
      ensurePrivateDatabase(filename);
      if(lstatSync(filename).nlink!==1)throw Error('unsafe trace store');
      const source=new URL(import.meta.url).pathname.endsWith('.ts');
      const worker=this.worker=new Worker(new URL(source?'./plugin-trace-worker.ts':'./plugin-trace-worker.js',import.meta.url),{
        workerData:{filename,limit,ttlMs},env:{},execArgv:source?['--experimental-strip-types']:[],
      });
      return await new Promise<SavedRow[]>(resolve=>{
        const stop=(reason:Failure)=>{this.fail(reason);clearTimeout(timer);resolve([]);};
        const timer=setTimeout(()=>stop('worker_timeout'),2000);
        worker.on('error',()=>stop('worker_failed'));
        worker.on('exit',()=>stop('worker_exited'));
        worker.on('message',message=>{
          if(this.worker!==worker)return;
          if(message.type==='ready'){
            clearTimeout(timer);
            resolve(message.rows);
          }else if(message.type==='saved')this.pending?.(message.ok);
          else if(message.type==='sweep'){
            this.sweepingFailed=!message.ok;
            if(!message.ok)this.sweepFailures++;
          }
        });
      });
    }catch{this.fail('file_unavailable');return [];}
  }

  private fail(reason:Failure){
    const worker=this.worker;
    this.worker=undefined;
    this.pending?.(false);
    if(!this.closing){
      this.failure??=reason;
      if(worker)void worker.terminate().catch(()=>{});
    }
  }

  private async write(rows:Row[]):Promise<number>{
    const worker=this.worker;
    if(!worker)return 0;
    return new Promise(resolve=>{
      const timeout=setTimeout(()=>this.fail('worker_timeout'),1500);
      this.pending=ok=>{clearTimeout(timeout);this.pending=undefined;resolve(ok?rows.length:0);};
      try{worker.postMessage(rows);}catch{this.fail('worker_failed');}
    });
  }

  append(row:Row){this.queue.push(row);}
  status(){
    const counters=this.queue.status();
    return {...counters,mode:this.worker?'sqlite':'unavailable',reason:this.failure,sweepFailures:this.sweepFailures,
      degraded:!this.worker||this.sweepingFailed||counters.degraded};
  }
  async close(){
    await this.queue.close();
    const worker=this.worker;
    if(!worker)return;
    this.closing=true;
    await new Promise<void>(resolve=>{
      const timeout=setTimeout(()=>{void worker.terminate().catch(()=>{});resolve();},500);
      worker.once('exit',()=>{clearTimeout(timeout);resolve();});
      try{worker.postMessage(null);}catch{clearTimeout(timeout);void worker.terminate().catch(()=>{});resolve();}
    });
  }
}
