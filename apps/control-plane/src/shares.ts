import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {
  shareRouteUrl,shareTokenHint,validateShareCapabilities,
  type ShareCapability,type ShareCreatedResult,type ShareCreateRequest,type ShareIntrospectionResult,
  type ShareLinkRecord,type ShareProduct,type ShareStatus,type ShareUpdateRequest,type ShareWorkInput,
} from '@mcp-suite/share-contracts';
import {Fault} from './model.js';
import {pageBindings,type ListWindow} from './list-window.js';

const tokenBytes=32;
const columns=`id,work_id AS workId,product,space_id AS spaceId,title,revision,status,capabilities,
  created_at AS createdAt,updated_at AS updatedAt,expires_at AS expiresAt,last_viewed_at AS lastViewedAt,
  view_count AS viewCount,public_url AS publicUrl,snapshot_ref AS snapshotRef,snapshot_digest AS snapshotDigest`;

type ShareRow=Record<string,unknown>&{id:string;workId:string;product:string;spaceId:string;title:string;
  revision:number;status:string;capabilities:string;createdAt:string;updatedAt:string;expiresAt:string|null;
  lastViewedAt:string|null;viewCount:number;publicUrl:string;snapshotRef:string;snapshotDigest:string};

function digestToken(token:string):string{
  return createHash('sha256').update(token).digest('hex');
}
function newToken():string{
  return randomBytes(tokenBytes).toString('base64url');
}
function statusOf(status:string,expiresAt:string|null):ShareStatus{
  if(status==='revoked')return 'revoked';
  if(status==='expired')return 'expired';
  return expiresAt!==null&&Date.parse(expiresAt)<=Date.now()?'expired':'active';
}
function capabilityList(raw:unknown):ShareCapability[]{
  try{return validateShareCapabilities(JSON.parse(String(raw)));}
  catch{throw new Fault(503,'分享记录无效，请检查控制面版本或从备份恢复');}
}
function recordOf(row:ShareRow):ShareLinkRecord{
  return {
    id:row.id,workId:row.workId,product:row.product as ShareProduct,spaceId:row.spaceId,title:row.title,
    revision:row.revision,status:statusOf(row.status,row.expiresAt),capabilities:capabilityList(row.capabilities),
    createdAt:row.createdAt,updatedAt:row.updatedAt,expiresAt:row.expiresAt,lastViewedAt:row.lastViewedAt,
    viewCount:row.viewCount,
  };
}

/** The Store owns the transaction and the management freeze gate for all share mutations.
 * `resolveByToken` intentionally writes view telemetry without passing the management gate. */
