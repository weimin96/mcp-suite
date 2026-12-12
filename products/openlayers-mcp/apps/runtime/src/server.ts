import {isScopedPluginSecret,verifyScopedPluginIdentity,signScopedPluginIdentity,type ScopedPluginIdentity} from '@mcp-suite/control-contracts/plugin-identity'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { once } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, resolve, sep, isAbsolute, join } from 'node:path'
import { config as loadDotEnv } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { isValidSessionId } from '@openlayers-mcp/core'
import { createRuntimeHeartbeat, createShareLink, introspectControlKey, introspectShareLink } from '@mcp-suite/control-client'
import { isShareToken, validateSharePublicBase } from '@mcp-suite/share-contracts'
import { ManagedViewerAccess, type ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import { MapCommandBroker } from './command-broker.js'
import { createMapMcpServer } from './mcp-server.js'
import { createDefaultLayerProvider } from './default-layers.js'
import type { SessionStore } from './session-store.js'
import {
  authorizeControlKey, ControlError, isAdapterAuthorized, isControlKey,
  isControlSessionId, readControlConfig, scopedSessionId,
} from '@mcp-suite/map-connection/server'

const WORK_SPACE_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const DEFAULT_WORK_SPACE_ID = '00000000-0000-4000-8000-000000000000'
const MAX_JSON_BODY_BYTES = 64 * 1024

class HttpRequestError extends Error {
  constructor(readonly status: 400 | 401 | 404 | 405 | 409 | 413 | 415 | 503, message: string) { super(message) }
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') throw new HttpRequestError(415, 'Expected application/json')
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Uint8Array
    size += bytes.byteLength
    if (size > MAX_JSON_BODY_BYTES) {
      request.resume()
      throw new HttpRequestError(413, 'Request body too large')
    }
    chunks.push(bytes)
  }
  let value: unknown
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new HttpRequestError(400, 'Invalid JSON body') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpRequestError(400, 'JSON object required')
  return value as Record<string, unknown>
}

function requestCredential(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization
  return typeof authorization === 'string' ? /^Bearer\s+([^\s,]+)$/i.exec(authorization)?.[1] : undefined
}

function parseShareSnapshotRef(value: string): {workId: string; revision: number} | undefined {
  const match = /^openlayers:work:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):([1-9][0-9]{0,8})$/i.exec(value)
  if (!match) return undefined
  return {workId: match[1]!.toLowerCase(), revision: Number(match[2])}
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true
  if (isIP(host) === 4) return host.startsWith('127.')
  return false
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  })
  response.end(JSON.stringify(data))
}

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

async function serveViewerAsset(request: IncomingMessage, response: ServerResponse, pathname: string,
  root: string, defaultLayersPath: string | undefined): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    sendJson(response, 405, { error: 'Method not allowed' })
    return
  }

  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    sendJson(response, 400, { error: 'Invalid URL path' })
    return
  }

  const relativePath = decodedPath.replace(/^\/+/, '') || 'index.html'
  let filePath = resolve(root, relativePath)
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    sendJson(response, 400, { error: 'Invalid asset path' })
    return
  }

  try {
    const fileInfo = await stat(filePath)
    if (!fileInfo.isFile()) throw new Error('Not a file')
  } catch {
    if (extname(relativePath)) {
      sendJson(response, 404, { error: 'Viewer asset not found' })
      return
    }
    filePath = resolve(root, 'index.html')
  }

  try {
    // A symlink in a static bundle must not turn a private runtime file
    // (including the default-tree configuration) into a public endpoint.
    const [canonicalRoot,canonicalFile]=await Promise.all([realpath(root),realpath(filePath)])
    if(!canonicalFile.startsWith(canonicalRoot+sep)) {
      sendJson(response,404,{error:'Viewer asset not found'});return
    }
    if(defaultLayersPath && (filePath===defaultLayersPath || canonicalFile===defaultLayersPath)) {
      sendJson(response,404,{error:'Viewer asset not found'});return
    }
    const content = await readFile(canonicalFile)
    const isHtml = filePath.endsWith('.html')
    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream',
      'Content-Length': content.byteLength,
      // The same-origin, operator-managed public catalog is mutable, unlike
      // fingerprinted bundle assets. Never pin an outdated endpoint for a year.
      'Cache-Control': isHtml || filePath === resolve(root,'business-layers.json')
        ? 'no-store' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    response.end(request.method === 'HEAD' ? undefined : content)
  } catch {
    sendJson(response, 404, { error: 'Viewer asset not found' })
  }
}

