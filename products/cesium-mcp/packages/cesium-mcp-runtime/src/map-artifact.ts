import { entityGeoJson } from './entity-geojson.js'
import type { GeoJsonFeatureCollection, MapAsset, MapAssetStore } from './asset-store.js'
import type { MapSelection, MapSessionState } from './map-session.js'

export type MapArtifactType = 'view' | 'scene' | 'selection' | 'selected-features' | 'entities'
export type MapArtifactFormat = 'png' | 'json' | 'geojson'

export interface ExportMapArtifactInput {
  type: MapArtifactType
  format?: MapArtifactFormat
  entityIds?: string[]
  layerIds?: string[]
  predicate?: 'intersects' | 'contains' | 'centroid-in'
  limit?: number
}

export interface CreateMapArtifactOptions {
  sessionId: string
  input: ExportMapArtifactInput
  state: MapSessionState
  store: MapAssetStore
  runBrowserCommand: (
    action: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>
}

export interface CreatedMapArtifact {
  asset: MapAsset
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function bridgeData(value: unknown): unknown {
  const envelope = record(value)
  if (!envelope) throw new Error('Browser returned an invalid command result')
  if (envelope.success === false) {
    throw new Error(typeof envelope.error === 'string' ? envelope.error : 'Browser command failed')
  }
  return envelope.data
}

function defaultFormat(type: MapArtifactType): MapArtifactFormat {
  if (type === 'view') return 'png'
  if (type === 'scene') return 'json'
  return 'geojson'
}

function validateFormat(type: MapArtifactType, format: MapArtifactFormat): void {
  const required = defaultFormat(type)
  if (format !== required) throw new Error(`${type} export requires ${required} format`)
}

function timestampNamePart(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '')
}

function fileName(type: MapArtifactType, format: MapArtifactFormat): string {
  const base = type === 'view'
    ? 'map-view'
    : type === 'scene'
      ? 'map-scene'
      : type === 'selection'
        ? 'map-selection'
        : type === 'entities' ? 'map-entities' : 'selected-features'
  return `${base}-${timestampNamePart()}.${format === 'geojson' ? 'geojson' : format}`
}

function base64Bytes(dataUrl: string): Uint8Array {
  const match = /^data:image\/png;base64,(.+)$/i.exec(dataUrl)
  if (!match) throw new Error('Browser screenshot did not return a PNG data URL')
  return Uint8Array.from(Buffer.from(match[1]!, 'base64'))
}

function selectionParams(selection: MapSelection): Record<string, unknown> {
  if (selection.kind === 'bbox') {
    if (!selection.bbox) throw new Error('Current bbox selection is missing geometry')
    return {
      kind: 'bbox',
      bbox: selection.bbox,
      ...(selection.bufferMeters !== undefined ? { bufferMeters: selection.bufferMeters } : {}),
    }
  }
  if (!selection.polygon) throw new Error('Current polygon selection is missing geometry')
  return {
    kind: 'polygon',
    polygon: selection.polygon,
    ...(selection.bufferMeters !== undefined ? { bufferMeters: selection.bufferMeters } : {}),
  }
}

function rectangleRing(
  west: number,
  south: number,
  east: number,
  north: number,
): [number, number][] {
  return [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ]
}

export function selectionGeoJson(selection: MapSelection): GeoJsonFeatureCollection {
  let geometry: Record<string, unknown>
  if (selection.kind === 'bbox') {
    if (!selection.bbox) throw new Error('Current bbox selection is missing geometry')
    const [west, south, east, north] = selection.bbox
    geometry = west <= east
      ? {
          type: 'Polygon',
          coordinates: [rectangleRing(west, south, east, north)],
        }
      : {
          type: 'MultiPolygon',
          coordinates: [
            [rectangleRing(west, south, 180, north)],
            [rectangleRing(-180, south, east, north)],
          ],
        }
  } else {
    if (!selection.polygon || selection.polygon.length < 3) {
      throw new Error('Current polygon selection is missing geometry')
    }
    const ring = selection.polygon.map(point => [...point] as [number, number])
    const first = ring[0]!
    const last = ring[ring.length - 1]!
    if (first[0] !== last[0] || first[1] !== last[1]) ring.push([...first])
    geometry = { type: 'Polygon', coordinates: [ring] }
  }

  return {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: {
        selectionId: selection.id,
        ...(selection.bufferMeters !== undefined ? { bufferMeters: selection.bufferMeters } : {}),
      },
      geometry,
    }],
  }
}

