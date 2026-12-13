import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {isControlUuid} from '@mcp-suite/control-contracts';
import {isPluginId} from '@mcp-suite/control-contracts/plugin-manifest';
import {Fault} from './model.js';
import type {GatewayCredential,PluginAccessStore} from './plugin-access.js';
import type {PluginLicense} from './plugin-license.js';
import type {Target} from './plugin-gateway-transport.js';
import type {GatewayTrace} from './plugin-gateway-trace.js';
import type {DiscoveryModel} from './workspace-semantic.js';

export type WorkspaceKey = Extract<GatewayCredential,{kind:'plugin'}> & {spaceId:string};
export type WorkspaceGateway = {
  targetFor(id:string,key:GatewayCredential,gatewayId:string):Promise<Target>;
  budget:{acquire(id:string):()=>void};
  runPluginTool(key:GatewayCredential,id:string,spec:{method:'tools/list'|'tools/call';params?:Record<string,unknown>},
                signal:AbortSignal,beforeDispatch?:()=>void):Promise<Record<string,unknown>>;
};
export type WorkspaceContext = {store:PluginAccessStore; gateway:WorkspaceGateway; license?:PluginLicense; trace?:GatewayTrace; discovery?:DiscoveryModel};
export type Role = 'viewer'|'editor'|'approver';
export type Binding = {pluginId:string; owner:string; version:string};
export type Actor = {spaceId:string; memberId:string; role:Role; projectRevision:number; grants:Map<string,Binding>};

export function plain(value:unknown):value is Record<string,unknown>{
  return typeof value==='object'&&value!==null&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
}
export function fields(value:unknown,names:readonly string[]){
  if(!plain(value)||Object.keys(value).some(k=>!names.includes(k)))throw new Fault(400,'工作空间请求字段无效');
  return value;
}
export function uuid(value:unknown){
  if(!isControlUuid(value))throw new Fault(400,'需要 UUID');
  return value.toLowerCase();
}
export function pluginId(value:unknown){
  if(!isPluginId(value))throw new Fault(400,'无效插件标识');
  return value;
}
export function revision(value:unknown,minimum=1){
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<minimum||value>=Number.MAX_SAFE_INTEGER)throw new Fault(400,'版本号无效');
  return value;
}

export function projectHeader(db:DatabaseSync,spaceId:string){
  const row=db.prepare('SELECT s.name,p.description,p.revision FROM mcp_control_spaces s LEFT JOIN mcp_workspace_projects p ON p.space_id=s.id WHERE s.id=?').get(spaceId);
  if(!row)throw new Fault(404,'Space 不存在');
  return {spaceId,name:String(row.name),description:String(row.description??''),revision:Number(row.revision??0)};
}
export function project(db:DatabaseSync,spaceId:string){
  const header=projectHeader(db,spaceId);
  const keys=db.prepare('SELECT k.id AS keyId,k.name,k.revoked_at,m.member_id AS memberId,m.role FROM mcp_plugin_keys k LEFT JOIN mcp_workspace_members m ON m.key_id=k.id WHERE k.space_id=? AND (k.revoked_at IS NULL OR m.member_id IS NOT NULL) ORDER BY k.created_at,k.id').all(spaceId);
  return {...header,keys:keys.map(k=>({keyId:String(k.keyId),name:String(k.name),enabled:k.revoked_at===null,
      memberId:k.memberId===null?null:String(k.memberId),role:k.role===null?null:String(k.role)}))};
}

