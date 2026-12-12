// Verify the shipped image under the same read-only/container-volume policy.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {unzipSync,strFromU8} from 'fflate';
const image=process.env.PPT_SMOKE_IMAGE??'mcp-suite/ppt-mcp:0.2.0';
const suffix=randomBytes(8).toString('hex'),name='ppt-storage-fixture-'+suffix,volume=name+'-data';
const token=randomBytes(32).toString('hex');
const docker=(args,options={})=>execFileSync('docker',args,{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe'],...options}).trim();
let origin;
async function start(){
 docker(['run','-d','--name',name,'--read-only','--cap-drop','ALL','--security-opt','no-new-privileges=true','--publish','127.0.0.1::9120','--mount','type=volume,src='+volume+',dst=/data','--env','MCP_UPSTREAM_TOKEN',image],{env:{...process.env,MCP_UPSTREAM_TOKEN:token}});
 const port=docker(['port',name,'9120/tcp']).split(':').at(-1);
 origin='http://127.0.0.1:'+port;
 for(let i=0;i<40;i++){
  try{if((await fetch(origin+'/health',{signal:AbortSignal.timeout(1000)})).ok)return;}catch{}
  await sleep(250);
 }
 throw Error('PPT fixture failed readiness');
}
try{
 docker(['volume','create','--label','io.mcp-suite.test='+suffix,volume]);
 await start();
 const client=new Client({name:'storage-fixture',version:'1.0.0'},{versionNegotiation:{mode:'legacy'}});
 let artifact;
 try{
  await client.connect(new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{requestInit:{headers:{Authorization:'Bearer '+token}}}),{timeout:5000});
  const result=await client.callTool({name:'create_presentation',arguments:{title:'持久化验收',slides:[{title:'复验',body:'恢复后内容一致'}]}});
  assert.ok(!result.isError);artifact=result.structuredContent;
 }finally{await client.close();}
 const download=async(key)=>fetch(origin+artifact.downloadPath,{headers:{Authorization:'Bearer '+token,'x-ppt-artifact-key':key}});
 const first=await download(artifact.artifactKey);assert.equal(first.status,200);
 const bytes=Buffer.from(await first.arrayBuffer());
 assert.match(strFromU8(unzipSync(bytes)['ppt/slides/slide1.xml']),/恢复后内容一致/);
 docker(['rm','-f',name]);await start();
 assert.equal((await download('A'.repeat(43))).status,404);
 const second=await download(artifact.artifactKey);assert.equal(second.status,200);assert.deepEqual(Buffer.from(await second.arrayBuffer()),bytes);
 console.log('PASS actual read-only PPT image, persistent volume, container replacement, credential check and identical PPTX');
}finally{
 try{docker(['rm','-f',name]);}catch{}
 try{if(docker(['volume','inspect','--format','{{index .Labels "io.mcp-suite.test"}}',volume])===suffix)docker(['volume','rm',volume]);}catch{}
}
