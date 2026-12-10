import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import {
  ControlError, createDefaultLayerReader, MAX_DEFAULT_LAYER_BYTES, validateDefaultLayerTree,
} from '../dist/index.js'

const layer=(id='land',source={kind:'xyz',url:'/tiles/{z}/{x}/{y}.png',maxZoom:17})=>
  ({kind:'layer',id,name:'道路',visible:true,opacity:0.8,source})
const group=(id,children)=>({kind:'group',id,name:'矢量底图',children})
const tree=(product='openlayers',nodes=[group('sources',[layer()])])=>({schemaVersion:1,product,nodes})
const wms={kind:'wms',url:'https://tiles.example.org/wms',layers:'district:林地,roads',version:'1.3.0',styles:',night',format:'image/png'}
const wmts={kind:'wmts',url:'/tiles/wmts',layer:'roads',style:'default',matrixSet:'EPSG:3857',matrixIds:['0','1','2']}
const bad=(fn)=>assert.throws(fn,/Invalid default layer tree/)
const fails=status=>error=>error instanceof ControlError && error.status===status

test('versioned product tree is strict; array order and zero visibility / opacity are preserved',()=>{
  const input=tree('openlayers',[group('g',[layer('wms',wms),layer('wmts',wmts)]),{...layer('xyz'),visible:false,opacity:0}])
  assert.deepEqual(validateDefaultLayerTree(input,'openlayers'),input)
  assert.deepEqual(validateDefaultLayerTree(tree('cesium',[]),'cesium'),tree('cesium',[]))
  validateDefaultLayerTree(tree('cesium',[layer('tms',{kind:'xyz',url:'http://[::1]:123/tiles/{z}/{x}/{-y}.png'})]),'cesium')
  for (const input of [tree('openlayers'),tree('modra'),{...tree('cesium'),schemaVersion:2},tree('cesium',[layer('w',wms)]),tree('cesium',[layer('w',wmts)])])
    bad(()=>validateDefaultLayerTree(input,'cesium'))
  for (const input of [tree('openlayers',[layer(),group('g',[layer()])]),tree('openlayers',[layer('has spaces')]),
    tree('openlayers',[layer('constructor')]),tree('openlayers',[{...layer(),token:'private'}]),tree('openlayers',[{...layer(),opacity:NaN}]),
    tree('openlayers',[{...layer(),visible:1}]),tree('openlayers',[{...layer(),name:'  '}]),{...tree(),__unexpected:1}])
    bad(()=>validateDefaultLayerTree(input,'openlayers'))
})

test('only supported public, fixed endpoints and product-specific raster parameters can be published',()=>{
  const attempt=(source)=>validateDefaultLayerTree(tree('openlayers',[layer('source',source)]),'openlayers')
  for (const url of ['//example.org/{z}/{x}/{y}','https://alice:pw@example.org/{z}/{x}/{y}','https://{x}.example/{z}/{x}/{y}',
    'https://abc.example/{z}/{x}/{y}?token=private','#test','/foo/{z}/{x}','/foo/{z}/{x}/{y}/{-y}',
    '/bad/{foo}/{x}/{y}/{z}','https://x.example/dir/{z}/{x}/{y}#foo','/x/\\host/{z}/{x}/{y}','data:plain,hi','https:///wrong/{z}/{x}/{y}'])
    bad(()=>attempt({kind:'xyz',url}))
  for (const source of [{...wms,layers:'x, '},{...wms,styles:'one'},{...wms,version:'1.2.0'},{...wmts,matrixIds:['0','0']},
    {...wmts,format:'image/svg+xml'},{...wmts,url:'/wmts/{layer}'},{...wmts,privateKey:'redacted'},{...layer().source,maxZoom:1.25}])
    bad(()=>attempt(source))
})

