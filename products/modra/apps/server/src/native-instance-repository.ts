import {existsSync,mkdirSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import type {InstanceBranch,Project} from '@modra/shared';
import {ProjectRepository} from './repository.js';
import {nativeBranchFromProject,validateNativeBranch} from './native-instances.js';
import {afterRevisionCommit,planRevisionTravel,
  type RevisionHistory} from './version-travel.js';

export type InstanceVersion={
  revision:number;updatedAt:string;sceneCount:number;geometryCount:number;
  source:string;
};
type IndexedVersion=InstanceVersion&{sha256:string};
const digest=(content:string)=>createHash('sha256').update(content).digest('hex');

/** A separately versioned v2 branch inside a v1 project's directory.
 * Native instances are never flattened into project.json or a migration
 * sidecar. The head is the only published commit marker; previous versions
 * are immutable and can be restored into a new branch revision.
 */
export class NativeInstanceRepository extends ProjectRepository{
  private branchDir(id:string){
    // Verify the owning v1 project exists and its head remains consistent.
    this.get(id);
    return join(this.root,id,'native-instances');
  }
  private head(id:string){return join(this.branchDir(id),'current.json');}
  private snapshot(id:string,revision:number){
    return join(this.branchDir(id),'versions',revision+'.json');
  }
  private metadata(id:string,revision:number){
    return join(this.branchDir(id),'versions',revision+'.meta.json');
  }
  private parse(raw:string,id:string,revision?:number):InstanceBranch{
    const value=JSON.parse(raw) as InstanceBranch;
    if(value.format!=='modra-native-instances'||value.document?.schemaVersion!==2||
      value.document.metadata?.id!==id||
      (revision!==undefined&&value.document.metadata.revision!==revision))
      throw new Error('原生 v2 分支版本头或项目 ID 无效');
    return value;
  }
  private publish(id:string,branch:InstanceBranch,source:string){
    validateNativeBranch(branch);
    const revision=branch.document.metadata.revision;
    const root=this.branchDir(id);
    mkdirSync(join(root,'versions'),{recursive:true});
    const snapshot=this.snapshot(id,revision);
    const content=JSON.stringify(branch);
    this.atomicWrite(snapshot,content);
    this.atomicWrite(this.metadata(id,revision),JSON.stringify({
      revision,updatedAt:branch.document.metadata.updatedAt,
      sceneCount:branch.document.scene.length,
      geometryCount:branch.document.geometry.length,source,
      sha256:digest(content)
    } satisfies IndexedVersion));
    this.atomicWrite(this.head(id),content);
  }
  create(source:Project):InstanceBranch{
    const id=source.id;
    if(this.get(id).revision!==source.revision)
      throw new Error('项目版本已变化，不能从过期项目创建实例分支');
    if(existsSync(this.head(id)))
      throw new Error('原生实例分支已存在，请读取或继续编辑');
    const branch=nativeBranchFromProject(source);
    this.publish(id,branch,'fork-v1');
    return branch;
  }
  read(id:string):InstanceBranch{
    const head=this.head(id);
    if(!existsSync(head))throw new Error('原生实例分支不存在，请先创建');
    const branch=this.parse(readFileSync(head,'utf8'),id);
    const revision=branch.document.metadata.revision;
    if(!Number.isSafeInteger(revision)||revision<1)
      throw new Error('原生实例分支的版本号无效');
    const snapshot=this.snapshot(id,revision);
    if(!existsSync(snapshot))throw new Error('原生实例分支缺少已提交快照');
    const persisted=this.parse(readFileSync(snapshot,'utf8'),id,revision);
    if(JSON.stringify(branch)!==JSON.stringify(persisted))
      throw new Error('原生实例分支当前头与已提交快照不一致');
    this.verifyDigest(id,revision,JSON.stringify(persisted));
    validateNativeBranch(branch);
    return branch;
  }
  readVersion(id:string,revision:number):InstanceBranch{
    if(!Number.isSafeInteger(revision)||revision<1)throw new Error('无效的分支修订号');
    const current=this.read(id);
    if(revision>current.document.metadata.revision)
      throw new Error('分支版本尚未提交');
    const file=this.snapshot(id,revision);
    if(!existsSync(file))throw new Error('分支历史版本不存在');
    const content=readFileSync(file,'utf8');
    const branch=this.parse(content,id,revision);
    this.verifyDigest(id,revision,content);
    validateNativeBranch(branch);
    return branch;
  }
  private verifyDigest(id:string,revision:number,content:string){
    const file=this.metadata(id,revision);
    if(!existsSync(file))throw new Error('原生实例分支版本元数据不存在');
    const index=JSON.parse(readFileSync(file,'utf8')) as IndexedVersion;
    if(index.revision!==revision||index.sha256!==digest(content))
      throw new Error('原生实例分支历史快照摘要不一致');
  }
  commit(id:string,expectedRevision:number,candidate:InstanceBranch,source:string,
    history?:RevisionHistory):InstanceBranch{
    const previous=this.read(id);
    if(previous.document.metadata.revision!==expectedRevision)
      throw new Error('实例分支版本已变化，请刷新后重试');
    if(candidate.sourceRevision!==previous.sourceRevision||
      candidate.document.metadata.id!==id||
      candidate.document.metadata.revision!==expectedRevision)
      throw new Error('不能修改实例分支的来源版本或项目标识');
    const prepared=structuredClone(candidate);
    prepared.document.metadata.revision=expectedRevision+1;
    prepared.document.metadata.updatedAt=new Date().toISOString();
    // Older native branches inherited the source project's v1 stacks.
    // Drop them on the next commit; native history has one canonical owner.
    delete prepared.document.metadata.undoStack;
    delete prepared.document.metadata.redoStack;
    prepared.history=history??afterRevisionCommit(previous.history??{},expectedRevision);
    this.publish(id,prepared,source);
    return prepared;
  }
  restore(id:string,expectedRevision:number,targetRevision:number):InstanceBranch{
    const current=this.read(id);
    if(current.document.metadata.revision!==expectedRevision)
      throw new Error('实例分支版本已变化，请刷新后重试');
    const target=this.readVersion(id,targetRevision);
    target.document.metadata.revision=expectedRevision;
    target.document.metadata.createdAt=current.document.metadata.createdAt;
    return this.commit(id,expectedRevision,target,'restore');
  }
  travel(id:string,expectedRevision:number,direction:'undo'|'redo'):InstanceBranch{
    const current=this.read(id);
    if(current.document.metadata.revision!==expectedRevision)
      throw new Error('实例分支版本已变化，请刷新后重试');
    const {targetRevision,...history}=planRevisionTravel(
      current.history??{},expectedRevision,direction);
    const target=this.readVersion(id,targetRevision);
    target.document.metadata.revision=expectedRevision;
    target.document.metadata.createdAt=current.document.metadata.createdAt;
    return this.commit(id,expectedRevision,target,direction,history);
  }
  history(id:string,offset=0,limit=50):{total:number;items:InstanceVersion[]}{
    const head=this.read(id);
    const total=head.document.metadata.revision;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||
      limit<1||limit>100)throw new Error('历史分页参数无效');
    const items:InstanceVersion[]=[];
    for(let revision=total-offset;revision>0&&items.length<limit;revision--){
      const file=this.metadata(id,revision);
      if(!existsSync(file))throw new Error('分支历史元数据缺失：'+revision);
      const {sha256:_,...metadata}=JSON.parse(
        readFileSync(file,'utf8')) as IndexedVersion;
      if(metadata.revision!==revision)throw new Error('分支历史元数据损坏');
      items.push(metadata);
    }
    return {total,items};
  }
  drop(id:string,expectedRevision:number){
    if(this.read(id).document.metadata.revision!==expectedRevision)
      throw new Error('实例分支版本已变化，请刷新后重试');
    rmSync(this.branchDir(id),{recursive:true});
  }
}
