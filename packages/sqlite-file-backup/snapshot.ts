import {backup, DatabaseSync} from 'node:sqlite';
import {link, lstat, open, unlink} from 'node:fs/promises';
import {isAbsolute, resolve} from 'node:path';
import {randomUUID} from 'node:crypto';

async function requireAbsent(path: string) {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  throw Error('目标数据库或其 SQLite 辅助文件已存在，拒绝覆盖');
}

/** Single-file, online backup into a trusted local directory. Product code owns format validation.
 * Use the same operation to restore a backup to a NEW path; never replace a running database. */
export async function snapshotSqlite(source: string, dest: string, validate: (db: DatabaseSync)=>void) {
  if (!isAbsolute(source) || !isAbsolute(dest) || resolve(source)===resolve(dest))
    throw Error('须提供不同的绝对文件路径');
  const f=await lstat(source);
  if (!f.isFile() || f.nlink!==1 || (process.platform!=='win32' && (f.mode & 0o077)!==0))
    throw Error('来源须为无硬链接、仅所有者可读写的常规文件');
  for (const suffix of ['', '-wal', '-shm', '-journal']) await requireAbsent(dest+suffix);
  const db=new DatabaseSync(source,{readOnly:true});
  const tmp=dest+'.'+randomUUID()+'.tmp';
  let created=false;
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000');
    validate(db);
    const out=await open(tmp,'wx',0o600); created=true; await out.close();
    await backup(db,tmp);
    const check=new DatabaseSync(tmp);
    try {
      check.exec('PRAGMA trusted_schema=OFF');
      if (check.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode!=='delete') throw Error('快照不是独立 SQLite 文件');
      validate(check);
      if (check.prepare('PRAGMA quick_check').get()?.quick_check!=='ok' || check.prepare('PRAGMA foreign_key_check').get())
        throw Error('SQLite 快照完整性检查失败');
    } finally { check.close(); }
    const sync=await open(tmp,'r'); try { await sync.sync(); } finally { await sync.close(); }
    // link() publishes the completed file atomically and cannot overwrite another writer's destination.
    await link(tmp,dest);
  } finally { db.close(); if (created) await unlink(tmp); }
}
