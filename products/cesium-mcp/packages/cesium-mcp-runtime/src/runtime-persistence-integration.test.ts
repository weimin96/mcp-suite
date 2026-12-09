import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

const MODERN_VERSION = '2026-07-28'
const SESSION = 'restart-thread-a'
const children: ChildProcessWithoutNullStreams[] = []
const sockets: WebSocket[] = []
const temporaryDirectories: string[] = []

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('Could not allocate test port'))
        return
      }
      const port = address.port
      server.close(error => error ? reject(error) : resolvePort(port))
    })
  })
}

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cesium-runtime-state-'))
  temporaryDirectories.push(directory)
  return directory
}

async function waitForHttp(url: string, process: ChildProcessWithoutNullStreams): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (process.exitCode !== null) {
      throw new Error(`Runtime exited before startup with code ${process.exitCode}`)
    }
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // Retry until the listener is bound.
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  throw new Error(`Runtime did not become ready: ${url}`)
}

async function startRuntime(stateDir: string, wsPort: number, mcpPort: number) {
  const cli = createRequire(import.meta.url).resolve('tsx/cli')
  const child = spawn(process.execPath, [
    cli,
    'packages/cesium-mcp-runtime/src/cli.ts',
    '--transport=http',
    `--port=${mcpPort}`,
  ], {
    cwd: resolve('.'),
    env: {
      ...process.env,
      CESIUM_STATE_DIR: stateDir,
      CESIUM_WS_PORT: String(wsPort),
      MCP_HTTP_PORT: String(mcpPort),
      DEFAULT_SESSION_ID: 'default',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  await waitForHttp(`http://127.0.0.1:${wsPort}/api/status`, child)
  return child
}

async function stopRuntime(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>(resolveExit => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 2_000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveExit()
    })
  })
}

function parseMcpPayload(text: string): Record<string, any> {
  const dataLine = text.split(/\r?\n/).find(line => line.startsWith('data:'))
  return JSON.parse(dataLine ? dataLine.slice(5).trim() : text) as Record<string, any>
}

async function callTool(
  mcpPort: number,
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
): Promise<Record<string, any>> {
  const response = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MODERN_VERSION,
      'Mcp-Method': 'tools/call',
      'Mcp-Name': name,
      'X-Cesium-Session-Id': SESSION,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'runtime-restart-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
  expect(response.status).toBe(200)
  const payload = parseMcpPayload(await response.text())
  const text = payload.result?.content?.find((item: { type?: string }) => item.type === 'text')?.text
  expect(text).toBeTruthy()
  return JSON.parse(text) as Record<string, any>
}

