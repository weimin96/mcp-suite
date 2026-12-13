// Split the publisher from the offline Linux acceptance target. The test kit
// is trusted like the checkout itself; never execute a kit from a third party.
import assert from 'node:assert/strict';
import {createPublicKey} from 'node:crypto';
import {copyFile,readFile,writeFile,stat} from 'node:fs/promises';
import {release} from 'node:os';
import {join} from 'node:path';
import {packOfflinePlugin} from '@mcp-suite/plugin-sdk/offline';
import {docker,localEndpoint} from './delivery-fixture.mjs';

export const kitImage=(dir,index)=>join(dir,'release-'+index+'.mcpoffline');

export async function writeKit(dir,project,privateKey,manifests){
  const publicKey=createPublicKey(privateKey).export({type:'spki',format:'pem'});
  const images=[];
  for(const manifest of manifests){
    const {imageId,platform}=await packOfflinePlugin(manifest,privateKey,kitImage(dir,images.length));
    images.push({imageId,platform});
  }
  assert.equal(images[0].platform,images[1].platform);
  // Only the publisher needs npm dependencies. Ship a self-contained probe,
  // separate from the platform archive, runnable with plain Node on target.
  const {build}=await import('tsup');
  const scripts=join(dir,'scripts');
  await build({
    config:false,entry:['scripts/smoke-plugin-managed-delivery.mjs'],outDir:scripts,
    outExtension:()=>({js:'.mjs'}),format:['esm'],platform:'node',target:'node22',
    splitting:false,noExternal:[/^(?!tsup$)/],external:['tsup'],silent:true,
    banner:{js:'import {createRequire as createNodeRequire} from "node:module"; const require=createNodeRequire(import.meta.url);'},
  });
  await copyFile('scripts/plugin-delivery.mjs',join(scripts,'plugin-delivery.mjs'));
  // Write last. License, administrator and data keys are generated on target;
  // the publisher's private key is never persisted or sent there.
  await writeFile(join(dir,'kit.json'),JSON.stringify({schemaVersion:1,project,publicKey,images})+'\n',{mode:0o600,flag:'wx'});
}

export function checkNativeKit(kit,platform,kernel,os){
  assert.equal(kit.schemaVersion,1);
  assert.match(kit.project,/^mcp-delivery-[a-f0-9]{16}$/);
  assert.match(kit.publicKey,/^-----BEGIN PUBLIC KEY-----/);
  assert.equal(createPublicKey(kit.publicKey).asymmetricKeyType,'ed25519');
  assert.match(platform,/^linux\/(arm64|amd64)$/);
  assert.doesNotMatch(kernel+' '+os,/linuxkit|docker desktop/i,'native acceptance cannot use a Desktop daemon');
  assert.ok(Array.isArray(kit.images)&&kit.images.length===2);
  for(const image of kit.images){
    assert.match(image.imageId,/^sha256:[a-f0-9]{64}$/);
    assert.equal(image.platform,platform,'kit and Docker Engine must target the same architecture');
  }
  assert.notEqual(kit.images[0].imageId,kit.images[1].imageId);
}

export async function readNativeKit(dir){
  assert.equal(process.platform,'linux','--from requires a disposable Linux VM or host');
  assert.match(localEndpoint(),/^unix:\/\/\/(?:var\/)?run\/docker\.sock$/);
  assert.ok((await stat('/var/run/docker.sock')).isSocket());
  const kit=JSON.parse(await readFile(join(dir,'kit.json'),'utf8'));
  const platform=docker(['version','--format','{{.Server.Os}}/{{.Server.Arch}}']);
  const kernel=docker(['info','--format','{{.KernelVersion}}']);
  const os=docker(['info','--format','{{.OperatingSystem}}']);
  assert.equal(kernel,release(),'daemon must run on the local guest kernel');
  checkNativeKit(kit,platform,kernel,os);
  // docker load installs public base tags as well as the unique test image.
  // Require an entirely empty target rather than risking an existing install.
  for(const args of [['ps','-aq'],['volume','ls','-q'],['image','ls','-aq']]){
    assert.ok(!docker(args),'--from requires a fresh Docker daemon without containers, images or volumes');
  }
  console.log('Native Linux acceptance:',os,kernel,platform,'Docker',docker(['version','--format','{{.Server.Version}}']),
    'Compose',docker(['compose','version','--short']));
  return kit;
}
