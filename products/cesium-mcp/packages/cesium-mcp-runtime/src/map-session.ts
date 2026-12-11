import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'

import type { BrowserSessionEvent } from './browser-protocol.js'
import type { MapSessionPersistence } from './map-session-persistence.js'
import { MAP_SESSION_ID_PATTERN } from './map-session-id.js'

const DEFAULT_RECENT_EVENT_LIMIT = 100
const MAX_APPLIED_EVENT_IDS = 256
export const DEFAULT_RECENT_EVENT_BYTE_LIMIT = 512 * 1024
export const DEFAULT_MAP_NOTE_LIMIT = 256
export const DEFAULT_MAP_ASSET_SUMMARY_LIMIT = 128
export const DEFAULT_MAP_LAYER_LIMIT = 256
export const DEFAULT_MAP_SESSION_LIMIT = 4096
export const DEFAULT_SCENE_CHECKPOINT_LIMIT = 32
export const DEFAULT_SCENE_HISTORY_TTL_MS = 90 * 24 * 60 * 60 * 1000
export const MAX_SELECTION_POLYGON_POINTS = 10_000
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000

export class MapSessionCapacityError extends Error {}
export class MapSessionVersionConflictError extends Error {}
export class SceneCheckpointNotFoundError extends Error {}
export class SceneCheckpointLimitError extends MapSessionCapacityError {}

const sessionIdSchema = z.string().regex(MAP_SESSION_ID_PATTERN, 'Invalid map session id')
const selectionIdSchema = z.string().min(1).max(128)
const interactionIdSchema = z.string().min(1).max(128)
const coordinateSchema = z.tuple([z.number(), z.number()])

const bboxSelectionSchema = z.object({
  selectionId: selectionIdSchema.optional(),
  interactionId: interactionIdSchema.optional(),
  kind: z.literal('bbox'),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  bufferMeters: z.number().nonnegative().optional(),
})

const polygonSelectionSchema = z.object({
  selectionId: selectionIdSchema.optional(),
  interactionId: interactionIdSchema.optional(),
  kind: z.literal('polygon'),
  polygon: z.array(coordinateSchema).min(3).max(MAX_SELECTION_POLYGON_POINTS),
  bufferMeters: z.number().nonnegative().optional(),
})

const selectionEventSchema = z.discriminatedUnion('kind', [
  bboxSelectionSchema,
  polygonSelectionSchema,
])

const noteEventSchema = z.object({
  noteId: z.string().min(1).max(128).optional(),
  text: z.string().trim().min(1).max(4000),
  selectionId: selectionIdSchema.nullable().optional(),
  assetId: z.string().min(1).max(256).optional(),
  layerId: z.string().min(1).max(256).optional(),
  anchor: coordinateSchema.optional(),
})

const noteDeletedEventSchema = z.object({
  noteId: z.string().min(1).max(128),
})

const assetEventSchema = z.object({
  assetId: z.string().min(1).max(256),
  name: z.string().max(512).optional(),
  format: z.string().max(64).optional(),
}).passthrough()

const viewChangedEventSchema = z.object({
  longitude: z.number(),
  latitude: z.number(),
  height: z.number(),
  heading: z.number(),
  pitch: z.number(),
  roll: z.number(),
  sceneMode: z.enum(['2D', '3D']).optional(),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
})

const layerAddedEventSchema = z.object({
  layerId: z.string().min(1).max(256),
  name: z.string().optional(),
  type: z.string().optional(),
  visible: z.boolean().optional(),
  color: z.string().optional(),
  dataRefId: z.string().optional(),
  style: z.record(z.string(), z.unknown()).optional(),
  labelField: z.string().optional(),
  labelStyle: z.record(z.string(), z.unknown()).optional(),
  cluster: z.object({
    enabled: z.boolean().optional(),
    pixelRange: z.number().optional(),
    minimumClusterSize: z.number().int().optional(),
  }).optional(),
  loadOptions: z.object({
    style: z.record(z.string(), z.unknown()).optional(),
    labelField: z.string().optional(),
    labelStyle: z.record(z.string(), z.unknown()).optional(),
    restoreAction: z.string().min(1).max(64).optional(),
    restoreParams: z.record(z.string(), z.unknown()).optional(),
    cluster: z.object({
      enabled: z.boolean().optional(),
      pixelRange: z.number().optional(),
      minimumClusterSize: z.number().int().optional(),
    }).optional(),
  }).optional(),
})

const layerVisibilityEventSchema = z.object({
  layerId: z.string().min(1).max(256),
  visible: z.boolean(),
})

const layerStyleEventSchema = z.object({
  layerId: z.string().min(1).max(256),
  style: z.record(z.string(), z.unknown()),
})

const layerRemovedEventSchema = z.object({
  layerId: z.string().min(1).max(256),
})

const mapSelectionStateSchema = z.discriminatedUnion('kind', [
  z.object({
    id: selectionIdSchema,
    interactionId: interactionIdSchema.optional(),
    kind: z.literal('bbox'),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    bufferMeters: z.number().nonnegative().optional(),
    revision: z.number().int().nonnegative(),
    updatedAt: z.string().datetime(),
  }),
  z.object({
    id: selectionIdSchema,
    interactionId: interactionIdSchema.optional(),
    kind: z.literal('polygon'),
    polygon: z.array(coordinateSchema).min(3).max(MAX_SELECTION_POLYGON_POINTS),
    bufferMeters: z.number().nonnegative().optional(),
    revision: z.number().int().nonnegative(),
    updatedAt: z.string().datetime(),
  }),
])

const mapNoteStateSchema = z.object({
  id: z.string().min(1).max(128),
  text: z.string().max(4000),
  selectionId: selectionIdSchema.optional(),
  assetId: z.string().min(1).max(256).optional(),
  layerId: z.string().min(1).max(256).optional(),
  anchor: coordinateSchema.optional(),
  mapRevision: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  source: z.literal('user'),
})

const mapAssetSummaryStateSchema = z.object({
  assetId: z.string().min(1).max(256),
  name: z.string().max(512).optional(),
  format: z.string().max(64).optional(),
}).passthrough()

const sessionLayerStateSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().optional(),
  type: z.string().optional(),
  visible: z.boolean().optional(),
  color: z.string().optional(),
  dataRefId: z.string().optional(),
  lastGeometryEdit: z.object({
    requestId: z.string().min(10).max(80),
    fromAssetId: z.string().min(1).max(256),
  }).optional(),
  style: z.record(z.string(), z.unknown()).optional(),
  labelField: z.string().optional(),
  labelStyle: z.record(z.string(), z.unknown()).optional(),
  cluster: z.object({
    enabled: z.boolean().optional(),
    pixelRange: z.number().optional(),
    minimumClusterSize: z.number().int().optional(),
  }).optional(),
  loadOptions: z.object({
    style: z.record(z.string(), z.unknown()).optional(),
    labelField: z.string().optional(),
    labelStyle: z.record(z.string(), z.unknown()).optional(),
    restoreAction: z.string().min(1).max(64).optional(),
    restoreParams: z.record(z.string(), z.unknown()).optional(),
    cluster: z.object({
      enabled: z.boolean().optional(),
      pixelRange: z.number().optional(),
      minimumClusterSize: z.number().int().optional(),
    }).optional(),
  }).optional(),
})