export function saveProject(db:DatabaseSync,spaceId:string,value:unknown){
  const body=fields(value,['expectedRevision','description','members']);
  const before=project(db,spaceId);
  if(revision(body.expectedRevision,0)!==before.revision)throw new Fault(409,'项目成员已更新，请刷新后重试');
  if(typeof body.description!=='string'||body.description.length>280||/[\x00-\x1f]/.test(body.description)
    ||!Array.isArray(body.members)||body.members.length>128)throw new Fault(400,'项目说明或成员列表无效');
  const ids=new Set<string>(),assigned=new Set<string>();
  const members=body.members.map(item=>{
    const m=fields(item,['memberId','keyId','role']);
    const keyId=uuid(m.keyId),key=before.keys.find(k=>k.keyId===keyId);
    if(!key?.enabled||assigned.has(keyId)||typeof m.role!=='string'||!['viewer','editor','approver'].includes(m.role))
      throw new Fault(400,'成员必须绑定此空间唯一且有效的插件密钥和角色');
    const memberId=m.memberId===undefined?key.memberId??randomUUID():uuid(m.memberId);
    if(ids.has(memberId)||key.memberId&&key.memberId!==memberId||m.memberId!==undefined&&!before.keys.some(k=>k.memberId===memberId))
      throw new Fault(400,'成员身份重复或无权绑定');
    ids.add(memberId);assigned.add(keyId);
    return {memberId,keyId,role:m.role};
  });
  db.prepare('INSERT INTO mcp_workspace_projects(space_id,description,revision) VALUES(?,?,1) ON CONFLICT(space_id) DO UPDATE SET description=excluded.description,revision=revision+1').run(spaceId,body.description.trim());
  db.prepare('DELETE FROM mcp_workspace_members WHERE space_id=?').run(spaceId);
  const insert=db.prepare('INSERT INTO mcp_workspace_members(space_id,member_id,key_id,role) VALUES(?,?,?,?)');
  for(const m of members)insert.run(spaceId,m.memberId,m.keyId,m.role);
  return project(db,spaceId);
}

// Keep the grant, key hash, Space, role and registration owner in one SQLite
// snapshot. The gateway independently revalidates the live target at dispatch.
export function actor(db:DatabaseSync,key:WorkspaceKey,license?:PluginLicense,role?:Role):Actor {
  const row=db.prepare('SELECT m.role,m.member_id,p.revision FROM mcp_workspace_members m JOIN mcp_plugin_keys k ON k.id=m.key_id AND k.space_id=m.space_id JOIN mcp_workspace_projects p ON p.space_id=m.space_id WHERE k.id=? AND k.key_hash=? AND k.space_id=? AND k.revoked_at IS NULL')
    .get(key.id,key.hash,key.spaceId);
  if(!row||role&&row.role!==role)throw new Fault(403,'无工作空间操作权限');
  const grants=new Map<string,Binding>();
  const rows=db.prepare("SELECT p.id,p.runtime_owner,json_extract(p.manifest,'$.version') AS version FROM mcp_plugins p JOIN mcp_plugin_key_grants g ON g.plugin_id=p.id WHERE g.key_id=? AND p.desired_state='enabled' AND EXISTS (SELECT 1 FROM json_each(p.manifest,'$.capabilities') WHERE value='mcp')").all(key.id);
  for(const grant of rows){
    const id=String(grant.id);
    if(!key.grants.has(id))continue;
    try{license?.assertAllowed(id);}catch(failure){if(failure instanceof Fault&&failure.status===403)continue;throw failure;}
    grants.set(id,{pluginId:id,owner:String(grant.runtime_owner),version:String(grant.version)});
  }
  return {spaceId:key.spaceId,memberId:String(row.member_id),role:row.role as Role,projectRevision:Number(row.revision),grants};
}
export function granted(who:Actor,id:string,owner?:string) {
  const binding=who.grants.get(id);
  if(!binding||owner!==undefined&&owner!==binding.owner)throw new Fault(403,'工作空间插件授权或所属实例已更改');
  return binding;
}
export function scoped<T>(context:WorkspaceContext,key:WorkspaceKey,write:boolean,role:Role|undefined,
                          fn:(db:DatabaseSync,who:Actor)=>T) {
  const apply=(db:DatabaseSync)=>{
    const authorize=()=>actor(db,key,context.license,role);
    return fn(db,context.trace?context.trace.sync('authorization',authorize):authorize());
  };
  return write?context.store.pluginAccessWrite(apply):context.store.pluginAccessRead(apply);
}
