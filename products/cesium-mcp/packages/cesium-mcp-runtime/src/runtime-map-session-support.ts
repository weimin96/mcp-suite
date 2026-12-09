import type { MapAsset, MapAssetStore } from './asset-store.js'
import { createMapArtifact, selectionGeoJson } from './map-artifact.js'
import type { ExportMapArtifactInput } from './map-artifact.js'
import type {
  MapAssetSummary,
  MapSelection,
  MapSessionEventRecord,
  MapSessionManager,
} from './map-session.js'

export const SELECTION_RESOURCE_URI = 'cesium://session/selection'
export const ASSET_RESOURCE_URI_TEMPLATE = 'cesium://session/assets/{assetId}'

export function artifactResult(sessionId: string, asset: MapAsset) {
  return {
    success: true,
    assetId: asset.assetId,
    filename: asset.name,
    mimeType: asset.mimeType,
    size: asset.size,
    metadata: asset.metadata,
    downloadUrl: `/api/assets/${encodeURIComponent(asset.assetId)}/download?session=${encodeURIComponent(sessionId)}`,
  }
}

export function assetResourceUri(assetId: string): string {
  return 'cesium://session/assets/' + encodeURIComponent(assetId)
}

export function compactSelection(selection: MapSelection): Record<string, unknown> {
  return {
    id: selection.id,
    ...(selection.interactionId ? { interactionId: selection.interactionId } : {}),
    kind: selection.kind,
    ...(selection.kind === 'bbox' && selection.bbox
      ? { bbox: selection.bbox }
      : selection.kind === 'polygon' && selection.polygon
        ? { vertexCount: selection.polygon.length }
        : {}),
    ...(selection.bufferMeters !== undefined
      ? { bufferMeters: selection.bufferMeters }
      : {}),
    revision: selection.revision,
    updatedAt: selection.updatedAt,
  }
}

export function compactAssetMetadata(
  metadata: unknown,
  options: { includeFields?: boolean } = {},
): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {}
  const record = metadata as Record<string, unknown>
  const fields = Array.isArray(record.fields) ? record.fields : []
  return {
    ...(Array.isArray(record.bbox) && record.bbox.length === 4
      ? { bbox: record.bbox }
      : {}),
    ...(typeof record.crs === 'string' ? { crs: record.crs } : {}),
    ...(typeof record.featureCount === 'number'
      ? { featureCount: record.featureCount }
      : {}),
    ...(Array.isArray(record.geometryTypes)
      ? { geometryTypes: record.geometryTypes.slice(0, 16) }
      : {}),
    ...(fields.length ? { fieldCount: fields.length } : {}),
    ...(options.includeFields && fields.length
      ? { fields: fields.slice(0, 32) }
      : {}),
    ...(typeof record.width === 'number' ? { width: record.width } : {}),
    ...(typeof record.height === 'number' ? { height: record.height } : {}),
    ...(typeof record.artifactType === 'string'
      ? { artifactType: record.artifactType }
      : {}),
    ...(typeof record.matchedCount === 'number'
      ? { matchedCount: record.matchedCount }
      : {}),
    ...(typeof record.truncated === 'boolean'
      ? { truncated: record.truncated }
      : {}),
  }
}

export function compactAssetSummary(asset: MapAssetSummary | Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof asset.assetId === 'string' ? { assetId: asset.assetId } : {}),
    ...(typeof asset.name === 'string' ? { name: asset.name } : {}),
    ...(typeof asset.format === 'string' ? { format: asset.format } : {}),
    ...(typeof asset.mimeType === 'string' ? { mimeType: asset.mimeType } : {}),
    ...(typeof asset.size === 'number' ? { size: asset.size } : {}),
    metadata: compactAssetMetadata(asset.metadata),
    ...(typeof asset.assetId === 'string'
      ? { resourceUri: assetResourceUri(asset.assetId) }
      : {}),
  }
}

export function compactRecentMapEvent(event: MapSessionEventRecord): Record<string, unknown> {
  if (event.type === 'asset.uploaded') {
    return {
      ...event,
      payload: compactAssetSummary(event.payload),
    }
  }
  if (event.type !== 'selection.changed') return { ...event }
  const payload = event.payload
  const polygon = Array.isArray(payload.polygon) ? payload.polygon : undefined
  return {
    ...event,
    payload: {
      ...(typeof payload.selectionId === 'string'
        ? { selectionId: payload.selectionId }
        : {}),
      ...(typeof payload.interactionId === 'string'
        ? { interactionId: payload.interactionId }
        : {}),
      ...(payload.kind === 'bbox' ? { kind: 'bbox' } : {}),
      ...(payload.kind === 'polygon' ? { kind: 'polygon' } : {}),
      ...(payload.kind === 'bbox' && Array.isArray(payload.bbox)
        ? { bbox: payload.bbox }
        : {}),
      ...(payload.kind === 'polygon' && polygon
        ? { vertexCount: polygon.length }
        : {}),
      ...(typeof payload.bufferMeters === 'number'
        ? { bufferMeters: payload.bufferMeters }
        : {}),
    },
  }
}

export function selectionResourceLink(selection: MapSelection) {
  const text = JSON.stringify(selectionGeoJson(selection))
  return {
    type: 'resource_link' as const,
    uri: SELECTION_RESOURCE_URI,
    name: 'Current map selection',
    description: 'Full current map selection as GeoJSON',
    mimeType: 'application/geo+json',
    size: Buffer.byteLength(text, 'utf8'),
  }
}

export function assetResourceLink(asset: MapAsset, store: MapAssetStore) {
  const bytes = store.getGeoJsonBytes(asset.sessionId, asset.assetId)
  return {
    type: 'resource_link' as const,
    uri: assetResourceUri(asset.assetId),
    name: asset.name,
    description: 'Uploaded map asset as GeoJSON',
    mimeType: 'application/geo+json',
    ...(bytes ? { size: bytes.byteLength } : {}),
  }
}

export async function createSessionMapArtifact(
  sessionId: string,
  input: ExportMapArtifactInput,
  dependencies: {
    mapSessions: MapSessionManager
    assetStore: MapAssetStore
    flushScene: () => Promise<void>
    sendToBrowser: (action: string, params: Record<string, unknown>) => Promise<unknown>
  },
) {
  const state = dependencies.mapSessions.getOrCreate(sessionId)
  const created = await createMapArtifact({
    sessionId,
    input,
    state,
    store: dependencies.assetStore,
    runBrowserCommand: (action, params) => dependencies.sendToBrowser(action, { sessionId, ...params }),
  })
  const eventId = `export_created_${created.asset.assetId}`
  dependencies.mapSessions.applyBrowserEvent(sessionId, {
    eventId,
    type: 'export.created',
    payload: {
      assetId: created.asset.assetId,
      name: created.asset.name,
      format: created.asset.format,
      mimeType: created.asset.mimeType,
      size: created.asset.size,
      metadata: created.asset.metadata,
    },
  })
  await dependencies.flushScene()
  return {
    ...artifactResult(sessionId, created.asset),
    eventId,
  }
}
