import {verifyResourceArchive} from './plugin-archive-verification.js';
import express, {type Express} from 'express';
import {randomUUID} from 'node:crypto';
import type {Store} from './db.js';
import {Fault} from './model.js';
import {assertPluginEdit,pluginPrecondition} from './plugin-preconditions.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {PluginRepository,nextPluginUpdate} from './plugins.js';
import {resourceAddress,type ResourceKind} from './plugin-resource-address.js';

export function mountPluginResources(app:Express,store:Store,controller:PluginRuntimeController){
  const base='/api/admin/plugins/:pluginId/resources';
  app.get('/api/admin/plugin-resource-pool',(_req,res)=>res.json({kinds:controller.pool.kinds,slots:controller.pool.list()}));
  app.post('/api/admin/plugin-resource-pool',express.json({limit:'8kb',strict:true}),(req,res)=>res.status(201).json(controller.pool.add(req.body)));
  // Inventory includes retained allocations after unregistration; no credentials
  // or destructive cleanup operations are exposed.
  app.get('/api/admin/plugin-resources',(req,res)=>{
    const state=req.query.state??'all',raw=req.query.limit??'100',after=req.query.after??'';
    if(typeof state!=='string'||!['all','active','retained'].includes(state)||typeof raw!=='string'||!/^\d{1,3}$/.test(raw)||Number(raw)<1||Number(raw)>200||typeof after!=='string'||after.length>64)throw new Fault(400,'无效的资源分页参数');
    res.json(store.pluginAccessRead(db=>{
      const rows=db.prepare(`SELECT r.plugin_id AS pluginId,r.runtime_owner AS owner,r.kind,r.resource_id AS resourceId,r.mode,r.created_at AS createdAt,
        CASE WHEN p.id IS NULL THEN 'retained' ELSE 'active' END AS state,
        a.archive_ref AS archiveRef,a.sha256 AS archiveSha256,a.bytes AS archiveBytes,a.recorded_at AS archiveRecordedAt,a.verified_at AS archiveVerifiedAt
        FROM mcp_plugin_resources r LEFT JOIN mcp_plugins p ON p.id=r.plugin_id AND p.runtime_owner=r.runtime_owner
        LEFT JOIN mcp_plugin_resource_archive_receipts a ON a.resource_id=r.resource_id AND a.runtime_owner=r.runtime_owner
        WHERE r.resource_id>? AND (?='all' OR ?=CASE WHEN p.id IS NULL THEN 'retained' ELSE 'active' END)
        ORDER BY r.resource_id LIMIT ?`).all(after,state,state,Number(raw)+1);
      const page=rows.slice(0,Number(raw));
      return {resources:page,nextCursor:rows.length>page.length?page.at(-1)?.resourceId:null};
    }));
  });
  app.post('/api/admin/plugin-resources/:resourceId/archive-receipt',express.json({limit:'2kb',strict:true}),(req,res)=>{
    const resourceId=String(req.params.resourceId),body=req.body;
    if(!/^[A-Za-z0-9_.-]{1,64}$/.test(resourceId)||!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='archiveRef,bytes,owner,sha256')throw new Fault(400,'无效的归档凭证');
    const {owner,archiveRef,sha256,bytes}=body;
    if(typeof owner!=='string'||! /^[a-f0-9]{32}$/.test(owner)||typeof archiveRef!=='string'||archiveRef==='.'||archiveRef==='..'||! /^[A-Za-z0-9_.-]{1,128}$/.test(archiveRef)||typeof sha256!=='string'||! /^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(bytes)||bytes<1)throw new Fault(400,'归档凭证字段无效');
    const result=store.pluginAccessWrite(db=>{
      const resource=db.prepare(`SELECT r.plugin_id AS pluginId,r.runtime_owner AS owner FROM mcp_plugin_resources r
        WHERE resource_id=? AND NOT EXISTS(SELECT 1 FROM mcp_plugins p WHERE p.runtime_owner=r.runtime_owner)`).get(resourceId);
      if(!resource||resource.owner!==owner)throw new Fault(409,'仅允许为归属一致的已保留资源登记归档凭证');
      const existing=db.prepare('SELECT archive_ref AS archiveRef,sha256,bytes,recorded_at AS recordedAt,verified_at AS verifiedAt FROM mcp_plugin_resource_archive_receipts WHERE resource_id=?').get(resourceId);
      if(existing){
        if(existing.archiveRef!==archiveRef||existing.sha256!==sha256||existing.bytes!==bytes)throw new Fault(409,'归档凭证已登记且不可覆盖');
        return {created:false,resourceId,owner,...existing,verified:false};
      }
      const recordedAt=new Date().toISOString();
      db.prepare('INSERT INTO mcp_plugin_resource_archive_receipts(resource_id,runtime_owner,archive_ref,sha256,bytes,recorded_at) VALUES(?,?,?,?,?,?)').run(resourceId,owner,archiveRef,sha256,bytes,recordedAt);
      db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(?,?,?,?)').run(String(resource.pluginId),owner,'resource_archive_receipt',resourceId);
      return {created:true,resourceId,owner,archiveRef,sha256,bytes,recordedAt,verified:false};
    });
    res.status(result.created?201:200).json(result);
  });
  app.post('/api/admin/plugin-resources/:resourceId/verify-archive',async(req,res)=>res.json(await verifyResourceArchive(store,String(req.params.resourceId),process.env.MCP_CONTROL_ARCHIVE_DIR)));
  app.get(base+'/policy',(req,res)=>{
    store.getPlugin(String(req.params.pluginId));
    res.json({autoAllocate:controller.managesResources||controller.pool.kinds.length>0,managedKinds:controller.managesResources?['postgres','redis']:[],poolKinds:controller.pool.kinds});
  });
  app.get(base,(req,res)=>{
    const id=String(req.params.pluginId);
    res.json(store.pluginAccessRead(db=>{
      const {owner,registration:{manifest}}=new PluginRepository(db).runtime(id);
      const rows=db.prepare("SELECT r.kind,r.resource_id AS resourceId,r.endpoint,CASE WHEN p.slot_id IS NOT NULL THEN 'pool' ELSE r.mode END AS mode,r.created_at AS createdAt,p.namespace FROM mcp_plugin_resources r LEFT JOIN mcp_plugin_resource_pool p ON p.slot_id=r.resource_id AND p.assigned_owner=r.runtime_owner WHERE r.runtime_owner=? ORDER BY r.kind").all(owner);
      return [...rows,...(manifest.resources?.storage?[{kind:'storage',mountPath:manifest.resources.storage.mountPath,managed:true}]:[])];
    }));
  });
  app.post(base+'/:kind/rotate',async(req,res)=>{
    const kind=req.params.kind;
    if(kind!=='postgres'&&kind!=='redis')throw new Fault(400,'无效的资源类型');
    res.json(await controller.rotateResource(String(req.params.pluginId),kind,pluginPrecondition(req)));
  });
  app.put(base+'/:kind',express.json({limit:'8kb',strict:true}),(req,res)=>{
    const kind=String(req.params.kind) as ResourceKind;
    if(kind!=='postgres'&&kind!=='redis')throw new Fault(400,'无效的资源类型');
    const id=String(req.params.pluginId);
    const body=req.body as {endpoint?:unknown;credential?:unknown};
    const {address,identity}=resourceAddress(kind,body?.endpoint);
    const credential=body?.credential;
    if(typeof credential!=='string'||!credential.length||credential.length>4096||/[\u0000\r\n]/.test(credential))throw new Fault(400,'请输入有效的资源密码');
    const expected=pluginPrecondition(req);
    store.assertNoPluginUpgrade(id);
    if(!['stopped','not_managed'].includes(controller.get(id).observedState))throw new Fault(409,'请等待插件停止后再绑定资源');
    const result=store.pluginAccessWrite(db=>{
      assertPluginEdit(db,id,expected);
      const {owner,containerDaemon,registration:{manifest,desiredState,updatedAt}}=new PluginRepository(db).runtime(id);
      if(!manifest.resources?.services?.includes(kind))throw new Fault(400,'插件未声明此资源类型');
      if(desiredState!=='disabled'||containerDaemon)throw new Fault(409,'请先停用插件并等待停止后再绑定资源');
      const existing=db.prepare('SELECT resource_id,account_identity,mode FROM mcp_plugin_resources WHERE runtime_owner=? AND kind=?').get(owner,kind);
      if(existing&&db.prepare('SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=?').get(existing.account_identity))throw new Fault(409,'池账户凭据由平台保留，不能手工覆盖');
      if(db.prepare('SELECT 1 FROM mcp_plugin_resource_pool WHERE account_identity=?').get(identity))throw new Fault(409,'资源账户已由共享池保留');
      if(existing?.mode==='managed')throw new Fault(409,'托管资源凭据由平台管理，不能手工覆盖');
      // Binding may rotate a credential but cannot silently discard an allocation.
      if(existing&&existing.account_identity!==identity)throw new Fault(409,'资源账户已绑定；不允许覆盖为其他账户');
      const assigned=db.prepare('SELECT runtime_owner FROM mcp_plugin_resources WHERE account_identity=?').get(identity);
      if(assigned&&assigned.runtime_owner!==owner)throw new Fault(409,'此资源账户已分配给其他插件实例');
      const secret=controller.config.sealResource(owner,kind,credential);
      const resourceId=existing?.resource_id as string|undefined??randomUUID();
      db.prepare(`INSERT INTO mcp_plugin_resources(plugin_id,runtime_owner,kind,resource_id,endpoint,account_identity,secret,created_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(runtime_owner,kind) DO UPDATE SET endpoint=excluded.endpoint,secret=excluded.secret`)
        .run(id,owner,kind,resourceId,address,identity,secret,new Date().toISOString());
      db.prepare('UPDATE mcp_plugins SET runtime_revision=runtime_revision+1,updated_at=? WHERE id=?').run(nextPluginUpdate(updatedAt),id);
      return {kind,resourceId,endpoint:address,configured:true};
    });
    res.json(result);
  });
}