const mapViewStateSchema = z.object({
  longitude: z.number(),
  latitude: z.number(),
  height: z.number(),
  heading: z.number(),
  pitch: z.number(),
  roll: z.number(),
  sceneMode: z.enum(['2D', '3D']).optional(),
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
})

/** Only deterministic, replayable Cesium Entity commands are stored here.
 * Runtime-issued stable entity IDs are required; the input arguments are
 * bounded and validated by the canonical MCP tool contract. */
const entityIntentSchema = z.object({
  entityId: z.string().min(1).max(256),
  layerId: z.string().min(1).max(256),
  action: z.enum(['addMarker', 'addPolyline', 'addPolygon', 'addModel']),
  createParams: z.record(z.string(), z.unknown()),
  updateParams: z.record(z.string(), z.unknown()).optional(),
})
export type SceneEntityIntent = z.infer<typeof entityIntentSchema>

const checkpointIdSchema = z.string().regex(/^scene_[a-f0-9-]{36}$/)
const checkpointStateSchema = z.object({
  layers: z.array(sessionLayerStateSchema),
  entities: z.array(entityIntentSchema).optional(),
  assets: z.array(mapAssetSummaryStateSchema),
  notes: z.array(mapNoteStateSchema),
  selection: mapSelectionStateSchema.optional(),
  lastView: mapViewStateSchema.optional(),
})
const sceneCheckpointSchema = z.object({
  id: checkpointIdSchema,
  label: z.string().trim().min(1).max(120),
  createdAt: z.string().datetime(),
  sourceRevision: z.number().int().nonnegative(),
  parentId: checkpointIdSchema.optional(),
  runId: z.string().trim().min(1).max(128).optional(),
  messageId: z.string().trim().min(1).max(128).optional(),
  state: checkpointStateSchema,
})
export type SceneCheckpoint = z.infer<typeof sceneCheckpointSchema>
export type SceneCheckpointSummary = Omit<SceneCheckpoint, 'state'> & { layerCount: number }
export interface CreateSceneCheckpointInput {
  label?: string
  runId?: string
  messageId?: string
  expectedRevision?: number
}

const mapInteractionStateSchema = z.object({
  interactionId: interactionIdSchema,
  type: z.literal('select-area'),
  mode: z.enum(['bbox', 'polygon']),
  prompt: z.string().max(500).optional(),
  status: z.enum(['pending', 'completed', 'failed']),
  completedSelectionId: selectionIdSchema.optional(),
  error: z.string().optional(),
  revision: z.number().int().nonnegative(),
  requestedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
})

const mapSessionEventRecordSchema = z.object({
  eventId: z.string().min(1).max(128),
  type: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()),
  revision: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
})

