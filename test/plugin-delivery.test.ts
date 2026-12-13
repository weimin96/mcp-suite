import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {checkNativeKit} from '../scripts/managed-delivery-kit.mjs';

test('native gate refuses mismatched architectures, duplicate candidates and a Desktop daemon',()=>{
  const {publicKey}=generateKeyPairSync('ed25519');
  const kit={
    schemaVersion:1,project:'mcp-delivery-'+'a'.repeat(16),
    publicKey:publicKey.export({type:'spki',format:'pem'}),
    images:['1','2'].map(n=>({imageId:'sha256:'+n.repeat(64),platform:'linux/arm64'})),
  };
  const check=(input:typeof kit)=>checkNativeKit(input,'linux/arm64','6.12.0-arm64','Debian');
  check(kit);
  assert.throws(()=>checkNativeKit(kit,'linux/amd64','6.12.0-amd64','Debian'),/architecture/);
  assert.throws(()=>checkNativeKit(kit,'linux/arm64','6.12.0-linuxkit','Linux'),/Desktop/);
  assert.throws(()=>checkNativeKit(kit,'linux/arm64','6.12.0-arm64','Docker Desktop'),/Desktop/);
  assert.throws(()=>check({...kit,images:[kit.images[0],kit.images[0]]}));
  assert.throws(()=>check({...kit,images:[kit.images[0],{...kit.images[1],platform:'linux/amd64'}]}),/architecture/);
});

test('built cold backup entry executes its command, never reports an invalid invocation as success',t=>{
  const out=mkdtempSync(join(tmpdir(),'mcp-delivery-build-'));
  t.after(()=>rmSync(out,{recursive:true,force:true}));
  execFileSync(resolve('node_modules/.bin/tsup'),['--config','tsup.config.ts','--out-dir',out],
    {cwd:'apps/control-plane',stdio:'pipe',timeout:30000});
  const cli=join(out,'plugin-data-backup.js');
  const usage=spawnSync(process.execPath,[cli],{encoding:'utf8',timeout:10000});
  assert.equal(usage.status,1);
  assert.match(usage.stderr,/用法：plugin-data-backup/);
  const link=join(out,'backup-alias.js');
  symlinkSync(cli,link);
  const linked=spawnSync(process.execPath,[link],{encoding:'utf8',timeout:10000});
  assert.equal(linked.status,1);
  assert.match(linked.stderr,/用法：plugin-data-backup/);
  for(const action of ['backup','restore','restore-portable']){
    const refused=spawnSync(process.execPath,[cli,action,'not-absolute','fixture.data',out],{encoding:'utf8',timeout:10000});
    assert.equal(refused.status,1);
    assert.match(refused.stderr,/绝对数据库路径/);
  }
  execFileSync(process.execPath,['--input-type=module','-e',
    'const lib=await import('+JSON.stringify(pathToFileURL(cli).href)+');if(typeof lib.pluginDataBackup!=="function") process.exit(1)'],
    {stdio:'pipe',timeout:10000});
});