export class ShareRepository {
  constructor(private readonly db:DatabaseSync){}
  private row(id:string):ShareRow|undefined{
    return this.db.prepare('SELECT '+columns+' FROM mcp_share_links WHERE id=?').get(id.toLowerCase()) as ShareRow|undefined;
  }
  private require(id:string):ShareRow{
    const row=this.row(id);
    if(!row)throw new Fault(404,'分享链接不存在');
    return row;
  }
  private requireSpace(spaceId:string):void{
    if(!this.db.prepare('SELECT 1 FROM mcp_control_spaces WHERE id=?').get(spaceId))throw new Fault(404,'Space 不存在');
  }
  private upsertWork(work:ShareWorkInput,product:ShareProduct,spaceId:string):void{
    const current=this.db.prepare('SELECT product,space_id AS spaceId,head_revision AS headRevision,updated_at AS updatedAt FROM mcp_work_refs WHERE work_id=?')
      .get(work.workId) as {product:string;spaceId:string;headRevision:number;updatedAt:string}|undefined;
    if(current){
      if(current.product!==product||current.spaceId!==spaceId)throw new Fault(409,'作品元数据与已有记录冲突');
      if(work.headRevision<Number(current.headRevision))throw new Fault(409,'作品版本不能回退');
      if(Date.parse(work.updatedAt)<Date.parse(String(current.updatedAt)))throw new Fault(409,'作品元数据已过期');
      this.db.prepare('UPDATE mcp_work_refs SET title=?,head_revision=?,updated_at=? WHERE work_id=?')
        .run(work.title,work.headRevision,work.updatedAt,work.workId);
      return;
    }
    this.db.prepare('INSERT INTO mcp_work_refs(work_id,product,space_id,title,head_revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(work.workId,product,spaceId,work.title,work.headRevision,work.createdAt,work.updatedAt);
  }
  private created(row:ShareRow,token:string):ShareCreatedResult{
    return {share:recordOf(row),token,publicUrl:String(row.publicUrl)+'#'+token};
  }
  list(page?:ListWindow):ShareLinkRecord[]{
    return (this.db.prepare('SELECT '+columns+' FROM mcp_share_links ORDER BY created_at DESC,id LIMIT ? OFFSET ?').all(...pageBindings(page)) as ShareRow[]).map(recordOf);
  }
  get(id:string):ShareLinkRecord|null{
    const row=this.row(id);
    return row?recordOf(row):null;
  }
  create(input:ShareCreateRequest,publicBase:string):ShareCreatedResult{
    this.requireSpace(input.spaceId);
    this.upsertWork(input.work,input.product,input.spaceId);
    if(input.revision>input.work.headRevision)throw new Fault(409,'分享版本高于作品当前版本');
    const token=newToken();
    const now=new Date().toISOString();
    const id=randomUUID(),route=shareRouteUrl(publicBase);
    this.db.prepare(`INSERT INTO mcp_share_links(id,work_id,product,space_id,title,revision,token_hash,token_hint,
      capabilities,status,created_by,created_at,updated_at,expires_at,revoked_at,last_viewed_at,view_count,public_url,
      snapshot_ref,snapshot_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,0,?,?,?)`)
      .run(id,input.work.workId,input.product,input.spaceId,input.title,input.revision,digestToken(token),
        shareTokenHint(token),JSON.stringify(input.capabilities),'active',input.product,now,now,input.expiresAt,
        route,input.snapshotRef,input.snapshotDigest);
    return this.created(this.require(id),token);
  }
  update(id:string,patch:ShareUpdateRequest):ShareLinkRecord{
    const row=this.require(id);
    this.db.prepare('UPDATE mcp_share_links SET title=?,capabilities=?,expires_at=?,updated_at=? WHERE id=?')
      .run(patch.title??row.title,JSON.stringify(patch.capabilities??capabilityList(row.capabilities)),
        patch.expiresAt===undefined?row.expiresAt:patch.expiresAt,new Date().toISOString(),row.id);
    return recordOf(this.require(id));
  }
  revoke(id:string):ShareLinkRecord{
    const row=this.require(id);
    if(row.status==='revoked')throw new Fault(409,'分享链接已撤销');
    const now=new Date().toISOString();
    this.db.prepare("UPDATE mcp_share_links SET status='revoked',revoked_at=?,updated_at=? WHERE id=?")
      .run(now,now,row.id);
    return recordOf(this.require(id));
  }
  restore(id:string):ShareLinkRecord{
    const row=this.require(id);
    if(row.status!=='revoked')throw new Fault(409,'分享链接未撤销');
    this.db.prepare("UPDATE mcp_share_links SET status='active',revoked_at=NULL,updated_at=? WHERE id=?")
      .run(new Date().toISOString(),row.id);
    return recordOf(this.require(id));
  }
  rotate(id:string):ShareCreatedResult{
    const row=this.require(id);
    if(row.status==='revoked')throw new Fault(409,'分享链接已撤销，请先恢复');
    const token=newToken();
    this.db.prepare('UPDATE mcp_share_links SET token_hash=?,token_hint=?,updated_at=? WHERE id=?')
      .run(digestToken(token),shareTokenHint(token),new Date().toISOString(),row.id);
    return this.created(this.require(id),token);
  }
  /** Increment telemetry only while the link is active. Returns null once revoked or expired. */
  recordView(id:string):ShareLinkRecord|null{
    const now=new Date().toISOString();
    const changed=this.db.prepare(`UPDATE mcp_share_links SET view_count=view_count+1,last_viewed_at=?
      WHERE id=? AND status='active' AND (expires_at IS NULL OR expires_at>?)`).run(now,id.toLowerCase(),now).changes;
    return changed?recordOf(this.require(id)):null;
  }
  resolveByToken(product:ShareProduct,token:string):ShareIntrospectionResult|null{
    const row=this.db.prepare('SELECT '+columns+" FROM mcp_share_links WHERE token_hash=? AND product=?")
      .get(digestToken(token),product) as ShareRow|undefined;
    if(!row)return null;
    const share=recordOf(row);
    if(share.status!=='active')return {share,snapshotRef:null,snapshotDigest:null};
    const viewed=this.recordView(row.id);
    if(!viewed)return {share:this.get(row.id)??share,snapshotRef:null,snapshotDigest:null};
    return {share:viewed,snapshotRef:String(row.snapshotRef),snapshotDigest:String(row.snapshotDigest)};
  }
}
