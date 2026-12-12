import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from '@modelcontextprotocol/server'
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
} from '@modelcontextprotocol/ext-apps/server'

import type { MapAssetStore } from './asset-store.js'
import { selectionGeoJson } from './map-artifact.js'
import type { MapSessionManager } from './map-session.js'
import { getCesiumMcpAppHtml } from './mcp-app-html.js'
import {
  ASSET_RESOURCE_URI_TEMPLATE,
  SELECTION_RESOURCE_URI,
} from './runtime-map-session-support.js'

export interface RuntimeResourceDependencies {
  defaultSessionId: string
  resolveRequestSessionId: () => string | undefined
  resolveMapSessionId: () => string
  mapSessions: MapSessionManager
  assetStore: MapAssetStore
  sendToBrowser: (action: string, params: Record<string, unknown>) => Promise<unknown>
  nativeViewerUrl?:()=>string|undefined
  viewerOrigin: () => string
  getViewerSessionCredential: (sessionId: string) => string
}

export function createRuntimeMcpServer(version: string): McpServer {
  return new McpServer({
    name: 'cesium-mcp-runtime',
    version,
    title: 'Cesium MCP Runtime',
    description: 'AI-powered 3D globe control via MCP — camera, layers, entities, animation, and interaction with CesiumJS.',
    websiteUrl: 'https://github.com/gaopengbin/cesium-mcp',
  }, {
    instructions: 'Cesium MCP Runtime provides tools for controlling a CesiumJS 3D globe via AI. The Viewer is opened on demand by MCP App tools. For workflows that need visible map rendering or browser interaction, call showMap first and wait for connected=true before issuing browser-dependent commands. getMapContext reads persisted thread-scoped GIS context and is not a connection probe; connected=false is normal while the Viewer panel is closed. Use view tools (flyTo, setView) to navigate, entity tools to add markers/polygons/models, layer tools to manage GeoJSON/3D Tiles, and animation tools for time-based animations.',
  })
}

export function resolveCesiumMcpAppRuntimeOrigin(runtimeHttpPort: number, env: NodeJS.ProcessEnv): string {
  const configured = env.CESIUM_MCP_PUBLIC_ORIGIN?.trim()
  const candidate = configured || `http://localhost:${runtimeHttpPort}`
  const parsed = new URL(candidate)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('CESIUM_MCP_PUBLIC_ORIGIN must use http or https')
  }
  return parsed.origin
}

export function resolveCesiumMcpAppViewerOrigin(runtimeHttpPort: number, env: NodeJS.ProcessEnv): string {
  const configured = env.CESIUM_VIEWER_DEV_ORIGIN?.trim()
  if (!configured) return resolveCesiumMcpAppRuntimeOrigin(runtimeHttpPort, env)
  const parsed = new URL(configured)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('CESIUM_VIEWER_DEV_ORIGIN must use http or https')
  }
  return parsed.origin
}

export function registerRuntimeResources(
  server: McpServer,
  dependencies: RuntimeResourceDependencies,
): void {
  const appResourceUri = 'ui://cesium/viewer'
  const viewerOrigin = dependencies.viewerOrigin()

  registerAppResource(
    server,
    'cesium-viewer',
    appResourceUri,
    {
      description: 'Interactive Cesium Viewer MCP App',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          csp: { frameDomains: [viewerOrigin] },
          prefersBorder: false,
        },
      },
    },
    async () => {
      const sessionId = dependencies.resolveRequestSessionId() ?? dependencies.defaultSessionId
      const nativeUrl=dependencies.nativeViewerUrl?.()
      const parentToken = nativeUrl?'':dependencies.getViewerSessionCredential(sessionId)
      return {
        contents: [{
          uri: appResourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: nativeUrl?'<a target="_blank" rel="noopener noreferrer" href="'+nativeUrl+'">打开三维地图</a>':getCesiumMcpAppHtml({ viewerOrigin, sessionId, parentToken }),
          _meta: {
            ui: {
              csp: { frameDomains: [viewerOrigin] },
              prefersBorder: false,
            },
          },
        }],
      }
    },
  )

  server.registerResource(
    'camera',
    'cesium://scene/camera',
    { description: '当前相机状态（经纬度、高度、角度）', mimeType: 'application/json' },
    async () => {
      try {
        const result = await dependencies.sendToBrowser('getView', {})
        return { contents: [{ uri: 'cesium://scene/camera', text: JSON.stringify(result), mimeType: 'application/json' }] }
      } catch {
        return { contents: [{ uri: 'cesium://scene/camera', text: '{"error":"no browser connected"}', mimeType: 'application/json' }] }
      }
    },
  )

  server.registerResource(
    'layers',
    'cesium://scene/layers',
    { description: '当前已加载的图层列表（ID、名称、类型、可见性）', mimeType: 'application/json' },
    async () => {
      try {
        const result = await dependencies.sendToBrowser('listLayers', {})
        return { contents: [{ uri: 'cesium://scene/layers', text: JSON.stringify(result), mimeType: 'application/json' }] }
      } catch {
        return { contents: [{ uri: 'cesium://scene/layers', text: '{"error":"no browser connected"}', mimeType: 'application/json' }] }
      }
    },
  )

  server.registerResource(
    'selection',
    SELECTION_RESOURCE_URI,
    { description: '当前 thread 的完整地图选区 GeoJSON', mimeType: 'application/geo+json' },
    async () => {
      const sessionId = dependencies.resolveMapSessionId()
      const selection = dependencies.mapSessions.getOrCreate(sessionId).selection
      if (!selection) {
        throw new ResourceNotFoundError(SELECTION_RESOURCE_URI, 'No active map selection in this session')
      }
      return {
        contents: [{
          uri: SELECTION_RESOURCE_URI,
          text: JSON.stringify(selectionGeoJson(selection)),
          mimeType: 'application/geo+json',
        }],
      }
    },
  )

  server.registerResource(
    'asset',
    new ResourceTemplate(ASSET_RESOURCE_URI_TEMPLATE, { list: undefined }),
    { description: '当前 thread 已上传 SHP/GeoJSON asset 的完整 GeoJSON', mimeType: 'application/geo+json' },
    async (uri, variables) => {
      const sessionId = dependencies.resolveMapSessionId()
      const rawAssetId = variables.assetId
      const assetId = Array.isArray(rawAssetId) ? rawAssetId[0] : rawAssetId
      if (!assetId) throw new ResourceNotFoundError(uri.href, 'Asset id is missing')
      const asset = dependencies.assetStore.get(sessionId, assetId)
      const bytes = dependencies.assetStore.getGeoJsonBytes(sessionId, assetId)
      if (!asset || !bytes) {
        throw new ResourceNotFoundError(uri.href, 'Map asset not found in this session')
      }
      return {
        contents: [{
          uri: uri.href,
          text: new TextDecoder().decode(bytes),
          mimeType: 'application/geo+json',
        }],
      }
    },
  )
}
