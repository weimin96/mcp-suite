// Local production-build smoke. Requires Node 22+, agent-browser and Chromium.
// The browser has a fresh named session and may access only loopback domains.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'

const temp = await mkdtemp(join(tmpdir(), 'ol-geojson-'))
const session = 'ol-geojson-' + randomUUID().slice(0, 8)
const exec = promisify(execFile)
const browser = (...args) => exec('agent-browser', ['--session', session, ...args], {
  env: { ...process.env, AGENT_BROWSER_ALLOWED_DOMAINS:'127.0.0.1,localhost', AGENT_BROWSER_DOWNLOAD_PATH:temp },
  timeout: 20000,
})
const portProbe = createServer().listen(0, '127.0.0.1')
await once(portProbe, 'listening')
const { port } = portProbe.address()
await new Promise(r => portProbe.close(r))
const origin = 'http://127.0.0.1:' + port
const runtime = spawn(process.execPath, [fileURLToPath(new URL('../apps/runtime/dist/cli.js', import.meta.url))], {
  env: { PATH:process.env.PATH, HOME:temp, NODE_ENV:'production', OPENLAYERS_HOST:'127.0.0.1',
    OPENLAYERS_RUNTIME_PORT:String(port), OPENLAYERS_VIEWER_ORIGIN:origin, OPENLAYERS_AUTH_TOKEN:'' },
  stdio:['ignore','ignore','inherit'],
})
const stopped = once(runtime, 'exit')
let id = 0
const rpc = async (viewer, method, params) => {
  const response = await fetch(origin + '/mcp?sessionId=' + viewer, {
    method:'POST', headers:{accept:'application/json, text/event-stream','content-type':'application/json',
      'mcp-protocol-version':'2025-11-25'},
    body:JSON.stringify({jsonrpc:'2.0', id:++id, method, params}), signal:AbortSignal.timeout(7000),
  })
  const raw = await response.text()
  assert.equal(response.status, 200, raw)
  const record = JSON.parse(raw.match(/^data:\s*([^\n]+)/m)?.[1] ?? raw)
  assert.equal(record.error, undefined, JSON.stringify(record.error))
  return record.result
}
const tool = (viewer,name,args={}) => rpc(viewer,'tools/call',{name,arguments:args})
const ok = async (viewer,name,args) => {
  const res = await tool(viewer,name,args)
  assert.ok(!res.isError, res.content?.[0]?.text)
  return res.structuredContent
}
async function until(check, label) {
  const end = Date.now() + 12000
  let error
  while (Date.now() < end) {
    try { const value=await check(); if (value) return value } catch (e) { error=e }
    await delay(100)
  }
  throw new Error('Timed out waiting for ' + label, {cause:error})
}
const data = {type:'FeatureCollection',features:[
  {type:'Feature',id:0,properties:{geometry:'河',layerId:17,levels:[1,2]},geometry:{type:'Point',coordinates:[113.51234567890123,22.5,111,3]}},
  {type:'Feature',id:'far-away',properties:{},geometry:{type:'LineString',coordinates:[[-70,-40],[-71,-41]]}},
  {type:'Feature',id:'null',properties:null,geometry:null},
]}
try {
  await until(async () => (await fetch(origin + '/health')).ok, 'runtime')
  const tools = (await rpc('alpha','tools/list',{})).tools
  assert.equal(tools.find(x => x.name === 'export_layer_geojson')?.annotations.readOnlyHint, true)
  await browser('open',origin+'/?sessionId=alpha')
  await until(async()=> (await ok('alpha','get_runtime_status')).connected, 'Viewer A')
  await ok('alpha','add_geojson_layer',{id:'sample',name:'河/道',data})
  await ok('alpha','set_layer_visibility',{id:'sample',visible:false})
  await ok('alpha','set_view',{longitude:0,latitude:0,zoom:15,durationMs:0})
  const exported = await ok('alpha','export_layer_geojson',{id:'sample'})
  assert.deepEqual(exported,data)
  await ok('alpha','add_geojson_layer',{id:'copy',data:exported})
  assert.deepEqual(await ok('alpha','export_layer_geojson',{id:'copy'}), data)
  const missing = await tool('alpha','export_layer_geojson',{id:'absent'})
  assert.equal(missing.isError,true)
  // Real button click uses the Viewer's own filename and Blob download, not a data URI test stub.
  await browser('click','button[aria-label="导出 河/道 为 GeoJSON"]')
  assert.deepEqual(await until(async()=> JSON.parse(await readFile(join(temp,'河_道.geojson'),'utf8')), 'browser download'), data)
  const addr = {layerId:'sample',featureId:0}
  const read = () => ok('alpha','get_feature_geometry',addr)
  const replace = (revision,geometry) => tool('alpha','replace_feature_geometry',{...addr,expectedRevision:revision,geometry})
  const current = await read()
  assert.deepEqual(current.geometry,data.features[0].geometry)
  assert.equal((await tool('alpha','get_feature_geometry',{...addr,featureId:'0'})).isError,true)
  const next = {type:'Point',coordinates:[113.51234567890123,22.5,150,4]}
  assert.ok(!(await replace(current.revision,next)).isError)
  assert.equal((await replace(current.revision,null)).isError,true)
  const updated = await read()
  assert.deepEqual(updated.geometry,next)
  await ok('alpha','set_layer_visibility',{id:'copy',visible:false})
  await ok('alpha','set_layer_visibility',{id:'sample',visible:true})
  await ok('alpha','set_view',{longitude:next.coordinates[0],latitude:next.coordinates[1],zoom:16,durationMs:0})
  await browser('click','[data-mode="edit-geometry"]')
  await browser('click','#map .ol-viewport')
  await browser('wait','#geometry-editor[open]')
  // Another writer wins while the dialog is open. The stale dialog must not overwrite it.
  const concurrent = {type:'Point',coordinates:[113.51234567890123,22.5,160,5]}
  assert.ok(!(await replace(updated.revision,concurrent)).isError)
  await browser('click','#geometry-save')
  await browser('wait','#geometry-reload:not([hidden])')
  assert.deepEqual((await read()).geometry,concurrent)
  await browser('click','#geometry-reload')
  await browser('fill','#geometry-input',JSON.stringify({type:'Point',coordinates:[113,22]}))
  await browser('click','#geometry-save')
  assert.match((await browser('get','text','#geometry-error')).stdout,/Z \/ M/)
  assert.deepEqual((await read()).geometry,concurrent)
  const finalGeometry = {type:'Point',coordinates:[113.51345678901237,22.5002123456789,250,7]}
  await browser('fill','#geometry-input',JSON.stringify(finalGeometry))
  await browser('click','#geometry-save')
  await until(async()=> JSON.stringify((await read()).geometry)===JSON.stringify(finalGeometry),'saved Viewer geometry')
  const edited=await ok('alpha','export_layer_geojson',{id:'sample'})
  assert.deepEqual(edited.features,[{...data.features[0],geometry:finalGeometry},...data.features.slice(1)])
  await browser('open',origin+'/?sessionId=beta')
  await until(async()=> (await ok('beta','get_runtime_status')).connected, 'Viewer B')
  const other = await tool('beta','export_layer_geojson',{id:'sample'})
  assert.equal((await tool('beta','replace_feature_geometry',{...addr,expectedRevision:updated.revision,geometry:null})).isError,true)
  assert.equal(other.isError,true); assert.match(other.content[0].text,/not found/i)
  await ok('beta','add_marker',{id:'sample',longitude:2,latitude:3})
  const marker = await ok('beta','export_layer_geojson',{id:'sample'})
  assert.equal(marker.features.length,1)
  assert.ok(Math.abs(marker.features[0].geometry.coordinates[1]-3)<1e-10)
  console.log('PASS: actual MCP + Chromium Viewer; hidden/off-screen WGS84, import/export/import, original IDs/XYZM/attributes, local file and safe name, isolated session, geometry read/edit/export via MCP and real Viewer click, stale edit rejected/reloaded, dimensions protected.')
} finally {
  runtime.kill('SIGTERM')
  await browser('close').catch(()=>{})
  await stopped
  await rm(temp,{recursive:true,force:true})
}
