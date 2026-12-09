// Real compiled Runtime/Chromium, synthetic WFS, disposable SQLite. Loopback only.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {cp,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const path=p=>fileURLToPath(new URL(p,import.meta.url))
const cli=path('../apps/runtime/dist/cli.js'),assets=path('../apps/viewer/dist/')
assert.ok(existsSync(cli)&&existsSync(join(assets,'index.html')),'Run npm run build:openlayers first')
assert.ok(!existsSync(path('../.env')),'Use a checkout without a product .env')
const tmp=await mkdtemp(join(tmpdir(),'ol-wfs-')),dist=join(tmp,'viewer'),dbPath=join(tmp,'local.sqlite')
const host='127.0.0.1',crs='urn:ogc:def:crs:OGC:1.3:CRS84',exec=promisify(execFile)
const layerId='survey-overlay',sourceId='demo-wfs',name='Synthetic survey'
const localLayer='reference-marker'
const fieldStyle={field:'i',categories:[{value:0,color:'#b5207c'}],fallback:'#1e293b'}
const centers={first:[113.125,22.543],slow:[114.325,24.336],final:[116.412,25.152],dense:[118.212,26.354]}
let origin,fixtureOrigin,runtime,browserId,generation=1,reqId=0,releaseSlow
const slowGate=new Promise(resolve=>{releaseSlow=resolve})
const requests=[],errors=[]
const seen=(which,n=generation)=>requests.filter(r=>r.which===which&&r.n===n)
function feature(which,n,i=0){
  return {type:'Feature',id:which==='first'?i:which+':'+i,geometry:{type:'Point',coordinates:[centers[which][0]+i*.000001,centers[which][1]]},
    properties:{'调查点':'合成-'+which,observation:'wfs-not-for-sqlite-'+n,geometry:'original attribute',measured:null,tags:[7,'7',false],i}}
}
async function wfs(req,res){
  const u=new URL(req.url,'http://'+host)
  const q=Object.fromEntries([...u.searchParams].map(([k,v])=>[k.toLowerCase(),v]))
  assert.equal(u.pathname,'/fixture/wfs');assert.equal(req.method,'GET')
  assert.equal(req.headers.origin,origin,'requests must originate in this Viewer')
  assert.equal(q.service?.toUpperCase(),'WFS');assert.equal(q.version,'2.0.0');assert.equal(q.request?.toLowerCase(),'getfeature')
  assert.equal(q.typenames,'demo:sites');assert.equal(q.srsname,crs);assert.equal(q.outputformat?.toLowerCase(),'application/json')
  const parts=(q.bbox??'').split(',');assert.equal(parts.length,5);assert.equal(parts[4],crs)
  const b=parts.slice(0,4).map(Number)
  assert.ok(b.every(Number.isFinite)&&0<b[2]-b[0]&&b[2]-b[0]<1&&0<b[3]-b[1]&&b[3]-b[1]<1,'bounded xy BBOX: '+b)
  const windows=Object.entries(centers).filter(([, [x,y]])=>b[0]<=x&&x<=b[2]&&b[1]<=y&&y<=b[3])
  assert.equal(windows.length,1,'only the actual new viewport: '+b)
  const which=windows[0][0],count=Number(q.count),start=Number(q.startindex)
  assert.ok(Number.isSafeInteger(count)&&count>=1&&count<=250)
  assert.ok(q.startindex!==undefined&&Number.isSafeInteger(start)&&start>=0)
  const entry={which,count,start,bbox:b,n:generation,settled:false,closed:false}
  requests.push(entry);res.on('close',()=>{entry.closed=true})
  if(which==='slow')await slowGate
  const matched=which==='first'?251:which==='dense'?100_000:1
  const features=Array.from({length:Math.max(0,Math.min(count,matched-start))},(_,i)=>feature(which,entry.n,start+i))
  entry.settled=true
  if(!res.destroyed){res.writeHead(200,{'Content-Type':'application/geo+json','Access-Control-Allow-Origin':origin,'Cache-Control':'no-store'})
    res.end(JSON.stringify({type:'FeatureCollection',features,numberReturned:features.length,numberMatched:matched}))}
}
// A desktop port monitor may independently send HEAD / to any new loopback port.
// Never count that probe as a WFS request. A query, Viewer Origin, GIS Accept
// header, GET or other path is not exempt: the full protocol checks still run.
const isRootProbe=({method,url,headers})=>method==='HEAD'&&url==='/'&&headers.origin===undefined&&
  (headers.accept===undefined||headers.accept==='*/*')
