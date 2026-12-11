import assert from 'node:assert/strict'
import test from 'node:test'

import { ControlError, createShareLink, introspectShareLink } from '../dist/index.js'

const adapterToken = 'adapter-test-token-0123456789abcdef'
const shareId = 'b12704bf-2066-4f82-94c0-3206bf5fccdd'
const workId = '4bdb74b0-2864-409b-a18d-3568e3bb73ba'
const spaceId = '9d4f3c0a-1c2b-4e5d-8f6a-7b8c9d0e1f2a'
const now = '2026-12-11T02:00:00.000Z'
const digest = 'a'.repeat(64)
const token = 'A'.repeat(43)
const config = { url: 'http://control.test', adapterToken }

const share = {
  id: shareId,
  workId,
  product: 'cesium',
  spaceId,
  title: '公开场景',
  revision: 3,
  status: 'active',
  capabilities: ['view', 'interact'],
  createdAt: now,
  updatedAt: now,
  expiresAt: null,
  lastViewedAt: null,
  viewCount: 0,
}
const createInput = {
  product: 'cesium',
  spaceId,
  work: {workId, title: '场景作品', headRevision: 3, createdAt: now, updatedAt: now},
  snapshotRef: 'works/' + workId + '/3.json',
  snapshotDigest: digest,
  title: '公开场景',
  revision: 3,
  capabilities: ['view', 'interact'],
  expiresAt: null,
}
const created = {share, token, publicUrl: 'https://share.example.test/apps/share#' + token}
const kindOf = (status, kind) => (error) =>
  error instanceof ControlError && error.status === status && error.kind === kind

function mockFetch(t, handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const request = {
      url: String(input),
      method: init?.method,
      headers: init?.headers,
      redirect: init?.redirect,
      cache: init?.cache,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    }
    calls.push(request)
    const reply = await handler(request)
    if (reply.raw !== undefined) return new Response(reply.raw, {status: reply.status ?? 200})
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: {'content-type': 'application/json'},
    })
  }
  t.after(() => { globalThis.fetch = original })
  return calls
}

test('createShareLink posts the product request with the adapter bearer and returns the strict created result', async (t) => {
  const calls = mockFetch(t, () => ({status: 201, body: created}))
  const input = structuredClone(createInput)
  assert.deepEqual(await createShareLink(config, 'cesium', input), created)
  assert.deepEqual(input, createInput, 'the caller input is not mutated')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://control.test/api/control/v1/shares')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].headers.authorization, 'Bearer ' + adapterToken)
  assert.equal(calls[0].redirect, 'error')
  assert.equal(calls[0].cache, 'no-store')
  assert.deepEqual(calls[0].body, createInput)
})

test('createShareLink validates the request and fills product defaults before sending', async (t) => {
  const calls = mockFetch(t, () => ({status: 201, body: created}))
  const input = {...createInput}
  delete input.capabilities
  delete input.expiresAt
  await createShareLink(config, 'cesium', input)
  assert.deepEqual(calls[0].body.capabilities, ['view', 'interact'])
  assert.equal(calls[0].body.expiresAt, null)
  assert.equal(calls[0].body.product, 'cesium')
})

test('introspectShareLink posts only product and token and returns the active and revoked shapes', async (t) => {
  let reply = {
    share: {...share, viewCount: 1, lastViewedAt: now},
    snapshotRef: 'works/' + workId + '/3.json',
    snapshotDigest: digest,
  }
  const calls = mockFetch(t, () => ({body: reply}))
  assert.deepEqual(await introspectShareLink(config, 'cesium', token), reply)
  assert.equal(calls[0].url, 'http://control.test/api/control/v1/shares/introspect')
  assert.deepEqual(calls[0].body, {product: 'cesium', token})

  reply = {share: {...share, status: 'revoked'}, snapshotRef: null, snapshotDigest: null}
  assert.deepEqual(await introspectShareLink(config, 'cesium', token), reply)
})

test('share failures map adapter, credential, missing and conflict statuses without echoing secrets', async (t) => {
  let status = 401
  const calls = mockFetch(t, () => ({status, body: {error: 'server said ' + token}}))
  const rejected = async (expected) => {
    await assert.rejects(createShareLink(config, 'cesium', createInput), (error) => {
      assert.ok(expected(error), 'unexpected error ' + (error instanceof Error ? error.message : String(error)))
      assert.equal(error.message.includes(token), false)
      assert.equal(error.message.includes(adapterToken), false)
      return true
    })
  }
  await rejected(kindOf(503, 'runtime-credential'))
  status = 403
  await rejected(kindOf(403, 'user-credential'))
  status = 404
  await rejected(kindOf(404, 'not-configured'))
  status = 400
  await rejected(kindOf(400, 'invalid-request'))
  status = 409
  await rejected(kindOf(400, 'invalid-request'))
  status = 500
  await rejected(kindOf(503, 'unavailable'))
  assert.equal(calls.length, 6)
})

test('introspectShareLink reports a missing link as a definitive 404 and a transport fault as unavailable', async (t) => {
  let mode = 'missing'
  mockFetch(t, () => {
    if (mode === 'network') throw new TypeError('connection refused')
    return {status: 404, body: {error: '分享链接不存在'}}
  })
  await assert.rejects(introspectShareLink(config, 'cesium', token), (error) => {
    assert.ok(kindOf(404, 'not-configured')(error))
    assert.equal(error.message.includes(token), false)
    return true
  })
  mode = 'network'
  await assert.rejects(introspectShareLink(config, 'cesium', token), kindOf(503, 'unavailable'))
})

test('malformed or unauthorized responses are rejected as invalid control replies', async (t) => {
  let reply = {status: 201, body: {...created, token: 'short'}}
  mockFetch(t, () => reply)
  await assert.rejects(createShareLink(config, 'cesium', createInput), kindOf(503, 'unavailable'))

  reply = {status: 201, body: {...created, share: {...share, product: 'openlayers'}}}
  await assert.rejects(createShareLink(config, 'cesium', createInput), kindOf(503, 'unavailable'))

  reply = {status: 201, body: {...created, publicUrl: 'https://share.example.test/apps/share#' + 'B'.repeat(43)}}
  await assert.rejects(createShareLink(config, 'cesium', createInput), kindOf(503, 'unavailable'))

  reply = {status: 200, body: {share: {...share, status: 'revoked'}, snapshotRef: 'works/secret.json', snapshotDigest: digest}}
  await assert.rejects(introspectShareLink(config, 'cesium', token), kindOf(503, 'unavailable'))

  reply = {status: 200, body: {share, snapshotRef: null}}
  await assert.rejects(introspectShareLink(config, 'cesium', token), kindOf(503, 'unavailable'))

  reply = {status: 200, raw: 'not-json'}
  await assert.rejects(introspectShareLink(config, 'cesium', token), kindOf(503, 'unavailable'))
})

test('missing config, invalid products and malformed tokens are rejected before any request', async (t) => {
  let calls = 0
  mockFetch(t, () => { calls++; return {body: created} })
  await assert.rejects(createShareLink(null, 'cesium', createInput), kindOf(503, 'unavailable'))
  await assert.rejects(introspectShareLink(null, 'cesium', token), kindOf(503, 'unavailable'))
  await assert.rejects(createShareLink(config, 'other', createInput), kindOf(400, 'invalid-request'))
  await assert.rejects(introspectShareLink(config, 'cesium', 'not-a-token'), kindOf(400, 'invalid-request'))
  await assert.rejects(createShareLink(config, 'cesium', {...createInput, product: 'openlayers'}),
    kindOf(400, 'invalid-request'))
  assert.equal(calls, 0)
})
