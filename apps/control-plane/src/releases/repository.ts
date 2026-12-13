import type {DatabaseSync} from 'node:sqlite';
import {validatePluginManifest,type PluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {isLegacyPlugin} from '../compat/legacy-products.js';
import {Fault} from '../model.js';
import {PluginRepository} from '../plugins.js';
import type {PluginPrecondition} from '../plugin-preconditions.js';
import {runtimeVolumes} from '../plugin-runtime-volumes.js';
import {upgradeStatus} from '../plugin-upgrade-operation.js';
import {canonical,verifyReleaseProof} from '../plugin-trust.js';
import {digest,unpackPluginArchive,type parsePluginReleasePackage} from '../plugin-release-package.js';

type SignedPackage=ReturnType<typeof parsePluginReleasePackage>;
export type RegistrationFence={readonly id:string}&(PluginPrecondition|{readonly owner:null;readonly configRevision:null});
export type ReleaseEntry={version:string;digest:string;signer:string;createdAt:string};

/** Transaction-bound operations only. Network/Runner work must run outside
 * the transaction; the original registration is checked again at admission. */
export class ReleaseRepository {
  constructor(private readonly db:DatabaseSync){}

  private snapshot(id:string,expected?:RegistrationFence){
    const current=new PluginRepository(this.db).find(id);
    const registration:RegistrationFence=current?{id,owner:current.owner,configRevision:current.configRevision}:
      {id,owner:null,configRevision:null};
    if(expected&&(expected.id!==id||expected.owner!==registration.owner||expected.configRevision!==registration.configRevision))
      throw new Fault(412,'插件登记或配置已变更，请刷新后重新导入');
    // Global uploads have no :pluginId when HTTP middleware runs. Even a
    // previously accepted registry request can race a later upgrade.
    if(current&&this.busy(id))throw new Fault(409,'插件正在升级');
    return {current,registration};
  }

  registration(id:string):RegistrationFence {return this.snapshot(id).registration;}

  private existing(pkg:SignedPackage,install:boolean,expected?:RegistrationFence) {
    const {id,version}=pkg.manifest;
    const {current,registration}=this.snapshot(id,expected);
    if(!current){
      if(!install)throw new Fault(404,'插件登记不存在');
      if(isLegacyPlugin(id))throw new Fault(409,'内置产品须通过原产品迁移入口登记');
    }
    const row=this.db.prepare('SELECT digest,signer,manifest,package FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
    if(row){
      if(row.digest!==pkg.digest||row.signer!==pkg.signer)throw new Fault(409,'该版本已存在且内容或签名者不同');
      // Repair proof only for byte-identical archives and the same manifest.
      // A mismatched stored digest must never make a damaged row look repaired.
      if(!pkg.archive.equals(row.package as Uint8Array)||canonical(JSON.parse(String(row.manifest)))!==canonical(pkg.manifest))
        throw new Fault(503,'已存储插件包与签名版本不一致');
    }
    return {registration,current,present:Boolean(row)};
  }

  preflight(pkg:SignedPackage):RegistrationFence {
    return this.existing(pkg,true).registration;
  }

  save(pkg:SignedPackage,install:boolean,expected?:RegistrationFence) {
    const {id,version}=pkg.manifest;
    const {current:installed,present}=this.existing(pkg,install,expected);
    // Offline loading can outlive a trust change. Re-evaluate under the write
    // lock, even when an identical release already exists.
    if(expected)verifyReleaseProof(pkg);
    if(present){
      this.db.prepare('UPDATE mcp_plugin_releases SET signature=?,public_key=? WHERE plugin_id=? AND version=?')
        .run(pkg.signature,pkg.publicKey,id,version);
    }else{
      const current=installed??new PluginRepository(this.db).register(pkg.manifest);
      const now=new Date().toISOString();
      this.db.prepare(`INSERT INTO mcp_plugin_releases(plugin_id,version,manifest,digest,signer,package,created_at,signature,public_key)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id,version,JSON.stringify(pkg.manifest),pkg.digest,pkg.signer,pkg.archive,now,pkg.signature,pkg.publicKey);
      if(canonical(current.manifest)===canonical(pkg.manifest)){
        this.db.prepare('INSERT INTO mcp_plugin_release_state(plugin_id,current_version,previous_version,updated_at) VALUES(?,?,NULL,?) ON CONFLICT(plugin_id) DO NOTHING')
          .run(id,version,now);
      }
    }
    return {created:!present,id,version,digest:pkg.digest,signer:pkg.signer};
  }

  versions(id:string):ReleaseEntry[]{
    return this.db.prepare(`SELECT version,digest,signer,created_at AS createdAt FROM mcp_plugin_releases
      WHERE plugin_id=? ORDER BY created_at DESC, version DESC`).all(id) as ReleaseEntry[];
  }

  private head(id:string) {
    return this.db.prepare('SELECT current_version,previous_version,updated_at FROM mcp_plugin_release_state WHERE plugin_id=?')
      .get(id) as {current_version:string|null;previous_version:string|null;updated_at:string}|undefined;
  }

  state(id:string){
    const record=new PluginRepository(this.db).get(id);
    const release=this.head(id);
    return {owner:record.owner,configRevision:record.configRevision,installedVersion:record.manifest.version,
      desiredState:record.desiredState,currentVersion:release?.current_version??null,
      previousVersion:release?.previous_version??null,updatedAt:release?.updated_at??null};
  }

  hasRelease(id:string,version:string):boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version));
  }

  releaseDigest(id:string,version:string):string {
    const row=this.db.prepare('SELECT digest FROM mcp_plugin_releases WHERE plugin_id=? AND version=?').get(id,version);
    if(!row)throw new Fault(404,'插件版本不存在');
    return String(row.digest);
  }

  previousVersion(id:string):string|null {return this.head(id)?.previous_version??null;}

  busy(id:string):boolean {
    return upgradeStatus(this.db,id)?.status==='running';
  }

  hasExternalResources(owner:string):boolean {
    return runtimeVolumes(this.db,owner).some(row=>row.mode==='external');
  }

  recordSwitch(id:string,version:string,previous:string,updatedAt:string):void {
    this.db.prepare(`INSERT INTO mcp_plugin_release_state(plugin_id,current_version,previous_version,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(plugin_id) DO UPDATE SET current_version=excluded.current_version,
      previous_version=excluded.previous_version,updated_at=excluded.updated_at`).run(id,version,previous,updatedAt);
  }

  private stored(id:string,version:string){
    const row=this.db.prepare(`SELECT manifest,package,digest,signer,signature,public_key AS publicKey FROM mcp_plugin_releases
      WHERE plugin_id=? AND version=?`).get(id,version);
    if(!row)throw new Fault(404,'插件版本不存在');
    const archive=Buffer.from(row.package as Uint8Array);
    if(digest(archive)!==row.digest)throw new Fault(503,'已存储插件包摘要校验失败');
    return {archive,row};
  }

  archive(id:string,version:string):Buffer {return this.stored(id,version).archive;}

  verifiedManifest(id:string,version:string):PluginManifest {
    const {archive,row}=this.stored(id,version);
    let manifest:PluginManifest;
    try{manifest=validatePluginManifest(JSON.parse(unpackPluginArchive(archive).get('package/plugin-manifest.json')!.toString('utf8')));}
    catch{throw new Fault(503,'已存储插件包清单无效');}
    if(manifest.id!==id||manifest.version!==version||canonical(manifest)!==canonical(JSON.parse(String(row.manifest))))
      throw new Fault(503,'插件包清单与已签名版本不一致');
    if(typeof row.signature!=='string'||typeof row.publicKey!=='string')
      throw new Fault(403,'版本缺少签名证明，请重新导入签名包');
    verifyReleaseProof({manifest,digest:String(row.digest),signer:String(row.signer),signature:row.signature,publicKey:row.publicKey});
    return manifest;
  }
}
