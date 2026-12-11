/** Real-browser acceptance for the anonymous Cesium Work share page.
 *
 * Run from `products/cesium-mcp`:
 *   node --import tsx scripts/work-share-browser-smoke.mts
 *
 * The script starts a temporary Runtime, a loopback-only control-plane share fixture,
 * saves one Work through MCP, creates a real share link, then opens the public page in
 * an isolated agent-browser session. It never prints the share token.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const serviceToken = 'work-share-smoke-service'
const adapterToken = 'work-share-smoke-adapter'
const shareToken = 'k'.repeat(43)
const shareId = '11111111-1111-4111-8111-111111111111'
const sessionName = `cesium-work-share-${process.pid}`
const cleanupTasks: Array<() => Promise<unknown>> = []

function sanitize(value: string): string {
  return value.split(shareToken).join('[share-token]')
}

async function main() {
  let shareRecord: Record<string, unknown> | undefined
  let snapshotRef: string | undefined
  let snapshotDigest: string | undefined
  const control = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + adapterToken) { res.writeHead(401).end(); return }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
    if (req.url === '/api/control/v1/shares' && req.method === 'POST') {
      const now = new Date().toISOString()
      const share = {
        id: shareId, workId: body.work.workId, product: 'cesium', spaceId: body.spaceId,
        title: body.title, revision: body.revision, status: 'active', capabilities: body.capabilities,
        createdAt: now, updatedAt: now, expiresAt: null, lastViewedAt: null, viewCount: 0,
      }
      shareRecord = share
      snapshotRef = String(body.snapshotRef)
      snapshotDigest = String(body.snapshotDigest)
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        share, token: shareToken, publicUrl: String(body.publicBase) + '/share#' + shareToken,
      }))
      return
    }
    if (req.url === '/api/control/v1/shares/introspect' && req.method === 'POST') {
      res.writeHead(body.token === shareToken ? 200 : 404, { 'content-type': 'application/json' })
      if (body.token !== shareToken || !shareRecord || !snapshotRef || !snapshotDigest) { res.end(); return }
      res.end(JSON.stringify({ share: shareRecord, snapshotRef, snapshotDigest }))
      return
    }
    res.writeHead(404).end()
  })
  control.listen(0, '127.0.0.1')
  await once(control, 'listening')
  cleanupTasks.push(() => new Promise<void>(resolve => control.close(() => resolve())))
  const controlUrl = 'http://127.0.0.1:' + (control.address() as { port: number }).port

  const stateDirectory = await mkdtemp(join(tmpdir(), 'cesium-work-share-browser-'))
  cleanupTasks.push(() => rm(stateDirectory, { recursive: true, force: true }))
  const { createRuntimeApp } = await import('../packages/cesium-mcp-runtime/src/index.js')
  const app = createRuntimeApp({
    env: {
      CESIUM_STATE_DIR: stateDirectory,
      CESIUM_TOOLSETS: 'all',
      CESIUM_AUTH_TOKEN: serviceToken,
      MCP_CONTROL_URL: controlUrl,
      MCP_CONTROL_ADAPTER_TOKEN: adapterToken,
    },
  })
  const listener = app.createHttpServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  cleanupTasks.push(() => app.stop())
  const origin = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
  const sessionId = 'work-share-browser-session'

  async function tool(name: string, args: Record<string, unknown>) {
    const response = await fetch(origin + '/mcp?toolsets=all', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + serviceToken,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': 'tools/call',
        'Mcp-Name': name,
        'X-Cesium-Session-Id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'work-share-browser-smoke', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      } } }),
    })
    const text = await response.text()
    const data = text.split(/\r?\n/).find(line => line.startsWith('data:'))
    const payload = JSON.parse(data ? data.slice(5) : text) as Record<string, any>
    const result = payload.result
    const raw = result?.content?.[0]?.text
    if (!response.ok || result?.isError) throw new Error(name + ': ' + String(raw ?? JSON.stringify(payload)))
    return JSON.parse(raw) as Record<string, any>
  }

  await tool('addGeoJsonLayer', {
    id: 'smoke-layer', name: '烟测图层',
    data: { type: 'FeatureCollection', features: [
      { type: 'Feature', properties: { name: 'A' }, geometry: { type: 'Point', coordinates: [114.0579, 22.5431] } },
      { type: 'Feature', properties: { name: 'B' }, geometry: { type: 'Point', coordinates: [114.075, 22.553] } },
    ] },
    style: { color: '#ef4444', pointSize: 16 },
  })
  const saved = await tool('work_save', { title: '烟测分享作品', source: 'manual' })
  const response = await fetch(origin + '/api/works/' + saved.work.workId + '/share?session=' + encodeURIComponent(sessionId), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + serviceToken, 'content-type': 'application/json' },
    body: JSON.stringify({ revision: 1 }),
  })
  assert.equal(response.status, 201)
  const created = await response.json() as { publicUrl?: string }
  assert.ok(created.publicUrl)
  cleanupTasks.push(async () => {
    await run('agent-browser', ['--session', sessionName, 'close']).catch(() => undefined)
  })

  const browser = (args: string[]) => run('agent-browser', ['--session', sessionName, ...args], { maxBuffer: 4 * 1024 * 1024 })
  await browser(['open', created.publicUrl])

  const evalScript = `(async () => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (window.__CESIUM_SHARE__ && window.__CESIUM_SHARE__.ready) {
        const s = window.__CESIUM_SHARE__;
        return {
          ready: true, title: document.title, layerCount: s.layers.length,
          dataSources: s.viewer.dataSources.length,
          canvas: !!document.querySelector('.cesium-widget canvas'),
          errorVisible: !document.getElementById('shareError').hidden,
          rotate: s.viewer.scene.screenSpaceCameraController.enableRotate,
          zoom: s.viewer.scene.screenSpaceCameraController.enableZoom,
          translate: s.viewer.scene.screenSpaceCameraController.enableTranslate,
        };
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return { ready: false, boot: document.getElementById('boot')?.textContent?.slice(0, 200) };
  })()`
  const ready = JSON.parse((await browser(['eval', evalScript])).stdout) as Record<string, boolean | number | string>
  assert.equal(ready.ready, true)
  assert.equal(ready.layerCount, 1)
  assert.equal(ready.dataSources, 1)
  assert.equal(ready.canvas, true)
  assert.equal(ready.errorVisible, false)
  assert.equal(ready.rotate, true)
  assert.equal(ready.zoom, true)
  assert.equal(ready.translate, true)

  await browser(['click', '#shareLayerToggle'])
  const toggle = JSON.parse((await browser(['eval', `(() => {
    const input = document.querySelector('.share-layer-row input');
    if (!input) return { found: false };
    if (input.checked) input.click();
    return { found: true, checked: input.checked, show: window.__CESIUM_SHARE__.viewer.dataSources.get(0).show };
  })()`])).stdout) as Record<string, boolean>
  assert.deepEqual(toggle, { found: true, checked: false, show: false })

  const before = JSON.parse((await browser(['eval', `(() => ({ height: window.__CESIUM_SHARE__.viewer.camera.positionCartographic.height }))()`])).stdout) as { height: number }
  await browser(['mouse', 'wheel', '-800'])
  await new Promise(resolve => setTimeout(resolve, 800))
  const after = JSON.parse((await browser(['eval', `(() => ({ height: window.__CESIUM_SHARE__.viewer.camera.positionCartographic.height }))()`])).stdout) as { height: number }
  assert.ok(Math.abs(after.height - before.height) > 1, 'wheel zoom should change camera height')

  const cameraBefore = JSON.parse((await browser(['eval', `(() => { const c = window.__CESIUM_SHARE__.viewer.camera; return { heading: c.heading, pitch: c.pitch, height: c.positionCartographic.height }; })()`])).stdout) as { heading: number; pitch: number; height: number }
  await browser(['mouse', 'move', '640', '320', '--duration', '100'])
  await browser(['mouse', 'down'])
  await browser(['mouse', 'move', '900', '360', '--duration', '600', '--steps', '24'])
  await browser(['mouse', 'up'])
  await new Promise(resolve => setTimeout(resolve, 800))
  const cameraAfter = JSON.parse((await browser(['eval', `(() => { const c = window.__CESIUM_SHARE__.viewer.camera; return { heading: c.heading, pitch: c.pitch, height: c.positionCartographic.height }; })()`])).stdout) as { heading: number; pitch: number; height: number }
  const cameraMoved = Math.abs(cameraAfter.heading - cameraBefore.heading) > 0.001
    || Math.abs(cameraAfter.pitch - cameraBefore.pitch) > 0.001
    || Math.abs(cameraAfter.height - cameraBefore.height) > 1
  assert.ok(cameraMoved, 'mouse drag should pan/rotate/tilt the camera')

  const screenshot = join(tmpdir(), 'cesium-work-share-browser.png')
  await browser(['screenshot', screenshot])

  // The normal Viewer must expose the same saved revision through a visible share action.
  await browser(['open', origin + '/?session=' + encodeURIComponent(sessionId)])
  await browser(['wait', '#auth-token'])
  await browser(['fill', '#auth-token', serviceToken])
  await browser(['find', 'role', 'button', 'click', '--name', '连接 Viewer'])
  await browser(['wait', '#shareToggle'])
  await browser(['click', '#shareToggle'])
  await browser(['wait', '--text', '烟测分享作品 · V1'])
  await browser(['find', 'text', '复制链接', 'click'])
  await new Promise(resolve => setTimeout(resolve, 800))
  const viewerShareStatus = (await browser(['eval', "document.getElementById('shareStatus')?.innerText"])).stdout.trim()
  assert.ok(viewerShareStatus.includes('已复制分享链接'), 'Viewer share action should copy the created public URL')

  console.log(JSON.stringify({
    ok: true,
    pageTitle: ready.title,
    layerCount: ready.layerCount,
    dataSources: ready.dataSources,
    canvas: ready.canvas,
    cameraZoomChanged: Math.abs(after.height - before.height) > 1,
    cameraMoved,
    layerVisibilityToggled: toggle.show === false,
    viewerShareAction: viewerShareStatus,
    screenshot,
  }))
}

try {
  await main()
} catch (error) {
  console.error(sanitize(error instanceof Error ? error.stack ?? error.message : String(error)))
  process.exitCode = 1
} finally {
  for (const task of cleanupTasks.reverse()) {
    try { await task() } catch (error) { console.error(sanitize(error instanceof Error ? error.message : String(error))) }
  }
}
