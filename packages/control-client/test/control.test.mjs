import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { authorizeControlKey, ControlError, createRuntimeHeartbeat, introspectControlKey } from '../dist/index.js'

const keyId = 'b12704bf-2066-4f82-94c0-3206bf5fccdd'
const spaceId = '4bdb74b0-2864-409b-a18d-3568e3bb73ba'
const adapterToken = 'test-only-runtime-adapter'
const counters = { mcpSessions: 2, viewerConnected: null, viewerReady: null, inFlightRequests: 19 }
const matches = (status) => (error) => error instanceof ControlError && error.status === status
const kindOf = (status, kind) => (error) =>
  error instanceof ControlError && error.status === status && error.kind === kind

async function api(t, handle) {
  const server = createServer(async (request, response) => {
    try {
      let raw = ''
      for await (const part of request) raw += part
      const result = await handle(request.url, request.headers.authorization, JSON.parse(raw))
      response.statusCode = result.status ?? 200
      response.end(JSON.stringify(result.body))
    } catch {
      response.statusCode = 500
      response.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  return { url: 'http://127.0.0.1:' + server.address().port, adapterToken }
}

test('Modra accepts imported keys and receives a distinct generation ID; maps reject legacy Modra keys', async (t) => {
  let attempts = 0
  const config = await api(t, (path, bearer, body) => {
    attempts++
    assert.equal(path, '/api/control/v1/authorize')
    assert.equal(bearer, 'Bearer ' + adapterToken)
    assert.deepEqual(body, { product: 'modra', apiKey: 'modra_sk_imported' })
    return { body: { spaceId: spaceId.toUpperCase(), keyId: keyId.toUpperCase() } }
  })
  assert.deepEqual(await authorizeControlKey(config, 'modra', 'modra_sk_imported'), {spaceId, keyId})
  await assert.rejects(authorizeControlKey(config, 'cesium', 'modra_sk_imported'), matches(401))
  assert.equal(attempts, 1)
})

test('a rejected user Key, a rejected Runtime identity and an unavailable authority stay distinguishable', async (t) => {
  let status = 200
  let body = { spaceId, keyId }
  const config = await api(t, (path, bearer, input) => {
    assert.equal(path, '/api/control/v1/authorize')
    assert.equal(bearer, 'Bearer ' + adapterToken)
    assert.deepEqual(input, { product: 'modra', apiKey: 'modra_sk_imported' })
    return { status, body }
  })
  assert.deepEqual(await authorizeControlKey(config, 'modra', 'modra_sk_imported'), { spaceId, keyId })
  status = 403
  await assert.rejects(authorizeControlKey(config, 'modra', 'modra_sk_imported'), kindOf(403, 'user-credential'))
  status = 401
  await assert.rejects(authorizeControlKey(config, 'modra', 'modra_sk_imported'), kindOf(503, 'runtime-credential'))
  status = 503
  await assert.rejects(authorizeControlKey(config, 'modra', 'modra_sk_imported'), kindOf(503, 'unavailable'))
  status = 200
  body = {}
  await assert.rejects(authorizeControlKey(config, 'modra', 'modra_sk_imported'), kindOf(503, 'unavailable'))
  await assert.rejects(authorizeControlKey(config, 'modra', 'cesium_sk_imported'), kindOf(401, 'user-credential'))
  await assert.rejects(authorizeControlKey(null, 'modra', 'modra_sk_imported'), kindOf(503, 'unavailable'))
})

test('introspection reports revocation, a rejected Runtime identity and an unavailable authority separately', async (t) => {
  let status = 200
  let body = { active: true }
  const config = await api(t, (path, bearer, input) => {
    assert.equal(path, '/api/control/v1/introspect')
    assert.equal(bearer, 'Bearer ' + adapterToken)
    assert.deepEqual(input, { product: 'openlayers', keyId, spaceId })
    return { status, body }
  })
  assert.equal(await introspectControlKey(config, 'openlayers', keyId, spaceId), true)
  status = 403
  assert.equal(await introspectControlKey(config, 'openlayers', keyId, spaceId), false,
    'a rejected user Key is a definitive revocation, not an error')
  status = 401
  await assert.rejects(introspectControlKey(config, 'openlayers', keyId, spaceId), kindOf(503, 'runtime-credential'))
  status = 500
  await assert.rejects(introspectControlKey(config, 'openlayers', keyId, spaceId), kindOf(503, 'unavailable'))
  status = 404
  await assert.rejects(introspectControlKey(config, 'openlayers', keyId, spaceId), kindOf(503, 'unavailable'))
  status = 200
  body = {}
  await assert.rejects(introspectControlKey(config, 'openlayers', keyId, spaceId), kindOf(503, 'unavailable'))
})

test('a refused connection is an authority outage, never a credential verdict', async () => {
  const server = createServer(() => {})
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const config = { url: 'http://127.0.0.1:' + server.address().port, adapterToken }
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await assert.rejects(introspectControlKey(config, 'openlayers', keyId, spaceId), kindOf(503, 'unavailable'))
  await assert.rejects(authorizeControlKey(config, 'modra', 'modra_sk_imported'), kindOf(503, 'unavailable'))
})

test('heartbeat reports only known counters, uses a stable instance ID and retries without overlapping', async (t) => {
  const reports = []
  const errors = []
  let pending = 0
  let maxPending = 0
  const config = await api(t, async (path, bearer, body) => {
    assert.equal(path, '/api/control/v1/heartbeat')
    assert.equal(bearer, 'Bearer ' + adapterToken)
    const { instanceId, ...counts } = body
    assert.match(instanceId, /^[a-f0-9-]{36}$/)
    assert.deepEqual(counts, {product: 'modra', ...counters})
    reports.push(instanceId)
    maxPending = Math.max(maxPending, ++pending)
    await sleep(40)
    pending--
    if (reports.length === 1) return {status:503, body:{}}
    return {body:{ok:true}}
  })
  const stop = createRuntimeHeartbeat(config, 'modra', () => ({...counters, rawPayload:'must not be sent'}), { intervalMs:20, onError:error => errors.push(error) })
  t.after(stop)
  for (let i=0; i<50 && reports.length<3; i++) await sleep(20)
  stop()
  await sleep(100)
  assert.equal(reports.length, 3)
  assert.equal(new Set(reports).size, 1)
  assert.equal(maxPending, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].status, 503)
})
