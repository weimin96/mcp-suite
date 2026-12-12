// Builds and installs a real offline bundle into a unique temporary Compose project.
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
const dir=await mkdtemp(join(tmpdir(),'mcp-offline-smoke-'));
const bundle=join(dir,'bundle'),root=join(dir,'install'),project='mcp-offline-fixture-'+randomBytes(5).toString('hex');
const tag='mcp-suite/control-plane:offline';
const run=(bin,args,options={})=>execFileSync(bin,args,{encoding:'utf8',timeout:240000,stdio:'pipe',...options});
let original;
try{original=run('docker',['image','inspect','--format','{{.Id}}',tag]).trim();}catch{}
if(original){await rm(dir,{recursive:true,force:true});throw Error('Fixture refuses to overwrite an existing offline image tag');}
const admin=randomBytes(32).toString('base64url'),master=randomBytes(32).toString('hex'),installationId=project;
const portServer=createServer();portServer.listen(0,'127.0.0.1');await once(portServer,'listening');
const port=portServer.address().port;await new Promise(r=>portServer.close(r));
const keys=generateKeyPairSync('ed25519'),pub=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const payload=Buffer.from(JSON.stringify({customer:'Fixture',installationId,issuedAt:new Date(Date.now()-1000).toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString(),entitlements:['fixture.offline']}));
const license={payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};
const signingKeys=generateKeyPairSync('ed25519');
const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
const signedPackage=async manifest=>{
 const staging=join(dir,'release');await mkdir(staging);await mkdir(join(staging,'package'));await writeFile(join(staging,'package','plugin-manifest.json'),JSON.stringify(manifest));
 const archive=execFileSync('tar',['--format','ustar','-czf','-','-C',staging,'package']);
 const digest=createHash('sha256').update(archive).digest('hex');
 return {package:archive.toString('base64'),signature:sign(null,Buffer.from(canonical({manifest,digest})),signingKeys.privateKey).toString('base64'),publicKey:signingKeys.publicKey.export({type:'spki',format:'pem'}).toString()};
};
const env={...process.env,MCP_CONTROL_INSTALL_DIR:root,MCP_CONTROL_COMPOSE_PROJECT:project};
function install(...args){return run('sh',[join(bundle,'install.sh'),...args],{cwd:bundle,env});}
function compose(...args){return run('docker',['compose','-p',project,'--project-directory',root,'--env-file',join(root,'.env'),'-f',join(root,'compose.yml'),...args]);}
async function api(path,method='GET',body){
 const response=await fetch('http://127.0.0.1:'+port+'/api/admin/'+path,{method,headers:{authorization:'Bearer '+admin,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
 assert.ok(response.ok,await response.clone().text());return response.json();
}
try{
  console.log('Building offline image archive');
  run(process.execPath,['scripts/plugin-delivery.mjs','build',bundle],{stdio:'inherit'});
  run(process.execPath,['scripts/plugin-delivery.mjs','verify',bundle],{stdio:'inherit'});
  await mkdir(root,{mode:0o700});
  await writeFile(join(root,'.env'),[
    'MCP_CONTROL_PORT='+port,
    'MCP_CONTROL_ADMIN_TOKEN='+admin,
    'MCP_CONTROL_PLUGIN_MASTER_KEY='+master,
    'MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='+JSON.stringify([signingKeys.publicKey.export({type:'spki',format:'der'}).toString('base64')]),
    'MCP_CONTROL_INSTALLATION_ID='+installationId,
    'MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY="'+pub.replace(/\n/g,'\\n')+'"'
  ].join('\n')+'\n',{mode:0o600});
  await writeFile(join(root,'license.json'),JSON.stringify(license),{mode:0o644});await chmod(join(root,'license.json'),0o644);
  // Corrupt only a copy of the checksum-protected script, prove verify fails, then restore.
  const composeBytes=await readFile(join(bundle,'compose.yml'));
  await writeFile(join(bundle,'compose.yml'),Buffer.concat([composeBytes,Buffer.from('\n# tamper\n')]));
  assert.throws(()=>run(process.execPath,['scripts/plugin-delivery.mjs','verify',bundle]));
  await writeFile(join(bundle,'compose.yml'),composeBytes);
  install('install');
  assert.equal((await api('plugin-license')).mode,'licensed');
  await api('plugin-packages','POST',{package:await signedPackage({schemaVersion:1,id:'fixture.offline',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'remote',url:'https://fixture.invalid/mcp'}})});
  console.log('PASS offline install and signed customer license');
  const backup=join(dir,'backup.sqlite');
  install('backup',backup);
  const db=new DatabaseSync(backup,{readOnly:true});try{
    assert.equal(db.prepare('SELECT id FROM mcp_plugins').get().id,'fixture.offline');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
  install('upgrade');
  assert.ok((await readdir(root)).some(name=>name.startsWith('control-before-upgrade-')));
  assert.equal((await api('plugins'))[0].manifest.id,'fixture.offline');
  install('uninstall');
  const volume=project+'_control-data';
  assert.equal(run('docker',['volume','inspect','--format','{{.Name}}',volume]).trim(),volume);
  compose('up','-d','--wait','--wait-timeout','60');
  assert.equal((await api('plugins'))[0].manifest.id,'fixture.offline');
  console.log('PASS consistent snapshot, upgrade, uninstall retention, reinstallation and license state');
}finally{
  try{compose('down','-v');}catch{}
  try{run('docker',['image','rm',tag]);}catch{}
  await rm(dir,{recursive:true,force:true});
}
