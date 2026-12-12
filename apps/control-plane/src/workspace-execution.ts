import {randomBytes} from 'node:crypto';
import type {Response} from 'express';
import {digest,Fault} from './model.js';
import {pickup} from './plugin-artifact-gateway.js';
import {deliver,inspectArtifact,issueTicket,type ArtifactType} from './workspace-artifacts.js';
import {complete,confirmInput,dispatch,inspectStep,uncertain} from './workspace-runs.js';
import {plain,scoped,type WorkspaceContext,type WorkspaceKey} from './workspace-policy.js';

type Transfer={expires:number; send:(signal:AbortSignal,res:Response)=>Promise<void>};

// Only the selected, authorized transform sees this one-time read capability.
// It resolves one pinned artifact, not an arbitrary URL, plugin or file. The
// recipient receives neither the plugin pickup key nor the caller's API key.
export class WorkspaceTransfers {
  private readonly active=new Map<string,Transfer>();
  issue(send:Transfer['send']){
    if(this.active.size>=32)throw new Fault(429,'工作空间传输已达上限');
    const token='mcpinput_'+randomBytes(32).toString('base64url'),id=digest(token);
    let receipt:Promise<void>|undefined;
    this.active.set(id,{expires:Date.now()+60_000,send:(signal,res)=>receipt=send(signal,res)});
    return {token,close:()=>this.active.delete(id),delivered:async()=>{
      if(!receipt)throw new Fault(502,'下游未读取授权输入');
      await receipt;
    }};
  }
  async redeem(header:string|undefined,signal:AbortSignal,res:Response){
    const raw=/^Bearer (mcpinput_[a-zA-Z0-9_-]{43})$/.exec(header??'')?.[1];
    if(!raw)throw new Fault(401,'需要临时制品取件凭据');
    const id=digest(raw),entry=this.active.get(id);
    this.active.delete(id);
    if(!entry||entry.expires<=Date.now())throw new Fault(403,'临时取件凭据已使用或失效');
    await entry.send(signal,res);
  }
}

function checkContract(tools:unknown,input:ArtifactType,output:ArtifactType,reconcile:boolean){
  if(!Array.isArray(tools))throw new Fault(502,'插件未返回工具合同');
  const name=reconcile?'workspace_result':'workspace_transform';
  const found=tools.filter(t=>plain(t)&&t.name===name);
  const tool=found.length===1?found[0]:null;
  if(!plain(tool)||!plain(tool.inputSchema)||tool.inputSchema.type!=='object'||!plain(tool.outputSchema)||tool.outputSchema.type!=='object'||!plain(tool.annotations))
    throw new Fault(409,'插件未提供工作空间输入输出合同');
  if(reconcile){
    if(tool.annotations.readOnlyHint!==true)throw new Fault(409,'插件未提供只读结果核对能力');
    return;
  }
  const spec=plain(tool._meta)?tool._meta['mcp-suite.io/workspace']:undefined;
  if(tool.annotations.idempotentHint!==true||tool.annotations.destructiveHint!==false||!plain(spec)||spec.version!==1||
      !Array.isArray(spec.conversions)||!spec.conversions.some(p=>plain(p)&&p.from===input&&p.to===output))
    throw new Fault(409,'插件未声明该类型的非破坏性幂等转换');
}

// Exactly one explicitly approved, fixed-name transform per advance. Discovery,
// authorization and source preparation are repeatable. A lost reply after the
// dispatch CAS enters "uncertain"; reconciliation only queries workspace_result.
export async function execute(context:WorkspaceContext,transfers:WorkspaceTransfers,key:WorkspaceKey,
                              id:string,expected:number,reconcile:boolean,secret:string|undefined,signal:AbortSignal){
  const {gateway}=context;
  let running:number|undefined;
  const inspect=()=>scoped(context,key,false,'editor',(db,who)=>inspectStep(db,who,id,running??expected,
    reconcile?'reconcile':running===undefined?'advance':'running'));
  const {input,step}=inspect();
  const producer=input.ref.producer,target=step.pluginId;
  const guard=()=>{inspect();};
  const discovery=await gateway.runPluginTool(key,target,{method:'tools/list'},signal,guard);
  checkContract(discovery.tools,input.ref.type,step.type,reconcile);
  if(!context.store.getPlugin(target).manifest.artifacts)throw new Fault(409,'转换插件未声明制品网关');
  const args={schemaVersion:1,stepId:step.stepId,input:input.ref,outputType:step.type};
  let transfer:ReturnType<WorkspaceTransfers['issue']>|undefined;
  try{
    let result:Record<string,unknown>;
    if(reconcile){
      result=await gateway.runPluginTool(key,target,{method:'tools/call',params:{name:'workspace_result',arguments:args}},signal,guard);
    }else{
      const ticket=secret===undefined?await issueTicket(context,key,input,signal,guard):pickup(input.file,secret).key;
      guard();
      const source=await gateway.targetFor(producer,key,'artifact');
      const receiver=await gateway.targetFor(target,key,'workspace');
      transfer=transfers.issue(async(other,res)=>{
        if(running===undefined)throw new Fault(409,'工作流未进入执行状态');
        const checkReceiver=async()=>{
          const current=await gateway.targetFor(target,key,'workspace');
          if(current.identity!==receiver.identity)throw new Fault(409,'接收插件已变更');
        };
        await checkReceiver();
        await deliver(context,key,input,ticket,AbortSignal.any([signal,other]),guard,res,checkReceiver);
        scoped(context,key,true,'editor',(db,who)=>confirmInput(db,who,id,running!));
      });
      const current=await gateway.targetFor(producer,key,'artifact');
      if(current.identity!==source.identity)throw new Fault(409,'制品来源已变更');
      result=await gateway.runPluginTool(key,target,{method:'tools/call',params:{name:'workspace_transform',
        arguments:{...args,transferToken:transfer.token}}},signal,()=>{
        if(running!==undefined)throw new Fault(409,'禁止重复执行转换');
        running=scoped(context,key,true,'editor',(db,who)=>dispatch(db,who,id,expected));
      });
      if(running===undefined)throw new Fault(502,'下游调用缺少执行凭证');
      await transfer.delivered();
    }
    guard();
    const output=result.structuredContent;
    if(result.isError||!plain(output)||output.stepId!==step.stepId||output.inputDigest!==input.ref.digest)
      throw new Fault(502,'工作流尚未取得对应步骤的有效结果');
    const credential=pickup(output.file,output.key);
    const proof=await inspectArtifact(context,key,target,credential.file,credential.key,signal,guard);
    return scoped(context,key,true,'editor',(db,who)=>complete(db,who,id,running??expected,reconcile,credential.file,proof));
  }catch(failure){
    if(running!==undefined){
      // A freeze or process failure can prevent the update; persisted "running"
      // becomes eligible for read-only reconciliation after its lease instead.
      context.store.pluginAccessWrite(db=>uncertain(db,key.spaceId,id,running!));
      throw new Fault(409,'步骤已派发但结果未确认，请核对执行结果，禁止重放');
    }
    throw failure;
  }finally{transfer?.close();}
}
