/** Cross-product Work/Share boundary contracts.
 *
 * Immutable Work versions and their snapshots stay product-owned. The control plane only keeps
 * Work metadata references and share-link authorization records; it never receives snapshot
 * content. Products import this package directly, so it must stay free of product and
 * control-plane source dependencies.
 */

export const shareProducts = ['modra', 'cesium', 'openlayers'] as const
export type ShareProduct = (typeof shareProducts)[number]

export const shareCapabilities = ['view', 'interact', 'download', 'embed'] as const
export type ShareCapability = (typeof shareCapabilities)[number]
/** A share is usable out of the box: the recipient can open it and interact locally. */
export const defaultShareCapabilities: readonly ShareCapability[] = ['view', 'interact']

export const shareStatuses = ['active', 'revoked', 'expired'] as const
export type ShareStatus = (typeof shareStatuses)[number]

export type WorkDescriptor = {
  workId: string
  product: ShareProduct
  spaceId: string
  title: string
  headRevision: number
  createdAt: string
  updatedAt: string
}

export type WorkVersionDescriptor = {
  workId: string
  revision: number
  snapshotRef: string
  /** Lowercase SHA-256 of the immutable product-owned snapshot. */
  snapshotDigest: string
  createdAt: string
  source: 'ai' | 'manual'
  parentRevision?: number
}

export type ShareLinkRecord = {
  id: string
  workId: string
  product: ShareProduct
  spaceId: string
  title: string
  revision: number
  status: ShareStatus
  capabilities: ShareCapability[]
  createdAt: string
  updatedAt: string
  expiresAt: string | null
  lastViewedAt: string | null
  viewCount: number
}

export type ShareCreatedResult = {
  share: ShareLinkRecord
  /** Plaintext token. Returned exactly once by create/rotate; never stored or listed. */
  token: string
  /** Full public URL including `#<token>`. */
  publicUrl: string
}

/** An introspection result always carries the authorization state. Snapshot identification is
 * present only while the share is active; revoked and expired links never reveal content. */
export type ShareIntrospectionResult = {
  share: ShareLinkRecord
  snapshotRef: string | null
  snapshotDigest: string | null
}

/** Product-supplied Work metadata reference. The request carries product and space; an embedded
 * full WorkDescriptor may repeat them only when the values agree. */
export type ShareWorkInput = Pick<WorkDescriptor, 'workId' | 'title' | 'headRevision' | 'createdAt' | 'updatedAt'> &
  Partial<Pick<WorkDescriptor, 'product' | 'spaceId'>>

export type ShareCreateRequest = {
  product: ShareProduct
  spaceId: string
  work: ShareWorkInput
  snapshotRef: string
  snapshotDigest: string
  title: string
  revision: number
  capabilities: ShareCapability[]
  expiresAt: string | null
  publicBase?: string
}

export type ShareIntrospectionRequest = {product: ShareProduct; token: string}

/** Admin-editable fields. At least one field is required. */
export type ShareUpdateRequest = {
  title?: string
  capabilities?: ShareCapability[]
  expiresAt?: string | null
}

export const MAX_SHARE_TITLE_LENGTH = 120
export const MAX_SNAPSHOT_REF_LENGTH = 512
export const MAX_SHARE_PUBLIC_BASE_LENGTH = 2048
export const SHARE_TOKEN_LENGTH = 43

/** Boundary errors never echo submitted values; they identify the offending field only. */
export class ShareContractError extends Error {
  readonly field: string
  constructor(field: string) {
    super('Invalid share contract: ' + field)
    this.name = 'ShareContractError'
    this.field = field
  }
}

function invalid(field: string): never {
  throw new ShareContractError(field)
}

export const isShareProduct = (value: unknown): value is ShareProduct =>
  shareProducts.some(product => product === value)

export const isShareCapability = (value: unknown): value is ShareCapability =>
  shareCapabilities.some(capability => capability === value)

export const isShareStatus = (value: unknown): value is ShareStatus =>
  shareStatuses.some(status => status === value)

const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i
export const isShareUuid = (value: unknown): value is string =>
  typeof value === 'string' && uuidPattern.test(value)

/** 256-bit random base64url token, format-only validation. Generation belongs to the control plane. */
export const isShareToken = (value: unknown): value is string =>
  typeof value === 'string' && new RegExp('^[A-Za-z0-9_-]{' + SHARE_TOKEN_LENGTH + '}$').test(value)

/** Safe display hint: the last four token characters only. */
export function shareTokenHint(value: unknown): string {
  if (!isShareToken(value)) return invalid('token')
  return '••••' + value.slice(-4)
}

const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/
export function isShareIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !isoPattern.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

