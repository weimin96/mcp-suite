/* Local real-Chromium smoke test. Run after npm run build:
 * node --import tsx scripts/control-browser-smoke.mts
 * No production services, host accounts, browser profiles, CDN, or basemap required.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// Sanitize runtime initialization before dynamic import (ignore developer Redis, state, tokens).
const executable = process.env.CESIUM_CHROME_PATH || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome')
for (const key of Object.keys(process.env)) {
  if (/^(CESIUM_|REDIS_|MCP_|DEFAULT_SESSION_ID$)/.test(key)) delete process.env[key]
}
const { createRuntimeApp } = await import('../packages/cesium-mcp-runtime/src/index.js')
const servers: Server[] = []
async function listen(server: Server) {
  servers.push(server)
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  return 'http://127.0.0.1:' + (server.address() as {port:number}).port
}
const service = 'fixture-service-key', adapter = 'fixture-adapter-key', key = 'mcpctl_smoke'
const profile = await mkdtemp(join(tmpdir(), 'cesium-shared-viewer-'))
let chrome: ReturnType<typeof spawn> | undefined
let catalogOrigin = ''
const tileRequests = new Set<string>()
// Transparent 1x1 PNG, distributed entirely over loopback to the real Cesium engine.
const tile = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WrkAAAAASUVORK5CYII=', 'base64')
let reads = 0
try {
  const control = await listen(createServer(async (req,res) => {
    if (req.method === 'GET' && req.url === '/api/control/v1/default-layers/cesium') {
      if (req.headers.authorization !== 'Bearer ' + adapter) {res.writeHead(403).end();return}
      reads++
      const nodes = ['xyz','tms'].map(kind => ({
        kind:'layer', id:kind, name:kind, visible:true, opacity:0.6,
        source:{kind:'xyz',maxZoom:3,url:catalogOrigin+'/test-tiles/'+kind+'/{z}/{x}/'+(kind==='xyz' ? '{y}' : '{-y}')+'.png'},
      }))
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({revision:1,
        tree:{schemaVersion:1,product:'cesium',nodes:[{kind:'group',id:'base',name:'Imagery',children:nodes}]}}));return
    }
    if (req.method !== 'POST' || req.url !== '/api/control/v1/authorize') {res.writeHead(404).end();return}
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body
    try {body = JSON.parse(Buffer.concat(chunks).toString())} catch {res.writeHead(400).end();return}
    if (req.method !== 'POST' || req.url !== '/api/control/v1/authorize' ||
        req.headers.authorization !== 'Bearer ' + adapter || body.apiKey !== key || body.product !== 'cesium') {
      res.writeHead(403).end(); return
    }
    res.end(JSON.stringify({spaceId:'aaaaaaaa-1234-4123-b123-0123456789ab'}))
  }))
  let runtime = ''
  const version = '2026-07-28'
  async function rpc(token:string, name:string, args:Record<string,unknown> = {}, sessionId = 'same-thread') {
    const resource = name === 'ui://cesium/viewer', method = resource ? 'resources/read' : 'tools/call'
    const r = await fetch(runtime + '/mcp?toolsets=deerflow,entity,layer', {method:'POST',headers:{
      authorization:'Bearer ' + token, 'content-type':'application/json', accept:'application/json, text/event-stream',
      'X-Cesium-Session-Id':sessionId, 'MCP-Protocol-Version':version,'Mcp-Method':method,'Mcp-Name':name,
    }, body:JSON.stringify({id:1,jsonrpc:'2.0',method,params:{
      ...(resource ? {uri:name} : {name,arguments:args}),_meta:{
        'io.modelcontextprotocol/protocolVersion':version,
        'io.modelcontextprotocol/clientInfo':{name:'browser-smoke',version:'1'},
        'io.modelcontextprotocol/clientCapabilities':{},
      },
    }})})
    const text = await r.text()
    const data = text.split(/\r?\n/).find(x => x.startsWith('data:'))
    const reply = JSON.parse(data ? data.slice(5) : text)
    assert.equal(r.status,200)
    assert.ok(!reply.error && !reply.result?.isError, `MCP failed: ${name}: ${String(reply.error?.message ?? reply.result?.content?.[0]?.text ?? '').slice(0, 400)}`)
    return reply.result
  }
  const staticRoot = resolve(dirname(createRequire(import.meta.url).resolve('cesium/package.json')), 'Build/Cesium')
  const pages = new Map<string,string>()
  const simplifiedPreviews = new Set<string>()
  // Substitute only presentation asset locations. The real runtime owns all WS, tools and state.
  const preview = await listen(createServer(async (req,res) => {
    try {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/host' || url.pathname === '/table-host') {
        const table = url.pathname === '/table-host'
        res.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><style>${table
          ? 'html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}' : 'iframe{width:47vw;height:85vh}'}</style>
<script>addEventListener('message',e=>{if(e.origin===location.origin&&e.data?.method==='ui/initialize')e.source.postMessage({jsonrpc:'2.0',id:e.data.id,result:{}},e.origin)})</script>
${table ? '<iframe src="/app/table"></iframe>' : '<iframe src="/app/legacy"></iframe><iframe src="/app/central"></iframe>'}`)
      } else if (pages.has(url.pathname)) {
        res.writeHead(200,{'content-type':'text/html'}).end(pages.get(url.pathname))
      } else if (url.pathname === '/') {
        const html = await (await fetch(runtime + '/' + url.search)).text()
        res.writeHead(200,{'content-type':'text/html'}).end(html
          .replaceAll('https://cesium.com/downloads/cesiumjs/releases/1.145/Build/Cesium/', '/cesium-dist/')
          .replace('</head>', '<script>window.__CESIUM_MCP_RUNTIME_ORIGIN__='+JSON.stringify(runtime)+'</script></head>'))
      } else if (url.pathname.startsWith('/test-tiles/')) {
        assert.ok(!req.headers.authorization, 'No MCP/service credentials on tile requests')
        tileRequests.add(url.pathname)
        res.writeHead(200,{'content-type':'image/png','access-control-allow-origin':'*'}).end(tile)
      } else if (/^\/api\/assets\/[^/]+\/data\.geojson$/.test(url.pathname)) {
        const headers = new Headers()
        if (req.headers.authorization) headers.set('authorization', req.headers.authorization)
        const response = await fetch(runtime + url.pathname + url.search, { headers })
        const simplified = response.headers.get('X-Cesium-Preview-Simplified')
        if (response.ok && simplified === 'true') simplifiedPreviews.add(url.pathname)
        res.writeHead(response.status, {
          'content-type': response.headers.get('content-type') ?? 'application/json',
          'X-Cesium-Preview-Simplified': simplified ?? 'false',
        }).end(Buffer.from(await response.arrayBuffer()))
      } else if (url.pathname === '/bridge.js') {
        const r = await fetch(runtime + '/bridge.js')
        res.writeHead(r.status,{'content-type':'application/javascript'}).end(await r.text())
      } else if (url.pathname.startsWith('/cesium-dist/')) {
        const file = resolve(staticRoot, '.'+decodeURIComponent(url.pathname.slice('/cesium-dist'.length)))
        if (!file.startsWith(staticRoot + sep)) {res.writeHead(403).end();return}
        const mime = file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.json') ? 'application/json' : 'application/octet-stream'
        res.writeHead(200,{'content-type':mime}).end(await readFile(file))
      } else res.writeHead(404).end()
    } catch {if (!res.headersSent) res.writeHead(404);res.end()}
  }))
  catalogOrigin = preview
  const app = createRuntimeApp({ env: {
    CESIUM_AUTH_TOKEN:service, MCP_CONTROL_URL:control, MCP_CONTROL_ADAPTER_TOKEN:adapter,
    CESIUM_MCP_PUBLIC_ORIGIN:preview,
  } })
  runtime = await listen(app.createHttpServer({}, true))
  async function openViewers() {
    for (const [name, token] of [['legacy',service],['central',key]]) {
      const html = (await rpc(token!, 'ui://cesium/viewer')).contents[0].text as string
      assert.ok(!html.includes(token!), 'resource contains operator/API key')
      pages.set('/app/' + name, html)
    }
    chrome = spawn(executable, [
      '--headless=new','--no-first-run','--no-default-browser-check','--disable-extensions','--disable-background-networking',
      '--enable-unsafe-swiftshader','--use-angle=swiftshader','--window-size=1400,900',
      '--remote-debugging-port=0','--use-mock-keychain',
      '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=localhost;127.0.0.1',
      '--user-data-dir=' + profile,preview + '/host',
    ],{stdio:'ignore'})
    chrome.on('error', () => {})
    let ready = false, counts
    for (let i=0;i<200;i++) {
      if (!chrome.pid || chrome.exitCode !== null) throw new Error('Chromium failed to start')
      counts = await (await fetch(runtime+'/api/control/v1/status',{headers:{authorization:'Bearer '+adapter}})).json()
      if(counts.viewerConnected === 2 && counts.viewerReady === 2) {ready=true;break}
      await sleep(200)
    }
    assert.ok(ready,'Both real Viewers must be ready: '+JSON.stringify(counts))
  }
  async function closeViewers() {
    if (!chrome?.pid || chrome.exitCode !== null) return
    const exit = once(chrome, 'exit')
    chrome.kill('SIGTERM')
    await exit
    chrome = undefined
  }
  async function camera(token:string) {
    const result = await rpc(token,'getView')
    const parsed = JSON.parse(result.content[0].text)
    const view = parsed.data || parsed
    assert.ok(Number.isFinite(view.longitude) && Number.isFinite(view.latitude) && view.height > 0)
    return view
  }
  async function tool(token:string, name:string, args:Record<string,unknown>, sessionId?:string) {
    const response = await rpc(token, name, args, sessionId)
    const value = JSON.parse(response.content[0].text)
    assert.notEqual(value.success, false, name + ': ' + value.error)
    return value.data ?? value
  }
  if (process.argv.includes('--attribute-table')) {
    const sessionId = 't4-attribute-table'
    const call = (name: string, args: Record<string, unknown> = {}) => tool(key, name, args, sessionId)
    const exec = promisify(execFile)
    const {stdout: browserId} = await exec('agent-browser', ['session', 'id', '--scope', 'worktree', '--prefix', 't4-attribute'])
    const browser = async (...args: string[]) => {
      const {stdout} = await exec('agent-browser', ['--session', browserId.trim() + '-' + process.pid,
        '--allowed-domains', '127.0.0.1', '--args', '--use-mock-keychain,--enable-unsafe-swiftshader,--use-angle=swiftshader', ...args],
      {timeout: 35_000})
      return stdout.trim()
    }
    const features = [
      {type:'Feature',id:0,properties:{name:'Numeric <img src=x onerror=alert(1)>','<field>':{nested:[1,null,true]},
        ...Object.fromEntries(Array.from({length:14}, (_,i) => [`field-${i}`, i]))},geometry:{type:'Point',coordinates:[113.8,22.8,75]}},
      {type:'Feature',properties:null,geometry:{type:'Point',coordinates:[112.5,22.5]}},
      {type:'Feature',id:'line',properties:{name:'Dense original'},geometry:{type:'LineString',coordinates:Array.from({length:100_001}, (_,i) => [114 + i / 1_000_000, 23])}},
      ...Array.from({length:23}, (_,i) => ({type:'Feature',id:`filler-${i}`,properties:{name:`Filler ${i}`},geometry:{type:'Point',coordinates:[111.5+i/100,21]}})),
      {type:'Feature',id:'0',properties:{name:'Multipart'},geometry:{type:'MultiPoint',coordinates:[[114,22.9],[114.15,22.9]]}},
    ]
    const collection = {type:'FeatureCollection',features}
    const layerId = 'attribute-table-fixture'
    const layerName = 'T-4 <fixture> & $&'
    async function waitForAttributeLayer() {
      await browser('wait', '--fn', `Boolean(document.querySelector('[data-act="attributes"][data-id="${layerId}"]'))`)
    }
    async function openBrowser() {
      pages.set('/app/table', (await rpc(key, 'ui://cesium/viewer', {}, sessionId)).contents[0].text)
      await browser('open', `${preview}/table-host`)
      await browser('wait', '--fn', `Boolean(document.querySelector('iframe')?.contentDocument?.querySelector('#viewer')?.src)`)
      // Open the Viewer minted by the MCP App as the top document, keeping its ticket and session.
      // This gives native pointer input and downloads the same viewport origin as the canvas.
      const [viewerUrl] = JSON.parse(await browser('eval', `[document.querySelector('iframe').contentDocument.querySelector('#viewer').src]`))
      await browser('open', viewerUrl)
      await waitForAttributeLayer()
    }
    async function openTable() {
      await browser('click', '#layerToggle')
      await browser('click', `[data-act="attributes"][data-id="${layerId}"]`)
      await browser('wait', '#attributeTable:not([hidden])')
    }
    try {
      const loaded = await call('addGeoJsonLayer', {id:layerId,name:layerName,data:collection,autoFlyTo:false})
      assert.equal(loaded.id, layerId)
      await openBrowser()
      await browser('set', 'viewport', '1440', '900')
      assert.ok(simplifiedPreviews.has(`/api/assets/${loaded.dataRefId}/data.geojson`), 'Runtime must serve a simplified preview')
      await openTable()
      assert.equal(await browser('get', 'text', '#attributeTableTitle'), '属性表 · ' + layerName)
      assert.equal(await browser('get', 'count', '#attributeTableRows tr'), '25')
      assert.equal(await browser('get', 'count', '#attributeTableHead th'), '16')
      await browser('select', '#attributeTableFields', '12')
      assert.match(await browser('get', 'text', '#attributeTableHead'), /field-13/)
      await browser('select', '#attributeTableFields', '0')
      assert.equal(await browser('get', 'count', '#attributeTableRows img, #attributeTableHead field'), '0')
      assert.match(await browser('get', 'text', '#attributeTableRows [data-feature-index="0"]'), /<img src=x onerror=alert\(1\)>/)
      await browser('fill', '#attributeTableFilter', 'does not exist')
      assert.equal(await browser('get', 'text', '#attributeTablePage'), '没有匹配的要素')
      await browser('fill', '#attributeTableFilter', '')
      await browser('click', '#attributeTableNext')
      assert.equal(await browser('get', 'text', '#attributeTablePage'), '26–27 / 27')
      await browser('click', '#attributeTablePrev')
      await browser('focus', '[data-feature-index="0"] button')
      await browser('press', 'Enter')
      let centered = false
      for (let i = 0; i < 30; i++) {
        const view = await call('getView')
        if (Math.abs(view.longitude - 113.8) < .002 && Math.abs(view.latitude - 22.8) < .002) { centered = true; break }
        await sleep(100)
      }
      assert.ok(centered, 'Keyboard locate must move the real camera to the numeric ID feature')
      for (const index of [0, 1, 2]) await browser('check', `[data-feature-index="${index}"] input`)
      await browser('fill', '#attributeTableFilter', 'Numeric')
      // Center the second member of the multipart feature. Pick through the real Cesium canvas.
      await call('flyTo', {longitude:114.15,latitude:22.9,height:1600,pitch:-90,duration:0})
      const [x,y] = JSON.parse(await browser('eval', `(() => { const r = document.querySelector('#c canvas').getBoundingClientRect(); return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2-6)] })()`))
      await browser('mouse', 'move', String(x), String(y))
      await browser('mouse', 'down', 'left')
      await browser('mouse', 'up', 'left')
      await browser('wait', '[data-feature-index="26"][data-current] input:checked')
      assert.equal(await browser('get', 'value', '#attributeTableFilter'), '')
      assert.equal(await browser('get', 'text', '#attributeTablePage'), '26–27 / 27')
      for (const width of [680, 390]) {
        await browser('set', 'viewport', String(width), '800')
        assert.equal(await browser('eval', `(() => {
          const panel = document.querySelector('#attributeTable').getBoundingClientRect();
          const map = document.querySelector('#c canvas').getBoundingClientRect();
          const action = document.querySelector('#attributeTableExport').getBoundingClientRect();
          return panel.right <= innerWidth && map.height > 400 && Math.abs(map.bottom - panel.top) < 2 && action.right <= panel.right;
        })()`), 'true')
      }
      const download = join(profile, 'attribute-selection.geojson')
      await browser('download', '#attributeTableExport', download)
      assert.deepEqual(JSON.parse(await readFile(download, 'utf8')), {
        type:'FeatureCollection', features:[features[0], features[1], features[2], features[26]],
      })
      await browser('focus', '#attributeTableFilter')
      await browser('press', 'Escape')
      await browser('wait', '--fn', `document.querySelector('#attributeTable').hidden && document.activeElement.id === 'layerToggle'`)
      await openTable()
      assert.equal(await browser('get', 'text', '#attributeTableCount'), '已选 0')
      await browser('check', '[data-feature-index="0"] input')
      const replacement = await call('addGeoJsonLayer', {id:layerId,name:'Replacement',data:{type:'FeatureCollection',features:[features[0]]},autoFlyTo:false})
      assert.equal(replacement.id, layerId)
      assert.notEqual(replacement.dataRefId, loaded.dataRefId)
      await browser('wait', '--fn', `document.querySelector('#attributeTable').hidden`)
      await openTable()
      assert.equal(await browser('get', 'text', '#attributeTableTitle'), '属性表 · Replacement')
      assert.equal(await browser('get', 'count', '#attributeTableRows tr'), '1')
      assert.equal(await browser('get', 'text', '#attributeTableCount'), '已选 0')
      await call('removeLayer', {id:layerId})
      await browser('wait', '--fn', `document.querySelector('#attributeTable').hidden`)
      console.log('PASS: real Cesium GeoJSON table restored staged data, filtered/paged, located by keyboard and revealed a multipart map pick, downloaded exact typed IDs/attributes/original geometry, resized and cleared stale state on replacement/removal.')
    } finally { await browser('close') }
  } else {
  await openViewers()
  const before = await camera(service)
  await rpc(key,'flyTo',{longitude:114, latitude:23, height:12000, pitch:-90, duration:0})
  const after = await camera(key), legacy = await camera(service)
  console.log('camera check', JSON.stringify({before:[before.longitude,before.latitude],after:[after.longitude,after.latitude],legacy:[legacy.longitude,legacy.latitude]}))
  assert.ok(Math.abs(after.longitude - 114) < 0.001 && Math.abs(after.latitude - 23) < 0.001)
  assert.ok(Math.abs(legacy.longitude - before.longitude) < 0.001 && Math.abs(legacy.latitude - before.latitude) < 0.001)
  // A northern close-up (23 N) must fetch a real inverted row in TMS, not just resolve {y}.
  function hasMirroredTile() {
    for (const path of tileRequests) {
      const m = /^\/test-tiles\/xyz\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(path)
      if (!m) continue
      const [,z,x,y] = m
      if (Number(z)>=2 && Number(y)<2**(Number(z)-1) &&
          tileRequests.has('/test-tiles/tms/'+z+'/'+x+'/'+(2**Number(z)-1-Number(y))+'.png')) return true
    }
    return false
  }
  for (let i=0;i<100 && !hasMirroredTile();i++) await sleep(150)
  assert.ok(reads > 0 && hasMirroredTile(), 'no matching actual XYZ/TMS tile hits: ' + JSON.stringify([...tileRequests].slice(0,35)))
  const catalogList = await tool(key,'listLayers',{})
  assert.ok(!JSON.stringify(catalogList).includes('Imagery'), 'defaults must not be session layers')
  console.log('PASS: real Cesium requested local XYZ and reverse-row TMS tiles without operator credentials.')
  const shapes: Array<{ entityId: string; style: Record<string, number> }> = []
  const coordinates = [[10,1,20],[11,2,30],[12,1,40]]
  async function assertShape(entityId: string, style: Record<string,number>) {
    const props = await tool(key,'getEntityProperties',{ entityId })
    assert.equal(props.entityId,entityId)
    const graphic = props.graphicProperties
    for (const [prop,value] of Object.entries(style)) assert.equal(graphic[prop],value)
    assert.equal(graphic.positions.length,coordinates.length)
    coordinates.forEach((vertex,index) => vertex.forEach((axis,dim) =>
      assert.ok(Math.abs(graphic.positions[index][dim] - axis) < 1e-5, 'edited vertex mismatch')))
  }
  for (const [create, original, style] of [
    ['addPolyline', [[2,3],[3,4]], { width: 7 }],
    ['addPolygon', [[1,1],[2,2],[2,1]], { extrudedHeight: 300 }],
  ] as const) {
    const {entityId} = await tool(key,create,{ coordinates: original, ...style })
    assert.equal(typeof entityId, 'string')
    await tool(key,'updateEntity',{ entityId, coordinates })
    shapes.push({ entityId, style })
    await assertShape(entityId,style)
    await assert.rejects(tool(service,'updateEntity',{entityId,coordinates}), /failed|not found/i)
  }
  const {entityId: marker} = await tool(key,'addMarker',{ longitude: 18, latitude: 20, label: 'origin' })
  await tool(key,'updateEntity',{entityId: marker, position:{longitude:20, latitude:30, height:100}, label:'moved'})
  // Reissue bootstrap tickets and create fresh Viewer instances. No local page
  // can retain a Cesium EntityCollection after the Chromium process exits.
  await closeViewers()
  const entityIds = [marker, ...shapes.map(s => s.entityId)]
  // No active WebSocket: this export must use only persisted, session-owned intents.
  const exported = await tool(key, 'exportMapArtifact', {type:'entities', entityIds})
  assert.deepEqual(exported.metadata.geometryTypes, ['LineString','Point','Polygon'])
  assert.equal(exported.metadata.featureCount,3)
  await assert.rejects(tool(service,'exportMapArtifact',{type:'entities',entityIds}), /failed|not found/i)
  // Use the ticket issued to the synthetic owner, just like the Viewer download button.
  const ownerPage = (await rpc(key, 'ui://cesium/viewer')).contents[0].text
  const ownerTicket = JSON.parse(ownerPage.match(/var PARENT_TOKEN = ("[^"]+")/)[1])
  const download = await fetch(runtime+exported.downloadUrl, {headers:{authorization:'Bearer '+ownerTicket}})
  assert.equal(download.status,200)
  assert.match(download.headers.get('content-type') || '', /application\/geo\+json/)
  assert.match(download.headers.get('content-disposition') || '', /attachment/)
  const fc = await download.json()
  assert.equal(fc.type,'FeatureCollection')
  assert.deepEqual(fc.features.map((f:{id:string})=>f.id),entityIds)
  assert.deepEqual(fc.features.map((f:{geometry:{coordinates:unknown}})=>f.geometry.coordinates),[
    [20,30,100], coordinates, [[coordinates[0],coordinates[2],coordinates[1],coordinates[0]]],
  ])
  assert.equal(fc.features[0].properties.label,'moved')
  const ownerSession = new URL(exported.downloadUrl, runtime).searchParams.get('session')!
  const endpoint = new URL('/api/sessions/'+encodeURIComponent(ownerSession)+'/exports',runtime)
  endpoint.searchParams.set('session',ownerSession)
  async function exportHttp(input: object) {
    return fetch(endpoint, {method:'POST',headers:{authorization:'Bearer '+ownerTicket,'content-type':'application/json'},body:JSON.stringify(input)})
  }
  assert.equal((await exportHttp({type:'entities',entityIds:[marker, 'unknown-entity']})).status,404)
  assert.equal((await exportHttp({type:'entities',entityIds:[marker, marker]})).status,400)
  assert.equal((await exportHttp({type:'entities',format:'png',entityIds:[marker]})).status,400)
  assert.equal((await exportHttp({type:'entities',entityIds:[marker]})).status,201)
  const wrongSession = new URL(exported.downloadUrl,runtime)
  wrongSession.searchParams.set('session','same-thread')
  assert.equal((await fetch(wrongSession, {headers:{authorization:'Bearer '+service}})).status,404)
  console.log('PASS: no-Viewer MCP GeoJSON export and authenticated artifact download round-tripped three edited shapes; other session denied.')
  await openViewers()
  for (const {entityId, style} of shapes) await assertShape(entityId,style)
  console.log('PASS: MCP tools reshaped a line and polygon in real Chromium; vertices, styles, stable IDs, tenant isolation and full Viewer reopen checked.')
  console.log('PASS: legacy + managed MCP App mounted in isolated Chromium; 2 ready; real getView/flyTo; legacy camera unchanged.')
  }
} finally {
  if (chrome?.pid && chrome.exitCode === null) {const exit = once(chrome,'exit');chrome.kill('SIGTERM');await exit}
  for (const server of servers.reverse()) await new Promise<void>(ok=>server.close(()=>ok()))
  await rm(profile,{recursive:true,force:true})
}
