import express, {type Express, type Request} from 'express';
import {
  isPluginId, MAX_PLUGIN_MANIFEST_BYTES, PluginManifestError, readPluginDesiredState, validatePluginManifest,
} from '@mcp-suite/control-contracts/plugin-manifest';
import type {Store} from './db.js';
import {Fault} from './model.js';

function parse<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof PluginManifestError) throw new Fault(400, error.message);
    throw error;
  }
}

export function mountPlugins(app: Express, store: Store) {
  const base = '/api/admin/plugins';
  const idOf = (req: Request) => {
    const id = req.params.pluginId;
    if (!isPluginId(id)) throw new Fault(400, '无效的插件 ID');
    return id;
  };
  app.get(base, (_req, res) => res.json(store.listPlugins()));
  app.post(base, express.json({limit: MAX_PLUGIN_MANIFEST_BYTES, strict: true}), (req, res) => {
    const manifest = parse(() => validatePluginManifest(req.body));
    const registration = store.registerPlugin(manifest);
    res.status(201).location(`${base}/${manifest.id}`).json(registration);
  });
  app.get(base + '/:pluginId', (req, res) => res.json(store.getPlugin(idOf(req))));
  app.put(base + '/:pluginId/desired-state', express.json({limit: '2kb', strict: true}), (req, res) => {
    const state = parse(() => readPluginDesiredState(req.body));
    res.json(store.setPluginDesiredState(idOf(req), state));
  });
  app.delete(base + '/:pluginId', (req, res) => {
    store.unregisterPlugin(idOf(req));
    res.status(204).end();
  });
}
