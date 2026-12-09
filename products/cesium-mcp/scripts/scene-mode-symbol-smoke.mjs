/** Real WebGL regression: a GeoJSON marker remains pickable in 3D -> 2D -> 3D. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const origin = process.env.CESIUM_RUNTIME_ORIGIN ?? 'http://127.0.0.1:9100'
const viewerOrigin = process.env.CESIUM_VIEWER_ORIGIN ?? origin
const session = 'scene-symbols-' + process.pid
const port = await new Promise((resolve, reject) => {
  const server = createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    server.close(() => resolve(address.port))
  })
})
const userData = join(tmpdir(), session)
const chrome = spawn(process.env.CESIUM_CHROME_PATH
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--disable-background-networking', '--enable-unsafe-swiftshader',
  '--window-size=1280,800', '--remote-debugging-port=' + port,
  '--user-data-dir=' + userData, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] })
let chromeLogs = ''
chrome.stderr.on('data', data => { chromeLogs = (chromeLogs + data.toString()).slice(-2000) })
let ws
try {
  let tabs
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json')
      if (response.ok) { tabs = await response.json(); break }
    } catch {}
    if (chrome.exitCode !== null) throw Error('Chrome exited: ' + chromeLogs)
    await sleep(150)
  }
  if (!tabs) throw Error('Chrome DevTools not ready: ' + chromeLogs)
  ws = new WebSocket(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let nextId = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const response = JSON.parse(event.data)
    if (!response.id) return
    const job = pending.get(response.id)
    if (!job) return
    pending.delete(response.id)
    response.error ? job.reject(Error(JSON.stringify(response.error))) : job.resolve(response.result)
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const response = await cdp('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    })
    if (response.exceptionDetails) throw Error(JSON.stringify(response.exceptionDetails))
    return response.result?.value
  }
  const until = async (label, check, timeout = 24000) => {
    const deadline = Date.now() + timeout
    let last
    while (Date.now() < deadline) {
      try { last = await check(); if (last) return last } catch (error) { last = String(error) }
      await sleep(250)
    }
    throw Error('Timeout ' + label + ': ' + JSON.stringify(last) + ' ' + chromeLogs)
  }
  const command = async (action, params) => {
    const response = await fetch(origin + '/api/relay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cesium-Session-Id': session },
      body: JSON.stringify({ action, params, sessionId: session }),
    })
    const data = await response.json()
    if (!response.ok || !data.ok || data.result?.success === false) {
      throw Error(action + ' failed: ' + JSON.stringify(data))
    }
    return data.result
  }
  await cdp('Page.enable')
  await cdp('Runtime.enable')
  // The Viewer is private to the production page. Capture the real Bridge
  // instance only in the isolated smoke browser, never in the shipped page.
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: [
    'Object.defineProperty(window,"CesiumMcpBridge",{configurable:true,',
    'get:function(){return window.__bridgeNamespace},',
    'set:function(ns){',
    'var Original=ns.CesiumBridge;',
    'ns.CesiumBridge=class extends Original{constructor(){super(...arguments);window.__testBridge=this}};',
    'window.__bridgeNamespace=ns;}});',
  ].join('') })
  await cdp('Page.navigate', { url: viewerOrigin + '/?session=' + session })
  await until('Viewer', () => evaluate('Boolean(window.__testBridge && document.querySelector(".cesium-widget canvas"))'), 45000)
  await until('connected Runtime session', async () =>
    (await (await fetch(origin + '/api/status')).json()).readiness?.[session] === 'ready')
  const lon = 114.0579
  const lat = 22.5431
  const features = Array.from({ length: 5 }, (_, index) => ({
    type: 'Feature',
    properties: { name: '项目' + (index + 1) },
    geometry: { type: 'Point', coordinates: [lon + (index - 2) * 0.006, lat] },
  }))
  await command('addGeoJsonLayer', {
    id: 'scene-symbol-e2e', name: '2D 符号测试',
    data: { type: 'FeatureCollection', features }, labelField: 'name',
    style: { pointSize: 17, color: '#ee3355' }, autoFlyTo: false,
  })
  await command('flyTo', { longitude: lon, latitude: lat, height: 13000, pitch: -75, duration: 0 })
  const state = () => evaluate([
    '(function(){var b=window.__testBridge,v=b.viewer;',
    'var source=b.layerManager.getCesiumRefs("scene-symbol-e2e")?.dataSource;',
    'if(!source)return null;',
    'var entities=source.entities.values,now=v.clock.currentTime;',
    'var refs=entities.map(function(e){return {',
    'billboard:e.billboard?.heightReference?.getValue(now),',
    'label:e.label?.heightReference?.getValue(now)}});',
    'var picked=entities.filter(function(e){',
    'var xyz=e.position.getValue(now);',
    'var screen=Cesium.SceneTransforms.worldToWindowCoordinates(v.scene,xyz);',
    'if(!screen||!Number.isFinite(screen.x)||!Number.isFinite(screen.y))return false;',
    'return v.scene.drillPick(new Cesium.Cartesian2(screen.x,screen.y),10).some(function(p){',
    'return p.id===e||p.id?.id===e.id;});',
    '}).length;',
    'return {mode:v.scene.mode, count:entities.length, picked:picked, references:refs};',
    '})()',
  ].join(''))
  const before = await until('3D pickable points', async () => {
    const value = await state()
    return value?.mode === 3 && value.picked >= 3 ? value : null
  })
  await evaluate('document.querySelectorAll("[data-scene-mode]")[0].click()')
  const flat = await until('2D pickable points', async () => {
    const value = await state()
    return value?.mode === 2 && value.picked >= 3
      && value.references.every(ref => ref.billboard === 0 && ref.label === 0) ? value : null
  }, 30000)
  await evaluate('document.querySelectorAll("[data-scene-mode]")[1].click()')
  const restored = await until('3D restored points', async () => {
    const value = await state()
    return value?.mode === 3 && value.picked >= 3
      && value.references.every(ref => ref.billboard === 1 && ref.label === 1) ? value : null
  }, 30000)
  console.log(JSON.stringify({ browser: '3D → 2D → 3D', before, flat, restored }, null, 2))
} finally {
  ws?.close()
  chrome.kill('SIGTERM')
  await sleep(200)
  rmSync(userData, { recursive: true, force: true })
}
