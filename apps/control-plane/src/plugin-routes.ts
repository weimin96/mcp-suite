import express, {type Express, type Request} from 'express';
import {
  isPluginId, MAX_PLUGIN_MANIFEST_BYTES, PluginManifestError, readPluginDesiredState, validatePluginManifest,
} from '@mcp-suite/control-contracts/plugin-manifest';
import type {PluginLicense} from './plugin-license.js';
import type {Store} from './db.js';
import {Fault} from './model.js';
import {pluginManagementTag,pluginPrecondition,type PluginPrecondition} from './plugin-preconditions.js';
import type {Response} from 'express';
import type {PluginRuntimeController} from './plugin-runtime.js';
import {listWindow} from './list-window.js';

function parse<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PluginManifestError) throw new Fault(400, error.message);
    throw error;
  }
}

function editResponse(res:Response, snapshot:PluginPrecondition) {
  // The validator covers editable state, not volatile monitoring fields.
  return res.set('ETag',pluginManagementTag(snapshot)).json(snapshot);
}

export function mountPlugins(app: Express, store: Store, controller: PluginRuntimeController, license?:PluginLicense) {
  const base = '/api/admin/plugins';
  const idOf = (req: Request) => {
    const id = req.params.pluginId;
    if (!isPluginId(id)) throw new Fault(400, '无效的插件 ID');
    return id;
  };
  app.get('/api/admin/plugin-runners',async(_req,res)=>res.json(await controller.runnerStatus()));
  app.get(base, (req, res) => res.json(controller.list(listWindow(req.query))));
  app.post(base, express.json({limit: MAX_PLUGIN_MANIFEST_BYTES, strict: true}), (req, res) => {
    const manifest = parse(() => validatePluginManifest(req.body));
    controller.assertManualRegistration(manifest);
    store.registerPlugin(manifest);
    const registration = controller.get(manifest.id);
    editResponse(res.status(201).location(`${base}/${manifest.id}`),registration);
  });
  app.get(base+'/:pluginId/history',(req,res)=>{
    const id=idOf(req),raw=req.query.before??String(Number.MAX_SAFE_INTEGER),limit=req.query.limit??'50';
    if(typeof raw!=='string'||!/^\d{1,16}$/.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)<1||typeof limit!=='string'||!/^\d{1,3}$/.test(limit)||Number(limit)<1||Number(limit)>200)throw new Fault(400,'无效的运行历史分页');
    res.json(store.pluginRuntimeHistory(id,Number(raw),Number(limit)));
  });
  app.get(base + '/:pluginId', (req, res) => editResponse(res,controller.get(idOf(req))));
  app.put(base + '/:pluginId/desired-state', express.json({limit: '2kb', strict: true}), (req, res) => {
    const state = parse(() => readPluginDesiredState(req.body));
    if(state==='enabled')license?.assertCanEnable(idOf(req));
    editResponse(res,controller.setDesiredState(idOf(req),state,undefined,pluginPrecondition(req)));
  });
  app.post(base + '/:pluginId/restart', async (req, res) => {license?.assertCanEnable(idOf(req));editResponse(res,await controller.restart(idOf(req),pluginPrecondition(req)));});
  app.get(base+'/:pluginId/metrics',async(req,res)=>res.json(await controller.metrics(idOf(req))));
  app.get(base+'/:pluginId/volumes',async(req,res)=>res.json(await controller.volumeUsage(idOf(req))));
  app.get(base+'/:pluginId/logs',async(req,res)=>{
    const tail=req.query.tail??'100';
    if(typeof tail!=='string'||!/^\d{1,3}$/.test(tail)||Number(tail)<1||Number(tail)>200)throw new Fault(400,'日志行数须为 1–200');
    res.json(await controller.logs(idOf(req),Number(tail)));
  });
  app.get(base + '/:pluginId/config', (req, res) => editResponse(res,controller.config.get(idOf(req))));
  app.put(base + '/:pluginId/config', express.json({limit: '512kb', strict: true}), (req, res) => {
    editResponse(res,controller.updateConfig(idOf(req),req.body,pluginPrecondition(req)));
  });
  app.delete(base + '/:pluginId', (req, res) => {
    controller.unregister(idOf(req),pluginPrecondition(req));
    res.status(204).end();
  });
}
