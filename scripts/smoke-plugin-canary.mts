// Only two uniquely labelled local images are built, exercised and removed.
// No service ports, product credentials or business data are needed.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';

const nonce=randomBytes(12).toString('hex'),label='io.mcp-suite.fixture.canary='+nonce;
const socket=process.env.MCP_CONTROL_PLUGIN_DOCKER_HOST??execFileSync('docker',
  ['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8',timeout:5000}).trim();
if(!/^unix:\/\/\/[^\s?#]+$/.test(socket)||process.env.DOCKER_HOST||process.env.DOCKER_CONTEXT)throw Error('Use a local Docker context');
const dir=await mkdtemp(join(tmpdir(),'canary-smoke-'));
const docker=(args:string[])=>execFileSync('docker',['--host',socket,'--config',dir,...args],
  {env:{PATH:process.env.PATH,HOME:dir},encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']}).trim();
const ext=extname(fileURLToPath(import.meta.url));
const script=fileURLToPath(new URL('./plugin-canary'+ext,import.meta.url));
const argv=ext==='.mts'?['--import','tsx',script]:[script];
const images:string[]=[],volumes=new Set<string>();
const id='sealed.fixture',key=generateKeyPairSync('ed25519');
const pem=key.privateKey.export({type:'pkcs8',format:'pem'});
const env={PATH:process.env.PATH,MCP_CONTROL_PLUGIN_DOCKER_HOST:socket,
  MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([key.publicKey.export({format:'der',type:'spki'}).toString('base64')])};
const plan=join(dir,'plan.json');

const fixture=[
  "import {createServer} from 'node:http';import {readFileSync,writeFileSync} from 'node:fs';",
  "import {randomUUID} from 'node:crypto';import {networkInterfaces} from 'node:os';",
  "const version=process.env.SLOT_VERSION,token=process.env.MCP_UPSTREAM_TOKEN;",
  "if(!token||Object.keys(networkInterfaces()).some(n=>n!=='lo'))throw Error('isolation');",
  "const data=JSON.parse(readFileSync('/mcp-canary-fixture/records.json','utf8'));",
  "for(const path of ['/mcp-canary-fixture/blocked','/tmp/blocked']){",
  "try{writeFileSync(path,'forbidden');throw Error('writable');}catch(e){if(!['EROFS','EACCES'].includes(e.code))throw e;}}",
  "const sessions=new Set();let alpha=0;",
  "createServer(async(req,res)=>{",
  "if(req.headers.authorization!=='Bearer '+token){res.writeHead(401).end();return;}",
  "const session=req.headers['mcp-session-id'];",
  "if(req.method==='DELETE'){sessions.delete(session);res.writeHead(204).end();return;}",
  "let raw='';for await(const c of req)raw+=c;const q=JSON.parse(raw);",
  "const send=result=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));",
  "if(q.method==='initialize'){const sid=randomUUID();sessions.add(sid);res.setHeader('mcp-session-id',sid);",
  "send({protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'sealed.fixture',version}});return;}",
  "if(!sessions.has(session)){res.writeHead(404).end();return;}",
  "if(q.method==='notifications/initialized'){res.writeHead(202).end();return;}",
  "if(q.method==='tools/list'){send({tools:[{name:'lookup',annotations:{readOnlyHint:true,openWorldHint:false},",
  "inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']}}]});return;}",
  "if(q.method!=='tools/call'||q.params.name!=='lookup'){res.writeHead(400).end();return;}",
  "const id=q.params.arguments.id,text=data[id];",
  // Simulate loss of a response *after* the approved read has happened.
  "if(version==='1.1.0'&&id==='fixture-alpha'&&++alpha===2){res.writeHead(503).end();return;}",
  "send({content:[{type:'text',text}]});}).listen(Number(process.env.PLUGIN_PORT),'127.0.0.1');",
].join('\n');

async function exercise(manual:boolean){
  const child=spawn(process.execPath,[...argv,'run',plan],{env,stdio:['pipe','pipe','pipe'],timeout:120000});
  let diagnostic='';
  child.stderr.on('data',chunk=>diagnostic+=chunk);
  const exit=once(child,'exit'),lines=createInterface({input:child.stdout,terminal:false})[Symbol.asyncIterator]();
  const next=async()=>{
    const response=await lines.next();
    if(response.done)throw Error('CLI stopped: '+diagnostic.slice(0,200));
    assert.doesNotMatch(response.value,/fixture-alpha|fixture-beta|sample contents|MCP_UPSTREAM_TOKEN/);
    return JSON.parse(response.value);
  };
  const command=async(op:string,args:Record<string,unknown>={},ok=true)=>{
    child.stdin.write(JSON.stringify({op,...args})+'\n');
    const reply=await next();assert.equal(reply.ok,ok,JSON.stringify(reply));return reply;
  };
  const traffic=(candidatePercent:number)=>command('traffic',{candidatePercent});
  const sample=(session:string,name:string,ok=true)=>command('sample',{session,sample:name},ok);
  try{
    const start=await next();
    assert.equal(start.ok,true);assert.equal(start.candidatePercent,0);assert.equal(start.checkedPerSlot,2);
    const own=docker(['container','ls','--no-trunc','-q','--filter','label='+label]).split('\n');
    assert.equal(own.length,2);
    const pair=own.map(id=>docker(['inspect','--format','{{(index .Mounts 0).Name}}',id]));
    assert.notEqual(pair[0],pair[1]);
    pair.forEach(name=>{assert.match(name,/^[a-f0-9]{64}$/);volumes.add(name);});
    const stable=await command('open');assert.equal(stable.side,'stable');
    await traffic(100);
    const candidate=await command('open');assert.equal(candidate.side,'candidate');
    assert.equal((await sample(stable.session,'alpha')).version,'1.0.0');
    assert.equal((await sample(candidate.session,'beta')).version,'1.1.0');
    if(manual){
      const back=await command('rollback');
      assert.equal(back.candidatePercent,0);assert.equal(back.state,'rolled_back');
      assert.equal((await sample(candidate.session,'beta',false)).error,'invalid_session');
      assert.equal((await sample(stable.session,'beta')).side,'stable');
      assert.equal((await command('open')).side,'stable');
      console.log('PASS fresh process defaults to 0%; hard rollback revokes only candidate sessions');
    }else{
      await traffic(50);
      const route=[];for(let i=0;i<4;i++)route.push((await command('open')).side);
      assert.deepEqual(route,['stable','candidate','stable','candidate']);
      await traffic(0);
      assert.equal((await sample(candidate.session,'beta')).side,'candidate');
      assert.equal((await command('open')).side,'stable');
      await command('sample',{session:stable.session,sample:'alpha',arguments:{id:'forbidden'}},false);
      await sample(candidate.session,'unreviewed',false);
      await traffic(100);
      const before=await command('status');
      const failed=await sample(candidate.session,'alpha',false);
      assert.equal(failed.error,'slot_failed');
      const after=await command('status');
      assert.equal(after.state,'candidate_failed');assert.equal(after.candidatePercent,0);
      assert.equal(after.metrics.candidate.attempted,before.metrics.candidate.attempted+1);
      assert.equal(after.metrics.stable.attempted,before.metrics.stable.attempted);
      assert.equal(after.metrics.candidate.revoked,3);
      assert.equal((await sample(candidate.session,'beta',false)).error,'invalid_session');
      await command('traffic',{candidatePercent:50},false);
      assert.equal((await command('open')).side,'stable');
      assert.equal((await sample(stable.session,'beta')).side,'stable');
      console.log('PASS signed MCP samples in two networkless read-only slots, independent volumes, 0/100/50% and pinned sessions');
      console.log('PASS candidate failed after dispatch: no replay, sessions revoked, new traffic returned to stable');
    }
    await command('close',{session:stable.session});
    child.stdin.end();
    assert.equal((await exit)[0],0,diagnostic);
  }finally{
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exit;}
  }
}

try{
  docker(['image','inspect','--format','{{.Id}}','node:22-bookworm']);
  const build=await mkdtemp(join(dir,'build-'));
  await writeFile(join(build,'Dockerfile'),[
    'FROM node:22-bookworm','COPY fixture.mjs /fixture.mjs','COPY records.json /mcp-canary-fixture/records.json',
    'ARG SLOT_VERSION','ENV SLOT_VERSION=$SLOT_VERSION','USER 1000:1000','CMD ["node","/fixture.mjs"]','',
  ].join('\n'));
  const data={'fixture-alpha':'sample contents A','fixture-beta':'sample contents B'};
  await writeFile(join(build,'records.json'),JSON.stringify(data));
  await writeFile(join(build,'fixture.mjs'),fixture);
  const releases:string[]=[];
  for(const version of ['1.0.0','1.1.0']){
    const tag='mcp-canary-'+nonce+':'+version;
    docker(['build','--pull=false','--network=none','--label',label,'--build-arg','SLOT_VERSION='+version,'-t',tag,build]);
    images.push(tag);
    const image=docker(['image','inspect','--format','{{index .RepoDigests 0}}',tag]);
    assert.match(image,/@sha256:[a-f0-9]{64}$/);
    const {envelope}=createReleasePackage({schemaVersion:1,id,version,capabilities:['mcp'],
      runtime:{kind:'container',port:8080,image},config:[{key:'MCP_UPSTREAM_TOKEN',required:true,type:'secret'}]},pem);
    const file=join(dir,version+'.json');await writeFile(file,JSON.stringify(envelope));releases.push(file);
  }
  // Frozen, independently reviewed read-only cases: never regenerate
  // expectations from the observed stable or candidate response.
  const cases=[
    {id:'alpha',tool:'lookup',readOnly:true,arguments:{id:'fixture-alpha'},expected:'91a9bb1c2037bf5b82a29b7b6419f06a41842ef72b23d83429665453e898b195'},
    {id:'beta',tool:'lookup',readOnly:true,arguments:{id:'fixture-beta'},expected:'6e8fb7d4098848da11c1f6ecbe06399f534691e2e07c4f1a19bd0d7103a747db'},
  ];
  const signing=join(dir,'ephemeral.pem'),samples=join(dir,'cases.json');
  await writeFile(signing,pem,{mode:0o600});await writeFile(samples,JSON.stringify(cases));
  execFileSync(process.execPath,[...argv,'sign',...releases,samples,plan],{env:{...env,MCP_CANARY_SIGNING_KEY_FILE:signing},timeout:15000});
  await rm(signing);
  const changed=JSON.parse(await readFile(plan,'utf8'));
  changed.samples[0].arguments.id='fixture-other';
  const bad=join(dir,'modified.json');await writeFile(bad,JSON.stringify(changed));
  assert.throws(()=>execFileSync(process.execPath,[...argv,'run',bad],{env,stdio:'pipe',timeout:8000}),
    (error:any)=>error.status===1&&error.stderr.toString().includes('unreviewed_canary_plan'));
  assert.equal(docker(['container','ls','-aq','--filter','label='+label]),'');
  console.log('PASS modified case rejected before container creation');
  await exercise(false);await exercise(true);
  assert.equal(docker(['container','ls','-aq','--filter','label='+label]),'');
  for(const volume of volumes)assert.equal(docker(['volume','ls','-q','--filter','name='+volume]),'');
  console.log('PASS all isolated containers and anonymous volumes reclaimed');
}finally{
  for(const tag of images)docker(['image','rm',tag]);
  await rm(dir,{recursive:true,force:true});
}
