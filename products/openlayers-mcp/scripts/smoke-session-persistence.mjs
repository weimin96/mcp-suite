// Real locally built Runtime, SQLite, isolated Chromium, MCP over HTTP. No remote services.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const controlCli = fileURLToPath(new URL('../../../apps/control-plane/dist/main.js', import.meta.url))
assert.ok(existsSync(controlCli), 'Run npm run build:control-plane from the suite root first')
const runtimeCli = fileURLToPath(new URL('../apps/runtime/dist/cli.js', import.meta.url))
assert.ok(existsSync(runtimeCli), 'Run npm run build:openlayers from the suite root first')
// Runtime loads this file even if launched from a temporary directory. Do not touch user configuration.
assert.ok(!existsSync(new URL('../.env', import.meta.url)), 'Run this smoke from a clean checkout without products/openlayers-mcp/.env')
const work = await mkdtemp(join(tmpdir(), 'ol-session-smoke-'))
const statePath = join(work, 'openlayers.sqlite')
const exec = promisify(execFile)
const adminToken = randomUUID(), adapterToken = randomUUID(), identities = new Map()
let runtime, origin, control, controlOrigin, managedMode, browserSession, requestId = 0

async function waitFor(label, check) {
  const until = Date.now() + 15_000
  let last
  do {
    try { const value = await check(); if (value) return value } catch (e) { last = e }
    await sleep(100)
  } while (Date.now() < until)
  throw new Error(`Timed out waiting for ${label}`, {cause: last})
}

async function randomPort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve, reject) => probe.close(e => e ? reject(e) : resolve()))
  return port
}

async function startControl() {
  const port = await randomPort()
  controlOrigin = `http://127.0.0.1:${port}`
  const processHandle = spawn(process.execPath, [controlCli], {cwd: work, env:{
    PATH: process.env.PATH, HOME: work, MCP_CONTROL_HOST: '127.0.0.1', MCP_CONTROL_PORT: String(port),
    MCP_CONTROL_SQLITE_PATH: join(work,'control.sqlite'), MCP_CONTROL_ADMIN_TOKEN: adminToken, MCP_CONTROL_OPENLAYERS_TOKEN: adapterToken,
  }, stdio:['ignore','ignore','inherit']})
  control = {processHandle, ended: once(processHandle,'exit')}
  await waitFor('temporary control plane',async () => (await (await fetch(controlOrigin+'/readyz')).json()).ok)
  for (const name of [alpha,beta]) {
    const response = await fetch(controlOrigin+'/api/admin/keys',{method:'POST',headers:{
      authorization:'Bearer '+adminToken,'content-type':'application/json',
    },body:JSON.stringify({name,grants:['openlayers']})})
    assert.equal(response.status,201)
    const {key,record} = await response.json()
    assert.ok(key && record.spaceId)
    identities.set(name,{key,spaceId:record.spaceId})
  }
  assert.notEqual(identities.get(alpha).spaceId,identities.get(beta).spaceId)
}

async function startRuntime(durable) {
  const port = await randomPort()
  managedMode = durable
  origin = `http://127.0.0.1:${port}`
  const processHandle = spawn(process.execPath, [runtimeCli], {
    cwd: work, env: { PATH: process.env.PATH, HOME: work, NODE_ENV: 'production',
      OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_RUNTIME_PORT: String(port), OPENLAYERS_VIEWER_ORIGIN: origin,
      ...(durable && {OPENLAYERS_STATE_PATH: statePath, MCP_CONTROL_URL: controlOrigin, MCP_CONTROL_ADAPTER_TOKEN: adapterToken}) }, stdio: ['ignore','ignore','inherit'],
  })
  runtime = { processHandle, ended: once(processHandle, 'exit') }
  await waitFor('local compiled Runtime', async () => {
    const h = await fetch(origin + '/health', {signal: AbortSignal.timeout(1000)})
    return h.ok && (await h.json()).name === 'openlayers-mcp'
  })
}

