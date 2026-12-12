// A disposable real control plane and isolated browser profile; no user data.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const dir=await mkdtemp(join(tmpdir(),'mcp-admin-smoke-'));
const session='mcp-admin-fixture-'+randomBytes(6).toString('hex');
const token=randomBytes(32).toString('hex');
const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({type:'spki',format:'pem'}).toString();
const now=Date.now();
const envelope=(issuedAt,expiresAt)=>{const payload=Buffer.from(JSON.stringify({customer:'Fixture',installationId:session,issuedAt:new Date(issuedAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),entitlements:['fixture.admin']}));return {payload:payload.toString('base64url'),signature:sign(null,payload,keys.privateKey).toString('base64url')};};
const old=envelope(now-3000,now+3600000),next=envelope(now-1000,now+7200000);
const file=join(dir,'renew.json');await writeFile(file,JSON.stringify(next),{mode:0o600});
const env={PATH:process.env.PATH,AGENT_BROWSER_SESSION:session,AGENT_BROWSER_ARGS:'--use-mock-keychain'};
const browser=(...args)=>execFileSync('agent-browser',args,{encoding:'utf8',timeout:25000,stdio:['ignore','pipe','pipe'],env:{...process.env,...env}}).trim();
const dockerSocket=execFileSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8'}).trim();
let output='',origin;
const child=spawn(process.execPath,['apps/control-plane/dist/main.js'],{env:{PATH:process.env.PATH,MCP_CONTROL_HOST:'127.0.0.1',MCP_CONTROL_PORT:'0',MCP_CONTROL_SQLITE_PATH:join(dir,'control.sqlite'),MCP_CONTROL_ADMIN_TOKEN:token,MCP_CONTROL_PLUGIN_MASTER_KEY:randomBytes(32).toString('hex'),MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_DOCKER_HOST:dockerSocket,MCP_CONTROL_PLUGIN_LICENSE:JSON.stringify(old),MCP_CONTROL_INSTALLATION_ID:session,MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY:publicKey},stdio:['ignore','pipe','pipe']});
child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
try{
 for(let i=0;i<100;i++){const m=/Control Plane listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output);if(m){origin=m[1];break;}await sleep(100);}
 assert.ok(origin,'control plane did not start');
 const api=async(path,method='GET',body)=>fetch(origin+'/api/admin/'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const r=await api('plugins','POST',{schemaVersion:1,id:'fixture.admin',version:'1.0.0',name:'管理验收插件',capabilities:['mcp'],runtime:{kind:'container',image:'node:22-bookworm',port:8080}});
 assert.equal(r.status,201);
 browser('open',origin+'/admin/plugins');
 browser('fill','#token',token);browser('click','#login button');
 browser('wait','[data-part=detail] .plugin-monitor');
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
}finally{
 try{browser('close')}catch{}
 if(child.exitCode===null){child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('close',r)),sleep(5000)]);if(child.exitCode===null)child.kill('SIGKILL');}
 await rm(dir,{recursive:true,force:true});
}
