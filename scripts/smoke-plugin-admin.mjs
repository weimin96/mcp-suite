import * as sdk from '../packages/plugin-sdk/src/index.mjs';
// A disposable real control plane and isolated browser profile; no user data.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes,sign,createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const dir=await mkdtemp(join(tmpdir(),'mcp-admin-smoke-'));
const session='mcp-admin-fixture-'+randomBytes(6).toString('hex');
const token=randomBytes(32).toString('hex');
const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const now=Date.now();
const envelope=(issuedAt,expiresAt)=>{const payload=Buffer.from(JSON.stringify({customer:'Fixture',installationId:session,issuedAt:new Date(issuedAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),entitlements:['fixture.admin','fixture.call-target','fixture.lease-source','fixture.retained','fixture.package']}));return {payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};};
const old=envelope(now-3000,now+3600000),next=envelope(now-1000,now+7200000);
const file=join(dir,'renew.json');await writeFile(file,JSON.stringify(next),{mode:0o600});
const packageDir=join(dir,'package');await mkdir(packageDir);
await writeFile(join(packageDir,'plugin-manifest.json'),JSON.stringify({schemaVersion:1,id:'fixture.package',version:'1.0.0',name:'压缩包验收插件',capabilities:['mcp'],runtime:{kind:'container',image:'fixture/image@sha256:'+'a'.repeat(64),port:8080}}));
const signingKey=join(dir,'fixture-signing.pem');await writeFile(signingKey,keys.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
const packageFile=join(dir,'fixture.mcpplug');
execFileSync(process.execPath,['packages/plugin-sdk/src/cli.mjs','pack',join(packageDir,'plugin-manifest.json'),signingKey,packageFile],{stdio:'ignore'});
const archiveRoot=join(dir,'archives');await mkdir(archiveRoot,{mode:0o700});
const archived=Buffer.from('fixture archive verification');const archiveRef='fixture-backup.tar';await writeFile(join(archiveRoot,archiveRef),archived,{mode:0o600});
const env={PATH:process.env.PATH,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'};
const browser=(...args)=>execFileSync('agent-browser',args,{encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe'],env:{...process.env,...env}}).trim();
const dockerSocket=execFileSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8'}).trim();
const entries=[{id:'fixture.admin',name:'管理验收插件',version:'1.0.0',capabilities:['mcp'],digest:'1'.repeat(64)},{id:'fixture.admin',name:'管理验收插件',version:'1.1.0',capabilities:['mcp'],digest:'2'.repeat(64)},{id:'fixture.catalog-web',name:'Web fixture',version:'1.0.0',capabilities:['app'],digest:'3'.repeat(64)}];
const upstreamToken=randomBytes(32).toString('hex');
const registry=spawn(process.execPath,['--input-type=module','-e',`
  import {startPlugin,z} from '@mcp-suite/plugin-sdk';
  import {createServer} from 'node:http';
  const runtime=await startPlugin({name:'lease-source',version:'1.0.0',port:0,token:process.env.FIXTURE_TOKEN,register(server){
    server.registerTool('echo',{inputSchema:z.object({})},async()=>({content:[{type:'text',text:'ok'}]}));
  }});
  const entries=${JSON.stringify(entries)};
  const server=createServer((req,res)=>{
    if(req.url!=='/index.json'){res.writeHead(404);res.end();return;}
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({schemaVersion:1,entries}));
  });
  server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port,origin:runtime.origin})));
`],{stdio:['ignore','pipe','pipe'],env:{PATH:process.env.PATH,FIXTURE_TOKEN:upstreamToken}});
let registryOutput='';registry.stdout.on('data',b=>registryOutput+=b);
for(let i=0;i<100&&!registryOutput.includes('\n')&&registry.exitCode===null;i++)await sleep(100);
if(!registryOutput.includes('\n')){registry.kill();throw Error('registry fixture did not start');}
const {port:registryPort,origin:probeOrigin}=JSON.parse(registryOutput);
let output='',origin;
const child=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:join(dir,'control.sqlite'),MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([keys.publicKey.export({type:'spki',format:'der'}).toString('base64')]),MCP_CONTROL_ARCHIVE_DIR:archiveRoot,MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:dockerSocket,MCP_CONTROL_PLUGIN_LICENSE:JSON.stringify(old),MCP_CONTROL_PLUGIN_REGISTRY_URL:'http://127.0.0.1:'+registryPort,MCP_CONTROL_INSTALLATION_ID:session,MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY:publicKey},stdio:['ignore','pipe','pipe']});
child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
try{
 for(let i=0;i<100;i++){const m=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);if(m){origin=m[1];break;}await sleep(100);}
 assert.ok(origin,'control plane did not start');
 const api=async(path,method='GET',body)=>{
   const target=method!=='GET'&&/^plugins\/([a-z0-9._-]+)(?:\/|$)/.exec(path);
   const headers={authorization:'Bearer '+token,'content-type':'application/json'};
   if(target)headers['If-Match']=sdk.pluginManagementTag(await (await api('plugins/'+target[1])).json());
   return fetch(origin+'/api/admin/'+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
 };
 const r=await api('plugins','POST',{schemaVersion:1,id:'fixture.admin',version:'1.0.0',name:'管理验收插件',capabilities:['mcp'],permissions:{calls:['fixture.call-target']},runtime:{kind:'container',image:'node:22-bookworm',port:8080}});
 assert.equal(r.status,201);
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.call-target',version:'1.0.0',name:'调用目标',capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:1/mcp'}})).status,201);
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.retained',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'node:22-bookworm',port:8080},resources:{services:['postgres']}})).status,201);
 for(let i=0;i<100;i++){const r=await (await api('plugins/fixture.retained')).json();if(r.observedState==='stopped')break;await sleep(100);}
 const retained=await api('plugins/fixture.retained/resources/postgres','PUT',{endpoint:'postgresql://fixture@db.example:5432/fixture',credential:'fixture-only'});
 assert.equal(retained.status,200,await retained.clone().text());const resourceId=(await retained.json()).resourceId;
 for(let i=0;i<100;i++){const r=await (await api('plugins/fixture.retained')).json();if(r.observedState==='stopped')break;await sleep(100);}
 const unregistered=await api('plugins/fixture.retained','DELETE');assert.equal(unregistered.status,204,await unregistered.clone().text());
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.lease-source',version:'1.0.0',name:'租约验收插件',capabilities:['mcp'],permissions:{calls:['fixture.call-target']},runtime:{kind:'remote',url:probeOrigin+'/mcp',healthUrl:probeOrigin+'/health'},config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]})).status,201);
 assert.equal((await api('plugins/fixture.lease-source/config','PUT',{values:{MCP_UPSTREAM_TOKEN:upstreamToken}})).status,200);
 assert.equal((await api('plugins/fixture.lease-source/desired-state','PUT',{desiredState:'enabled'})).status,200);
 browser('open',origin+'/admin/plugins');
 browser('fill','#token',token);browser('click','#login button');
 browser('wait','[data-part=detail] .plugin-monitor');
 browser('wait','--text','Web fixture');
 const count=()=>JSON.parse(browser('eval','document.querySelectorAll(".plugin-market-row").length'));
 const expectCount=n=>{browser("wait","--fn",'document.querySelectorAll(".plugin-market-row").length==='+n);assert.equal(count(),n);};
 expectCount(2);
 assert.equal(JSON.parse(browser('eval','document.querySelector(".plugin-market-row select").options.length')),2);
 browser('fill','[data-part=catalog-search]','Web fixture');expectCount(1);
 browser('find','role','button','click','--name','清除搜索','--exact');
 browser('wait','--fn','document.querySelectorAll(".plugin-market-row").length===2');
 browser('select','[data-part=catalog-installed]','update');expectCount(1);
 browser('select','[data-part=catalog-installed]','new');expectCount(1);
 browser('select','[data-part=catalog-category]','mcp');expectCount(0);
 browser('select','[data-part=catalog-category]','app');expectCount(1);
 browser('wait','.plugin-call-grants');
 assert.equal(browser('get','value','[aria-label="凭据模式"]'),'workload');
 browser('click','.plugin-call-grants>button');
 browser('wait','--text','工作负载必须明确授权工具');
 browser('fill','[aria-label="工具范围"]','echo');browser('select','[aria-label="授权有效期"]','3600');
 browser('click','.plugin-call-grants>button');
 browser('wait','--text','工作负载授权已创建');
 const managed=(await (await api('plugin-call-grants')).json())[0];
 assert.equal(managed.mode,'workload');
 assert.deepEqual(managed.tools,['echo']);
 assert.equal(browser('get','count','[aria-label="调用密钥"]'),'0');
 assert.equal((await api('plugin-call-grants/'+managed.id,'DELETE')).status,200);
 browser('select','[aria-label="凭据模式"]','direct');
 browser('click','.plugin-call-grants>button');
 browser('wait','--text','调用密钥（仅显示一次）');
 const scoped=(await (await api('plugin-call-grants')).json()).find(g=>g.mode==='direct'&&!g.revokedAt);assert.deepEqual(scoped.tools,['echo']);assert.ok(Date.parse(scoped.expiresAt)>Date.now());
 browser('click','.plugin-runtime-history summary');browser('wait','--text','签发调用授权');
 console.log('PASS real browser: grouped catalog versions, search, filters and scoped workload/direct call grants');
 browser('click','.plugin-monitor button:first-of-type');
 browser('wait','--text','未创建');
 browser('upload','[data-part=license-file]',file);
 browser('click','[data-part=license-renew] button');
 browser('wait','--text','许可已更新');
 assert.equal((await (await api('plugin-license')).json()).expiresAt,new Date(now+7200000).toISOString());
 browser('click','.plugin-monitor button:last-of-type');
 browser('wait','--text','插件容器不存在');
 browser('set','viewport','390','844');
 const narrow=JSON.parse(browser('eval','({width:document.documentElement.scrollWidth,viewport:innerWidth,monitor:!!document.querySelector(".plugin-monitor"),renew:!!document.querySelector("[data-part=license-renew]:not([hidden])")})'));
 assert.ok(narrow.monitor&&narrow.renew);assert.ok(narrow.width<=narrow.viewport+1,JSON.stringify(narrow));
 console.log('PASS real browser: login, metrics, signed renewal, logs and mobile layout');
 browser('set','viewport','1280','900');
 browser('click','[data-part=retained-panel] summary');
 browser('wait','[aria-label="归档编号"]');
 browser('fill','[aria-label="归档编号"]',archiveRef);
 browser('fill','[aria-label="归档摘要"]',createHash('sha256').update(archived).digest('hex'));
 browser('fill','[aria-label="归档大小"]',String(archived.length));
 browser('click','[data-part=retained-list] form button');
 browser('wait','--text','尚未校验实际归档文件');
 browser('click','[data-part=retained-list] button');
 browser('wait','--text','最近摘要校验');
 const receipts=(await (await api('plugin-resources?state=retained')).json()).resources;
 assert.ok(receipts.find(r=>r.resourceId===resourceId)?.archiveVerifiedAt);
 browser('find','role','button','click','--name','租约验收插件');
 browser('wait','[aria-label="凭据模式"]');
 browser('select','[aria-label="凭据模式"]','lease');
 browser('click','.plugin-call-grants>button');
 browser('wait','--text','租约模式必须明确授权工具');
 browser('fill','[aria-label="工具范围"]','echo');
 browser('click','.plugin-call-grants>button');
 browser('wait','--text','登记凭据（仅显示一次，用于换取短期调用租约）');
 const enrolled=(await (await api('plugin-call-grants')).json()).find(g=>g.sourceId==='fixture.lease-source');
 assert.equal(enrolled.mode,'lease');assert.deepEqual(enrolled.tools,['echo']);
 browser('upload','[data-part=signed-file]',packageFile);
 browser('click','[data-part=signed-import] button');
 browser('wait','--text','已导入 fixture.package');
 const installed=(await (await api('plugins')).json()).find(p=>p.manifest.id==='fixture.package');
 assert.equal(installed.manifest.version,'1.0.0');assert.equal(installed.desiredState,'disabled');
 console.log('PASS browser .mcpplug upload, signature admission and disabled registration');
 console.log('PASS real browser: retained archive registration and verification, lease mode validation and enrollment');
}finally{
 try{browser('close')}catch{}
 if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('close',r)),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
 if(registry.exitCode===null){registry.kill('SIGTERM');await Promise.race([new Promise(r=>registry.once('close',r)),sleep(2000)]);}
 await rm(dir,{recursive:true,force:true});
}
