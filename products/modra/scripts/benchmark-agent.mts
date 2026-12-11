import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {mcpServer} from '../apps/server/src/mcp.js';
import {createRemoteService} from '../apps/server/src/remote-service.js';

const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
const root=await mkdtemp(join(tmpdir(),'modra-agent-benchmark-'));
const pool=createRemoteService({projectRoot:root});
const service=pool.forSpace('default');

async function run(compact:boolean){
  const project=await service.create('Through-hole benchmark');
  const {id:projectId,revision:baseRevision}=project;
  const targetId=project.objects[0].id;
  const server=mcpServer(service,undefined,undefined,compact);
  const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'modra-agent-benchmark',version:'1.0.0'});
  let requestBytes=0,responseBytes=0,calls=0;
  const sendRequest=clientWire.send.bind(clientWire),sendResponse=serverWire.send.bind(serverWire);
  clientWire.send=async(message,options)=>{
    requestBytes+=bytes(message);
    if('method' in message&&message.method==='tools/call')calls++;
    return sendRequest(message,options);
  };
  serverWire.send=async(message,options)=>{
    responseBytes+=bytes(message);
    return sendResponse(message,options);
  };
  const call=async(name:string,args:Record<string,unknown>)=>{
    const result=await client.callTool({name,arguments:args});
    assert.equal(result.isError??false,false,JSON.stringify(result.content));
    const content=(result.content as {text:string}[])[0];
    return JSON.parse(content.text);
  };
  try{
    await server.connect(serverWire);
    await client.connect(clientWire);
    requestBytes=responseBytes=0;
    const listing=await client.listTools();
    const discovery={requestBytes,responseBytes,tools:listing.tools.length,
      inputSchemaBytes:bytes(listing.tools.map(tool=>tool.inputSchema))};
    requestBytes=responseBytes=0;
    const params={radius:7,height:60};
    const position=[4,20,0];
    const started=performance.now();
    if(compact){
      await call('model_execute',{projectId,baseRevision,format:'v1',mode:'commit',commands:[
        {op:'add',alias:'cutter',kind:'cylinder',params,position},
        {op:'update',id:{alias:'cutter'},patch:{name:'Through-hole cutter'}},
        {op:'boolean',targetId:{select:{name:project.objects[0].name,kind:'box'}},
          toolId:{alias:'cutter'},operation:'subtract'}
      ]});
    }else{
      const added=await call('model_add_primitive',{projectId,baseRevision,kind:'cylinder',params,position,preview:false});
      const updated=await call('model_update_object',{projectId,baseRevision:added.revision,
        objectId:added.object.id,name:'Through-hole cutter',preview:false});
      await call('model_boolean',{projectId,baseRevision:updated.revision,targetId,
        toolId:added.object.id,operation:'subtract',preview:false});
    }
    const edits={calls,requestBytes,responseBytes,durationMs:Number((performance.now()-started).toFixed(2))};
    const saved=await service.get(projectId);
    const cutter=saved.objects.find(object=>object.name==='Through-hole cutter');
    const feature=saved.objects.find(object=>object.id===targetId)?.modifiers?.[0];
    assert.ok(cutter&&feature&&feature.toolId===cutter.id&&feature.operation==='subtract');
    assert.equal(saved.objects.length,2);
    assert.equal(saved.revision,compact?2:4);
    const {triangles,bounds}=await service.mesh(projectId);
    return {discovery,edits,result:{triangles,bounds,revision:saved.revision}};
  }finally{
    await client.close();
    await server.close();
  }
}

try{
  await service.list(); // Start the worker before timing either workflow.
  const runs=[];
  for(let i=0;i<3;i++){
    const [first,second]=i%2===0?[false,true]:[true,false];
    const a=await run(first),b=await run(second);
    const [legacy,batch]=first?[b,a]:[a,b];
    assert.deepEqual(batch.result.bounds,legacy.result.bounds);
    assert.equal(batch.result.triangles,legacy.result.triangles);
    runs.push({legacy,batch});
  }
  console.log(JSON.stringify({task:'Create, rename and subtract a through-hole cutter',
    transport:'in-memory MCP JSON-RPC',modelMeasured:false,runs},null,2));
}finally{
  await pool.close();
  await rm(root,{recursive:true,force:true});
}
