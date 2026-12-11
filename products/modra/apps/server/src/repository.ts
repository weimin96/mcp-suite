import {readFileSync,mkdirSync,readdirSync,existsSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Project,VersionSummary} from '@modra/shared';
import {normalizeProject,restoreLegacyProject} from './model-document.js';
import {publishRevision,writeAtomicFile} from './revision-files.js';

type MigrationEnvelope={
  format:'modra-model-document';schemaVersion:2;
  projectId:string;revision:number;
  sourceDigest:string;documentDigest:string;
  document:ReturnType<typeof normalizeProject>;
};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
type PrimaryMarker=
  |{format:'modra-primary-v1'}
  |{format:'modra-primary-v2';sourceRevision:number;sourceDigest:string;activatedAt:string};

// Single-node, one-writer snapshot store. project.json is the sole commit
// marker: immutable revision data and metadata are written *before* the head.
// A crash before the final rename leaves an ignored orphan, not a partial
// committed revision. Files are fsynced before the rename.
export class ProjectRepository {
  constructor(readonly root:string=resolve(process.cwd(),'../../data/projects')){
    mkdirSync(root,{recursive:true});
  }
  private directory(id:string){
    if(!/^[0-9a-f-]{36}$/.test(id)) throw new Error('无效的项目 ID');
    return join(this.root,id);
  }
  protected atomicWrite(path:string,content:string|Uint8Array) {
    writeAtomicFile(path,content);
  }
  private snapshotPath(id:string,revision:number){
    return join(this.directory(id),'versions',revision+'.json');
  }
  private v2Path(id:string,revision:number){
    return join(this.directory(id),'versions',revision+'.v2.json');
  }
  private primaryPath(id:string){
    return join(this.directory(id),'primary-format.json');
  }
  private ifcPath(id:string,digest:string,extension:'ifc'|'json'|'meta.json'){
    if(!/^[0-9a-f]{64}$/.test(digest))throw new Error('无效的 IFC 参考模型内容摘要');
    return join(this.directory(id),'ifc',digest+'.'+extension);
  }
  /** Store exact source bytes and the validated parse by content digest. The
   * project snapshot refers to this immutable record; it never stores bytes or
   * an alternate mutable head. */
  saveIfcReference(id:string,digest:string,source:Uint8Array,document:string,metaDocument:string){
    const actual=createHash('sha256').update(source).digest('hex');
    if(actual!==digest)throw new Error('IFC 参考模型源文件摘要不匹配');
    this.get(id);
    mkdirSync(join(this.directory(id),'ifc'),{recursive:true});
    const sourcePath=this.ifcPath(id,digest,'ifc');
    const documentPath=this.ifcPath(id,digest,'json');
    const metaPath=this.ifcPath(id,digest,'meta.json');
    const keep=(path:string,content:string|Uint8Array)=>{
      if(!existsSync(path)){this.atomicWrite(path,content);return;}
      const previous=readFileSync(path);
      const next=typeof content==='string'?Buffer.from(content,'utf8'):Buffer.from(content);
      if(!previous.equals(next))throw new Error('相同 IFC 内容已存在不同的解析或源文件记录');
    };
    keep(sourcePath,source);
    keep(documentPath,document);
    keep(metaPath,metaDocument);
  }
  readIfcReferenceSource(id:string,digest:string,byteLength:number):Buffer{
    this.get(id);
    const path=this.ifcPath(id,digest,'ifc');
    if(!existsSync(path))throw new Error('IFC 参考模型源文件不存在');
    const source=readFileSync(path);
    if(source.length!==byteLength||
      createHash('sha256').update(source).digest('hex')!==digest)
      throw new Error('IFC 参考模型源文件校验失败');
    return source;
  }
  readIfcReferenceDocument(id:string,digest:string){
    this.get(id);
    const path=this.ifcPath(id,digest,'json');
    if(!existsSync(path))throw new Error('IFC 参考模型网格文件不存在');
    return readFileSync(path,'utf8');
  }
  readIfcReferenceMeta(id:string,digest:string){
    this.get(id);
    const path=this.ifcPath(id,digest,'meta.json');
    if(!existsSync(path))throw new Error('IFC 参考模型索引文件不存在');
    return readFileSync(path,'utf8');
  }
  /** This atomically published pointer selects the authoritative model store.
   * Legacy snapshots and native revisions remain immutable on both sides.
   * A v1 write by an older server while v2 was active must fail closed.
   */
  primaryMode(id:string):'v1'|'v2'{
    return this.readPrimary(id).format;
  }
  readPrimary(id:string){
    const project=this.readCurrent(id);
    return {project,format:this.primaryFormat(project)};
  }
  private primaryFormat(source:Project):'v1'|'v2'{
    const file=this.primaryPath(source.id);
    if(!existsSync(file))return 'v1';
    const marker=JSON.parse(readFileSync(file,'utf8')) as PrimaryMarker;
    if(marker.format==='modra-primary-v1')return 'v1';
    if(marker.format!=='modra-primary-v2'||
      !Number.isSafeInteger(marker.sourceRevision)||
      marker.sourceRevision!==source.revision||marker.sourceDigest!==digest(source))
      throw new Error('主格式指针与旧项目快照不一致，禁止继续写入；请检查是否由旧版程序修改');
    return 'v2';
  }
  activatePrimaryV2(id:string,expectedSourceRevision:number){
    const {project,format}=this.readPrimary(id);
    if(format!=='v1')throw new Error('项目已经使用 v2 主格式');
    if(project.revision!==expectedSourceRevision)
      throw new Error('v1 版本已变化，必须先重新迁移原生分支');
    const marker:PrimaryMarker={
      format:'modra-primary-v2',sourceRevision:project.revision,
      sourceDigest:digest(project),activatedAt:new Date().toISOString()
    };
    this.atomicWrite(this.primaryPath(id),JSON.stringify(marker));
  }
  rollbackPrimaryV1(id:string){
    if(this.primaryMode(id)!=='v2')throw new Error('当前项目未启用 v2 主格式');
    this.atomicWrite(this.primaryPath(id),JSON.stringify({
      format:'modra-primary-v1'
    } satisfies PrimaryMarker));
  }
  private readCurrent(id:string):Project{
    const file=join(this.directory(id),'project.json');
    if(!existsSync(file))throw new Error('项目不存在');
    const project=JSON.parse(readFileSync(file,'utf8')) as Project;
    if(project.id!==id||!Number.isSafeInteger(project.revision)||project.revision<1)
      throw new Error('项目当前版本标记已损坏');
    const snapshot=this.snapshotPath(id,project.revision);
    if(!existsSync(snapshot))throw new Error('项目提交不完整：当前版本快照不存在');
    // Compare canonical data rather than formatting. Legacy on-disk files
    // may use different JSON indentation.
    const content=JSON.parse(readFileSync(snapshot,'utf8')) as Project;
    if(JSON.stringify(content)!==JSON.stringify(project))
      throw new Error('项目当前版本与版本快照不一致，请检查文件存储');
    return project;
  }
  list():Project[] {
    return readdirSync(this.root,{withFileTypes:true})
      .filter(f=>f.isDirectory())
      .flatMap(f=>{
        const file=join(this.root,f.name,'project.json');
        return existsSync(file)?[this.readCurrent(f.name)]:[];
      })
      .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  get(id:string):Project {
    return this.readCurrent(id);
  }
  getVersion(id:string,revision:number):Project {
    if(!Number.isSafeInteger(revision)||revision<1)throw new Error('无效的版本号');
    return this.readVersion(this.get(id),revision);
  }
  private readVersion(head:Project,revision:number):Project{
    if(revision===head.revision)return head;
    const file=this.snapshotPath(head.id,revision);
    if(!existsSync(file))throw new Error('版本不存在');
    if(revision>head.revision)throw new Error('版本尚未提交');
    const snapshot=JSON.parse(readFileSync(file,'utf8')) as Project;
    if(snapshot.id!==head.id||snapshot.revision!==revision)throw new Error('项目历史快照与版本号不一致');
    return snapshot;
  }
  /** Reversible opt-in v2 sidecar. project.json and committed v1 history are
   * never overwritten, so old server binaries can continue reading the same
   * project. A sidecar is valid only for the exact committed v1 revision.
   */
  migrateVersionV2(id:string,revision:number):MigrationEnvelope{
    const original=this.getVersion(id,revision);
    const document=normalizeProject(original);
    if(!isDeepStrictEqual(restoreLegacyProject(document),original))
      throw new Error('v2 迁移校验失败：原项目无法无损还原');
    const envelope:MigrationEnvelope={
      format:'modra-model-document',schemaVersion:2,projectId:id,revision,
      sourceDigest:digest(original),documentDigest:digest(document),document
    };
    const target=this.v2Path(id,revision);
    if(existsSync(target)){
      const previous=this.readVersionV2(id,revision);
      if(previous.sourceDigest!==envelope.sourceDigest||
        previous.documentDigest!==envelope.documentDigest)
        throw new Error('已存在不同内容的 v2 迁移文件，请先明确回滚该迁移');
      return previous;
    }
    this.atomicWrite(target,JSON.stringify(envelope,null,2));
    return this.readVersionV2(id,revision);
  }
  readVersionV2(id:string,revision:number):MigrationEnvelope{
    const original=this.getVersion(id,revision);
    const file=this.v2Path(id,revision);
    if(!existsSync(file))throw new Error('此版本尚未生成 v2 迁移文件');
    return this.readVersionV2Envelope(original,file,id,revision);
  }
  /** Read a migration sidecar only when it exists; used by immutable share
   * snapshots so an un-migrated v1 revision stays a v1-only snapshot. */
  readVersionV2Optional(id:string,revision:number):MigrationEnvelope|null{
    const original=this.getVersion(id,revision);
    const file=this.v2Path(id,revision);
    return existsSync(file)?this.readVersionV2Envelope(original,file,id,revision):null;
  }
  private readVersionV2Envelope(original:Project,file:string,id:string,revision:number):MigrationEnvelope{
    const value=JSON.parse(readFileSync(file,'utf8')) as MigrationEnvelope;
    if(value.format!=='modra-model-document'||value.schemaVersion!==2||
      value.projectId!==id||value.revision!==revision||
      value.document?.schemaVersion!==2||
      value.document.metadata?.id!==id||
      value.document.metadata?.revision!==revision)
      throw new Error('v2 迁移文件的格式、项目 ID 或版本号无效');
    if(value.sourceDigest!==digest(original)||
      value.documentDigest!==digest(value.document)||
      !isDeepStrictEqual(restoreLegacyProject(value.document),original))
      throw new Error('v2 迁移文件校验失败：摘要或版本快照不匹配');
    return value;
  }
  rollbackVersionV2(id:string,revision:number){
    this.getVersion(id,revision);
    const file=this.v2Path(id,revision);
    if(!existsSync(file))throw new Error('此版本没有需要回滚的 v2 迁移');
    rmSync(file);
    return {projectId:id,revision,removed:true};
  }
  save(project:Project,source:string) {
    const dir=this.directory(project.id);
    mkdirSync(join(dir,'versions'),{recursive:true});
    const head=join(dir,'project.json');
    if(existsSync(head)){
      const {project:committed,format}=this.readPrimary(project.id);
      if(format==='v2')throw new Error('v2 已是项目权威格式；旧版项目不可写入，请使用原生实例命令');
      if(project.revision!==committed.revision+1)
        throw new Error('项目版本已变化，请重新加载后操作');
    }else if(project.revision!==1){
      throw new Error('首次保存项目时版本号必须为 1');
    }
    const payload=JSON.stringify(project,null,2);
    publishRevision({head,snapshot:this.snapshotPath(project.id,project.revision),
      metadata:join(dir,'versions',project.revision+'.meta.json')},
      payload,JSON.stringify({source}),(path,content)=>this.atomicWrite(path,content));
  }
  versions(id:string):VersionSummary[]{
    const current=this.get(id);
    return Array.from({length:current.revision},(_,i)=>current.revision-i).map(revision=>{
      const snapshot=this.readVersion(current,revision);
      const meta=join(this.directory(id),'versions',revision+'.meta.json');
      const source=existsSync(meta)?JSON.parse(readFileSync(meta,'utf8')).source:'unknown';
      return {revision,updatedAt:snapshot.updatedAt,objectCount:snapshot.objects.length,source};
    });
  }
  delete(id:string) {
    this.get(id);
    rmSync(this.directory(id),{recursive:true,force:true});
  }
}
