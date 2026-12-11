import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'

import { AssetInputError, AssetLimitError, DEFAULT_MAX_ASSET_UPLOAD_BYTES } from './asset-store.js'
import type { GeoJsonFeatureCollection } from './asset-store.js'
import { MapPreviewLimitError } from './asset-geojson-preview.js'
import { DrawingInputError, parseViewerDrawing, parseViewerDrawingEdit } from './drawing-geometry.js'
import { MAX_GEOJSON_UPLOAD_BYTES, parseGeoJsonUpload } from './geojson-upload.js'
import { GeometryEntityNotFoundError } from './entity-geojson.js'
import { errorCauseOf } from './error-cause.js'
import { CESIUM_SESSION_HEADER, resolveMapRequestContext } from './map-request-context.js'
import { MapSessionCapacityError, MapSessionVersionConflictError, SceneCheckpointLimitError, SceneCheckpointNotFoundError } from './map-session.js'
import { buildMapSessionRestorePayload } from './map-session-recovery.js'
import { AssetHttpError, readJsonRequestBody, readRequestBodyWithLimit } from './runtime-http-io.js'
import { createSessionMapArtifact } from './runtime-map-session-support.js'
import { ScenePersistenceError } from './runtime-session-services.js'
import { exportMapArtifactInputSchema, type RuntimeSessionToolDependencies } from './runtime-session-tools.js'

