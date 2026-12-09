import {link,open,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {Store,sqlitePath} from './db.js';
async function main(){
  const [op,file,...rest]=process.argv.slice(2);
  if(rest.length||!(op==='--freeze-and-export'&&file||op==='--resume-writes'&&!file))throw new Error('用法：export --freeze-and-export <新快照文件> | --resume-writes');
  const store=new Store(sqlitePath(process.env),{mustExist:true});
  try{
    await store.init();
    if(op==='--resume-writes'){await store.thaw();console.log('控制面写入已启用。');return;}
    // Publish only after fsync; never overwrite an older backup, even if a second operator races us.
    const tmp=file+'.'+randomUUID()+'.tmp',out=await open(tmp,'wx',0o600);
    try{
      const registry=await store.freezeAndExport();await out.writeFile(JSON.stringify(registry));await out.sync();
      await link(tmp,file);console.log('控制面密钥写入已冻结；快照记录数：',registry.keys.length);
    }finally{await out.close();await unlink(tmp);}
  }finally{await store.close();}
}
main().catch(()=>{console.error('导出或解除冻结失败。切换前须确认目标文件完整以及写入冻结状态；不自动启用写入。');process.exitCode=1;});
