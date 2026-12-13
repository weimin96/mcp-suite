// Real same-host test only. Two UDS processes, one authority, no external
// target, two short-lived 0.25 CPU/128 MiB containers and fresh data volumes.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {writeFile,mkdir,copyFile,chmod} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {request} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {laboratory,http,initialize,token} from './runtime-lab.mjs';

const cli=args=>execFileSync('docker',args,{encoding:'utf8',timeout:60_000,stdio:['ignore','pipe','pipe']}).trim();
assert.ok(!process.env.DOCKER_HOST,'use an explicit local Unix Docker context, not DOCKER_HOST');
const host=cli(['context','inspect','--format','{{.Endpoints.docker.Host}}']);
assert.match(host,/^unix:\/\/\//);
const docker=args=>cli(['--host',host,...args]);
assert.ok(Number(docker(['version','--format','{{.Server.Version}}']).split('.')[0])>=28,'Engine 28+ required');
docker(['image','inspect','node:22-bookworm']);
const lab=await laboratory();
const image='suite-runner-proof:'+token().slice(0,16);
const sockets=['left.sock','right.sock'].map(name=>join(lab.root,name));
const pool={MCP_CONTROL_RUNNER_POOL:JSON.stringify(sockets)};
const settings={...pool,MCP_CONTROL_PLUGIN_DOCKER_ENABLED:'1',MCP_CONTROL_PLUGIN_MASTER_KEY:token()};
const worker=(slot,extra={})=>lab.launch('plugin-runner',{...pool,MCP_CONTROL_RUNNER_SOCKET:sockets[slot],
  MCP_CONTROL_PLUGIN_DOCKER_HOST:host,MCP_CONTROL_SQLITE_PATH:lab.registry,...extra},/Plugin Runner ready/);
const owners=new Set();
let built=false;
const slotOf=owner=>Number.parseInt(owner.slice(0,8),16)%2;
function probe(socketPath,fence){
  return new Promise((resolve,reject)=>{
    const rpc=request({socketPath,method:'POST',path:'/v1/operation',headers:{'content-type':'application/json'},
      signal:AbortSignal.timeout(5000)},reply=>{reply.resume();reply.once('end',()=>resolve(reply.statusCode));});
    rpc.once('error',reject);rpc.end(JSON.stringify({method:'stop',args:{fence}}));
  });
}

try{
  const src=join(lab.root,'fixture');
  await mkdir(src,{mode:0o700});
  await writeFile(join(src,'Dockerfile'),`FROM node:22-bookworm
COPY server.mjs /server.mjs
RUN mkdir /data && chown node:node /data
VOLUME ["/data"]
USER node
EXPOSE 8080
CMD ["node","/server.mjs"]
`);
  await writeFile(join(src,'server.mjs'),`import {createServer} from 'node:http';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
const path='/data/boot',boot=Number(existsSync(path)?readFileSync(path,'utf8'):0)+1;writeFileSync(path,String(boot));
const server=createServer(async(req,res)=>{
 if(req.url==='/health')return res.end('ok');
 if(req.url!=='/mcp'||req.method!=='POST')return res.writeHead(405).end();
 let body='';for await(const chunk of req)body+=chunk;
 const q=JSON.parse(body);
 if(q.id===undefined)return res.writeHead(202).end();
 const result=q.method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
    q.method==='tools/list'?{tools:[{name:'boot',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:String(boot)}]};
 res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
}).listen(8080,'0.0.0.0');
process.on('SIGTERM',()=>{server.closeAllConnections();server.close(()=>process.exit(0));});`);
  docker(['build','--network=none','--pull=false','-t',image,src]);built=true;
  const expectUnbound=async()=>{
    await assert.rejects(lab.control(settings),/did not start/);
    const db=new DatabaseSync(lab.registry,{readOnly:true});
    try{assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_runner_topology_v1').get().n,0);}
    finally{db.close();}
  };
  const first=await worker(0);
  await assert.rejects(worker(0),/did not start/);
  const reversed=await worker(1,{MCP_CONTROL_RUNNER_POOL:JSON.stringify([...sockets].reverse())});
  await expectUnbound();await reversed.stop();
  const clone=join(lab.root,'different.sqlite');
  await copyFile(lab.registry,clone);await chmod(clone,0o600);
  const wrongRegistry=await worker(1,{MCP_CONTROL_SQLITE_PATH:clone});
  await expectUnbound();await wrongRegistry.stop();
  console.log('PASS duplicate slot lease denied; first enrolment rejects a reversed peer and a peer reading a separate copy of the same registry; no topology sealed');
  const workers=[first,await worker(1)];
  let control=await lab.control(settings);
  const edge=await lab.edge();
  const members=new Map();
  let retired=0;
  for(let n=0;(members.size<2||!retired)&&n<32;n++){
    const id='fixture.shard'+n;
    const row=await control.admin('plugins','POST',{id,schemaVersion:1,version:'1.0.0',capabilities:['mcp'],
      runtime:{kind:'container',image,port:8080,healthPath:'/health'},
      resources:{cpuMillis:250,memoryMiB:128,storage:{mountPath:'/data'}}},201);
    const owner=row.owner;
    assert.match(owner,/^[a-f0-9]{32}$/);
    const slot=slotOf(owner);
    if(members.has(slot)){
      // Even a fresh disabled container must complete its stop observation
      // before the registry can release its owner.
      await control.wait(id,'stopped');
      await control.admin('plugins/'+id,'DELETE',undefined,204);
      retired++;continue;
    }
    members.set(slot,{id,owner});owners.add(owner);
  }
  assert.equal(members.size,2);assert.ok(retired>0);
  const status=async()=>{
    const data=await control.admin('plugin-runners');
    assert.equal(data.mode,'fixed-unix');
    assert.deepEqual(data.members.map(x=>x.registrations),[1,1]);
    assert.ok(!JSON.stringify(data).includes(lab.root));
    return data.members.map(x=>x.state);
  };
  assert.equal((await http(control.origin,'/api/admin/plugin-runners','invalid',undefined,undefined,'GET')).status,401);
  assert.deepEqual(await status(),['available','available']);
  const {key}=await control.admin('plugin-keys','POST',{name:'proof',grants:[...members.values()].map(m=>m.id)},201);
  async function read(slot,expected){
    const path='/mcp/'+members.get(slot).id;
    const session=await initialize([edge.origin],key,path);
    const response=await http(edge.origin,path,key,{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'boot',arguments:{}}},session);
    assert.equal(response.status,200);
    assert.equal(response.data.result.content[0].text,String(expected));
    assert.equal((await http(edge.origin,path,key,undefined,session,'DELETE')).status,204);
  }
  for(const [slot,{id,owner}] of members){
    await control.intent(id,true);
    await control.wait(id,'ready');
    const history=await control.admin('plugins/'+id+'/history');
    const revision=history.observation.revision;
    assert.equal(await probe(sockets[1-slot],{id,owner,revision}),409);
    assert.equal(await probe(sockets[slot],{id,owner,revision:revision-1}),409);
    await read(slot,1);
  }
  console.log('PASS both real Runner processes and workloads; wrong slot and stale fenced stop rejected; authenticated counts per slot');
  const left=members.get(0).id,right=members.get(1).id;
  await workers[0].stop();
  await control.wait(left,'error');
  assert.deepEqual(await status(),['unavailable','available']);
  await read(1,1);
  assert.ok([403,503].includes((await http(edge.origin,'/mcp/'+left,key,{jsonrpc:'2.0',id:1,method:'initialize',
    params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}})).status));
  console.log('PASS loss of slot 0 fails its requests closed; slot 1 remains available and does not steal ownership');
  await control.stop();
  control=await lab.control(settings);
  await control.wait(right,'ready');
  await control.wait(left,'error');
  await read(1,1);
  workers[0]=await worker(0);
  await control.intent(left,true);
  await control.wait(left,'ready');
  await read(0,1);
  await control.admin('plugins/'+left+'/restart','POST');
  await control.wait(left,'ready');
  await read(0,2);await read(1,1);
  await sleep(2_050);
  assert.deepEqual(await status(),['available','available']);
  console.log('PASS authority restarted with one unavailable worker; original worker re-adopted its workload; one restart retained data and did not affect its peer');
  for(const {id} of members.values()){await control.intent(id,false);await control.wait(id,'stopped');}
  await control.stop();
  await assert.rejects(lab.control({...settings,MCP_CONTROL_RUNNER_POOL:JSON.stringify([...sockets].reverse())}),/did not start/);
  console.log('PASS startup refuses reordered pool after clean shutdown');
}finally{
  await lab.close();
  for(const owner of owners){
    const filter='label=io.mcp-suite.runtime.owner='+owner;
    for(const id of docker(['ps','-aq','--filter',filter]).split(/\s+/).filter(Boolean))docker(['rm','-f',id]);
    for(const volume of docker(['volume','ls','-q','--filter',filter]).split(/\s+/).filter(Boolean))docker(['volume','rm',volume]);
    for(const network of docker(['network','ls','-q','--filter','label=io.mcp-suite.outbound.owner='+owner]).split(/\s+/).filter(Boolean))docker(['network','rm',network]);
    assert.equal(docker(['ps','-aq','--filter',filter]),'');
    assert.equal(docker(['volume','ls','-q','--filter',filter]),'');
  }
  if(built)docker(['image','rm',image]);
}
