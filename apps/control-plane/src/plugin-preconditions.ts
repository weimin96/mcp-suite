import type {DatabaseSync} from 'node:sqlite';
import type {Request} from 'express';
import {Fault} from './model.js';

/** A strong validator of the editable plugin representation only. */
export interface PluginPrecondition {
  readonly owner:string;
  readonly configRevision:number;
}

export function pluginManagementTag({owner,configRevision}:PluginPrecondition) {
  return '"' + owner + ':' + configRevision + '"';
}

export function pluginPrecondition(req:Request, header:'If-Match'|'If-Match-Target'='If-Match'):PluginPrecondition {
  const value=req.get(header);
  if(value===undefined) throw new Fault(428,'请重新加载插件后再提交（缺少 '+header+'）');
  return parsePluginManagementTag(value,header);
}

export function parsePluginManagementTag(value:unknown, header:string):PluginPrecondition {
  // Do not accept wildcard, multiple validators or weak validators. These
  // operations are only safe with the particular snapshot the editor saw.
  const parts=typeof value==='string'&&/^"([a-f0-9]{32}):([1-9][0-9]{0,15})"$/.exec(value);
  if(!parts||!Number.isSafeInteger(Number(parts[2]))) throw new Fault(400,'无效的插件版本条件 '+header);
  return {owner:parts[1],configRevision:Number(parts[2])};
}

/** Always compare under the same BEGIN IMMEDIATE that writes the mutation. */
export function assertPluginPrecondition(db:DatabaseSync,id:string,expected:PluginPrecondition) {
  const row=db.prepare('SELECT runtime_owner AS owner,config_revision AS configRevision FROM mcp_plugins WHERE id=?').get(id);
  if(!row||row.owner!==expected.owner||row.configRevision!==expected.configRevision) {
    throw new Fault(412,'插件已被修改或重新登记，请重新加载后再提交');
  }
}

/** Ordinary admin edits must not race an upgrade that acquired the plugin
 * after route-level validation (especially around asynchronous Docker I/O). */
export function assertPluginEdit(db:DatabaseSync,id:string,expected:PluginPrecondition) {
  assertPluginPrecondition(db,id,expected);
  if(db.prepare("SELECT 1 FROM mcp_plugin_upgrades WHERE plugin_id=? AND status='running'").get(id)){
    throw new Fault(409,'插件正在升级');
  }
}
