// Local-only acceptance using the same installer and SDK an operator receives.
import assert from 'node:assert/strict';
import {createPublicKey,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,chmod,rm,stat} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';
import {pluginManagementTag} from '@mcp-suite/plugin-sdk';

const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^MCP_|^COMPOSE_/.test(name)));
const run=(bin,args,options={})=>execFileSync(bin,args,{encoding:'utf8',timeout:240000,stdio:'pipe',env,...options});
export const docker=(args,input)=>run('docker',args,{input}).trim();

export function localEndpoint(){
  // DOCKER_CONTEXT takes precedence over DOCKER_HOST in the Docker CLI.
  const endpoint=(!env.DOCKER_CONTEXT&&env.DOCKER_HOST)||docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
  assert.match(endpoint,/^unix:\/\/\//,'delivery smoke requires a local Docker socket');
  return endpoint;
}

export async function deliveryFixture(plugin,mode,{output,prepared}={}){
  localEndpoint();
  const managed=mode!=='build',desktop=mode==='build-managed-desktop';
  const project='mcp-delivery-'+randomBytes(8).toString('hex');
  const dir=await mkdtemp(join(tmpdir(),project+'-')),bundle=join(output??dir,'bundle'),root=join(dir,'install');
  const controlEnv={...env,MCP_CONTROL_INSTALL_DIR:root,MCP_CONTROL_COMPOSE_PROJECT:project};
  const compose=(...args)=>run('docker',['compose','-p',project,'--project-directory',root,'--env-file',join(root,'.env'),'-f',join(root,'compose.yml'),...args]);
  const install=(...args)=>run('sh',[join(bundle,'install.sh'),...args],{cwd:bundle,env:controlEnv});
  const admin=randomBytes(32).toString('base64url'),master=randomBytes(32).toString('hex');
  const signing=prepared?{publicKey:createPublicKey(prepared.publicKey)}:generateKeyPairSync('ed25519');
  const privateKey=signing.privateKey?.export({type:'pkcs8',format:'pem'});
  const signedPackage=manifest=>createReleasePackage(manifest,privateKey).envelope;
  const server=createServer().listen(0,'127.0.0.1');await once(server,'listening');
  const port=server.address().port;await new Promise(r=>server.close(r));
  const origin='http://127.0.0.1:'+port;
  const tags=new Set();
  const delivery=fileURLToPath(new URL('./plugin-delivery.mjs',import.meta.url));
  async function pack(...images){
    if(!prepared)run(process.execPath,[delivery,mode,bundle,...images],
      {stdio:'inherit',env:{...env,MCP_CONTROL_ADMIN_TOKEN:'do-not-package-me'}});
    run(process.execPath,[delivery,'verify',bundle],{stdio:'inherit'});
    const composeBytes=await readFile(join(bundle,'compose.yml'));
    assert.ok(composeBytes.includes('${MCP_CONTROL_ADMIN_TOKEN:?')&&!composeBytes.includes('do-not-package-me')&&!composeBytes.includes(dir));
    const {services}=JSON.parse(composeBytes);
    assert.deepEqual(Object.keys(services).sort(),managed?['control-plane','runner']:['control-plane']);
    const control=services['control-plane'];
    assert.match(control.image,/^mcp-suite\/control-plane:(managed-)?offline-[0-9a-f]{24}$/);
    assert.ok(!tags.has(control.image),'an upgrade must retain the previous image tag');
    tags.add(control.image);
    assert.equal(control.pull_policy,'never');
    assert.ok(!control.volumes.some(v=>v.target==='/var/run/docker.sock'));
    if(managed){
      assert.equal(control.network_mode,desktop?'bridge':'host');
      assert.equal(services.runner.image,control.image);
      assert.equal(services.runner.pull_policy,'never');
      assert.equal(services.runner.network_mode,'none');
      assert.ok(services.runner.volumes.some(v=>v.type==='bind'&&v.target==='/var/run/docker.sock'&&!v.bind.create_host_path));
    }
    return composeBytes;
  }
  async function build(...images){
    const composeBytes=await pack(...images);
    const keys=generateKeyPairSync('ed25519'),pub=keys.publicKey.export({type:'spki',format:'pem'}).toString();
    const payload=Buffer.from(JSON.stringify({customer:'Delivery fixture',installationId:project,issuedAt:new Date(Date.now()-1000).toISOString(),
      expiresAt:new Date(Date.now()+3600000).toISOString(),entitlements:[plugin]}));
    const license={payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};
    const vars=['MCP_CONTROL_PORT='+port,'MCP_CONTROL_ADMIN_TOKEN='+admin,'MCP_CONTROL_PLUGIN_MASTER_KEY='+master,
      'MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS='+JSON.stringify([signing.publicKey.export({type:'spki',format:'der'}).toString('base64')]),
      'MCP_CONTROL_INSTALLATION_ID='+project,'MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY="'+pub.replace(/\n/g,'\\n')+'"'];
    if(managed){
      // The target must not require an extra unbundled docker:cli image.
      // On Desktop the mounted socket belongs to a separate Linux VM.
      const gid=process.platform==='linux'?String((await stat('/var/run/docker.sock')).gid):
        docker(['run','--rm','--pull','never','--network','none','--mount','type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock,readonly',
          '--entrypoint','sh','docker:29-cli','-c','stat -c %g /var/run/docker.sock']);
      assert.match(gid,/^\d+$/);vars.push('MCP_CONTROL_DOCKER_GID='+gid);
    }
    await mkdir(root,{mode:0o700});
    await writeFile(join(root,'.env'),vars.join('\n')+'\n',{mode:0o600});
    await writeFile(join(root,'license.json'),JSON.stringify(license),{mode:0o644});await chmod(join(root,'license.json'),0o644);
    return composeBytes;
  }
  async function api(path,method='GET',body,status=200){
    const expected=method!=='GET'&&path.startsWith('plugins/'+plugin+'/')?await api('plugins/'+plugin):undefined;
    const response=await fetch(origin+'/api/admin/'+path,{method,redirect:'error',signal:AbortSignal.timeout(180000),
      // Synchronous Compose stop/start blocks the event loop; a pooled socket
      // can still point to the old PID. Never retry a mutation after restart.
      headers:{connection:'close',authorization:'Bearer '+admin,'content-type':'application/json',...(expected&&{'If-Match':pluginManagementTag(expected)})},
      body:body===undefined?undefined:JSON.stringify(body)});
    const data=await response.json();
    assert.equal(response.status,status,path+': '+(data.error??data.status??response.status));return data;
  }
  async function cleanup(){
    if(existsSync(join(root,'compose.yml')))compose('down','-v');
    for(const tag of tags)if(docker(['image','ls','-q',tag]))docker(['image','rm',tag]);
    await rm(dir,{recursive:true,force:true});
  }
  return {dir,bundle,root,project,origin,api,build,pack,install,compose,cleanup,signedPackage,privateKey,admin};
}
