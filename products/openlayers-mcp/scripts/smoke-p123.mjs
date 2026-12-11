// Local acceptance: actual production HTTP/MCP, browser UI, rendered pixels and SQLite.
// Browser traffic is restricted to loopback. No existing profiles, config, keys or map DBs.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { tsImport } from 'tsx/esm/api'
import { crc32, deflateSync } from 'node:zlib'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))
const cli = path('../apps/runtime/dist/cli.js'), source = path('../apps/viewer/dist/')
assert.ok(existsSync(cli) && existsSync(join(source, 'index.html')), 'Build the product first: npm run build:openlayers')
assert.ok(!existsSync(path('../.env')), 'Run in a clean checkout without product .env')
const tmp = await mkdtemp(join(tmpdir(), 'ol-p123-')), dist = join(tmp, 'viewer')
const exec = promisify(execFile), session = 'acceptance'
const onlyDefaultTree = process.argv.includes('--default-layers-only')
let processInfo, browserId, origin, fixture, rpcId = 0

async function until(label, check, timeout = 15_000) {
  const end = Date.now() + timeout
  let last
  do {
    try { const result = await check(); if (result) return result } catch (e) { last = e }
    await sleep(100)
  } while (Date.now() < end)
  throw new Error('Timed out: ' + label, { cause: last })
}

