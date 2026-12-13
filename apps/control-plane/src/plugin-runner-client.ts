import {BoundaryTraces} from '@mcp-suite/control-contracts/plugin-otlp';
import {request} from 'node:http';
import {isAbsolute} from 'node:path';
import {Fault} from './model.js';
import type {PluginDockerDriver} from './plugin-docker.js';
import type {ManagedResource} from './plugin-managed-resources.js';
import type {Store} from './db.js';
type RuntimeRecord=ReturnType<Store['getPluginRuntime']>;
export type RunnerFence={id:string;owner:string;revision:number};
export const runnerFence=(r:RuntimeRecord):RunnerFence=>({id:r.registration.manifest.id,owner:r.owner,revision:r.revision});
export type DockerBackend=PluginDockerDriver|PluginRunnerClient;
export class PluginRunnerClient {
  static fromEnvironment(socket:string,managed:boolean,env:NodeJS.ProcessEnv){
    return new PluginRunnerClient(socket,managed,env.MCP_CONTROL_TRACE_OTLP);
  }
  private readonly telemetry:BoundaryTraces;
  constructor(readonly socket:string,readonly managesResources:boolean,endpoint?:string){
    this.telemetry=new BoundaryTraces(endpoint,'client');
    if(!isAbsolute(socket)||Buffer.byteLength(socket)>100||/[\x00-\x1f]/.test(socket))throw Error('Runner socket 须为有效的绝对路径');
  }
  close(){return this.telemetry.close();}
  traceStatus(){return this.telemetry.status();}
  private async invoke<T>(method:string,args:unknown,timeout=120_000,signal?:AbortSignal):Promise<T>{
    const span=this.telemetry.start(method);
    try{
      const result=await this.rpc<T>(method,args,timeout,signal,span?.traceparent);
      span?.finish();
      return result;
    }catch(error){span?.finish(true);throw error;}
  }
  private rpc<T>(method:string,args:unknown,timeout:number,signal?:AbortSignal,traceparent?:string):Promise<T>{
    return new Promise((resolve,reject)=>{
      const payload=JSON.stringify({method,args});
      if(Buffer.byteLength(payload)>256*1024)return reject(new Fault(413,'Runner 请求超过限制'));
      const req=request({socketPath:this.socket,path:'/v1/operation',method:'POST',headers:{...(traceparent&&{traceparent}),'content-type':'application/json','content-length':Buffer.byteLength(payload)},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)},res=>{
        let size=0;const chunks:Buffer[]=[];
        res.on('data',chunk=>{size+=chunk.length;if(size>256*1024){req.destroy();reject(new Fault(503,'Runner 响应超过限制'));}else chunks.push(chunk);});
        res.on('error',()=>reject(new Fault(503,'Runner 响应中断')));
        res.on('end',()=>{
          try{
            const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if(res.statusCode!==200||body.ok!==true)throw new Fault([400,403,404,409,413,429,503].includes(res.statusCode??0)?res.statusCode!:503,typeof body.error==='string'?body.error.slice(0,256):'Runner 执行失败');
            resolve(body.result as T);
          }catch(e){reject(e instanceof Fault?e:new Fault(503,'Runner 响应无效'));}
        });
      });
      req.on('error',()=>reject(new Fault(503,'Runner 不可用或操作已取消')));
      req.end(payload);
    });
  }
  importOffline(slot:string,signal:AbortSignal){return this.invoke<{imageId:string;daemonImageId:string;alreadyPresent:boolean}>('importOffline',{slot},25*60_000,signal);}
  daemon(){return this.invoke<string>('daemon',{},5000);}
  poolProbe(){return this.invoke<{daemon:string;fingerprint:string;slot:number}>('daemon',{poolProbe:true},5000);}
  apply(fence:RunnerFence,env:Record<string,string>,resources:ManagedResource[]){return this.invoke<number>('apply',{fence,env,resources});}
  stopRecord(fence:RunnerFence){return this.invoke<null>('stop',{fence});}
  sample(owner:string,kinds:('postgres'|'redis')[]){return this.invoke<Awaited<ReturnType<PluginDockerDriver['sample']>>>('sample',{owner,kinds},15000);}
  volumeUsage(owner:string){return this.invoke<Awaited<ReturnType<PluginDockerDriver['volumeUsage']>>>('volumes',{owner},25000);}
  logs(owner:string,tail:number){return this.invoke<Awaited<ReturnType<PluginDockerDriver['logs']>>>('logs',{owner,tail},15000);}
  checkpoint(fence:RunnerFence,operationId:string,signal:AbortSignal){return this.invoke<{volumes:number;directory:string|null}>('checkpoint',{fence,operationId},31*60_000,signal);}
}
