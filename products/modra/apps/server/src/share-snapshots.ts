import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import type {InstanceBranch,Project} from '@modra/shared';
import {writeAtomicFile} from './revision-files.js';

export type ShareSnapshotV2Kind='native-branch'|'migration-v2';
export type ShareSnapshotMeta={
  format:'modra-share-snapshot';
  schemaVersion:1;
  workId:string;
  revision:number;
  projectFormat:'v1'|'v2';
  createdAt:string;
  digest:string;
  v2Kind:ShareSnapshotV2Kind|null;
};
export type ShareSnapshot={
  workId:string;
  revision:number;
  projectFormat:'v1'|'v2';
  createdAt:string;
  digest:string;
  project:Project;
  v2:InstanceBranch|unknown|null;
};
type SnapshotInput={
  workId:string;
  revision:number;
  projectFormat:'v1'|'v2';
  project:Project;
  v2?:InstanceBranch|unknown|null;
  v2Kind?:ShareSnapshotV2Kind|null;
};

const workPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const shareSnapshotRef=(workId:string,revision:number)=>
  `modra/share-snapshots/${workId}/${revision}`;
const digestOf=(project:string,v2:string|null)=>createHash('sha256')
  .update(project).update('\0').update(v2??'').digest('hex');

/** Immutable product-owned copies of a committed project revision.
 *
 * The store sits beside the project repository (`data/share-snapshots` for the
 * default space and `data/spaces/<spaceId>/share-snapshots` for scoped
 * spaces), never inside a project directory. Project deletion or a later head
 * therefore cannot remove or mutate an already-created share snapshot.
 * `meta.json` is the commit marker and is written last; an existing snapshot
 * is verified and reused, never overwritten.
 */
export class ShareSnapshotStore {
  readonly root:string;
  constructor(projectRoot:string){
    this.root=resolve(projectRoot,'..','share-snapshots');
  }
  private directory(workId:string,revision:number){
    if(!workPattern.test(workId))throw new Error('无效的作品 ID');
    if(!Number.isSafeInteger(revision)||revision<1)throw new Error('无效的分享版本号');
    return join(this.root,workId,String(revision));
  }
  snapshotRef(workId:string,revision:number){
    this.directory(workId,revision);
    return shareSnapshotRef(workId,revision);
  }
  create(input:SnapshotInput){
    const directory=this.directory(input.workId,input.revision);
    const metaPath=join(directory,'meta.json');
    if(existsSync(metaPath))return this.read(input.workId,input.revision);
    // A previous process may have stopped before writing the commit marker.
    // Those files were never published; rebuild them from the committed source.
    if(existsSync(directory))rmSync(directory,{recursive:true,force:true});
    mkdirSync(directory,{recursive:true});
    const project=JSON.stringify(input.project,null,2);
    const v2=input.v2===undefined||input.v2===null?null:JSON.stringify(input.v2,null,2);
    const digest=digestOf(project,v2);
    const meta:ShareSnapshotMeta={
      format:'modra-share-snapshot',schemaVersion:1,
      workId:input.workId,revision:input.revision,
      projectFormat:input.projectFormat,createdAt:new Date().toISOString(),
      digest,v2Kind:v2===null?null:input.v2Kind??null
    };
    // Order matters: a crash before meta.json leaves an ignored partial
    // directory. A complete meta.json always points at complete files.
    writeAtomicFile(join(directory,'project.json'),project);
    if(v2!==null)writeAtomicFile(join(directory,'v2.json'),v2);
    writeAtomicFile(metaPath,JSON.stringify(meta,null,2));
    return this.read(input.workId,input.revision);
  }
  read(workId:string,revision:number):ShareSnapshot{
    const directory=this.directory(workId,revision);
    const metaPath=join(directory,'meta.json');
    if(!existsSync(metaPath))throw new Error('分享快照不存在');
    const meta=JSON.parse(readFileSync(metaPath,'utf8')) as ShareSnapshotMeta;
    if(meta.format!=='modra-share-snapshot'||meta.schemaVersion!==1||
      meta.workId!==workId||meta.revision!==revision||
      (meta.projectFormat!=='v1'&&meta.projectFormat!=='v2')||
      (meta.v2Kind!==null&&meta.v2Kind!=='native-branch'&&meta.v2Kind!=='migration-v2')||
      typeof meta.createdAt!=='string'||!Number.isFinite(Date.parse(meta.createdAt))||
      !/^[0-9a-f]{64}$/.test(meta.digest))
      throw new Error('分享快照元数据损坏');
    const projectPath=join(directory,'project.json');
    if(!existsSync(projectPath))throw new Error('分享快照缺少项目副本');
    const projectRaw=readFileSync(projectPath,'utf8');
    const project=JSON.parse(projectRaw) as Project;
    if(project.id!==workId||project.revision!==revision)
      throw new Error('分享快照项目副本与作品或版本不匹配');
    const v2Path=join(directory,'v2.json');
    const v2Raw=existsSync(v2Path)?readFileSync(v2Path,'utf8'):null;
    if((meta.v2Kind===null)!==(v2Raw===null))
      throw new Error('分享快照 v2 旁路标记不一致');
    if(digestOf(projectRaw,v2Raw)!==meta.digest)
      throw new Error('分享快照摘要不一致');
    return {
      workId,revision,projectFormat:meta.projectFormat,createdAt:meta.createdAt,
      digest:meta.digest,project,
      v2:v2Raw===null?null:JSON.parse(v2Raw) as InstanceBranch|unknown
    };
  }
}
