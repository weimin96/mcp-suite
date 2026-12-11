import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'
import {
  cesiumRuntimeCommandToolNames,
  cesiumRuntimeMetaToolNames,
  cesiumRuntimeToolsets,
} from './tool-manifest.js'

const EXPECTED_TOOLSETS = {
  view: [
    'flyTo',
    'setView',
    'getView',
    'zoomToExtent',
    'setSceneMode',
    'getSceneMode',
    'saveViewpoint',
    'loadViewpoint',
    'listViewpoints',
    'exportScene',
  ],
  entity: [
    'addMarker',
    'addLabel',
    'addModel',
    'addPolygon',
    'addPolyline',
    'updateEntity',
    'removeEntity',
    'batchAddEntities',
    'queryEntities',
    'getEntityProperties',
  ],
  layer: [
    'addGeoJsonLayer',
    'addGeoJsonPrimitive',
    'listLayers',
    'listOrderedLayers',
    'reorderLayers',
    'getLayerCapabilities',
    'getLayerSchema',
    'removeLayer',
    'clearAll',
    'setLayerVisibility',
    'updateLayerStyle',
    'setBasemap',
  ],
  camera: [
    'lookAtTransform',
    'startOrbit',
    'stopOrbit',
    'setCameraOptions',
  ],
  'entity-ext': [
    'addBillboard',
    'addBox',
    'addCorridor',
    'addCylinder',
    'addEllipse',
    'addRectangle',
    'addWall',
  ],
  animation: [
    'createAnimation',
    'controlAnimation',
    'removeAnimation',
    'listAnimations',
    'updateAnimationPath',
    'trackEntity',
    'controlClock',
    'setGlobeLighting',
  ],
  scene: [
    'setSceneOptions',
    'setPostProcess',
    'setIonToken',
  ],
  tiles: [
    'load3dTiles',
    'load3dGaussianSplat',
    'loadTerrain',
    'loadImageryService',
    'loadCzml',
    'loadKml',
    'setEdgeDisplayMode',
  ],
  interaction: [
    'screenshot',
    'highlight',
    'measure',
    'selectByArea',
  ],
  trajectory: ['playTrajectory'],
  heatmap: ['addHeatmap'],
  thematic: [
    'addFlowLineLayer',
    'addBarChartLayer',
    'addPulsePointLayer',
    'addProportionalSymbolLayer',
    'addExtrudedPolygonLayer',
  ],
  geolocation: ['geocode'],
  'map-session': [
    'getMapContext',
    'executeSceneBatch',
    'getSelection',
    'getMapAssetResource',
    'selectCurrentArea',
    'loadAssetLayer',
    'exportMapArtifact',
    'requestMapInteraction',
  ],
  work: [
    'work_list',
    'work_get',
    'work_save',
    'work_open',
    'work_share',
  ],
  deerflow: [
    'showMap',
    'addMarker',
    'addPolyline',
    'addPolygon',
    'addModel',
    'updateEntity',
    'removeEntity',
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
    'getMapContext',
    'executeSceneBatch',
    'getSelection',
    'getMapAssetResource',
    'selectCurrentArea',
    'loadAssetLayer',
    'exportMapArtifact',
    'requestMapInteraction',
    'work_list',
    'work_get',
    'work_save',
    'work_open',
    'work_share',
  ],
} as const

const EXPECTED_RESOURCES = ['camera', 'layers', 'selection', 'asset']
const EXPECTED_META_TOOLS = ['list_toolsets', 'enable_toolset']

describe('map session compatibility baseline', () => {
  const gatewaySource = readFileSync(new URL('./browser-command-gateway.ts', import.meta.url), 'utf8')
  const resourceSource = readFileSync(new URL('./runtime-mcp-resources.ts', import.meta.url), 'utf8')
  const viewerConnectionSource = readFileSync(new URL('./viewer-script-connection.ts', import.meta.url), 'utf8')

  it('pins the current runtime toolset inventory', () => {
    expect(cesiumRuntimeToolsets).toEqual(EXPECTED_TOOLSETS)
    const browserToolNames = Object.entries(EXPECTED_TOOLSETS)
      .filter(([name]) => name !== 'map-session' && name !== 'work' && name !== 'deerflow')
      .flatMap(([, names]) => names)
      .filter(name => name !== 'setIonToken')
    expect(cesiumRuntimeCommandToolNames).toEqual(
      [
        ...browserToolNames,
        'showMap',
        'setIonToken',
        'addVisualization',
        'manageLayer',
        ...EXPECTED_TOOLSETS['map-session'],
        ...EXPECTED_TOOLSETS.work,
      ],
    )
    expect(cesiumRuntimeMetaToolNames).toEqual(EXPECTED_META_TOOLS)
  })

  it('pins the current resource inventory', () => {
    const resourceNames = [...resourceSource.matchAll(/server\.registerResource\(\s*'([^']+)'/g)]
      .map(match => match[1]!)

    expect(resourceNames).toEqual(EXPECTED_RESOURCES)
  })

  it('pins the current runtime-to-browser JSON-RPC request envelope', () => {
    expect(gatewaySource).toContain("jsonrpc: '2.0'")
    expect(gatewaySource).toContain('id: requestId')
    expect(gatewaySource).toContain('method: action')
    expect(gatewaySource).toContain('params,')
  })

  it('pins the current browser-to-runtime response envelope', () => {
    expect(viewerConnectionSource).toContain("reply({ id: msg.id, result: result || { success: true } })")
    expect(viewerConnectionSource).toContain("reply({ id: msg.id, error: { message: message } })")
  })
})
