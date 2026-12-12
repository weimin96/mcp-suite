import { randomUUID } from 'node:crypto'

import { createShareLink, ControlError, type ControlConfig } from '@mcp-suite/control-client'

import type { MapAssetStore } from './asset-store.js'
import type { MapSessionManager } from './map-session.js'
import { WorkStoreError, type WorkMetadata, type WorkSummary, type WorkVersionDetail } from './work-store.js'
import type { WorkStore } from './work-store.js'

export interface WorkServiceOptions {
  workStore: WorkStore
  mapSessions: MapSessionManager
  assetStore: MapAssetStore
  control: ControlConfig | null
  /** Public origin configured for this Runtime, if any. */
  publicBase?: string
  /** Confirm the opened session state is durable before reporting success. */
  flushScene?: () => Promise<void>
  now?: () => number
}

export interface SaveWorkRequest {
  spaceId: string
  sessionId: string
  workId?: string
  title?: string
  source: 'ai' | 'manual'
}

export interface OpenWorkResult {
  work: WorkMetadata
  revision: number
  sessionId: string
  layerCount: number
  noteCount: number
  assetCount: number
}

export interface ShareWorkRequest {
  spaceId: string
  workId: string
  revision?: number
  title?: string
  expiresAt?: string | null
  /** Request-scoped safe origin; takes precedence over the Runtime default. */
  publicBase?: string
}

export interface ShareWorkResult {
  workId: string
  revision: number
  title: string
  publicUrl: string
  issuedToken: string
  shareId: string
  capabilities: string[]
}

function normalizePublicBase(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WorkStoreError(400, '公开分享地址无效')
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new WorkStoreError(400, '公开分享地址无效')
  }
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + (path === '/' || path === '' ? '' : path)
}

function normalizeShareTitle(value: string | undefined, fallback: string): string {
  const title = value?.trim()
  if (!title) return fallback
  if (title.length > 120) throw new WorkStoreError(400, '分享标题不能超过 120 个字符')
  return title
}

/** Product-side orchestration shared by MCP Work tools and the Viewer HTTP endpoints. */
export class WorkService {
  private readonly workStore: WorkStore
  private readonly mapSessions: MapSessionManager
  private readonly assetStore: MapAssetStore
  private readonly control: ControlConfig | null
  private readonly publicBase?: string
  private readonly flushScene?: () => Promise<void>
  private readonly now: () => number

  constructor(options: WorkServiceOptions) {
    this.workStore = options.workStore
    this.mapSessions = options.mapSessions
    this.assetStore = options.assetStore
    this.control = options.control
    this.publicBase = options.publicBase ? normalizePublicBase(options.publicBase) : undefined
    this.flushScene = options.flushScene
    this.now = options.now ?? Date.now
  }

  save(request: SaveWorkRequest) {
    const state = this.mapSessions.get(request.sessionId) ?? this.mapSessions.getOrCreate(request.sessionId)
    return this.workStore.save({
      spaceId: request.spaceId,
      sessionId: request.sessionId,
      state,
      ...(request.workId ? { workId: request.workId } : {}),
      ...(request.title !== undefined ? { title: request.title } : {}),
      source: request.source,
    })
  }

  list(spaceId: string): WorkSummary[] {
    return this.workStore.list(spaceId)
  }

  get(workId: string, revision?: number, spaceId?: string): WorkVersionDetail {
    return this.workStore.get(workId, revision, spaceId)
  }

  summary(workId: string, spaceId?: string): WorkSummary {
    return this.workStore.versions(workId, spaceId)
  }

  async open(workId: string, revision?: number, spaceId?: string, scopeSession?: (externalId:string)=>string): Promise<OpenWorkResult> {
    const detail = this.workStore.get(workId, revision, spaceId)
    const baseId = `work-${detail.work.workId}-r${detail.version.revision}`
    let externalId=baseId
    let targetSessionId=scopeSession?.(externalId)??externalId
    const existing = this.mapSessions.get(targetSessionId)
    if (existing?.connected){
      externalId=`${baseId}-${randomUUID().slice(0, 8)}`
      targetSessionId=scopeSession?.(externalId)??externalId
    }
    if (this.mapSessions.get(targetSessionId)) {
      this.assetStore.deleteSession(targetSessionId)
      this.mapSessions.clear(targetSessionId)
    }
    try {
      const assetIds = this.workStore.materializeAssets(detail, targetSessionId)
      const state = structuredClone(detail.snapshot.state)
      state.sessionId = targetSessionId
      state.connected = false
      state.updatedAt = new Date(this.now()).toISOString()
      state.assets = state.assets.map(asset => ({
        ...asset,
        assetId: assetIds.get(asset.assetId) ?? asset.assetId,
      }))
      state.layers = state.layers.map(layer => layer.dataRefId
        ? { ...layer, dataRefId: assetIds.get(layer.dataRefId) ?? layer.dataRefId }
        : layer)
      state.notes = state.notes.map(note => note.assetId
        ? { ...note, assetId: assetIds.get(note.assetId) ?? note.assetId }
        : note)
      const imported = this.mapSessions.importSessionState(state)
      await this.flushScene?.()
      return {
        work: detail.work,
        revision: detail.version.revision,
        sessionId: externalId,
        layerCount: imported.layers.length,
        noteCount: imported.notes.length,
        assetCount: imported.assets.length,
      }
    } catch (error) {
      this.assetStore.deleteSession(targetSessionId)
      this.mapSessions.clear(targetSessionId)
      throw error
    }
  }

  async share(request: ShareWorkRequest): Promise<ShareWorkResult> {
    const detail = this.workStore.get(request.workId, request.revision, request.spaceId)
    if (!this.control) throw new WorkStoreError(503, '分享服务未配置：需要 MCP_CONTROL_URL 与 MCP_CONTROL_ADAPTER_TOKEN')
    const publicBase = request.publicBase ? normalizePublicBase(request.publicBase) : this.publicBase
    const title = normalizeShareTitle(request.title, detail.work.title)
    try {
      const created = await createShareLink(this.control, 'cesium', {
        product: 'cesium',
        spaceId: detail.work.spaceId,
        work: {
          workId: detail.work.workId,
          title: detail.work.title,
          headRevision: detail.work.headRevision,
          createdAt: detail.work.createdAt,
          updatedAt: detail.work.updatedAt,
        },
        snapshotRef: detail.version.snapshotRef,
        snapshotDigest: detail.version.snapshotDigest,
        title,
        revision: detail.version.revision,
        capabilities: ['view', 'interact'],
        expiresAt: request.expiresAt ?? null,
        ...(publicBase ? { publicBase } : {}),
      })
      return {
        workId: detail.work.workId,
        revision: detail.version.revision,
        title,
        publicUrl: created.publicUrl,
        issuedToken: created.token,
        shareId: created.share.id,
        capabilities: [...created.share.capabilities],
      }
    } catch (error) {
      if (error instanceof ControlError) {
        if (error.status === 404) throw new WorkStoreError(404, '控制面分享服务或 Space 不存在')
        if (error.status === 400) throw new WorkStoreError(400, error.message)
      }
      throw error
    }
  }
}
