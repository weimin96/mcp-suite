import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

import { createRuntimeApp } from './runtime-app.js'
import { VIEWER_CONNECTION_SCRIPT } from './viewer-script-connection.js'

const defaultView = { longitude: 113, latitude: 22, height: 3000, heading: 0, pitch: -90, roll: 0 }
const cameraResult = { success: true, message: 'Camera view set' }
const appliedWithoutSave = { success: false, cameraApplied: true, viewSaveStatus: 'unconfirmed' }

function evaluateConnection(origin: string, session: string, Socket: typeof WebSocket | typeof TestSocket) {
  const window = { __CESIUM_MCP_RUNTIME_ORIGIN__: origin, parent: undefined as unknown }
  window.parent = window
  const getView = vi.fn<() => typeof defaultView | null>(() => defaultView)
  const addInputListener = vi.fn()
  const addMoveEndListener = vi.fn()
  const reconnect = { addEventListener: vi.fn() }
  const context = {
    WebSocket: Socket,
    URL,
    URLSearchParams,
    window,
    location: new URL(origin),
    SESSION: session,
    viewer: {
      scene: { canvas: { addEventListener: addInputListener } },
      camera: { moveEnd: { addEventListener: addMoveEndListener } },
    },
    $: (id: string) => id === 'reconnect' ? reconnect : null,
    setStatus: vi.fn(),
    startDefaultCatalog: vi.fn(),
    resetCatalogRequest: vi.fn(),
    handleCatalogReply: vi.fn(),
    actionLabel: (action: string) => action,
    isLayerMutationCommand: () => false,
    rememberLayerCommandStyle: vi.fn(),
    log: vi.fn(),
    bridge: {
      execute: vi.fn(async ({ params }: { action: string; params: Partial<typeof defaultView> }) => {
        getView.mockReturnValue({ ...defaultView, ...params })
        return cameraResult
      }),
      getView,
    },
    restoreMapSessionState: vi.fn(async () => {
      context.suppressViewSync = false
      return { success: true }
    }),
    ws: null as TestSocket | WebSocket | null,
    browserEventCounter: 0,
    browserEventRequestCounter: 0,
    pendingEventAcks: {},
    EVENT_ACK_TIMEOUT_MS: 5000,
    reconnectTimer: null,
    recentCloses: [],
    FLAP_WINDOW_MS: 30000,
    FLAP_LIMIT: 4,
    connText: null,
    pillText: null,
    connChip: null,
    suppressViewSync: true,
    restoreGeneration: 0,
    userCameraInteractionPending: false,
    viewSyncAttached: false,
    setTimeout,
    clearTimeout,
  }
  runInNewContext(VIEWER_CONNECTION_SCRIPT, context)
  return Object.assign(context as typeof context & { connect(): void; ensureViewSyncAttached(): void }, {
    addInputListener,
    addMoveEndListener,
    reconnect,
  })
}

class TestSocket {
  readyState = 1
  readonly sent: { id: string; method?: string; params?: { eventId: string }; result?: unknown }[] = []
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void

  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) })
  }

  send(message: string) {
    this.sent.push(JSON.parse(message))
  }

  close() {
    this.readyState = 3
  }
}

const drainMessages = () => new Promise<void>(resolve => setImmediate(resolve))

function connectedFixture() {
  const viewer = evaluateConnection('http://127.0.0.1', 'fixture', TestSocket)
  viewer.connect()
  viewer.suppressViewSync = false
  return { viewer, socket: viewer.ws as TestSocket }
}

function receiveSetView(socket: TestSocket, id: string) {
  socket.receive({ id, method: 'setView', params: { longitude: 114, latitude: 22 } })
  return drainMessages()
}