function validateUploadFileName(fileName: string): string {
  const name = fileName || 'upload.zip'
  const hasControlCharacter = [...name].some(character => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
  if (
    name.length > 255
    || name === '.'
    || name === '..'
    || name.includes('/')
    || name.includes('\\')
    || hasControlCharacter
  ) {
    throw new AssetHttpError(400, 'Asset filename must be a safe basename up to 255 characters')
  }
  return name
}

async function readMultipartAssetFile(req: IncomingMessage): Promise<{
  fileName: string
  mimeType: string
  bytes: Uint8Array
}> {
  const contentType = req.headers['content-type']
  if (!contentType?.toLowerCase().startsWith('multipart/form-data')) {
    throw new AssetHttpError(415, 'Asset upload requires multipart/form-data')
  }

  const body = await readRequestBodyWithLimit(
    req,
    DEFAULT_MAX_ASSET_UPLOAD_BYTES + 1024 * 1024,
  )
  let form: FormData
  try {
    const requestBody = Uint8Array.from(body).buffer as ArrayBuffer
    const request = new Request('http://localhost/upload', {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: requestBody,
    })
    form = await request.formData()
  } catch (error) {
    throw new AssetHttpError(
      400,
      `Invalid multipart upload: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const value = form.get('file')
  if (
    typeof value !== 'object'
    || value === null
    || !('arrayBuffer' in value)
    || typeof value.arrayBuffer !== 'function'
  ) {
    throw new AssetHttpError(400, 'Multipart field "file" is required')
  }
  const file = value as File
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength > DEFAULT_MAX_ASSET_UPLOAD_BYTES) {
    throw new AssetHttpError(
      413,
      `Asset upload exceeds ${DEFAULT_MAX_ASSET_UPLOAD_BYTES} bytes`,
    )
  }
  return {
    fileName: validateUploadFileName(file.name),
    mimeType: file.type || 'application/zip',
    bytes,
  }
}

function assetRequestSession(req: IncomingMessage): string {
  const resolved = resolveMapRequestContext(
    `http://localhost${req.url ?? '/'}`,
    typeof req.headers['x-cesium-session-id'] === 'string'
      ? req.headers['x-cesium-session-id']
      : undefined,
  )
  if (resolved.error) throw new AssetHttpError(400, resolved.error)
  if (!resolved.context?.sessionId) {
    throw new AssetHttpError(
      400,
      `Asset requests require ${CESIUM_SESSION_HEADER} or ?session=...`,
    )
  }
  return resolved.context.sessionId
}

function decodeAssetPathSegment(value: string, label: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new AssetHttpError(400, `Invalid ${label} path encoding`)
  }
}

async function streamAssetResponse(
  res: ServerResponse,
  stream: NodeJS.ReadableStream,
  headers: Record<string, string>,
): Promise<void> {
  res.writeHead(200, headers)
  await pipeline(stream, res)
}

interface SceneHttpDependencies {
  sessionTools: RuntimeSessionToolDependencies
  maxHttpJsonBodyBytes: number
  logRuntimeEvent: (event: string, fields: Record<string, string | number | boolean | undefined>) => void
  isLocalViewerReady: (sessionId: string) => boolean
  restoreMapSessionInBrowser: (sessionId: string, sendReadyIfEmpty: boolean) => Promise<void>
}

export function createSceneHttpHandler(dependencies: SceneHttpDependencies) {
  const { sessionTools, maxHttpJsonBodyBytes, logRuntimeEvent, isLocalViewerReady, restoreMapSessionInBrowser } = dependencies
  const { mapSessions, assetStore, flushScene } = sessionTools

  function writeAssetHttpError(res: ServerResponse, error: unknown): void {
    const status = error instanceof ScenePersistenceError
      ? 503
      : error instanceof AssetHttpError
      ? error.status
      : error instanceof SceneCheckpointLimitError
        ? 409
      : error instanceof MapSessionCapacityError
        ? 503
      : error instanceof SceneCheckpointNotFoundError || error instanceof GeometryEntityNotFoundError
        ? 404
      : error instanceof MapSessionVersionConflictError
        ? 409
      : error instanceof DrawingInputError
        ? 400
      : error instanceof AssetLimitError
        ? 413
        : error instanceof MapPreviewLimitError
          ? 422
        : error instanceof AssetInputError
          ? 400
          : 500
    const message = status >= 500 && !(error instanceof ScenePersistenceError)
      ? 'Internal asset storage error'
      : error instanceof Error
        ? error.message
        : String(error)
    if (status >= 500) {
      logRuntimeEvent('asset_http.error', {
        status,
        error: error instanceof Error ? String(errorCauseOf(error) ?? error.message) : String(error),
      })
    }
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: message }))
  }

  async function uploadGeoJson(req: IncomingMessage, url: URL, sessionId: string) {
    const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/geo+json' && contentType !== 'application/json') {
      throw new AssetHttpError(415, 'GeoJSON 上传需要 JSON 请求体')
    }
    const fileName = validateUploadFileName(url.searchParams.get('filename') || '地图数据.geojson')
    if (!/[.](geojson|json)$/i.test(fileName)) {
      throw new AssetInputError('请选择 .geojson 或 .json 文件')
    }
    const geoJson = parseGeoJsonUpload(await readRequestBodyWithLimit(req, MAX_GEOJSON_UPLOAD_BYTES))
    return assetStore.createGeoJsonArtifact({
      sessionId,
      fileName,
      geoJson,
      metadata: { crs: 'EPSG:4326', featureCount: geoJson.features.length },
    })
  }

  async function handleAssetHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    const parsed = new URL(req.url ?? '/', 'http://localhost')
    // Explicit chat-turn checkpoints. One snapshot per completed Run; tools are
    // deliberately not inferred as chat-turn boundaries. This route also powers
    // the Viewer history picker and manual "save version" action.
    // Chat integrations call this endpoint from a Run-finished callback only;
    // individual Cesium tool executions must never create checkpoints.
    const runCompleteMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/runs\/completed$/)
    if (runCompleteMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(runCompleteMatch[1]!, 'session')
        const sessionId = assetRequestSession(req)
        if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting run completion sessions')
        if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
        const parsedRun = z.object({
          runId: z.string().trim().min(1).max(128),
          messageId: z.string().trim().min(1).max(128).optional(),
          label: z.string().trim().min(1).max(120).optional(),
          status: z.literal('completed'),
        }).strict().safeParse(await readJsonRequestBody(req, 8 * 1024))
        if (!parsedRun.success) throw new AssetHttpError(400, 'Only completed runs with a stable runId can create a scene checkpoint')
        const missing = mapSessions.get(sessionId)?.layers.find(layer => layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
        if (missing) throw new AssetHttpError(409, `Cannot checkpoint incomplete scene: ${missing.dataRefId}`)
        // Persist inputs (especially new GeoJSON bytes) before the snapshot;
        // retrying a completed Run returns its original immutable checkpoint.
        const checkpoint = mapSessions.createSceneCheckpoint(sessionId, parsedRun.data)
        await flushScene()
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          checkpoint: mapSessions.listSceneCheckpoints(sessionId).find(item => item.id === checkpoint.id),
          sessionId,
        }))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const checkpointMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/checkpoints(?:\/([^/]+))?(?:\/(restore|fork))?$/)
    if (checkpointMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(checkpointMatch[1]!, 'session')
        const sessionId = assetRequestSession(req)
        if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting checkpoint sessions')
        const id = checkpointMatch[2] ? decodeAssetPathSegment(checkpointMatch[2], 'checkpoint') : null
        const operation = checkpointMatch[3]
        const current = mapSessions.get(sessionId)
        if (!current && req.method === 'GET') throw new SceneCheckpointNotFoundError('Map session not found')
        const reply = (status: number, data: unknown) => {
          res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify(data))
        }
        const restoreStateFor = (checkpointId: string | null) => {
          const checkpoint = checkpointId ? mapSessions.getSceneCheckpoint(sessionId, checkpointId) : null
          if (checkpointId && !checkpoint) throw new SceneCheckpointNotFoundError('Scene checkpoint not found')
          const state = mapSessions.get(sessionId)
          if (!state) throw new SceneCheckpointNotFoundError('Map session not found')
          const snapshot = checkpoint ? {
            ...state, ...checkpoint.state, revision: checkpoint.sourceRevision,
          } : state
          const missing = snapshot.layers.find(layer => layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
          if (missing) throw new AssetHttpError(409, `Scene version asset is unavailable: ${missing.dataRefId}`)
          return buildMapSessionRestorePayload(snapshot, assetStore) ?? {
            revision: snapshot.revision, layers: [], notes: [],
          }
        }
        if (req.method === 'GET') {
          if (!id) {
            reply(200, {
              revision: current!.revision,
              sceneFingerprint: mapSessions.sceneFingerprint(sessionId),
              activeParentCheckpointId: current!.activeParentCheckpointId ?? null,
              checkpoints: mapSessions.listSceneCheckpoints(sessionId),
            })
            return true
          }
          if (operation === 'restore') {
            reply(200, restoreStateFor(id))
            return true
          }
          if (operation) throw new AssetHttpError(405, 'Method not allowed')
          const checkpoint = mapSessions.getSceneCheckpoint(sessionId, id)
          if (!checkpoint) throw new SceneCheckpointNotFoundError('Scene checkpoint not found')
          reply(200, checkpoint)
          return true
        }
        if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
        if (operation === 'fork' && id) {
          const payload = z.object({
            expectedRevision: z.number().int().nonnegative(),
            expectedSceneFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          }).strict()
            .safeParse(await readJsonRequestBody(req, 8 * 1024))
          if (!payload.success) throw new AssetHttpError(400, 'Fork requires expectedRevision and expectedSceneFingerprint')
          restoreStateFor(id) // Fail closed if a version has missing assets.
          const checkpoint = mapSessions.forkSceneCheckpoint(
            sessionId, id, payload.data.expectedRevision, payload.data.expectedSceneFingerprint,
          )
          await flushScene()
          let restored = false
          if (isLocalViewerReady(sessionId)) {
            try { await restoreMapSessionInBrowser(sessionId, true); restored = true }
            catch (error) {
              logRuntimeEvent('scene_checkpoint.viewer_restore_failed', {
                sessionId, checkpointId: checkpoint.id,
                error: error instanceof Error ? error.message : String(error),
              })
            }
          }
          reply(201, { checkpoint, restored, revision: mapSessions.get(sessionId)?.revision })
          return true
        }
        if (id || operation) throw new AssetHttpError(405, 'Method not allowed')
        const liveScene = mapSessions.get(sessionId)
        if (liveScene) {
          const missingLayer = liveScene.layers.find(layer =>
            layer.dataRefId && !assetStore.get(sessionId, layer.dataRefId))
          if (missingLayer) throw new AssetHttpError(409,
            `Cannot save incomplete scene; layer asset missing: ${missingLayer.dataRefId}`)
        }
        const payload = z.object({
          runId: z.string().trim().min(1).max(128).optional(),
          messageId: z.string().trim().min(1).max(128).optional(),
          label: z.string().trim().min(1).max(120).optional(),
          expectedRevision: z.number().int().nonnegative().optional(),
        }).strict().safeParse(await readJsonRequestBody(req, 8 * 1024))
        if (!payload.success) throw new AssetHttpError(400, 'Invalid checkpoint metadata')
        const checkpoint = mapSessions.createSceneCheckpoint(sessionId, payload.data)
        await flushScene()
        reply(201, {
          ...mapSessions.listSceneCheckpoints(sessionId).find(item => item.id === checkpoint.id),
          revision: mapSessions.get(sessionId)?.revision,
        })
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const checkpointCurrentMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/scene-current$/)
    if (checkpointCurrentMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(checkpointCurrentMatch[1]!, 'session')
        const sessionId = assetRequestSession(req)
        if (pathSessionId !== sessionId) throw new AssetHttpError(400, 'Conflicting scene sessions')
        if (req.method !== 'GET') throw new AssetHttpError(405, 'Method not allowed')
        const state = mapSessions.get(sessionId)
        if (!state) throw new SceneCheckpointNotFoundError('Map session not found')
        const payload = buildMapSessionRestorePayload(state, assetStore) ?? {
          revision: state.revision, layers: [], notes: [],
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(payload))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const drawingEditMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/drawings\/([^/]+)$/)
    if (drawingEditMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(drawingEditMatch[1]!, 'session')
        const requestSessionId = assetRequestSession(req)
        if (pathSessionId !== requestSessionId) throw new AssetHttpError(400, 'Conflicting drawing sessions')
        const layerId = decodeAssetPathSegment(drawingEditMatch[2]!, 'layer')
        const session = mapSessions.get(requestSessionId)
        const layer = layerId.startsWith('drawing_')
          ? session?.layers.find(item => item.id === layerId)
          : undefined
        const oldAssetId = layer?.dataRefId
        const original = oldAssetId ? assetStore.getGeoJson(requestSessionId, oldAssetId) : undefined
        if (!layer || !oldAssetId || original?.features?.length !== 1
          || original.features[0]?.properties?.source !== 'viewer-drawing') {
          throw new AssetHttpError(404, 'Drawing not found')
        }
        const sourceGeometry = original.features[0]?.geometry
        if (!sourceGeometry) throw new AssetHttpError(404, 'Drawing has no geometry')
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({
            layerId, name: layer.name, color: layer.color,
            assetId: oldAssetId, geometry: sourceGeometry,
            style: layer.loadOptions?.style,
            visible: layer.visible !== false,
          }))
          return true
        }
        if (req.method !== 'PUT') throw new AssetHttpError(405, 'Method not allowed')
        const update = parseViewerDrawingEdit(await readJsonRequestBody(req, Math.min(maxHttpJsonBodyBytes, 256 * 1024)))
        // A drawing may not be silently converted to another type by an edit.
        if (update.geometry.type !== sourceGeometry.type) throw new DrawingInputError('Drawing geometry type cannot be changed')
        const successPayload = (assetId: string) => ({
          layerId, name: layer.name, assetId,
          assetPath: `/api/assets/${encodeURIComponent(assetId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
          style: layer.loadOptions?.style,
        })
        if (oldAssetId !== update.expectedAssetId) {
          if (layer.lastGeometryEdit?.requestId === update.requestId
            && layer.lastGeometryEdit.fromAssetId === update.expectedAssetId
            && JSON.stringify(sourceGeometry) === JSON.stringify(update.geometry)) {
            await flushScene()
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
            res.end(JSON.stringify(successPayload(oldAssetId)))
            return true
          }
          throw new MapSessionVersionConflictError('Drawing was modified by another operation; reload before saving')
        }
        // Full geometry payload is immutable; never modify an existing asset in-place.
        const geoJson: GeoJsonFeatureCollection = {
          type: 'FeatureCollection',
          features: [{ ...original.features[0]!, geometry: update.geometry }],
        }
        const nextAsset = assetStore.createGeoJsonArtifact({
          sessionId: requestSessionId, fileName: `${layerId}.geojson`, geoJson,
        })
        try {
          mapSessions.replaceDrawingLayerAsset(requestSessionId, layerId, oldAssetId, {
            assetId: nextAsset.assetId,
            name: nextAsset.name,
            format: nextAsset.format,
            mimeType: nextAsset.mimeType,
            size: nextAsset.size,
            metadata: nextAsset.metadata,
          }, update.requestId)
        } catch (error) {
          // A persistence exception may follow mutation; do not delete a now-live asset.
          if (mapSessions.get(requestSessionId)?.layers.find(item => item.id === layerId)?.dataRefId !== nextAsset.assetId) {
            try { assetStore.delete(requestSessionId, nextAsset.assetId) }
            catch (cleanupError) { logRuntimeEvent('drawing.asset_rollback_failed', {
              sessionId: requestSessionId, assetId: nextAsset.assetId,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            }) }
          }
          throw error
        }
        // Durability ordering: first persist the new immutable asset, then
        // the new session reference. An early process crash must not leave the
        // persisted old session pointing to an already-deleted old asset.
        await flushScene()
        if (mapSessions.get(requestSessionId)?.layers.find(item => item.id === layerId)?.dataRefId !== nextAsset.assetId) {
          throw new MapSessionVersionConflictError('Drawing was superseded by another operation during save')
        }
        // Garbage collect superseded assets only after the new layer is durable.
        const currentState = mapSessions.get(requestSessionId)
        if (!currentState?.layers.some(item => item.dataRefId === oldAssetId)
          && !currentState?.notes.some(note => note.assetId === oldAssetId)
          && !mapSessions.isSceneCheckpointAssetReferenced(requestSessionId, oldAssetId)) {
          try { assetStore.delete(requestSessionId, oldAssetId) }
          catch (cleanupError) { logRuntimeEvent('drawing.asset_cleanup_failed', {
            sessionId: requestSessionId, assetId: oldAssetId,
            error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          }) }
        }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify(successPayload(nextAsset.assetId)))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const drawingMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/drawings$/)
    if (drawingMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(drawingMatch[1]!, 'session')
        const requestSessionId = assetRequestSession(req)
        if (pathSessionId !== requestSessionId) {
          throw new AssetHttpError(400, `Conflicting drawing sessions: path=${pathSessionId} but request=${requestSessionId}`)
        }
        if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
        const drawing = parseViewerDrawing(await readJsonRequestBody(req, Math.min(maxHttpJsonBodyBytes, 256 * 1024)))
        const layerId = `drawing_${drawing.requestId ?? randomUUID()}`
        const existing = mapSessions.get(requestSessionId)?.layers.find(layer => layer.id === layerId)
        if (existing) {
          const oldGeoJson = existing.dataRefId
            ? assetStore.getGeoJson(requestSessionId, existing.dataRefId)
            : undefined
          const oldGeometry = oldGeoJson?.features[0]?.geometry
          if (!existing.dataRefId || !oldGeoJson || !oldGeometry
            || JSON.stringify(oldGeometry) !== JSON.stringify(drawing.geometry)
            || existing.name !== drawing.name || existing.color !== drawing.color) {
            throw new AssetHttpError(409, 'Drawing request ID already exists with different content')
          }
          await flushScene()
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          res.end(JSON.stringify({
            layerId, name: drawing.name, assetId: existing.dataRefId,
            assetPath: `/api/assets/${encodeURIComponent(existing.dataRefId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
            style: existing.loadOptions?.style ?? drawing.style,
          }))
          return true
        }
        const asset = assetStore.createGeoJsonArtifact({
          sessionId: requestSessionId,
          fileName: `${layerId}.geojson`,
          geoJson: drawing.geoJson,
        })
        try {
          mapSessions.registerVisualizationLayer(requestSessionId, `drawing_created_${layerId}`, {
            assetId: asset.assetId,
            name: asset.name,
            format: asset.format,
            mimeType: asset.mimeType,
            size: asset.size,
            metadata: asset.metadata,
          }, {
            id: layerId,
            name: drawing.name,
            type: drawing.geometry.type,
            visible: true,
            color: drawing.color,
            dataRefId: asset.assetId,
            loadOptions: { style: drawing.style },
          })
        } catch (error) {
          try {
            assetStore.delete(requestSessionId, asset.assetId)
          } catch (rollbackError) {
            logRuntimeEvent('drawing.asset_rollback_failed', {
              sessionId: requestSessionId,
              assetId: asset.assetId,
              error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            })
          }
          throw error
        }
        await flushScene()
        res.writeHead(201, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({
          layerId,
          name: drawing.name,
          assetId: asset.assetId,
          assetPath: `/api/assets/${encodeURIComponent(asset.assetId)}/data.geojson?session=${encodeURIComponent(requestSessionId)}`,
          style: drawing.style,
        }))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const uploadMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/assets(?:\/(geojson))?$/)
    if (uploadMatch) {
      try {
        const pathSessionId = decodeAssetPathSegment(uploadMatch[1]!, 'session')
        const requestSessionId = assetRequestSession(req)
        if (pathSessionId !== requestSessionId) {
          throw new AssetHttpError(
            400,
            `Conflicting asset sessions: path=${pathSessionId} but request=${requestSessionId}`,
          )
        }

        const geoJsonUpload = uploadMatch[2] === 'geojson'
        if (!geoJsonUpload && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(assetStore.list(requestSessionId)))
          return true
        }
        if (req.method !== 'POST') {
          throw new AssetHttpError(405, 'Method not allowed')
        }

        const asset = geoJsonUpload
          ? await uploadGeoJson(req, parsed, requestSessionId)
          : await assetStore.createShapefileZip({
              sessionId: requestSessionId,
              ...await readMultipartAssetFile(req),
            })
        const eventId = `asset_uploaded_${asset.assetId}`
        const eventPayload = {
          assetId: asset.assetId,
          name: asset.name,
          format: asset.format,
          mimeType: asset.mimeType,
          size: asset.size,
          metadata: asset.metadata,
        }
        try {
          mapSessions.applyBrowserEvent(requestSessionId, {
            eventId,
            type: 'asset.uploaded',
            payload: eventPayload,
          })
        } catch (error) {
          assetStore.delete(requestSessionId, asset.assetId)
          throw error
        }
        await flushScene()
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ...asset, eventId }))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const exportMatch = parsed.pathname.match(/^\/api\/sessions\/([^/]+)\/exports$/)
    if (exportMatch) {
      try {
        if (req.method !== 'POST') throw new AssetHttpError(405, 'Method not allowed')
        const pathSessionId = decodeAssetPathSegment(exportMatch[1]!, 'session')
        const requestSessionId = assetRequestSession(req)
        if (pathSessionId !== requestSessionId) {
          throw new AssetHttpError(
            400,
            `Conflicting asset sessions: path=${pathSessionId} but request=${requestSessionId}`,
          )
        }

        const body = await readRequestBodyWithLimit(req, 64 * 1024)
        let json: unknown
        try {
          json = JSON.parse(new TextDecoder().decode(body))
        } catch {
          throw new AssetHttpError(400, 'Invalid export JSON body')
        }
        const parsedInput = exportMapArtifactInputSchema.safeParse(json)
        if (!parsedInput.success) {
          throw new AssetHttpError(400, `Invalid export request: ${parsedInput.error.issues
            .map(issue => `${issue.path.join('.') || 'body'} ${issue.message}`)
            .join('; ')}`)
        }
        const result = await createSessionMapArtifact(requestSessionId, parsedInput.data, sessionTools)
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
        return true
      } catch (error) {
        writeAssetHttpError(res, error)
        return true
      }
    }

    const assetMatch = parsed.pathname.match(/^\/api\/assets\/([^/]+)(?:\/(data\.geojson|download))?$/)
    if (!assetMatch) return false

    try {
      const sessionId = assetRequestSession(req)
      const assetId = decodeAssetPathSegment(assetMatch[1]!, 'asset')
      const suffix = assetMatch[2]
      const asset = assetStore.get(sessionId, assetId)
      if (!asset) throw new AssetHttpError(404, 'Asset not found')

      if (req.method === 'DELETE' && !suffix) {
        const referencingLayers = (mapSessions.get(sessionId)?.layers ?? [])
          .filter(layer => layer.dataRefId === assetId)
          .map(layer => layer.id)
        if (mapSessions.isSceneCheckpointAssetReferenced(sessionId, assetId)) {
          throw new AssetHttpError(409, 'Asset is protected by saved scene history')
        }
        if (referencingLayers.length > 0) {
          throw new AssetHttpError(
            409,
            `Asset is still referenced by map layer(s): ${referencingLayers.join(', ')}`,
          )
        }
        assetStore.delete(sessionId, assetId)
        mapSessions.removeAsset(sessionId, assetId)
        await flushScene()
        res.writeHead(204)
        res.end()
        return true
      }
      if (req.method !== 'GET') throw new AssetHttpError(405, 'Method not allowed')

      if (suffix === 'data.geojson') {
        const preview = parsed.searchParams.get('preview') === '1'
        const result = preview
          ? await assetStore.openMapPreview(sessionId, assetId)
          : { stream: assetStore.openGeoJson(sessionId, assetId), simplified: false }
        if (!result?.stream) throw new AssetHttpError(404, 'Asset not found')
        await streamAssetResponse(res, result.stream, {
          'Content-Type': 'application/geo+json; charset=utf-8',
          'Cache-Control': 'private, no-store',
          ...(preview ? { 'X-Cesium-Preview-Simplified': result.simplified ? 'true' : 'false' } : {}),
        })
        return true
      }
      if (suffix === 'download') {
        const stream = assetStore.openSource(sessionId, assetId)
        if (!stream) throw new AssetHttpError(404, 'Asset not found')
        await streamAssetResponse(res, stream, {
          'Content-Type': asset.mimeType,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(asset.name)}`,
          'Cache-Control': 'private, no-store',
        })
        return true
      }

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(asset))
      return true
    } catch (error) {
      if (res.headersSent) {
        if (!res.destroyed) res.destroy(error instanceof Error ? error : new Error(String(error)))
        return true
      }
      writeAssetHttpError(res, error)
      return true
    }
  }

  return handleAssetHttpRequest
}
