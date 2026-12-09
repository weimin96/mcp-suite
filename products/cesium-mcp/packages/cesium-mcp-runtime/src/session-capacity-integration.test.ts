import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

const children: ChildProcessWithoutNullStreams[] = []
const sockets: WebSocket[] = []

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

async function waitForRuntime(port: number, child: ChildProcessWithoutNullStreams): Promise<void> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Runtime exited with code ${child.exitCode}`)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/status`)
      if (response.ok) return
    } catch {
      // Listener is not ready yet.
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  throw new Error('Runtime did not become ready')
}

function openViewer(port: number, sessionId: string): Promise<WebSocket> {
  return new Promise((resolveSocket, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?session=${sessionId}`, ['cesium-mcp'], {
      origin: `http://127.0.0.1:${port}`,
    })
    sockets.push(ws)
    ws.once('open', () => resolveSocket(ws))
    ws.once('error', reject)
  })
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate()
    }
  }
  for (const child of children.splice(0)) {
    if (child.exitCode !== null) continue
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
})

describe('Runtime map-session capacity', () => {
  it('rejects a second distinct Viewer session at handshake without crashing', async () => {
    const wsPort = await freePort()
    const mcpPort = await freePort()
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
        CESIUM_WS_PORT: String(wsPort),
        MCP_HTTP_PORT: String(mcpPort),
        CESIUM_MAX_MAP_SESSIONS: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(child)
    await waitForRuntime(wsPort, child)

    await openViewer(wsPort, 'thread-a')

    const rejectedStatus = await new Promise<number>((resolveStatus, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/?session=thread-b`, ['cesium-mcp'], {
        origin: `http://127.0.0.1:${wsPort}`,
      })
      sockets.push(ws)
      ws.once('open', () => reject(new Error('Second map session was unexpectedly accepted')))
      ws.once('unexpected-response', (_request, response) => {
        response.resume()
        resolveStatus(response.statusCode ?? 0)
      })
      ws.on('error', () => {})
    })

    expect(rejectedStatus).toBe(503)
    expect(child.exitCode).toBeNull()
    expect((await fetch(`http://127.0.0.1:${wsPort}/api/status`)).status).toBe(200)
  })
})