function timestamp(value: unknown, field: string): string {
  if (!isShareIsoTimestamp(value)) return invalid(field)
  return new Date(value).toISOString()
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== null && Object.getPrototypeOf(value) !== Object.prototype)) invalid('object')
  return value as Record<string, unknown>
}

const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

function exactFields(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  if (!required.every(key => hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) invalid('fields')
}

const badText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
function text(value: unknown, max: number, field: string): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || value.trim() !== value || badText.test(value))
    return invalid(field)
  return value
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return invalid(field)
  return value
}

function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return invalid(field)
  return value
}

const snapshotRefPattern = /^[A-Za-z0-9][A-Za-z0-9._~:/@+=%,-]{0,511}$/
function snapshotRef(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_SNAPSHOT_REF_LENGTH || !snapshotRefPattern.test(value) ||
      /(?:^|\/)\.\.(?:\/|$)/.test(value)) invalid('snapshotRef')
  return value
}

function snapshotDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) invalid('snapshotDigest')
  return value.toLowerCase()
}

export function validateShareCapabilities(value: unknown): ShareCapability[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > shareCapabilities.length) invalid('capabilities')
  const seen = new Set<ShareCapability>()
  for (const item of value) {
    if (!isShareCapability(item) || seen.has(item)) invalid('capabilities')
    seen.add(item)
  }
  return [...seen]
}

/** Undefined keeps the product default; explicit arrays are validated strictly. */
export function readShareCapabilities(value: unknown, fallback?: readonly ShareCapability[]): ShareCapability[] {
  if (value === undefined && fallback) return [...fallback]
  return validateShareCapabilities(value)
}

/** Absolute HTTP(S) public origin or path prefix without credentials, query or fragment. */
export function validateSharePublicBase(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_SHARE_PUBLIC_BASE_LENGTH ||
      /[\u0000-\u001f\u007f-\u009f\s]/u.test(value)) invalid('publicBase')
  let url: URL
  try { url = new URL(value) } catch { return invalid('publicBase') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password ||
      url.search || url.hash) invalid('publicBase')
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + (path === '/' || path === '' ? '' : path)
}

/** The canonical public route before the `#<token>` fragment is appended. */
export function shareRouteUrl(publicBase: string): string {
  return validateSharePublicBase(publicBase) + '/share'
}

export function sharePublicUrl(publicBase: string, token: unknown): string {
  if (!isShareToken(token)) return invalid('token')
  return shareRouteUrl(publicBase) + '#' + token
}

export function validateWorkDescriptor(value: unknown): WorkDescriptor {
  const work = record(value)
  exactFields(work, ['workId', 'product', 'spaceId', 'title', 'headRevision', 'createdAt', 'updatedAt'])
  if (!isShareProduct(work.product)) invalid('product')
  if (!isShareUuid(work.workId)) invalid('workId')
  if (!isShareUuid(work.spaceId)) invalid('spaceId')
  return {
    workId: work.workId.toLowerCase(),
    product: work.product,
    spaceId: work.spaceId.toLowerCase(),
    title: text(work.title, MAX_SHARE_TITLE_LENGTH, 'title'),
    headRevision: positiveInteger(work.headRevision, 'headRevision'),
    createdAt: timestamp(work.createdAt, 'createdAt'),
    updatedAt: timestamp(work.updatedAt, 'updatedAt'),
  }
}

function workInput(value: unknown, product: ShareProduct, spaceId: string): ShareWorkInput {
  const work = record(value)
  // A full WorkDescriptor is accepted when its product/space match the request; the minimal
  // work metadata shape keeps product and space only at the request level.
  exactFields(work, ['workId', 'title', 'headRevision', 'createdAt', 'updatedAt'], ['product', 'spaceId'])
  if (hasOwn(work, 'product') && (!isShareProduct(work.product) || work.product !== product)) invalid('product')
  if (hasOwn(work, 'spaceId') && (!isShareUuid(work.spaceId) || work.spaceId.toLowerCase() !== spaceId)) invalid('spaceId')
  if (!isShareUuid(work.workId)) invalid('workId')
  const createdAt = timestamp(work.createdAt, 'createdAt'), updatedAt = timestamp(work.updatedAt, 'updatedAt')
  if (Date.parse(updatedAt) < Date.parse(createdAt)) invalid('updatedAt')
  return {
    workId: work.workId.toLowerCase(),
    title: text(work.title, MAX_SHARE_TITLE_LENGTH, 'title'),
    headRevision: positiveInteger(work.headRevision, 'headRevision'),
    createdAt,
    updatedAt,
  }
}

