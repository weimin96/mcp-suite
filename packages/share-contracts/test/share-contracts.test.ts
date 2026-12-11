import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  ShareContractError,
  defaultShareCapabilities,
  isShareToken,
  readShareCapabilities,
  sharePublicUrl,
  shareTokenHint,
  validateShareCreateRequest,
  validateShareIntrospectionRequest,
  validateShareLinkRecord,
  validateSharePublicBase,
  validateShareUpdateRequest,
  validateWorkDescriptor,
  validateWorkVersionDescriptor,
} from '../src/index.js'

const workId = 'b12704bf-2066-4f82-94c0-3206bf5fccdd'
const spaceId = '4bdb74b0-2864-409b-a18d-3568e3bb73ba'
const now = '2026-12-11T02:00:00.000Z'
const digest = 'a'.repeat(64)
const token = 'A'.repeat(43)

const work = {
  workId,
  product: 'cesium',
  spaceId,
  title: '场景作品',
  headRevision: 3,
  createdAt: now,
  updatedAt: now,
}

const createRequest = {
  product: 'cesium',
  spaceId,
  work: {workId, title: '场景作品', headRevision: 3, createdAt: now, updatedAt: now},
  snapshotRef: 'works/' + workId + '/3.json',
  snapshotDigest: digest,
  title: '公开场景',
  revision: 3,
  capabilities: ['view', 'interact'],
  expiresAt: null,
  publicBase: 'https://viewer.example.test/apps/',
}

const rejection = (field: string) => (error: unknown) =>
  error instanceof ShareContractError && error.field === field

test('capabilities use the product default and reject empty, duplicate or unknown entries', () => {
  assert.deepEqual(readShareCapabilities(undefined, defaultShareCapabilities), ['view', 'interact'])
  assert.deepEqual(readShareCapabilities(['view', 'download']), ['view', 'download'])
  for (const value of [[], ['view', 'view'], ['edit'], 'view', [1]]) {
    assert.throws(() => readShareCapabilities(value), rejection('capabilities'))
  }
})

test('WorkDescriptor is validated strictly and normalizes UUIDs and timestamps', () => {
  const parsed = validateWorkDescriptor({...work, workId: workId.toUpperCase(), spaceId: spaceId.toUpperCase()})
  assert.equal(parsed.workId, workId)
  assert.equal(parsed.spaceId, spaceId)
  for (const bad of [
    {...work, workId: 'not-a-uuid'},
    {...work, product: 'other'},
    {...work, title: 'x'.repeat(121)},
    {...work, title: ' padded'},
    {...work, headRevision: 0},
    {...work, headRevision: 1.5},
    {...work, createdAt: 'yesterday'},
    {...work, extra: true},
  ]) assert.throws(() => validateWorkDescriptor(bad))
  assert.throws(() => validateWorkDescriptor({...work, title: ['x']}), rejection('title'))
})

test('WorkVersionDescriptor pins revision, digest, source and optional parent revision', () => {
  const parsed = validateWorkVersionDescriptor({
    workId, revision: 4, snapshotRef: 'works/' + workId + '/4.json', snapshotDigest: digest.toUpperCase(),
    createdAt: now, source: 'manual', parentRevision: 3,
  })
  assert.equal(parsed.snapshotDigest, digest)
  assert.equal(parsed.parentRevision, 3)
  for (const bad of [
    {workId, revision: 2, snapshotRef: 'x', snapshotDigest: digest, createdAt: now, source: 'robot'},
    {workId, revision: 2, snapshotRef: 'x', snapshotDigest: digest, createdAt: now, source: 'ai', parentRevision: 2},
    {workId, revision: 2, snapshotRef: '../secret', snapshotDigest: digest, createdAt: now, source: 'ai'},
    {workId, revision: 2, snapshotRef: 'x'.repeat(513), snapshotDigest: digest, createdAt: now, source: 'ai'},
    {workId, revision: 2, snapshotRef: 'x', snapshotDigest: 'not-a-digest', createdAt: now, source: 'ai'},
  ]) assert.throws(() => validateWorkVersionDescriptor(bad))
})

test('public base only accepts absolute credential-free HTTP(S) origins or path prefixes', () => {
  assert.equal(validateSharePublicBase('https://example.test/apps/'), 'https://example.test/apps')
  assert.equal(validateSharePublicBase('http://127.0.0.1:9120'), 'http://127.0.0.1:9120')
  for (const bad of [
    'ftp://example.test', 'https://user:pass@example.test', 'https://example.test?x=1',
    'https://example.test#fragment', '/relative', 'https://', 'https://example.test/a b', 42,
  ]) assert.throws(() => validateSharePublicBase(bad), rejection('publicBase'))
})

