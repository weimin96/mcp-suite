import type {Store} from '../src/db.js';
import {pluginManagementTag} from '../src/plugin-preconditions.js';

/** For existing API fixtures that are not concurrency tests. Snapshot at
 * request construction; never retry a failed request with a newer version. */
export function pluginTestHeaders(store:Store,path:string,method='GET',body?:unknown):Record<string,string>{
  if(method==='GET'||method==='HEAD')return {};
  const id=/(?:^|\/)plugins\/([a-z0-9._-]+)(?:\/|$)/.exec(path)?.[1];
  const tag=(key:string)=>pluginManagementTag(store.getPlugin(key));
  if(id)return {'If-Match':tag(id)};
  if(method==='POST'&&path.endsWith('/plugin-call-grants')){
    const pair=body as {sourceId:string;targetId:string};
    return {'If-Match':tag(pair.sourceId),'If-Match-Target':tag(pair.targetId)};
  }
  return {};
}
