import {verifyResourceArchive} from './plugin-archive-verification.js';
import express, {type Express} from 'express';
import type {Store} from './db.js';
import {Fault} from './model.js';
import {pluginPrecondition} from './plugin-preconditions.js';
import type {PluginRuntimeController} from './plugin-runtime.js';
import type {ResourceKind} from './plugin-resource-address.js';

export function mountPluginResources(app:Express,store:Store,controller:PluginRuntimeController){
  const resources=controller.config.resources;
  const base='/api/admin/plugins/:pluginId/resources';
  app.get('/api/admin/plugin-resource-pool',(_req,res)=>res.json({kinds:controller.pool.kinds,slots:controller.pool.list()}));
  app.post('/api/admin/plugin-resource-pool',express.json({limit:'8kb',strict:true}),(req,res)=>res.status(201).json(controller.pool.add(req.body)));
  // Inventory includes retained allocations after unregistration; no credentials
  // or destructive cleanup operations are exposed.
  app.get('/api/admin/plugin-resources',(req,res)=>{
    const state=req.query.state??'all',raw=req.query.limit??'100',after=req.query.after??'';
    if(typeof state!=='string'||!['all','active','retained'].includes(state)||typeof raw!=='string'||!/^\d{1,3}$/.test(raw)||Number(raw)<1||Number(raw)>200||typeof after!=='string'||after.length>64)throw new Fault(400,'无效的资源分页参数');
    res.json(resources.inventory(state,after,Number(raw)));
  });
  app.post('/api/admin/plugin-resources/:resourceId/archive-receipt',express.json({limit:'2kb',strict:true}),(req,res)=>{
    const resourceId=String(req.params.resourceId),body=req.body;
    if(!/^[A-Za-z0-9_.-]{1,64}$/.test(resourceId)||!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='archiveRef,bytes,owner,sha256')throw new Fault(400,'无效的归档凭证');
    const {owner,archiveRef,sha256,bytes}=body;
    if(typeof owner!=='string'||! /^[a-f0-9]{32}$/.test(owner)||typeof archiveRef!=='string'||archiveRef==='.'||archiveRef==='..'||! /^[A-Za-z0-9_.-]{1,128}$/.test(archiveRef)||typeof sha256!=='string'||! /^[a-f0-9]{64}$/.test(sha256)||!Number.isSafeInteger(bytes)||bytes<1)throw new Fault(400,'归档凭证字段无效');
    const result=resources.receipt(resourceId,{owner,archiveRef,sha256,bytes});
    res.status(result.created?201:200).json(result);
  });
  app.post('/api/admin/plugin-resources/:resourceId/verify-archive',async(req,res)=>res.json(await verifyResourceArchive(store,String(req.params.resourceId),process.env.MCP_CONTROL_ARCHIVE_DIR)));
  app.get(base+'/policy',(req,res)=>{
    store.getPlugin(String(req.params.pluginId));
    res.json({autoAllocate:controller.managesResources||controller.pool.kinds.length>0,managedKinds:controller.managesResources?['postgres','redis']:[],poolKinds:controller.pool.kinds});
  });
  app.get(base,(req,res)=>{
    const id=String(req.params.pluginId);
    res.json(resources.list(id));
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
    const credential=body?.credential;
    if(typeof credential!=='string'||!credential.length||credential.length>4096||/[\u0000\r\n]/.test(credential))throw new Fault(400,'请输入有效的资源密码');
    const expected=pluginPrecondition(req);
    store.assertNoPluginUpgrade(id);
    if(!['stopped','not_managed'].includes(controller.get(id).observedState))throw new Fault(409,'请等待插件停止后再绑定资源');
    res.json(resources.bind(id,kind,expected,body?.endpoint,credential));
  });
}