test('tokens are 256-bit base64url format and hints never expose the token', () => {
  assert.equal(isShareToken(token), true)
  assert.equal(sharePublicUrl('https://example.test/apps', token), 'https://example.test/apps/share#' + token)
  assert.equal(shareTokenHint(token), '••••AAAA')
  assert.equal(shareTokenHint(token).includes(token), false)
  for (const bad of ['short', token + 'A', token.replace('A', '+'), 42]) {
    assert.equal(isShareToken(bad), false)
    assert.throws(() => sharePublicUrl('https://example.test', bad), rejection('token'))
  }
})

test('ShareCreateRequest requires exact fields and applies defaults', () => {
  const parsed = validateShareCreateRequest({...createRequest, publicBase: undefined})
  assert.deepEqual(parsed.capabilities, ['view', 'interact'])
  assert.equal(parsed.expiresAt, null)
  assert.equal(parsed.publicBase, undefined)
  assert.equal(validateShareCreateRequest(createRequest).publicBase, 'https://viewer.example.test/apps')
  // A full WorkDescriptor may be embedded when it agrees with the request-level product/space.
  const fullWork = validateShareCreateRequest({...createRequest, work}).work
  assert.deepEqual(fullWork, createRequest.work)
  assert.throws(() => validateShareCreateRequest({...createRequest, work: {...work, product: 'openlayers'}}))
  assert.throws(() => validateShareCreateRequest({...createRequest, work: {...work, spaceId: workId}}))
  for (const bad of [
    {...createRequest, extra: true},
    {...createRequest, product: 'other'},
    {...createRequest, spaceId: 'x'},
    {...createRequest, work: {...createRequest.work, extra: true}},
    {...createRequest, revision: 0},
    {...createRequest, capabilities: []},
    {...createRequest, expiresAt: 'tomorrow'},
    {...createRequest, publicBase: 'https://user@example.test'},
    {...createRequest, snapshotDigest: 'x'.repeat(63)},
    {...createRequest, snapshotRef: ''},
  ]) assert.throws(() => validateShareCreateRequest(bad))
  // Secrets in submitted values are never echoed in diagnostics.
  try {
    validateShareCreateRequest({...createRequest, title: 'secret\u0000value'})
  } catch (error) {
    assert.equal((error as Error).message.includes('secret'), false)
  }
  const {capabilities: _capabilities, ...withoutCapabilities} = createRequest
  assert.deepEqual(validateShareCreateRequest(withoutCapabilities).capabilities, ['view', 'interact'])
})

test('introspection and admin update requests validate exact shapes', () => {
  assert.deepEqual(validateShareIntrospectionRequest({product: 'cesium', token}), {product: 'cesium', token})
  for (const bad of [
    {product: 'cesium'},
    {product: 'other', token},
    {product: 'cesium', token: 'short'},
    {product: 'cesium', token, extra: true},
  ]) assert.throws(() => validateShareIntrospectionRequest(bad))

  assert.deepEqual(validateShareUpdateRequest({title: '新标题'}), {title: '新标题'})
  assert.deepEqual(validateShareUpdateRequest({capabilities: ['view'], expiresAt: null}),
    {capabilities: ['view'], expiresAt: null})
  for (const bad of [{}, {unknown: 1}, {title: ''}, {capabilities: []}, {expiresAt: 'later'}]) {
    assert.throws(() => validateShareUpdateRequest(bad))
  }
})

test('ShareLinkRecord rejects impossible counters, statuses and timestamps', () => {
  const share = {
    id: '7f10aeb7-7b5c-4f5f-86b4-3c95f04a9b62', workId, product: 'cesium', spaceId,
    title: '公开场景', revision: 3, status: 'active', capabilities: ['view', 'interact'],
    createdAt: now, updatedAt: now, expiresAt: null, lastViewedAt: null, viewCount: 0,
  }
  assert.equal(validateShareLinkRecord(share).viewCount, 0)
  for (const bad of [
    {...share, status: 'deleted'},
    {...share, viewCount: -1},
    {...share, viewCount: 1.5},
    {...share, expiresAt: 'soon'},
    {...share, lastViewedAt: 'soon'},
    {...share, capabilities: []},
  ]) assert.throws(() => validateShareLinkRecord(bad))
})
