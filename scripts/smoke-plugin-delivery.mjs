// Delivery is tested only inside a fresh, fixture-owned Compose project.
import assert from 'node:assert/strict';
import {writeFile,readFile,readdir,rename,stat,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {deliveryFixture,docker} from './delivery-fixture.mjs';

const {dir,bundle,root,project,api,build,pack,install,compose,cleanup,signedPackage}=await deliveryFixture('fixture.offline','build');
try{
  const composeBytes=await build();
  // Both verifiers reject changes before installation starts.
  await writeFile(join(bundle,'compose.yml'),Buffer.concat([composeBytes,Buffer.from('\n# tamper\n')]));
  assert.throws(()=>execFileSync(process.execPath,['scripts/plugin-delivery.mjs','verify',bundle],{stdio:'pipe'}),/SHA-256/);
  assert.throws(()=>install('install'),/Checksum mismatch: compose.yml/);
  await writeFile(join(bundle,'compose.yml'),composeBytes);
  // A signed license for a different installation must not leave services running.
  const initialEnv=await readFile(join(root,'.env'),'utf8');
  await writeFile(join(root,'.env'),initialEnv.replace('ID='+project,'ID=wrong-id'));
  assert.throws(()=>install('install'),/License verification failed/);
  assert.equal(compose('ps','--status','running','-q').trim(),'');
  await writeFile(join(root,'.env'),initialEnv);
  install('start');
  assert.equal((await api('plugin-license')).mode,'licensed');
  await api('plugin-packages','POST',{package:signedPackage({schemaVersion:1,id:'fixture.offline',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'https://fixture.invalid/mcp'}})},201);
  console.log('PASS offline install and signed customer license');
  const backup=join(dir,'backup.sqlite');
  install('backup',backup);
  assert.equal((await stat(backup)).mode&0o777,0o600);
  assert.throws(()=>install('backup',backup),/Backup target already exists/);
  const dangling=join(dir,'alias.sqlite');
  await symlink(join(dir,'missing.sqlite'),dangling);
  assert.throws(()=>install('backup',dangling),/Backup target already exists/);
  const db=new DatabaseSync(backup,{readOnly:true});try{
    assert.equal(db.prepare('SELECT id FROM mcp_plugins').get().id,'fixture.offline');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
  await rename(bundle,join(dir,'previous-bundle'));
  const next=await pack();
  install('upgrade');
  assert.deepEqual(await readFile(join(root,'compose.yml.previous')),composeBytes);
  assert.deepEqual(await readFile(join(root,'compose.yml')),next);
  const installed=compose('ps','-q','control-plane').trim();
  assert.equal(docker(['inspect','--format','{{.Config.Image}}',installed]),JSON.parse(next).services['control-plane'].image);
  assert.ok(docker(['image','ls','-q',JSON.parse(composeBytes).services['control-plane'].image]));
  assert.ok((await readdir(root)).some(name=>name.startsWith('control-before-upgrade-')));
  assert.equal((await api('plugins'))[0].manifest.id,'fixture.offline');
  install('uninstall');
  const volume=project+'_control-data';
  assert.equal(docker(['volume','inspect','--format','{{.Name}}',volume]).trim(),volume);
  install('start');
  assert.equal((await api('plugins'))[0].manifest.id,'fixture.offline');
  console.log('PASS consistent snapshot, upgrade, uninstall retention, reinstallation and license state');
}finally{
  await cleanup();
}
