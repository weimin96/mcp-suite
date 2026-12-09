import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { once } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { config as loadDotEnv } from 'dotenv'
import { fileURLToPath } from 'node:url'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { isValidSessionId } from '@openlayers-mcp/core'
import { createRuntimeHeartbeat, introspectControlKey } from '@mcp-suite/control-client'
import { ManagedViewerAccess, type ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import { MapCommandBroker } from './command-broker.js'
import { createMapMcpServer } from './mcp-server.js'
import { createDefaultLayerProvider } from './default-layers.js'
import {
  authorizeControlKey, ControlError, isAdapterAuthorized, isControlKey,
  isControlSessionId, readControlConfig, scopedSessionId,
} from '@mcp-suite/map-connection/server'

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1' || host === '127.0.0.1') return true
  if (isIP(host) === 4) return host.startsWith('127.')
  return false
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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
  const authToken = env.OPENLAYERS_AUTH_TOKEN?.trim() || undefined
  const control = readControlConfig(env)
  const commandTimeoutMs = Number(env.OPENLAYERS_COMMAND_TIMEOUT_MS ?? 10_000)
  const serveViewer = env.OPENLAYERS_SERVE_VIEWER === 'true' || env.NODE_ENV === 'production'
  const viewerDist = resolve(env.OPENLAYERS_VIEWER_DIST ?? fileURLToPath(new URL('../../../apps/viewer/dist/', import.meta.url)))
  const configuredViewerOrigin = env.OPENLAYERS_VIEWER_ORIGIN === undefined ? undefined : new URL(env.OPENLAYERS_VIEWER_ORIGIN)
  if (configuredViewerOrigin && !['http:', 'https:'].includes(configuredViewerOrigin.protocol)) {
    throw new Error('OPENLAYERS_VIEWER_ORIGIN must use http or https')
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
  if (!isLoopbackHost(host) && !authToken) {
    throw new Error('OPENLAYERS_AUTH_TOKEN is required when OPENLAYERS_HOST is not loopback')
  }
  if (serveViewer && !existsSync(resolve(viewerDist, 'index.html'))) {
    throw new Error(`Viewer build not found at ${viewerDist}; run npm run build first`)
  }

  const statePath = options.statePath ?? env.OPENLAYERS_STATE_PATH
  const defaultLayers = createDefaultLayerProvider(control, env.OPENLAYERS_DEFAULT_LAYERS_PATH)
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
  const viewerPort = viewerUrl.port || (viewerUrl.protocol === 'https:' ? '443' : '80')
  const broker = new MapCommandBroker({
    defaultLayers,
    store,
    managedAccess: control ? new ManagedViewerAccess((keyId,spaceId) =>
      introspectControlKey(control, 'openlayers', keyId, spaceId)) : undefined,
    timeoutMs: commandTimeoutMs,
    requireViewerTicket: Boolean(authToken),
    allowedOrigins: allowedOrigins ?? [viewerUrl.origin,
      new URL(`${viewerUrl.protocol}//localhost:${viewerPort}`).origin,
      new URL(`${viewerUrl.protocol}//127.0.0.1:${viewerPort}`).origin],
  })
  const createMcpServer = (sessionId = defaultSessionId, grant?: ViewerGrant) =>
    createMapMcpServer(broker, sessionId, viewerUrl.origin, grant)
  // SDK factories run asynchronously for both protocol versions. Never trust a
  // client header (or fall back to a default) for this verified routing value.
  const requestSession = new AsyncLocalStorage<{sessionId:string; grant:ViewerGrant | undefined}>()
  const mcpHandler = createMcpHandler(() => {
    const scope = requestSession.getStore()
    if (!scope) throw new Error('No authenticated request scope')
    return createMcpServer(scope.sessionId, scope.grant)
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
    const managed = credential !== undefined && isControlKey(credential)
    const legacyAllowed = authToken
      ? authorization === `Bearer ${authToken}`
      : authorization === undefined
    if (managed ? !control : !legacyAllowed) {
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
    if (managed && control) {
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
    await requestSession.run({sessionId:internal,grant}, () => nodeMcpHandler(sdkRequest, response))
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
        viewers: broker.getViewerStatuses().filter(viewer => !isControlSessionId(viewer.sessionId)),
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
      void serveViewerAsset(request, response, url.pathname, viewerDist, defaultLayersPath)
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