describe('embedded Viewer camera save confirmation', () => {
  it('waits for a matching view event ACK and reports timeout or invalid acknowledgment', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { socket, viewer } = connectedFixture()
      await receiveSetView(socket, 'timeout')
      expect(socket.sent).toEqual([expect.objectContaining({ method: 'session.event' })])
      await vi.advanceTimersByTimeAsync(viewer.EVENT_ACK_TIMEOUT_MS)
      expect(socket.sent.at(-1)).toEqual({
        id: 'timeout', result: { ...appliedWithoutSave, error: expect.stringContaining('确认超时') },
      })

      await receiveSetView(socket, 'invalid')
      socket.receive({ id: socket.sent.at(-1)?.id, result: { accepted: true, eventId: 'another-event' } })
      await drainMessages()
      expect(socket.sent.at(-1)).toEqual({
        id: 'invalid', result: { ...appliedWithoutSave, error: expect.stringContaining('有效确认') },
      })
      expect(viewer.pendingEventAcks).toEqual({})
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not send a view while restoring or report save confirmation without a view', async () => {
    const { socket, viewer } = connectedFixture()
    viewer.suppressViewSync = true
    await receiveSetView(socket, 'restoring')
    viewer.suppressViewSync = false
    viewer.bridge.getView.mockReturnValueOnce(null)
    await receiveSetView(socket, 'no-view')
    expect(socket.sent).toEqual([
      { id: 'restoring', result: { ...appliedWithoutSave, error: expect.stringContaining('正在恢复') } },
      { id: 'no-view', result: { ...appliedWithoutSave, error: expect.stringContaining('无法读取当前视角') } },
    ])
  })

  it('never publishes a stale command view over the replacement socket', async () => {
    const { socket, viewer } = connectedFixture()
    let finishCommand!: () => void
    viewer.bridge.execute.mockImplementationOnce(() => new Promise(resolve => {
      finishCommand = () => resolve(cameraResult)
    }))
    await receiveSetView(socket, 'in-flight')
    viewer.reconnect.addEventListener.mock.calls[0]![1]()
    const replacement = viewer.ws as TestSocket
    expect(viewer.suppressViewSync).toBe(true)
    viewer.suppressViewSync = false
    finishCommand()
    socket.receive({ id: 'stale', method: 'setView' })
    socket.onclose?.({ code: 1000 })
    await drainMessages()
    expect(viewer.bridge.execute).toHaveBeenCalledTimes(1)
    expect(viewer.ws).toBe(replacement)
    expect(replacement.sent).toEqual([])
    expect(socket.sent).toEqual([])
    expect(viewer.log).toHaveBeenCalledWith('error', expect.stringContaining('视角保存未确认'))
  })

  it('rejects a pending ACK on reconnect and accepts confirmation only on the new socket', async () => {
    const { socket, viewer } = connectedFixture()
    await receiveSetView(socket, 'before-reconnect')
    const oldEvent = socket.sent[0]!
    viewer.reconnect.addEventListener.mock.calls[0]![1]()
    socket.receive({ id: oldEvent.id, result: { accepted: true, eventId: oldEvent.params?.eventId } })
    await drainMessages()
    expect(viewer.pendingEventAcks).toEqual({})
    expect(viewer.log).toHaveBeenCalledWith('error', expect.stringContaining('确认前 WebSocket 已断开'))
    const replacement = viewer.ws as TestSocket
    viewer.suppressViewSync = false
    await receiveSetView(replacement, 'after-reconnect')
    const newEvent = replacement.sent[0]!
    socket.receive({ id: newEvent.id, result: { accepted: true, eventId: newEvent.params?.eventId } })
    await drainMessages()
    expect(replacement.sent).toEqual([newEvent])
    replacement.receive({ id: newEvent.id, result: { accepted: true, eventId: newEvent.params?.eventId } })
    await drainMessages()
    expect(replacement.sent).toEqual([newEvent, { id: 'after-reconnect', result: cameraResult }])
  })

  it('logs local camera sync failure without rejecting the moveEnd listener', async () => {
    const { socket, viewer } = connectedFixture()
    viewer.ensureViewSyncAttached()
    const moveEnd = viewer.addMoveEndListener.mock.calls[0]![0]
    await moveEnd()
    expect(socket.sent).toEqual([])
    viewer.addInputListener.mock.calls.find(([name]) => name === 'wheel')![1]()
    const sync = moveEnd()
    const event = socket.sent[0]!
    socket.receive({ id: event.id, error: { message: 'offline save' } })
    await expect(sync).resolves.toBeUndefined()
    expect(viewer.log).toHaveBeenCalledWith('error', '视角同步失败：offline save')
  })

  it('reports applied camera and unconfirmed save through MCP if the real file write fails', async () => {
    const session = 'camera-save-fixture'
    const directory = await mkdtemp(join(tmpdir(), 'cesium-camera-ack-'))
    const app = createRuntimeApp({ env: { CESIUM_STATE_DIR: directory, CESIUM_TOOLSETS: 'view' } })
    const snapshot = join(directory, 'sessions', createHash('sha256').update(session).digest('hex') + '.json')
    let socket: WebSocket | undefined
    let blocked = false
    try {
      await mkdir(snapshot)
      blocked = true
      const listener = app.createHttpServer().listen(0, '127.0.0.1')
      await once(listener, 'listening')
      const origin = 'http://127.0.0.1:' + (listener.address() as { port: number }).port
      const viewer = evaluateConnection(origin, session, WebSocket)
      viewer.connect()
      socket = viewer.ws as WebSocket
      await once(socket, 'open')

      const setView = async (longitude: number) => {
        const response = await fetch(`${origin}/mcp?session=${session}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'setView', arguments: { longitude, latitude: defaultView.latitude } },
          }),
        })
        expect(response.status).toBe(200)
        const text = await response.text()
        const reply = JSON.parse(text.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? text)
        expect(reply.error).toBeUndefined()
        return reply.result
      }

      const failed = await setView(114)
      expect(viewer.bridge.getView()).toMatchObject({ longitude: 114 })
      expect(failed).toMatchObject({
        isError: true,
        structuredContent: {
          success: false, cameraApplied: true, viewSaveStatus: 'unconfirmed',
          error: expect.stringContaining('Scene persistence could not be confirmed'),
        },
      })
      expect(JSON.parse(failed.content[0].text)).toEqual(failed.structuredContent)

      await rm(snapshot, { recursive: true })
      blocked = false
      const success = await setView(115)
      expect(success.isError).not.toBe(true)
      expect(success.structuredContent).toEqual({ success: true, message: 'Camera view set' })
      expect(JSON.parse(await readFile(snapshot, 'utf8')).lastView).toMatchObject({ longitude: 115 })
    } finally {
      socket?.terminate()
      if (blocked) await rm(snapshot, { recursive: true, force: true })
      await app.stop()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