const fixture=createServer((req,res)=>{
  if(isRootProbe(req)){res.writeHead(404);res.end();return}
  void wfs(req,res).catch(e=>{errors.push(e);res.writeHead(400);res.end('Bad fixture request')})
})
async function listen(s){s.listen(0,host);await once(s,'listening');return 'http://'+host+':'+s.address().port}
const closeServer=s=>new Promise((resolve,reject)=>s.close(e=>e?reject(e):resolve()))
async function until(label,check){
  let last
  for(const end=Date.now()+20_000;Date.now()<end;){
    if(errors.length)throw errors[0]
    try{const v=await check();if(v)return v}catch(e){last=e}await sleep(90)
  }
  throw new Error('Timed out: '+label,{cause:last})
}
async function startRuntime(){
  const probe=createServer();origin=await listen(probe);await closeServer(probe)
  const child=spawn(process.execPath,[cli],{cwd:tmp,stdio:['ignore','ignore','inherit'],env:{HOME:tmp,PATH:process.env.PATH,NODE_ENV:'production',
    OPENLAYERS_HOST:host,OPENLAYERS_RUNTIME_PORT:new URL(origin).port,OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_VIEWER_DIST:dist,OPENLAYERS_STATE_PATH:dbPath}})
  runtime={child,ended:once(child,'exit')}
  await until('isolated Runtime',async()=>(await(await fetch(origin+'/health')).json()).name==='openlayers-mcp')
}
async function stopRuntime(){
  if(!runtime)return
  const {child,ended}=runtime;runtime=undefined
  const timer=setTimeout(()=>child.kill('SIGKILL'),8000)
  try{child.kill('SIGTERM');const [code,signal]=await ended;assert.equal(code,0,'Runtime exit: '+(signal??code))}finally{clearTimeout(timer)}
}
async function browser(...args){
  assert.ok(browserId)
  // Unique session without --profile gets a new disposable Chromium user-data-dir.
  const {stdout}=await exec('agent-browser',['--session',browserId,'--allowed-domains',host,'--args','--password-store=basic,--use-mock-keychain',...args],
    {timeout:25_000,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmp,AGENT_BROWSER_DOWNLOAD_PATH:tmp}})
  return stdout.trim()
}
async function connect(s='alpha'){
  assert.ok(!browserId);browserId='ol-wfs-'+randomUUID().slice(0,12)
  await browser('open',origin+'/?sessionId='+s)
  await until('hydrated '+s,async()=>(await ok('get_runtime_status',{},s)).connected)
  await browser('wait','#connection-dot.connected')
}
async function closeBrowser(){if(browserId){try{await browser('close')}finally{browserId=undefined}}}
async function tool(name,args={},s='alpha'){
  const res=await fetch(origin+'/mcp?sessionId='+s,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:++reqId,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(15000)})
  const raw=await res.text();assert.equal(res.status,200,raw)
  const packet=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1]??raw)
  assert.equal(packet.error,undefined,JSON.stringify(packet.error));return packet.result
}
async function ok(name,args,s){const r=await tool(name,args,s);assert.ok(!r.isError,name+': '+r.content?.[0]?.text);return r.structuredContent}
async function reject(name,args,s){const r=await tool(name,args,s);assert.equal(r.isError,true,'must reject '+name);return r.content[0].text}
const pan=w=>ok('set_view',{longitude:centers[w][0],latitude:centers[w][1],zoom:13,durationMs:0})
const status=s=>ok('get_runtime_status',{},s),layers=async s=>(await ok('list_layers',{},s)).result
const query=(args={})=>ok('query_viewport_features',{layerId,...args})
async function current(w,n=1){
  const expected=feature(w,n)
  return until('current original feature '+expected.id,async()=>{
    const r=await ok('get_feature',{layerId,featureId:expected.id})
    assert.equal(r.scope,'viewport');assert.equal(r.readOnly,true);assert.equal(r.layerId,layerId);assert.deepEqual(r.feature,expected);return r
  })
}
function checkSQLite(){
  const d=new DatabaseSync(dbPath,{readOnly:true})
  try{
    const data=d.prepare('SELECT layers_json FROM ol_session').all()
    const ref=data.flatMap(r=>JSON.parse(r.layers_json)).find(l=>l.id===layerId)
    assert.ok(ref);assert.equal(ref.type,'remote-vector');assert.equal(ref.sourceId,sourceId);assert.deepEqual(ref.data?.features??[],[])
    for(const r of [...data,...d.prepare('SELECT layers_json FROM ol_history').all()]){
      for(const value of [fixtureOrigin,'demo:sites','wfs-not-for-sqlite-','调查点'])assert.ok(!r.layers_json.includes(value))
    }
  }finally{d.close()}
}
async function clickCenter(){
  const [x,y]=JSON.parse(await browser('eval','(()=>{const r=document.querySelector("#map").getBoundingClientRect();return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]})()'))
  await browser('mouse','move',String(x),String(y));await browser('mouse','down','left');await browser('mouse','up','left')
}
async function checkStyledPoint(){
  // Read real OpenLayers canvas pixels around the center point. This detects restoring
  // the style in SQLite without actually reapplying it to freshly fetched features.
  const sample='(()=>{const m=document.querySelector("#map").getBoundingClientRect();return [...document.querySelectorAll("#map .ol-layer canvas")].some(c=>{const r=c.getBoundingClientRect();if(!r.width||!r.height)return false;const x=Math.floor((m.left+m.width/2-r.left)*c.width/r.width),y=Math.floor((m.top+m.height/2-r.top)*c.height/r.height);try{const d=c.getContext("2d").getImageData(x-2,y-2,5,5).data;for(let i=0;i<d.length;i+=4)if(Math.abs(d[i]-181)<4&&Math.abs(d[i+1]-32)<4&&Math.abs(d[i+2]-124)<4&&d[i+3]>70)return true}catch{}return false})})()'
  await until('categorized WFS point actually rendered in magenta',async()=>(await browser('eval',sample))==='true')
}
try{
  fixtureOrigin=await listen(fixture)
  assert.equal((await fetch(fixtureOrigin+'/',{method:'HEAD'})).status,404,'non-WFS loopback monitor probe')
  for(const [method,url,headers] of [
    ['GET','/',{}],['HEAD','/?service=WFS',{}],['HEAD','/fixture/wfs',{}],
    ['HEAD','/',{origin:'http://127.0.0.1'}],['HEAD','/',{accept:'application/geo+json'}],
  ])assert.equal(isRootProbe({method,url,headers}),false,'must not mask malformed WFS request')
  assert.equal(requests.length,0);assert.deepEqual(errors,[])
  await cp(assets,dist,{recursive:true})
  await writeFile(join(dist,'business-layers.json'),JSON.stringify([{id:sourceId,name,kind:'wfs',url:fixtureOrigin+'/fixture/wfs',typeName:'demo:sites'}]))
  await startRuntime();await connect()
  const sources=await until('approved WFS',async()=>{const r=(await ok('list_business_sources')).result;return r.some(s=>s.id===sourceId&&s.kind==='wfs')&&r})
  assert.ok(!JSON.stringify(sources).includes(fixtureOrigin));assert.equal(requests.length,0)
  await pan('first')
  await ok('add_marker',{id:localLayer,name:'Local reference',longitude:113.125,latitude:22.55})
  await ok('add_business_layer',{sourceId,id:layerId,name});await current('first')
  const page=await query({limit:10,fields:['调查点','measured']})
  assert.equal(page.scope,'viewport');assert.equal(page.readOnly,true);assert.equal(page.viewport.state,'ready');assert.equal(page.viewport.count,251)
  assert.equal(page.matchedCount,251);assert.equal(page.rows.length,10);assert.equal(page.hasMore,true)
  for(const r of page.rows){assert.equal(typeof r.featureId,'number');assert.deepEqual(r.properties,{'调查点':'合成-first',measured:null})}
  let offset=0;assert.ok(seen('first').length>=2)
  for(const r of seen('first')){assert.equal(r.start,offset);assert.deepEqual(r.bbox,seen('first')[0].bbox);offset+=Math.min(r.count,251-r.start)}
  assert.equal(offset,251)
  await pan('slow');await until('held WFS request',()=>seen('slow').length)
  await pan('final');await current('final')
  releaseSlow();await until('old WFS returned or aborted',()=>seen('slow').every(r=>r.settled&&r.closed))
  await browser('eval','new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))')
  assert.deepEqual((await query()).rows.map(r=>r.featureId),['final:0']);await current('final')
  for(const featureId of [0,'slow:0'])await reject('get_feature',{layerId,featureId})
  assert.notDeepEqual(seen('first')[0].bbox,seen('final')[0].bbox)
  await browser('click','[data-mode="select"]');await clickCenter();await browser('wait','#viewport-inspect[open]')
  const text=await browser('get','text','#viewport-inspect');assert.ok(text.includes('合成-final')&&text.includes('original attribute'))
  assert.equal(await browser('eval','document.querySelectorAll("#viewport-inspect input:not([readonly]),#viewport-inspect textarea:not([readonly]),#viewport-inspect [contenteditable=true]").length'),'0')
  // Verify the actual Chromium download and MCP selection, not a full dataset disguised as a subset.
  const validSubset=fc=>{
    assert.equal(fc.type,'FeatureCollection');assert.equal(fc.scope,'viewport-selection')
    assert.equal(fc.layerId,layerId);assert.equal(fc.readOnly,true);assert.deepEqual(fc.features,[feature('final',1)])
  }
  validSubset(await ok('export_selected_geojson',{layerId,featureIds:['final:0']}))
  await browser('click','#viewport-export')
  await until('download contains exactly the selected current feature',async()=>{
    const files=(await readdir(tmp)).filter(f=>f.endsWith('.geojson'));assert.equal(files.length,1)
    validSubset(JSON.parse(await readFile(join(tmp,files[0]),'utf8')));return true
  })
  await browser('click','#viewport-close')
  const revision=(await status()).revision
  for(const [op,args] of [
    ['query_features',{layerId}],['query_saved_features',{layerId}],['export_layer_geojson',{id:layerId}],
    ['export_selected_geojson',{layerId,featureIds:['final:0','slow:0']}],['insert_feature',{layerId,feature:feature('final',1,1)}],
    ['update_feature_properties',{layerId,featureId:'final:0',expectedRevision:randomUUID(),properties:{changed:true}}],
    ['buffer_feature',{layerId,featureId:'final:0',distance:10,unit:'meters'}]])await reject(op,args)
  assert.equal((await status()).revision,revision);await current('final')
  console.log('PASS WFS 2.0 CRS:84 bbox + bounded COUNT/STARTINDEX; source IDs, exact attributes, delayed superseded window, real Chromium click and write/export rejection.')
  await pan('dense')
  const partial=await until('explicit partial dense window',async()=>{const r=await query({limit:1});return r.viewport.state==='partial'&&r})
  assert.equal(partial.viewport.count,2000);assert.equal(partial.viewport.detail,'feature-limit');assert.equal(partial.matchedCount,2000)
  assert.equal(partial.hasMore,true);assert.deepEqual(seen('dense').map(r=>r.start),[0,250,500,750,1000,1250,1500,1750])
  await pan('final');await current('final')
  await ok('set_layer_field_style',{id:layerId,fieldStyle})
  await ok('move_layer',{id:layerId,index:0});assert.deepEqual((await layers()).map(l=>l.id),[layerId,localLayer])
  await checkStyledPoint()
  await ok('set_layer_opacity',{id:layerId,opacity:0});await reject('query_viewport_features',{layerId})
  await closeBrowser()
  await until('Viewer disconnected',async()=>!(await status()).connected)
  await stopRuntime();checkSQLite();generation=2;await startRuntime()
  const ref=(await layers()).find(r=>r.id===layerId)
  assert.equal(ref.type,'remote-vector');assert.equal(ref.sourceId,sourceId);assert.equal(ref.featureCount,null)
  assert.equal(ref.opacity,0);assert.deepEqual(ref.fieldStyle,fieldStyle)
  assert.deepEqual((await layers()).map(l=>l.id),[layerId,localLayer])
  assert.ok(!(await layers('beta')).some(l=>l.id===layerId))
  await reject('query_viewport_features',{layerId});assert.equal(requests.filter(r=>r.n===2).length,0,'Runtime never fetches source')
  await connect('beta');await reject('get_feature',{layerId,featureId:'final:0'},'beta');await reject('query_viewport_features',{layerId},'beta')
  assert.equal(requests.filter(r=>r.n===2).length,0,'sibling must not hydrate first session')
  await closeBrowser();await connect()
  await reject('query_viewport_features',{layerId})
  assert.equal(requests.filter(r=>r.n===2).length,0,'restored zero-opacity WFS must not fetch')
  await ok('set_layer_opacity',{id:layerId,opacity:.65});await current('final',2);await checkStyledPoint()
  assert.equal((await layers())[0].opacity,.65);assert.ok(seen('final').length)
  assert.deepEqual(errors,[])
  console.log('PASS 100,000-match source capped to '+partial.viewport.count+' and marked partial. SQLite reference-only history, offline/sibling isolation, zero opacity/order/style survived restart, fresh provider attributes and classified render after restoring opacity.')
}finally{
  releaseSlow()
  try{await closeBrowser()}finally{try{await stopRuntime()}finally{
    try{if(fixture.listening){fixture.closeAllConnections();await closeServer(fixture)}}finally{await rm(tmp,{recursive:true,force:true})}
  }}
}
