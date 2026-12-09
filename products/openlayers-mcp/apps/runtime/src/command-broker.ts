import type {AnalysisWorkflowTool} from '@openlayers-mcp/contracts'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { isSpatialAnalysisTool, needsSavedSession, mapToolWrites, MCP_LAYER_EXPORT_BYTES, type MapCommandResult, type MapToolName, type MapViewerStatus } from '@openlayers-mcp/contracts'
import { isValidSessionId, runSpatialAnalysis, prepareSpatialResult, diagnoseTopology } from '@openlayers-mcp/core'
import { ControlError, isControlSessionId, PendingAcks, VIEWER_REPLACED_CLOSE_CODE } from '@mcp-suite/map-connection/server'

import type { ManagedViewerAccess, ViewerGrant } from '@mcp-suite/map-connection/viewer-access'
import type { SessionStore } from './session-store.js'
import {reviewSchemas,type ReviewTool} from '../../../packages/local-review/src/ledger.js'
import type { DefaultLayerProvider } from './default-layers.js'

interface ViewerConnection {
  socket: WebSocket
  status: MapViewerStatus
  awaitingHydration: number | undefined
}

interface ViewerReadyMessage {
  type: 'ready'
  sessionId: string
  engine: 'openlayers'
  protocolVersion: 1
  persistence?: true
}

interface ViewerResultMessage {
  type: 'result'
  id: string
  result: MapCommandResult
}

type ViewerMessage = ViewerReadyMessage | ViewerResultMessage
| {type:'default_layers_read'; revision?: string}
| {type:'edit_review';id:string;tool:ReviewTool;params:unknown}
| {type:'session_hydrated';revision:number}
| {type:'session_commit';id:string;baseRevision:number;snapshot:unknown}
| {type:'session_history';id:string;baseRevision:number;direction:'undo'|'redo'}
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
  if ((message.type === 'session_commit' || message.type === 'session_history') &&
    typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 &&
    Number.isSafeInteger(message.baseRevision) && Number(message.baseRevision) >= 0 &&
    (message.type === 'session_commit' || message.direction === 'undo' || message.direction === 'redo')) {
    return message as unknown as ViewerMessage
  }
  if (message.type === 'event' && typeof message.event === 'string') {
    return message as unknown as ViewerMessage
  }
  throw new TypeError('Unknown Viewer message type')
}

export class ViewerUnavailableError extends Error {}
export class ViewerCommandTimeoutError extends Error {}

function publicStoreError(error:unknown): Error {
  // Keep product validation/CAS errors actionable, never send SQL, filesystem
  // paths or SQLite driver messages over MCP / WebSocket.
  if (error instanceof Error && 'code' in error &&
    ['INVALID_REVIEW','INVALID_SNAPSHOT','INVALID_COMMIT','INVALID_QUERY','REVISION_CONFLICT','COMMIT_ID_REUSE','NO_HISTORY'].includes(String(error.code))) return error
  return new Error('Session storage unavailable')
}

export class MapCommandBroker {
  private readonly websocketServer = new WebSocketServer({ noServer: true, maxPayload: 34 * 1024 * 1024 })
  private readonly viewers = new Map<string, ViewerConnection>()
  private readonly pending = new PendingAcks<WebSocket, unknown>(512)
  private readonly mutations = new Map<string,{socket:WebSocket; revision?:number}>()
  private readonly store: SessionStore | undefined
  private readonly defaultLayers: DefaultLayerProvider | undefined
  private readonly managedAccess: ManagedViewerAccess | undefined
  private readonly timeoutMs: number
  private readonly requireViewerTicket: boolean
  private readonly allowedOrigins: Set<string> | undefined
  private readonly tickets = new Map<string, { sessionId: string; expiresAt: number }>()

  constructor(options: {
    store?: SessionStore | undefined
    defaultLayers?: DefaultLayerProvider
    managedAccess?: ManagedViewerAccess | undefined
    timeoutMs?: number
    requireViewerTicket?: boolean
    allowedOrigins?: string[]
  } = {}) {
    this.store = options.store
    this.defaultLayers = options.defaultLayers
    this.managedAccess = options.managedAccess
    this.timeoutMs = options.timeoutMs ?? 10_000
    this.requireViewerTicket = options.requireViewerTicket ?? false
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : undefined
    this.websocketServer.on('connection', (socket, request) => this.handleConnection(socket, request))
  }

  analysisWorkflow(sessionId:string,action:AnalysisWorkflowTool,params:unknown){
    if(!this.store)throw new Error('Analysis workflows require SQLite persistence')
    return this.store.analysisWorkflow(sessionId,action,params)
  }

  requiresTicket(sessionId: string): boolean {
    return this.requireViewerTicket || isControlSessionId(sessionId)
  }

