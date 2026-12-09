import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { startRuntime, type RuntimeHandle } from './server.js'

function viewerResource(runtime: RuntimeHandle, token: string) {
  return fetch(runtime.origin + '/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://openlayers/map-viewer' } }),
    signal: AbortSignal.timeout(3000),
  })
}

async function viewerUrl(runtime: RuntimeHandle, token: string) {
  const response = await viewerResource(runtime, token)
  expect(response.status).toBe(200)
  const body = await response.text()
  const rpc = JSON.parse(body.match(/^data:\s*([^\n]+)/m)?.[1] ?? body)
  return new URL(rpc.result.contents[0].text.match(/src="([^"]+)"/)[1])
}

it('keeps two Runtime instances isolated across MCP, Viewer resources, and WebSocket admission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openlayers-instances-'))
  const runtimes: RuntimeHandle[] = []
  let viewer: WebSocket | undefined
  try {
    await writeFile(join(dir, 'index.html'), 'Viewer fixture')
    const boot = async (sessionId: string, token: string) => {
      const runtime = await startRuntime({ port: 0, env: {
        NODE_ENV: 'production', OPENLAYERS_VIEWER_DIST: dir,
        OPENLAYERS_DEFAULT_SESSION: sessionId, OPENLAYERS_AUTH_TOKEN: token,
      } })
      runtimes.push(runtime)
      return runtime
    }
    const a = await boot('alpha', 'alpha-test-token')
    const b = await boot('beta', 'beta-test-token')
    const denial = await viewerResource(b, 'alpha-test-token')
    expect(denial.status).toBe(401)
    await denial.body?.cancel()
    const [pageA, pageB] = await Promise.all([viewerUrl(a, 'alpha-test-token'), viewerUrl(b, 'beta-test-token')])
    expect(pageA.origin).toBe(a.origin)
    expect(pageB.origin).toBe(b.origin)
    expect(pageA.searchParams.get('sessionId')).toBe('alpha')
    expect(pageB.searchParams.get('sessionId')).toBe('beta')
    expect(await (await fetch(pageB)).text()).toBe('Viewer fixture')

    const ticket = new URLSearchParams(pageB.hash.slice(1)).get('ticket')
    expect(ticket).toBeTruthy()
    const endpoint = b.origin.replace('http:', 'ws:') + '/viewer?sessionId=beta'
    const wrongOrigin = new WebSocket(endpoint, ['openlayers-mcp', `ticket.${ticket}`], { origin: a.origin })
    await expect(once(wrongOrigin, 'open')).rejects.toThrow('401')
    viewer = new WebSocket(endpoint, ['openlayers-mcp', `ticket.${ticket}`], { origin: b.origin })
    await once(viewer, 'open')
    viewer.send(JSON.stringify({ type: 'ready', sessionId: 'beta', engine: 'openlayers', protocolVersion: 1 }))
    await expect.poll(() => b.broker.isConnected('beta')).toBe(true)
    expect(a.broker.isConnected('beta')).toBe(false)
    await Promise.all([a.close(), a.close()])
    expect((await viewerUrl(b, 'beta-test-token')).origin).toBe(b.origin)
    expect(b.broker.isConnected('beta')).toBe(true)
  } finally {
    viewer?.terminate()
    await Promise.all(runtimes.map(runtime => runtime.close()))
    await rm(dir, { recursive: true, force: true })
  }
})