test('caps apply to total nodes, nested depth and UTF-8 bytes, not only one array or JS code units',()=>{
  const nodes=Array.from({length:256},(_,i)=>layer('x'+i))
  validateDefaultLayerTree(tree('cesium',nodes),'cesium')
  bad(()=>validateDefaultLayerTree(tree('cesium',[group('root',nodes)]),'cesium'))
  const nested=depth=>Array.from({length:depth-1},(_,i)=>'g'+i).reduce((n,id)=>group(id,[n]),layer())
  validateDefaultLayerTree(tree('openlayers',[nested(8)]),'openlayers')
  bad(()=>validateDefaultLayerTree(tree('openlayers',[nested(9)]),'openlayers'))
  const large=tree('openlayers',nodes.map(n=>({...n,name:'林'.repeat(200)})))
  assert.ok(JSON.stringify(large).length<MAX_DEFAULT_LAYER_BYTES)
  assert.ok(Buffer.byteLength(JSON.stringify(large))>MAX_DEFAULT_LAYER_BYTES)
  bad(()=>validateDefaultLayerTree(large,'openlayers'))
})

async function serve(t,handle) {
  const server=createServer((req,res)=>{handle(req,res).catch(()=>{res.statusCode=500;res.end()})})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve))})
  return {url:'http://127.0.0.1:'+server.address().port,adapterToken:'internal-test-only'}
}

test('reader coalesces overlapping requests, pins product and isolated snapshots, never falls back after withdrawal/revocation',async t=>{
  const publication={revision:2,tree:tree('cesium')}
  let status=200,body=publication,calls=0
  const seen=[]
  const config=await serve(t,async(req,res)=>{
    calls++;seen.push([req.method,req.url,req.headers.authorization]);await delay(5)
    res.statusCode=status
    res.end(status===200?JSON.stringify(body):'')
  })
  const read=createDefaultLayerReader(config,'cesium')
  assert.throws(()=>createDefaultLayerReader(config,'modra'),fails(400))
  const [first,second]=await Promise.all([read(),read()])
  assert.deepEqual(first,publication); assert.deepEqual(second,publication)
  assert.equal(calls,1)
  assert.deepEqual(seen,[['GET','/api/control/v1/default-layers/cesium','Bearer internal-test-only']])
  first.tree.nodes.length=0
  assert.deepEqual(second,publication)
  status=500
  assert.deepEqual(await read(),publication)
  status=200;body={...publication,tree:tree('openlayers')}
  await assert.rejects(read(),fails(503))
  body={...publication,revision:1};await assert.rejects(read(),fails(503))
  body={...publication,revision:'2'};await assert.rejects(read(),fails(503))
  body={...publication,credentials:'should not be forwarded'};await assert.rejects(read(),fails(503))
  status=200;body={...publication,tree:tree('cesium',[])}
  assert.deepEqual(await read(),publication,'one published revision is immutable')
  body={...body,revision:3}
  assert.deepEqual(await read(),body)
  for(const denial of [204,401,403,404]) {
    body=publication;status=denial
    if (denial===204) assert.equal(await read(),null)
    // A rejected Runtime adapter identity is an authority fault, never a user credential verdict.
    else await assert.rejects(read(),denial===401?fails(503):fails(denial))
    status=503;await assert.rejects(read(),fails(503))
    status=200;assert.deepEqual(await read(),publication)
  }
  status=401
  await assert.rejects(read(),error=>error instanceof ControlError&&error.kind==='runtime-credential')
  status=403
  await assert.rejects(read(),error=>error instanceof ControlError&&error.kind==='user-credential')
})

test('redirects are not followed; declared and streamed oversized replies and malformed JSON do not disclose raw bodies',async t=>{
  let hits=0,mode='redirect'
  const target=await serve(t,async(_req,res)=>{hits++;res.end()})
  const config=await serve(t,async(_req,res)=>{
    if (mode==='redirect') {res.writeHead(302,{location:target.url+'/untrusted'});return res.end()}
    if (mode==='declared') {res.writeHead(200,{'content-length':MAX_DEFAULT_LAYER_BYTES+5000});return res.end('x'.repeat(MAX_DEFAULT_LAYER_BYTES+5000))}
    if (mode==='stream') {res.write(' '.repeat(70000));return res.end(' '.repeat(70000))}
    if (mode==='parse') return res.end('secret-bad-document')
    res.end(JSON.stringify({revision:1,tree:tree()}))
  })
  const read=createDefaultLayerReader(config,'openlayers')
  for (mode of ['redirect','declared','stream','parse']) await assert.rejects(read(),err=>fails(503)(err)&&!err.message.includes('secret'))
  assert.equal(hits,0)
  mode='success';assert.equal((await read()).revision,1)
})

