/** Real Chrome history acceptance. Requires a running unauthenticated or token-authorized Runtime. */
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
const mode = 'history'
const cdpPort = Number(process.env.CESIUM_CDP_PORT) || await new Promise((resolve,reject) => {
  const socket = createServer();socket.on('error',reject)
  socket.listen(0,'127.0.0.1',()=>{const port=socket.address().port;socket.close(()=>resolve(port))})
})
const session = `scene-history-cdp-${process.pid}`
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
  const historyHeaders = { 'Content-Type': 'application/json', 'X-Cesium-Session-Id': session,
    ...(process.env.CESIUM_AUTH_TOKEN ? { Authorization: 'Bearer ' + process.env.CESIUM_AUTH_TOKEN } : {}) }
  const post = async (url, body) => {
    const response = await fetch(origin + url, { method: 'POST', headers: historyHeaders, body: JSON.stringify(body) })
    const result = await response.json()
    if(!response.ok) throw new Error('HTTP '+response.status+' '+JSON.stringify(result))
    return result
  }
  const get = async url => {
    const response = await fetch(origin + url, { headers: historyHeaders })
    const result = await response.json()
    if(!response.ok) throw new Error('HTTP '+response.status+' '+JSON.stringify(result))
    return result
  }
  const root = '/api/sessions/' + session
  await post(root + '/drawings', { requestId:'cdp-scene-draw-a', name: '旧版道路',
    geometry: {type:'LineString',coordinates:[[114.02,22.52],[114.03,22.53]]} })
  const v1 = await post(root + '/checkpoints', {runId:'chat-turn-1',messageId:'message-1',label:'V1 道路初稿'})
  await post(root + '/drawings', { requestId:'cdp-scene-draw-b', name: '新版绿化',
    geometry: {type:'LineString',coordinates:[[114.04,22.53],[114.05,22.54]]} })
  const v2 = await post(root + '/checkpoints', {runId:'chat-turn-2',messageId:'message-2',label:'V2 新增绿化'})
  if(!v1.id || !v2.id)throw new Error('Missing checkpoint ids')
  console.log('[history] saved two chat-turn checkpoints')
  await cdp('Page.enable'); await cdp('Runtime.enable')
  await cdp('Emulation.setDeviceMetricsOverride', {width:1280,height:800,deviceScaleFactor:1,mobile:false})
  await cdp('Page.navigate',{url:origin+'/?session='+encodeURIComponent(session)})
  await wait('live Viewer initialized',async()=>evalJs('Boolean(document.querySelector(".cesium-widget canvas") && document.getElementById("boot")?.style.display === "none")'),45000)
  if(process.env.CESIUM_AUTH_TOKEN) {
    await evalJs(`document.querySelector('#auth-token').value=${JSON.stringify(process.env.CESIUM_AUTH_TOKEN)};document.querySelector('#auth button').click();true`)
  }
  await wait('two live layers restored', async()=>evalJs('document.querySelectorAll("#layerList .layer-tree-entry").length === 2'),45000)
  console.log('[history] live Viewer restored V2 with two layers')
  await evalJs('document.querySelector("#historyToggle").click();true')
  await wait('version timeline', async()=>evalJs('document.querySelectorAll("#historyList [data-scene-preview]").length === 2'),12000)
  await evalJs(`document.querySelector('[data-scene-preview=${v1.id}]').click();true`)
  await wait('readonly frame Cesium initialized',async()=>evalJs(`(function(){
    var iframe=document.querySelector('#historyPreviewFrame');
    var doc=iframe && iframe.contentDocument;
    return Boolean(doc && doc.body.classList.contains('history-readonly') &&
      doc.querySelector('.cesium-widget canvas') && doc.getElementById('boot')?.style.display === 'none' &&
      doc.querySelectorAll('#layerList .layer-tree-entry').length === 1);
  })()`),45000)
  const panel = await evalJs('({readonly:document.querySelector("#historyPreviewFrame").contentDocument.body.classList.contains("history-readonly"),liveLayers:document.querySelectorAll("#layerList .layer-tree-entry").length,previewLayers:document.querySelector("#historyPreviewFrame").contentDocument.querySelectorAll("#layerList .layer-tree-entry").length})')
  if(panel.liveLayers !== 2 || panel.previewLayers !== 1) throw new Error('Preview mutated live scene: '+JSON.stringify(panel))
  console.log('[history] readonly historical V1 preview isolated, '+JSON.stringify(panel))
  await evalJs('document.querySelector("#historyPreviewFork").click();true')
  await wait('new branch created',async()=>{
    const versions=await get(root+'/checkpoints'); return versions.checkpoints?.length===3 ? versions:null
  },15000)
  await wait('live Viewer switched to forked V1',async()=>evalJs('document.querySelectorAll("#layerList .layer-tree-entry").length===1'),16000)
  const versions=await get(root+'/checkpoints')
  const olderV2=await get(root+'/checkpoints/'+v2.id+'/restore')
  const current=await get(root+'/scene-current')
  if(versions.checkpoints[2].parentId!==v1.id||olderV2.layers.length!==2||current.layers.length!==1){
    throw new Error('Branch history invalid: '+JSON.stringify({versions,current,olderV2}))
  }
  await wait('preview closes after fork restoration',async()=>evalJs('!document.querySelector("#historyPreviewOverlay").classList.contains("open")'),15000)
  console.log('[history] baseline geometry history and fork passed')
  // Then verify browser command -> durable Cesium entity intent -> explicit
  // Run-finished checkpoint -> historical 3D replay with unchanged entity IDs.
  const invoke = async (action, params) => {
    const response = await fetch(origin + '/api/relay', {
      method: 'POST', headers: historyHeaders,
      body: JSON.stringify({ action, sessionId: session, params }),
    })
    const body = await response.json()
    if (!response.ok || !body.ok || body.result?.success === false) {
      throw new Error('Browser command ' + action + ' failed: ' + JSON.stringify(body))
    }
    return body.result
  }
  await wait('live browser command routing ready', async()=>{
    const status=await get('/api/status');return status.readiness?.[session]==='ready'
  },10000)
  const marker = await invoke('addMarker', { longitude:114.08, latitude:22.54, label:'V4点位' })
  const model = await invoke('addModel', { longitude:114.09, latitude:22.55, height:30,
    url:'https://example.invalid/historical-building.glb', scale:1.5, label:'V4模型' })
  const markerId=marker.data?.entityId,modelId=model.data?.entityId
  if(!markerId||!modelId)throw new Error('Entity creation did not return IDs: '+JSON.stringify({marker,model}))
  console.log('[history] created model entity ID='+modelId)
  const preUpdateProperties=await invoke('getEntityProperties',{entityId:modelId})
  console.log('[history] model properties before update='+JSON.stringify(preUpdateProperties).slice(0,450))
  await wait('persisted Entity intentions',async()=>{
    const state=await get(root+'/scene-current');
    return state.entities?.length===2 ? state : null
  },10000)
  const checkpoint4=await post(root+'/runs/completed',{
    runId:'chat-turn-4',status:'completed',messageId:'message-4',label:'V4 建筑模型和点位',
  })
  if(!checkpoint4.checkpoint?.id)throw new Error('Run completion did not create version')
  await invoke('updateEntity',{entityId:modelId,scale:2.8,show:false})
  await invoke('removeEntity',{entityId:markerId})
  const checkpoint5=await post(root+'/runs/completed',{
    runId:'chat-turn-5',status:'completed',messageId:'message-5',label:'V5 调整模型并移除点位',
  })
  if(!checkpoint5.checkpoint?.id)throw new Error('Second run completion did not create version')
  const v4state=await get(root+'/checkpoints/'+checkpoint4.checkpoint.id+'/restore')
  const v5state=await get(root+'/checkpoints/'+checkpoint5.checkpoint.id+'/restore')
  if(v4state.entities?.length!==2||v5state.entities?.length!==1||v5state.entities[0].updateParams?.scale!==2.8){
    throw new Error('Versioned 3D entity intentions mismatch: '+JSON.stringify({v4state,v5state}))
  }
  await evalJs('document.querySelector("#historyToggle").click();true')
  await wait('history contains model versions',async()=>evalJs('document.querySelectorAll("#historyList [data-scene-preview]").length===5'),9000)
  await evalJs(`document.querySelector('[data-scene-preview=${checkpoint4.checkpoint.id}]').click();true`)
  await wait('historical 3D entity preview',async()=>evalJs(`(function(){
    var doc=document.querySelector('#historyPreviewFrame')?.contentDocument;
    return Boolean(doc && doc.querySelectorAll('#layerList .layer-tree-entry').length===3);
  })()`),40000)
  const counts=await evalJs('({live:document.querySelectorAll("#layerList .layer-tree-entry").length,old:document.querySelector("#historyPreviewFrame").contentDocument.querySelectorAll("#layerList .layer-tree-entry").length})')
  console.log('[history] model and marker in read-only V4; live V5 layer counts '+JSON.stringify(counts))
  await evalJs('document.querySelector("#historyPreviewFork").click();true')
  await wait('V4 forked as live version',async()=>{
    const current=await get(root+'/scene-current');
    return current.entities?.length===2 && current.entities.some(entity=>entity.entityId===markerId) &&
      current.entities.some(entity=>entity.entityId===modelId && entity.updateParams?.show!==false) ? current : null
  },15000)
  await wait('live layer restored for point and 3D model',async()=>evalJs('document.querySelectorAll("#layerList .layer-tree-entry").length===3'),15000)
  const restoredModel=await invoke('getEntityProperties',{entityId:modelId})
  if(restoredModel?.success===false)throw new Error('3D model ID did not survive historical fork')
  const finalVersions=await get(root+'/checkpoints')
  if(finalVersions.checkpoints.length!==6||finalVersions.checkpoints[5].parentId!==checkpoint4.checkpoint.id){
    throw new Error('Entity branch lineage incorrect')
  }
  // A full page reload must rehydrate the same Cesium entity IDs from
  // persisted Runtime intent, not allocate new random objects.
  await cdp('Page.reload',{ignoreCache:true})
  if(process.env.CESIUM_AUTH_TOKEN) {
    await wait('authentication form after page reload',async()=>evalJs('Boolean(document.querySelector("#auth-token"))'),15000)
    await evalJs(`document.querySelector('#auth-token').value=${JSON.stringify(process.env.CESIUM_AUTH_TOKEN)};document.querySelector('#auth button').click();true`)
  }
  await wait('3D model and marker restored on live Viewer reconnect',async()=>evalJs('document.querySelectorAll("#layerList .layer-tree-entry").length===3'),45000)
  const afterReloadModel=await invoke('getEntityProperties',{entityId:modelId})
  const afterReloadMarker=await invoke('getEntityProperties',{entityId:markerId})
  if(afterReloadModel?.data?.entityId!==modelId||afterReloadMarker?.data?.entityId!==markerId) {
    throw new Error('Stable entity IDs changed on full Viewer reload')
  }
  console.log('[history] PASS real Chrome: run completion V4/V5, stable 3D entity IDs, isolated history preview, fork and reload')
} catch(err) {console.error('[history] FAILED: '+(err?.stack||err)); process.exitCode=1}
finally {try{ws?.close()}catch{};chrome.kill('SIGTERM');await sleep(700);try{rmSync(userDir,{recursive:true,force:true})}catch{}}