const localhost = '127.0.0.1'
async function listen(server) {
  server.listen(0, localhost)
  await once(server, 'listening')
  return 'http://' + localhost + ':' + server.address().port
}
const close = server => new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()))
async function startRuntime(durable=true) {
  const probe = createServer()
  origin = await listen(probe)
  await close(probe)
  const proc = spawn(process.execPath, [cli], { cwd: tmp, stdio:['ignore','ignore','inherit'], env:{
    PATH:process.env.PATH, HOME:tmp, NODE_ENV:'production', OPENLAYERS_HOST:localhost,
    OPENLAYERS_RUNTIME_PORT:new URL(origin).port, OPENLAYERS_VIEWER_ORIGIN:origin,
    OPENLAYERS_VIEWER_DIST:dist, ...(durable ? {OPENLAYERS_STATE_PATH:join(tmp,'state.sqlite')} : {}),
    ...(onlyDefaultTree ? {OPENLAYERS_DEFAULT_LAYERS_PATH:join(tmp,'private-defaults.json')} : {}),
  } })
  processInfo = { proc, ended:once(proc, 'exit') }
  await until('compiled Runtime health', async () => (await (await fetch(origin+'/health')).json()).name === 'openlayers-mcp')
}
async function stopRuntime() {
  if (!processInfo) return
  const { proc, ended } = processInfo
  processInfo = undefined
  const kill = setTimeout(() => proc.kill('SIGKILL'), 8000)
  try { proc.kill('SIGTERM'); const [code,signal] = await ended; assert.equal(code,0, 'Runtime: '+(signal ?? code)) }
  finally { clearTimeout(kill) }
}
async function browser(...args) {
  assert.ok(browserId)
  const { stdout } = await exec('agent-browser',['--session',browserId,'--allowed-domains',localhost,'--args','--password-store=basic,--use-mock-keychain',...args],{
    timeout:20_000, env:{PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,AGENT_BROWSER_DOWNLOAD_PATH:tmp},
  })
  return stdout.trim()
}
async function setSelected(on) {
  const want = String(on)
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await browser('get','attr','#layer-filter-selected','aria-pressed') === want) return
    await browser('click','#layer-filter-selected')
    await sleep(100)
  }
  throw new Error('已选 toggle failed: ' + want)
}
async function connect() {
  browserId = 'ol-p123-' + randomUUID().slice(0,12)
  await browser('open', origin + '/?sessionId=' + session)
  await until('hydrated Viewer', async () => (await ok('get_runtime_status')).connected)
  await browser('wait', '#connection-dot.connected')
  await browser('click', '#layer-toggle')
  await browser('wait', '--fn', 'document.querySelector("#layer-toggle").getAttribute("aria-expanded") === "true"')
  const drawer = JSON.parse(await browser('eval', `(() => {
    const q = s => document.querySelector(s)
    return {
      title: q('.drawer-title')?.textContent,
      actions: ['#refresh-layers','#collapse-all-layers','#layer-drawer-close'].every(s => !!q(s)),
      defaultSection: q('#default-layer-tree section')?.getAttribute('aria-label'),
      sessionSection: q('#layer-list-title')?.textContent,
      sessionListVisible: Boolean(q('#layer-list')?.getClientRects().length),
      placeholder: q('#layer-filter')?.placeholder,
    }
  })()`))
  assert.equal(drawer.title,'图层树')
  assert.equal(drawer.actions,true)
  assert.equal(drawer.defaultSection,'默认图层')
  assert.equal(drawer.sessionSection,'会话图层')
  assert.equal(drawer.sessionListVisible,true)
  assert.equal(drawer.placeholder,'搜索图层')
}
async function closeBrowser() { if (browserId) { try { await browser('close') } finally { browserId=undefined } } }
async function rpc(method, params, name=session) {
  const response = await fetch(origin + '/mcp?sessionId=' + name,{
    method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0',id:++rpcId,method,params}),signal:AbortSignal.timeout(14_000),
  })
  const raw=await response.text()
  assert.equal(response.status,200,raw)
  const record=JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1] ?? raw)
  assert.equal(record.error,undefined,JSON.stringify(record.error))
  return record.result
}
const tool=(name,args={},which=session)=>rpc('tools/call',{name,arguments:args},which)
async function ok(name,args={}) {
  const r=await tool(name,args)
  assert.ok(!r.isError, name+': '+ r.content?.[0]?.text)
  return r.structuredContent
}
const layers=async()=> (await ok('list_layers')).result
const feature=(id,geometry,properties)=>({type:'Feature',id,geometry,properties})
const collection=features=>({type:'FeatureCollection',features})
const point=(...coordinates)=>({type:'Point',coordinates})
const rect=(xmin,ymin,xmax,ymax)=>[[xmin,ymin],[xmax,ymin],[xmax,ymax],[xmin,ymax],[xmin,ymin]]
const polygon=(...coordinates)=>({type:'Polygon',coordinates})
const data=collection([
  feature(0, point(1,1), {group:'A',score:7}),
  feature('hole', point(2.5,2.5), {group:'A',score:100}),
  feature('more', point(4,1), {group:'A',score:4}),
  feature('outside', point(7,7), {group:'B',score:900}),
])
const selection=polygon(rect(0,0,5,5),rect(2,2,3,3).reverse())
const rasterRGB={xyz:[160,60,20],wms:[20,68,210],wmts:[17,136,102]}
const requests=new Set()
// Solid, correctly sized RGB PNGs. A transparent 1px placeholder would not prove tile rendering.
function solid(rgb) {
  const chunk=(name,bytes)=>{
    const tag=Buffer.from(name), length=Buffer.alloc(4), checksum=Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    checksum.writeUInt32BE(crc32(Buffer.concat([tag,bytes])))
    return Buffer.concat([length,tag,bytes,checksum])
  }
  const header=Buffer.alloc(13); header.writeUInt32BE(256,0);header.writeUInt32BE(256,4);header[8]=8;header[9]=2
  const row=Buffer.alloc(1+256*3)
  for(let i=0;i<256;i++) row.set(rgb,1+i*3)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.concat(Array(256).fill(row)))),chunk('IEND',Buffer.alloc(0))])
}
async function setupFixture() {
  const images=Object.fromEntries(Object.entries(rasterRGB).map(([k,v])=>[k,solid(v)]))
  fixture=createServer((req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1'), p=u.searchParams
    let kind
    if (/^\/xyz\/\d+\/\d+\/\d+\.png$/.test(u.pathname)) kind='xyz'
    if(u.pathname==='/wms' && p.get('REQUEST')?.toLowerCase()==='getmap' && p.get('LAYERS')==='test:parcels' && p.get('CRS')==='EPSG:3857' && p.has('BBOX')) kind='wms'
    if(u.pathname==='/wmts' && p.get('Request')?.toLowerCase()==='gettile' && p.get('tilematrixset')==='WebMercatorQuad' && p.has('TileMatrix')) kind='wmts'
    if(!kind){res.writeHead(404);res.end();return}
    requests.add(kind)
    res.writeHead(200,{'Content-Type':'image/png','Access-Control-Allow-Origin':'*'});res.end(images[kind])
  })
  const base=await listen(fixture)
  if(onlyDefaultTree) await writeFile(join(tmp,'private-defaults.json'),JSON.stringify({
    schemaVersion:1,product:'openlayers',nodes:[{kind:'group',id:'catalog',name:'地籍目录',children:[
      {kind:'layer',id:'districts',name:'默认地块',visible:true,opacity:1,source:{kind:'xyz',url:base+'/xyz/{z}/{x}/{y}.png'}},
    ]}],
  }))
  await cp(source,dist,{recursive:true})
  await writeFile(join(dist,'business-layers.json'), JSON.stringify([
    {id:'fixture-xyz',name:'XYZ base',kind:'xyz',url:base+'/xyz/{z}/{x}/{y}.png'},
    {id:'fixture-wms',name:'Local WMS',kind:'wms',url:base+'/wms',layers:'test:parcels',version:'1.3.0'},
    {id:'fixture-wmts',name:'Local WMTS',kind:'wmts',url:base+'/wmts',layer:'parcels',style:'default',matrixSet:'WebMercatorQuad',matrixIds:Array.from({length:19},(_,i)=>String(i))},
  ]))
}
const bounds=async()=>JSON.parse(await browser('eval','(() => {const r=document.querySelector("#map").getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)]})()'))
// Decode a screenshot of the actual composited viewport in Chromium, not an adapter/style object.
async function expectPixel(label, x, y, expected) {
  await until(label, async () => {
    const file='pixel.png'
    await browser('screenshot',join(dist,file))
    const code='(async()=>{const img=await createImageBitmap(await (await fetch("/pixel.png?v="+Math.random(),{cache:"no-store"})).blob()); const c=new OffscreenCanvas(1,1);const ctx=c.getContext("2d");ctx.drawImage(img,Math.floor('+x+'*img.width/innerWidth),Math.floor('+y+'*img.height/innerHeight),1,1,0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3)})()'
    const actual=JSON.parse(await browser('eval',code))
    assert.ok(expected.every((v,i)=>Math.abs(v-actual[i])<=2),label+' expected '+expected+' got '+actual)
    return true
  },7000)
}
function sqArea(g) {
  assert.ok(g && ['Polygon','MultiPolygon'].includes(g.type),'expected polygonal geometry')
  const ringArea=r=>Math.abs(r.reduce((s,[x,y],i)=>{const [u,v]=r[(i+1)%r.length];return s+x*v-u*y},0)/2)
  return (g.type==='Polygon'?[g.coordinates]:g.coordinates).reduce((a,[outer,...holes])=>a+ringArea(outer)-holes.reduce((s,r)=>s+ringArea(r),0),0)
}
async function uploadLayerFile(file, {name, type, rejectType} = {}) {
  await browser('click','#choose-feature-file')
  assert.equal(await browser('eval',`(() => {
    const dialog = document.querySelector('#layer-import[open]')
    return dialog?.querySelector('#layer-import-source').value === ''
      && dialog.querySelector('#layer-import-local').getClientRects().length === 0
      && dialog.querySelector('#layer-import-submit').disabled
  })()`),'true','with no source selected, the file picker is hidden and submit is disabled')
  await browser('select','#layer-import[open] #layer-import-source','file')
  if (name !== undefined) await browser('fill','#layer-import-name',name)
  if (type !== undefined) await browser('select','#layer-import-type',rejectType ?? type)
  await browser('upload','#layer-import[open] #feature-file',file)
  if (rejectType !== undefined) {
    const layerCount = (await layers()).length
    await browser('click','#layer-import[open] #layer-import-submit')
    await browser('wait','--fn','document.querySelector("#layer-import[open] #layer-import-error")?.textContent.includes("所选图层类型")')
    assert.equal((await layers()).length,layerCount,'a geometry mismatch must not add a session layer')
    assert.equal(JSON.parse(await browser('eval','document.querySelector("#layer-import[open] #feature-file").files[0]?.name')),basename(file),'the selected file must remain available for retry')
    await browser('select','#layer-import-type',type)
  }
  await browser('click','#layer-import[open] #layer-import-submit')
  await browser('wait','--fn','!document.querySelector("#layer-import").open')
}
async function p1() {
  const file=join(tmp,'observations.geojson')
  await writeFile(file,JSON.stringify(data))
  await uploadLayerFile(file)
  const {id:layerId}=await until('file-imported vector layer with four observations',async()=>(await layers()).find(l=>l.name==='observations' && l.featureCount===4))
  await browser('fill','#layer-filter','observations')
  await until('keyword filters the session layer list',async()=> (await browser('get','count','#layer-list .layer-row:not([hidden])'))==='1')
  await browser('fill','#layer-filter','no-such-layer')
  assert.equal(await browser('get','count','#layer-list .layer-row:not([hidden])'),'0')
  await browser('fill','#layer-filter','')
  await until('filter cleared',async()=> Number(await browser('get','count','#layer-list .layer-row:not([hidden])'))>=2)
  const ref={layerId,featureId:0}, current=()=>ok('get_feature',ref)
  assert.deepEqual((await current()).feature,data.features[0])
  assert.equal((await tool('get_feature',{layerId,featureId:'0'})).isError,true)
  const query={layerId, bbox:[0,0,5,5],filter:{field:'group',op:'eq',value:'A'},fields:['score'],limit:2}
  const page=await ok('query_features',query)
  assert.equal(page.total,3); assert.equal(page.nextOffset,2)
  assert.deepEqual(page.rows.map(r=>[r.featureId,r.properties]),[[0,{score:7}],['hole',{score:100}]])
  const tail=await ok('query_features',{...query,offset:page.nextOffset})
  assert.equal(tail.nextOffset,null);assert.deepEqual(tail.rows.map(r=>r.featureId),['more'])

  // Edit via the actual attribute table, download exactly one selected feature, then try a stale MCP writer.
  const initial=await current()
  await browser('click','button[aria-label="属性表 observations"]')
  await browser('wait','#feature-table[open] #feature-rows tr')
  const row='#feature-rows tr:has(input[aria-label="选择 0"])'
  await browser('click',row+' button:first-of-type')
  const properties={group:'A',score:11,metadata:{original:0}}
  await browser('fill','#feature-edit-json',JSON.stringify(properties))
  await browser('click','#feature-record-save')
  const updated=await until('committed Viewer properties',async()=>{
    const r=await current()
    assert.equal(r.feature.properties?.score,11,'property edit must reach the live feature')
    return r
  })
  assert.deepEqual(updated.feature.properties,properties);assert.notEqual(updated.revision,initial.revision)
  await browser('check',row+' input')
  await browser('click','#feature-selected-export')
  await until('selected file download',async()=>{const v=JSON.parse(await readFile(join(tmp,'observations-所选.geojson'),'utf8'));assert.deepEqual(v,collection([updated.feature]));return true})
  await browser('click','#feature-close')
  assert.equal((await tool('update_feature_properties',{...ref,expectedRevision:initial.revision,properties:null})).isError,true)
  const selected=await ok('export_selected_geojson',{layerId,featureIds:['more',0]})
  assert.deepEqual(selected,collection([data.features[2],updated.feature]))
  const inserted=await ok('insert_feature',{layerId,feature:feature('new',point(3,4),{temp:true})})
  assert.equal(inserted.featureId,'new')
  assert.equal((await ok('delete_feature',{layerId,featureId:'new',expectedRevision:inserted.revision})).deleted,true)
  assert.equal((await tool('get_feature',{layerId,featureId:'new'})).isError,true)

  // Real native OpenLayers Modify pointer gesture against a typed feature, not a JS position setter.
  await ok('set_view',{longitude:1,latitude:1,zoom:16,durationMs:0})
  await browser('click','[data-mode="vertices"]')
  await browser('click','#map .ol-viewport')
  await browser('wait','--fn','document.querySelector("#map-toast").textContent.includes("Alt")')
  const [x,y]=await bounds()
  await browser('mouse','move',String(x),String(y));await browser('mouse','down','left')
  await browser('mouse','move',String(x+36),String(y),'--steps','10','--duration','220');await browser('mouse','up','left')
  const dragged=await until('runtime acknowledged real vertex drag',async()=>{const {feature:f}=await current();return f.geometry.coordinates[0]>1.0001 && f})
  assert.ok(dragged.geometry.coordinates[0]<1.002);assert.ok(Math.abs(dragged.geometry.coordinates[1]-1)<0.0001)
  assert.deepEqual(dragged.properties,properties);assert.equal(dragged.id,0)
  await browser('click','[data-mode="none"]')
  console.log('PASS P1: local file → paged attribute filter → table edit and selected download; typed IDs, stale write rejection, insert/delete, real Chromium vertex drag.')
  return {layerId,dragged}
}
async function p3(layerId) {
  const {revision:before}=await ok('get_runtime_status')
  const query={layerId,polygon:selection}
  const one=await ok('select_by_polygon',{...query,limit:1})
  const two=await ok('select_by_polygon',{...query,limit:1,offset:one.nextOffset})
  assert.equal(one.total,2);assert.equal(two.nextOffset,null);assert.deepEqual([...one.featureIds,...two.featureIds].map(String).sort(),['0','more'])
  assert.ok([...one.featureIds,...two.featureIds].includes(0),'preserve numeric ID')
  const stats=await ok('selection_statistics',{...query,field:'score',groupBy:'group'})
  assert.equal(stats.count,2);assert.equal(stats.geometryTypes.Point,2)
  assert.deepEqual(stats.numeric,{count:2,missing:0,nonNumeric:0,sum:15,min:4,max:11,mean:7.5})
  assert.deepEqual(stats.groups.map(({value,count})=>({value,count})),[{value:'A',count:2}])
  const {geometry:b}=await ok('buffer_feature',{layerId,featureId:0,distance:1,unit:'kilometers'})
  assert.ok(sqArea(b)>0.00022 && sqArea(b)<0.00029,'~1 km circle near equator')
  assert.equal((await ok('get_runtime_status')).revision,before,'read tools must not write map state')

  const shapes=collection([feature('left',polygon(rect(0,0,3,3)),{}),feature('right',polygon(rect(2,2,4,4)),{})])
  await ok('add_geojson_layer',{id:'analysis-shapes',name:'Overlay fixtures',data:shapes})
  await ok('set_layer_visibility',{id:'analysis-shapes',visible:false})
  const ref={layerId:'analysis-shapes',featureId:'left'}
  const rev=(await ok('get_runtime_status')).revision
  const clip=await ok('clip_feature',{...ref,polygon:shapes.features[1].geometry})
  assert.equal(sqArea(clip.geometry),1)
  const empty=await ok('clip_feature',{...ref,polygon:polygon(rect(3,1,5,2))})
  assert.equal(empty.geometry,null,'edge-only contact has no area')
  for(const [operation,area] of [['intersection',1],['union',12],['difference',8]]) {
    const r=await ok('overlay_features',{...ref,otherLayerId:ref.layerId,otherFeatureId:'right',operation})
    assert.equal(sqArea(r.geometry),area)
  }
  assert.equal((await ok('get_runtime_status')).revision,rev)
  console.log('PASS P3: a point inside a polygon hole is excluded; typed paginated IDs and grouped numeric totals; metric buffer, true clip, shared-edge empty result and three overlays leave state unchanged.')
}
async function p2(layerId,dragged) {
  const {result}=await ok('list_business_sources')
  assert.deepEqual(result.map(s=>s.kind).sort(),['wmts','wms','xyz'].sort())
  assert.ok(!result.some(s=>'url' in s))
  const [lon,lat]=dragged.geometry.coordinates
  await ok('set_view',{longitude:lon,latitude:lat,zoom:16,durationMs:0})
  const [x,y]=await bounds(), dx=x+91,dy=y+53
  for(const kind of ['xyz','wms','wmts']) {
    await ok('add_business_layer',{id:kind,sourceId:'fixture-'+kind})
    await until(kind+' request with correct tile/projection parameters',()=>requests.has(kind))
    await expectPixel(kind+' tile actually composited',dx,dy,rasterRGB[kind])
  }
  await ok('move_layer',{id:'wmts',index:0})
  await expectPixel('WMTS reordered under WMS',dx,dy,rasterRGB.wms)
  await browser('click','[data-layer-id="wms"] .layer-style-action')
  await browser('fill','#layer-style[open] input[type="number"]:enabled','0.5')
  await browser('find','role','button','click','--name','应用不透明度')
  await until('UI opacity persisted',async()=>(await layers()).find(l=>l.id==='wms')?.opacity===0.5)
  await browser('click','#layer-style-close')
  const mixed=rasterRGB.xyz.map((v,i)=>Math.round((v+rasterRGB.wms[i])/2))
  await expectPixel('WMS at half opacity over XYZ',dx,dy,mixed)
  const fieldStyle={field:'group', categories:[{value:'A',color:'#e11b97'}], fallback:'#bada55'}
  await ok('set_layer_field_style',{id:layerId,fieldStyle})
  await ok('move_layer',{id:layerId,index:(await layers()).length-1})
  await expectPixel('categorical point color',x,y,[225,27,151])
  assert.equal((await tool('export_layer_geojson',{id:'xyz'})).isError,true)
  const expected=await layers()
  assert.equal(expected.find(l=>l.id==='wms').opacity,0.5)
  assert.deepEqual(expected.find(l=>l.id===layerId).fieldStyle,fieldStyle)
  await closeBrowser();await stopRuntime();await startRuntime()
  assert.deepEqual(await layers(),expected)
  assert.equal((await ok('get_runtime_status')).connected,false)
  assert.equal((await ok('select_by_polygon',{layerId,polygon:selection})).total,2,'offline spatial analysis after restart')
  assert.equal((await tool('query_features',{layerId})).isError,true,'interactive table query requires its Viewer')
  await connect()
  const [cx,cy]=await bounds()
  await expectPixel('fresh Chromium restored XYZ + WMS order and opacity',cx+91,cy+53,mixed)
  await expectPixel('fresh Chromium restored category style',cx,cy,[225,27,151])
  assert.deepEqual((await ok('get_feature',{layerId,featureId:0})).feature,dragged)
  console.log('PASS P2: real local XYZ, WMS and WMTS requests and rendered colors; WMS opacity compositing, layer order and classified vector color sampled from actual screenshots, including a fresh Runtime/Chromium restore.')
}
async function standaloneDefaultTree(){
  const checkbox='[data-default-layer-id="districts"] input[type=checkbox]'
  await until('default tree checkbox',async()=> (await browser('get','count',checkbox))==='1')
  if (await browser('get','attr','#layer-toggle','aria-expanded') !== 'true') await browser('click','#layer-toggle')
  await browser('wait','--fn','document.querySelector("#layer-toggle").getAttribute("aria-expanded") === "true"')
  assert.equal(await browser('get','text','[data-default-group-id="catalog"] > summary'),'地籍目录')
  assert.equal(await browser('get','count','#default-layer-tree summary .layer-icon'),'1')
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await browser('eval','[...document.querySelectorAll("#default-layer-tree details")].every(d => !d.open)') === 'true') break
    await browser('click','#collapse-all-layers')
    await sleep(100)
  }
  assert.equal(await browser('eval','[...document.querySelectorAll("#default-layer-tree details")].every(d => !d.open)'),'true')
  await browser('click','[data-default-group-id="catalog"] > summary')
  await until('rendered XYZ',()=>requests.has('xyz'))
  const [x,y]=await bounds()
  await expectPixel('rendered product default imagery',x,y,rasterRGB.xyz)
  assert.deepEqual(await layers(),[],'system tree never enters a personal snapshot')
  await ok('add_geojson_layer',{id:'districts',name:'个人图层',data:collection([feature(1,point(1,1),{})])})
  const before=(await ok('get_runtime_status')).revision
  await browser('uncheck',checkbox)
  assert.equal((await ok('get_runtime_status')).revision,before,'system presentation is not an undo entry')
  await setSelected(true)
  assert.equal(await browser('get','count','[data-default-layer-id="districts"]:not([hidden])'),'0','已选 hides the unchecked system layer')
  await setSelected(false)
  await browser('reload');await until('default tree checkbox after reload',async()=> (await browser('get','count',checkbox))==='1')
  assert.equal(await browser('get','text','[data-default-layer-id="districts"] label span'),'默认地块')
  assert.equal(await browser('is','checked',checkbox),'false','tab override survives reconnect')
  await browser('wait','--fn','!document.querySelector("#undo-edit").disabled && !document.querySelector(".toolbar").inert')
  await browser('click','#undo-edit')
  await until('personal undo',async()=>(await layers()).length===0)
  assert.equal(await browser('is','checked',checkbox),'false')
  // Offline list_layers can observe the SQLite commit before the hydrated
  // Viewer has re-enabled its toolbar; wait for visible UI readiness, not a sleep.
  await browser('wait','--fn','!document.querySelector("#redo-edit").disabled && !document.querySelector(".toolbar").inert')
  await browser('click','#redo-edit')
  try {await until('personal redo',async()=>(await layers())[0]?.name==='个人图层')}
  catch(error){throw new Error('Redo verification: '+JSON.stringify({state:await ok('get_runtime_status'),layers:await layers(),
    ui:await browser('eval','[document.querySelector("#map-toast").textContent,document.querySelector("#redo-edit").disabled,document.querySelector(".toolbar").inert]')}),{cause:error})}
  await writeFile(join(tmp,'private-defaults.json'),JSON.stringify({schemaVersion:1,product:'openlayers',nodes:[]}))
  if (await browser('get','attr','#layer-toggle','aria-expanded') !== 'true') await browser('click','#layer-toggle')
  await browser('wait','--fn','document.querySelector("#layer-drawer")?.getAttribute("aria-hidden") === "false" && !document.querySelector("#layer-drawer").inert')
  await until('published removal',async()=>{
    await browser('click','#refresh-default-layers')
    return (await browser('get','count',checkbox))==='0'
  })
  assert.deepEqual((await layers()).map(l=>[l.id,l.name]),[['districts','个人图层']],'same-ID personal layer survives withdrawal')
  console.log('PASS independent OpenLayers: real default XYZ pixels, nested group, scoped tab override on reload, clean SQLite undo/redo, same-ID personal layer survives removal. No control plane or other map process.')
}
try {
  await setupFixture();await startRuntime();await connect()
  if(onlyDefaultTree) await standaloneDefaultTree()
  else {
  const {pointShapefileZip}=await tsImport('../apps/viewer/src/shapefile-import-fixture.ts',import.meta.url)
  const zip=join(tmp,'projected.zip')
  await writeFile(zip,pointShapefileZip())
  const shpName='验收点图层'
  await uploadLayerFile(zip,{name:shpName,type:'point',rejectType:'polygon'})
  const shp=await until('imported projected shapefile via actual Viewer',async()=>(await layers()).find(l=>l.name===shpName && l.featureCount===1))
  const sf=(await ok('export_layer_geojson',{id:shp.id})).features[0]
  assert.equal(sf.geometry.type,'Point')
  assert.ok(Math.abs(sf.geometry.coordinates[0]-10)<1e-8 && Math.abs(sf.geometry.coordinates[1]-20)<1e-8)
  assert.deepEqual(sf.properties,{NAME:'sample'})
  console.log('PASS SHP: real SHP/DBF/PRJ ZIP uploaded through Viewer and reprojected from Web Mercator to WGS84 with attributes.')
  const {layerId,dragged}=await p1()
  await p3(layerId)
  await p2(layerId,dragged)
  // This test checks local session namespace isolation. The companion persistence smoke uses two real control-plane Spaces.
  await browser('open',origin+'/?sessionId=separate')
  await until('other connected session',async()=>(await tool('get_runtime_status',{},'separate')).structuredContent.connected)
  assert.deepEqual((await tool('list_layers',{},'separate')).structuredContent.result,[])
  for (const [name,args] of [['get_feature',{layerId,featureId:0}],['select_by_polygon',{layerId,polygon:selection}],['export_selected_geojson',{layerId,featureIds:[0]}]]) {
    assert.equal((await tool(name,args,'separate')).isError,true)
  }
  console.log('PASS isolation: another session cannot read, select or export features from the first.')
  // Without SQLite, topology runs inside the browser bundle. The same fixtures must yield the same results.
  await closeBrowser();await stopRuntime();await startRuntime(false);await connect()
  await ok('add_geojson_layer',{id:'transient-observations',data:collection([dragged,...data.features.slice(1)])})
  await p3('transient-observations')
  console.log('PASS P3 transient: spatial results agree in the production browser bundle without SQLite.')
  }
} finally {
  try {await closeBrowser()} finally {
    try {await stopRuntime()} finally {
      try {if(fixture) await close(fixture)} finally {await rm(tmp,{recursive:true,force:true})}
    }
  }
}