async function connectBrowser(
  wsPort: number,
  onCommand: (message: Record<string, any>, ws: WebSocket) => void,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/?session=${encodeURIComponent(SESSION)}`, ['cesium-mcp'])
  sockets.push(ws)
  ws.on('message', raw => {
    const message = JSON.parse(raw.toString()) as Record<string, any>
    onCommand(message, ws)
  })
  await new Promise<void>((resolveOpen, reject) => {
    ws.once('open', resolveOpen)
    ws.once('error', reject)
  })
  return ws
}

async function sendBrowserEvent(
  ws: WebSocket,
  id: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<{ accepted: boolean; eventId: string; duplicate: boolean }> {
  const response = new Promise<{ accepted: boolean; eventId: string; duplicate: boolean }>((resolveResponse, reject) => {
    const timer = setTimeout(() => reject(new Error(`Event ACK timeout: ${type}`)), 2_000)
    const handler = (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString()) as {
        id?: string
        error?: { message?: string }
        result?: { accepted: boolean; eventId: string; duplicate: boolean }
      }
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', handler)
      if (message.error) reject(new Error(message.error.message ?? 'Event rejected'))
      else resolveResponse(message.result!)
    }
    ws.on('message', handler)
  })
  ws.send(JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'session.event',
    params: { eventId: id, type, payload },
  }))
  return response
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket.readyState <= WebSocket.OPEN) socket.close()
  }
  for (const child of children.splice(0)) await stopRuntime(child)
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('persistent Runtime restart', () => {
  it('restores context, asset bytes, and browser reconstruction state after a real process restart', async () => {
    const stateDir = tempDir()
    const wsPort = await freePort()
    const mcpPort = await freePort()
    const first = await startRuntime(stateDir, wsPort, mcpPort)

    const firstBrowser = await connectBrowser(wsPort, (message, ws) => {
      if (!message.id || !message.method) return
      if (message.method === 'session.loadAssetLayer') {
        ws.send(JSON.stringify({
          id: message.id,
          result: {
            success: true,
            data: {
              id: message.params.layerId,
              name: message.params.name,
              type: 'polygon',
              visible: true,
              color: '#3388ff',
              dataRefId: message.params.assetId,
            },
          },
        }))
        return
      }
      ws.send(JSON.stringify({ id: message.id, result: { success: true } }))
    })

    await sendBrowserEvent(firstBrowser, 'persist-selection', 'selection.changed', {
      selectionId: 'selection-persisted',
      kind: 'bbox',
      bbox: [113.9, 22.4, 114.3, 22.8],
      bufferMeters: 25,
    })
    await sendBrowserEvent(firstBrowser, 'persist-view', 'view.changed', {
      longitude: 114.1,
      latitude: 22.6,
      height: 1800,
      heading: 12,
      pitch: -38,
      roll: 0,
    })

    const exported = await callTool(mcpPort, 'exportMapArtifact', { type: 'selection' }, 10)
    const assetId = exported.assetId as string
    expect(assetId).toMatch(/^asset_/)
    const loaded = await callTool(mcpPort, 'loadAssetLayer', { assetId, name: 'Persisted selection' }, 11)
    expect(loaded.success).toBe(true)
    const layerId = `asset-layer:${assetId}`

    await sendBrowserEvent(firstBrowser, 'persist-style', 'layer.styleChanged', {
      layerId,
      style: { layerStyle: { color: '#ff0000', opacity: 0.4 } },
    })
    await sendBrowserEvent(firstBrowser, 'persist-visibility', 'layer.visibilityChanged', {
      layerId,
      visible: false,
    })

    firstBrowser.close()
    await new Promise<void>(resolveClose => firstBrowser.once('close', () => resolveClose()))
    await stopRuntime(first)

    const second = await startRuntime(stateDir, wsPort, mcpPort)
    const context = await callTool(mcpPort, 'getMapContext', {}, 20)
    expect(context).toMatchObject({
      sessionId: SESSION,
      connected: false,
      selection: {
        id: 'selection-persisted',
        bbox: [113.9, 22.4, 114.3, 22.8],
        bufferMeters: 25,
      },
      lastView: {
        longitude: 114.1,
        latitude: 22.6,
        height: 1800,
        heading: 12,
        pitch: -38,
        roll: 0,
      },
      assets: [expect.objectContaining({ assetId })],
      layers: [expect.objectContaining({
        id: layerId,
        dataRefId: assetId,
        visible: false,
        style: { layerStyle: { color: '#ff0000', opacity: 0.4 } },
      })],
    })

    expect(context).not.toHaveProperty('appliedEventIds')
    const assetResponse = await fetch(
      `http://127.0.0.1:${wsPort}/api/assets/${assetId}/download?session=${encodeURIComponent(SESSION)}`,
      { headers: { 'X-Cesium-Session-Id': SESSION } },
    )
    expect(assetResponse.status).toBe(200)
    expect(await assetResponse.json()).toMatchObject({
      type: 'FeatureCollection',
      features: [{ properties: { selectionId: 'selection-persisted' } }],
    })

    let resumedBrowser: WebSocket | undefined
    const restoreCommand = new Promise<Record<string, any>>((resolveRestore, reject) => {
      const timer = setTimeout(() => reject(new Error('session.restoreState was not sent')), 3_000)
      void connectBrowser(wsPort, (message, ws) => {
        resumedBrowser = ws
        if (message.method !== 'session.restoreState') return
        clearTimeout(timer)
        ws.send(JSON.stringify({
          id: message.id,
          result: { success: true, data: { restored: true } },
        }))
        resolveRestore(message)
      })
    })
    const restore = await restoreCommand
    const duplicate = await sendBrowserEvent(resumedBrowser!, 'persist-selection', 'selection.changed', {
      selectionId: 'changed-by-retry',
      kind: 'bbox',
      bbox: [0, 0, 1, 1],
    })
    expect(duplicate).toMatchObject({ accepted: true, duplicate: true, eventId: 'persist-selection' })
    const unchanged = await callTool(mcpPort, 'getSelection', {}, 21)
    expect(unchanged.revision).toBe(context.revision)
    expect(unchanged.selection).toMatchObject({ id: 'selection-persisted' })
    expect(restore.params).toMatchObject({
      selection: {
        selectionId: 'selection-persisted',
        kind: 'bbox',
        bbox: [113.9, 22.4, 114.3, 22.8],
        bufferMeters: 25,
      },
      lastView: {
        longitude: 114.1,
        latitude: 22.6,
        height: 1800,
      },
      layers: [{
        id: layerId,
        assetId,
        visible: false,
        styleUpdates: { layerStyle: { color: '#ff0000', opacity: 0.4 } },
      }],
    })

    await stopRuntime(second)
  }, 30_000)
})