const persistedMapSessionStateSchema = z.object({
  sessionId: sessionIdSchema,
  revision: z.number().int().nonnegative(),
  connected: z.boolean(),
  selection: mapSelectionStateSchema.optional(),
  notes: z.array(mapNoteStateSchema),
  assets: z.array(mapAssetSummaryStateSchema),
  layers: z.array(sessionLayerStateSchema),
  entities: z.array(entityIntentSchema).optional(),
  lastView: mapViewStateSchema.optional(),
  interaction: mapInteractionStateSchema.optional(),
  checkpoints: z.array(sceneCheckpointSchema).optional(),
  activeParentCheckpointId: checkpointIdSchema.optional(),
  recentEvents: z.array(mapSessionEventRecordSchema),
  appliedEventIds: z.array(z.string().min(1).max(128)).max(MAX_APPLIED_EVENT_IDS).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export interface MapSelection {
  id: string
  interactionId?: string
  kind: 'bbox' | 'polygon'
  bbox?: [number, number, number, number]
  polygon?: [number, number][]
  bufferMeters?: number
  revision: number
  updatedAt: string
}

export interface MapNote {
  id: string
  text: string
  selectionId?: string
  assetId?: string
  layerId?: string
  anchor?: [number, number]
  mapRevision: number
  createdAt: string
  source: 'user'
}

export interface MapAssetSummary {
  assetId: string
  name?: string
  format?: string
  [key: string]: unknown
}

export interface SessionLayerState {
  id: string
  name?: string
  type?: string
  visible?: boolean
  color?: string
  dataRefId?: string
  lastGeometryEdit?: { requestId: string; fromAssetId: string }
  style?: Record<string, unknown>
  labelField?: string
  labelStyle?: Record<string, unknown>
  cluster?: {
    enabled?: boolean
    pixelRange?: number
    minimumClusterSize?: number
  }
  loadOptions?: {
    style?: Record<string, unknown>
    labelField?: string
    labelStyle?: Record<string, unknown>
    restoreAction?: string
    restoreParams?: Record<string, unknown>
    cluster?: {
      enabled?: boolean
      pixelRange?: number
      minimumClusterSize?: number
    }
  }
}

export interface MapViewState {
  longitude: number
  latitude: number
  height: number
  heading: number
  pitch: number
  roll: number
  sceneMode?: '2D' | '3D'
  bounds?: [number, number, number, number]
}

export interface MapInteractionState {
  interactionId: string
  type: 'select-area'
  mode: 'bbox' | 'polygon'
  prompt?: string
  status: 'pending' | 'completed' | 'failed'
  completedSelectionId?: string
  error?: string
  revision: number
  requestedAt: string
  completedAt?: string
}

export interface MapSessionEventRecord {
  eventId: string
  type: string
  payload: Record<string, unknown>
  revision: number
  createdAt: string
}

export interface MapSessionState {
  sessionId: string
  revision: number
  connected: boolean
  selection?: MapSelection
  notes: MapNote[]
  assets: MapAssetSummary[]
  layers: SessionLayerState[]
  entities?: SceneEntityIntent[]
  lastView?: MapViewState
  interaction?: MapInteractionState
  checkpoints?: SceneCheckpoint[]
  activeParentCheckpointId?: string
  recentEvents: MapSessionEventRecord[]
  /** Bounded, persisted event ACK deduplication window. Not part of the public GIS context. */
  appliedEventIds?: string[]
  createdAt: string
  updatedAt: string
}

export interface RequestMapInteractionInput {
  type: 'select-area'
  mode: 'bbox' | 'polygon'
  prompt?: string
}

export interface MapSessionManagerOptions {
  recentEventLimit?: number
  recentEventByteLimit?: number
  noteLimit?: number
  assetLimit?: number
  layerLimit?: number
  checkpointLimit?: number
  maxSessions?: number
  ttlMs?: number
  historyTtlMs?: number
  now?: () => number
  persistence?: MapSessionPersistence
  onSessionDeleted?: (sessionId: string) => void
  onSessionDeleteError?: (sessionId: string, error: unknown) => void
}

interface SessionEntry {
  state: MapSessionState
  lastTouchedAt: number
}

function clone<T>(value: T): T {
  return structuredClone(value)
}

function mergeLayerStyle(
  previous: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = previous ? clone(previous) : {}
  for (const [key, value] of Object.entries(next)) {
    const previousValue = merged[key]
    if (
      typeof previousValue === 'object'
      && previousValue !== null
      && !Array.isArray(previousValue)
      && typeof value === 'object'
      && value !== null
      && !Array.isArray(value)
    ) {
      merged[key] = {
        ...(previousValue as Record<string, unknown>),
        ...(clone(value) as Record<string, unknown>),
      }
    } else {
      merged[key] = clone(value)
    }
  }
  return merged
}

function issueMessage(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.join('.') || 'payload'} ${issue.message}`)
    .join('; ')
}

function serializedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength
}

function trimRecentEvents(
  events: MapSessionEventRecord[],
  countLimit: number,
  byteLimit: number,
): void {
  if (events.length > countLimit) {
    events.splice(0, events.length - countLimit)
  }
  let totalBytes = events.reduce((total, event) => total + serializedByteLength(event), 0)
  while (events.length > 1 && totalBytes > byteLimit) {
    totalBytes -= serializedByteLength(events[0]!)
    events.shift()
  }
}

export class MapSessionManager {
  private readonly recentEventLimit: number
  private readonly recentEventByteLimit: number
  private readonly noteLimit: number
  private readonly assetLimit: number
  private readonly layerLimit: number
  private readonly checkpointLimit: number
  private readonly maxSessions: number
  private readonly ttlMs: number
  private readonly historyTtlMs: number
  private readonly now: () => number
  private readonly persistence?: MapSessionPersistence
  private readonly onSessionDeleted?: (sessionId: string) => void
  private readonly onSessionDeleteError?: (sessionId: string, error: unknown) => void
  private readonly sessions = new Map<string, SessionEntry>()
  private interactionCounter = 0

  constructor(options: MapSessionManagerOptions = {}) {
    this.recentEventLimit = options.recentEventLimit ?? DEFAULT_RECENT_EVENT_LIMIT
    this.recentEventByteLimit = options.recentEventByteLimit ?? DEFAULT_RECENT_EVENT_BYTE_LIMIT
    this.noteLimit = options.noteLimit ?? DEFAULT_MAP_NOTE_LIMIT
    this.assetLimit = options.assetLimit ?? DEFAULT_MAP_ASSET_SUMMARY_LIMIT
    this.layerLimit = options.layerLimit ?? DEFAULT_MAP_LAYER_LIMIT
    this.checkpointLimit = options.checkpointLimit ?? DEFAULT_SCENE_CHECKPOINT_LIMIT
    this.maxSessions = options.maxSessions ?? DEFAULT_MAP_SESSION_LIMIT
    this.ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS
    this.historyTtlMs = options.historyTtlMs ?? DEFAULT_SCENE_HISTORY_TTL_MS
    this.now = options.now ?? Date.now
    this.persistence = options.persistence
    this.onSessionDeleted = options.onSessionDeleted
    this.onSessionDeleteError = options.onSessionDeleteError

    if (!Number.isInteger(this.recentEventLimit) || this.recentEventLimit < 1) {
      throw new Error('recentEventLimit must be a positive integer')
    }
    if (!Number.isSafeInteger(this.recentEventByteLimit) || this.recentEventByteLimit < 1) {
      throw new Error('recentEventByteLimit must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.noteLimit) || this.noteLimit < 1) {
      throw new Error('noteLimit must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.assetLimit) || this.assetLimit < 1) {
      throw new Error('assetLimit must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.checkpointLimit) || this.checkpointLimit < 1 || this.checkpointLimit > 256) {
      throw new Error('checkpointLimit must be between 1 and 256')
    }
    if (!Number.isSafeInteger(this.layerLimit) || this.layerLimit < 1) {
      throw new Error('layerLimit must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1) {
      throw new Error('maxSessions must be a positive safe integer')
    }
    if (!Number.isFinite(this.ttlMs) || this.ttlMs < 0) {
      throw new Error('ttlMs must be a non-negative number')
    }
    if (!Number.isFinite(this.historyTtlMs) || this.historyTtlMs < 0) {
      throw new Error('historyTtlMs must be a non-negative number')
    }

    this.restorePersistedSessions()
  }

  private checkpointState(state: MapSessionState): SceneCheckpoint['state'] {
    return checkpointStateSchema.parse({
      layers: state.layers,
      entities: state.entities ?? [],
      assets: state.assets,
      notes: state.notes,
      ...(state.selection ? { selection: state.selection } : {}),
      ...(state.lastView ? { lastView: state.lastView } : {}),
    })
  }

  sceneFingerprint(sessionId: string): string | undefined {
    const state = this.get(sessionId)
    if (!state) return undefined
    return createHash('sha256').update(JSON.stringify(this.checkpointState(state))).digest('hex')
  }

  listSceneCheckpoints(sessionId: string): SceneCheckpointSummary[] {
    const state = this.get(sessionId)
    return (state?.checkpoints ?? []).map(({ state: snapshot, ...checkpoint }) => ({
      ...checkpoint, layerCount: snapshot.layers.length,
    }))
  }

  getSceneCheckpoint(sessionId: string, checkpointId: string): SceneCheckpoint | undefined {
    const state = this.get(sessionId)
    return state?.checkpoints?.find(checkpoint => checkpoint.id === checkpointId)
  }

  /** A chat turn is committed explicitly by its caller; tool mutations alone
   * never produce a historical version. Identical runId is idempotent. */
  createSceneCheckpoint(sessionId: string, input: CreateSceneCheckpointInput = {}): SceneCheckpoint {
    const entry = this.ensure(sessionId)
    const runId = input.runId?.trim()
    const existing = runId ? entry.state.checkpoints?.find(item => item.runId === runId) : undefined
    if (existing) return clone(existing)
    if (input.expectedRevision !== undefined && input.expectedRevision !== entry.state.revision) {
      throw new MapSessionVersionConflictError('Session changed before checkpoint creation')
    }
    const checkpoints = entry.state.checkpoints ?? []
    if (checkpoints.length >= this.checkpointLimit) {
      throw new SceneCheckpointLimitError(`Scene checkpoint limit reached (${this.checkpointLimit})`)
    }
    const number = checkpoints.length + 1
    const parentId = entry.state.activeParentCheckpointId ?? checkpoints.at(-1)?.id
    const checkpoint = sceneCheckpointSchema.parse({
      id: `scene_${randomUUID()}`,
      label: input.label?.trim() || `V${number} · 地图效果`,
      createdAt: new Date(this.now()).toISOString(),
      sourceRevision: entry.state.revision,
      ...(parentId ? { parentId } : {}),
      ...(runId ? { runId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      state: this.checkpointState(entry.state),
    })
    entry.state.checkpoints = [...checkpoints, checkpoint]
    entry.state.activeParentCheckpointId = checkpoint.id
    this.touch(entry)
    this.persist(entry)
    return clone(checkpoint)
  }

  /** Fork creates a NEW head version without changing any historical snapshot.
   * The expectedRevision CAS prevents accidentally resetting a concurrently
   * advanced live session. */
  forkSceneCheckpoint(
    sessionId: string, checkpointId: string, expectedRevision: number,
    expectedSceneFingerprint?: string,
  ): SceneCheckpoint {
    const entry = this.ensure(sessionId)
    const checkpoint = entry.state.checkpoints?.find(item => item.id === checkpointId)
    if (!checkpoint) throw new SceneCheckpointNotFoundError('Scene checkpoint not found')
    if (entry.state.revision !== expectedRevision
      || (expectedSceneFingerprint !== undefined && this.sceneFingerprint(sessionId) !== expectedSceneFingerprint)) {
      throw new MapSessionVersionConflictError('Live scene changed; refresh before forking')
    }
    const existing = entry.state.checkpoints ?? []
    if (existing.length >= this.checkpointLimit) {
      throw new SceneCheckpointLimitError(`Scene checkpoint limit reached (${this.checkpointLimit})`)
    }
    const now = this.now()
    const current = clone(entry.state)
    const from = clone(checkpoint.state)
    current.layers = from.layers
    current.entities = from.entities ?? []
    current.assets = from.assets
    current.notes = from.notes
    if (from.selection) current.selection = clone(from.selection) as MapSelection
    else delete current.selection
    if (from.lastView) current.lastView = from.lastView
    else delete current.lastView
    current.revision++
    current.updatedAt = new Date(now).toISOString()
    const fork = sceneCheckpointSchema.parse({
      id: `scene_${randomUUID()}`,
      label: `V${existing.length + 1} · 从${checkpoint.label}继续`,
      createdAt: current.updatedAt,
      sourceRevision: current.revision,
      parentId: checkpoint.id,
      state: this.checkpointState(current),
    })
    current.checkpoints = [...existing, fork]
    current.activeParentCheckpointId = fork.id
    entry.state = current
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(fork)
  }

  commitSceneBatch<Result>(
    sessionId: string,
    expectedRevision: number,
    apply: (draft: MapSessionState) => Result,
  ): { revision: number; storage: 'persistent' | 'memory'; result: Result } {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new SceneCheckpointNotFoundError('Map session not found; call getMapContext first')
    if (entry.state.revision !== expectedRevision) {
      throw new MapSessionVersionConflictError('Scene revision changed; read the current scene before retrying')
    }

    const draft = clone(entry.state)
    const result = apply(draft)
    const now = this.now()
    draft.revision++
    draft.updatedAt = new Date(now).toISOString()
    const replacement = { ...entry, state: draft, lastTouchedAt: now }
    this.persist(replacement)
    this.sessions.set(sessionId, replacement)
    return { revision: draft.revision, storage: this.persistence ? 'persistent' : 'memory', result }
  }

  /** Persist only the supported, replayable primitive Entities and 3D models.
   * The real browser's generated ID is the stable ID used during recovery. */
  recordSceneEntityCreated(sessionId: string, intent: SceneEntityIntent): MapSessionState {
    const parsed = entityIntentSchema.parse(intent)
    if (JSON.stringify(parsed).length > 160 * 1024) {
      throw new MapSessionCapacityError('Entity intent exceeds 160 KiB')
    }
    const entry = this.ensure(sessionId)
    const state = clone(entry.state)
    const entities = state.entities ?? []
    if (entities.length >= this.layerLimit && !entities.some(item => item.entityId === parsed.entityId)) {
      throw new MapSessionCapacityError(`Entity limit exceeded (${this.layerLimit})`)
    }
    if (entities.some(item => item.entityId === parsed.entityId)) {
      throw new MapSessionVersionConflictError(`Entity ID already recorded: ${parsed.entityId}`)
    }
    if (state.layers.length >= this.layerLimit
      && !state.layers.some(layer => layer.id === parsed.layerId)) {
      throw new MapSessionCapacityError(`Map layer summary limit exceeded (${this.layerLimit})`)
    }
    state.entities = [...entities, parsed]
    const layer = state.layers.find(item => item.id === parsed.layerId)
    if (!layer) state.layers.push({ id: parsed.layerId, name: typeof parsed.createParams.label === 'string'
      ? parsed.createParams.label : parsed.layerId, type: parsed.action, visible: true })
    state.revision++
    this.touch(entry)
    state.updatedAt = entry.state.updatedAt
    entry.state = state
    this.persist(entry)
    return clone(state)
  }

  recordSceneEntityUpdated(sessionId: string, entityId: string, updates: Record<string, unknown>): MapSessionState {
    const entry = this.sessions.get(sessionId)
    if (!entry) return this.getOrCreate(sessionId)
    const intent = entry.state.entities?.find(item => item.entityId === entityId)
    if (!intent) return clone(entry.state)
    // Merge updates by field; only the official updateEntity input can reach
    // this method, never an arbitrary browser payload.
    const next = clone(entry.state)
    const item = next.entities!.find(candidate => candidate.entityId === entityId)!
    const patch = clone(updates)
    // Keep only the current vertex list. A reshape recomputes the label anchor,
    // unless this same edit supplies an explicit position; replay must do likewise.
    if (Array.isArray(patch.coordinates) && (item.action === 'addPolyline' || item.action === 'addPolygon')) {
      item.createParams.coordinates = patch.coordinates
      delete patch.coordinates
      if (item.updateParams) delete item.updateParams.position
    }
    item.updateParams = { ...item.updateParams, ...patch }
    if (typeof updates.show === 'boolean') {
      const layer = next.layers.find(candidate => candidate.id === item.layerId)
      if (layer) layer.visible = updates.show
    }
    next.revision++
    this.touch(entry)
    next.updatedAt = entry.state.updatedAt
    entry.state = next
    this.persist(entry)
    return clone(next)
  }

  recordSceneEntityRemoved(sessionId: string, entityId: string): MapSessionState | undefined {
    const entry = this.sessions.get(sessionId)
    if (!entry) return undefined
    const before = entry.state.entities ?? []
    const removed = before.find(item => item.entityId === entityId)
    if (!removed) return clone(entry.state)
    const next = clone(entry.state)
    next.entities = before.filter(item => item.entityId !== entityId)
    next.layers = next.layers.filter(layer => layer.id !== removed.layerId)
    next.revision++
    this.touch(entry)
    next.updatedAt = entry.state.updatedAt
    entry.state = next
    this.persist(entry)
    return clone(next)
  }

  /** Immutable history assets may outlive their live layer reference. */
  isSceneCheckpointAssetReferenced(sessionId: string, assetId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.state.checkpoints?.some(checkpoint =>
      checkpoint.state.assets.some(asset => asset.assetId === assetId)
      || checkpoint.state.layers.some(layer => layer.dataRefId === assetId)
      || checkpoint.state.notes.some(note => note.assetId === assetId)))
  }

  get(sessionId: string): MapSessionState | undefined {
    const entry = this.sessions.get(sessionId)
    return entry ? clone(entry.state) : undefined
  }

  canAccept(sessionId: string): boolean {
    sessionIdSchema.parse(sessionId)
    if (this.sessions.has(sessionId)) return true
    if (this.sessions.size < this.maxSessions) return true
    this.cleanupExpired()
    return this.sessions.size < this.maxSessions
  }

  getOrCreate(sessionId: string): MapSessionState {
    return clone(this.ensure(sessionId).state)
  }

  setConnected(sessionId: string, connected: boolean): MapSessionState {
    const entry = this.ensure(sessionId)
    const now = this.now()
    entry.state.connected = connected
    entry.state.updatedAt = new Date(now).toISOString()
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  updateView(sessionId: string, view: MapViewState, expectedRevision?: number): MapSessionState {
    const entry = this.ensure(sessionId)
    if (expectedRevision !== undefined && entry.state.revision !== expectedRevision) {
      return clone(entry.state)
    }
    this.touch(entry)
    entry.state.lastView = clone(view)
    this.persist(entry)
    return clone(entry.state)
  }

  /** Browser readback discovers unmanaged layers but never replaces durable intent. */
  reconcileObservedLayers(
    sessionId: string,
    layers: SessionLayerState[],
    expectedRevision: number,
  ): MapSessionState {
    const entry = this.ensure(sessionId)
    if (entry.state.revision !== expectedRevision) return clone(entry.state)
    if (layers.length > this.layerLimit) {
      throw new Error(`Map layer summary limit exceeded (${this.layerLimit})`)
    }
    const merged = new Map(entry.state.layers.map(layer => [layer.id, clone(layer)]))
    for (const observed of layers) {
      const existing = merged.get(observed.id)
      if (existing) {
        // Event/command state wins; only fill fields that were never observed.
        merged.set(observed.id, {
          ...clone(observed),
          ...existing,
        })
      } else {
        if (merged.size >= this.layerLimit) {
          throw new Error(`Map layer summary limit exceeded (${this.layerLimit})`)
        }
        merged.set(observed.id, clone(observed))
      }
    }
    this.touch(entry)
    entry.state.layers = [...merged.values()]
    this.persist(entry)
    return clone(entry.state)
  }

  upsertLayer(sessionId: string, layer: SessionLayerState): MapSessionState {
    const entry = this.ensure(sessionId)
    this.touch(entry)
    const index = entry.state.layers.findIndex(candidate => candidate.id === layer.id)
    if (index >= 0) {
      const existing = entry.state.layers[index]!
      entry.state.layers[index] = {
        ...existing,
        ...clone(layer),
        ...(layer.style === undefined && existing.style ? { style: clone(existing.style) } : {}),
      }
    } else {
      if (entry.state.layers.length >= this.layerLimit) {
        throw new Error(`Map layer summary limit exceeded (${this.layerLimit})`)
      }
      entry.state.layers.push(clone(layer))
    }
    this.persist(entry)
    return clone(entry.state)
  }

  /** Commit a rendered visualization's recoverable asset and layer atomically. */
  registerVisualizationLayer(
    sessionId: string,
    eventId: string,
    asset: MapAssetSummary,
    layer: SessionLayerState,
  ): MapSessionState {
    const parsedAsset = assetEventSchema.parse(asset)
    const parsedLayer = sessionLayerStateSchema.parse(layer)
    const entry = this.ensure(sessionId)
    this.assertAssetCapacity(entry.state, parsedAsset.assetId)
    this.assertLayerCapacity(entry.state, parsedLayer.id)

    const next = clone(entry.state)
    const assetIndex = next.assets.findIndex(current => current.assetId === parsedAsset.assetId)
    if (assetIndex >= 0) next.assets[assetIndex] = clone(parsedAsset)
    else next.assets.push(clone(parsedAsset))

    const layerIndex = next.layers.findIndex(current => current.id === parsedLayer.id)
    if (layerIndex >= 0) {
      next.layers[layerIndex] = {
        ...next.layers[layerIndex]!,
        ...clone(parsedLayer),
      }
    } else next.layers.push(clone(parsedLayer))

    const now = this.now()
    const timestamp = new Date(now).toISOString()
    next.revision++
    next.updatedAt = timestamp
    next.recentEvents.push({
      eventId,
      type: 'asset.uploaded',
      payload: clone(parsedAsset),
      revision: next.revision,
      createdAt: timestamp,
    })
    this.rememberAppliedId(next, eventId)
    trimRecentEvents(next.recentEvents, this.recentEventLimit, this.recentEventByteLimit)
    entry.state = next
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  /** Version-checked replacement of one drawing asset, keeping all concurrent
   * style / visibility edits on the layer. One immutable session commit replaces
   * the referenced asset and increments the revision. The asset-store cleanup
   * is performed by the caller after this commit has succeeded. */
  replaceDrawingLayerAsset(
    sessionId: string,
    layerId: string,
    expectedAssetId: string,
    replacement: MapAssetSummary,
    requestId: string,
  ): MapSessionState {
    const parsedAsset = assetEventSchema.parse(replacement)
    const entry = this.ensure(sessionId)
    const layerIndex = entry.state.layers.findIndex(layer => layer.id === layerId)
    const existing = entry.state.layers[layerIndex]
    if (!existing || existing.dataRefId !== expectedAssetId) {
      throw new MapSessionVersionConflictError('Drawing has changed or been deleted; reload before saving')
    }
    if (!entry.state.assets.some(asset => asset.assetId === expectedAssetId)) {
      throw new MapSessionVersionConflictError('Original drawing asset is no longer available')
    }
    const next = clone(entry.state)
    // Notes referring to this geometry should follow its new immutable asset.
    // Other notes intentionally pinned to the old asset keep that asset alive.
    next.notes = next.notes.map(note => note.assetId === expectedAssetId && note.layerId === layerId
      ? { ...note, assetId: parsedAsset.assetId }
      : note)
    const sharedOldAsset = next.layers.some(layer => layer.id !== layerId && layer.dataRefId === expectedAssetId)
      || next.notes.some(note => note.assetId === expectedAssetId)
    next.assets = next.assets.filter(asset => sharedOldAsset || asset.assetId !== expectedAssetId)
    const at = next.assets.findIndex(asset => asset.assetId === parsedAsset.assetId)
    if (at >= 0) next.assets[at] = clone(parsedAsset)
    else next.assets.push(clone(parsedAsset))
    if (next.assets.length > this.assetLimit) {
      throw new MapSessionCapacityError(`Map asset summary limit exceeded (${this.assetLimit})`)
    }
    next.layers[layerIndex] = {
      ...existing,
      dataRefId: parsedAsset.assetId,
      lastGeometryEdit: { requestId, fromAssetId: expectedAssetId },
    }
    const now = this.now()
    const timestamp = new Date(now).toISOString()
    next.revision++
    next.updatedAt = timestamp
    next.recentEvents.push({
      eventId: `drawing_edited_${requestId}`,
      type: 'asset.uploaded',
      payload: clone(parsedAsset),
      revision: next.revision,
      createdAt: timestamp,
    })
    this.rememberAppliedId(next, `drawing_edited_${requestId}`)
    trimRecentEvents(next.recentEvents, this.recentEventLimit, this.recentEventByteLimit)
    entry.state = next
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  removeAsset(sessionId: string, assetId: string): MapSessionState {
    const entry = this.ensure(sessionId)
    const nextAssets = entry.state.assets.filter(asset => asset.assetId !== assetId)
    if (nextAssets.length === entry.state.assets.length) return clone(entry.state)

    const now = this.now()
    entry.state.revision++
    entry.state.assets = nextAssets
    entry.state.updatedAt = new Date(now).toISOString()
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  requestInteraction(
    sessionId: string,
    input: RequestMapInteractionInput,
  ): MapSessionState {
    const entry = this.ensure(sessionId)
    const now = this.now()
    const revision = entry.state.revision + 1
    const interactionId = `interaction_${++this.interactionCounter}`
    entry.state.revision = revision
    entry.state.interaction = {
      interactionId,
      type: input.type,
      mode: input.mode,
      ...(input.prompt ? { prompt: input.prompt } : {}),
      status: 'pending',
      revision,
      requestedAt: new Date(now).toISOString(),
    }
    entry.state.updatedAt = new Date(now).toISOString()
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  failInteraction(sessionId: string, interactionId: string, error: string): MapSessionState {
    const entry = this.ensure(sessionId)
    if (entry.state.interaction?.interactionId !== interactionId) return clone(entry.state)

    const now = this.now()
    const revision = entry.state.revision + 1
    entry.state.revision = revision
    entry.state.interaction = {
      ...entry.state.interaction,
      status: 'failed',
      error,
      revision,
    }
    entry.state.updatedAt = new Date(now).toISOString()
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  hasAppliedEvent(sessionId: string, eventId: string): boolean {
    const state = this.sessions.get(sessionId)?.state
    return state ? this.appliedIds(state).includes(eventId) : false
  }

  applyBrowserEvent(sessionId: string, event: BrowserSessionEvent): MapSessionState {
    sessionIdSchema.parse(sessionId)
    const entry = this.ensure(sessionId)
    if (this.appliedIds(entry.state).includes(event.eventId)) return clone(entry.state)
    const previousRevision = entry.state.revision
    const nextRevision = previousRevision + 1
    const now = this.now()
    const timestamp = new Date(now).toISOString()

    let mutation: (state: MapSessionState) => void
    switch (event.type) {
      case 'selection.changed': {
        const parsed = selectionEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid selection.changed event: ${issueMessage(parsed.error)}`)
        }
        mutation = state => {
          const id = parsed.data.selectionId ?? event.eventId
          state.selection = {
            id,
            ...(parsed.data.interactionId ? { interactionId: parsed.data.interactionId } : {}),
            kind: parsed.data.kind,
            ...(parsed.data.kind === 'bbox' ? { bbox: parsed.data.bbox } : { polygon: parsed.data.polygon }),
            ...(parsed.data.bufferMeters !== undefined ? { bufferMeters: parsed.data.bufferMeters } : {}),
            revision: nextRevision,
            updatedAt: timestamp,
          }
          if (
            state.interaction?.status === 'pending'
            && parsed.data.interactionId === state.interaction.interactionId
          ) {
            state.interaction = {
              ...state.interaction,
              status: 'completed',
              completedSelectionId: id,
              revision: nextRevision,
              completedAt: timestamp,
            }
          }
        }
        break
      }
      case 'selection.cleared':
        mutation = state => { state.selection = undefined }
        break
      case 'note.submitted': {
        const parsed = noteEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid note.submitted event: ${issueMessage(parsed.error)}`)
        }
        mutation = state => {
          const noteId = parsed.data.noteId ?? event.eventId
          const existingIndex = state.notes.findIndex(note => note.id === noteId)
          const existing = existingIndex >= 0 ? state.notes[existingIndex] : undefined
          const hasExplicitSelectionContext = parsed.data.selectionId !== undefined
          const next = {
            id: noteId,
            text: parsed.data.text,
            ...(hasExplicitSelectionContext
              ? parsed.data.selectionId
                ? { selectionId: parsed.data.selectionId }
                : {}
              : existing?.selectionId
                  ? { selectionId: existing.selectionId }
                  : state.selection
                    ? { selectionId: state.selection.id }
                    : {}),
            ...(parsed.data.assetId
              ? { assetId: parsed.data.assetId }
              : existing?.assetId
                ? { assetId: existing.assetId }
                : {}),
            ...(parsed.data.layerId
              ? { layerId: parsed.data.layerId }
              : existing?.layerId
                ? { layerId: existing.layerId }
                : {}),
            ...(parsed.data.anchor
              ? { anchor: structuredClone(parsed.data.anchor) as [number, number] }
              : existing?.anchor
                ? { anchor: structuredClone(existing.anchor) }
                : {}),
            mapRevision: previousRevision,
            createdAt: existing?.createdAt ?? timestamp,
            source: 'user',
          } satisfies MapNote
          if (existingIndex >= 0) state.notes[existingIndex] = next
          else state.notes.push(next)
          if (state.notes.length > this.noteLimit) {
            state.notes.splice(0, state.notes.length - this.noteLimit)
          }
        }
        break
      }
      case 'note.deleted': {
        const parsed = noteDeletedEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid note.deleted event: ${issueMessage(parsed.error)}`)
        }
        mutation = state => {
          const index = state.notes.findIndex(note => note.id === parsed.data.noteId)
          if (index >= 0) state.notes.splice(index, 1)
        }
        break
      }
      case 'asset.uploaded': {
        const parsed = assetEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid asset.uploaded event: ${issueMessage(parsed.error)}`)
        }
        this.assertAssetCapacity(entry.state, parsed.data.assetId)
        mutation = state => {
          const next = parsed.data as MapAssetSummary
          const index = state.assets.findIndex(asset => asset.assetId === next.assetId)
          if (index >= 0) state.assets[index] = clone(next)
          else {
            if (state.assets.length >= this.assetLimit) {
              throw new Error(`Map asset summary limit exceeded (${this.assetLimit})`)
            }
            state.assets.push(clone(next))
          }
        }
        break
      }
      case 'view.changed': {
        const parsed = viewChangedEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid view.changed event: ${issueMessage(parsed.error)}`)
        }
        mutation = state => {
          state.lastView = clone(parsed.data)
        }
        break
      }
      case 'layer.added': {
        const parsed = layerAddedEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid layer.added event: ${issueMessage(parsed.error)}`)
        }
        this.assertLayerCapacity(entry.state, parsed.data.layerId)
        mutation = state => {
          const layer = this.ensureLayer(state, parsed.data.layerId)
          if (parsed.data.name !== undefined) layer.name = parsed.data.name
          if (parsed.data.type !== undefined) layer.type = parsed.data.type
          if (parsed.data.visible !== undefined) layer.visible = parsed.data.visible
          if (parsed.data.color !== undefined) layer.color = parsed.data.color
          if (parsed.data.dataRefId !== undefined) layer.dataRefId = parsed.data.dataRefId
          const loadOptions = parsed.data.loadOptions ?? {
            ...(parsed.data.style !== undefined ? { style: parsed.data.style } : {}),
            ...(parsed.data.labelField !== undefined ? { labelField: parsed.data.labelField } : {}),
            ...(parsed.data.labelStyle !== undefined ? { labelStyle: parsed.data.labelStyle } : {}),
            ...(parsed.data.cluster !== undefined ? { cluster: parsed.data.cluster } : {}),
          }
          if (Object.keys(loadOptions).length > 0) layer.loadOptions = clone(loadOptions)
          if (parsed.data.labelField !== undefined) layer.labelField = parsed.data.labelField
          if (parsed.data.labelStyle !== undefined) layer.labelStyle = clone(parsed.data.labelStyle)
          if (parsed.data.cluster !== undefined) layer.cluster = clone(parsed.data.cluster)
        }
        break
      }
      case 'layer.visibilityChanged': {
        const parsed = layerVisibilityEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid layer.visibilityChanged event: ${issueMessage(parsed.error)}`)
        }
        this.assertLayerCapacity(entry.state, parsed.data.layerId)
        mutation = state => {
          const layer = this.ensureLayer(state, parsed.data.layerId)
          layer.visible = parsed.data.visible
        }
        break
      }
      case 'layer.styleChanged': {
        const parsed = layerStyleEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid layer.styleChanged event: ${issueMessage(parsed.error)}`)
        }
        this.assertLayerCapacity(entry.state, parsed.data.layerId)
        mutation = state => {
          const layer = this.ensureLayer(state, parsed.data.layerId)
          layer.style = mergeLayerStyle(layer.style, parsed.data.style)
          const layerStyle = layer.style.layerStyle
          if (layerStyle && typeof layerStyle === 'object' && !Array.isArray(layerStyle)) {
            const color = (layerStyle as Record<string, unknown>).color
            if (typeof color === 'string') layer.color = color
          }
        }
        break
      }
      case 'layer.orderChanged': {
        const parsed = z.object({
          layerIds: z.array(z.string().min(1).max(256)).min(2).max(DEFAULT_MAP_LAYER_LIMIT),
        }).strict().safeParse(event.payload)
        if (!parsed.success || new Set(parsed.data.layerIds).size !== parsed.data.layerIds.length) {
          throw new Error('Invalid layer.orderChanged event')
        }
        // Viewer-only layers can share a collection with persisted layers.
        // Reorder existing state only, without introducing ephemeral references.
        const byId = new Map(entry.state.layers.map(layer => [layer.id, layer]))
        const ordered = parsed.data.layerIds.flatMap(id => {
          const layer = byId.get(id)
          return layer ? [layer] : []
        })
        const selected = new Set(ordered.map(layer => layer.id))
        mutation = state => {
          let index = 0
          state.layers = state.layers.map(layer => selected.has(layer.id) ? ordered[index++]! : layer)
        }
        break
      }
      case 'layer.removed': {
        const parsed = layerRemovedEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid layer.removed event: ${issueMessage(parsed.error)}`)
        }
        mutation = state => {
          state.layers = state.layers.filter(layer => layer.id !== parsed.data.layerId)
          state.entities = (state.entities ?? []).filter(entity => entity.layerId !== parsed.data.layerId)
        }
        break
      }
      case 'layers.cleared':
        mutation = state => { state.layers = []; state.entities = [] }
        break
      case 'export.created': {
        const parsed = assetEventSchema.safeParse(event.payload)
        if (!parsed.success) {
          throw new Error(`Invalid export.created event: ${issueMessage(parsed.error)}`)
        }
        this.assertAssetCapacity(entry.state, parsed.data.assetId)
        mutation = state => {
          const next = parsed.data as MapAssetSummary
          const index = state.assets.findIndex(asset => asset.assetId === next.assetId)
          if (index >= 0) state.assets[index] = clone(next)
          else {
            if (state.assets.length >= this.assetLimit) {
              throw new Error(`Map asset summary limit exceeded (${this.assetLimit})`)
            }
            state.assets.push(clone(next))
          }
        }
        break
      }
    }

    entry.state.revision = nextRevision
    mutation(entry.state)
    entry.state.recentEvents.push({
      eventId: event.eventId,
      type: event.type,
      payload: clone(event.payload),
      revision: nextRevision,
      createdAt: timestamp,
    })
    this.rememberAppliedId(entry.state, event.eventId)
    trimRecentEvents(
      entry.state.recentEvents,
      this.recentEventLimit,
      this.recentEventByteLimit,
    )
    entry.state.updatedAt = timestamp
    entry.lastTouchedAt = now
    this.persist(entry)
    return clone(entry.state)
  }

  /** Replace or create one session from a product-owned Work snapshot. The caller has already
   * verified the snapshot digest and imported its assets; ephemeral connection state is reset. */
  importSessionState(candidate: unknown): MapSessionState {
    const parsed = persistedMapSessionStateSchema.safeParse(candidate)
    if (!parsed.success) throw new Error('Invalid map session snapshot')
    const state = clone(parsed.data) as MapSessionState
    state.connected = false
    if (!this.sessions.has(state.sessionId) && this.sessions.size >= this.maxSessions) {
      this.cleanupExpired()
      if (this.sessions.size >= this.maxSessions) {
        throw new MapSessionCapacityError(`Map session capacity reached (${this.maxSessions})`)
      }
    }
    if (state.notes.length > this.noteLimit) state.notes = state.notes.slice(-this.noteLimit)
    if (state.assets.length > this.assetLimit) state.assets = state.assets.slice(-this.assetLimit)
    if (state.layers.length > this.layerLimit) state.layers = state.layers.slice(-this.layerLimit)
    trimRecentEvents(state.recentEvents, this.recentEventLimit, this.recentEventByteLimit)
    if (state.interaction?.status === 'pending') delete state.interaction
    const now = this.now()
    state.updatedAt = new Date(now).toISOString()
    this.sessions.set(state.sessionId, { state, lastTouchedAt: now })
    this.persist(this.sessions.get(state.sessionId)!)
    return clone(state)
  }

  clear(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) return false
    this.onSessionDeleted?.(sessionId)
    this.sessions.delete(sessionId)
    this.persistence?.delete(sessionId)
    return true
  }

  cleanupExpired(): number {
    const now = this.now()
    let removed = 0
    for (const [sessionId, entry] of this.sessions) {
      if (entry.state.connected) continue
      const expiresAfter = entry.state.checkpoints?.length ? this.historyTtlMs : this.ttlMs
      if (now - entry.lastTouchedAt < expiresAfter) continue
      try {
        this.onSessionDeleted?.(sessionId)
      } catch (error) {
        this.onSessionDeleteError?.(sessionId, error)
        continue
      }
      this.sessions.delete(sessionId)
      this.persistence?.delete(sessionId)
      removed++
    }
    return removed
  }

  stats(): { known: number; connected: number } {
    let connected = 0
    for (const entry of this.sessions.values()) {
      if (entry.state.connected) connected++
    }
    return { known: this.sessions.size, connected }
  }

  async flushPersistence(): Promise<void> {
    await this.persistence?.flush?.()
  }

  async hydratePersistence(): Promise<void> {
    if (!this.persistence?.loadAllAsync) return
    const persistedStates = await this.persistence.loadAllAsync()
    this.restorePersistedStates(persistedStates)
  }

  private ensure(sessionId: string): SessionEntry {
    sessionIdSchema.parse(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing) return existing
    if (!this.canAccept(sessionId)) {
      throw new MapSessionCapacityError(`Map session capacity reached (${this.maxSessions})`)
    }

    const now = this.now()
    const timestamp = new Date(now).toISOString()
    const entry: SessionEntry = {
      state: {
        sessionId,
        revision: 0,
        connected: false,
        notes: [],
        assets: [],
        layers: [],
        recentEvents: [],
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lastTouchedAt: now,
    }
    this.sessions.set(sessionId, entry)
    this.persist(entry)
    return entry
  }

  private touch(entry: SessionEntry): void {
    const now = this.now()
    entry.state.updatedAt = new Date(now).toISOString()
    entry.lastTouchedAt = now
  }

  private ensureLayer(state: MapSessionState, layerId: string): SessionLayerState {
    let layer = state.layers.find(candidate => candidate.id === layerId)
    if (!layer) {
      if (state.layers.length >= this.layerLimit) {
        throw new Error(`Map layer summary limit exceeded (${this.layerLimit})`)
      }
      layer = { id: layerId }
      state.layers.push(layer)
    }
    return layer
  }

  private assertLayerCapacity(state: MapSessionState, layerId: string): void {
    if (
      !state.layers.some(layer => layer.id === layerId)
      && state.layers.length >= this.layerLimit
    ) {
      throw new Error(`Map layer summary limit exceeded (${this.layerLimit})`)
    }
  }

  private assertAssetCapacity(state: MapSessionState, assetId: string): void {
    if (
      !state.assets.some(asset => asset.assetId === assetId)
      && state.assets.length >= this.assetLimit
    ) {
      throw new Error(`Map asset summary limit exceeded (${this.assetLimit})`)
    }
  }

  private appliedIds(state: MapSessionState): string[] {
    // Legacy snapshots have only recentEvents. Seed the window from those IDs
    // on the first new event without rewriting all historical snapshots.
    return state.appliedEventIds ?? state.recentEvents.map(event => event.eventId).slice(-MAX_APPLIED_EVENT_IDS)
  }

  private rememberAppliedId(state: MapSessionState, eventId: string): void {
    const ids = this.appliedIds(state)
    if (!ids.includes(eventId)) ids.push(eventId)
    if (ids.length > MAX_APPLIED_EVENT_IDS) ids.splice(0, ids.length - MAX_APPLIED_EVENT_IDS)
    state.appliedEventIds = ids
  }

  private persist(entry: SessionEntry): void {
    this.persistence?.save(clone(entry.state))
  }

  private restorePersistedSessions(): void {
    if (!this.persistence) return
    this.restorePersistedStates(this.persistence.loadAll())
  }

  private restorePersistedStates(candidates: unknown[]): void {
    const now = this.now()
    const timestamp = new Date(now).toISOString()
    const persistedStates = candidates
      .map(candidate => persistedMapSessionStateSchema.safeParse(candidate))
      .filter(result => result.success)
      .map(result => clone(result.data) as MapSessionState)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    const restoredStates = persistedStates.slice(0, this.maxSessions)
    for (const stale of persistedStates.slice(this.maxSessions)) {
      this.persistence?.delete(stale.sessionId)
    }

    for (const state of restoredStates) {
      state.connected = false
      let needsPersist = false
      if (state.notes.length > this.noteLimit) {
        state.notes = state.notes.slice(-this.noteLimit)
        needsPersist = true
      }
      if (state.assets.length > this.assetLimit) {
        state.assets = state.assets.slice(-this.assetLimit)
        needsPersist = true
      }
      if (state.layers.length > this.layerLimit) {
        state.layers = state.layers.slice(-this.layerLimit)
        needsPersist = true
      }
      const recentEventCount = state.recentEvents.length
      trimRecentEvents(state.recentEvents, this.recentEventLimit, this.recentEventByteLimit)
      if (state.recentEvents.length !== recentEventCount) {
        needsPersist = true
      }
      if (state.interaction?.status === 'pending') {
        state.revision++
        state.interaction = {
          ...state.interaction,
          status: 'failed',
          error: 'Runtime restarted before interaction completed',
          revision: state.revision,
          completedAt: timestamp,
        }
        state.updatedAt = timestamp
        needsPersist = true
      }
      const interactionNumber = state.interaction?.interactionId.match(/^interaction_(\d+)$/)?.[1]
      if (interactionNumber) {
        this.interactionCounter = Math.max(this.interactionCounter, Number(interactionNumber))
      }
      const updatedAtMs = Date.parse(state.updatedAt)
      this.sessions.set(state.sessionId, {
        state,
        lastTouchedAt: Number.isFinite(updatedAtMs) ? updatedAtMs : now,
      })
      if (needsPersist) this.persistence?.save(clone(state))
    }
  }
}
