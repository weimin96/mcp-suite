import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';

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
