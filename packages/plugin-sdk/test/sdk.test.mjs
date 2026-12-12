import test from 'node:test';
import assert from 'node:assert/strict';
import {startPlugin,z,registerAppResource,registerAppTool,RESOURCE_MIME_TYPE,configFromEnv} from '../src/index.mjs';
import {createGuestInvoker} from '../src/runner.mjs';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('SDK configuration and real MCP Apps resource with authenticated HTTP',async()=>{
 const uri='ui://fixture/echo';
 const token='fixture-secret-token-123';
 const plugin=await startPlugin({name:'fixture',version:'1.0.0',host:'127.0.0.1',port:0,token,register(server){
  registerAppResource(server,'echo view',uri,{mimeType:RESOURCE_MIME_TYPE},async()=>({contents:[{uri,mimeType:RESOURCE_MIME_TYPE,text:'<h1>Echo</h1>'}]}));
  registerAppTool(server,'echo',{description:'Echo text',inputSchema:z.object({text:z.string()}),_meta:{ui:{resourceUri:uri}}},async({text})=>({content:[{type:'text',text}],structuredContent:{text}}));
 }});
 const client=new Client({name:'fixture-client',version:'1.0.0'},{versionNegotiation:{mode:'legacy'},capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:[RESOURCE_MIME_TYPE]}}}});
 try{
  assert.equal((await fetch(plugin.origin+'/health')).status,200);
  assert.equal((await fetch(plugin.origin+'/mcp')).status,401);
  assert.equal((await fetch(plugin.origin+'/mcp',{headers:{Origin:'http://fixture.invalid'}})).status,403);
  await client.connect(new StreamableHTTPClientTransport(new URL(plugin.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  const tools=await client.listTools();assert.equal(tools.tools[0]._meta.ui.resourceUri,uri);
  const resources=await client.listResources();assert.equal(resources.resources[0].uri,uri);
  const html=await client.readResource({uri});assert.equal(html.contents[0].text,'<h1>Echo</h1>');
  const result=await client.callTool({name:'echo',arguments:{text:'proof'}});assert.deepEqual(result.structuredContent,{text:'proof'});
  assert.equal(configFromEnv({MCP_UPSTREAM_TOKEN:token,PLUGIN_PORT:'0',MCP_RESOURCE_DATA_DIR:'/data'}).resources.dataDir,'/data');
  assert.throws(()=>configFromEnv({MCP_UPSTREAM_TOKEN:''}));
 }finally{await client.close();await plugin.close();}
});
test('guest execution rejects malformed JSON, times out and enforces concurrency',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'plugin-guest-test-'));
 try{
  const entry=join(dir,'guest');
  await writeFile(entry,'#!/bin/sh\ncat >/dev/null\nprintf \'{"value":42}\'\n',{mode:0o700});
  const descriptor={engine:'binary',entry,timeoutMs:3000};
  const invoke=createGuestInvoker(descriptor);
  assert.deepEqual((await invoke('echo',{})).structuredContent,{value:42});
  await writeFile(entry,'#!/bin/sh\ncat >/dev/null\nsleep 10\n',{mode:0o700});
  const slow=createGuestInvoker({...descriptor,timeoutMs:500});
  const tasks=Array.from({length:5},()=>slow('echo',{}));
  const all=await Promise.all(tasks);
  assert.match(all[4].content[0].text,/busy/);
  for(const result of all.slice(0,4))assert.match(result.content[0].text,/timed out/);
  await writeFile(entry,'#!/bin/sh\ncat >/dev/null\nprintf invalid\n',{mode:0o700});
  assert.match((await invoke('echo',{})).content[0].text,/invalid JSON/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('SDK standalone deterministic signed release includes only a manifest and requires pinned images',async()=>{
 const {generateKeyPairSync}=await import('node:crypto');
 const {gunzipSync}=await import('node:zlib');
 const {createReleasePackage}=await import('../src/release.mjs');
 const key=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
 const manifest={schemaVersion:1,id:'fixture.release',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'example/plugin@sha256:'+'a'.repeat(64),port:8080}};
 const first=createReleasePackage(manifest,key),second=createReleasePackage(manifest,key);
 assert.deepEqual(first.compressed,second.compressed);
 assert.deepEqual(JSON.parse(gunzipSync(first.compressed)),first.envelope);
 const tar=gunzipSync(Buffer.from(first.envelope.package,'base64'));
 assert.equal(tar.subarray(0,100).toString().split('\0')[0],'package/plugin-manifest.json');
 assert.throws(()=>createReleasePackage({...manifest,runtime:{...manifest.runtime,image:'example/plugin:latest'}},key),/immutable/);
 assert.throws(()=>createReleasePackage({...manifest,unknownField:true},key));
});

test('scoped plugin identity separates request and viewer proofs, rejects tampering and expires',async()=>{
 const {signScopedPluginIdentity,verifyScopedPluginIdentity}=await import('../dist/plugin-identity.js');
 const secret='ab'.repeat(32),now=1700000000000;
 const scope={kind:'request',pluginId:'fixture.scope',keyId:'11111111-1111-4111-8111-111111111111',spaceId:'22222222-2222-4222-8222-222222222222',instance:'a'.repeat(64),sessionId:'test-map',appOrigin:'https://fixture.apps.example.test'};
 const token=signScopedPluginIdentity(secret,scope,now);
 assert.equal(verifyScopedPluginIdentity(secret,token,'request',now).keyId,scope.keyId);
 assert.equal(verifyScopedPluginIdentity(secret,token,'viewer',now),undefined);
 assert.equal(verifyScopedPluginIdentity('cd'.repeat(32),token,'request',now),undefined);
 assert.equal(verifyScopedPluginIdentity(secret,token,'request',now+60001),undefined);
 const changed=token.replace(/\.[A-Za-z0-9_-]/,m=>m==='.A'?'.B':'.A');
 assert.equal(verifyScopedPluginIdentity(secret,changed,'request',now),undefined);
 assert.throws(()=>signScopedPluginIdentity(secret,{...scope,appOrigin:'https://fixture.example/path'},now));
});

test('common scoped Viewer entry binds audience, purpose, session and expiry',async()=>{
 const {signScopedPluginIdentity,verifyPluginScope,createScopedViewerEntry}=await import('../dist/plugin-identity.js');
 const secret='ab'.repeat(32),now=1700000000000;
 const scope={kind:'request',pluginId:'fixture.scope',keyId:'11111111-1111-4111-8111-111111111111',spaceId:'22222222-2222-4222-8222-222222222222',instance:'a'.repeat(64),sessionId:'external-map',appOrigin:'https://fixture.apps.example.test'};
 const token=signScopedPluginIdentity(secret,scope,now);
 const identity=verifyPluginScope(secret,token,'request','fixture.scope',now);
 assert.ok(identity);
 assert.equal(verifyPluginScope(secret,token,'request','fixture.other',now),undefined);
 const url=createScopedViewerEntry(secret,identity,'internal-map',{ticket:'a&b'},now+1);
 assert.equal(url.origin,scope.appOrigin);
 assert.equal(url.search,'');
 assert.equal(new URLSearchParams(url.hash.slice(1)).get('ticket'),'a&b');
 const viewer=verifyPluginScope(secret,url.pathname.split('/').at(-1),'viewer','fixture.scope',now+1);
 assert.equal(viewer.sessionId,'internal-map');
 assert.equal(viewer.keyId,scope.keyId);
 assert.equal(viewer.spaceId,scope.spaceId);
 assert.equal(viewer.instance,scope.instance);
 assert.throws(()=>createScopedViewerEntry(secret,identity,undefined,undefined,now+60001));
 assert.throws(()=>createScopedViewerEntry(secret,viewer,undefined,undefined,now+2));
});
