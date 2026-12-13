import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {createReleasePackage} from '@mcp-suite/plugin-sdk/release';
import {canonical} from '@mcp-suite/control-contracts/plugin-release';
import {openCanary} from '../src/releases/canary/gate.js';
import {reviewPair,verifyReview,type Side} from '../src/releases/canary/review.js';
import {inspectSlot,type Slot} from '../src/releases/canary/sandbox.js';

function pair(){
  const keys=generateKeyPairSync('ed25519'),pem=keys.privateKey.export({type:'pkcs8',format:'pem'});
  const trusted=JSON.stringify([keys.publicKey.export({type:'spki',format:'der'}).toString('base64')]);
  const release=(v:number,extra={})=>createReleasePackage({id:'test.lookup',schemaVersion:1,version:v+'.0.0',
    capabilities:['mcp'],runtime:{kind:'container',image:'local/lookup@sha256:'+String(v).repeat(64),port:8080},...extra},pem).envelope;
  const stable=release(1),candidate=release(2);
  const sample={id:'known',tool:'lookup',arguments:{id:'fixture-one'},readOnly:true,
    expected:'dd56de4137951d9c92681b03416ec15f886b4482a27e3a517d32f085244cbe5d'};
  const review=reviewPair(stable,candidate,[sample],trusted);
  const signature=sign(null,Buffer.from(canonical(review.statement)),pem).toString('base64');
  const input={stable,candidate,samples:[sample],signature};
  return {plan:verifyReview(input,trusted),input,review,sample,trusted,release};
}

test('review binds trusted releases, direction, fixed arguments, expected outcomes and explicit read-only intent',async()=>{
  const {input,review,sample,trusted,release}=pair(),{stable,candidate}=input;
  assert.throws(()=>verifyReview(input,'[]'),/信任/);
  assert.throws(()=>verifyReview({...input,stable:candidate,candidate:stable},trusted),/unreviewed/);
  assert.throws(()=>verifyReview({...input,candidate:release(3)},trusted),/unreviewed/);
  assert.throws(()=>verifyReview({...input,candidate:stable},trusted),/invalid_signed_pair/);
  assert.throws(()=>verifyReview({...input,candidate:release(2,{permissions:{network:'outbound'}})},trusted),/unsupported_canary/);
  for(const change of [{readOnly:false},{arguments:{id:'production data'}},{arguments:{token:'fixture-one'}},
    {arguments:{id:'fixture-two'}},{expected:'a'.repeat(64)},{traceId:'not-a-source'},{tool:'other'}])
    assert.throws(()=>verifyReview({...input,samples:[{...sample,...change}]},trusted));
  // @ts-expect-error a parsed but unsigned pair is not an approved canary
  const unsigned:Parameters<typeof openCanary>[0]=review;
  await assert.rejects(openCanary(unsigned,{} as Record<Side,Slot>),/unreviewed/);
});

test('slot isolation fails closed for bridge, writable or shared host volumes, privilege, ports and ownership drift',()=>{
  const volume={Type:'volume',Driver:'local',Name:'b'.repeat(64),RW:false,Destination:'/mcp-canary-fixture'};
  const proof:unknown[]=['id','image','1000:1000','none',true,false,['ALL'],['no-new-privileges=true'],[volume],'start',true,{},'none',192*1024*1024,64,500_000_000];
  const inspect=(items:unknown[])=>inspectSlot(items.map(value=>JSON.stringify(value)).join('\n')+'\nlease','lease','id','image',true);
  assert.equal(inspect(proof).volume,volume.Name);
  for(const [at,bad] of [[0,'other'],[1,'wrong'],[2,'0'],[3,'bridge'],[4,false],[5,true],[6,[]],[7,[]],
    [8,[{...volume,RW:true}]],[8,[{...volume,Type:'bind'}]],[8,[volume,volume]],[10,false],[11,{http:[{}]}],[12,'json-file'],
    [13,0],[14,0],[15,0]] as const){
    const modified=proof.slice();modified[at]=bad;
    assert.throws(()=>inspect(modified),/unverified_slot/);
  }
});

