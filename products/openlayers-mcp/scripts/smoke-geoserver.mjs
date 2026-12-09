// GeoServer interoperability, using the built Runtime, browser and SQLite; no production connections.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {cp,mkdtemp,readFile,rm,writeFile,access} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {provision} from './geoserver-fixture.mjs'

const exec=promisify(execFile), host='127.0.0.1', session='gs-compat', crs='urn:ogc:def:crs:OGC:1.3:CRS84'
const toPath=s=>fileURLToPath(new URL(s,import.meta.url)), cli=toPath('../apps/runtime/dist/cli.js'), assets=toPath('../apps/viewer/dist/')
await Promise.all([access(cli),access(join(assets,'index.html'))])
const [arg,manifest]=process.argv.slice(2)
if(arg!==undefined && (arg!=='--local-sample'||!manifest||process.argv.length!==4))throw new Error('Usage: node smoke-geoserver.mjs [--local-sample /path/to/controls.json]')
const builtIn={center:[113.125,22.543],zoom:13,rasterProbeAtCenter:true,away:{center:[115.125,24.543],count:1,value:'offscreen'},layers:[
  {typeName:'olqa:sites',kind:'Point',field:'sample',value:'survey-000',count:251,coordinates:[113.125,22.543]},
  {typeName:'olqa:roads',kind:'LineString',field:'sample',value:'road-A',count:1,coordinates:[113.123,22.543]},
  {typeName:'olqa:areas',kind:'Polygon',field:'sample',value:'parcel-A',count:1,coordinates:[113.123,22.541]}]}
