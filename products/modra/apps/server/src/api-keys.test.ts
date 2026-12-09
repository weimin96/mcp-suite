import {test} from 'node:test';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ApiKeyRepository} from './api-keys.js';

test('API keys are stored as hashes and own stable isolated spaces',()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-api-keys-'));
  try{
    const file=join(root,'api-keys.json');
    const repository=new ApiKeyRepository(file);
    const created=repository.create('  Platform A  ');
    assert.match(created.key,/^mcpctl_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.record.name,'Platform A');
    const spaceId=repository.authenticate(created.key)!.spaceId;
    assert.notEqual(spaceId,created.record.id);
    assert.deepEqual(created.record.grants,['modra']);
    assert.equal(repository.authenticate(created.key,'cesium'),null);
    assert.equal(repository.matchesSession(created.record.id,spaceId),true);
    assert.equal(repository.matchesSession(created.record.id,created.record.id),false);
    const persisted=readFileSync(file,'utf8');
    assert.equal(persisted.includes(created.key),false);
    assert.equal(repository.list()[0].keyHint,created.record.keyHint);
    assert.equal('spaceId' in repository.list()[0],false);
    assert.equal('keyHash' in repository.list()[0],false);

    const rotated=repository.rotate(created.record.id);
    assert.notEqual(rotated.record.id,created.record.id);
    assert.deepEqual(repository.authenticate(rotated.key),{
      id:rotated.record.id,spaceId
    });
    assert.equal(repository.authenticate(created.key),null);
    assert.equal(repository.isActive(created.record.id),false);
    assert.equal(repository.isActive(rotated.record.id),true);
    assert.equal(repository.listCustomers().length,1);
    assert.equal(repository.listCustomers()[0].id,spaceId);
    assert.equal(repository.listCustomers()[0].name,'Platform A');
    assert.equal(repository.listCustomers()[0].enabled,true);
    assert.equal(repository.customerSpace(spaceId),spaceId);

    repository.disable(rotated.record.id);
    assert.equal(repository.authenticate(rotated.key),null);
    assert.equal(repository.isActive(rotated.record.id),false);
    assert.equal(repository.listCustomers()[0].enabled,false);
    assert.equal(repository.disable(rotated.record.id).enabled,false);
    assert.throws(()=>repository.rotate(rotated.record.id),/已禁用/);
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});

test('corrupt API key registry fails closed instead of being overwritten',()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-api-keys-corrupt-'));
  try{
    const file=join(root,'api-keys.json');
    const repository=new ApiKeyRepository(file);
    repository.create('valid');
    const original=readFileSync(file,'utf8');
    // Preserve a malformed registry to ensure a future process cannot reset
    // credentials or silently attach a new key to an unknown data space.
    writeFileSync(file,'{}');
    assert.throws(()=>new ApiKeyRepository(file),/格式无效/);
    assert.equal(readFileSync(file,'utf8'),'{}');
    assert.notEqual(original,'{}');
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});

test('v1 registries retain exact previously assigned spaces and do not gain a map grant',()=>{
  const root=mkdtempSync(join(tmpdir(),'modra-keys-upgrade-'));
  try{
    const file=join(root,'registry.json'),id=randomUUID(),spaceId=randomUUID();
    const oldKey='modra_sk_'+randomBytes(32).toString('base64url');
    writeFileSync(file,JSON.stringify({version:1,keys:[{id,spaceId,name:'old',enabled:true,
      keyHash:createHash('sha256').update(oldKey).digest('hex'),keyHint:'modra_sk_••••'+oldKey.slice(-4),
      createdAt:new Date().toISOString()}]}));
    const r=new ApiKeyRepository(file);
    assert.deepEqual(r.authenticate(oldKey),{id,spaceId});
    assert.equal(r.authenticate(oldKey,'cesium'),null);
    assert.deepEqual(r.list()[0].grants,['modra']);
    assert.throws(()=>r.setGrants(id,['modra','cesium']),/轮换/);
    assert.equal(JSON.parse(readFileSync(file,'utf8')).version,1);
    const next=r.rotate(id);
    r.setGrants(next.record.id,['cesium','openlayers']);
    const restored=new ApiKeyRepository(file);
    assert.equal(restored.authenticate(oldKey),null);
    assert.equal(restored.authenticate(next.key),null);
    assert.equal(restored.matchesSession(next.record.id,spaceId),false);
    assert.equal(restored.authenticate(next.key,'cesium')?.spaceId,spaceId);
    assert.equal(restored.authenticate(next.key,'openlayers')?.spaceId,spaceId);
    assert.equal(JSON.parse(readFileSync(file,'utf8')).version,2);
    const payload=JSON.parse(readFileSync(file,'utf8'));
    delete payload.keys[0].grants;
    writeFileSync(file,JSON.stringify(payload));
    assert.throws(()=>new ApiKeyRepository(file),/无效/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
