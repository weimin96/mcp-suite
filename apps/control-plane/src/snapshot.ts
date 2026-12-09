import {backup,DatabaseSync} from 'node:sqlite';
import {lstat,open,link,unlink} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

function verify(db:DatabaseSync){
  const v=db.prepare('PRAGMA user_version').get()?.user_version;
  if(db.prepare('PRAGMA application_id').get()?.application_id!==0x4d435053||(v!==1&&v!==2)
    ||db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok')throw Error('不是可用的 MCP 管理数据库');
}

/** Same operation for online backup or restore to a NEW path. Never replace any database or follow a symlink. */
export async function snapshot(source:string,dest:string){
  if(!isAbsolute(source)||!isAbsolute(dest)||resolve(source)===resolve(dest))throw Error('须提供不同的绝对文件路径');
  const f=await lstat(source);
  if(!f.isFile()||(process.platform!=='win32'&&(f.mode&0o077)!==0))throw Error('来源须为仅所有者可读写的库');
  const db=new DatabaseSync(source,{readOnly:true}),tmp=dest+'.'+randomUUID()+'.tmp';
  let tmpCreated=false;
  try{
    verify(db);
    const out=await open(tmp,'wx',0o600);tmpCreated=true;await out.close();
    await backup(db,tmp);
    const check=new DatabaseSync(tmp);
    try{
      // A standalone snapshot must not depend on sidecar files or the source's WAL.
      check.exec('PRAGMA journal_mode=DELETE');verify(check);
    }finally{check.close();}
    const sync=await open(tmp,'r');try{await sync.sync();}finally{await sync.close();}
    await link(tmp,dest);
  }finally{db.close();if(tmpCreated)await unlink(tmp);}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [from,to,...extra]=process.argv.slice(2);
  if(!from||!to||extra.length){console.error('用法：snapshot <现有数据库绝对路径> <新文件绝对路径>');process.exitCode=1;}
  else snapshot(from,to).then(()=>console.log('完整 SQLite 快照已验证。')).catch(()=>{console.error('快照失败：检查文件格式、路径、权限，目标必须不存在。');process.exitCode=1;});
}