export function validateWorkVersionDescriptor(value: unknown): WorkVersionDescriptor {
  const version = record(value)
  exactFields(version, ['workId', 'revision', 'snapshotRef', 'snapshotDigest', 'createdAt', 'source'], ['parentRevision'])
  if (!isShareUuid(version.workId)) invalid('workId')
  const revision = positiveInteger(version.revision, 'revision')
  const parentRevision = hasOwn(version, 'parentRevision') ? positiveInteger(version.parentRevision, 'parentRevision') : undefined
  if (parentRevision !== undefined && parentRevision >= revision) invalid('parentRevision')
  if (version.source !== 'ai' && version.source !== 'manual') invalid('source')
  return {
    workId: version.workId.toLowerCase(),
    revision,
    snapshotRef: snapshotRef(version.snapshotRef),
    snapshotDigest: snapshotDigest(version.snapshotDigest),
    createdAt: timestamp(version.createdAt, 'createdAt'),
    source: version.source,
    ...(parentRevision === undefined ? {} : {parentRevision}),
  }
}

export function validateShareLinkRecord(value: unknown): ShareLinkRecord {
  const share = record(value)
  exactFields(share, ['id', 'workId', 'product', 'spaceId', 'title', 'revision', 'status', 'capabilities',
    'createdAt', 'updatedAt', 'expiresAt', 'lastViewedAt', 'viewCount'])
  if (!isShareUuid(share.id)) invalid('id')
  if (!isShareUuid(share.workId)) invalid('workId')
  if (!isShareProduct(share.product)) invalid('product')
  if (!isShareUuid(share.spaceId)) invalid('spaceId')
  if (!isShareStatus(share.status)) invalid('status')
  return {
    id: share.id.toLowerCase(),
    workId: share.workId.toLowerCase(),
    product: share.product,
    spaceId: share.spaceId.toLowerCase(),
    title: text(share.title, MAX_SHARE_TITLE_LENGTH, 'title'),
    revision: positiveInteger(share.revision, 'revision'),
    status: share.status,
    capabilities: validateShareCapabilities(share.capabilities),
    createdAt: timestamp(share.createdAt, 'createdAt'),
    updatedAt: timestamp(share.updatedAt, 'updatedAt'),
    expiresAt: share.expiresAt === null ? null : timestamp(share.expiresAt, 'expiresAt'),
    lastViewedAt: share.lastViewedAt === null ? null : timestamp(share.lastViewedAt, 'lastViewedAt'),
    viewCount: nonNegativeInteger(share.viewCount, 'viewCount'),
  }
}

export function validateShareCreateRequest(value: unknown): ShareCreateRequest {
  const request = record(value)
  exactFields(request, ['product', 'spaceId', 'work', 'snapshotRef', 'snapshotDigest', 'title', 'revision'],
    ['capabilities', 'expiresAt', 'publicBase'])
  if (!isShareProduct(request.product)) invalid('product')
  if (!isShareUuid(request.spaceId)) invalid('spaceId')
  const publicBase = request.publicBase === undefined ? undefined : validateSharePublicBase(request.publicBase)
  const spaceId = request.spaceId.toLowerCase()
  return {
    product: request.product,
    spaceId,
    work: workInput(request.work, request.product, spaceId),
    snapshotRef: snapshotRef(request.snapshotRef),
    snapshotDigest: snapshotDigest(request.snapshotDigest),
    title: text(request.title, MAX_SHARE_TITLE_LENGTH, 'title'),
    revision: positiveInteger(request.revision, 'revision'),
    capabilities: readShareCapabilities(request.capabilities, defaultShareCapabilities),
    expiresAt: request.expiresAt === undefined || request.expiresAt === null ? null : timestamp(request.expiresAt, 'expiresAt'),
    ...(publicBase === undefined ? {} : {publicBase}),
  }
}

export function validateShareIntrospectionRequest(value: unknown): ShareIntrospectionRequest {
  const request = record(value)
  exactFields(request, ['product', 'token'])
  if (!isShareProduct(request.product)) invalid('product')
  if (!isShareToken(request.token)) invalid('token')
  return {product: request.product, token: request.token}
}

export function validateShareUpdateRequest(value: unknown): ShareUpdateRequest {
  const request = record(value)
  exactFields(request, [], ['title', 'capabilities', 'expiresAt'])
  if (!hasOwn(request, 'title') && !hasOwn(request, 'capabilities') && !hasOwn(request, 'expiresAt')) invalid('fields')
  return {
    ...(hasOwn(request, 'title') ? {title: text(request.title, MAX_SHARE_TITLE_LENGTH, 'title')} : {}),
    ...(hasOwn(request, 'capabilities') ? {capabilities: validateShareCapabilities(request.capabilities)} : {}),
    ...(hasOwn(request, 'expiresAt') ? {expiresAt: request.expiresAt === null ? null : timestamp(request.expiresAt, 'expiresAt')} : {}),
  }
}
