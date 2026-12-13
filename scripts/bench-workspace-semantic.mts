import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {release,tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import express from 'express';
import {discoveryModel} from '../apps/control-plane/src/workspace-semantic.js';
import {evaluate,holdout,tools,verification} from '../apps/control-plane/test/workspace-discovery-eval.js';
import {ids} from '../apps/control-plane/test/workspace-fixture.js';
import {workday} from '../apps/control-plane/test/workspace-semantic-tasks.js';

const splits={holdout,verification,workday};
const warm=!process.argv.includes('--uncached');
const reverse=process.argv.includes('--reverse');
const bpe=process.argv.includes('--tokens')?createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base'):undefined;
const measure=bpe?(value:unknown)=>bpe.encode(JSON.stringify(value)).length:undefined;
const queries=new Set(Object.values(splits).flat().map(t=>t.query));
const labels=new Set(ids.flatMap(id=>tools(id).map(tool=>
  [tool.title,tool.description,...tool._meta['mcp-suite.io/tags']].join('。'))));
const round=(ms:number)=>Number(ms.toFixed(2));
const metrics=()=>({batches:0,queryVectors:0,labelVectors:0,inferredTokens:0,postedVectors:0,requestBytes:0,responseBytes:0});
type Embedding={tokens:number;values:number[]};

// A real offline model with fixture-only data and real loopback transport.
// Precompute only authorized, synthetic labels; all queries are inferred live.
test('paired discovery A/B: Apple NaturalLanguage, synthetic HTTP / MCP / SQLite',async t=>{
  assert.equal(process.platform,'darwin','requires macOS with the installed zh-Hans contextual model');
  const dir=await mkdtemp(join(tmpdir(),'suite-discovery-ab-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const swift=fileURLToPath(new URL('./fixtures/workspace-semantic-apple.swift',import.meta.url));
  const exe=join(dir,'offline');
  execFileSync('swiftc',['-O',swift,'-o',exe]);
  const start=performance.now();
  const child=spawn(exe,[],{stdio:['pipe','pipe','inherit']});
  const stream=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const exit=once(child,'close');
  t.after(async()=>{child.stdin.end();await exit;});
  async function read(){
    const line=await stream.next();
    assert.ok(!line.done,'offline model did not produce an embedding; check installed assets and revision');
    return JSON.parse(line.value);
  }
  const model=await read(),loadMs=round(performance.now()-start);
  async function infer(input:string[]):Promise<Embedding[]>{
    child.stdin.write(JSON.stringify(input)+'\n');
    const vectors=await read();
    assert.equal(vectors.length,input.length);
    return vectors;
  }
  const cache=new Map<string,Embedding>();
  const preparedAt=performance.now();
  if(warm){
    const values=await infer([...labels]);
    [...labels].forEach((label,i)=>cache.set(label,values[i]));
  }
  t.diagnostic(JSON.stringify({model,os:release(),loadMs,warm,preparationMs:round(performance.now()-preparedAt),
    preparedLabels:cache.size,preparedTokens:[...cache.values()].reduce((n,x)=>n+x.tokens,0),
    tokenizer:bpe?'o200k_base':null,order:reverse?'hybrid-first':'lexical-first'}));

  const app=express();
  let cost=metrics();
  app.post('/v1/embeddings',express.json({limit:'256kb'}),async(req,res)=>{
    const input:string[]=req.body.input;
    // Never turn this fixture into an arbitrary local inference service.
    if(req.body.model!==model.id||!Array.isArray(input)||!input.length||input.length>64||
      !input.every(text=>queries.has(text)||labels.has(text)))return res.status(400).end();
    const usage=cost;
    usage.batches++;
    usage.requestBytes+=Number(req.get('content-length'));
    usage.postedVectors+=input.length;
    const live=input.filter(text=>!cache.has(text));
    const values=live.length?await infer(live):[];
    for(const [i,text] of live.entries()){
      if(queries.has(text))usage.queryVectors++;
      else usage.labelVectors++;
      usage.inferredTokens+=values[i].tokens;
    }
    let i=0;
    const data=input.map((text,index)=>({index,embedding:(cache.get(text)??values[i++]).values}));
    const json=JSON.stringify({model:model.id,data});
    usage.responseBytes+=Buffer.byteLength(json);
    res.type('application/json').send(json);
  });
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));});
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address==='object');
  const provider=discoveryModel({
    MCP_CONTROL_DISCOVERY_MODEL:model.id,
    MCP_CONTROL_DISCOVERY_EMBEDDINGS:'http://127.0.0.1:'+address.port+'/v1/embeddings',
  });
  assert.ok(provider);
  const modes=reverse?[provider,undefined]:[undefined,provider];
  let degraded=0;
  for(const [split,tasks] of Object.entries(splits)){
    for(const discovery of modes){
      cost=metrics();
      const result=await evaluate(t,tasks,measure,discovery);
      t.diagnostic(JSON.stringify({split,mode:discovery?'hybrid':'lexical',...result,cost}));
      if(discovery)degraded+=tasks.length-(result.modelQueries??0);
      else assert.equal(cost.batches,0);
    }
  }
  assert.equal(degraded,0,'model fallback(s); do not claim a complete model A/B');
});
