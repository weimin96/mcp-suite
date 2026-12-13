import {readFileSync} from 'node:fs';
import type {DatabaseSync} from 'node:sqlite';

export const CONTROL_APPLICATION_ID = 0x4d435053; // MCPS

/** Append-only, ordered, non-idempotent. One entry controls the writer,
 * snapshot reader, upgrade plan and the supported schema range. */
export const CONTROL_MIGRATIONS = [
  '001-registry.sql',
  '002-default-layers.sql',
  '003-spaces.sql',
  '004-catalog-epoch.sql',
  '005-shares.sql',
  '006-plugins.sql',
  '007-plugin-runtime.sql',
  '008-plugin-access.sql',
  '009-plugin-resources.sql',
  '010-plugin-releases.sql',
  '011-plugin-upgrades.sql',
  '012-plugin-calls.sql',
  '013-plugin-release-proof.sql',
  '014-plugin-runtime-history.sql',
  '015-plugin-resource-pool.sql',
  '016-plugin-call-leases.sql',
  '017-plugin-archive-verification.sql',
  '018-plugin-key-space.sql',
  '019-plugin-management.sql',
  '020-plugin-upgrade-proof.sql',
  '021-workspace.sql',
  '022-runner-topology.sql',
] as const;

export const CONTROL_SCHEMA_VERSION = CONTROL_MIGRATIONS.length;
for(const [index,file] of CONTROL_MIGRATIONS.entries()) {
  if(!file.startsWith(String(index+1).padStart(3,'0')+'-'))throw new Error('控制面数据库迁移版本不连续');
}

export function supportedControlSchema(version:unknown):version is number {
  return typeof version==='number'&&Number.isSafeInteger(version)&&version>=1&&version<=CONTROL_SCHEMA_VERSION;
}

export function migrateControlSchema(db:DatabaseSync,version:number){
  if(!db.isTransaction)throw new Error('数据库迁移须在事务内执行');
  if(version!==0&&!supportedControlSchema(version))throw new Error('不支持的控制面存储版本');
  if(version===CONTROL_SCHEMA_VERSION)return;
  for(const file of CONTROL_MIGRATIONS.slice(version)){
    db.exec(readFileSync(new URL('../sql/'+file,import.meta.url),'utf8'));
  }
  db.exec('PRAGMA user_version='+CONTROL_SCHEMA_VERSION);
}
