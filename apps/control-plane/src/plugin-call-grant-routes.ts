import express,{type Express,type Request} from 'express';
import type {PluginGatewayController} from './plugin-gateway.js';
import type {PluginAccessStore} from './plugin-access.js';
import type {WorkloadIdentities} from './identity/workload.js';
import {pluginPrecondition} from './plugin-preconditions.js';
import {issueCallGrant,listCallGrants,revokeCallGrant,issueCallLease} from './plugin-call-grants.js';
import {Fault} from './model.js';

export function mountPluginCallGrants(app:Express,store:PluginAccessStore,
  controller:PluginGatewayController & {config?:{workload:WorkloadIdentities}},
  admin:(req:Request)=>void,invalidate:(id:string)=>void,assertLicensed:(id:string)=>void){
  const base='/api/admin/plugin-call-grants';
  const identities=controller.config?.workload;
  app.get(base,(req,res)=>{admin(req);res.json(listCallGrants(store));});
  app.post(base,express.json({limit:'12kb',strict:true}),(req,res)=>{
    admin(req);
    const {sourceId,targetId,mode,tools,ttlSeconds}=req.body??{};
    const changes={source:pluginPrecondition(req),target:pluginPrecondition(req,'If-Match-Target'),identityAvailable:identities?.available===true};
    res.set('Cache-Control','no-store').status(201).json(issueCallGrant(store,sourceId,targetId,{mode,tools,ttlSeconds},changes));
  });
  app.delete(base+'/:id',(req,res)=>{
    admin(req);
    res.json(revokeCallGrant(store,req.params.id,invalidate));
  });
  app.post('/api/plugin-call-leases',express.json({limit:'1kb',strict:true}),async(req,res)=>{
    if(req.get('origin')!==undefined)throw new Fault(403,'调用租约不接受跨来源浏览器请求');
    res.set('Cache-Control','no-store');
    const result=await issueCallLease(store,req.get('authorization'),req.body?.targetId,req.body?.ttlSeconds,identities,async id=>{
      assertLicensed(id);
      if(!await controller.resolve(id))throw new Fault(503,'租约对应插件未就绪');
    });
    res.status(201).json(result);
  });
}