function harness(){
  const {plan}=pair();
  const faults={stable:'',candidate:''};
  const reads:Side[]=[];
  function slot(side:Side):Slot{
    const spec=plan[side];
    return {spec,async check(){if(faults[side]==='generation')throw Error('generation');},
      async exchange({probe,body}){
        const fault=faults[side];
        if(probe)return new Response(null,{status:fault==='auth'||probe==='invalid'&&fault==='auth_any'?200:401});
        if(!body)return new Response(null,{status:204});
        const {id,method,params}=body as {id:number;method:string;params:unknown};
        const response=(result:unknown)=>Response.json({jsonrpc:'2.0',id,result});
        if(method==='initialize')return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},
          serverInfo:{name:spec.id,version:fault==='version'?'other':spec.version}}},{headers:fault==='no_session'?{}:{'mcp-session-id':fault==='duplicate'?'repeated-upstream-id':randomUUID()}});
        if(method==='notifications/initialized')return new Response(null,{status:202});
        if(method==='tools/list')return response({tools:[{name:'lookup',
          annotations:{readOnlyHint:fault!=='unsafe',openWorldHint:fault==='network',destructiveHint:fault==='invalid_hint'?'no':fault==='write'},
          inputSchema:{type:'object',properties:{id:{type:fault==='schema'?'integer':'string'}},required:['id']}}]});
        assert.equal(method,'tools/call');assert.deepEqual(params,{name:'lookup',arguments:{id:'fixture-one'}});
        reads.push(side);
        if(fault==='lost')throw Error('private fixture result');
        return response({content:[{type:'text',text:fault==='wrong'?'private fixture result':'golden'}],
          ...(fault==='hidden'&&{structuredContent:{unexpected:true}})});
      }};
  }
  const open=()=>openCanary(plan,{stable:slot('stable'),candidate:slot('candidate')});
  return {open,faults,reads};
}

test('identity, authentication, schema and read-only vetoes apply before the first call; boot rejects mismatched results',async()=>{
  for(const issue of ['version','auth','auth_any','no_session','schema','unsafe','network','write','invalid_hint','generation','wrong','hidden']){
    const {open,faults,reads}=harness();
    faults.candidate=issue;
    await assert.rejects(open());
    assert.deepEqual(reads,issue==='wrong'||issue==='hidden'?['stable','candidate']:[]);
  }
});

test('each prefix of a fresh policy gets floor(p*n/100) canary sessions, including both extremes',async()=>{
  const {open}=harness(),command=await open();
  for(const invalid of [NaN,-1,101,50.2,'50',null])assert.equal((await command({op:'traffic',candidatePercent:invalid})).ok,false);
  for(const p of [0,1,13,50,99,100]){
    await command({op:'traffic',candidatePercent:p});
    let count=0;
    for(let n=1;n<=100;n++){
      const {ok,session,side}=await command({op:'open'});assert.equal(ok,true);
      if(side==='candidate')count++;
      assert.equal(count,Math.floor(n*p/100));
      assert.equal((await command({op:'close',session})).ok,true);
    }
  }
});

test('no second dispatch after loss, drift or mismatched output; failure of stable never promotes candidate',async()=>{
  for(const fault of ['lost','wrong','generation']){
    const {open,faults,reads}=harness(),command=await open();
    const stable=await command({op:'open'});
    await command({op:'traffic',candidatePercent:100});
    const {session}=await command({op:'open'});
    const op={op:'sample',session,sample:'known'};
    assert.equal((await command({...op,arguments:{}})).ok,false);
    assert.equal((await command({...op,sample:'unknown'})).ok,false);
    assert.deepEqual(reads,['stable','candidate']);
    faults.candidate=fault;
    assert.deepEqual(await command(op),{ok:false,error:'slot_failed',side:'candidate'});
    assert.equal((await command(op)).error,'invalid_session');
    assert.equal((await command({op:'traffic',candidatePercent:1})).error,'candidate_quarantined');
    assert.equal((await command({op:'open'})).side,'stable');
    assert.deepEqual(reads,fault==='generation'?['stable','candidate']:['stable','candidate','candidate']);
    faults.stable='lost';
    assert.equal((await command({...op,session:stable.session})).error,'slot_failed');
    assert.equal((await command({op:'open'})).error,'stable_unavailable');
    assert.equal((await command({op:'status'})).activeSessions,0);
  }
});

test('admission serializes a handshake, limits concurrent sessions and never reuses a closed handle',async()=>{
  const {open}=harness(),command=await open();
  const pending=command({op:'open'});
  assert.deepEqual(await command({op:'traffic',candidatePercent:100}),{ok:false,error:'operation_in_progress'});
  const {side,session}=await pending;
  assert.equal(side,'stable');
  for(let i=1;i<32;i++)assert.equal((await command({op:'open'})).ok,true);
  assert.equal((await command({op:'open'})).error,'session_limit');
  assert.equal((await command({op:'close',session})).ok,true);
  assert.equal((await command({op:'sample',session,sample:'known'})).error,'invalid_session');
  assert.notEqual((await command({op:'open'})).session,session);
  assert.equal((await command({op:'status'})).activeSessions,32);
});

test('a duplicate upstream ID quarantines that slot rather than aliasing two sessions',async()=>{
  const {open,reads,faults}=harness(),command=await open();
  await command({op:'traffic',candidatePercent:100});
  faults.candidate='duplicate';
  const {session,side}=await command({op:'open'});
  assert.equal(side,'candidate');
  assert.deepEqual(await command({op:'open'}),{ok:false,error:'slot_failed',side:'candidate'});
  assert.equal((await command({op:'sample',session,sample:'known'})).error,'invalid_session');
  assert.equal((await command({op:'open'})).side,'stable');
  assert.deepEqual(reads,['stable','candidate']);
});
