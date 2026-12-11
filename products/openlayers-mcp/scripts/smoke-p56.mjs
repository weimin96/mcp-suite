// Local acceptance against compiled HTTP MCP, a real Chromium Viewer and a private SQLite database.
// No installed user's profile, credentials, non-loopback services or existing session data are used.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const cli=fileURLToPath(new URL('../apps/runtime/dist/cli.js',import.meta.url))
assert.ok(existsSync(cli)&&existsSync(new URL('../apps/viewer/dist/index.html',import.meta.url)),'First run npm run build:openlayers')
assert.ok(!existsSync(new URL('../.env',import.meta.url)),'Use a clean checkout with no product .env')
const tmp=await mkdtemp(join(tmpdir(),'ol-p56-')),db=join(tmp,'map.sqlite')
const localhost='127.0.0.1',exec=promisify(execFile)
let runtime,browserId,origin,id=0,session='analysis'
async function until(label,test) {
  const end=Date.now()+18_000
  let last
  do {try {const v=await test();if(v)return v}catch(e){last=e}await sleep(100)}while(Date.now()<end)
  throw new Error('Timed out: '+label,{cause:last})
}
async function startRuntime(){
  const probe=createServer().listen(0,localhost);await once(probe,'listening')
  const {port}=probe.address();await new Promise((resolve,reject)=>probe.close(e=>e?reject(e):resolve()))
  origin='http://'+localhost+':'+port
  const child=spawn(process.execPath,[cli],{cwd:tmp,stdio:['ignore','ignore','inherit'],env:{
    PATH:process.env.PATH,HOME:tmp,NODE_ENV:'production',OPENLAYERS_HOST:localhost,OPENLAYERS_RUNTIME_PORT:String(port),
    OPENLAYERS_VIEWER_ORIGIN:origin,OPENLAYERS_STATE_PATH:db,
  }})
  runtime={child,ended:once(child,'exit')}
  await until('compiled Runtime healthy',async()=>(await (await fetch(origin+'/health')).json()).name==='openlayers-mcp')
}
async function stopRuntime(){
  if(!runtime)return
  const {child,ended}=runtime;runtime=undefined
  const timer=setTimeout(()=>child.kill('SIGKILL'),8000)
  try{child.kill('SIGTERM');const [code,signal]=await ended;assert.equal(code,0,'Runtime exited: '+(signal??code))}
  finally{clearTimeout(timer)}
}
async function browser(...args){
  assert.ok(browserId)
  // Omitting --profile creates a new disposable Chromium user-data-dir per unique session;
  // a persistent profile would be incompatible with the loopback traffic allowlist.
  const {stdout}=await exec('agent-browser',['--session',browserId,'--allowed-domains',localhost,'--args','--password-store=basic,--use-mock-keychain',...args],{
    timeout:25_000,env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:tmp,AGENT_BROWSER_DOWNLOAD_PATH:tmp},
  })
  return stdout.trim()
}
async function connect(){
  assert.ok(!browserId)
  browserId='ol-p56-'+randomUUID().slice(0,12)
  await browser('open',origin+'/?sessionId='+session)
  await until('hydrated Chromium',async()=>(await ok('get_runtime_status')).connected)
  await browser('wait','#connection-dot.connected')
}
async function closeBrowser(){
  if(!browserId)return
  try{await browser('close')}finally{browserId=undefined}
  await until('Viewer actually disconnected',async()=>(await ok('get_runtime_status')).connected===false)
}
async function tool(name,args={},which=session){
  const res=await fetch(origin+'/mcp?sessionId='+which,{method:'POST',
    headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}}),signal:AbortSignal.timeout(16_000)})
  const raw=await res.text();assert.equal(res.status,200,raw)
  const packet=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1]??raw)
  assert.equal(packet.error,undefined,JSON.stringify(packet.error))
  return packet.result
}
async function ok(name,args){
  const r=await tool(name,args)
  assert.ok(!r.isError,name+': '+r.content?.[0]?.text)
  return r.structuredContent
}
async function rejected(name,args,which){
  const r=await tool(name,args,which)
  assert.equal(r.isError,true,'Expected rejection: '+name)
  return r.content?.[0]?.text
}
const rev=async()=>(await ok('get_runtime_status')).revision
const layers=async()=>(await ok('list_layers')).result
const exp=id=>ok('export_layer_geojson',{id})
const pt=(x,y)=>({type:'Point',coordinates:[x,y]})
const feat=(id,geometry,properties)=>({type:'Feature',id,geometry,properties})
const coll=features=>({type:'FeatureCollection',features})
const center=async()=>JSON.parse(await browser('eval','(()=>{const b=document.querySelector("#map").getBoundingClientRect();return [Math.round(b.left+b.width/2),Math.round(b.top+b.height/2)]})()'))
const uiReady=()=>browser('wait','--fn','!document.querySelector("main").inert && !document.querySelector(".toolbar").inert')
async function openLayerDrawer(){
  await uiReady()
  await browser('click','#layer-toggle[aria-expanded="false"]')
  // While the drawer slides in, its row buttons can still be outside the viewport.
  await browser('wait','--fn',`(() => {
    const drawer = document.querySelector('#layer-drawer[aria-hidden="false"]:not([inert])')
    return drawer && drawer.getAnimations().every(animation => animation.playState !== 'running')
  })()`)
}
async function clickMap(dx,dy){
 const [x,y]=await center()
 await browser('mouse','move',String(x+dx),String(y+dy));await browser('mouse','down','left');await browser('mouse','up','left')
}
// A projected polygon can be absent even when the server's list/export is correct.
// Read the actual rendered vector pixels; no external tile server is available in this smoke.
const vectorAlpha='(()=>{const m=document.querySelector("#map").getBoundingClientRect();return Math.max(0,...[...document.querySelectorAll("#map .ol-layer canvas")].flatMap(c=>{const q=c.getBoundingClientRect();if(!q.width||!q.height)return [];const x=Math.floor((m.left+m.width/2+24-q.left)*c.width/q.width),y=Math.floor((m.top+m.height/2-q.top)*c.height/q.height);try{return [c.getContext("2d").getImageData(x,y,1,1).data[3]]}catch{return []}}))})()'
async function p5(){
  const pad='x'.repeat(600),sample=[8,4,undefined,null,'7']
  const rows=Array.from({length:2048},(_,i)=>{
    const selected=i<sample.length,props={area:selected?'A':'B',pad}
    if(!selected || sample[i]!==undefined)props.score=selected?sample[i]:i
    return feat(i===1?'north':i,selected?pt(1+i/1000,1):pt(24+(i%100)/100,12+Math.floor(i/100)/100),props)
  })
  const file=join(tmp,'observations.geojson'),raw=JSON.stringify(coll(rows))
  assert.ok(Buffer.byteLength(raw)>1024*1024)
  await writeFile(file,raw)
  await openLayerDrawer()
  await browser('click','#choose-feature-file')
  await browser('select','#layer-import[open] #layer-import-source','file')
  await browser('upload','#layer-import[open] #feature-file',file)
  await browser('click','#layer-import[open] #layer-import-submit')
  await browser('wait','--fn','!document.querySelector("#layer-import").open')
  const {id:layerId}=await until('2,048 actual file imports committed to SQLite',async()=>(await layers()).find(l=>l.name==='observations'&&l.featureCount===rows.length))
  await ok('set_layer_visibility',{id:layerId,visible:false})
  await ok('set_view',{longitude:1,latitude:1,zoom:14,durationMs:0})
  await closeBrowser()
  const revision=await rev()
  const all=await ok('query_saved_features',{layerId,limit:200,fields:[]})
  assert.equal(all.total,2048);assert.equal(all.rows.length,200);assert.equal(all.nextOffset,200)
  assert.ok(all.rows.every(r=>!Object.hasOwn(r,'geometry')&&Object.keys(r.properties??{}).length===0))
  const query={layerId,bbox:[0.99,0.99,1.02,1.01],filter:{field:'area',op:'eq',value:'A'}}
  const first=await ok('query_saved_features',{...query,fields:['score'],limit:3})
  assert.equal(first.revision,revision);assert.equal(first.total,5);assert.equal(first.nextOffset,3)
  await rejected('query_saved_features',{...query,offset:3,limit:3})
  await rejected('query_saved_features',{layerId,limit:201})
  const next=await ok('query_saved_features',{...query,fields:['score'],includeGeometry:true,limit:3,offset:3,expectedRevision:first.revision})
  assert.equal(next.nextOffset,null);assert.equal(next.revision,first.revision)
  const ids=[...first.rows,...next.rows].map(r=>r.featureId)
  assert.deepEqual(new Set(ids),new Set(rows.slice(0,5).map(f=>f.id)));assert.equal(ids.length,5)
  for(const row of [...first.rows,...next.rows]){
    const src=rows.find(f=>f.id===row.featureId)
    assert.deepEqual(row.properties,Object.hasOwn(src.properties,'score')?{score:src.properties.score}:{})
    if(next.rows.includes(row))assert.deepEqual(row.geometry,src.geometry)
    else assert.ok(!Object.hasOwn(row,'geometry'))
  }
  const aggregate=await ok('aggregate_saved_features',{...query,expectedRevision:revision,field:'score'})
  for(const [k,v] of Object.entries({matchedCount:5,numericCount:2,missingCount:1,nullCount:1,nonNumericCount:1,min:4,max:8,sum:12,mean:6}))assert.equal(aggregate[k],v,k)
  const empty=await ok('aggregate_saved_features',{...query,bbox:[-1,-1,0,0],field:'score'})
  assert.equal(empty.matchedCount,0);assert.equal(empty.sum,null);assert.equal(empty.mean,null)
  await rejected('query_saved_features',{layerId},'other')
  await rejected('export_layer_geojson',{id:layerId})
  assert.equal(await rev(),revision,'all offline reads leave history and revision untouched')
  const analysis={tool:'buffer_feature',params:{layerId,featureId:0,distance:500,unit:'meters'}}
  const save={outputLayerId:'result-500m',name:'buffer500',analysis,expectedRevision:revision}
  const saved=await ok('save_analysis_layer',save)
  assert.equal(saved.created,true);assert.equal(saved.layerId,save.outputLayerId);assert.equal(saved.revision,revision+1)
  await rejected('query_saved_features',{...query,offset:3,expectedRevision:revision})
  await rejected('save_analysis_layer',{...save,outputLayerId:'stale'})
  await rejected('save_analysis_layer',{...save,expectedRevision:saved.revision})
  assert.equal(await rev(),saved.revision)
  const expected=await exp(saved.layerId),out=expected.features[0],source=out.properties._olAnalysis
  assert.equal(expected.features.length,1);assert.ok(['Polygon','MultiPolygon'].includes(out.geometry.type));assert.equal(source.tool,analysis.tool)
  assert.deepEqual(source.params,analysis.params);assert.equal(source.sourceRevision,revision);assert.ok(Number.isFinite(Date.parse(source.createdAt)))
  await stopRuntime();await startRuntime()
  assert.deepEqual(await exp(saved.layerId),expected)
  assert.equal((await ok('query_saved_features',{layerId,fields:[],limit:1})).total,2048)
  await connect();await openLayerDrawer()
  await browser('click','button[aria-label="导出 buffer500 为 GeoJSON"]')
  await until('download from restored browser (not an MCP export)',async()=>{assert.deepEqual(JSON.parse(await readFile(join(tmp,'buffer500.geojson'),'utf8')),expected);return true})
  await until('buffer rendered after restart',async()=>Number(await browser('eval',vectorAlpha))>0)
  await ok('set_layer_visibility',{id:saved.layerId,visible:false})
  await until('buffer disappears when result layer is hidden',async()=>Number(await browser('eval',vectorAlpha))===0)
  console.log('PASS P5: 2,048 features, '+Buffer.byteLength(raw)+' B (too large for a whole-layer MCP export); offline SQLite paged/filtered projections, null/missing/type-aware statistics, stale/isolation refusal; saved buffer survived Runtime restart, rendered in Chromium and downloaded with exact provenance.')
}
async function p6(){
  session='editing';await connect()
  const layerId='survey',data=coll([
    feat(0,pt(1,1),{label:'A',temp:null}),feat('B',pt(1.02,1.02),{label:'B',temp:12}),feat('other',pt(1.04,1.04),{label:'untouched'}),
  ])
  await ok('add_geojson_layer',{id:layerId,name:'Survey',data})
  await ok('set_view',{longitude:1,latitude:1,zoom:14,durationMs:0});await uiReady()
  const bowtie={type:'Polygon',coordinates:[[[0,0],[2,2],[0,2],[2,0],[0,0]]]}
  const diagnostic=await ok('validate_feature_topology',{geometry:bowtie})
  assert.equal(diagnostic.valid,false);assert.ok(diagnostic.issues.some(x=>x.code==='self_intersection'))
  const record=await ok('get_feature_geometry',{layerId,featureId:0})
  const before=await rev()
  await rejected('replace_feature_geometry',{layerId,featureId:0,expectedRevision:record.revision,geometry:bowtie})
  assert.equal(await rev(),before);assert.deepEqual(await exp(layerId),data)
  await browser('click','[data-mode="edit-geometry"]');await clickMap(0,0)
  await browser('wait','#geometry-editor[open]');await browser('fill','#geometry-input',JSON.stringify(bowtie))
  await browser('click','#geometry-save');await browser('wait','--fn','document.querySelector("#geometry-editor").open && document.querySelector("#geometry-error").textContent.length>0')
  assert.equal(await rev(),before);assert.deepEqual(await exp(layerId),data)
  await browser('click','#geometry-cancel')
  // Identical off-target clicks must yield different geometry with snap on/off.
  // The first click is six CSS px east of the center witness, within the advertised 10 px tolerance.
  await browser('click','#tool-draw')
  await browser('wait','#viewer-tool-drawer.open [data-tool-pane="draw"].active')
  await browser('click','[data-mode="draw-point"]')
  assert.equal(await browser('get','attr','#feature-snap-toggle','aria-pressed'),'true')
  await clickMap(6,0)
  const snapped=await until('one drawn point',async()=>{const a=(await exp('ui-drawings')).features;return a.length===1&&a[0]})
  assert.deepEqual(snapped.geometry,pt(1,1),'snap must preserve the exact source WGS84 point')
  await browser('click','#feature-snap-toggle')
  assert.equal(await browser('get','attr','#feature-snap-toggle','aria-pressed'),'false')
  await clickMap(6,0)
  const free=await until('second unsnapped point',async()=>{const a=(await exp('ui-drawings')).features;return a.length===2&&a.find(f=>f.id!==snapped.id)})
  const [lon,lat]=free.geometry.coordinates
  assert.ok(lon>1.0002&&lon<1.001&&Math.abs(lat-1)<0.0001,'free point must match the deliberate offset, not the snap target: '+lon+','+lat)
  await browser('click','[data-mode="none"]')
  console.log('PASS P6 geometry: bow-tie rejected by MCP and real Viewer geometry editor with unchanged SQLite revision/data; identical six-pixel-offset Chromium pointer clicks yielded exact snapped XY and a distinct free point.')
  const ref=async featureId=>({featureId,expectedRevision:(await ok('get_feature',{layerId,featureId})).revision})
  const targets=[await ref(0),await ref('B')],patch={layerId,targets,set:{checked:true},unset:['temp']}
  const stable=await rev(),preview=await ok('preview_batch_attributes',patch)
  assert.equal(preview.applied,false);assert.equal(preview.matched,2);assert.equal(preview.changed,2)
  assert.deepEqual(new Set(preview.rows.map(r=>r.featureId)),new Set([0,'B']))
  assert.equal(await rev(),stable);assert.deepEqual(await exp(layerId),data)
  // A revision invalid on the LAST target must not leave an early target partially written.
  const bad={...patch,targets:[targets[0],{...targets[1],expectedRevision:randomUUID()}]}
  await rejected('apply_batch_attributes',bad)
  await rejected('apply_batch_attributes',{...patch,targets:[targets[0],{featureId:'absent',expectedRevision:randomUUID()}]})
  assert.equal(await rev(),stable);assert.deepEqual(await exp(layerId),data)
  await openLayerDrawer()
  await browser('click','button[aria-label="属性表 Survey"]')
  await browser('wait','#feature-table[open] #feature-rows tr')
  await browser('check','#feature-rows input[aria-label="选择 0"]')
  await browser('check','#feature-rows input[aria-label=\'选择 "B"\']')
  await browser('click','#feature-batch-open')
  await browser('fill','#feature-batch-set',JSON.stringify(patch.set))
  await browser('fill','#feature-batch-unset',JSON.stringify(patch.unset))
  await browser('click','#feature-batch-preview')
  await browser('wait','#feature-batch-apply:enabled')
  assert.match(await browser('get','text','#feature-batch-output'),/checked/)
  assert.equal(await rev(),stable);assert.deepEqual(await exp(layerId),data)
  await browser('click','#feature-batch-apply')
  const edited=structuredClone(data)
  for(const f of edited.features.slice(0,2)){delete f.properties.temp;f.properties.checked=true}
  await until('single committed multi-feature edit',async()=>{assert.deepEqual(await exp(layerId),edited);return true})
  assert.equal(await rev(),stable+1)
  await rejected('apply_batch_attributes',patch)
  assert.deepEqual(await exp(layerId),edited);assert.equal(await rev(),stable+1)
  if((await browser('eval','document.querySelector("#feature-table").open'))==='true')await browser('click','#feature-close')
  await uiReady();await browser('wait','#undo-edit:enabled');await browser('click','#undo-edit')
  await until('one Viewer undo restores both original rows including null vs absent',async()=>{assert.deepEqual(await exp(layerId),data);return true})
  assert.equal(await rev(),stable+2)
  assert.equal((await exp('ui-drawings')).features.length,2,'independent previous edits remain intact')
  console.log('PASS P6 attributes: guarded preview over typed IDs, late stale/missing target and repeated apply leave data untouched; actual Viewer select → preview → apply writes exactly one revision, and one Viewer undo restores both complete original records.')
}
try{
  await startRuntime();await connect();await p5();await closeBrowser();await p6()
}finally{
  try{await closeBrowser()}finally{try{await stopRuntime()}finally{await rm(tmp,{recursive:true,force:true})}}
}
