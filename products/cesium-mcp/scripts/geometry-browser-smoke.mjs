/** Optional end-to-end Viewer acceptance via Chrome DevTools, not a fake Viewer.
 * Requires a running Cesium MCP Runtime and a locally installed Chrome.
 * Set CESIUM_RUNTIME_ORIGIN, CESIUM_CHROME_PATH, CESIUM_DRAWING_ACCEPTANCE_MODE as needed. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { rmSync } from 'node:fs'
const origin = process.env.CESIUM_RUNTIME_ORIGIN ?? 'http://127.0.0.1:9100'
const mode = process.env.CESIUM_DRAWING_ACCEPTANCE_MODE ?? 'line'
if (!['point', 'line', 'polygon'].includes(mode)) throw new Error('CESIUM_DRAWING_ACCEPTANCE_MODE must be point, line or polygon')
const cdpPort = Number(process.env.CESIUM_CDP_PORT) || await new Promise((resolve, reject) => {
  const socket = createServer()
  socket.on('error', reject)
  socket.listen(0, '127.0.0.1', () => {
    const port = socket.address().port
    socket.close(() => resolve(port))
  })
})
const session = `drawing-cdp-${mode}-${process.pid}`
const endpoint = `http://127.0.0.1:${cdpPort}`
const userDir = join(tmpdir(), `cesium-drawing-chrome-${process.pid}`)
const chrome = spawn(process.env.CESIUM_CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome'), [
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-extensions', '--disable-popup-blocking',
  '--enable-unsafe-swiftshader', '--window-size=1280,800',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDir}`, 'about:blank',
], { stdio: ['ignore','ignore','pipe'] })
let chromeLogs = ''
chrome.stderr.on('data', c => { chromeLogs += c.toString(); chromeLogs = chromeLogs.slice(-3000) })
let ws
try {
  let tabs
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(endpoint + '/json'); if (r.ok) { tabs = await r.json(); break } } catch {}
    if (chrome.exitCode != null) throw new Error('Chrome exited: ' + chrome.exitCode + ' ' + chromeLogs)
    await sleep(200)
  }
  if (!tabs) throw new Error('CDP did not start: ' + chromeLogs)
  const page = tabs.find(tab => tab.type === 'page')
  if (!page?.webSocketDebuggerUrl) throw new Error('No Chrome page target')
  ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve,reject) => { ws.addEventListener('open', resolve, {once:true}); ws.addEventListener('error', reject, {once:true}) })
  const pending = new Map(); let nextId=0
  ws.addEventListener('message', ev => {
    const msg=JSON.parse(ev.data)
    if (!msg.id) return
    const promise=pending.get(msg.id)
    if (!promise) return
    pending.delete(msg.id)
    msg.error ? promise.reject(new Error(JSON.stringify(msg.error))) : promise.resolve(msg.result)
  })
  const cdp = (method,params={}) => new Promise((resolve,reject) => {
    const id=++nextId; pending.set(id,{resolve,reject}); ws.send(JSON.stringify({id,method,params}))
  })
  const evalJs=async expr => {
    const response=await cdp('Runtime.evaluate', {expression:expr,returnByValue:true,awaitPromise:true})
    if (response.exceptionDetails) throw new Error('JS exception: '+JSON.stringify(response.exceptionDetails))
    return response.result?.value
  }
  const wait=async (label, predicate, timeout=30000) => {
    const deadline=Date.now()+timeout
    let last
    while(Date.now()<deadline) {
      try {last=await predicate();if(last) return last} catch(err) {last=String(err)}
      await sleep(400)
    }
    throw new Error(`Timed out ${label}, last=${JSON.stringify(last)}; browser=${JSON.stringify(await evalJs('({loaded:document.readyState,boot:document.getElementById("boot")?.textContent?.slice(0,120),cesium:!!window.Cesium,canvas:!!document.querySelector(".cesium-widget canvas")})'))}; logs=${chromeLogs}`)
  }
  await cdp('Page.enable'); await cdp('Runtime.enable')
  await cdp('Emulation.setDeviceMetricsOverride', {width:1280,height:800,deviceScaleFactor:1,mobile:false})
  await cdp('Page.navigate',{url:origin+'/?session='+encodeURIComponent(session)})
  await wait('Cesium init',async()=>evalJs('Boolean(window.Cesium && document.querySelector(".cesium-widget canvas") && document.getElementById("boot")?.style.display === "none")'),45000)
  console.log('[browser] Cesium initialized')
  const initial=await evalJs('({size: [window.innerWidth,window.innerHeight], canvas:document.querySelector(".cesium-widget canvas")?.getBoundingClientRect().toJSON()})')
  console.log('[browser] canvas: '+JSON.stringify(initial))
  await evalJs(`document.querySelector('[data-tool=draw]').click(); document.querySelector('[data-mode=draw-${mode}]').click(); true`)
  const rect=initial.canvas
  const x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2)
  const vertices = mode === 'point' ? [[x,y]]
    : mode === 'line' ? [[x-80,y],[x+80,y]]
      : [[x-80,y],[x+80,y],[x+40,y+110]]
  for (const [vx,vy] of vertices) {
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x:vx,y:vy,button:'left',clickCount:1})
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:vx,y:vy,button:'left',clickCount:1})
    await sleep(350)
  }
  if (mode !== 'point') await evalJs('document.querySelector("#drawingFinish").click();true')
  const assetsUrl=origin+'/api/sessions/'+session+'/assets?session='+session
  const drawingAssets=await wait('drawing asset saved',async()=>{
    const response=await fetch(assetsUrl); if(!response.ok) return null
    const assets=await response.json();return assets.length?assets:null
  },14000)
  const readGeoJSON = async (assetId) => {
    const response = await fetch(origin + '/api/assets/' + encodeURIComponent(assetId) + '/data.geojson?session=' + encodeURIComponent(session))
    if (!response.ok) throw new Error('Cannot read saved GeoJSON: ' + response.status)
    return response.json()
  }
  const beforeGeometry = (await readGeoJSON(drawingAssets[0].assetId)).features[0].geometry
  if (beforeGeometry.type !== ({line:'LineString',point:'Point',polygon:'Polygon'}[mode])) throw new Error('Created geometry type mismatch')
  if (mode === 'line' && beforeGeometry.coordinates.length !== 2) throw new Error('Initial line must have exactly 2 vertices')
  if (mode === 'polygon' && beforeGeometry.coordinates[0].length !== 4) throw new Error('Initial polygon ring must have 3 vertices and close')
  console.log('[browser] geometry created '+JSON.stringify({mode,assetId:drawingAssets[0].assetId}))
  await evalJs('document.querySelector("#layerToggle").click(); true')
  await wait('edit button in layer tree', async()=>evalJs('Boolean(document.querySelector("button[data-act=edit-geometry]"))'),9000)
  await evalJs('document.querySelector("button[data-act=edit-geometry]").click(); true')
  await wait('vertex editor open', async()=>evalJs('Boolean(document.querySelector("#drawingEditOps.show") && document.querySelector("#drawingActions.show"))'),8000)
  console.log('[browser] editor opened')
  if (mode !== 'point') {
    await evalJs('document.querySelector("[data-drawing-edit=insert]").click();true')
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1})
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1})
  } else {
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1})
    await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+35,y:y+16,button:'left',buttons:1})
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:x+35,y:y+16,button:'left',clickCount:1})
  }
  await wait('drag enables save',async()=>evalJs('Boolean(!document.querySelector("#drawingFinish").disabled && !document.querySelector("#drawingUndo").disabled)'),6000)
  await evalJs('document.querySelector("#drawingFinish").click();true')
  const nextAssets=await wait('asset swapped',async()=>{
    const response=await fetch(assetsUrl);if(!response.ok)return null
    const assets=await response.json();if(assets.length!==1||assets[0].assetId===drawingAssets[0].assetId)return null
    return assets
  },15000)
  const afterGeometry = (await readGeoJSON(nextAssets[0].assetId)).features[0].geometry
  if (afterGeometry.type !== beforeGeometry.type) throw new Error('Geometry type changed during edit')
  if (mode === 'line' && afterGeometry.coordinates.length !== 3) throw new Error('Insert did not add a line vertex')
  if (mode === 'polygon' && (afterGeometry.coordinates[0].length !== 5
    || JSON.stringify(afterGeometry.coordinates[0][0]) !== JSON.stringify(afterGeometry.coordinates[0].at(-1)))) {
    throw new Error('Polygon insertion did not preserve a closed ring')
  }
  if (mode === 'point' && JSON.stringify(afterGeometry.coordinates) === JSON.stringify(beforeGeometry.coordinates)) {
    throw new Error('Dragging did not change point coordinates')
  }
  console.log('[browser] geometry edited and asset swapped: '+nextAssets[0].assetId)
  await cdp('Page.reload',{ignoreCache:true})
  await wait('reconnect restores updated layer',async()=>evalJs('Boolean(document.querySelector(".cesium-widget canvas") && document.getElementById("boot")?.style.display === "none")'),45000)
  await evalJs('document.querySelector("#layerToggle").click();true')
  await wait('restored edit button', async()=>evalJs('Boolean(document.querySelector("button[data-act=edit-geometry]"))'),15000)
  console.log(`[browser] PASS real Chrome WebGL ${mode}: create, edit, persist and restore`)
} catch(err) {console.error('[browser] FAILED: '+(err?.stack||err)); process.exitCode=1}
finally {try{ws?.close()}catch{};chrome.kill('SIGTERM');await sleep(700);try{rmSync(userDir,{recursive:true,force:true})}catch{}}
