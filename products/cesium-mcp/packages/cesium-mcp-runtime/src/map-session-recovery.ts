import type { MapAssetStore } from './asset-store.js'
import type { MapSessionState, SceneEntityIntent } from './map-session.js'

export interface MapSessionRestoreLayer {
  id: string
  assetId: string
  assetPath: string
  name?: string
  visible?: boolean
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
  styleUpdates?: Record<string, unknown>
}

export interface MapSessionRestorePayload {
  revision: number
  lastView?: MapSessionState['lastView']
  notes: Array<{
    id: string
    text: string
    selectionId?: string
    anchor?: [number, number]
  }>
  selection?: {
    selectionId: string
    kind: 'bbox' | 'polygon'
    bbox?: [number, number, number, number]
    polygon?: [number, number][]
    bufferMeters?: number
  }
  layers: MapSessionRestoreLayer[]
  entities?: SceneEntityIntent[]
}

const UPDATE_STYLE_BUCKETS = new Set([
  'labelStyle',
  'layerStyle',
  'imageryStyle',
  'primitiveStyle',
  'heatmapStyle',
  'clusterStyle',
  'trajectoryStyle',
  'flowStyle',
  'barStyle',
  'pulseStyle',
  'symbolStyle',
  'extrusionStyle',
  'tileStyle',
])

function normalizeLayerRestoreState(layer: MapSessionState['layers'][number]): {
  loadOptions?: MapSessionRestoreLayer['loadOptions']
  styleUpdates?: Record<string, unknown>
} {
  const loadOptions = layer.loadOptions
    ? structuredClone(layer.loadOptions)
    : {
        ...(layer.labelField ? { labelField: layer.labelField } : {}),
        ...(layer.labelStyle ? { labelStyle: structuredClone(layer.labelStyle) } : {}),
        ...(layer.cluster ? { cluster: structuredClone(layer.cluster) } : {}),
      }
  const styleUpdates: Record<string, unknown> = {}

  if (layer.style) {
    const legacyLoadStyle: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(layer.style)) {
      if (UPDATE_STYLE_BUCKETS.has(key)) styleUpdates[key] = structuredClone(value)
      else legacyLoadStyle[key] = structuredClone(value)
    }
    if (!layer.loadOptions && Object.keys(legacyLoadStyle).length > 0) {
      loadOptions.style = legacyLoadStyle
    }
  }

  if (!loadOptions.style && layer.color && !layer.loadOptions) {
    loadOptions.style = { color: layer.color }
  }

  return {
    ...(Object.keys(loadOptions).length > 0 ? { loadOptions } : {}),
    ...(Object.keys(styleUpdates).length > 0 ? { styleUpdates } : {}),
  }
}

export function buildMapSessionRestorePayload(
  state: MapSessionState,
  assetStore: MapAssetStore,
): MapSessionRestorePayload | undefined {
  const layers: MapSessionRestoreLayer[] = []
  for (const layer of state.layers) {
    if (!layer.dataRefId) continue
    const asset = assetStore.get(state.sessionId, layer.dataRefId)
    if (!asset) continue
    const restoreState = normalizeLayerRestoreState(layer)
    layers.push({
      id: layer.id,
      assetId: asset.assetId,
      assetPath: `/api/assets/${encodeURIComponent(asset.assetId)}/data.geojson?session=${encodeURIComponent(state.sessionId)}`,
      ...(layer.name ? { name: layer.name } : {}),
      ...(layer.visible !== undefined ? { visible: layer.visible } : {}),
      ...restoreState,
    })
  }

  const selection = state.selection
    ? {
        selectionId: state.selection.id,
        kind: state.selection.kind,
        ...(state.selection.kind === 'bbox' && state.selection.bbox
          ? { bbox: structuredClone(state.selection.bbox) }
          : {}),
        ...(state.selection.kind === 'polygon' && state.selection.polygon
          ? { polygon: structuredClone(state.selection.polygon) }
          : {}),
        ...(state.selection.bufferMeters !== undefined
          ? { bufferMeters: state.selection.bufferMeters }
          : {}),
      }
    : undefined

  const notes = state.notes.map(note => ({
    id: note.id,
    text: note.text,
    ...(note.selectionId ? { selectionId: note.selectionId } : {}),
    ...(note.anchor ? { anchor: structuredClone(note.anchor) } : {}),
  }))

  if (!state.lastView && !selection && layers.length === 0 && notes.length === 0
    && !state.entities?.length) return undefined
  return {
    revision: state.revision,
    notes,
    ...(state.lastView ? { lastView: structuredClone(state.lastView) } : {}),
    ...(selection ? { selection } : {}),
    layers,
    entities: (state.entities ?? []).map(intent => {
      const layer = state.layers.find(item => item.id === intent.layerId)
      return {
        ...structuredClone(intent),
        ...(typeof layer?.visible === 'boolean'
          ? { updateParams: { ...(intent.updateParams ?? {}), show: layer.visible } }
          : {}),
      }
    }),
  }
}
