import type {AnalysisWorkflowTool} from '@openlayers-mcp/contracts'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { mapToolWrites, type MapBatchInput, type MapCommandResult, type MapToolName, type MapViewerStatus } from '@openlayers-mcp/contracts'
import { isValidSessionId } from '@openlayers-mcp/core'
import { ControlError, isControlSessionId, PendingAcks, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/server'

import type { ManagedViewerAccess, ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import { bindMutationOperation, type MutationOperation } from './mutation-operation.js'
import type { SessionStore } from './session-store.js'
import {reviewSchemas,type ReviewTool} from '../../../packages/local-review/src/ledger.js'
import type { DefaultLayerProvider } from './default-layers.js'
import { SessionApplication, type ViewerEdit } from './session-application.js'

interface ViewerConnection {
  socket: WebSocket
  status: MapViewerStatus
  awaitingHydration: number | undefined
  mutationResult: boolean
}

interface ViewerReadyMessage {
  type: 'ready'
  sessionId: string
  engine: 'openlayers'
  protocolVersion: 1
  persistence?: true
  mutationResult?: true
}

interface ViewerResultMessage {
  type: 'result'
  id: string
  result: MapCommandResult
}

type ViewerEditMessage = ViewerEdit & { commandResult?: { data?: unknown } }
type ViewerMessage = ViewerReadyMessage | ViewerResultMessage
| {type:'default_layers_read'; revision?: string}
| {type:'edit_review';id:string;tool:ReviewTool;params:unknown}
| {type:'session_hydrated';revision:number}
| ViewerEditMessage
| {
  type: 'event'
  event: string
  data?: unknown
}

function decodeMessage(raw: RawData): ViewerMessage {
  const text = typeof raw === 'string'
    ? raw
    : Array.isArray(raw)
      ? Buffer.concat(raw).toString('utf8')
      : raw.toString()
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Viewer message must be a JSON object')
  }
  const message = parsed as Record<string, unknown>
  if (message.type === 'default_layers_read' && (message.revision === undefined ||
    (typeof message.revision === 'string' && message.revision.length <= 128))) {
    return message as unknown as ViewerMessage
  }
  if(message.type==='edit_review'&&typeof message.tool==='string'&&Object.hasOwn(reviewSchemas,message.tool)&&typeof message.id==='string'&&/^[a-zA-Z0-9_-]{1,96}$/.test(message.id))return message as unknown as ViewerMessage
  if (message.type === 'ready') {
    if (typeof message.sessionId !== 'string' || !isValidSessionId(message.sessionId)) {
      throw new TypeError('Viewer supplied an invalid sessionId')
    }
    if (message.engine !== 'openlayers' || message.protocolVersion !== 1) {
      throw new TypeError('Unsupported Viewer engine or protocol version')
    }
    return message as unknown as ViewerReadyMessage
  }
  if (message.type === 'result') {
    if (typeof message.id !== 'string' || !message.result || typeof message.result !== 'object'
      || typeof (message.result as Record<string,unknown>).success !== 'boolean') {
      throw new TypeError('Invalid Viewer command result')
    }
    return message as unknown as ViewerResultMessage
  }
  if (message.type === 'session_hydrated' && Number.isSafeInteger(message.revision) && Number(message.revision) >= 0) {
    return message as unknown as ViewerMessage
  }
  if (message.type === 'session_view_commit' &&
    typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
    Number.isSafeInteger(message.baseRevision) && Number(message.baseRevision) >= 0 &&
    message.view !== null && typeof message.view === 'object' && !Array.isArray(message.view)) {
    // The view contract (WGS84 bounds, exact fields) is enforced by the store.
    if (message.commandResult !== undefined) throw new TypeError('Invalid map mutation result')
    return message as unknown as ViewerMessage
  }
  if (message.type === 'session_layer_patch' &&
    typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
    Number.isSafeInteger(message.baseRevision) && Number(message.baseRevision) >= 0 &&
    message.patch !== null && typeof message.patch === 'object' && !Array.isArray(message.patch)) {
    // The patch whitelist, layer existence and value ranges are enforced by the store.
    if (message.commandResult !== undefined && (!message.id.startsWith('mcp-') ||
      !message.commandResult || typeof message.commandResult !== 'object' || Array.isArray(message.commandResult))) {
      throw new TypeError('Invalid map mutation result')
    }
    return message as unknown as ViewerMessage
  }
  if (message.type === 'session_feature_patch' &&
    typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
    Number.isSafeInteger(message.baseRevision) && Number(message.baseRevision) >= 0 &&
    message.patch !== null && typeof message.patch === 'object' && !Array.isArray(message.patch)) {
    // The patch whitelist, feature identity and GeoJSON are enforced by the store.
    if (message.commandResult !== undefined && (!message.id.startsWith('mcp-') ||
      typeof message.commandResult !== 'object' || Array.isArray(message.commandResult))) {
      throw new TypeError('Invalid map mutation result')
    }
    return message as unknown as ViewerMessage
  }
  if ((message.type === 'session_commit' || message.type === 'session_history') &&
    typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
    Number.isSafeInteger(message.baseRevision) && Number(message.baseRevision) >= 0 &&
    (message.type === 'session_commit' || message.direction === 'undo' || message.direction === 'redo')) {
    if (message.commandResult !== undefined && (message.type !== 'session_commit' || !message.id.startsWith('mcp-') ||
      !message.commandResult || typeof message.commandResult !== 'object' || Array.isArray(message.commandResult))) {
      throw new TypeError('Invalid map mutation result')
    }
    return message as unknown as ViewerMessage
  }
  if (message.type === 'event' && typeof message.event === 'string') {
    return message as unknown as ViewerMessage
  }
  throw new TypeError('Unknown Viewer message type')
}

export class ViewerUnavailableError extends Error {}
export class ViewerCommandTimeoutError extends Error {}

export function supportsMutationReceipt(action: MapToolName) {
  return mapToolWrites[action] && action !== 'save_analysis_layer'
}

type OperationKey = Pick<MutationOperation, 'operationId' | 'expectedMapRevision'>

export class MapCommandBroker {
  private readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 34 * 1024 * 1024 })
  private readonly viewers = new Map<string, ViewerConnection>()
  private readonly pending = new PendingAcks<WebSocket, unknown>(512)
  private readonly mutations = new Map<string,{socket:WebSocket; revision?:number; operation?:MutationOperation}>()
  private readonly inFlightOperations = new Map<string,{fingerprint:string; result:Promise<unknown>}>()
  private readonly sessions: SessionApplication
  private readonly defaultLayers: DefaultLayerProvider | undefined
  private readonly managedAccess: ManagedViewerAccess | undefined
  private readonly timeoutMs: number
  private readonly requireViewerTicket: boolean
  private readonly gatewayScope: ((request:IncomingMessage,sessionId:string)=>boolean)|undefined
  private readonly allowedOrigins: Set<string> | undefined
  private readonly tickets = new Map<string, { sessionId: string; expiresAt: number }>()
  private readonly workspaceSpaceId: string
  /** Session -> authorized Space. A Viewer work call must never guess a tenant
   * from a hashed control session ID. */
  private readonly sessionSpaces = new Map<string, string>()

  constructor(options: {
    store?: SessionStore | undefined
    defaultLayers?: DefaultLayerProvider
    managedAccess?: ManagedViewerAccess | undefined
    timeoutMs?: number
    requireViewerTicket?: boolean
    allowedOrigins?: string[]
    gatewayScope?: (request:IncomingMessage,sessionId:string)=>boolean
    defaultSpaceId?: string
  } = {}) {
    this.sessions = new SessionApplication(options.store, (sessionId, via) => {
      const viewer = this.viewers.get(sessionId)
      if (!viewer) return
      // A review from the Viewer gets its RPC receipt before the new map.
      if (via === 'viewer') queueMicrotask(() => this.sync(sessionId, viewer))
      else this.sync(sessionId, viewer)
    })
    this.defaultLayers = options.defaultLayers
    this.managedAccess = options.managedAccess
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.requireViewerTicket = options.requireViewerTicket ?? false
    this.gatewayScope=options.gatewayScope
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : undefined
    this.workspaceSpaceId = options.defaultSpaceId ?? '00000000-0000-4000-8000-000000000000'
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(this.workspaceSpaceId))
      throw new TypeError('Invalid default work Space ID')
    this.websocketServer.on('connection', (socket, request) => this.handleConnection(socket, request))
  }

  analysisWorkflow(sessionId:string,action:AnalysisWorkflowTool,params:unknown){
    return this.sessions.analysisWorkflow(sessionId,action,params)
  }

  get defaultSpaceId(): string { return this.workspaceSpaceId }

  spaceOfSession(sessionId: string): string {
    return this.sessionSpaces.get(sessionId) ?? this.workspaceSpaceId
  }

  workList(spaceId = this.workspaceSpaceId) { return this.sessions.workList(spaceId) }
  workGet(spaceId: string, workId: string, revision?: number) { return this.sessions.workGet(spaceId, workId, revision) }
  workSave(spaceId: string, sessionId: string, input: {workId?: string; title?: string; source?: 'ai' | 'manual'}) {
    return this.sessions.workSave(spaceId, sessionId, input)
  }
  workOpen(spaceId: string, workId: string, revision?: number, sessionId?: string) {
    return this.sessions.workOpen(spaceId, workId, revision, sessionId)
  }

  /** HTTP work/share endpoints use the same Viewer ticket as the WebSocket, so
   * a browser never gets a second ambient credential. */
  async authorizeViewerHttp(sessionId: string, ticket: string | undefined): Promise<boolean> {
    if (!isValidSessionId(sessionId)) return false
    if (isControlSessionId(sessionId)) return await this.managedAccess?.allows(sessionId, ticket) ?? false
    if (!ticket) return !this.requireViewerTicket
    const record = this.tickets.get(ticket)
    return Boolean(record && record.sessionId === sessionId && record.expiresAt > Date.now())
  }

  requiresTicket(sessionId: string): boolean {
    return this.requireViewerTicket || isControlSessionId(sessionId)
  }

  issueViewerTicket(sessionId: string, ttlMs = 8 * 60 * 60 * 1000, grant?: ViewerGrant): string {
    if (!isValidSessionId(sessionId)) throw new TypeError('Invalid sessionId for Viewer ticket')
    if (grant) this.sessionSpaces.set(sessionId, grant.spaceId)
    if (isControlSessionId(sessionId)) {
      if (!this.managedAccess || !grant) throw new Error('Missing managed Viewer authorization')
      return this.managedAccess.issue(sessionId, grant)
    }
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new RangeError('Viewer ticket lifetime must be between 1000ms and 24 hours')
    }
    const now = Date.now()
    for (const [ticket, record] of this.tickets) {
      if (record.expiresAt <= now) this.tickets.delete(ticket)
    }
    if (this.tickets.size >= 1024) throw new Error('Viewer ticket capacity reached')
    const ticket = randomBytes(24).toString('base64url')
    this.tickets.set(ticket, { sessionId, expiresAt: now + ttlMs })
    return ticket
  }

  attach(server: Server): void {
    server.on('upgrade', (request, socket, head) => {
      const deny = (status: number) => { if (!socket.destroyed) socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`) }
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname !== '/viewer') {
        socket.destroy()
        return
      }
      const sessionId = url.searchParams.get('sessionId') ?? 'default'
      if (!isValidSessionId(sessionId)) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      // A pending introspection may outlive the TCP handshake/client.
      void this.isAuthorizedUpgrade(request, sessionId).then(allowed => {
        if (socket.destroyed) return
        if (!allowed) return deny(401)
        this.websocketServer.handleUpgrade(request, socket, head, websocket => {
          this.websocketServer.emit('connection', websocket, request)
        })
      }).catch(() => deny(503))
    })
  }

  async send(
    sessionId: string,
    action: MapToolName,
    params: Record<string, unknown>,
    key?: OperationKey,
  ): Promise<unknown> {
    if (!key) {
      const outcome = this.sessions.execute(sessionId, action, params)
      if (outcome.handled) return outcome.data
      return this.sendToViewer(sessionId, action, params)
    }
    if (!supportsMutationReceipt(action)) throw new Error('This tool does not support mutation receipts')
    const operation = bindMutationOperation(key.operationId, key.expectedMapRevision, action, params)
    const id = JSON.stringify([sessionId, key.operationId])
    const active = this.inFlightOperations.get(id)
    if (active) {
      if (active.fingerprint !== operation.fingerprint)
        throw new Error('Operation ID is pending for a different mutation')
      return active.result
    }
    const replay = this.sessions.checkOperation(sessionId, operation)
    if (replay) return replay
    const result = this.sendToViewer(sessionId, action, params, operation)
    this.inFlightOperations.set(id, { fingerprint: operation.fingerprint, result })
    try { return await result }
    finally { this.inFlightOperations.delete(id) }
  }

  executeMapBatch(sessionId: string, input: MapBatchInput) {
    return this.sessions.executeMapBatch(sessionId, input)
  }

  mutationReceipt(sessionId: string, operationId: string) {
    return this.sessions.mutationReceipt(sessionId, operationId)
  }

  private async sendToViewer(sessionId: string, action: MapToolName, params: Record<string, unknown>, operation?: MutationOperation) {
    const viewer = this.viewers.get(sessionId)
    if (!viewer || viewer.socket.readyState !== WebSocket.OPEN || viewer.awaitingHydration !== undefined) {
      throw new ViewerUnavailableError(`Map Viewer is not connected for session "${sessionId}"`)
    }
    if (operation && !viewer.mutationResult) throw new Error('Operation ID requires a Viewer that supports mutation receipts')
    if (this.pending.size >= 512) throw new Error('Map command queue is full (512 pending commands)')

    const id = 'mcp-' + randomUUID()
    const writes = this.durable && mapToolWrites[action]
    if (writes) this.mutations.set(id, { socket: viewer.socket, ...(operation ? { operation } : {}) })
    try {
      return await this.pending.request(id, viewer.socket, this.timeoutMs,
        () => viewer.socket.send(JSON.stringify({ type: 'command', id, action, params, ...(writes ? { commitResult: true } : {}) })),
        () => new ViewerCommandTimeoutError(`Map command "${action}" timed out after ${this.timeoutMs}ms`))
    } catch (error) {
      const revision = this.mutations.get(id)?.revision
      if (revision !== undefined) throw new Error(`Map mutation committed at revision ${revision}, but the Viewer did not confirm the result. Read the committed state before retrying.`)
      throw error
    } finally { this.mutations.delete(id) }
  }

  review(sid:string,tool:ReviewTool,params:unknown,via:'viewer'|'mcp'){
    return this.sessions.review(sid,tool,params,via)
  }
  getViewerStatuses(): MapViewerStatus[] {
    return [...this.viewers.values()].filter(v => v.awaitingHydration === undefined).map(({ status }) => ({ ...status }))
  }

  getConnectionCounts(): { viewerConnected: number; viewerReady: number } {
    const open = (socket: WebSocket) => socket.readyState === WebSocket.OPEN
    return {
      viewerConnected: [...this.websocketServer.clients].filter(open).length,
      viewerReady: [...this.viewers.values()].filter(viewer => open(viewer.socket) && viewer.awaitingHydration === undefined).length,
    }
  }

  isConnected(sessionId: string): boolean {
    const viewer = this.viewers.get(sessionId)
    return Boolean(viewer && viewer.socket.readyState === WebSocket.OPEN && viewer.awaitingHydration === undefined)
  }

  get durable(): boolean { return this.sessions.durable }

  sessionStatus(sessionId: string) {
    return { durable: this.durable, ...this.sessions.status(sessionId) }
  }

  moveHistory(sessionId:string, direction:'undo'|'redo', expectedRevision?:number, operationId?:string) {
    return this.sessions.moveHistory(sessionId,direction,expectedRevision,operationId)
  }

  // While a snapshot is on the wire, earlier commands may still be queued
  // in the browser. They cannot settle a command or replace the canonical state.
  private sync(sessionId:string, viewer:ViewerConnection): void {
    if (this.viewers.get(sessionId) !== viewer || viewer.socket.readyState !== WebSocket.OPEN) return
    this.pending.rejectClient(viewer.socket,new Error('Map commands interrupted by session resynchronization'))
    try {
      const state = this.sessions.load(sessionId)
      viewer.awaitingHydration = state.revision
      // viewCommit, layerPatch and featurePatch are additive: older Viewers ignore
      // them and keep sending full snapshots, while newer Viewers use each only
      // after seeing its flag.
      viewer.socket.send(JSON.stringify({type:'session_sync',durable:true,review:true,viewCommit:true,layerPatch:true,featurePatch:true,...state,
        ...(this.defaultLayers?{defaultLayers:true}:{})}))
    } catch {
      // The preceding commit may already be durable. Force fresh hydration on
      // reconnect rather than emitting a second, contradictory commit outcome.
      viewer.socket.close(1011,'Session synchronization unavailable')
    }
  }

  close(): Promise<void> {
    this.pending.clear(new ViewerUnavailableError('Runtime is shutting down'))
    this.managedAccess?.close()
    this.tickets.clear()
    this.sessionSpaces.clear()
    for (const socket of this.websocketServer.clients) socket.close(1001, 'Runtime shutting down')
    this.viewers.clear()
    return new Promise(resolve => this.websocketServer.close(() => resolve()))
  }

  private viewerTicket(request: IncomingMessage): string | undefined {
    const offered = request.headers['sec-websocket-protocol']
    const protocols = Array.isArray(offered) ? offered.join(',') : offered ?? ''
    return protocols.split(',').map(value => value.trim())
      .find(value => value.startsWith('ticket.'))?.slice('ticket.'.length)
  }

  private applyViewerEdit(sessionId: string, viewer: ViewerConnection, message: ViewerEditMessage): void {
    if (!this.durable) throw new Error('Session persistence is disabled')
    const { socket } = viewer
    const mutation = this.mutations.get(message.id)
    let outcome: ReturnType<SessionApplication['applyViewerEdit']>
    let receipt: ReturnType<SessionApplication['applyMutationOperation']>['receipt'] | undefined
    try {
      if (viewer.awaitingHydration !== undefined) throw new Error('Session hydration is incomplete')
      if (message.id.startsWith('mcp-') && (!mutation || mutation.socket !== socket ||
        (message.type !== 'session_commit' && message.type !== 'session_layer_patch' &&
          message.type !== 'session_feature_patch'))) {
        throw new Error('Command expired or is not a pending map mutation')
      }
      if (mutation?.operation && (message.type === 'session_commit' || message.type === 'session_layer_patch' ||
        message.type === 'session_feature_patch')) {
        if (mutation.revision !== undefined || !message.commandResult)
          throw new Error('A pending map mutation must include its result with the commit')
        const committed = message.type === 'session_commit'
          ? this.sessions.applyMutationOperation(sessionId, message, mutation.operation, message.commandResult.data)
          : message.type === 'session_layer_patch'
            ? this.sessions.applyLayerPatchOperation(sessionId, message, mutation.operation, message.commandResult.data)
            : this.sessions.applyFeaturePatchOperation(sessionId, message, mutation.operation, message.commandResult.data)
        const { receipt: savedReceipt, ...viewerOutcome } = committed
        receipt = savedReceipt
        outcome = viewerOutcome
      } else {
        outcome = this.sessions.applyViewerEdit(sessionId, message)
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Session storage unavailable'
      this.pending.settle(message.id, socket, { ok: false, error: new Error(reason) })
      socket.send(JSON.stringify({ type: 'session_commit_result', id: message.id, success: false,
        revision: viewer.awaitingHydration ?? this.sessions.status(sessionId)?.revision, error: reason }))
      this.sync(sessionId, viewer)
      return
    }

    // SQLite has committed. The command result is already known on this connection
    // when the Viewer supplied it with the edit. Delivery of a receipt or a new
    // projection cannot change the committed outcome.
    if (mutation) {
      mutation.revision = outcome.revision
      if (message.commandResult) this.pending.settle(message.id, socket, { ok: true, value: receipt ?? message.commandResult.data })
    }
    try {
      socket.send(JSON.stringify({ type: 'session_commit_result', id: message.id, success: true, ...outcome }), error => {
        if (error) socket.close(1011, 'Session receipt unavailable')
      })
    } catch {
      socket.close(1011, 'Session receipt unavailable')
      return
    }
    if (outcome.syncRequired) this.sync(sessionId, viewer)
  }

  private async isAuthorizedUpgrade(request: IncomingMessage, sessionId: string): Promise<boolean> {
    const origin = request.headers.origin
    if (this.gatewayScope ? !this.gatewayScope(request,sessionId)||origin!=='http://'+request.headers.host : this.allowedOrigins && (!origin || !this.allowedOrigins.has(origin))) return false
    const ticket = this.viewerTicket(request)
    if (isControlSessionId(sessionId)) return await this.managedAccess?.allows(sessionId, ticket) ?? false
    if (!ticket) return !this.requireViewerTicket
    const record = this.tickets.get(ticket)
    return Boolean(record && record.sessionId === sessionId && record.expiresAt > Date.now())
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const expectedSessionId = url.searchParams.get('sessionId') ?? 'default'
    if (isControlSessionId(expectedSessionId)) {
      if (!this.managedAccess) { socket.close(1008, 'Managed access unavailable'); return }
      socket.once('close', this.managedAccess.watch(expectedSessionId, this.viewerTicket(request),
        () => socket.close(1008, 'Viewer authorization ended')))
    }
    let sessionId: string | undefined
    let defaultReadPending = false, nextDefaultRead = 0
    socket.on('message', raw => {
      if (socket.readyState !== WebSocket.OPEN) return
      try {
        const message = decodeMessage(raw)
        if (message.type === 'ready') {
          if (message.sessionId !== expectedSessionId) throw new Error('Viewer sessionId does not match its connection URL')
          if (sessionId) throw new Error('Viewer has already sent its handshake')
          if (this.durable && message.persistence !== true) throw new Error('A persistence-capable Viewer is required for this session')
          // A connection may complete its ready handshake after a newer ticket
          // already took over, even if its own HTTP upgrade was authorized.
          if (isControlSessionId(expectedSessionId) && !this.managedAccess?.admit(expectedSessionId, this.viewerTicket(request))) {
            socket.close(1008, 'Viewer ticket is no longer current')
            return
          }
          sessionId = message.sessionId
          const previous = this.viewers.get(sessionId)
          if (previous && previous.socket !== socket) {
            this.pending.rejectClient(previous.socket, new ViewerUnavailableError('Viewer connection was replaced'))
            previous.socket.close(VIEWER_REPLACED_CLOSE_CODE, 'Viewer connection replaced')
          }
          const viewer:ViewerConnection = {
            socket,
            awaitingHydration:undefined,
            mutationResult: message.mutationResult === true,
            status: {
              sessionId,
              connected: true,
              engine: 'openlayers',
              protocolVersion: 1,
              connectedAt: new Date().toISOString(),
            },
          }
          this.viewers.set(sessionId, viewer)
          if (this.durable) this.sync(sessionId,viewer)
          else if (message.persistence) socket.send(JSON.stringify({type:'session_sync',durable:false,revision:0,snapshot:null,
            ...(this.defaultLayers?{defaultLayers:true}:{})}))
          return
        }

        const viewer = this.viewers.get(expectedSessionId)
        if (!sessionId || !viewer || viewer.socket !== socket) throw new Error('Viewer is not the active session connection')
        if(message.type==='edit_review'){
          try{
            if(!this.durable||viewer.awaitingHydration!==undefined)throw new Error('审核需要完成会话同步')
            const data=this.review(sessionId,message.tool,message.params,'viewer')
            socket.send(JSON.stringify({type:'edit_review_result',id:message.id,success:true,data}))
          }catch(error){socket.send(JSON.stringify({type:'edit_review_result',id:message.id,success:false,error:error instanceof Error?error.message:'审核失败'}))}
          return
        }
        if (message.type === 'default_layers_read') {
          if (defaultReadPending || Date.now() < nextDefaultRead) return
          defaultReadPending = true
          nextDefaultRead = Date.now() + 750
          const active = () => this.viewers.get(expectedSessionId) === viewer && socket.readyState === WebSocket.OPEN
          const read = this.defaultLayers?.read(expectedSessionId) ?? Promise.resolve({mode:'none',revision:null,tree:null})
          void read.then(manifest => {
            if (!active()) return  // a slow read must not reach a replaced/revoked viewer
            const unchanged = manifest.revision !== null && manifest.revision === message.revision
            socket.send(JSON.stringify(unchanged ? {type:'default_layers',mode:manifest.mode,revision:manifest.revision,unchanged:true} :
              {type:'default_layers',...manifest}))
          }).catch((e:unknown) => {
            const discard = e instanceof ControlError && [401,403,404].includes(e.status)
            if (active()) socket.send(JSON.stringify({type:'default_layers_error',discard,error:'Default layer configuration unavailable'}))
          }).finally(() => { defaultReadPending = false })
          return
        }
        if (message.type === 'session_hydrated') {
          if (!this.durable) throw new Error('Session persistence is disabled')
          // An earlier restore may finish after a newer sync was already sent.
          if (message.revision === viewer.awaitingHydration) viewer.awaitingHydration = undefined
          return
        }
        if (message.type === 'session_commit' || message.type === 'session_view_commit' ||
          message.type === 'session_layer_patch' || message.type === 'session_feature_patch' ||
          message.type === 'session_history') {
          this.applyViewerEdit(sessionId, viewer, message)
          return
        }

        if (message.type === 'result') {
          const mutation = this.mutations.get(message.id)
          if (message.result.success && mutation?.socket === socket && mutation.revision === undefined) {
            this.pending.settle(message.id,socket,{ok:false,error:new Error('Viewer acknowledged a map mutation without committing it')})
            this.sync(sessionId,viewer)
            return
          }
          if (viewer.awaitingHydration !== undefined) return
          this.pending.settle(message.id, socket, message.result.success
            ? { ok: true, value: message.result.data }
            : { ok: false, error: new Error(message.result.error || 'Map command failed') })
          return
        }

      } catch (error) {
        // JSON parser errors may quote the incoming document. Keep close
        // reasons free of map content and do not exceed the 123-byte wire limit.
        const reason = error instanceof SyntaxError ? 'Malformed Viewer message' : error instanceof Error ? error.message : 'Invalid Viewer message'
        socket.close(1008, /^[\x20-\x7e]{1,120}$/.test(reason) ? reason : 'Invalid Viewer message')
      }
    })

    socket.on('close', () => {
      if (sessionId && this.viewers.get(sessionId)?.socket === socket) this.viewers.delete(sessionId)
      this.pending.rejectClient(socket, new ViewerUnavailableError('Map Viewer disconnected'))
    })
    socket.on('error', () => {
      this.pending.rejectClient(socket, new ViewerUnavailableError('Map Viewer socket failed'))
    })

  }

}

