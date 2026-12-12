import {CONTROL_APPLICATION_ID,supportedControlSchema} from './control-schema.js';
import type {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {snapshotSqlite} from '../../../packages/sqlite-file-backup/snapshot.ts';

function verify(db:DatabaseSync){
  const v=db.prepare('PRAGMA user_version').get()?.user_version;
  if(db.prepare('PRAGMA application_id').get()?.application_id!==CONTROL_APPLICATION_ID||!supportedControlSchema(v))throw Error('不是可用的 MCP 管理数据库');
  const frozen=db.prepare('SELECT writes_frozen FROM mcp_control_state WHERE singleton=1').get()?.writes_frozen;
  if(frozen!==0&&frozen!==1)throw Error('控制面元数据不完整');
}

/** Same operation for online backup or restore to a NEW path. Never replace any database or follow a symlink. */
export async function snapshot(source:string,dest:string){
  return snapshotSqlite(source,dest,verify);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [from,to,...extra]=process.argv.slice(2);
  if(!from||!to||extra.length){console.error('用法：snapshot <现有数据库绝对路径> <新文件绝对路径>');process.exitCode=1;}
  else snapshot(from,to).then(()=>console.log('完整 SQLite 快照已验证。')).catch(()=>{console.error('快照失败：检查文件格式、路径、权限，目标必须不存在。');process.exitCode=1;});
}
