import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {snapshotSqlite} from '../packages/sqlite-file-backup/snapshot.ts'

function verifyOpenLayers(db) {
  if (db.prepare('PRAGMA application_id').get()?.application_id!==0x4f4c4d50 ||
      db.prepare('PRAGMA user_version').get()?.user_version!==1)
    throw Error('不是受支持的 OpenLayers 会话库；不会创建目标')
  db.prepare('SELECT sid,revision,view_json,layers_json,layers_hash FROM ol_session LIMIT 0')
  db.prepare('SELECT sid,id,fingerprint,revision FROM ol_commit LIMIT 0')
  db.prepare('SELECT sid,placed,direction,layers_json,layers_hash,bytes FROM ol_history LIMIT 0')
}
export function snapshotOpenLayers(source,dest) {return snapshotSqlite(source,dest,verifyOpenLayers)}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [source,dest,...other]=process.argv.slice(2)
  try {
    if(!source||!dest||other.length)throw Error('用法：node scripts/openlayers-snapshot.mjs <来源绝对路径> <不存在的目标绝对路径>')
    await snapshotOpenLayers(source,dest)
    console.log('OpenLayers 会话快照已验证。')
  } catch(error) {console.error(error.message);process.exitCode=1}
}
