import { execFileSync } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mapToolWrites } from '@openlayers-mcp/contracts'
import { startRuntime, type RuntimeHandle } from './server.js'

const sessionId = 'receipt-map'
const operationId = 'client:marker.1'
const marker = { longitude: 2, latitude: 3 }
const args = { ...marker, operationId, expectedMapRevision: 0 }
const data = { layerId: 'generated-marker' }
const snapshot = {
  version: 1, view: { center: [0, 0], zoom: 8, rotation: 0 },
  layers: [{ id: data.layerId, type: 'marker', name: 'Marker', visible: true, style: {}, data: {
    type: 'FeatureCollection', features: [{ type: 'Feature', id: 'point', properties: {}, geometry: { type: 'Point', coordinates: [2, 3] } }],
  } }],
}
const receipt = { status: 'committed', action: 'add_marker', operationId, expectedMapRevision: 0, revision: 1, result: data }

describe('Viewer mutation receipts through stateless MCP HTTP', () => {
  let dir: string, statePath: string, runtime: RuntimeHandle
  const sockets: WebSocket[] = []
  let requestId = 0
  const start = (durable = true) => startRuntime({ port: 0, ...(durable ? { statePath } : {}),
    env: { OPENLAYERS_HOST: '127.0.0.1', OPENLAYERS_COMMAND_TIMEOUT_MS: '2000' } })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openlayers-mutation-receipts-'))
    statePath = join(dir, 'sessions.sqlite')
    runtime = await start()
  })
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate()
    await runtime?.close()
    await rm(dir, { recursive: true, force: true })
  })

  async function rpc(method: string, params: object, sid = sessionId, signal = AbortSignal.timeout(5000)) {
    const response = await fetch(runtime.origin + '/mcp?sessionId=' + encodeURIComponent(sid), {
      method: 'POST', signal, headers: {
        accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method, params }),
    })
    const text = await response.text()
    expect(response.status, text).toBe(200)
    return JSON.parse(text.match(/^data:\s*([^\n]+)/m)?.[1] ?? text)
  }
  async function call(name: string, arguments_: object, sid = sessionId) {
    const response = await rpc('tools/call', { name, arguments: arguments_ }, sid)
    expect(response.error).toBeUndefined()
    return response.result
  }
  async function connect(mutationResult?: true, sid = sessionId) {
    const socket = new WebSocket(runtime.origin.replace('http:', 'ws:') + '/viewer?sessionId=' + encodeURIComponent(sid), {
      headers: { origin: 'http://127.0.0.1:5180' },
    })
    sockets.push(socket)
    const messages = on(socket, 'message')
    await once(socket, 'open')
    const next = async () => JSON.parse((await messages.next()).value![0].toString())
    const send = (packet: object) => socket.send(JSON.stringify(packet))
    send({ type: 'ready', sessionId: sid, engine: 'openlayers', protocolVersion: 1, persistence: true, mutationResult })
    const hydrated = await next()
    if (hydrated.durable) send({ type: 'session_hydrated', revision: hydrated.revision })
    await expect.poll(() => runtime.broker.isConnected(sid)).toBe(true)
    return { next, send, socket }
  }

  it('commits once across an aborted HTTP response, overlapping retries and a fresh Runtime', async () => {
    const viewer = await connect(true)
    const controller = new AbortController()
    const lost = expect(rpc('tools/call', { name: 'add_marker', arguments: args }, sessionId, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    const command = await viewer.next()
    expect(command).toEqual({ type: 'command', id: expect.stringMatching(/^mcp-/), action: 'add_marker', params: marker, commitResult: true })
    expect(command.id).not.toContain(operationId)
    const activeRetry = runtime.broker.send(sessionId, 'add_marker', { latitude: 3, longitude: 2 }, args)
    await expect(runtime.broker.send(sessionId, 'add_marker', { ...marker, latitude: 4 }, args)).rejects.toThrow(/pending for a different mutation/)
    expect((await call('get_mutation_receipt', { operationId })).structuredContent).toEqual({ status: 'unknown', operationId })
    controller.abort()
    await lost
    viewer.send({ type: 'session_commit', id: command.id, baseRevision: 0, snapshot, commandResult: { data } })
    expect(await viewer.next()).toMatchObject({ type: 'session_commit_result', success: true, revision: 1 })
    await expect(activeRetry).resolves.toEqual(receipt)
    expect((await call('add_marker', args)).structuredContent).toEqual(receipt)
    expect((await call('set_view', args)).content[0].text).toMatch(/already used for a different mutation/)
    expect((await call('add_marker', { ...args, expectedMapRevision: 1 })).isError).toBe(true)
    expect((await call('get_mutation_receipt', { operationId }, 'elsewhere')).structuredContent).toEqual({ status: 'unknown', operationId })
    const other = await connect(true, 'elsewhere')
    const otherResult = call('add_marker', args, 'elsewhere')
    const otherCommand = await other.next()
    const otherSnapshot = { ...snapshot, layers: [{ ...snapshot.layers[0], id: 'other' }] }
    other.send({ type: 'session_commit', id: otherCommand.id, baseRevision: 0, snapshot: otherSnapshot, commandResult: { data: { layerId: 'other' } } })
    expect(await other.next()).toMatchObject({ type: 'session_commit_result', success: true, revision: 1 })
    expect((await otherResult).structuredContent.result).toEqual({ layerId: 'other' })

    for (const socket of sockets.splice(0)) socket.terminate()
    await runtime.close()
    const storeModule = new URL('./session-store.ts', import.meta.url).href
    const fromNewProcess = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { SessionStore } from ${JSON.stringify(storeModule)}
      const store = new SessionStore(process.argv[1])
      console.log(JSON.stringify(store.mutationReceipt(process.argv[2], process.argv[3])))
      store.close()
    `, statePath, sessionId, operationId], { encoding: 'utf8' })
    expect(JSON.parse(fromNewProcess)).toEqual(receipt)
    runtime = await start()
    expect((await call('get_mutation_receipt', { operationId })).structuredContent).toEqual(receipt)
    expect((await call('add_marker', args)).structuredContent).toEqual(receipt)
    expect((await call('get_runtime_status', {})).structuredContent).toMatchObject({ connected: false, revision: 1 })
    expect((await call('list_layers', {})).structuredContent.result).toEqual([expect.objectContaining({ id: data.layerId, featureCount: 1 })])
  })

  it('keeps old Viewer results and feature revision inputs compatible and skips keyed dispatch on old Viewers', async () => {
    const { tools } = (await rpc('tools/list', {})).result
    for (const [name, writes] of Object.entries(mapToolWrites)) {
      const input = tools.find((tool: {name: string}) => tool.name === name)?.inputSchema.properties
      if (writes && name !== 'save_analysis_layer') expect(input).toHaveProperty('operationId')
      else expect(input).not.toHaveProperty('operationId')
    }
    const geometry = tools.find((tool: {name: string}) => tool.name === 'replace_feature_geometry').inputSchema.properties
    expect(geometry.expectedRevision.type).toBe('string')
    expect(geometry.expectedMapRevision.type).toBe('integer')
    const oldViewer = await connect()
    expect((await call('add_marker', { ...marker, operationId })).content[0].text).toMatch(/together/)
    expect((await call('add_marker', args)).content[0].text).toMatch(/Viewer that supports mutation receipts/)
    const unkeyed = call('add_marker', marker)
    const command = await oldViewer.next()
    oldViewer.send({ type: 'session_commit', id: command.id, baseRevision: 0, snapshot })
    expect(await oldViewer.next()).toMatchObject({ type: 'session_commit_result', success: true, revision: 1 })
    oldViewer.send({ type: 'result', id: command.id, result: { success: true, data } })
    expect((await unkeyed).structuredContent).toEqual(data)
    expect((await call('get_mutation_receipt', { operationId })).structuredContent).toEqual({ status: 'unknown', operationId })
  })

  it('refuses a commit without the atomic result and leaves the original request retryable', async () => {
    const viewer = await connect(true)
    const rejected = call('add_marker', args)
    const command = await viewer.next()
    viewer.send({ type: 'session_commit', id: command.id, baseRevision: 0, snapshot })
    expect(await viewer.next()).toMatchObject({ type: 'session_commit_result', success: false, revision: 0 })
    expect((await rejected).content[0].text).toMatch(/include its result with the commit/)
    expect(await viewer.next()).toMatchObject({ type: 'session_sync', revision: 0, snapshot: null })
    expect((await call('get_mutation_receipt', { operationId })).structuredContent).toEqual({ status: 'unknown', operationId })
    viewer.send({ type: 'session_hydrated', revision: 0 })
    await expect.poll(() => runtime.broker.isConnected(sessionId)).toBe(true)
    const retry = call('add_marker', args)
    const retryCommand = await viewer.next()
    viewer.send({ type: 'session_commit', id: retryCommand.id, baseRevision: 0, snapshot, commandResult: { data } })
    expect(await viewer.next()).toMatchObject({ type: 'session_commit_result', success: true, revision: 1 })
    expect((await retry).structuredContent).toEqual(receipt)
  })

  it('does not advertise receipts in transient mode or change legacy writes', async () => {
    await runtime.close()
    runtime = await start(false)
    const { tools } = (await rpc('tools/list', {})).result
    expect(tools.find((tool: {name: string}) => tool.name === 'get_mutation_receipt')).toBeUndefined()
    expect(tools.find((tool: {name: string}) => tool.name === 'add_marker').inputSchema.properties).not.toHaveProperty('operationId')
    const viewer = await connect()
    const unkeyed = call('add_marker', marker)
    const command = await viewer.next()
    expect(command).not.toHaveProperty('commitResult')
    viewer.send({ type: 'result', id: command.id, result: { success: true, data } })
    expect((await unkeyed).structuredContent).toEqual(data)
  })
})
