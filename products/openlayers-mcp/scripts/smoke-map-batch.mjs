// execute_map_batch acceptance against HTTP MCP, the compiled Viewer and private SQLite.
// No installed user's profile, credentials, non-loopback services or existing session data are used.
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {mkdtemp,rm} from 'node:fs/promises'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const cli=fileURLToPath(new URL('../apps/runtime/dist/cli.js',import.meta.url))
assert.ok(existsSync(cli)&&existsSync(new URL('../apps/viewer/dist/index.html',import.meta.url)),'First run npm run build:openlayers')
assert.ok(!existsSync(new URL('../.env',import.meta.url)),'Use a clean checkout with no product .env')
const tmp=await mkdtemp(join(tmpdir(),'ol-map-batch-')),db=join(tmp,'map.sqlite')
const localhost='127.0.0.1',exec=promisify(execFile)
let runtime,browserId,origin,id=0,session='map-batch'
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
  browserId='ol-map-batch-'+randomUUID().slice(0,12)
  await browser('open',origin+'/?sessionId='+session)
  await until('hydrated Chromium',async()=>(await ok('get_runtime_status')).connected)
  await browser('wait','#connection-dot.connected')
  await browser('wait','--fn','!document.querySelector("main").inert && !document.querySelector(".toolbar").inert')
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
const center = [114.0579, 22.5431]
const feature = {
  type: 'Feature', id: 7,
  geometry: { type: 'Point', coordinates: center },
  properties: { name: 'Batch smoke point' },
}
const status = () => ok('get_runtime_status')
const batch = (operationId, expectedMapRevision, steps) => ({ operationId, expectedMapRevision, steps })
const insert = (id, name) => [
  { op: 'create_layer', id, name, as: 'sites' },
  { op: 'insert_feature', layer: { alias: 'sites' }, feature },
]
async function commit(input) {
  const receipt = await ok('execute_map_batch', input)
  assert.equal(receipt.status, 'committed')
  assert.equal(receipt.operationId, input.operationId)
  assert.equal(receipt.revision, input.expectedMapRevision + 1)
  assert.equal(receipt.result.stepCount, input.steps.length)
  assert.equal((await status()).revision, receipt.revision)
  return receipt
}
async function verifyFeature(layerId, revision) {
  const saved = await ok('query_saved_features', { layerId, expectedRevision: revision, includeGeometry: true })
  assert.equal(saved.revision, revision)
  assert.equal(saved.total, 1)
  assert.equal(saved.rows[0].featureId, feature.id)
  assert.deepEqual(saved.rows[0].geometry, feature.geometry)
  assert.deepEqual(saved.rows[0].properties, feature.properties)
}
// Check the default vector fill (#2563eb) at the center of the actual canvas.
const centerDrawn = `(() => {
  const map = document.querySelector('#map').getBoundingClientRect()
  return [...document.querySelectorAll('#map .ol-layer canvas')].some(canvas => {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return false
    const x = Math.floor((map.left + map.width / 2 - box.left) * canvas.width / box.width)
    const y = Math.floor((map.top + map.height / 2 - box.top) * canvas.height / box.height)
    try {
      const [r, g, b, a] = canvas.getContext('2d').getImageData(x, y, 1, 1).data
      return r === 37 && g === 99 && b === 235 && a === 255
    }
    catch { return false }
  })
})()`
async function visibleLayer(id, name) {
  await browser('wait', '--fn', `(() => {
    const row = document.querySelector('[data-layer-id="${id}"]')
    return row?.querySelector('input[type="checkbox"]')?.checked &&
      row.querySelector('.layer-name')?.textContent === ${JSON.stringify(name)} && ${centerDrawn}
  })()`)
}
async function openLayers() {
  await browser('click', '#layer-toggle[aria-expanded="false"]')
  await browser('wait', '#layer-drawer[aria-hidden="false"]')
}

try {
  await startRuntime()
  await connect()
  await openLayers()
  const initial = await status()
  assert.equal(initial.revision, 0)
  assert.equal(await browser('eval', centerDrawn), 'false', 'fixture starts with no rendered vector')
  const online = await commit(batch('online', initial.revision, insert('online-sites', 'Online batch sites')))
  await visibleLayer('online-sites', 'Online batch sites')
  await verifyFeature('online-sites', online.revision)
  console.log(`[map-batch] online revision ${online.revision} synchronized the open Viewer and rendered its feature`)

  await closeBrowser()
  const offline = await commit(batch('offline', online.revision, [
    { op: 'update_layer', layer: { id: 'online-sites' }, changes: { visible: false } },
    ...insert('offline-sites', 'Offline batch sites'),
  ]))
  assert.match(await rejected('execute_map_batch', batch('stale', online.revision, [
    { op: 'update_layer', layer: { id: 'offline-sites' }, changes: { visible: false } },
  ])), /Stale map revision/)
  assert.equal((await status()).revision, offline.revision)
  await verifyFeature('offline-sites', offline.revision)

  await stopRuntime()
  await startRuntime()
  assert.equal((await status()).connected, false)
  assert.deepEqual(await ok('get_mutation_receipt', { operationId: 'offline' }), offline)
  await verifyFeature('offline-sites', offline.revision)
  await connect()
  await openLayers()
  await visibleLayer('offline-sites', 'Offline batch sites')
  await browser('wait', '--fn', `document.querySelector('[data-layer-id="online-sites"] input')?.checked === false`)
  assert.equal((await status()).revision, offline.revision)
  console.log(`[map-batch] PASS offline revision ${offline.revision}, stale rejection, SQLite restart and rendered Viewer restore`)
} finally {
  try { await closeBrowser() }
  finally {
    try { await stopRuntime() }
    finally { await rm(tmp, { recursive: true, force: true }) }
  }
}