async function stopProcess(child) {
  if (!child) return
  const { processHandle, ended } = child
  // Do not kill any unrelated process. Reap even when a shutdown regression hangs.
  const timer = setTimeout(() => processHandle.kill('SIGKILL'), 8000)
  try {
    processHandle.kill('SIGTERM')
    const [code, signal] = await ended
    assert.equal(code, 0, `local Runtime exited with ${signal ?? code}`)
  } finally { clearTimeout(timer) }
}

async function stopRuntime() {
  try { await stopProcess(runtime) } finally { runtime = undefined }
}

async function browser(...args) {
  assert.ok(browserSession, 'browser session is required')
  const {stdout} = await exec('agent-browser', ['--session', browserSession, '--allowed-domains', '127.0.0.1', ...args], {
    timeout: 20_000, env: {PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      AGENT_BROWSER_DOWNLOAD_PATH: work},
  })
  return stdout
}

async function connect(session) {
  assert.equal(browserSession, undefined)
  browserSession = 'ol-persist-' + randomUUID().slice(0, 12)
  const resource = await rpc(session,'resources/read',{uri:'ui://openlayers/map-viewer'})
  const link = new URL(resource.contents[0].text.match(/<iframe[^>]+src="([^"]+)"/)[1])
  assert.equal(link.origin,origin)
  if (managedMode) assert.ok(new URLSearchParams(link.hash.slice(1)).get('ticket'))
  await browser('open',link.href)
  await waitFor('ready Viewer ' + session, async () => (await ok(session, 'get_runtime_status')).connected)
  await browser('wait', '#connection-dot.connected')
}

async function closeBrowser() {
  if (!browserSession) return
  await browser('close')
  browserSession = undefined
}

async function rpc(session,method,params) {
  const name = params.name ?? method
  const externalName = managedMode ? 'shared' : session
  const res = await fetch(`${origin}/mcp?sessionId=${encodeURIComponent(externalName)}`, {
    method:'POST', headers:{accept:'application/json, text/event-stream', 'content-type':'application/json',
      'mcp-protocol-version':'2025-11-25', ...(managedMode && {authorization:'Bearer '+identities.get(session).key})},
    body: JSON.stringify({jsonrpc:'2.0', id:++requestId, method, params}),
    signal: AbortSignal.timeout(13_000),
  })
  const text = await res.text()
  assert.equal(res.status, 200, `${name}: ${text}`)
  const packet = JSON.parse(text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text)
  assert.equal(packet.error, undefined, `${name}: ${JSON.stringify(packet.error)}`)
  return packet.result
}

const tool = (session,name,args={}) => rpc(session,'tools/call',{name,arguments:args})

async function ok(session, name, args) {
  const result = await tool(session,name,args)
  assert.ok(!result.isError, `${name}: ${result.content?.[0]?.text}`)
  return result.structuredContent
}

const alpha = 'alpha', beta = 'beta', roads = {id:'roads'}, ref = {layerId:'roads',featureId:0}
const xy = [113.51234567890123,22.50123456789012]
const point = (...zAndM) => ({type:'Point',coordinates:[...xy,...zAndM]})
const edited = point(333.12345,-9.5)
const data = {type:'FeatureCollection',features:[
  {type:'Feature', id:0, properties:{'道路':'南',geometry:'an attribute',nested:{lanes:[2,3]}}, geometry:point(110,3)},
  {type:'Feature', id:'far-away', properties:{}, geometry:{type:'LineString',coordinates:[[-70,-40,1,2],[-71,-41,3,4]]}},
  {type:'Feature', properties:null, geometry:null},
]}
const exportRoads = session => ok(session,'export_layer_geojson',roads)
const layers = async session => (await ok(session,'list_layers')).result
const revision = async () => {
  const {revision} = await ok(alpha,'get_runtime_status')
  assert.ok(Number.isSafeInteger(revision), 'persistent status must return the canonical revision')
  return revision
}

