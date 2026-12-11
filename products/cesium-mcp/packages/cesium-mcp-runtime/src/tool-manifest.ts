import {
  cesiumBrowserToolContracts,
  cesiumBrowserToolsetDefinitions,
  cesiumBrowserToolsetNames,
  cesiumSharedToolNames,
} from 'cesium-mcp-contracts'
import type {
  CesiumToolLocale,
  JsonSchema,
} from 'cesium-mcp-contracts'

export const cesiumRuntimeOnlyToolNames = [
  'showMap',
  'setIonToken',
  'addVisualization',
  'manageLayer',
] as const
export const cesiumRuntimeSceneToolNames = ['setIonToken'] as const
export const cesiumRuntimeSessionToolNames = [
  'getMapContext',
  'executeSceneBatch',
  'getSelection',
  'getMapAssetResource',
  'selectCurrentArea',
  'loadAssetLayer',
  'exportMapArtifact',
  'requestMapInteraction',
] as const
export const cesiumRuntimeWorkToolNames = [
  'work_list',
  'work_get',
  'work_save',
  'work_open',
  'work_share',
] as const
export const cesiumRuntimeMetaToolNames = ['list_toolsets', 'enable_toolset'] as const
export const cesiumRuntimeAlwaysToolNames = ['listSessions'] as const

/** Everyday GIS geometry creation/lifecycle, shared with the full `entity` toolset.
 * Reuse the canonical Cesium commands rather than introducing an alias/facade
 * with separate schema, persistence, or dispatch semantics. */
export const cesiumRuntimeCoreGeometryToolNames = [
  'addMarker',
  'addPolyline',
  'addPolygon',
  'addModel',
  'updateEntity',
  'removeEntity',
] as const

export const cesiumRuntimeSpecialSharedToolNames = [
  'screenshot',
  'getView',
  'getSceneMode',
  'listLayers',
  'getLayerCapabilities',
  'getLayerSchema',
  'listAnimations',
  'geocode',
] as const

const specialSharedToolNames = new Set<string>(cesiumRuntimeSpecialSharedToolNames)

export const cesiumRuntimeForwardedToolNames = cesiumSharedToolNames.filter(
  name => !specialSharedToolNames.has(name),
)

export const cesiumRuntimeToolsetNames = [
  ...cesiumBrowserToolsetNames,
  'map-session',
  'work',
  'deerflow',
] as const

export type CesiumRuntimeToolsetName = typeof cesiumRuntimeToolsetNames[number]

export interface CesiumRuntimeToolMetadata {
  description: string
  inputSchema: JsonSchema
  outputSchema: JsonSchema
  parameterDescriptions: Readonly<Record<string, string>>
  annotations: {
    title: string
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
}

const sharedContractByName = new Map(
  cesiumBrowserToolContracts.map(contract => [contract.name, contract]),
)

export function getCesiumRuntimeToolMetadata(
  name: string,
  locale: CesiumToolLocale,
): CesiumRuntimeToolMetadata | undefined {
  const contract = sharedContractByName.get(name)
  if (!contract) return undefined

  const localized = contract.localizations[locale]
  return {
    description: localized.description,
    inputSchema: contract.inputSchema,
    outputSchema: contract.outputSchema,
    parameterDescriptions: localized.parameters,
    annotations: {
      title: contract.title,
      readOnlyHint: contract.annotations.readOnlyHint ?? false,
      destructiveHint: contract.annotations.destructiveHint ?? false,
      idempotentHint: contract.annotations.idempotentHint ?? false,
      openWorldHint: contract.annotations.openWorldHint ?? false,
    },
  }
}

export const cesiumRuntimeToolsets: Readonly<
  Record<CesiumRuntimeToolsetName, readonly string[]>
> = {
  ...Object.fromEntries(cesiumBrowserToolsetNames.map(name => [
    name,
    name === 'scene'
      ? [...cesiumBrowserToolsetDefinitions[name].names, ...cesiumRuntimeSceneToolNames]
      : [...cesiumBrowserToolsetDefinitions[name].names],
  ])),
  'map-session': cesiumRuntimeSessionToolNames,
  work: cesiumRuntimeWorkToolNames,
  deerflow: [
    'showMap',
    ...cesiumRuntimeCoreGeometryToolNames,
    'flyTo',
    'getView',
    'zoomToExtent',
    'setSceneMode',
    'addGeoJsonLayer',
    'listLayers',
    'getLayerCapabilities',
    'getLayerSchema',
    'setBasemap',
    'addVisualization',
    'manageLayer',
    'measure',
    'selectByArea',
    'load3dTiles',
    'load3dGaussianSplat',
    'loadTerrain',
    'loadImageryService',
    'loadCzml',
    'loadKml',
    'playTrajectory',
    ...cesiumRuntimeSessionToolNames,
    ...cesiumRuntimeWorkToolNames,
  ],
} as unknown as Readonly<Record<CesiumRuntimeToolsetName, readonly string[]>>

export const cesiumRuntimeToolsetDescriptions: Readonly<Record<CesiumRuntimeToolsetName, string>> = {
  ...Object.fromEntries(cesiumBrowserToolsetNames.map(name => [
    name,
    cesiumBrowserToolsetDefinitions[name].description,
  ])),
  'map-session': 'Thread-scoped map context, scene batches, user selection, uploaded assets, interaction requests, and artifact export',
  work: 'Persistent Cesium Work versions, durable asset snapshots, restore into a new session, and anonymous read-only share links',
  deerflow: 'Curated high-level GIS surface for DeerFlow: point/line/polygon/GLB model creation, entity updates/removal, map navigation, layers, visualization, selection, 2D/3D data, and thread-scoped map context',
} as unknown as Readonly<Record<CesiumRuntimeToolsetName, string>>

export const cesiumRuntimeCommandToolNames: readonly string[] = [
  ...cesiumSharedToolNames,
  ...cesiumRuntimeOnlyToolNames,
  ...cesiumRuntimeSessionToolNames,
  ...cesiumRuntimeWorkToolNames,
]
