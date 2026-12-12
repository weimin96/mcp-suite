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
