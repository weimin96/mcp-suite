import {createHash} from 'node:crypto';
import type {DatabaseSync,SQLOutputValue} from 'node:sqlite';
import {pipeline} from 'node:stream/promises';
import type {Response} from 'express';
import {Fault} from './model.js';
import {artifactHeaders,pickup,revalidateChunks,withArtifact} from './plugin-artifact-gateway.js';
import {fields,granted,plain,pluginId,revision,scoped,type Actor,type Binding,type WorkspaceContext,type WorkspaceKey} from './workspace-policy.js';

const types=[
  'application/geo+json','application/json','text/csv','model/gltf-binary','image/png','image/jpeg','image/webp','application/pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;
export type ArtifactType = typeof types[number];
export function artifactType(value:unknown):ArtifactType {
  const accepted=types.find(t=>t===value);
  if(!accepted)throw new Fault(400,'当前工作空间不支持此制品类型');
  return accepted;
}
export type ArtifactRef={schemaVersion:1;artifactId:string;spaceId:string;revision:number;producer:string;type:ArtifactType;digest:string;size:number};
type FileProof=Pick<ArtifactRef,'type'|'digest'|'size'>;
export type Artifact={ref:ArtifactRef;owner:string;version:string;file:string;creator:string;createdAt:number;runId:string|null;step:number|null};
type Row=Record<string,SQLOutputValue>;

function fromRow(row:Row):Artifact{
  return {ref:{schemaVersion:1,artifactId:String(row.artifact_id),spaceId:String(row.space_id),revision:Number(row.revision),
    producer:String(row.producer),type:artifactType(row.mime),digest:String(row.digest),size:Number(row.size)},
    owner:String(row.owner),version:String(row.producer_version),file:String(row.file),creator:String(row.creator),
    createdAt:Number(row.created_at),runId:row.run_id===null?null:String(row.run_id),step:row.step===null?null:Number(row.step)};
}
export function visibleArtifact(item:Artifact){
  return {...item.ref,createdBy:item.creator,producerVersion:item.version,createdAt:new Date(item.createdAt).toISOString(),runId:item.runId,step:item.step};
}
export function lookup(db:DatabaseSync,spaceId:string,id:string,version:number){
  const row=db.prepare('SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND artifact_id=? AND revision=?').get(spaceId,id,version);
  if(!row)throw new Fault(404,'工作空间制品版本不存在');
  return fromRow(row);
}
export function outputs(db:DatabaseSync,spaceId:string,runId:string){
  return db.prepare('SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND run_id=? ORDER BY step').all(spaceId,runId).map(fromRow);
}
// Read one bounded run page with two indexed batches rather than 2N lookups.
export function runFiles(db:DatabaseSync,spaceId:string,runs:Row[]){
  const sources=new Map<string,Artifact>(),results=new Map<string,Artifact[]>();
  const sourceKey=(id:string,version:number)=>id+':'+version;
  const primary=runs.map(()=>'(?,?)').join(','),related=runs.map(()=>'?').join(',');
  const query='SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND (artifact_id,revision) IN ('+primary+')';
  const values=runs.flatMap(r=>[String(r.input_id),Number(r.input_revision)]);
  for(const row of db.prepare(query).all(spaceId,...values)){
    const item=fromRow(row);
    sources.set(sourceKey(item.ref.artifactId,item.ref.revision),item);
  }
  const children='SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND run_id IN ('+related+') ORDER BY step';
  for(const row of db.prepare(children).all(spaceId,...runs.map(r=>String(r.run_id)))){
    const id=String(row.run_id),items=results.get(id)??[];
    items.push(fromRow(row));results.set(id,items);
  }
  return (row:Row)=>{
    const input=sources.get(sourceKey(String(row.input_id),Number(row.input_revision)));
    if(!input)throw new Fault(409,'工作流缺少输入索引');
    return {input,results:results.get(String(row.run_id))??[]};
  };
}

export function listArtifacts(db:DatabaseSync,who:Actor,offset:number){
  if(!who.grants.size)return [];
  const filters=Array.from(who.grants.values());
  // Apply grant and owner filters *before* paging. Never expose a different
  // registration after unregistering and re-registering the same plugin name.
  const query='SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND ('+filters.map(()=>'(producer=? AND owner=?)').join(' OR ')+') ORDER BY created_at DESC,artifact_id,revision DESC LIMIT 50 OFFSET ?';
  return db.prepare(query).all(who.spaceId,...filters.flatMap(b=>[b.pluginId,b.owner]),offset).map(row=>visibleArtifact(fromRow(row)));
}
export function saveArtifact(db:DatabaseSync,who:Actor,producer:Binding,id:string,expected:number,file:string,proof:FileProof,run?:{runId:string;step:number}){
  const current=granted(who,producer.pluginId,producer.owner);
  if(current.version!==producer.version)throw new Fault(409,'制品生产者版本已更改');
  const latest=db.prepare('SELECT * FROM mcp_workspace_artifacts WHERE space_id=? AND artifact_id=? ORDER BY revision DESC LIMIT 1').get(who.spaceId,id);
  if(latest&&(latest.creator!==who.memberId||latest.owner!==producer.owner||latest.producer!==producer.pluginId||latest.run_id!==null))throw new Fault(403,'不可改写其他成员或工作流的成果');
  if((latest?.revision??0)!==expected)throw new Fault(409,'制品已有新版本');
  const row=db.prepare('INSERT INTO mcp_workspace_artifacts(space_id,artifact_id,revision,producer,owner,producer_version,file,mime,digest,size,creator,created_at,run_id,step) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *')
    .get(who.spaceId,id,expected+1,producer.pluginId,producer.owner,producer.version,file,proof.type,proof.digest,proof.size,who.memberId,Date.now(),run?.runId??null,run?.step??null);
  return fromRow(row!);
}

export async function inspectArtifact(context:WorkspaceContext,key:WorkspaceKey,producer:string,file:string,credential:string,
                                      signal:AbortSignal,guard:()=>void,buffer?:Buffer[]):Promise<FileProof&{identity:string}>{
  const {gateway,store}=context;
  const check=async()=>{
    const target=await gateway.targetFor(producer,key,'artifact');
    guard();
    return target;
  };
  const target=await check(),contract=store.getPlugin(producer).manifest.artifacts;
  if(!contract)throw new Fault(409,'插件未声明制品网关');
  if(!target.token)throw new Fault(403,'工作空间制品要求认证的插件上游');
  if(file.includes(credential)||/^(mcpplug_|mcpinput_|mcpcall_|mcpenroll_|mcpwork_)/i.test(file))throw new Fault(400,'文件名不得包含访问凭据');
  const release=gateway.budget.acquire(producer);
  const end=context.trace?.begin('artifact',producer);
  try{
    const proof=await withArtifact({contract,target,check,file,key:credential,signal,spaceId:key.spaceId,traceId:context.trace?.id},async(mime,chunks)=>{
      const type=artifactType(mime);
      let size=0;
      const hash=createHash('sha256');
      for await(const chunk of chunks){hash.update(chunk);size+=chunk.length;buffer?.push(chunk);}
      return {type,digest:'sha256:'+hash.digest('hex'),size};
    });
    if((await check()).identity!==target.identity)throw new Fault(409,'制品来源已更改');
    end?.();
    return {...proof,identity:target.identity};
  }catch(error){end?.(true);throw error;}finally{release();}
}

export async function registerArtifact(context:WorkspaceContext,key:WorkspaceKey,id:string,body:unknown,secret:unknown,signal:AbortSignal){
  const spec=fields(body,['producer','file','expectedRevision']);
  const expected=revision(spec.expectedRevision,0),{file,key:credential}=pickup(spec.file,secret),producer=pluginId(spec.producer);
  const initial=scoped(context,key,false,'editor',(_db,who)=>({binding:granted(who,producer),member:who.memberId}));
  const guard=()=>scoped(context,key,false,'editor',(_db,who)=>{
    if(who.memberId!==initial.member||granted(who,producer,initial.binding.owner).version!==initial.binding.version)throw new Fault(409,'制品登记身份已更改');
  });
  const proof=await inspectArtifact(context,key,producer,file,credential,signal,guard);
  return scoped(context,key,true,'editor',(db,who)=>{
    if(who.memberId!==initial.member)throw new Fault(409,'成员已替换');
    return visibleArtifact(saveArtifact(db,who,initial.binding,id,expected,file,proof));
  });
}

// Tickets stay transient. Read access can be renewed by an opt-in producer
// without putting a bearer credential into a ref, the database or an AI prompt.
export async function issueTicket(context:WorkspaceContext,key:WorkspaceKey,item:Artifact,signal:AbortSignal,guard:()=>void) {
  const id=item.ref.producer;
  const discovery=await context.gateway.runPluginTool(key,id,{method:'tools/list'},signal,guard);
  if(!Array.isArray(discovery.tools)||!discovery.tools.some(t=>plain(t)&&t.name==='workspace_artifact_ticket'&&plain(t.annotations)&&t.annotations.readOnlyHint===true))
    throw new Fault(409,'生产者未提供只读取件协议，请使用制品取件凭据');
  const result=await context.gateway.runPluginTool(key,id,{method:'tools/call',params:{name:'workspace_artifact_ticket',arguments:{ref:item.ref,file:item.file}}},signal,guard);
  if(result.isError||!plain(result.structuredContent))throw new Fault(502,'未获有效取件证明');
  return pickup(item.file,result.structuredContent.key).key;
}

// Hash before releasing even the first byte. The product's authoritative
// contents stay external; at most two bounded downloads are staged in memory.
let activeReads=0;
export async function deliver(context:WorkspaceContext,key:WorkspaceKey,item:Artifact,secret:string|undefined,
                              signal:AbortSignal,guard:()=>void,res:Response,receiver?:()=>Promise<void>){
  if(activeReads>=2)throw new Fault(429,'并发制品读取已达上限');
  activeReads++;
  try{
    guard();
    const ticket=secret===undefined?await issueTicket(context,key,item,signal,guard):pickup(item.file,secret).key;
    const chunks:Buffer[]=[];
    const {producer,digest,type,size}=item.ref;
    const proof=await inspectArtifact(context,key,producer,item.file,ticket,signal,guard,chunks);
    if(proof.digest!==digest||proof.type!==type||proof.size!==size)throw new Fault(409,'生产者返回的文件与已登记版本不符');
    const current=async()=>{
      await receiver?.();
      const origin=await context.gateway.targetFor(producer,key,'artifact');
      if(origin.identity!==proof.identity)throw new Fault(409,'制品来源已变更');
      guard();
    };
    await current();
    res.set(artifactHeaders(item.file,type));
    res.set('Content-Length',String(size));
    res.locals.gatewayTrace?.responding();
    await pipeline(revalidateChunks(chunks,current),res,{signal});
  }finally{activeReads--;}
}
