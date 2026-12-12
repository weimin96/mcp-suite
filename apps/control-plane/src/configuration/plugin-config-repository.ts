import type {DatabaseSync} from 'node:sqlite';

/** Persistence only. Secret rows enter and leave this repository encrypted.
 * The registration, field schema and generation are checked by the caller in
 * the same transaction as these operations. */
export class PluginConfigRepository {
  constructor(private readonly db:DatabaseSync,private readonly id:string){}

  read(){
    return new Map(this.db.prepare('SELECT key,value,is_secret FROM mcp_plugin_config WHERE plugin_id=?').all(this.id)
      .map(row=>[row.key as string,{value:row.value as string,secret:row.is_secret===1}]));
  }

  clear(key:string){
    return this.db.prepare('DELETE FROM mcp_plugin_config WHERE plugin_id=? AND key=?').run(this.id,key).changes!==0;
  }

  put(key:string,value:string,secret:boolean){
    this.db.prepare(`INSERT INTO mcp_plugin_config(plugin_id,key,value,is_secret) VALUES(?,?,?,?)
      ON CONFLICT(plugin_id,key) DO UPDATE SET value=excluded.value,is_secret=excluded.is_secret`)
      .run(this.id,key,value,Number(secret));
  }

  replaceRenamed(oldKeys:Iterable<string>,mapped:readonly [string,string,boolean][]){
    // Remove all sources first so swaps are legal. Do not UPSERT destinations:
    // an unplanned collision must abort the whole release transaction.
    const remove=this.db.prepare('DELETE FROM mcp_plugin_config WHERE plugin_id=? AND key=?');
    const insert=this.db.prepare('INSERT INTO mcp_plugin_config(plugin_id,key,value,is_secret) VALUES(?,?,?,?)');
    for(const from of oldKeys)remove.run(this.id,from);
    for(const [to,value,secret] of mapped)insert.run(this.id,to,value,Number(secret));
  }
}