export interface RuntimeHandle {
  origin: string
  broker: MapCommandBroker
  defaultSessionId: string
  createMcpServer(sessionId?: string, grant?: ViewerGrant): ReturnType<typeof createMapMcpServer>
  close(): Promise<void>
}

export async function startRuntime(options: { port?: number; statePath?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RuntimeHandle> {
  const localEnv: Record<string, string> = {}
  if (!options.env) loadDotEnv({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), processEnv: localEnv })
  const env = { ...localEnv, ...(options.env ?? process.env) }
  const host = env.OPENLAYERS_HOST?.trim() || '127.0.0.1'
  const listenPort = options.port ?? Number(env.OPENLAYERS_RUNTIME_PORT ?? 9110)
  const defaultSessionId = env.OPENLAYERS_DEFAULT_SESSION?.trim() || 'default'
  const native=env.OPENLAYERS_NATIVE_PLUGIN==='1'
  const nativeSecret=env.MCP_UPSTREAM_TOKEN
  if(native&&(!isScopedPluginSecret(nativeSecret)||!env.MCP_RESOURCE_DATA_DIR||!isAbsolute(env.MCP_RESOURCE_DATA_DIR)))throw new Error('Native plugin requires a scoped identity secret and platform storage')
  if(native&&(env.OPENLAYERS_AUTH_TOKEN||env.OPENLAYERS_STATE_PATH||env.MCP_CONTROL_URL||env.MCP_CONTROL_ADAPTER_TOKEN))throw new Error('Native and legacy identity/storage settings cannot be combined')
  const authToken = env.OPENLAYERS_AUTH_TOKEN?.trim() || undefined
  const control = readControlConfig(env)
  const commandTimeoutMs = Number(env.OPENLAYERS_COMMAND_TIMEOUT_MS ?? 10_000)
  const serveViewer = env.OPENLAYERS_SERVE_VIEWER === 'true' || env.NODE_ENV === 'production'
  const viewerDist = resolve(env.OPENLAYERS_VIEWER_DIST ?? fileURLToPath(new URL('../../../apps/viewer/dist/', import.meta.url)))
  const configuredViewerOrigin = env.OPENLAYERS_VIEWER_ORIGIN === undefined ? undefined : new URL(env.OPENLAYERS_VIEWER_ORIGIN)
  if (configuredViewerOrigin && !['http:', 'https:'].includes(configuredViewerOrigin.protocol)) {
    throw new Error('OPENLAYERS_VIEWER_ORIGIN must use http or https')
  }
  const workspaceSpaceId = env.OPENLAYERS_SPACE_ID?.trim() || DEFAULT_WORK_SPACE_ID
  if (!WORK_SPACE_PATTERN.test(workspaceSpaceId)) throw new Error('OPENLAYERS_SPACE_ID must be a UUID')
  const configuredShareOrigin = env.OPENLAYERS_SHARE_PUBLIC_ORIGIN?.trim() || env.MCP_SHARE_PUBLIC_ORIGIN?.trim()
  let configuredShareBase: string | undefined
  if (configuredShareOrigin !== undefined) {
    try { configuredShareBase = validateSharePublicBase(configuredShareOrigin) }
    catch { throw new Error('OPENLAYERS_SHARE_PUBLIC_ORIGIN must be a credential-free HTTP(S) origin') }
  }
  const allowedOrigins = env.OPENLAYERS_VIEWER_ORIGINS?.trim() ? env.OPENLAYERS_VIEWER_ORIGINS.split(',').map(value => new URL(value.trim()).origin) : undefined
  if (!isValidSessionId(defaultSessionId) || isControlSessionId(defaultSessionId)) {
    throw new TypeError('OPENLAYERS_DEFAULT_SESSION is invalid or reserved')
  }
  if (control && authToken && isAdapterAuthorized(control, `Bearer ${authToken}`)) {
    throw new Error('Control adapter credentials must differ from OPENLAYERS_AUTH_TOKEN')
  }
  if (!Number.isInteger(listenPort) || listenPort < (options.port === undefined ? 1 : 0) || listenPort > 65_535) {
    throw new RangeError('OPENLAYERS_RUNTIME_PORT is invalid')
  }
  if (!Number.isInteger(commandTimeoutMs) || commandTimeoutMs < 100 || commandTimeoutMs > 120_000) {
    throw new RangeError('OPENLAYERS_COMMAND_TIMEOUT_MS must be between 100 and 120000')
  }
  if (!isLoopbackHost(host) && !authToken && !native) {
    throw new Error('OPENLAYERS_AUTH_TOKEN is required when OPENLAYERS_HOST is not loopback')
  }
  if (serveViewer && !existsSync(resolve(viewerDist, 'index.html'))) {
    throw new Error(`Viewer build not found at ${viewerDist}; run npm run build first`)
  }

  const statePath = native?join(env.MCP_RESOURCE_DATA_DIR!,'openlayers.sqlite'):options.statePath ?? env.OPENLAYERS_STATE_PATH
  const defaultLayers = createDefaultLayerProvider(control, env.OPENLAYERS_DEFAULT_LAYERS_PATH, native?env.OPENLAYERS_DEFAULT_LAYERS_JSON:undefined)
  const defaultLayersPath = env.OPENLAYERS_DEFAULT_LAYERS_PATH && resolve(env.OPENLAYERS_DEFAULT_LAYERS_PATH)
  if (statePath !== undefined && !statePath.trim()) throw new Error('OPENLAYERS_STATE_PATH must be a non-empty SQLite file path')
  // No fallback if a configured database cannot open; ephemeral sessions
  // remain available only to installations that haven't opted into persistence.
  const store = statePath === undefined ? undefined : new (await import('./session-store.js')).SessionStore(statePath)
  const server = createServer()
  try {
    server.listen(listenPort, host)
    await once(server, 'listening')
  } catch (error) {
    store?.close()
    throw error
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener')
  const originHost = host.includes(':') ? `[${host}]` : host
  const origin = `http://${originHost}:${address.port}`
  const viewerUrl = configuredViewerOrigin ?? new URL(env.NODE_ENV === 'production'
    ? `http://127.0.0.1:${address.port}` : 'http://127.0.0.1:5180')
  const sharePublicBase = configuredShareBase ?? viewerUrl.origin
  const viewerPort = viewerUrl.port || (viewerUrl.protocol === 'https:' ? '443' : '80')
  function gatewayScope(request:IncomingMessage,sessionId:string):boolean{
    const proof=verifyScopedPluginIdentity(nativeSecret!,request.headers['x-mcp-suite-viewer-scope'],'viewer-request')
    return Boolean(proof&&proof.pluginId==='openlayers.mcp'&&isControlSessionId(sessionId)&&broker.spaceOfSession(sessionId)===proof.keyId)
  }
  const broker = new MapCommandBroker({
    defaultLayers,
    store,
    defaultSpaceId: workspaceSpaceId,
    managedAccess: native?new ManagedViewerAccess(async()=>false,{ticketTtlMs:30*60_000}):control ? new ManagedViewerAccess((keyId,spaceId) =>
      introspectControlKey(control, 'openlayers', keyId, spaceId)) : undefined,
    timeoutMs: commandTimeoutMs,
    requireViewerTicket: Boolean(authToken)||native,
    ...(native&&{gatewayScope}),
    allowedOrigins: allowedOrigins ?? [viewerUrl.origin,
      new URL(`${viewerUrl.protocol}//localhost:${viewerPort}`).origin,
      new URL(`${viewerUrl.protocol}//127.0.0.1:${viewerPort}`).origin],
  })
  const createMcpServer = (sessionId = defaultSessionId, grant?: ViewerGrant, identity?:ScopedPluginIdentity) =>
    createMapMcpServer(broker, sessionId, identity?.appOrigin??viewerUrl.origin, grant, identity?()=>{
      const ticket=broker.issueViewerTicket(sessionId,undefined,grant);
      const proof=signScopedPluginIdentity(nativeSecret!,{kind:'viewer',pluginId:identity.pluginId,keyId:identity.keyId,instance:identity.instance,sessionId,appOrigin:identity.appOrigin});
      const url=new URL('/__suite__/native/'+proof,identity.appOrigin);
      url.hash=new URLSearchParams({ticket}).toString();
      return url;
    }:undefined)
  // SDK factories run asynchronously for both protocol versions. Never trust a
  // client header (or fall back to a default) for this verified routing value.
  const requestSession = new AsyncLocalStorage<{sessionId:string; grant:ViewerGrant | undefined;identity?:ScopedPluginIdentity}>()
  const mcpHandler = createMcpHandler(() => {
    const scope = requestSession.getStore()
    if (!scope) throw new Error('No authenticated request scope')
    return createMcpServer(scope.sessionId, scope.grant, scope.identity)
  }, {
    legacy: 'stateless',
    onerror: error => console.error(`[openlayers-mcp] MCP HTTP error: ${error.message}`),
  })
  const nodeMcpHandler = toNodeHandler(mcpHandler, {
    onerror: error => console.error(`[openlayers-mcp] MCP transport error: ${error.message}`),
  })

  async function serveMcp(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const authorization = request.headers.authorization
    const credential = /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1]
    const identity=native?verifyScopedPluginIdentity(nativeSecret!,credential,'request'):undefined
    if(native&&(!identity||identity.pluginId!=='openlayers.mcp'||isControlSessionId(identity.sessionId)||url.search)){
      sendJson(response,401,{error:'Native plugin identity required'});return
    }
    const managed = credential !== undefined && isControlKey(credential)
    const legacyAllowed = authToken
      ? authorization === `Bearer ${authToken}`
      : authorization === undefined
    if (!native&&(managed ? !control : !legacyAllowed)) {
      sendJson(response, 401, { error: 'Unauthorized' })
      return
    }
    const ids = url.searchParams.getAll('sessionId')
    const external = ids[0] ?? defaultSessionId
    if (ids.length > 1 || (managed && ids.length !== 1) || !isValidSessionId(external) || isControlSessionId(external)) {
      sendJson(response, 400, { error: 'Invalid or missing sessionId' })
      return
    }
    let internal = external
    let grant: ViewerGrant | undefined
    if(identity){
      grant={spaceId:identity.keyId};
      internal=scopedSessionId('openlayers',identity.keyId,identity.sessionId);
    }else if (managed && control) {
      grant = await authorizeControlKey(control, 'openlayers', credential)
      internal = scopedSessionId('openlayers', grant.spaceId, external)
    }
    // Pass a minimal SDK request instead of forwarding credentials or changing
    // IncomingMessage (which other server middleware may still inspect).
    const { authorization: _used, ...headers } = request.headers
    const sdkRequest = {
      headers, method: request.method ?? 'GET', url: request.url ?? '/mcp',
      [Symbol.asyncIterator]: () => request[Symbol.asyncIterator](),
    }
    await requestSession.run({sessionId:internal,grant,...(identity&&{identity})}, () => nodeMcpHandler(sdkRequest, response))
  }

  function workStore(): SessionStore {
    if (!store) throw new HttpRequestError(503, 'Work persistence is not enabled')
    return store
  }

  async function requireViewerHttp(request: IncomingMessage, sessionId: unknown): Promise<string> {
    if (typeof sessionId !== 'string' || !isValidSessionId(sessionId))
      throw new HttpRequestError(400, 'Invalid or missing sessionId')
    if (native&&!gatewayScope(request,sessionId)||!await broker.authorizeViewerHttp(sessionId, requestCredential(request)))
      throw new HttpRequestError(401, 'Viewer authorization required')
    return sessionId
  }

  function readOptionalTitle(value: unknown): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || value.length < 1 || value.length > 120 || value.trim() !== value)
      throw new HttpRequestError(400, 'Invalid share title')
    return value
  }

  /** Anonymous share exchange. The token is validated by the control plane and
   * the returned snapshot is read from product-owned immutable storage; no MCP
   * credential, Viewer session or internal session data is involved. */
  async function serveShareSession(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') throw new HttpRequestError(405, 'Method not allowed')
    const body = await readJsonBody(request)
    if (!isShareToken(body.token)) throw new HttpRequestError(400, 'Invalid share token')
    if (!store || !control) throw new HttpRequestError(503, 'Share service unavailable')
    let introspection
    try {
      introspection = await introspectShareLink(control, 'openlayers', body.token)
    } catch (error) {
      if (error instanceof ControlError && error.status === 404) throw new HttpRequestError(404, 'Share link unavailable')
      throw new HttpRequestError(503, 'Share service unavailable')
    }
    if (introspection.share.status !== 'active' || !introspection.snapshotRef || !introspection.snapshotDigest ||
        !introspection.share.capabilities.includes('view')) throw new HttpRequestError(404, 'Share link unavailable')
    const ref = parseShareSnapshotRef(introspection.snapshotRef)
    if (!ref || ref.workId !== introspection.share.workId || ref.revision !== introspection.share.revision)
      throw new HttpRequestError(404, 'Share link unavailable')
    const version = store.readWorkVersion(ref.workId, ref.revision, introspection.share.spaceId)
    if (!version) throw new HttpRequestError(404, 'Share link unavailable')
    if (version.digest !== introspection.snapshotDigest)
      throw new HttpRequestError(503, 'Share snapshot unavailable')
    const unsupportedLayers = version.snapshot.layers
      .filter(layer => layer.type === 'raster' || layer.type === 'remote-vector')
      .map(({id, name, type}) => ({id, name, type}))
    sendJson(response, 200, {
      title: introspection.share.title,
      workId: version.work.workId,
      revision: version.revision,
      capabilities: introspection.share.capabilities,
      snapshot: version.snapshot,
      unsupportedLayers,
    })
  }

  async function serveShareCreate(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') throw new HttpRequestError(405, 'Method not allowed')
    const body = await readJsonBody(request)
    const sessionId = await requireViewerHttp(request, body.sessionId)
    if (typeof body.workId !== 'string' || !WORK_SPACE_PATTERN.test(body.workId))
      throw new HttpRequestError(400, 'Invalid workId')
    const revision = body.revision
    if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1))
      throw new HttpRequestError(400, 'Invalid revision')
    const shareTitle = readOptionalTitle(body.title)
    if (!control) throw new HttpRequestError(503, 'Share service unavailable')
    const version = workStore().readWorkVersion(body.workId, revision as number | undefined, broker.spaceOfSession(sessionId))
    if (!version) throw new HttpRequestError(404, 'Work version not found')
    const work = version.work
    let created
    try {
      created = await createShareLink(control, 'openlayers', {
        product: 'openlayers',
        spaceId: work.spaceId,
        work: {
          workId: work.workId, title: work.title, headRevision: work.headRevision,
          createdAt: work.createdAt, updatedAt: work.updatedAt,
        },
        snapshotRef: `openlayers:work:${work.workId}:${version.revision}`,
        snapshotDigest: version.digest,
        title: shareTitle ?? work.title,
        revision: version.revision,
        capabilities: ['view', 'interact'],
        expiresAt: null,
        publicBase: sharePublicBase,
      })
    } catch (error) {
      if (error instanceof ControlError && error.kind === 'invalid-request')
        throw new HttpRequestError(400, 'Invalid share request')
      throw new HttpRequestError(503, 'Share service unavailable')
    }
    // The token is returned exactly once in this response. It is never logged.
    sendJson(response, 201, {publicUrl: created.publicUrl, token: created.token, share: created.share})
  }

  async function serveWorkApi(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.pathname === '/api/work/list') {
      if (request.method !== 'GET') throw new HttpRequestError(405, 'Method not allowed')
      const sessionId = await requireViewerHttp(request, url.searchParams.get('sessionId') ?? undefined)
      sendJson(response, 200, {durable: true, works: workStore().listWorks(broker.spaceOfSession(sessionId))})
      return
    }
    if (url.pathname === '/api/work/get') {
      if (request.method !== 'GET') throw new HttpRequestError(405, 'Method not allowed')
      const sessionId = await requireViewerHttp(request, url.searchParams.get('sessionId') ?? undefined)
      const workId = url.searchParams.get('workId')
      if (!workId || !WORK_SPACE_PATTERN.test(workId)) throw new HttpRequestError(400, 'Invalid workId')
      const rawRevision = url.searchParams.get('revision')
      const revision = rawRevision === null ? undefined : Number(rawRevision)
      if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
        throw new HttpRequestError(400, 'Invalid revision')
      const detail = workStore().getWork(workId, broker.spaceOfSession(sessionId))
      if (!detail) throw new HttpRequestError(404, 'Work not found')
      sendJson(response, 200, revision === undefined
        ? detail
        : {work: detail.work, versions: detail.versions.filter(version => version.revision === revision)})
      return
    }
    if (url.pathname === '/api/work/save') {
      if (request.method !== 'POST') throw new HttpRequestError(405, 'Method not allowed')
      const body = await readJsonBody(request)
      const sessionId = await requireViewerHttp(request, body.sessionId)
      const workId = body.workId
      if (workId !== undefined && (typeof workId !== 'string' || !WORK_SPACE_PATTERN.test(workId)))
        throw new HttpRequestError(400, 'Invalid workId')
      const title = readOptionalTitle(body.title)
      const source = body.source === 'ai' ? 'ai' : 'manual'
      const saved = workStore().saveWork({
        spaceId: broker.spaceOfSession(sessionId), sessionId, source,
        ...(workId === undefined ? {} : {workId: workId as string}),
        ...(title === undefined ? {} : {title}),
      })
      sendJson(response, 201, saved)
      return
    }
    if (url.pathname === '/api/work/open') {
      if (request.method !== 'POST') throw new HttpRequestError(405, 'Method not allowed')
      const body = await readJsonBody(request)
      const sessionId = await requireViewerHttp(request, body.sessionId)
      if (typeof body.workId !== 'string' || !WORK_SPACE_PATTERN.test(body.workId))
        throw new HttpRequestError(400, 'Invalid workId')
      const revision = body.revision
      if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1))
        throw new HttpRequestError(400, 'Invalid revision')
      const spaceId = broker.spaceOfSession(sessionId)
      const externalSessionId = 'work-' + randomUUID()
      const durableSessionId = isControlSessionId(sessionId)
        ? scopedSessionId('openlayers', spaceId, externalSessionId)
        : externalSessionId
      const opened = workStore().openWork(body.workId, revision as number | undefined, spaceId, durableSessionId)
      sendJson(response, 200, {...opened, sessionId: externalSessionId})
      return
    }
    throw new HttpRequestError(404, 'Not found')
  }

  async function serveWorkOrShare(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (url.pathname === '/api/share/session') {
      await serveShareSession(request, response)
      return
    }
    if (url.pathname === '/api/share') {
      await serveShareCreate(request, response)
      return
    }
    await serveWorkApi(request, response, url)
  }

  function workErrorStatus(error: unknown): number {
    if (error instanceof HttpRequestError) return error.status
    if (error instanceof ControlError) {
      if (error.kind === 'invalid-request') return 400
      if (error.status === 404) return 404
      return 503
    }
    if (error instanceof Error && 'code' in error) {
      switch (String(error.code)) {
        case 'WORK_NOT_FOUND': return 404
        case 'WORK_CONFLICT': return 409
        case 'WORK_INVALID':
        case 'NO_SNAPSHOT':
        case 'INVALID_SNAPSHOT': return 400
      }
    }
    return 503
  }

  let inFlightRequests = 0
  server.on('request', (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/api/control/v1/status') {
      if (!control) return sendJson(response, 404, { error: 'Not found' })
      if (!isAdapterAuthorized(control, request.headers.authorization)) {
        return sendJson(response, 401, { error: 'Unauthorized' })
      }
      return sendJson(response, 200, { product: 'openlayers', ...broker.getConnectionCounts() })
    }
    if (request.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/status')) {
      sendJson(response, 200, {
        status: 'ok',
        name: 'openlayers-mcp',
        version: '0.1.0',
        engine: 'openlayers',
        protocolVersion: 1,
        defaultSessionId,
        sharingEnabled: Boolean(control&&store),
        viewers: broker.getViewerStatuses().filter(viewer => !isControlSessionId(viewer.sessionId)),
      })
      return
    }
    // Work/share endpoints sit before MCP routing. Only /api/share/session is
    // anonymous; it is strictly gated by a control-plane share token.
    if (url.pathname === '/api/share' || url.pathname.startsWith('/api/share/') ||
        url.pathname === '/api/work' || url.pathname.startsWith('/api/work/')) {
      void serveWorkOrShare(request, response, url).catch(error => {
        const status = workErrorStatus(error)
        if (!response.headersSent) sendJson(response, status, {
          error: error instanceof Error && status !== 503 ? error.message : status === 503 ? 'Work or share service unavailable' : 'Request failed',
        })
      })
      return
    }
    if (url.pathname === '/mcp') {
      ++inFlightRequests
      response.once('close', () => { --inFlightRequests })
      void serveMcp(request, response, url).catch(error => {
        const status = error instanceof ControlError ? error.status : 503
        if (!response.headersSent) sendJson(response, status, { error: status === 503 ? 'Control service unavailable' : 'Authorization rejected' })
      })
      return
    }
    if (serveViewer && request.method && !url.pathname.startsWith('/api/')) {
      const assetPath = url.pathname === '/share' || url.pathname === '/share/' ? '/share.html' : url.pathname
      void serveViewerAsset(request, response, assetPath, viewerDist, defaultLayersPath)
        .catch(error => {
          console.error(`[openlayers-mcp] Viewer asset error: ${error instanceof Error ? error.message : String(error)}`)
          if (!response.headersSent) sendJson(response, 500, { error: 'Viewer asset error' })
        })
      return
    }
    sendJson(response, 404, { error: 'Not found' })
  })

  broker.attach(server)
  // Stateless HTTP creates no retained MCP transport sessions. A Viewer is not an MCP session.
  const stopHeartbeat = createRuntimeHeartbeat(control, 'openlayers', () => ({
    mcpSessions:0, inFlightRequests, ...broker.getConnectionCounts(),
  }))
  console.error(`[openlayers-mcp] Runtime listening at ${origin}`)
  console.error(`[openlayers-mcp] MCP endpoint: ${origin}/mcp`)
  if (serveViewer) console.error(`[openlayers-mcp] Viewer: ${origin}/`)

  let stopping: Promise<void> | undefined
  async function close() {
    stopHeartbeat()
    const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    try { await Promise.all([broker.close(), stopped]) } finally { store?.close() }
  }
  return {
    origin,
    broker,
    defaultSessionId,
    createMcpServer,
    close: () => stopping ??= close(),
  }
}


