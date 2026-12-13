import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {PluginRuntimeRecord} from './plugins.js';

export function runtimeVolumeName(owner:string,path:string) {
  return 'mcp-plugin-'+owner+'-'+createHash('sha256').update(path).digest('hex').slice(0,32);
}

// Both the in-process and isolated executor read the same credential-free
// projection. Backup never needs arbitrary registry access or secret values.
export function runtimeVolumes(db:DatabaseSync,owner:string){
  return db.prepare('SELECT kind,mode,daemon FROM mcp_runner_resources_v1 WHERE runtime_owner=? ORDER BY kind').all(owner)
    .map(row=>({kind:row.kind as 'postgres'|'redis',mode:row.mode as 'external'|'managed',daemon:row.daemon as string|null}));
}

export function assertVolumeCoverage(record:PluginRuntimeRecord,bindings:ReturnType<typeof runtimeVolumes>,
  volumes:ReadonlyArray<{name:string;kind?:string}>){
  const storage=record.registration.manifest.resources?.storage;
  if(storage&&!volumes.some(v=>!v.kind&&v.name===runtimeVolumeName(record.owner,storage.mountPath)))
    throw Error('已声明的插件数据卷缺失');
  for(const binding of bindings){
    if(binding.mode==='managed'&&!volumes.some(v=>v.kind===binding.kind))throw Error('托管资源卷缺失');
  }
}