const custom=manifest?JSON.parse(await readFile(manifest,'utf8')):null
const controls=custom??builtIn
assert.ok(controls.center?.length===2 && controls.center.every(Number.isFinite) && Math.abs(controls.center[0])<=180 && Math.abs(controls.center[1])<=85)
assert.ok(Number.isSafeInteger(controls.zoom)&&controls.zoom>=8&&controls.zoom<=20)
assert.deepEqual(controls.layers?.map(l=>l.kind),['Point','LineString','Polygon'])
for(const l of controls.layers){assert.match(l.typeName,/^[\w.-]+:[\w.-]+$/);assert.equal(typeof l.field,'string');assert.equal(typeof l.value,'string');assert.ok(Number.isInteger(l.count)&&l.count>0&&l.count<=2000)}
if(custom){const u=new URL(custom.url);assert.ok(u.protocol==='http:'&&u.hostname===host&&!u.username&&!u.password&&!u.search&&!u.hash,'Use an anonymous fixed HTTP endpoint on 127.0.0.1 only')}
const t=await mkdtemp(join(tmpdir(),'ol-geoserver-')), dist=join(t,'viewer')
let origin,fixture,service,runtime,runtimeExit,browserOpen=false,relay,relayUrl,fault='deny',holds=0,requestId=0
const browserId='ol-gs-'+randomUUID()
async function listen(s){s.listen(0,host);await once(s,'listening');return 'http://'+host+':'+s.address().port}
async function closeServer(s){s.closeAllConnections();await new Promise((resolve,reject)=>s.close(e=>e?reject(e):resolve()))}
async function until(label,fn,ms=20_000){
  let last;for(const end=Date.now()+ms;Date.now()<end;){try{const v=await fn();if(v)return v}catch(e){last=e}await sleep(120)}
  throw new Error('Timed out: '+label,{cause:last})
}
async function browser(...args){
  return (await exec('agent-browser',['--session',browserId,'--allowed-domains',host,'--args','--password-store=basic,--use-mock-keychain',...args],
    {timeout:30_000,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:t}})).stdout.trim()
}
async function rpc(name,args={}){
  const r=await fetch(origin+'/mcp?sessionId='+session,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:++requestId,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(16_000)})
  const raw=await r.text();assert.equal(r.status,200)
  const out=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1]??raw)
  if(out.error||out.result.isError)throw new Error(name+': '+(out.error?.message??out.result.content?.[0]?.text))
  return out.result.structuredContent
}
const pan=([longitude,latitude])=>rpc('set_view',{longitude,latitude,zoom:controls.zoom,durationMs:0})
const reqParams=u=>Object.fromEntries([...new URL(u).searchParams].map(([k,v])=>[k.toLowerCase(),v]))
const timings=async()=>JSON.parse(await browser('eval','performance.getEntriesByType("resource").map(r=>r.name)')).filter(u=>u.startsWith(service+'?'))
const query=id=>rpc('query_viewport_features',{layerId:id,fields:[],limit:1})
async function lookup(i){const l=controls.layers[i],id='src'+i
  const result=await until(l.kind+' count',async()=>{const q=await query(id);return q.viewport.state==='ready'&&q.viewport.count===l.count&&q})
  const match=await rpc('query_viewport_features',{layerId:id,fields:[l.field],filter:{field:l.field,op:'eq',value:l.value},limit:2})
  assert.equal(match.rows.length,1,l.kind+' control must be unique')
  const f=(await rpc('get_feature',{layerId:id,featureId:match.rows[0].featureId})).feature
  assert.ok(f.geometry.type===l.kind||f.geometry.type==='Multi'+l.kind);assert.equal(f.properties[l.field],l.value)
  if(l.coordinates){const xy=l.coordinates
    const contains=part=>Array.isArray(part)&&(typeof part[0]==='number'?Math.abs(part[0]-xy[0])<1e-7&&Math.abs(part[1]-xy[1])<1e-7:part.some(contains))
    assert.ok(contains(f.geometry.coordinates),'known xy control vertex: '+l.kind)}
  return {id:f.id,count:result.viewport.count}
}
try{
  const probe=createServer();origin=await listen(probe);await closeServer(probe)
  if(!custom){fixture=await provision(t,origin);service=fixture.url}else service=custom.url
  // Fault injection is only for one extra source, never on the positive direct GeoServer path.
  relay=createServer((req,res)=>{
    const u=new URL(req.url,'http://'+host)
    if(req.method!=='GET'||u.pathname!=='/test-fault'||reqParams(u).request?.toLowerCase()!=='getfeature'){res.writeHead(404).end();return}
    if(fault==='stall'){holds++;return} // Chromium closes the connection when its real 12s deadline expires.
    if(fault==='deny'){res.writeHead(200,{'content-type':'application/json'}).end('{}');return} // intentionally no ACAO.
    const target=new URL(service);target.search=u.search
    void (async()=>{const r=await fetch(target,{redirect:'error',signal:AbortSignal.timeout(12_000)})
      res.writeHead(r.status,{'content-type':r.headers.get('content-type')??'','access-control-allow-origin':origin})
      if(r.body)await pipeline(Readable.fromWeb(r.body),res);else res.end()
    })().catch(()=>{if(!res.headersSent)res.writeHead(502);res.end()})
  })
  relayUrl=await listen(relay)
  await cp(assets,dist,{recursive:true})
  const catalog=controls.layers.map((l,i)=>({id:'src'+i,name:l.kind,kind:'wfs',profile:'geoserver',url:service,typeName:l.typeName}))
  catalog.push({id:'wms',name:'WMS QA',kind:'wms',url:service,layers:controls.layers[2].typeName,version:'1.3.0'},
    {id:'fault',name:'Fault QA',kind:'wfs',profile:'geoserver',url:relayUrl+'/test-fault',typeName:controls.layers[0].typeName})
  await writeFile(join(dist,'business-layers.json'),JSON.stringify(catalog))
  async function start(){runtime=spawn(process.execPath,[cli],{cwd:t,stdio:['ignore','ignore','inherit'],env:{PATH:process.env.PATH,HOME:t,NODE_ENV:'production',OPENLAYERS_HOST:host,
    OPENLAYERS_RUNTIME_PORT:new URL(origin).port,OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_VIEWER_DIST:dist,OPENLAYERS_STATE_PATH:join(t,'qa.sqlite')}})
    runtimeExit=once(runtime,'exit');await until('Runtime health',async()=>(await(await fetch(origin+'/health')).json()).name==='openlayers-mcp')
    browserOpen=true;await browser('open',origin+'/?sessionId='+session);await browser('wait','#connection-dot.connected')
  }
  async function stop(){await browser('close');browserOpen=false;runtime.kill('SIGTERM');await runtimeExit;runtime=undefined}
  await start();await pan(controls.center)
  const add=sourceId=>rpc('add_business_layer',{sourceId,id:sourceId})
  // Also sample the composited viewport, not just the decoded GeoServer tile.
  // Only use this assertion when the operator selected a point inside the polygon.
  async function screenPatch(){
    const filename='wms-render.png';await browser('screenshot',join(dist,filename))
    const script='(async()=>{const b=await createImageBitmap(await(await fetch("/wms-render.png",{cache:"no-store"})).blob());const r=document.querySelector("#map").getBoundingClientRect();const c=new OffscreenCanvas(5,5),x=c.getContext("2d");x.drawImage(b,Math.round((r.left+r.width/2)*b.width/innerWidth)-2,Math.round((r.top+r.height/2)*b.height/innerHeight)-2,5,5,0,0,5,5);return Array.from(x.getImageData(0,0,5,5).data)})()'
    return JSON.parse(await browser('eval',script))
  }
  const background=controls.rasterProbeAtCenter?await screenPatch():undefined
  await add('wms')
  // Verify an actual requested tile decodes to pixels (OpenLayers uses EPSG:3857 tile WMS).
  const png=await until('renderable WMS map tile',async()=>{
    const urls=(await timings()).filter(u=>reqParams(u).request?.toLowerCase()==='getmap')
    for(const u of urls){const p=reqParams(u);assert.equal(p.layers,controls.layers[2].typeName);assert.equal(p.crs,'EPSG:3857')
      const code='(async()=>{const r=await fetch('+JSON.stringify(u)+',{credentials:"omit"});if(!r.ok||!r.headers.get("content-type")?.startsWith("image/png"))return false;const b=await createImageBitmap(await r.blob()),c=new OffscreenCanvas(b.width,b.height),x=c.getContext("2d");x.drawImage(b,0,0);return x.getImageData(0,0,b.width,b.height).data.some((v,i)=>i%4===3&&v>0)})()'
      if(await browser('eval',code)==='true')return true
    }
  });assert.equal(png,true)
  if(background){
    const delta=(a,b)=>a.reduce((sum,v,i)=>sum+Math.abs(v-b[i]),0)/a.length
    await until('real WMS changes the visible map center',async()=>delta(background,await screenPatch())>8)
    await rpc('set_layer_visibility',{id:'wms',visible:false})
    await until('hiding WMS restores previously rendered background',async()=>delta(background,await screenPatch())<2)
    await rpc('set_layer_visibility',{id:'wms',visible:true})
    await until('showing WMS redraws the GeoServer parcel',async()=>delta(background,await screenPatch())>8)
  }
  const refs=[]
  for(let i=0;i<controls.layers.length;i++){await add('src'+i);refs[i]=await lookup(i)}
  const pages=(await timings()).filter(u=>reqParams(u).request?.toLowerCase()==='getfeature').map(reqParams)
  for(const p of pages){const [w,s,e,n,code]=p.bbox.split(',');assert.equal(code,crs);assert.equal(p.srsname,crs)
    assert.ok(+w<=controls.center[0]&&+e>=controls.center[0]&&+s<=controls.center[1]&&+n>=controls.center[1])}
  assert.ok(pages.length>=3,'real browser issued GetFeature requests')
  for(const l of controls.layers){
    const offsets=[...new Set(pages.filter(p=>p.typenames===l.typeName).map(p=>Number(p.startindex)))].sort((a,b)=>a-b)
    assert.equal(offsets[0],0);assert.ok(offsets.length>=Math.ceil(l.count/250),'enough bounded pages')
    for(let i=1;i<offsets.length;i++)assert.ok(offsets[i]-offsets[i-1]<=250)
    if(!custom&&l.kind==='Point')assert.deepEqual(offsets,[0,250])
  }
  if(controls.away){const {center,count,value}=controls.away
    assert.ok(Array.isArray(center)&&center.length===2&&center.every(Number.isFinite))
    await pan(center);await until('different BBOX gives known off-screen point',async()=>{
      const q=await rpc('query_viewport_features',{layerId:'src0',filter:{field:controls.layers[0].field,op:'eq',value},limit:2})
      return q.viewport.count===count&&q.rows.length===1&&q.rows[0].featureId!==refs[0].id
    })
    await pan(controls.center);assert.deepEqual(await lookup(0),refs[0])}
  console.log('PASS direct GeoServer WMS rendered PNG, browser CORS, WFS point/line/polygon, CRS:84 and stable control IDs.')
  await add('fault')
  const error=()=>browser('eval','document.querySelector(".viewport-row:has(button:not(.layer-remove)) .layer-viewport-status")?.textContent??""')
  const retry=()=>browser('find','text','重试','click','--exact')
  await until('CORS denial',async()=>(await error()).includes('CORS'))
  fault='stall';await retry()
  await until('12s browser transport deadline',async()=>holds>0&&(await error()).includes('timed out'),22_000)
  fault='ok';await retry();await until('retry re-fetches upstream data',async()=>(await query('fault')).viewport.count===controls.layers[0].count)
  await rpc('remove_layer',{id:'fault'});await stop();await start()
  for(let i=0;i<controls.layers.length;i++)assert.deepEqual(await lookup(i),refs[i])
  console.log('PASS CORS rejection, actual timeout and explicit retry; SQLite/Runtime/Chromium restart restored the same stable IDs from the provider.')
}finally{
  try{if(browserOpen)await browser('close')}finally{
    try{if(runtime){runtime.kill('SIGTERM');await runtimeExit}}finally{
      try{if(relay?.listening)await closeServer(relay)}finally{
        try{if(fixture)await fixture.stop()}finally{await rm(t,{recursive:true,force:true})}
      }
    }
  }
}
