import type {Client,PluginAPI,Request,Snapshot,PluginRegistration,Space,PluginKey,CallGrant,Trace} from './types'
// The only plugin administration transport. The registration tag is captured when
// a detail is selected, never fetched just before submitting somebody's draft.
const registry='/api/admin/plugins';
const keys='/api/admin/plugin-keys';
const grants='/api/admin/plugin-call-grants';
const catalog='/api/admin/plugin-catalog';
const license='/api/admin/plugin-license';
const resources='/api/admin/plugin-resources';
const packages='/api/admin/plugin-packages';
const encode=encodeURIComponent;

export function managementTag(snapshot:Snapshot){
  const {owner,configRevision}=snapshot??{};
  if(typeof owner!=='string'||!/^[a-f0-9]{32}$/.test(owner)||!Number.isSafeInteger(configRevision)||configRevision<1)
    throw Error('管理接口缺少有效的插件登记版本');
  return '"'+owner+':'+configRevision+'"';
}

export function sameRegistration(a:Snapshot|undefined,b:Snapshot|undefined){
  return typeof a?.owner==='string'&&Number.isSafeInteger(a.configRevision)&&a.owner===b?.owner&&a.configRevision===b.configRevision;
}

export function checkSnapshot<T extends Snapshot>(snapshot:Snapshot,result:T):T{
  if(!sameRegistration(snapshot,result))throw Object.assign(Error('插件登记或配置已变更'),{status:412});
  return result;
}

function listOf<T>(data:unknown):T[]{
  const records=Array.isArray(data)?data:data&&typeof data==='object'&&'records' in data?data.records:undefined;
  if(!Array.isArray(records))throw Error('接口未返回记录列表');
  return records as T[];
}

export function pluginClient(send:Request,session:AbortSignal):Client{
  const request=async<T>(path:string,method='GET',body?:unknown,signal?:AbortSignal,headers?:Record<string,string>):Promise<T>=>{
    session.throwIfAborted();
    signal?.throwIfAborted();
    return send<T>(path,method,body,signal?AbortSignal.any([session,signal]):session,headers);
  };
  const get=<T>(url:string,signal?:AbortSignal)=>request<T>(url,'GET',undefined,signal);
  return {
    async list(signal){
      const rows=listOf<PluginRegistration>(await get(registry,signal));
      for(const row of rows)managementTag(row);
      return rows;
    },
    register:manifest=>request(registry,'POST',manifest),
    license:signal=>get(license,signal),
    renew:body=>request(license,'PUT',body),
    catalog:signal=>get(catalog,signal),
    install:body=>request(catalog+'/install','POST',body),
    async importPackage(file){
      const name=file.name.toLowerCase();
      if(name.endsWith('.mcpoffline')){
        if(file.size>2*1024*1024*1024+256*1024+12)throw Error('离线插件包超过大小限制');
        return request(packages+'/offline','POST',file);
      }
      if(file.size>Math.ceil(16*1024*1024*4/3)+16384)throw Error('签名包文件超过大小限制');
      if(name.endsWith('.mcpplug'))return request(packages+'/archive','POST',file);
      let pkg;
      try{pkg=JSON.parse(await file.text());}catch{throw Error('签名包文件不是有效 JSON');}
      if(!pkg||typeof pkg!=='object'||Array.isArray(pkg))throw Error('签名包必须是 JSON 对象');
      session.throwIfAborted();
      return request(packages,'POST',{package:pkg});
    },
    spaces:signal=>get('/api/admin/spaces',signal).then(listOf<Space>),
    keys:(offset,limit,signal)=>get(keys+'?limit='+limit+'&offset='+offset,signal).then(listOf<PluginKey>),
    issueKey:body=>request(keys,'POST',body),
    revokeKey:id=>request(keys+'/'+encode(id),'DELETE'),
    retained:(cursor,signal)=>get(resources+'?state=retained&limit=50&after='+encode(cursor),signal),
    verifyArchive:id=>request(resources+'/'+encode(id)+'/verify-archive','POST'),
    archive:(id,body)=>request(resources+'/'+encode(id)+'/archive-receipt','POST',body),
    plugin(record,signal):PluginAPI{
      const id=record.manifest.id,base=registry+'/'+encode(id);
      const snapshot={owner:record.owner,configRevision:record.configRevision};
      const tag=managementTag(snapshot);
      const read=<T>(uri:string,cancel?:AbortSignal)=>get<T>(uri,cancel?AbortSignal.any([signal,cancel]):signal);
      const detail=<T>(suffix:string,cancel?:AbortSignal)=>read<T>(base+suffix,cancel);
      const checked=<T extends Snapshot>(suffix:string,cancel?:AbortSignal)=>detail<T>(suffix,cancel).then(data=>checkSnapshot(snapshot,data));
      const mutate=<T>(url:string,method:string,body?:unknown,target?:Snapshot)=>{
        signal.throwIfAborted();
        const headers:Record<string,string>={'If-Match':tag};
        if(target)headers['If-Match-Target']=managementTag(target);
        return request<T>(url,method,body,signal,headers);
      };
      const write=<T>(suffix:string,method:string,body?:unknown)=>mutate<T>(base+suffix,method,body);
      return {
        config:cancel=>checked('/config',cancel),
        configure:values=>write('/config','PUT',{values}),
        changeState:desiredState=>write('/desired-state','PUT',{desiredState}),
        restart:()=>write('/restart','POST'),
        unregister:()=>write('','DELETE'),
        preview:body=>request(base+'/mcp-preview','POST',body,signal),
        application:()=>detail('/application'),
        overview:cancel=>checked('/releases/overview',cancel),
        operation:cancel=>detail('/releases/upgrade',cancel),
        plan:(version,cancel)=>checked('/releases/'+encode(version)+'/upgrade-plan',cancel),
        shadow:(version,samples)=>write<Awaited<ReturnType<PluginAPI['shadow']>>>('/releases/'+encode(version)+'/shadow','POST',samples).then(data=>checkSnapshot(snapshot,data)),
        switchVersion:(version,automatic)=>automatic?
          write('/releases/upgrade','POST',{version,confirmBackwardCompatible:true}):
          write('/releases/activate','POST',{version}),
        resources:cancel=>Promise.all([detail<Awaited<ReturnType<PluginAPI['resources']>>[0]>('/resources',cancel),detail<Awaited<ReturnType<PluginAPI['resources']>>[1]>('/resources/policy',cancel)]),
        bind:(kind,body)=>write('/resources/'+encode(kind),'PUT',body),
        rotate:kind=>write('/resources/'+encode(kind)+'/rotate','POST'),
        callGrants:cancel=>read(grants,cancel).then(listOf<CallGrant>),
        grant:(target,body)=>mutate(grants,'POST',{...body,sourceId:id,targetId:target.manifest.id},target),
        revoke:id=>request(grants+'/'+encode(id),'DELETE',undefined,signal),
        history:(before,cancel)=>detail('/history?limit=30'+(before?'&before='+encode(String(before)):''),cancel),
        metrics:()=>detail('/metrics'),
        volumes:()=>detail('/volumes'),
        logs:()=>detail('/logs?tail=100'),
        traces:(traceId,cancel)=>read('/api/admin/plugin-traces?limit=50&pluginId='+encode(id)+(traceId?'&traceId='+encode(traceId):''),cancel).then(listOf<Trace>),
        traceStatus:cancel=>read('/api/admin/plugin-traces/status',cancel),
      };
    },
  };
}
