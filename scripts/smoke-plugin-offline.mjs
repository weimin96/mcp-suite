// Real offline import + signed update proof; disposable DB, fixture-owned images and containers.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {createReadStream,statSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {request as unixRequest} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {packOfflinePlugin} from '../packages/plugin-sdk/src/offline.mjs';
import {pluginManagementTag} from '../packages/plugin-sdk/src/index.mjs';
const token=randomBytes(32).toString('hex'),fixture=randomBytes(8).toString('hex'),id='fixture.offline';
const dir=await mkdtemp('/tmp/mcp-offline-test-'),runnerDir=await mkdtemp('/tmp/mcp-offline-r-');
const socket=join(runnerDir,'r.sock'),dbPath=join(dir,'control.sqlite'),staging=join(dir,'staging');
const docker=(args)=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000}).trim();
const host=docker(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
const platform=docker(['version','--format','{{.Server.Os}}/{{.Server.Arch}}']);
const pair=generateKeyPairSync('ed25519'),key=pair.privateKey.export({type:'pkcs8',format:'pem'});
const trusted=JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
const images=[],tags=[],children=[];
let owner,base;
function launch(entry,env,pattern){
 const child=spawn(process.execPath,[entry],{env:{PATH:process.env.PATH,...env},stdio:['ignore','pipe','pipe']});
 children.push(child);let log='';
 child.stdout.on('data',v=>log+=v);child.stderr.on('data',v=>log+=v);
 return (async()=>{for(let i=0;i<150;i++){const match=pattern.exec(log);if(match)return match;if(child.exitCode!==null)break;await sleep(100);}throw Error('Fixture startup failed: '+log);})();
}
const admin=async(path,method='GET',body,status=200)=>{
 const snapshot=method!=='GET'&&path.startsWith('plugins/'+id)?await admin('plugins/'+id):undefined;
 const r=await fetch(base+'/api/admin/'+path,{method,headers:{authorization:'Bearer '+token,...(snapshot&&{'If-Match':pluginManagementTag(snapshot)}),...(body===undefined?{}:{'content-type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(180000)});
 const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));return data;
};
async function upload(path,credential=token){
 const r=await fetch(base+'/api/admin/plugin-packages/offline',{method:'POST',headers:{authorization:'Bearer '+credential,'content-type':'application/vnd.mcp-suite.offline','content-length':String(statSync(path).size)},body:createReadStream(path),duplex:'half',signal:AbortSignal.timeout(180000)});
 return {status:r.status,body:await r.json()};
}
async function wait(state){
 for(let i=0;i<160;i++){const r=await admin('plugins/'+id);if(r.observedState===state)return r;await sleep(200);}
 throw Error('Plugin state timeout '+JSON.stringify(await admin('plugins/'+id)));
}
async function invoke(key,expected){
 const client=new Client({name:'offline-fixture',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
 const transport=new StreamableHTTPClientTransport(new URL(base+'/mcp/'+id),{requestInit:{headers:{authorization:'Bearer '+key}}});
 try{await client.connect(transport,{timeout:10000});const result=await client.callTool({name:'version',arguments:{}},undefined,{timeout:10000});assert.equal(result.content[0].text,expected);}
 finally{await transport.terminateSession().catch(()=>{});await client.close();}
}
function absent(image){try{docker(['image','inspect',image]);return false;}catch{return true;}}
function removeFixtureImage(image){
 // Never remove a base image or an image created by another project.
 assert.equal(docker(['image','inspect','--format','{{index .Config.Labels "io.mcp-suite.test.offline"}}',image]),fixture);
 docker(['image','rm',image]);
}
try{
 assert.ok(['linux/amd64','linux/arm64'].includes(platform));
 await writeFile(join(dir,'server.go'),`package main
import("encoding/json";"net/http";"os")
func main(){
 http.HandleFunc("/health",func(w http.ResponseWriter,r *http.Request){w.Write([]byte("ok"))})
 http.HandleFunc("/mcp",func(w http.ResponseWriter,r *http.Request){
  if r.Method!="POST"{w.WriteHeader(405);return}
  var q map[string]any; if json.NewDecoder(r.Body).Decode(&q)!=nil {w.WriteHeader(400);return}
  if q["id"]==nil{w.WriteHeader(202);return}
  var result any
  switch q["method"]{
   case "initialize": result=map[string]any{"protocolVersion":"2025-11-25","capabilities":map[string]any{"tools":map[string]any{}},"serverInfo":map[string]any{"name":"offline","version":"1"}}
   case "tools/list": result=map[string]any{"tools":[]any{map[string]any{"name":"version","inputSchema":map[string]any{"type":"object"}}}}
   default: result=map[string]any{"content":[]any{map[string]any{"type":"text","text":os.Getenv("VERSION")}}}
  }
  w.Header().Set("Content-Type","application/json");json.NewEncoder(w).Encode(map[string]any{"jsonrpc":"2.0","id":q["id"],"result":result})
 })
 http.ListenAndServe(":8080",nil)
}`);
 execFileSync('go',['build','-trimpath','-o',join(dir,'server'),join(dir,'server.go')],{env:{...process.env,GOOS:'linux',GOARCH:platform.split('/')[1],CGO_ENABLED:'0',GO111MODULE:'off'},timeout:120000,stdio:'inherit'});
 await writeFile(join(dir,'Dockerfile'),`FROM scratch\nCOPY server /server\nARG VERSION\nENV VERSION=$VERSION\nLABEL io.mcp-suite.test.offline="${fixture}"\nUSER 65534:65534\nCMD ["/server"]\n`);
 for(const version of ['1.0.0','1.1.0']){
  const tag='mcp-suite-offline-test:'+fixture+'-'+version;tags.push(tag);
  docker(['build','--pull=false','--build-arg','VERSION='+version,'-t',tag,dir]);
  const original=docker(['image','inspect','--format','{{.Id}}',tag]);
  const manifest={schemaVersion:1,id,version,capabilities:['mcp'],runtime:{kind:'container',image:tag,port:8080,healthPath:'/health'}};
  let packed;
  if(version==='1.0.0'){
   const descriptor=join(dir,'manifest.json'),signer=join(dir,'fixture.pem');
   await writeFile(descriptor,JSON.stringify(manifest));await writeFile(signer,key,{mode:0o600});
   packed=JSON.parse(execFileSync(process.execPath,['packages/plugin-sdk/src/cli.mjs','pack-offline',descriptor,signer,join(dir,version+'.mcpoffline')],{encoding:'utf8',timeout:120000}));
  }else packed=await packOfflinePlugin(manifest,key,join(dir,version+'.mcpoffline'));images.push(packed.imageId);
  removeFixtureImage(tag);
  assert.ok(absent(original)&&absent(packed.imageId),'fixture image must be absent before offline upload');
 }
 const env={MCP_CONTROL_SQLITE_PATH:dbPath,MCP_CONTROL_RUNNER_SOCKET:socket,MCP_CONTROL_OFFLINE_BUNDLE_DIR:staging,MCP_CONTROL_PLUGIN_OFFLINE:'1',MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:trusted};
 await launch('apps/control-plane/dist/plugin-runner.js',{...env,MCP_CONTROL_PLUGIN_DOCKER_HOST:host},/Plugin Runner ready/);
 base=(await launch('apps/control-plane/dist/main.js',{...env,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:'unix:///unavailable-control.sock'},/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/))[1];
 const first=join(dir,'1.0.0.mcpoffline');
 const corrupted=Buffer.from(await readFile(first));corrupted[corrupted.length-1]^=1;
 const bad=join(dir,'tampered.mcpoffline');await writeFile(bad,corrupted);
 assert.equal((await upload(first,'invalid')).status,401);
 const rejected=await upload(bad);
 assert.equal(rejected.status,400,JSON.stringify(rejected));assert.match(rejected.body.error,/摘要/);
 assert.ok(absent(images[0]));
 assert.equal((await admin('plugins')).some(p=>p.manifest.id===id),false);
 assert.deepEqual(await readdir(staging),[]);
 const result=await upload(first);
 assert.equal(result.status,201,JSON.stringify(result));assert.equal(result.body.imageId,images[0]);assert.equal(result.body.alreadyPresent,false);
 assert.ok(!absent(images[0]));
 const repeated=await upload(first);assert.equal(repeated.status,200,JSON.stringify(repeated));assert.equal(repeated.body.alreadyPresent,true);
 const db=new DatabaseSync(dbPath,{readOnly:true});try{owner=String(db.prepare('SELECT runtime_owner FROM mcp_plugins WHERE id=?').get(id).runtime_owner);assert.ok(db.prepare('SELECT length(package) AS bytes FROM mcp_plugin_releases WHERE plugin_id=?').get(id).bytes<16384);}finally{db.close();}
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});await wait('ready');
 const grant=await admin('plugin-keys','POST',{name:'offline proof',grants:[id]},201);
 await invoke(grant.key,'1.0.0');
 console.log('PASS signed offline upload: absent image loaded, duplicate idempotent, metadata-only SQLite, actual MCP call');
 const second=join(dir,'1.1.0.mcpoffline');
 if(process.env.MCP_SMOKE_OFFLINE_BROWSER==='1'){
  const session='mcp-offline-browser-'+fixture;
  const browser=(...args)=>execFileSync('agent-browser',args,{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe'],env:{...process.env,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'}});
  try{
   browser('open',base+'/admin/plugins');browser('fill','#token',token);browser('click','#login button');
   browser('wait','[data-part=signed-file]');browser('upload','[data-part=signed-file]',second);
   browser('click','[data-part=signed-import] button');browser('wait','--text','已导入 '+id+' · 1.1.0');
   console.log('PASS real browser uploads full offline bundle');
  }finally{try{browser('close');}catch{}}
 }else{const r=await upload(second);assert.equal(r.status,201,JSON.stringify(r));}
 assert.ok(!absent(images[1]));
 const upgraded=await admin('plugins/'+id+'/releases/upgrade','POST',{version:'1.1.0',confirmBackwardCompatible:true});
 assert.equal(upgraded.status,'succeeded',JSON.stringify(upgraded));await invoke(grant.key,'1.1.0');
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');
 await admin('plugins/'+id+'/releases/rollback','POST');await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'enabled'});await wait('ready');await invoke(grant.key,'1.0.0');
 await admin('plugins/'+id+'/desired-state','PUT',{desiredState:'disabled'});await wait('stopped');
 assert.deepEqual(await readdir(staging),[]);
 console.log('PASS full offline version update and rollback without registry, staging cleaned');
 const invalid=await new Promise((resolve,reject)=>{const q=unixRequest({socketPath:socket,path:'/v1/operation',method:'POST',headers:{'content-type':'application/json'}},r=>{r.resume();r.on('end',()=>resolve(r.statusCode));});q.on('error',reject);q.end(JSON.stringify({method:'importOffline',args:{slot:'../../etc/passwd'}}));});
 assert.equal(invalid,400);
}finally{
 for(const child of children.reverse())if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('close',r)),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
 if(owner&&/^[a-f0-9]{32}$/.test(owner))for(const item of docker(['ps','-aq','--filter','label=io.mcp-suite.runtime.owner='+owner]).split(/\s+/).filter(Boolean))try{docker(['rm','-f',item]);}catch{}
 for(const image of [...tags,...images])if(!absent(image))try{removeFixtureImage(image);}catch{}
 await rm(dir,{recursive:true,force:true});await rm(runnerDir,{recursive:true,force:true});
}
