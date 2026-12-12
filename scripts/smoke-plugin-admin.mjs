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
const envelope=(issuedAt,expiresAt)=>{const payload=Buffer.from(JSON.stringify({customer:'Fixture',installationId:session,issuedAt:new Date(issuedAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),entitlements:['fixture.admin','fixture.call-target','fixture.lease-source','fixture.retained']}));return {payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};};
const old=envelope(now-3000,now+3600000),next=envelope(now-1000,now+7200000);
const file=join(dir,'renew.json');await writeFile(file,JSON.stringify(next),{mode:0o600});
const archiveRoot=join(dir,'archives');await mkdir(archiveRoot,{mode:0o700});
const archived=Buffer.from('fixture archive verification');const archiveRef='fixture-backup.tar';await writeFile(join(archiveRoot,archiveRef),archived,{mode:0o600});
const env={PATH:process.env.PATH,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'};
const browser=(...args)=>execFileSync('agent-browser',args,{encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe'],env:{...process.env,...env}}).trim();
const dockerSocket=execFileSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8'}).trim();
const entries=[{id:'fixture.admin',name:'管理验收插件',version:'1.0.0',capabilities:['mcp'],digest:'1'.repeat(64)},{id:'fixture.admin',name:'管理验收插件',version:'1.1.0',capabilities:['mcp'],digest:'2'.repeat(64)},{id:'fixture.catalog-web',name:'Web fixture',version:'1.0.0',capabilities:['app'],digest:'3'.repeat(64)}];
const registry=spawn(process.execPath,['-e',`const entries=${JSON.stringify(entries)};const server=require('node:http').createServer((req,res)=>{if(req.url==='/health'){res.end('ok');return;}if(req.url!=='/index.json'){res.writeHead(404);res.end();return;}res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({schemaVersion:1,entries}));});server.listen(0,'127.0.0.1',()=>console.log(server.address().port));`],{stdio:['ignore','pipe','pipe']});
let registryOutput='';registry.stdout.on('data',b=>registryOutput+=b);
for(let i=0;i<50&&!/^\d+\n$/.test(registryOutput);i++)await sleep(100);
assert.match(registryOutput,/^\d+\n$/);const registryPort=Number(registryOutput);
let output='',origin;
const child=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:join(dir,'control.sqlite'),MCP_CONTROL_ARCHIVE_DIR:archiveRoot,MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:dockerSocket,MCP_CONTROL_PLUGIN_LICENSE:JSON.stringify(old),MCP_CONTROL_PLUGIN_REGISTRY_URL:'http://127.0.0.1:'+registryPort,MCP_CONTROL_INSTALLATION_ID:session,MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY:publicKey},stdio:['ignore','pipe','pipe']});
child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
try{
 for(let i=0;i<100;i++){const m=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);if(m){origin=m[1];break;}await sleep(100);}
 assert.ok(origin,'control plane did not start');
 const api=async(path,method='GET',body)=>fetch(origin+'/api/admin/'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const r=await api('plugins','POST',{schemaVersion:1,id:'fixture.admin',version:'1.0.0',name:'管理验收插件',capabilities:['mcp'],permissions:{calls:['fixture.call-target']},runtime:{kind:'container',image:'node:22-bookworm',port:8080}});
 assert.equal(r.status,201);
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.call-target',version:'1.0.0',name:'调用目标',capabilities:['mcp'],runtime:{kind:'remote',url:'http://127.0.0.1:1/mcp'}})).status,201);
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.retained',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'node:22-bookworm',port:8080},resources:{services:['postgres']}})).status,201);
 for(let i=0;i<100;i++){const r=await (await api('plugins/fixture.retained')).json();if(r.observedState==='stopped')break;await sleep(100);}
 const retained=await api('plugins/fixture.retained/resources/postgres','PUT',{endpoint:'postgresql://fixture@db.example:5432/fixture',credential:'fixture-only'});
 assert.equal(retained.status,200,await retained.clone().text());const resourceId=(await retained.json()).resourceId;
 for(let i=0;i<100;i++){const r=await (await api('plugins/fixture.retained')).json();if(r.observedState==='stopped')break;await sleep(100);}
 const unregistered=await api('plugins/fixture.retained','DELETE');assert.equal(unregistered.status,204,await unregistered.clone().text());
 assert.equal((await api('plugins','POST',{schemaVersion:1,id:'fixture.lease-source',version:'1.0.0',name:'租约验收插件',capabilities:['mcp'],permissions:{calls:['fixture.call-target']},runtime:{kind:'remote',url:'http://127.0.0.1:'+registryPort+'/health'}})).status,201);
 assert.equal((await api('plugins/fixture.lease-source/desired-state','PUT',{desiredState:'enabled'})).status,200);
 browser('open',origin+'/admin/plugins');
 browser('fill','#token',token);browser('click','#login button');
 browser('wait','[data-part=detail] .plugin-monitor');
 browser('wait','--text','Web fixture');
 const count=()=>JSON.parse(browser('eval','document.querySelectorAll(".plugin-market-row").length'));
 assert.equal(count(),2);
 assert.equal(JSON.parse(browser('eval','document.querySelector(".plugin-market-row select").options.length')),2);
 browser('fill','[data-part=catalog-search]','Web fixture');assert.equal(count(),1);
 browser('fill','[data-part=catalog-search]','');
 browser('select','[data-part=catalog-installed]','update');assert.equal(count(),1);
 browser('select','[data-part=catalog-installed]','new');assert.equal(count(),1);
 browser('select','[data-part=catalog-category]','mcp');assert.equal(count(),0);
 browser('select','[data-part=catalog-category]','app');assert.equal(count(),1);
 browser('wait','.plugin-call-grants');browser('fill','[aria-label="工具范围"]','echo');browser('select','[aria-label="授权有效期"]','3600');browser('click','.plugin-call-grants button:first-of-type');
 browser('wait','--text','调用密钥（仅显示一次）');
 const scoped=(await (await api('plugin-call-grants')).json())[0];assert.deepEqual(scoped.tools,['echo']);assert.ok(Date.parse(scoped.expiresAt)>Date.now());
 browser('click','.plugin-runtime-history summary');browser('wait','--text','签发调用授权');
 console.log('PASS real browser: grouped catalog versions, search, filters and scoped call grant');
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
 browser('click','.plugin-call-grants button:first-of-type');
 browser('wait','--text','租约模式必须明确授权工具');
 browser('fill','[aria-label="工具范围"]','echo');
 browser('click','.plugin-call-grants button:first-of-type');
 browser('wait','--text','登记凭据（仅显示一次，用于换取短期调用租约）');
 const enrolled=(await (await api('plugin-call-grants')).json()).find(g=>g.sourceId==='fixture.lease-source');
 assert.equal(enrolled.mode,'lease');assert.deepEqual(enrolled.tools,['echo']);
 console.log('PASS real browser: retained archive registration and verification, lease mode validation and enrollment');
}finally{
 try{browser('close')}catch{}
 if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('close',r)),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
 if(registry.exitCode===null){registry.kill('SIGTERM');await Promise.race([new Promise(r=>registry.once('close',r)),sleep(2000)]);}
 await rm(dir,{recursive:true,force:true});
}