// Sample the actual composited vector canvas, not an internal style object or a screenshot checksum.
// A horizontal line of our unique RGB should cover ~13 CSS pixels in the middle column.
const lineProbe = `(() => { let count = 0; for (const c of document.querySelectorAll('#map .ol-layer canvas')) {
  const ctx = c.getContext('2d'); if (!ctx || !c.width || !c.height) continue;
  const d = ctx.getImageData(Math.floor(c.width/2),0,1,c.height).data; let n = 0;
  for (let i=0;i<d.length;i+=4) if (d[i]===181 && d[i+1]===32 && d[i+2]===124 && d[i+3]===255) n++;
  count = Math.max(count,n / window.devicePixelRatio);
} return count; })()`
async function checkLine() {
  await waitFor('custom #b5207c, 13 px line rendered in Chromium', async () => {
    const measured = Number((await browser('eval',lineProbe)).trim())
    assert.ok(Math.abs(measured-13) <= 1.5, `measured stroke ${measured} CSS pixels`)
    return true
  })
}

try {
  await startControl()
  await startRuntime(true)
  await connect(alpha)
  await ok(alpha,'add_geojson_layer',{...roads,name:'道路',data,color:'#119988'})
  const imported = await exportRoads(alpha)
  const generatedId = imported.features[2].id
  assert.equal(typeof generatedId,'string'); assert.ok(generatedId)
  const expected = structuredClone(data)
  expected.features[2].id = generatedId
  assert.deepEqual(imported,expected)
  await ok(alpha,'add_polyline',{id:'styled',name:'Style witness',color:'#b5207c',width:13,
    coordinates:[[xy[0]-.01,xy[1]+.0015],[xy[0]+.01,xy[1]+.0015]]})
  // add_geojson_layer auto-fits. Wait for its real view animation before explicitly navigating.
  await waitFor('import auto-fit to finish', async () => (await ok(alpha,'get_map_state')).zoom < 8)
  await ok(alpha,'set_view',{longitude:xy[0],latitude:xy[1],zoom:16,durationMs:0})
  const g = await ok(alpha,'get_feature_geometry',ref)
  await ok(alpha,'replace_feature_geometry',{...ref,expectedRevision:g.revision,geometry:point(222,4)})
  assert.equal((await tool(alpha,'replace_feature_geometry',{...ref,expectedRevision:g.revision,geometry:null})).isError,true)

  await browser('click','[data-mode="edit-geometry"]')
  await browser('click','#map .ol-viewport')
  await browser('wait','#geometry-editor[open]')
  await browser('fill','#geometry-input',JSON.stringify(edited))
  await browser('click','#geometry-save')
  expected.features[0].geometry = edited
  await waitFor('committed local geometry', async () => { assert.deepEqual(await exportRoads(alpha),expected); return true })
  await browser('wait','--fn',"!document.querySelector('#geometry-editor').open")
  // Toggle the actual layer control; do not assume the Viewer persists MCP writes only.
  await browser('click','.layer-row:has(button[aria-label="导出 道路 为 GeoJSON"]) input')
  const expectedLayers = await waitFor('local visibility change', async () => {
    const s = await layers(alpha); return s.find(l => l.id==='roads')?.visible === false && s
  })
  assert.deepEqual(expectedLayers.map(l => l.id),['roads','styled'])
  const view = await ok(alpha,'get_map_state')
  assert.ok(Math.abs(view.center[0]-xy[0]) < 1e-9 && Math.abs(view.center[1]-xy[1]) < 1e-9)
  assert.ok(Math.abs(view.zoom-16) < 1e-9)
  await checkLine()
  await closeBrowser()

  await connect(beta)
  assert.deepEqual(await layers(beta),[])
  assert.equal((await tool(beta,'export_layer_geojson',roads)).isError,true)
  await ok(beta,'add_marker',{...roads,longitude:2,latitude:3,name:'different session'})
  const betaExpected = await exportRoads(beta)
  assert.notDeepEqual(betaExpected,expected)
  await closeBrowser()
  await stopRuntime()
  const file = await open(statePath,'r')
  try {
    const {buffer,bytesRead} = await file.read(Buffer.alloc(16),0,16,0)
    assert.equal(bytesRead,16); assert.equal(buffer.toString('utf8'),'SQLite format 3\0')
  } finally { await file.close() }

  await startRuntime(true) // new process and HTTP origin; same SQLite file is all that survives
  assert.equal((await ok(alpha,'get_runtime_status')).connected,false)
  assert.deepEqual(await exportRoads(alpha),expected)
  assert.deepEqual(await exportRoads(beta),betaExpected)
  await connect(alpha)
  assert.deepEqual(await layers(alpha),expectedLayers)
  assert.deepEqual(await exportRoads(alpha),expected)
  // MCP export intentionally reads SQLite. Independently export the *rehydrated browser's*
  // layer via its UI to catch a Viewer that drops off-screen/anonymous/null features.
  await browser('click','button[aria-label="导出 道路 为 GeoJSON"]')
  await waitFor('restored Viewer GeoJSON download',async () => {
    assert.deepEqual(JSON.parse(await readFile(join(work,'道路.geojson'),'utf8')),expected); return true
  })
  assert.deepEqual((await ok(alpha,'get_feature_geometry',ref)).geometry,edited)
  assert.equal((await tool(alpha,'get_feature_geometry',{...ref,featureId:'0'})).isError,true)
  const restored = await ok(alpha,'get_map_state')
  for (let i=0;i<2;i++) assert.ok(Math.abs(restored.center[i]-view.center[i]) < 1e-9)
  for (const key of ['zoom','rotation']) assert.ok(Math.abs(restored[key]-view[key]) < 1e-9)
  await checkLine()
  console.log('PASS: restarted Runtime + fresh Chromium restored ordered layers, visibility, rendered custom stroke, view, exact WGS84 XYZM, nested properties, typed and generated IDs in a real downloaded Viewer GeoJSON; local and MCP edits, same external session/layer IDs isolated across two actual control-plane spaces, offline export.')

  // Last layer edit before the restart hid the roads. Undo/redo from a recovered historical stack.
  await browser('wait','#undo-edit:enabled')
  await browser('click','#undo-edit')
  await waitFor('Viewer undo of pre-restart layer visibility',async () => (await layers(alpha)).find(l=>l.id==='roads')?.visible === true)
  await browser('wait','#redo-edit:enabled')
  await browser('click','#redo-edit')
  await waitFor('Viewer redo of pre-restart layer visibility',async () => (await layers(alpha)).find(l=>l.id==='roads')?.visible === false)
  // Canonical data is readable before the Viewer has acknowledged its new snapshot.
  await waitFor('redo hydration acknowledged',async () => (await ok(alpha,'get_runtime_status')).connected)
  // A durable undo is its own operation: an identical retry must not pop two entries.
  await ok(alpha,'add_marker',{id:'history-witness',longitude:0,latitude:0})
  await closeBrowser()
  const history = {expectedRevision:await revision(),operationId:randomUUID()}
  const undone = await ok(alpha,'undo_map_edit',history)
  assert.ok(undone.revision > history.expectedRevision)
  assert.deepEqual(await layers(alpha),expectedLayers)
  const replay = await ok(alpha,'undo_map_edit',history)
  assert.equal(replay.replayed,true); assert.equal(await revision(),undone.revision)
  assert.equal((await tool(alpha,'redo_map_edit',{expectedRevision:history.expectedRevision,operationId:randomUUID()})).isError,true)
  const redone = await ok(alpha,'redo_map_edit',{expectedRevision:undone.revision,operationId:randomUUID()})
  assert.ok(redone.revision > undone.revision)
  await connect(alpha)
  assert.ok((await layers(alpha)).some(l => l.id === 'history-witness'))
  assert.deepEqual(await exportRoads(alpha),expected)
  await closeBrowser()
  await stopRuntime()
  console.log('PASS: Viewer undo/redo of pre-restart history, offline undo/redo, duplicate operation replay and stale revision refusal; restored state rendered by a freshly connected Viewer.')

  await startRuntime(false) // no OPENLAYERS_STATE_PATH, no saved DB accidentally reopened
  await connect(alpha)
  assert.deepEqual(await layers(alpha),[])
  await ok(alpha,'add_marker',{id:'ephemeral',longitude:1,latitude:2})
  await closeBrowser()
  await connect(alpha)
  assert.deepEqual(await layers(alpha),[])
  console.log('PASS: without OPENLAYERS_STATE_PATH the old transient Viewer behavior is unchanged.')
} finally {
  try { await closeBrowser() } finally {
    try { await stopRuntime() } finally {
      try { await stopProcess(control) } finally { await rm(work,{recursive:true,force:true}) }
    }
  }
}
