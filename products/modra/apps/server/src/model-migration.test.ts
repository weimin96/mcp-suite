import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createObject} from '@modra/shared';
import {newProject} from './domain.js';
import {ProjectRepository} from './repository.js';
import {restoreLegacyProject} from './model-document.js';

function fixture(run:(repository:ProjectRepository,dir:string)=>void){
  const directory=mkdtempSync(join(tmpdir(),'modra-v2-migration-'));
  try{run(new ProjectRepository(directory),directory);}
  finally{rmSync(directory,{recursive:true,force:true});}
}

test('v2 migration sidecar is reproducible and never changes canonical project head or history',()=>fixture((repo,dir)=>{
  const project=newProject('checkpoint');
  const source=createObject('profile','shared source');
  const target=createObject('extrusion','dependent');
  target.profileRef=source.id;
  const cutter=createObject('cylinder','suppressed cutter');
  target.modifiers=[{
    id:crypto.randomUUID(),toolId:cutter.id,operation:'subtract',enabled:false
  }];
  project.objects.push(source,target,cutter);
  repo.save(project,'create');
  const second=structuredClone(project);
  second.revision=2;second.name='version 2';
  repo.save(second,'edit');
  const beforeHead=readFileSync(join(dir,project.id,'project.json'),'utf8');
  const beforeV1=readFileSync(join(dir,project.id,'versions','1.json'),'utf8');
  const envelope=repo.migrateVersionV2(project.id,1);
  assert.equal(envelope.format,'modra-model-document');
  assert.equal(envelope.schemaVersion,2);
  assert.equal(envelope.projectId,project.id);
  assert.equal(envelope.revision,1);
  assert.deepEqual(restoreLegacyProject(envelope.document),project);
  assert.deepEqual(repo.readVersionV2(project.id,1),envelope);
  assert.deepEqual(repo.migrateVersionV2(project.id,1),envelope,'idempotent');
  assert.equal(repo.get(project.id).revision,2);
  assert.equal(repo.versions(project.id).length,2);
  assert.equal(readFileSync(join(dir,project.id,'project.json'),'utf8'),beforeHead);
  assert.equal(readFileSync(join(dir,project.id,'versions','1.json'),'utf8'),beforeV1);
  const secondEnvelope=repo.migrateVersionV2(project.id,2);
  assert.equal(secondEnvelope.revision,2);
  assert.deepEqual(restoreLegacyProject(secondEnvelope.document),second);
  assert.equal(repo.rollbackVersionV2(project.id,1).removed,true);
  assert.throws(()=>repo.readVersionV2(project.id,1),/尚未生成/);
  assert.equal(repo.readVersionV2(project.id,2).revision,2);
  assert.deepEqual(repo.getVersion(project.id,1),project);
  assert.equal(repo.get(project.id).revision,2);
}));

test('v2 migration rejects tampering with source or migrated content and supports explicit rollback',()=>fixture((repo,dir)=>{
  const project=newProject('checksums');
  repo.save(project,'create');
  repo.migrateVersionV2(project.id,1);
  const location=join(dir,project.id,'versions','1.v2.json');
  const envelope=JSON.parse(readFileSync(location,'utf8'));
  envelope.document.scene[0].color='#000000';
  writeFileSync(location,JSON.stringify(envelope));
  assert.throws(()=>repo.readVersionV2(project.id,1),/校验失败|快照不一致/);
  assert.throws(()=>repo.migrateVersionV2(project.id,1),/校验失败/);
  // An intentionally corrupt sidecar can still be removed, with v1 untouched.
  assert.equal(repo.rollbackVersionV2(project.id,1).removed,true);
  assert.equal(existsSync(location),false);
  repo.migrateVersionV2(project.id,1);
  const v1=join(dir,project.id,'versions','1.json');
  const corrupted=JSON.parse(readFileSync(v1,'utf8'));
  corrupted.name='unauthorized edit';
  writeFileSync(v1,JSON.stringify(corrupted));
  assert.throws(()=>repo.readVersionV2(project.id,1),/校验失败|快照不一致/);
  assert.throws(()=>repo.get(project.id),/快照不一致/,
    'tampered v1 head must fail validation');
}));

test('failed sidecar write never advances the current project revision',()=>fixture((repo,dir)=>{
  const project=newProject('interruption');
  repo.save(project,'create');
  class FailingRepository extends ProjectRepository{
    protected override atomicWrite(path:string,content:string){
      if(path.endsWith('.v2.json'))throw new Error('injected storage fault');
      return super.atomicWrite(path,content);
    }
  }
  const failing=new FailingRepository(dir);
  assert.throws(()=>failing.migrateVersionV2(project.id,1),/injected storage fault/);
  assert.equal(repo.get(project.id).revision,1);
  assert.equal(existsSync(join(dir,project.id,'versions','1.v2.json')),false);
  assert.throws(()=>repo.rollbackVersionV2(project.id,1),/没有需要回滚/);
}));
