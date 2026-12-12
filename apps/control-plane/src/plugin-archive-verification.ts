import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open,realpath,lstat} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {Fault} from './model.js';
import type {Store} from './db.js';

const active=new Set<string>();
// Verify one immutable file in a deployment-controlled archive directory.
// Never accept an arbitrary path, URL, archive extraction or executable content.
export async function verifyResourceArchive(store:Store,resourceId:string,root:string|undefined){
  if(!root||!isAbsolute(root))throw new Fault(503,'未配置归档校验目录');
  if(!/^[A-Za-z0-9_.-]{1,64}$/.test(resourceId))throw new Fault(400,'无效资源 ID');
  if(active.size>=2||active.has(resourceId))throw new Fault(429,'归档校验正在进行或并发已满');
  active.add(resourceId);
  try{
    const receipt=store.pluginAccessRead(db=>db.prepare(`SELECT a.archive_ref AS ref,a.sha256,a.bytes,a.runtime_owner AS owner,r.plugin_id AS pluginId
      FROM mcp_plugin_resource_archive_receipts a JOIN mcp_plugin_resources r ON r.resource_id=a.resource_id AND r.runtime_owner=a.runtime_owner
      WHERE a.resource_id=? AND NOT EXISTS(SELECT 1 FROM mcp_plugins p WHERE p.runtime_owner=r.runtime_owner)`).get(resourceId));
    if(!receipt)throw new Fault(404,'保留资源没有归档凭证');
    const ref=String(receipt.ref);
    if(!/^[A-Za-z0-9_.-]{1,128}$/.test(ref)||ref==='.'||ref==='..')throw new Fault(400,'无效归档编号');
    const dir=await realpath(root),stat=await lstat(root);
    if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw new Fault(503,'归档目录必须是私有实际目录');
    const path=join(dir,ref);
    const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let actual:string;
    try{
      const before=await handle.stat({bigint:true});
      if(!before.isFile()||before.nlink!==1n||before.size!==BigInt(Number(receipt.bytes)))throw new Fault(409,'归档文件类型或大小不匹配');
      const hash=createHash('sha256'),signal=AbortSignal.timeout(120000);
      let bytes=0n;
      for await(const chunk of handle.createReadStream({autoClose:false,signal})){
        bytes+=BigInt(chunk.length);
        if(bytes>before.size)throw new Fault(409,'归档文件在校验中变化');
        hash.update(chunk);
      }
      const after=await handle.stat({bigint:true});
      const named=await lstat(path,{bigint:true});
      if(bytes!==before.size||after.size!==before.size||after.mtimeNs!==before.mtimeNs||after.ctimeNs!==before.ctimeNs||named.dev!==before.dev||named.ino!==before.ino||!named.isFile())throw new Fault(409,'归档文件在校验中变化');
      actual=hash.digest('hex');
    }finally{await handle.close();}
    if(actual!==receipt.sha256)throw new Fault(409,'归档摘要不匹配');
    // Verification is point-in-time evidence, not a release or restore grant.
    const verifiedAt=new Date().toISOString();
    store.pluginAccessWrite(db=>{
      const current=db.prepare('SELECT sha256,bytes,runtime_owner,archive_ref FROM mcp_plugin_resource_archive_receipts WHERE resource_id=?').get(resourceId);
      if(!current||current.sha256!==receipt.sha256||current.bytes!==receipt.bytes||current.runtime_owner!==receipt.owner||current.archive_ref!==ref)throw new Fault(409,'归档凭证已变化');
      db.prepare('UPDATE mcp_plugin_resource_archive_receipts SET verified_at=? WHERE resource_id=?').run(verifiedAt,resourceId);
      db.prepare('INSERT INTO mcp_plugin_events(plugin_id,runtime_owner,event,detail) VALUES(?,?,?,?)').run(String(receipt.pluginId),String(receipt.owner),'resource_archive_verified',resourceId);
    });
    return {resourceId,archiveRef:ref,sha256:actual,bytes:receipt.bytes,verifiedAt,verified:true};
  }catch(e){
    if(e instanceof Fault)throw e;
    throw new Fault(503,'归档文件不可读或校验超时');
  }finally{active.delete(resourceId);}
}
