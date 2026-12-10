import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {
  isCatalogEpoch, validateDefaultLayerTree,
  type DefaultLayerTree, type MapProduct
} from '@mcp-suite/control-contracts';
import {Fault} from './model.js';

const empty=(product:MapProduct):DefaultLayerTree=>({schemaVersion:1,product,nodes:[]});

export function treeOf(input:unknown,product:MapProduct):DefaultLayerTree{
  try{
    return validateDefaultLayerTree(input,product);
  }catch(e){
    // Only return known, value-free diagnostics. Never reflect a submitted URL or key.
    const hints:Record<string,string>={
      'public source URL':'请使用不含参数、片段、密码的公开 HTTP(S) 地址或根相对路径',
      'public source origin':'图源必须使用公开 HTTP(S) 地址或根相对路径，不得带凭据',
      'XYZ template':'XYZ 地址须包含 {z}、{x} 和 {y} 或 {-y}',
      'XYZ zoom':'最大层级须为 0–28 的整数','WMS parameters':'检查 WMS 图层标识和版本',
      'WMS styles':'WMS 样式须与图层逐项对应','WMTS parameters':'检查图层、样式、矩阵集和按层级排列的矩阵标识',
      'unsupported source for product':'此产品不支持该图源类型','layer display':'不透明度须在 0–1 之间',
      'tree size or depth':'目录超出节点数或嵌套深度限制','encoded byte limit':'图层树须小于等于 128 KiB'
    };
    const issue=e instanceof Error?e.message.replace(/^Invalid default layer tree: /,''):'';
    throw new Fault(400,'图层树无效：'+(Object.hasOwn(hints,issue)?hints[issue]:'请检查节点 ID、名称、产品和配置字段'));
  }
}
function fromStorage(raw:unknown,product:MapProduct):DefaultLayerTree{
  try{return validateDefaultLayerTree(JSON.parse(String(raw)),product);}
  catch{throw new Fault(503,'已存配置无效。请检查控制面版本或从备份恢复');}
}
export function revisionOf(value:unknown,minimum=0):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<minimum)
    throw new Fault(400,'无效的版本号');
  return value;
}

/** Call mutating methods only inside Store's BEGIN IMMEDIATE transaction and write-freeze check. */
export class CatalogRepository{
  constructor(private readonly db:DatabaseSync){}
  private draft(product:MapProduct){
    const row=this.db.prepare('SELECT revision, document, updated_at FROM mcp_default_layer_drafts WHERE product=?').get(product);
    return {revision:row?Number(row.revision):0,tree:row?fromStorage(row.document,product):empty(product),updatedAt:row?String(row.updated_at):null};
  }
  release(product:MapProduct,revision?:number){
    const row=revision===undefined
      ?this.db.prepare('SELECT version,document FROM mcp_default_layer_releases WHERE product=? ORDER BY version DESC LIMIT 1').get(product)
      :this.db.prepare('SELECT version,document FROM mcp_default_layer_releases WHERE product=? AND version=?').get(product,revision);
    return row?{revision:Number(row.version),tree:fromStorage(row.document,product)}:null;
  }
  history(product:MapProduct,before?:number){
    const rows=this.db.prepare('SELECT version,published_at,restored_from FROM mcp_default_layer_releases WHERE product=? AND version<? ORDER BY version DESC LIMIT 21').all(product,before??Number.MAX_SAFE_INTEGER);
    const items=rows.slice(0,20).map(r=>({revision:Number(r.version),publishedAt:String(r.published_at),restoredFrom:r.restored_from===null?null:Number(r.restored_from)}));
    return {items,nextBefore:rows.length>20?items.at(-1)!.revision:null};
  }
  state(product:MapProduct){
    const draft=this.draft(product),live=this.release(product);
    return {product,draft,publishedRevision:live?.revision??0,draftMatchesPublished:!!live&&JSON.stringify(draft.tree)===JSON.stringify(live.tree),history:this.history(product),catalogEpoch:this.epoch()};
  }
  /** The generation of this database, not of one publication. Every product reports the same value. */
  epoch(){
    const row=this.db.prepare('SELECT epoch,previous_epoch,rotated_at FROM mcp_catalog_epoch WHERE singleton=1').get();
    if(!row||!isCatalogEpoch(row.epoch))throw new Fault(503,'控制面目录代次不可用');
    const previous=row.previous_epoch===null?null:row.previous_epoch;
    return {epoch:row.epoch,previousEpoch:isCatalogEpoch(previous)?previous:null,rotatedAt:String(row.rotated_at)};
  }
  /** Call only after a full-database restore. Normal publish/rollback stays monotonic; this is the
   * one operation that tells running Runtimes their cached generation is no longer authoritative. */
  rotateEpoch(){
    const current=this.epoch(),epoch=randomUUID().replaceAll('-',''),rotatedAt=new Date().toISOString();
    this.db.prepare('UPDATE mcp_catalog_epoch SET epoch=?,previous_epoch=?,rotated_at=? WHERE singleton=1').run(epoch,current.epoch,rotatedAt);
    return {epoch,previousEpoch:current.epoch,rotatedAt};
  }
  private storeDraft(product:MapProduct,expected:number,tree:DefaultLayerTree){
    this.db.prepare(`INSERT INTO mcp_default_layer_drafts(product,revision,document,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(product) DO UPDATE SET revision=excluded.revision,document=excluded.document,updated_at=excluded.updated_at`)
      .run(product,expected+1,JSON.stringify(tree),new Date().toISOString());
  }
  private checked(product:MapProduct,expected:number){
    const current=this.draft(product);
    if(current.revision!==expected)throw new Fault(409,'草稿已被更新。请重新加载，同步最新版本后再操作');
    return current;
  }
  save(product:MapProduct,expected:number,tree:DefaultLayerTree){
    this.checked(product,expected);
    this.storeDraft(product,expected,tree);
    return this.state(product);
  }
  publish(product:MapProduct,expected:number,restore?:number){
    const draft=this.checked(product,expected);
    const live=this.release(product);
    if(restore===undefined&&draft.revision===0)throw new Fault(409,'请先保存草稿');
    if(restore!==undefined&&live?.revision===restore)throw new Fault(409,'该版本已生效');
    const historical=restore===undefined?null:this.release(product,restore);
    if(restore!==undefined&&!historical)throw new Fault(404,'未找到此产品的历史版本');
    const tree=treeOf(historical?historical.tree:draft.tree,product);
    const doc=JSON.stringify(tree);
    if(!historical&&live&&doc===JSON.stringify(live.tree))throw new Fault(409,'当前草稿已发布，无需重复发布');
    const revision=(live?.revision??0)+1;
    this.db.prepare('INSERT INTO mcp_default_layer_releases(product,version,document,published_at,restored_from) VALUES(?,?,?,?,?)')
      .run(product,revision,doc,new Date().toISOString(),restore??null);
    // Rollback moves only the published pointer forward; never discard an editor's saved draft.
    this.storeDraft(product,expected,draft.tree);
    return this.state(product);
  }
}
