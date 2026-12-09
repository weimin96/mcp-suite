import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRepository} from './repository.js';
import {newProject} from './domain.js';

const temporary=(run:(repository:ProjectRepository,root:string)=>void)=>{
  const root=mkdtempSync(join(tmpdir(),'modra-store-'));
  try{run(new ProjectRepository(root),root);}
  finally{rmSync(root,{recursive:true,force:true});}
};

test('a revision is visible only after its head commit marker is published',()=>temporary((repo,root)=>{
  const project=newProject('initial');
  repo.save(project,'create');
  const candidate={...project,revision:2,name:'uncommitted'};
  const versions=join(root,project.id,'versions');
  writeFileSync(join(versions,'2.json'),JSON.stringify(candidate));
  writeFileSync(join(versions,'2.meta.json'),JSON.stringify({source:'interrupted'}));
  assert.equal(repo.get(project.id).revision,1);
  assert.deepEqual(repo.versions(project.id).map(version=>version.revision),[1]);
  assert.throws(()=>repo.getVersion(project.id,2),/尚未提交/);
  repo.save({...candidate,name:'actually committed'},'web');
  assert.equal(repo.get(project.id).name,'actually committed');
  assert.deepEqual(repo.versions(project.id).map(version=>version.revision),[2,1]);
}));

test('failure after writing the snapshot and metadata cannot advance project head',()=>temporary((repo,root)=>{
  const project=newProject('checkpoint');
  repo.save(project,'create');
  class InterruptedRepository extends ProjectRepository{
    protected override atomicWrite(path:string,content:string){
      if(path.endsWith('project.json'))throw new Error('injected storage failure');
      super.atomicWrite(path,content);
    }
  }
  const interrupted=new InterruptedRepository(root);
  assert.throws(()=>interrupted.save({...project,revision:2,name:'partial'},'test'),/injected storage failure/);
  assert.equal(repo.get(project.id).revision,1);
  assert.equal(repo.get(project.id).name,'checkpoint');
  const versions=join(root,project.id,'versions');
  assert.ok(existsSync(join(versions,'2.json')));
  repo.save({...project,revision:2,name:'recovered'},'recovery');
  assert.equal(repo.get(project.id).name,'recovered');
  assert.deepEqual(JSON.parse(readFileSync(join(versions,'2.meta.json'),'utf8')),{source:'recovery'});
}));

test('stale or corrupt project heads cannot silently overwrite committed revisions',()=>temporary((repo,root)=>{
  const project=newProject('valid');
  repo.save(project,'create');
  repo.save({...project,revision:2,name:'v2'},'test');
  assert.throws(()=>repo.save({...project,revision:2,name:'stale'},'test'),/版本已变化/);
  assert.equal(repo.get(project.id).name,'v2');
  const file=join(root,project.id,'project.json');
  writeFileSync(file,JSON.stringify({...project,revision:2,name:'corrupted'}));
  assert.throws(()=>repo.get(project.id),/快照不一致/);
  assert.throws(()=>repo.list(),/快照不一致/);
}));

