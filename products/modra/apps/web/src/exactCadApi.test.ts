/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import {api,RevisionChangedError} from './api';

type FetchCall={url:string;init:RequestInit|undefined};
const originalFetch=globalThis.fetch;

function stub(response:(call:FetchCall)=>Response){
  const calls:FetchCall[]=[];
  globalThis.fetch=(input:RequestInfo|URL,init?:RequestInit)=>{
    const call={url:String(input),init};
    calls.push(call);
    return Promise.resolve(response(call));
  };
  return calls;
}

function json(value:unknown,status=200){
  return new Response(JSON.stringify(value),{
    status,headers:{'Content-Type':'application/json'}
  });
}

test.afterEach(()=>{globalThis.fetch=originalFetch;});

test('reads the exact CAD document at an explicit revision',async()=>{
  const calls=stub(()=>json({
    projectId:'project-1',revision:7,source:'v1',exactCad:null
  }));
  const response=await api.exactCad.get('project-1',7);
  assert.equal(calls[0].url,'/api/projects/project-1/exact-cad?revision=7');
  assert.equal(response.revision,7);
});

test('saves a replacement JSON document with baseRevision',async()=>{
  const calls=stub(()=>json({projectId:'project-1',revision:8,source:'v1',exactCad:{schemaVersion:1,document:{version:1,units:'mm',features:[],outputs:[]},outputs:[]}},201));
  const document={version:1,units:'mm',features:[],outputs:[]};
  await api.exactCad.save('project-1',7,document);
  assert.equal(calls[0].url,'/api/projects/project-1/exact-cad');
  assert.equal(calls[0].init?.method,'POST');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)),{
    baseRevision:7,document
  });
});

test('patches one typed feature with kind, featureId and params',async()=>{
  const calls=stub(()=>json({projectId:'project-1',revision:8,source:'v1',exactCad:{schemaVersion:1,document:{version:1,units:'mm',features:[],outputs:[]},outputs:[]}}));
  const patch={kind:'box' as const,featureId:'plate',params:{size:[24,20,4]}};
  await api.exactCad.patch('project-1',7,patch);
  assert.equal(calls[0].init?.method,'PATCH');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)),{
    baseRevision:7,patch
  });
});

test('clears the exact CAD document with a JSON DELETE body',async()=>{
  const calls=stub(()=>new Response(null,{status:204}));
  const response=await api.exactCad.remove('project-1',7);
  assert.equal(calls[0].init?.method,'DELETE');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)),{baseRevision:7});
  assert.equal(response,undefined);
});

test('maps exact CAD 409 responses to the shared revision conflict error',async()=>{
  stub(()=>json({error:'项目版本已变化'},409));
  await assert.rejects(
    ()=>api.exactCad.get('project-1',7),
    (error:unknown)=>error instanceof RevisionChangedError&&/项目版本已变化/.test(error.message)
  );
});

test('maps committed OCCT measurement fields without inventing a mesh',async()=>{
  stub(()=>json({projectId:'project-1',revision:8,source:'v2',exactCad:{schemaVersion:1,
    document:{version:1,units:'mm',features:[],outputs:[]},outputs:[{exact:true,
      outputId:'part',featureId:'box',kind:'solid',volumeMm3:24,areaMm2:52,
      centerOfMassMm:[1,1.5,2],bounds:{min:[0,0,0],max:[2,3,4]},
      topology:{faces:6,edges:12,vertices:8},mesh:null}]}}));
  const value=await api.exactCad.get('project-1',8);
  assert.deepEqual((value.outputs as any[])[0].inspection,{valid:true,kind:'solid',volume:24,area:52,
    center_of_mass:[1,1.5,2],bounds:{min:[0,0,0],max:[2,3,4]},topology:{faces:6,edges:12,vertices:8}});
});
