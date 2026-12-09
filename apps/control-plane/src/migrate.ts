import {readFile,stat} from 'node:fs/promises';
import {Store} from './db.js';
import {importRegistry,Fault} from './model.js';
async function run(){
  const [file,mode,...extra]=process.argv.slice(2);
  if(!file||(mode!==undefined&&mode!=='--apply')||extra.length)throw new Error('用法：migrate <离线 JSON 快照> [--apply]');
  const info=await stat(file);if(!info.isFile()||info.size>64*1024*1024)throw new Error('快照须是小于 64 MiB 的文件');
  const keys=importRegistry(JSON.parse(await readFile(file,'utf8')));
  if(mode==='--apply'){
    const store=new Store(process.env.MCP_CONTROL_DATABASE_URL??'');
    try{await store.init();await store.migrate(keys);}finally{await store.close();}
  }
  console.log(mode==='--apply'?'已导入：':'只读校验通过：',keys.length,'条 Key；',new Set(keys.map(k=>k.spaceId)).size,'个 Space');
}
run().catch(e=>{console.error(e instanceof Fault?e.message:'迁移失败：核对参数、快照和数据库配置');process.exitCode=1;});