function asFeatureCollection(value: unknown): GeoJsonFeatureCollection {
  const data = record(value)
  if (data?.type !== 'FeatureCollection' || !Array.isArray(data.features)) {
    throw new Error('Browser did not return a GeoJSON FeatureCollection')
  }
  return data as unknown as GeoJsonFeatureCollection
}

export async function createMapArtifact(
  options: CreateMapArtifactOptions,
): Promise<CreatedMapArtifact> {
  const { sessionId, input, state, store, runBrowserCommand } = options
  const format = input.format ?? defaultFormat(input.type)
  validateFormat(input.type, format)
  const name = fileName(input.type, format)

  if (input.type === 'view') {
    const data = record(bridgeData(await runBrowserCommand('screenshot', { full: true })))
    if (!data || typeof data.dataUrl !== 'string') {
      throw new Error('Browser screenshot result is missing dataUrl')
    }
    const width = typeof data.width === 'number' ? data.width : undefined
    const height = typeof data.height === 'number' ? data.height : undefined
    return {
      asset: store.createArtifact({
        sessionId,
        fileName: name,
        format: 'png',
        mimeType: 'image/png',
        bytes: base64Bytes(data.dataUrl),
        metadata: {
          artifactType: 'view',
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        },
      }),
    }
  }

  if (input.type === 'scene') {
    const data = bridgeData(await runBrowserCommand('exportScene', {}))
    const bytes = new TextEncoder().encode(JSON.stringify(data, null, 2))
    return {
      asset: store.createArtifact({
        sessionId,
        fileName: name,
        format: 'json',
        mimeType: 'application/json',
        bytes,
        metadata: { artifactType: 'scene' },
      }),
    }
  }

  if (input.type === 'entities') {
    if (state.sessionId !== sessionId) throw new Error('Cannot export entities from another session')
    const geoJson = entityGeoJson(state.entities ?? [], input.entityIds)
    const geometryTypes = [...new Set(geoJson.features.map(f => String(f.geometry!.type)))].sort()
    return { asset: store.createGeoJsonArtifact({
      sessionId, fileName: name, geoJson,
      metadata: { artifactType: 'entities', crs: 'EPSG:4326', featureCount: geoJson.features.length, geometryTypes },
    }) }
  }

  if (!state.selection) throw new Error('No active map selection in this session')

  if (input.type === 'selection') {
    const geoJson = selectionGeoJson(state.selection)
    return {
      asset: store.createGeoJsonArtifact({
        sessionId,
        fileName: name,
        geoJson,
        metadata: {
          artifactType: 'selection',
          crs: 'EPSG:4326',
          featureCount: 1,
          geometryTypes: [geoJson.features[0]?.geometry?.type as string],
        },
      }),
    }
  }

  const params = {
    selection: selectionParams(state.selection),
    ...(input.layerIds ? { layerIds: input.layerIds } : {}),
    predicate: input.predicate ?? 'intersects',
    limit: input.limit ?? 1000,
  }
  const geoJson = asFeatureCollection(
    bridgeData(await runBrowserCommand('session.exportSelectedFeatures', params)),
  )
  const geometryTypes = [...new Set(
    geoJson.features
      .map(feature => feature.geometry?.type)
      .filter((type): type is string => typeof type === 'string'),
  )].sort()
  const exportMeta = record(geoJson.cesiumMcp)
  const matchedCount = typeof exportMeta?.matchedCount === 'number'
    ? exportMeta.matchedCount
    : geoJson.features.length
  const truncated = exportMeta?.truncated === true

  return {
    asset: store.createGeoJsonArtifact({
      sessionId,
      fileName: name,
      geoJson,
      metadata: {
        artifactType: 'selected-features',
        crs: 'EPSG:4326',
        featureCount: geoJson.features.length,
        geometryTypes,
        matchedCount,
        truncated,
      },
    }),
  }
}