test('a stalled publication body times out, sharing the last valid snapshot only with that same reader',async t=>{
  let mode='ready'
  const config=await serve(t,async(req,res)=>{
    if(mode==='stop') {res.write('{');return} // keep body open until the client's deadline
    const product=req.url.split('/').at(-1)
    res.end(JSON.stringify({revision:3,tree:tree(product)}))
  })
  const a=createDefaultLayerReader(config,'openlayers')
  const b=createDefaultLayerReader(config,'cesium')
  await a()
  mode='stop'
  const [cached,unavailable]=await Promise.all([a(),assert.rejects(b(),fails(503))])
  assert.equal(cached.tree.product,'openlayers')
  assert.equal(unavailable,undefined)
})

test('a rotated catalog generation authorises an older revision; the same or missing generation keeps rollback protection',async t=>{
  const treeA=tree('openlayers',[group('g',[layer('a')])])
  const treeB=tree('openlayers',[group('g',[layer('b')])])
  let generation='a'.repeat(32),revision=5,bodyTree=treeA,sendHeader=true
  const config=await serve(t,async(_req,res)=>{
    if(sendHeader)res.setHeader('X-MCP-Catalog-Epoch',generation)
    res.statusCode=200
    res.end(JSON.stringify({revision,tree:bodyTree}))
  })
  const read=createDefaultLayerReader(config,'openlayers')
  assert.deepEqual(await read(),{revision:5,tree:treeA})
  revision=4
  await assert.rejects(read(),fails(503),'the same generation still rejects a lower revision')
  generation='not-a-catalog-generation'
  await assert.rejects(read(),fails(503),'a malformed generation is never an authoritative reset')
  generation='b'.repeat(32)
  assert.deepEqual(await read(),{revision:4,tree:treeA},'a rotated generation accepts the restored revision and refreshes the cache')
  bodyTree=treeB
  assert.deepEqual(await read(),{revision:4,tree:treeA},'one revision stays immutable inside one generation')
  generation='c'.repeat(32)
  assert.deepEqual(await read(),{revision:4,tree:treeB},'a reset replaces the whole cached snapshot at the same revision')
  revision=6;bodyTree=treeA
  assert.deepEqual(await read(),{revision:6,tree:treeA})
  sendHeader=false;revision=5
  await assert.rejects(read(),fails(503),'a control plane without the header keeps the legacy monotonic check')
  revision=7
  assert.deepEqual(await read(),{revision:7,tree:treeA})
  sendHeader=true;generation='c'.repeat(32);revision=6
  await assert.rejects(read(),fails(503),'the monotonic rule is re-armed when the same generation returns')
})

test('a generation header never softens rejected credentials, withdrawal, unconfigured products or outages',async t=>{
  let status=200,revision=9
  const config=await serve(t,async(_req,res)=>{
    res.setHeader('X-MCP-Catalog-Epoch','d'.repeat(32))
    res.statusCode=status
    res.end(status===200?JSON.stringify({revision,tree:tree('cesium')}):'')
  })
  const read=createDefaultLayerReader(config,'cesium')
  assert.equal((await read()).revision,9)
  status=500
  assert.equal((await read()).revision,9,'an outage still shares the last valid snapshot')
  // Every definitive verdict must clear the cache, so the next publication is accepted even
  // though its revision is lower than the one already seen inside the same generation.
  status=401
  await assert.rejects(read(),error=>error instanceof ControlError&&error.kind==='runtime-credential')
  status=200;revision=1
  assert.equal((await read()).revision,1,'a rejected Runtime credential still clears the cached publication')
  status=403
  await assert.rejects(read(),error=>error instanceof ControlError&&error.kind==='user-credential')
  status=200;revision=2
  assert.equal((await read()).revision,2,'a rejected user credential still clears the cached publication')
  status=404
  await assert.rejects(read(),fails(404))
  status=204
  assert.equal(await read(),null,'a withdrawal clears the cached publication regardless of generation')
  status=200;revision=3
  assert.equal((await read()).revision,3,'the cleared cache accepts whatever revision the control plane publishes next')
})
