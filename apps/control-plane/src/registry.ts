import {randomUUID} from 'node:crypto';
import type {DatabaseSync,SQLOutputValue} from 'node:sqlite';
import type {ControlGrant,ControlProduct} from '@mcp-suite/control-contracts';
import {Fault,digest,grantsOf,issue,summary,validCredential,type Key,type Space} from './model.js';
import {pageBindings,type ListWindow} from './list-window.js';

const columns='id,name,key_hash AS keyHash,key_hint AS keyHint,space_id AS spaceId,grants,enabled,created_at AS createdAt';
function keyRow(r:Record<string,SQLOutputValue>):Key {
  return {id:String(r.id),name:String(r.name),keyHash:String(r.keyHash),keyHint:String(r.keyHint),
    spaceId:String(r.spaceId),grants:grantsOf(JSON.parse(String(r.grants))),enabled:r.enabled===1,createdAt:String(r.createdAt)};
}

/** The Store supplies the transaction and freeze gate for registry writes. */
export class RegistryRepository {
  constructor(private readonly db:DatabaseSync){}

  private insert(k:Key){
    this.db.prepare('INSERT INTO mcp_control_keys(id,name,key_hash,key_hint,space_id,grants,enabled,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(k.id,k.name,k.keyHash,k.keyHint,k.spaceId,JSON.stringify(grantsOf(k.grants)),Number(k.enabled),new Date(k.createdAt).toISOString());
  }
  rows(page?:ListWindow){return this.db.prepare('SELECT '+columns+' FROM mcp_control_keys ORDER BY created_at,id LIMIT ? OFFSET ?').all(...pageBindings(page)).map(keyRow);}
  list(page?:ListWindow){return this.rows(page).map(summary);}
  listSpaces(page?:ListWindow):Space[]{
    return this.db.prepare('SELECT id,name,created_at FROM mcp_control_spaces ORDER BY created_at,id LIMIT ? OFFSET ?').all(...pageBindings(page))
      .map(row=>({id:String(row.id),name:String(row.name),createdAt:String(row.created_at)}));
  }
  private insertSpace(space:Space){
    this.db.prepare('INSERT INTO mcp_control_spaces(id,name,created_at) VALUES(?,?,?)').run(space.id,space.name,space.createdAt);
  }
  createSpace(name:string):Space{
    const space={id:randomUUID(),name,createdAt:new Date().toISOString()};
    this.insertSpace(space);
    return space;
  }
  private getSpaceId(id:string){
    const row=this.db.prepare('SELECT id FROM mcp_control_spaces WHERE id=?').get(id.toLowerCase());
    if(!row)throw new Fault(404,'Space 不存在');
    return String(row.id);
  }
  create(name:string,grants:ControlProduct[],spaceId?:string){
    const id=spaceId===undefined?this.createSpace(name).id:this.getSpaceId(spaceId);
    const {key,record}=issue(name,grants,id);
    this.insert(record);
    return {key,record:summary(record)};
  }
  rotate(id:string){
    const prev=this.db.prepare('UPDATE mcp_control_keys SET enabled=0 WHERE id=? AND enabled=1 RETURNING '+columns).get(id.toLowerCase());
    if(!prev)throw new Fault(409,'Key 不存在或已禁用');
    const prior=keyRow(prev),{key,record}=issue(prior.name,prior.grants,prior.spaceId);
    this.insert(record);
    return {key,record:summary(record)};
  }
  updateGrants(id:string,grants:ControlProduct[]){
    const keyId=id.toLowerCase(),row=this.db.prepare('SELECT key_hint FROM mcp_control_keys WHERE id=? AND enabled=1').get(keyId);
    if(!row)throw new Fault(409,'Key 不存在或已禁用');
    if(String(row.key_hint).startsWith('modra_sk_')&&grants.some(p=>p!=='modra'))throw new Fault(400,'先轮换旧式 Modra Key');
    const updated=this.db.prepare('UPDATE mcp_control_keys SET grants=? WHERE id=? RETURNING '+columns).get(JSON.stringify(grantsOf(grants)),keyId);
    return summary(keyRow(updated!));
  }
  disable(id:string){
    if(!this.db.prepare('UPDATE mcp_control_keys SET enabled=0 WHERE id=?').run(id.toLowerCase()).changes)throw new Fault(404,'Key 不存在');
    return {id,enabled:false};
  }
  authorize(product:ControlProduct,raw:unknown):ControlGrant|null{
    if(!validCredential(raw,product))return null;
    const row=this.db.prepare('SELECT id,space_id FROM mcp_control_keys WHERE key_hash=? AND enabled=1 AND EXISTS(SELECT 1 FROM json_each(grants) WHERE value=?)').get(digest(raw),product);
    return row?{keyId:String(row.id),spaceId:String(row.space_id)}:null;
  }
  active(product:ControlProduct,id:string,spaceId:string){
    return Boolean(this.db.prepare('SELECT 1 FROM mcp_control_keys WHERE id=? AND space_id=? AND enabled=1 AND EXISTS(SELECT 1 FROM json_each(grants) WHERE value=?)').get(id.toLowerCase(),spaceId.toLowerCase(),product));
  }
  import(keys:Key[]){
    if(this.db.prepare('SELECT 1 FROM mcp_control_spaces LIMIT 1').get())throw new Fault(409,'导入目标非空，拒绝覆盖');
    const seen=new Set<string>();
    const ordered=[...keys].sort((a,b)=>Date.parse(a.createdAt)-Date.parse(b.createdAt)||a.id.localeCompare(b.id));
    for(const key of ordered){
      if(!seen.has(key.spaceId)){
        this.insertSpace({id:key.spaceId,name:key.name,createdAt:new Date(key.createdAt).toISOString()});
        seen.add(key.spaceId);
      }
      this.insert(key);
    }
  }
}
