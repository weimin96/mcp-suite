// Execute only locally with npm run build:all artifacts. No target flag by
// design: measurements use new child processes, disposable keys and SQLite.
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {setTimeout as sleep} from 'node:timers/promises';
import {startPlugin,z} from '@mcp-suite/plugin-sdk';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';
import {laboratory,http,initialize,token} from './runtime-lab.mjs';
const args=process.argv.slice(2);
const modeArg=args[0]?.startsWith('--soak')?undefined:args.shift();
if(modeArg&&!['--quick','--full'].includes(modeArg))throw Error('Invalid benchmark mode');
const soakArg=args.shift(),rawSeconds=args.shift();
const soakSeconds=soakArg==='--soak-seconds'?Number(rawSeconds):0;
if(args.length||soakArg&&(soakArg!=='--soak-seconds'||!Number.isInteger(soakSeconds)||soakSeconds<10||soakSeconds>3600))throw Error('Usage: bench-runtime-gateway.mjs [--quick|--full] [--soak-seconds 10..3600]');
const samples=modeArg==='--full'?128:modeArg==='--quick'?8:48;
const end=Date.now()+120_000;
const lab=await laboratory(),plugins=[],ids=[],invocations=new Map();
const result={version:1,source:'signed-loopback',node:process.versions.node,measurements:[],checks:[]};
const round=n=>Math.round(n*100)/100;
const list=id=>({jsonrpc:'2.0',id,method:'tools/list',params:{}});
const request=(id,name,text)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{text}}});
const ok=reply=>{assert.equal(reply.status,200);assert.ok(reply.trace&&reply.data?.result&&!reply.data?.error);return reply.data.result;};
try{
  const pair=generateKeyPairSync('ed25519');
  const settings={MCP_CONTROL_PLUGIN_MASTER_KEY:token(),MCP_CONTROL_PLUGIN_REQUIRE_SIGNED:'1',
    MCP_CONTROL_PLUGIN_TRUSTED_PUBLIC_KEYS:JSON.stringify([pair.publicKey.export({type:'spki',format:'der'}).toString('base64')])};
  const control=await lab.control(settings);
  const a=await lab.edge(),b=await lab.edge();
  assert.notEqual(a.proc.pid,b.proc.pid);
  const {admin,intent,wait}=control;
  const keyFor=(n,name)=>admin('plugin-keys','POST',{name,grants:ids.slice(0,n)},201);
  for(let i=0;i<4;i++){
    const id='bench.peer'+i,upstream=token();
    const plugin=await startPlugin({host:'127.0.0.1',port:0,name:id,version:'1.0.0',token:upstream,register(server){
      server.registerTool('echo',{inputSchema:z.object({text:z.string()})},async({text})=>{
        invocations.set(text,(invocations.get(text)??0)+1);
        return {content:[{type:'text',text:id+':'+text}]};
      });
    }});
    plugins.push(plugin);ids.push(id);
    const signed=createReleasePackage({schemaVersion:1,id,version:'1.0.0',capabilities:['mcp'],
      runtime:{kind:'remote',url:plugin.origin+'/mcp',healthUrl:plugin.origin+'/health'},
      config:[{key:'MCP_UPSTREAM_TOKEN',type:'secret',required:true}]},pair.privateKey.export({format:'pem',type:'pkcs8'}));
    await admin('plugin-packages','POST',{package:signed.envelope},201);
    await admin('plugins/'+id+'/config','PUT',{values:{MCP_UPSTREAM_TOKEN:upstream}});
    await intent(id,true);await wait(id,'ready');
  }
  for(const plugins of [1,4])for(const concurrency of [1,4,8])for(const mode of ['direct','dual-ingress']){
    if(Date.now()>end)throw Error('fixture exceeded the bounded measurement budget');
    const addresses=mode==='direct'?[control.origin]:[a.origin,b.origin];
    const {key,record}=await keyFor(plugins,'synthetic-'+result.measurements.length);
    const sessions=[],cold=[];
    for(let lane=0;lane<concurrency;lane++){
      const session=await initialize(addresses,key);
      const start=performance.now();
      const catalog=ok(await http(addresses[0],'/mcp',key,list(2),session));
      cold.push(performance.now()-start);
      assert.deepEqual(catalog.tools.map(tool=>tool.name).sort(),ids.slice(0,plugins).map(id=>id+'--echo').sort());
      sessions.push(session);
    }
    const duration=[];
    const at=performance.now();
    await Promise.all(sessions.map(async(session,lane)=>{
      for(let n=lane;n<samples;n+=concurrency){
        if(Date.now()>end)throw Error('measurement exceeded deadline');
        const id=ids[n%plugins],nonce=mode+'-'+plugins+'-'+concurrency+'-'+n;
        const host=addresses[(lane+Math.floor(n/concurrency))%addresses.length];
        const before=performance.now();
        const called=ok(await http(host,'/mcp',key,request(3+n,id+'--echo',nonce),session));
        duration.push(performance.now()-before);
        assert.equal(called.content[0]?.text,id+':'+nonce);
        assert.equal(invocations.get(nonce),1,'every dispatch must be unique');
      }
    }));
    const elapsed=performance.now()-at;
    duration.sort((a,b)=>a-b);
    const p=q=>round(duration[Math.ceil(duration.length*q)-1]);
    result.measurements.push({mode,plugins,concurrency,samples,firstListMeanMs:round(cold.reduce((a,b)=>a+b)/cold.length),
      p50Ms:p(.5),p95Ms:p(.95),p99Ms:p(.99),callsPerSecond:round(samples*1000/elapsed),errors:0});
    await admin('plugin-keys/'+record.id,'DELETE');
    const forbidden=await http(addresses.at(-1),'/mcp',key,request(987,ids[0]+'--echo','revoked'),sessions[0]);
    assert.equal(forbidden.status,401);assert.equal(invocations.has('revoked'),false);
  }
  result.checks.push('numbered replies and no duplicate dispatch','12 immediate key revocations');
  let soakCalls=0;
  if(soakSeconds){
    // Eight independent sessions, two ingress processes and a bounded offered
    // load. Rotate keys each window; no replay on failed calls.
    const addresses=[a.origin,b.origin],started=performance.now(),deadline=started+soakSeconds*1000;
    const windows=[];
    while(performance.now()<deadline){
      const {key,record}=await keyFor(4,'soak-'+windows.length);
      const sessions=await Promise.all(Array.from({length:8},()=>initialize(addresses,key)));
      const durations=[],windowStart=performance.now(),until=Math.min(deadline,windowStart+30_000);
      await Promise.all(sessions.map(async(session,lane)=>{
        for(let n=0;performance.now()<until;n++){
          const before=performance.now(),id=ids[(n+lane)%ids.length],nonce='soak-'+windows.length+'-'+lane+'-'+n;
          const called=ok(await http(addresses[(lane+n)%2],'/mcp',key,request(3+n,id+'--echo',nonce),session));
          durations.push(performance.now()-before);
          assert.equal(called.content[0]?.text,id+':'+nonce);
          assert.equal(invocations.get(nonce),1);
          soakCalls++;
          await sleep(Math.max(0,125-(performance.now()-before)));
        }
      }));
      await admin('plugin-keys/'+record.id,'DELETE');
      for(const host of addresses)assert.equal((await http(host,'/mcp',key,request(999,ids[0]+'--echo','soak-revoked'),sessions[0])).status,401);
      assert.equal(invocations.has('soak-revoked'),false);
      durations.sort((a,b)=>a-b);
      if(durations.length)windows.push({calls:durations.length,seconds:round((performance.now()-windowStart)/1000),p95Ms:round(durations[Math.ceil(durations.length*.95)-1]),errors:0});
    }
    result.soak={seconds:round((performance.now()-started)/1000),lanes:8,maxOfferedCallsPerSecond:64,calls:soakCalls,windows};
    assert.ok(soakCalls>0);
    result.checks.push('sustained dual-ingress load and periodic key revocation');
  }
  const direct='/mcp/'+ids[0],allowed=await keyFor(1,'cross-edge'),other=await keyFor(1,'wrong-owner');
  const open=await initialize([a.origin,b.origin],allowed.key,direct);
  const query=(edge,key,text,session=open)=>http(edge.origin,direct,key,request(300,'echo',text),session);
  assert.equal((await query(b,other.key,'foreign')).status,404);
  assert.equal(invocations.has('foreign'),false);
  assert.equal(ok(await query(b,allowed.key,'initial')).content[0].text,ids[0]+':initial');
  await a.stop();
  assert.equal(ok(await query(b,allowed.key,'survived')).content[0].text,ids[0]+':survived');
  const c=await lab.edge();
  assert.equal(ok(await query(c,allowed.key,'replacement')).content[0].text,ids[0]+':replacement');
  result.checks.push('owner mismatch rejected','same session after process replacement');
  await intent(ids[0],false);await wait(ids[0],'stopped');
  await intent(ids[0],true);await wait(ids[0],'ready');
  const stale=await query(b,allowed.key,'stale');
  assert.ok([404,409].includes(stale.status),'stale generation must be refused, got '+stale.status);
  assert.equal(invocations.has('stale'),false);
  const fresh=await initialize([c.origin,b.origin],allowed.key,direct);
  assert.equal(ok(await query(b,allowed.key,'fresh',fresh)).content[0].text,ids[0]+':fresh');
  await admin('plugin-keys/'+allowed.record.id,'DELETE');
  for(const inlet of [b,c])assert.equal((await query(inlet,allowed.key,'revoked',fresh)).status,401);
  assert.equal(invocations.has('revoked'),false);
  result.checks.push('stale generation refused','fresh session succeeds','revocation across both ingress processes');
  const persistent=await initialize([b.origin,c.origin],other.key,direct);
  const stopped=once(control.proc,'close');control.proc.kill('SIGKILL');await stopped;
  assert.equal((await query(b,other.key,'no-authority',persistent)).status,503);
  const restarted=await lab.control(settings);
  await restarted.wait(ids[0],'ready');
  assert.equal((await query(c,other.key,'lost-session',persistent)).status,404);
  const resumed=await initialize([b.origin,c.origin],other.key,direct);
  assert.equal(ok(await query(c,other.key,'resumed',resumed)).content[0].text,ids[0]+':resumed');
  assert.equal(invocations.has('no-authority')||invocations.has('lost-session'),false);
  result.checks.push('authority outage fails closed','crash restart reclaims stale socket, drops sessions and retains key and registration');
  result.uniqueDispatches=invocations.size;
  assert.equal(result.uniqueDispatches,samples*12+5+soakCalls);
  console.log(JSON.stringify(result));
}finally{
  await lab.close();await Promise.all(plugins.map(plugin=>plugin.close()));
}