  issueViewerTicket(sessionId: string, ttlMs = 8 * 60 * 60 * 1000, grant?: ViewerGrant): string {
    if (!isValidSessionId(sessionId)) throw new TypeError('Invalid sessionId for Viewer ticket')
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
  ): Promise<unknown> {
    const viewer = this.viewers.get(sessionId)
    // P5 uses this authenticated MCP session's committed data, regardless of any
    // open Viewer. Never forward these operations as an optimistic browser write.
    if (needsSavedSession(action) && !this.store) throw new Error('This tool requires SQLite session persistence')
    if (action === 'query_saved_features') return this.useStore(s => s.querySavedFeatures(sessionId,params))
    if (action === 'aggregate_saved_features') return this.useStore(s => s.aggregateSavedFeatures(sessionId,params))
    if (action === 'save_analysis_layer') {
      const state = this.useStore(s => s.load(sessionId))
      const result = prepareSpatialResult(state.snapshot,state.revision,params)
      if (!result.snapshot) return result.outcome
      const snapshot = result.snapshot
      const committed = this.useStore(s => s.commit(sessionId,state.revision,'analysis-'+randomUUID(),snapshot))
      // Success means committed on disk, not that a particular Viewer has rendered.
      if (viewer?.socket.readyState === WebSocket.OPEN) this.sync(sessionId,viewer)
      return {...result.outcome,revision:committed.revision}
    }
    if (action === 'validate_feature_topology') return diagnoseTopology(params.geometry)
    // Never return an optimistic Viewer layer list or export an uncommitted edit.
    if (this.store && (action === 'list_layers' || action === 'export_layer_geojson' || isSpatialAnalysisTool(action))) {
      const layers = this.useStore(s => s.load(sessionId)).snapshot?.layers ?? []
      if (action === 'list_layers') return layers.map(({id,name,type,visible,data,opacity,sourceId,style}) =>
        ({id,name,type,visible,featureCount:type==='remote-vector' ? null : data.features.length,
          ...(type==='remote-vector' ? {viewport:{state:'unavailable',count:null}} : {}),
          ...(opacity === undefined ? {} : {opacity}), ...(sourceId === undefined ? {} : {sourceId}),
          ...(style.fieldStyle === undefined ? {} : {fieldStyle:style.fieldStyle})}))
      if (isSpatialAnalysisTool(action)) return runSpatialAnalysis(action,params,id => {
        const layer = layers.find(row => row.id === id)
        if (layer?.type === 'remote-vector') throw new Error('Remote WFS features are not stored; analysis requires a complete local vector layer')
        if (layer?.type === 'raster') throw new Error('Spatial analysis requires a vector layer')
        return layer?.data
      })
      const layer = layers.find(layer => layer.id === params.id)
      if (!layer) throw new Error('Layer not found: ' + params.id)
      if (layer.type === 'remote-vector') throw new Error('Cannot export an entire remote WFS layer: only the current viewport is loaded in the Viewer')
      if (layer.type === 'raster') throw new Error('GeoJSON export requires a vector layer')
      if (Buffer.byteLength(JSON.stringify(layer.data)) > MCP_LAYER_EXPORT_BYTES) throw new Error('Layer export exceeds the 1 MiB MCP limit; use Viewer download')
      return layer.data
    }
    if (!viewer || viewer.socket.readyState !== WebSocket.OPEN || viewer.awaitingHydration !== undefined) {
      throw new ViewerUnavailableError(`Map Viewer is not connected for session "${sessionId}"`)
    }
    if (this.pending.size >= 512) throw new Error('Map command queue is full (512 pending commands)')

    const id = 'mcp-' + randomUUID()
    if (this.store && mapToolWrites[action]) this.mutations.set(id,{socket:viewer.socket})
    try {
      return await this.pending.request(id, viewer.socket, this.timeoutMs,
        () => viewer.socket.send(JSON.stringify({ type: 'command', id, action, params })),
        () => new ViewerCommandTimeoutError(`Map command "${action}" timed out after ${this.timeoutMs}ms`))
    } catch (error) {
      const revision = this.mutations.get(id)?.revision
      if (revision !== undefined) throw new Error(`Map mutation committed at revision ${revision}, but the Viewer did not confirm the result. Read the committed state before retrying.`)
      throw error
    } finally { this.mutations.delete(id) }
  }

