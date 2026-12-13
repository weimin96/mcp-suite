import test from 'node:test';
import assert from 'node:assert/strict';
import {compareSnapshots,contractSnapshot,inspectManifest} from '../src/cli-contract.mjs';
import {validatePluginManifest} from '../dist/plugin-manifest.js';
import {fingerprintToolSchema,isMcpToolName} from '../dist/plugin-release.js';
import {serveStudio} from '../src/devtools/server.mjs';

const manifest=validatePluginManifest({schemaVersion:1,id:'fixture.lab',version:'1.0.0',capabilities:['mcp'],
  runtime:{kind:'container',image:'lab/app:1',port:8080},
  config:[{key:'REPORT',type:'string',default:'private-value'}],
  permissions:{network:'outbound',calls:['demo.data']},resources:{services:['redis']},
  dataSchema:{writeVersion:1,readVersions:[1,2]}});
const snapshot=(m=manifest)=>({id:m.id,version:m.version,contract:contractSnapshot(m),uiResources:[],
  tools:[{name:'find',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id']}}]});

test('offline report shares conservative schema and data rules; metadata excludes config values',()=>{
  assert.ok(!JSON.stringify(snapshot()).includes('private-value'));
  assert.deepEqual(inspectManifest(manifest).notices,['outbound_network','requires_call_grants','requires_service_bindings','image_pin_required_before_signing']);
  const baseline=snapshot(),candidate=snapshot();
  candidate.tools[0].inputSchema.properties.size={type:'integer'};
  const optional=compareSnapshots(baseline,candidate);
  assert.deepEqual(optional.tools.changed,['find']);
  assert.equal(optional.requiresReview,false);
  candidate.tools[0].inputSchema.required.push('size');
  assert.deepEqual(compareSnapshots(baseline,candidate).tools.incompatible,['find']);
  candidate.tools[0].name='other';
  const removed=compareSnapshots(baseline,candidate);
  assert.deepEqual(removed.tools.added,['other']);
  assert.deepEqual(removed.tools.removed,['find']);
  assert.equal(removed.requiresReview,true);
  const edited=snapshot({...manifest,version:'1.1.0',permissions:{network:'private'},resources:undefined,
    config:[{key:'REPORT',type:'string',default:'new-value'}],dataSchema:{writeVersion:2,readVersions:[1,2]}});
  const report=compareSnapshots(baseline,edited);
  assert.equal(report.data.status,'compatible');
  assert.deepEqual(report.review,['permissions','configuration','resources','checkpoint']);
  assert.ok(!JSON.stringify(report).includes('new-value'));
});

test('malformed tools, invalid App binding and mixed plugin identities are not successful comparisons',()=>{
  const before=snapshot(),after=snapshot();
  assert.equal(isMcpToolName('x'.repeat(96),'y'.repeat(31)),false);
  for(const bad of [{},{type:'array'},{type:'object',properties:{x:2}},{type:'object',required:['x','x']}])
    assert.throws(()=>fingerprintToolSchema(bad));
  assert.throws(()=>fingerprintToolSchema({type:'object'},{type:'boolean'}));
  assert.throws(()=>compareSnapshots(before,{...after,tools:[...after.tools,...after.tools]}),/duplicate/);
  assert.throws(()=>compareSnapshots(before,snapshot({...manifest,id:'fixture.different'})),/different/);
  after.tools[0].uiResource='ui://test/view';
  assert.throws(()=>compareSnapshots(before,after),/unknown App/);
  after.uiResources.push({uri:'ui://test/view',sha256:'a'.repeat(64)});
  assert.deepEqual(compareSnapshots(after,before).review,['app_resource_removed','app_binding']);
});

test('studio serializes manual and App writes; no implicit retries or leaked upstream errors',async()=>{
  const stop=new AbortController();
  const {promise:ready,resolve:started}=Promise.withResolvers();
  const {promise:invoked,resolve:mark}=Promise.withResolvers();
  const {promise:hold,resolve:release}=Promise.withResolvers();
  let calls=0;
  const probe=snapshot();
  probe.tools[0].uiResource='ui://fixture/view';
  const server=serveStudio({snapshot:probe,signal:stop.signal,call:async()=>{
    calls++;mark();await hold;throw Error('raw-private-error');
  }},address=>started(new URL(address)));
  try{
    const url=await Promise.race([ready,server]);
    const post=action=>fetch(url.origin+'/session',{method:'POST',signal:AbortSignal.timeout(5000),
      headers:{origin:url.origin,'content-type':'application/json',authorization:'Bearer '+url.hash.slice(1)},
      body:JSON.stringify({action,tool:'find',arguments:{id:'x'}})});
    const first=post('call');
    await Promise.race([invoked,first.then(()=>{throw Error('First request not dispatched');})]);
    assert.equal((await post('invoke')).status,409);
    release();
    const reply=await first;
    assert.equal(reply.status,502);
    assert.ok(!(await reply.text()).includes('raw-private-error'));
    assert.equal(calls,1);
  }finally{release();stop.abort();await server;}
});
