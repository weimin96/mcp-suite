import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,symlink} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createWorkspaceProducer} from '@mcp-suite/plugin-sdk/workspace';

const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const prefix='studio.planning',geo='application/geo+json',doc='application/json';
const identity=()=>({kind:'request',spaceId:randomUUID(),keyId:randomUUID()});
const token=()=> 'mcpinput_'+randomBytes(32).toString('base64url');
function reference(spaceId,bytes,producer=prefix){
  return {schemaVersion:1,spaceId,producer,artifactId:randomUUID(),revision:1,type:geo,digest:hash(bytes),size:bytes.length};
}
function session(producer,identity,auth=identity){
  const entries=new Map();
  producer.register({registerTool(name,info,execute){
    entries.set(name,async body=>{
      const result=await execute(info.inputSchema.parse(body));
      if(!result.isError)info.outputSchema.parse(result.structuredContent);
      return result;
    });
  }},{'x-mcp-workspace-space':identity.spaceId,'x-mcp-workspace-key-id':identity.keyId},auth);
  return Object.fromEntries(entries);
}
async function setup(t){
  const directory=await mkdtemp(join(tmpdir(),'producer-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return {pluginId:prefix,directory};
}

test('signed source: version bytes are immutable; only verified same-space calls can renew one-use, ephemeral tickets',async t=>{
  const options=await setup(t),actor=identity(),alien=identity();
  const bytes=Buffer.from('{"feature":1}'),ref=reference(actor.spaceId,bytes);
  let p=createWorkspaceProducer(options);
  const first=p.publish(actor.spaceId,bytes,geo,'geojson');
  const second=p.publish(actor.spaceId,bytes,geo,'geojson');
  assert.equal(first.file,second.file);
  assert.notEqual(first.key,second.key);
  assert.notEqual(first.file,p.publish(alien.spaceId,bytes,geo,'geojson').file);
  assert.equal(p.download(first.file,first.key,alien.spaceId),undefined);
  assert.equal(p.download(first.file,first.key,actor.spaceId).headers['X-MCP-Artifact-Space'],actor.spaceId);
  assert.equal(p.download(first.file,first.key,actor.spaceId),undefined);
  p.close();
  const storage=await readFile(join(options.directory,'workspace-v1','producer.sqlite'));
  assert.equal(storage.includes(second.key),false);
  assert.throws(()=>createWorkspaceProducer({...options,pluginId:'another.studio'}),/owner/);
  p=createWorkspaceProducer(options);
  t.after(()=>p.close());
  assert.equal(p.download(second.file,second.key,actor.spaceId),undefined);
  const renew=(who,auth,changes={})=>session(p,who,auth).workspace_artifact_ticket({file:first.file,ref:{...ref,...changes}});
  for(const denied of [await renew(actor,alien),await renew(alien,alien,{spaceId:alien.spaceId}),
    await renew(actor,{...actor,kind:'viewer-request'}),await renew(actor,{...actor,keyId:randomUUID()}),
    await renew(actor,actor,{digest:hash('changed')}),await renew(actor,actor,{producer:'studio.other'}),
    await renew(actor,actor,{type:doc}),await renew(actor,actor,{size:1})])assert.equal(denied.isError,true);
  const {structuredContent}=await renew(actor,actor);
  assert.deepEqual(Buffer.from(p.download(first.file,structuredContent.key,actor.spaceId).bytes),bytes);
});

test('verified exchange: no read-only execution, no duplicate active job, no wrong digest or stale replay, recover by step after restart',async t=>{
  const options=await setup(t),actor=identity(),input=Buffer.from('{"heightM":11}');
  const {resolve, promise}=Promise.withResolvers(),entered=Promise.withResolvers();
  const urls=[],responses=['redirect','bad','good'];
  const http=createServer((req,res)=>{
    urls.push(req.url);
    if(!req.headers.authorization?.startsWith('Bearer mcpinput_'))return res.writeHead(401).end();
    const mode=responses.shift();
    if(mode==='redirect')return res.writeHead(307,{location:'/wrong'}).end();
    res.writeHead(200,{'content-type':geo}).end(mode==='bad'?Buffer.alloc(input.length):input);
  });
  http.listen(0,'127.0.0.1');
  await once(http,'listening');
  t.after(()=>{http.close();http.closeAllConnections();});
  let conversions=0;
  const conversion={from:geo,to:doc,extension:'json',title:'指标',gateway:'http://127.0.0.1:'+http.address().port,
    maxInputBytes:32,async convert(bytes){
      assert.deepEqual(bytes,input);
      entered.resolve();conversions++;await promise;
      return Buffer.from('{"buildings":1}');
    }};
  const args={schemaVersion:1,stepId:randomUUID(),input:reference(actor.spaceId,input,'studio.map'),outputType:doc};
  let p=createWorkspaceProducer({...options,conversion});
  const api=session(p,actor,'service');
  const run=(changes={})=>api.workspace_transform({...args,transferToken:token(),...changes});
  assert.equal((await api.workspace_result(args)).isError,true);
  assert.equal((await run({input:{...args.input,size:33}})).isError,true);
  await assert.rejects(run({url:conversion.gateway+'/wrong'}));
  assert.deepEqual(urls,[]);
  assert.equal((await run()).isError,true);
  assert.equal((await run()).isError,true);
  const active=run();
  await entered.promise;
  assert.equal((await run()).isError,true);
  resolve();
  const first=(await active).structuredContent;
  assert.equal(first.inputDigest,hash(input));
  assert.equal((await run()).structuredContent.file,first.file);
  p.close();
  p=createWorkspaceProducer({...options,conversion});
  t.after(()=>p.close());
  const recovered=session(p,actor);
  assert.equal((await recovered.workspace_result({...args,input:{...args.input,revision:2}})).isError,true);
  assert.equal((await recovered.workspace_transform({...args,input:{...args.input,artifactId:randomUUID()},transferToken:token()})).isError,true);
  const {file,key}=(await recovered.workspace_result(args)).structuredContent;
  assert.equal(file,first.file);
  assert.equal(p.download(first.file,first.key),undefined);
  assert.deepEqual(Buffer.from(p.download(file,key).bytes),Buffer.from('{"buildings":1}'));
  assert.equal(conversions,1);
  assert.deepEqual(urls,Array(3).fill('/api/workspace/v1/input'));
});

test('no user URL, path traversal, symlink or insecure database target',async t=>{
  const options=await setup(t);
  for(const gateway of ['file:///tmp/db','https://user:pass@host','http://host/sub','https://host#fragment','https://host?query']){
    assert.throws(()=>createWorkspaceProducer({...options,conversion:{gateway}}),/origin/);
  }
  assert.throws(()=>createWorkspaceProducer({...options,directory:'relative'}),/absolute/);
  await symlink(options.directory,join(options.directory,'workspace-v1'));
  assert.throws(()=>createWorkspaceProducer(options),/private/);
});