  review(sid:string,tool:ReviewTool,params:unknown,via:'viewer'|'mcp'){
    const data=this.useStore(s=>s.review(sid,tool,params,via)) as Record<string,unknown>
    if(tool==='transition_edit_review'&&data.replayed!==true&&(data.status==='approved'||data.status==='reverted')){
      const v=this.viewers.get(sid)
      // Queue the new snapshot after the response when this was a Viewer review RPC.
      if(v)queueMicrotask(()=>{if(this.viewers.get(sid)===v&&v.socket.readyState===WebSocket.OPEN)this.sync(sid,v)})
    }
    return data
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

  get durable(): boolean { return Boolean(this.store) }

  private useStore<T>(fn:(store:SessionStore)=>T):T {
    if (!this.store) throw new Error('Session persistence is not enabled')
    try { return fn(this.store) } catch (error) { throw publicStoreError(error) }
  }

  sessionStatus(sessionId: string) {
    return this.store ? {durable:true, ...this.useStore(s => s.status(sessionId))} : {durable:false}
  }

  moveHistory(sessionId:string, direction:'undo'|'redo', expectedRevision?:number, operationId?:string) {
    const result = this.useStore(s => s.moveHistory(sessionId,expectedRevision ?? s.status(sessionId).revision,
      operationId ?? randomUUID(),direction))
    const viewer = this.viewers.get(sessionId)
    if (!result.replayed && viewer && viewer.socket.readyState === WebSocket.OPEN) this.sync(sessionId,viewer)
    return result
  }

  // While a snapshot is on the wire, earlier commands may still be queued
  // in the browser. They cannot settle a command or replace the canonical state.
  private sync(sessionId:string, viewer:ViewerConnection): void {
    this.pending.rejectClient(viewer.socket,new Error('Map commands interrupted by session resynchronization'))
    try {
      const state = this.useStore(s => s.load(sessionId))
      viewer.awaitingHydration = state.revision
      viewer.socket.send(JSON.stringify({type:'session_sync',durable:true,review:true,...state,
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

  private async isAuthorizedUpgrade(request: IncomingMessage, sessionId: string): Promise<boolean> {
    const origin = request.headers.origin
    if (this.allowedOrigins && (!origin || !this.allowedOrigins.has(origin))) return false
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
          if (this.store && message.persistence !== true) throw new Error('A persistence-capable Viewer is required for this session')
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
            status: {
              sessionId,
              connected: true,
              engine: 'openlayers',
              protocolVersion: 1,
              connectedAt: new Date().toISOString(),
            },
          }
          this.viewers.set(sessionId, viewer)
          if (this.store) this.sync(sessionId,viewer)
          else if (message.persistence) socket.send(JSON.stringify({type:'session_sync',durable:false,revision:0,snapshot:null,
            ...(this.defaultLayers?{defaultLayers:true}:{})}))
          return
        }

        const viewer = this.viewers.get(expectedSessionId)
        if (!sessionId || !viewer || viewer.socket !== socket) throw new Error('Viewer is not the active session connection')
        if(message.type==='edit_review'){
          try{
            if(!this.store||viewer.awaitingHydration!==undefined)throw new Error('审核需要完成会话同步')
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
          if (!this.store) throw new Error('Session persistence is disabled')
          // An earlier restore may finish after a newer sync was already sent.
          if (message.revision === viewer.awaitingHydration) viewer.awaitingHydration = undefined
          return
        }
        if (message.type === 'session_commit' || message.type === 'session_history') {
          if (!this.store) throw new Error('Session persistence is disabled')
          const mutation = this.mutations.get(message.id)
          try {
            if (viewer.awaitingHydration !== undefined) throw new Error('Session hydration is incomplete')
            if (message.id.startsWith('mcp-') && (!mutation || mutation.socket !== socket || message.type !== 'session_commit')) {
              throw new Error('Command expired or is not a pending map mutation')
            }
            const outcome = message.type === 'session_commit'
              ? this.store.commit(sessionId,message.baseRevision,message.id,message.snapshot)
              : this.store.moveHistory(sessionId,message.baseRevision,message.id,message.direction)
            if (mutation) mutation.revision = outcome.revision
            const syncRequired = message.type === 'session_history' ||
              (outcome.replayed && this.store.status(sessionId).revision !== outcome.revision)
            socket.send(JSON.stringify({type:'session_commit_result',id:message.id,success:true,...outcome,syncRequired}))
            if (syncRequired) this.sync(sessionId,viewer)
          } catch (error) {
            // Expose only expected CAS/validation errors, not host paths or SQL.
            const reason = error instanceof Error && ['Session hydration is incomplete','Command expired or is not a pending map mutation'].includes(error.message)
              ? error.message : publicStoreError(error).message
            this.pending.settle(message.id,socket,{ok:false,error:new Error(reason)})
            socket.send(JSON.stringify({type:'session_commit_result',id:message.id,success:false,revision:viewer.awaitingHydration ?? this.useStore(s => s.status(expectedSessionId)).revision,error:reason}))
            this.sync(sessionId,viewer)
          }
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

