import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { cesiumLayerCapabilities } from 'cesium-mcp-contracts'

import { shapeLayerCapabilitiesResult } from './layer-capability-result.js'
import type { RuntimeToolRegistry } from './runtime-tool-registry.js'
import { ProxyAgent } from 'undici'

const MAX_GEOCODE_RESPONSE_BYTES = 1024 * 1024
const GEOCODE_TIMEOUT_MS = 10_000

const facadeGradientSchema = z.record(
  z.string().min(1).max(16),
  z.string().min(1).max(64),
).refine(value => {
  const entries = Object.entries(value)
  return entries.length >= 2
    && entries.length <= 16
    && entries.every(([offset]) => {
      const numeric = Number(offset)
      return Number.isFinite(numeric) && numeric >= 0 && numeric <= 1
    })
}, {
  message: 'Heatmap gradient must contain 2-16 numeric stops between 0 and 1',
})

const facadeStyleSchema = z.record(
  z.string().min(1).max(100),
  z.union([z.string().max(500), z.number().finite(), facadeGradientSchema]),
).refine(value => Object.keys(value).length <= 32, {
  message: 'At most 32 style fields are allowed',
})

function layerCapabilityById(id: string) {
  const capability = cesiumLayerCapabilities.find(candidate => candidate.id === id)
  if (!capability) throw new Error(`Unknown layer capability: ${id}`)
  return capability
}

function normalizeFacadeControlValue(
  capabilityId: string,
  key: string,
  value: string | number | Record<string, string>,
): {
  target: string
  paramKey: string
  transform?: string
  value: string | number | Record<string, string>
} {
  const capability = layerCapabilityById(capabilityId)
  const control = capability.controls.find(candidate => candidate.key === key)
  if (!control) {
    throw new Error(
      `Unsupported style field "${key}" for ${capability.label}. Supported: ${capability.controls.map(item => item.key).join(', ')}`,
    )
  }

  let normalized: string | number | Record<string, string>
  if (control.input === 'gradient') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Gradient style must be an object of numeric stops to colors')
    }
    const entries = Object.entries(value)
    if (entries.length < 2 || entries.length > 16) {
      throw new Error('Gradient style must contain 2-16 color stops')
    }
    for (const [offset, color] of entries) {
      const numeric = Number(offset)
      if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1 || typeof color !== 'string' || !color.trim()) {
        throw new Error('Gradient style contains an invalid stop')
      }
    }
    normalized = value
  } else if (control.input === 'color') {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Style field "${key}" must be a color string`)
    }
    normalized = value.trim()
  } else {
    const numeric = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(numeric)) {
      throw new Error(`Style field "${key}" must be numeric`)
    }
    if (control.integer && !Number.isInteger(numeric)) {
      throw new Error(`Style field "${key}" must be an integer`)
    }
    if (control.min !== undefined && numeric < control.min) {
      throw new Error(`Style field "${key}" must be >= ${control.min}`)
    }
    if (control.max !== undefined && numeric > control.max) {
      throw new Error(`Style field "${key}" must be <= ${control.max}`)
    }
    normalized = numeric
  }

  return {
    target: control.target,
    paramKey: control.paramKey ?? control.key,
    ...(control.transform ? { transform: control.transform } : {}),
    value: normalized,
  }
}

function normalizeVisualizationStyle(
  capabilityId: string,
  style: Record<string, string | number | Record<string, string>> | undefined,
): Record<string, unknown> {
  if (!style) return {}
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(style)) {
    const control = normalizeFacadeControlValue(capabilityId, key, value)
    normalized[control.paramKey] = control.value
  }
  return normalized
}

function normalizeManagedLayerStyle(
  capabilityId: string,
  style: Record<string, string | number | Record<string, string>>,
): Record<string, Record<string, unknown>> {
  const buckets: Record<string, Record<string, unknown>> = {}
  for (const [key, value] of Object.entries(style)) {
    const control = normalizeFacadeControlValue(capabilityId, key, value)
    let transformed: unknown = control.value
    if (control.transform === 'tileColor') {
      if (typeof transformed !== 'string') throw new Error('3D Tiles color must be a string')
      transformed = `color('${transformed.split("'").join("\\'")}')`
    } else if (control.transform === 'stringNumber') {
      transformed = String(transformed)
    }
    const bucket = buckets[control.target] ?? {}
    bucket[control.paramKey] = transformed
    buckets[control.target] = bucket
  }
  return buckets
}

function facadeToolError(error: unknown): CallToolResult {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    }],
    isError: true,
  }
}

export interface RuntimeSpecialToolDependencies {
  sendToBrowser: (action: string, params: Record<string, unknown>) => Promise<unknown>
  resolveMapSessionId: (sessionId?: string) => string
  nativeViewerUrl?:()=>string|undefined
  waitForBrowserSession: (sessionId: string) => Promise<{ connected: boolean; waitedMs: number }>
  asRecord: (value: unknown) => Record<string, unknown> | undefined
  readBridgeData: (value: unknown) => unknown
  readFetchBodyWithLimit: (
    response: Response,
    maxBytes: number,
    limitMessage: string,
  ) => Promise<Uint8Array>
}

// The upstream Nominatim quota applies to the process across Runtime instances.
let nextGeocodeTime = 0

export function registerRuntimeSpecialToolDefinitions(
  dependencies: RuntimeSpecialToolDependencies,
  { registerTool }: Pick<RuntimeToolRegistry, 'registerTool'>,
  env: NodeJS.ProcessEnv,
): () => Promise<void> | undefined {
  const proxyUrl = env.HTTPS_PROXY || env.HTTP_PROXY || env.ALL_PROXY
  let proxyDispatcher: ProxyAgent | undefined

  registerTool(
    'screenshot',
    '截取当前地图视图（返回 PNG 图像；如需保存文件请使用 exportMapArtifact）',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Screenshot' },
    async () => {
      const result = await dependencies.sendToBrowser('screenshot', {})
      const structured = result as {
        success?: boolean
        data?: { dataUrl?: string; width?: number; height?: number }
      } | null
      const screenshot = structured?.data
      if (screenshot?.dataUrl) {
        return {
          content: [{
            type: 'image' as const,
            data: screenshot.dataUrl.replace(/^data:image\/\w+;base64,/, ''),
            mimeType: 'image/png',
          }],
        }
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
    },
  )

  registerTool(
    'getView',
    '获取当前相机视角信息（经纬度、高度、角度）',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get View' },
    async () => {
      const result = await dependencies.sendToBrowser('getView', {})
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
  )

  registerTool(
    'getSceneMode',
    '获取当前二维/三维场景模式',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Scene Mode' },
    async () => {
      const result = await dependencies.sendToBrowser('getSceneMode', {})
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
  )

  registerTool(
    'listLayers',
    '获取当前所有图层列表（含 ID、名称、类型、可见性）',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'List Layers' },
    async () => {
      const result = await dependencies.sendToBrowser('listLayers', {})
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
  )

  registerTool(
    'getLayerCapabilities',
    '获取系统支持的图层类型及其可调样式能力。省略 capabilityId 时仅返回紧凑类型索引；传入 capabilityId 时返回该类型完整控件、参数范围和目标 style bucket',
    {
      capabilityId: z.string().min(1).max(100).optional().describe('可选 capability id；传入后仅返回该类型的完整样式能力'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Layer Capabilities' },
    async params => {
      const result = await dependencies.sendToBrowser('getLayerCapabilities', {})
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify(shapeLayerCapabilitiesResult(result, params.capabilityId)),
        }],
      }
    },
  )

  registerTool(
    'getLayerSchema',
    '获取图层字段结构与样式能力 — 返回字段名、类型、示例值，以及 capability/styleControls；适用于所有受管图层',
    { layerId: z.string().describe('图层ID（可通过 listLayers 获取）') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Get Layer Schema' },
    async params => {
      const result = await dependencies.sendToBrowser('getLayerSchema', params)
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
  )

  registerTool(
    'showMap',
    '打开当前 thread 的交互式 Cesium 地图，并等待 Viewer WebSocket 完成握手。需要地图渲染、图层加载、框选或其他浏览器交互时，应先调用本工具；成功返回 connected=true 后再执行后续 Cesium 操作。不会修改地图数据或查询业务数据。',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Show Map' },
    async () => {
      const sessionId = dependencies.resolveMapSessionId()
      const nativeUrl=dependencies.nativeViewerUrl?.()
      if(nativeUrl)return {content:[{type:'text' as const,text:JSON.stringify({success:true,connected:false,sessionId,viewerUrl:nativeUrl,message:'Open the Viewer link before issuing browser-dependent commands.'})}],structuredContent:{sessionId,viewerUrl:nativeUrl}}
      const status = await dependencies.waitForBrowserSession(sessionId)
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            success: status.connected,
            connected: status.connected,
            sessionId,
            waitedMs: status.waitedMs,
            ...(status.connected
              ? { message: 'Cesium Viewer is connected and ready.' }
              : {
                  message: 'Cesium Viewer did not connect within the handshake window. The host should keep/open the MCP App panel and retry showMap before browser-dependent commands.',
                }),
          }),
        }],
        ...(status.connected ? {} : { isError: true }),
      }
    },
  )

  registerTool(
    'addVisualization',
    '添加专题可视化图层。统一支持连续/网格/蜂窝热力、飞线、OD迁徙、3D柱状、动态扩散点、比例符号点和3D拉伸面；用 style 传该类型 capability 中声明的参数',
    {
      kind: z.enum(['heatmap', 'grid-heatmap', 'hex-heatmap', 'flow', 'od', 'bar-3d', 'pulse', 'proportional-symbol', 'extruded-polygon']).describe('可视化类型'),
      id: z.string().max(256).optional().describe('图层 ID；省略时自动生成'),
      name: z.string().max(200).optional().describe('图层名称'),
      data: z.record(z.string(), z.unknown()).describe('GeoJSON FeatureCollection'),
      weightField: z.string().min(1).max(200).optional().describe('热力图权重字段'),
      valueField: z.string().min(1).max(200).optional().describe('柱状图、扩散点、比例符号点或3D拉伸面的权重字段'),
      style: facadeStyleSchema.optional().describe('类型专属样式；字段可由 getLayerCapabilities 查询'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, title: 'Add Visualization' },
    async params => {
      try {
        const base = {
          ...(params.id ? { id: params.id } : {}),
          ...(params.name ? { name: params.name } : {}),
          data: params.data,
        }
        let action: string
        let capabilityId: string
        let extra: Record<string, unknown>
        switch (params.kind) {
          case 'heatmap':
            action = 'addHeatmap'; capabilityId = 'kernel-heatmap'; extra = { mode: 'kernel', ...(params.weightField ? { weightField: params.weightField } : {}) }; break
          case 'grid-heatmap':
            action = 'addHeatmap'; capabilityId = 'grid-heatmap'; extra = { mode: 'grid', ...(params.weightField ? { weightField: params.weightField } : {}) }; break
          case 'hex-heatmap':
            action = 'addHeatmap'; capabilityId = 'hex-heatmap'; extra = { mode: 'hex', ...(params.weightField ? { weightField: params.weightField } : {}) }; break
          case 'flow':
            action = 'addFlowLineLayer'; capabilityId = 'flow-line'; extra = { mode: 'flow' }; break
          case 'od':
            action = 'addFlowLineLayer'; capabilityId = 'od-flow'; extra = { mode: 'od' }; break
          case 'bar-3d':
            action = 'addBarChartLayer'; capabilityId = 'bar-3d'; extra = params.valueField ? { valueField: params.valueField } : {}; break
          case 'pulse':
            action = 'addPulsePointLayer'; capabilityId = 'pulse-point'; extra = params.valueField ? { valueField: params.valueField } : {}; break
          case 'proportional-symbol':
            action = 'addProportionalSymbolLayer'; capabilityId = 'proportional-symbol'; extra = params.valueField ? { valueField: params.valueField } : {}; break
          case 'extruded-polygon':
            action = 'addExtrudedPolygonLayer'; capabilityId = 'extruded-polygon'; extra = params.valueField ? { valueField: params.valueField } : {}; break
        }
        const style = normalizeVisualizationStyle(capabilityId, params.style)
        const result = await dependencies.sendToBrowser(action, { ...base, ...extra, ...style })
        return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
      } catch (error) {
        return facadeToolError(error)
      }
    },
  )

  registerTool(
    'manageLayer',
    '统一管理已有图层：显示、隐藏、按 capability 参数调样式、删除或清空地图。样式字段直接使用 getLayerSchema/getLayerCapabilities 返回的 control key',
    {
      operation: z.enum(['show', 'hide', 'style', 'remove', 'clear']).describe('图层管理操作'),
      layerId: z.string().max(256).optional().describe('目标图层 ID；clear 操作不需要'),
      style: facadeStyleSchema.optional().describe('operation=style 时的 capability 样式键值'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false, title: 'Manage Layer' },
    async params => {
      try {
        if (params.operation === 'clear') {
          const result = await dependencies.sendToBrowser('clearAll', {})
          return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
        }
        if (!params.layerId) throw new Error(`layerId is required for operation "${params.operation}"`)
        if (params.operation === 'show' || params.operation === 'hide') {
          const result = await dependencies.sendToBrowser('setLayerVisibility', {
            id: params.layerId,
            visible: params.operation === 'show',
          })
          return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
        }
        if (params.operation === 'remove') {
          const result = await dependencies.sendToBrowser('removeLayer', { id: params.layerId })
          return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
        }
        if (!params.style || Object.keys(params.style).length === 0) {
          throw new Error('style is required for operation "style"')
        }
        const schema = dependencies.asRecord(dependencies.readBridgeData(await dependencies.sendToBrowser('getLayerSchema', {
          layerId: params.layerId,
        })))
        const capability = dependencies.asRecord(schema?.capability)
        const capabilityId = typeof capability?.id === 'string' ? capability.id : undefined
        if (!capabilityId) {
          throw new Error(`Layer "${params.layerId}" does not expose editable style capabilities`)
        }
        const buckets = normalizeManagedLayerStyle(capabilityId, params.style)
        const result = await dependencies.sendToBrowser('updateLayerStyle', { layerId: params.layerId, ...buckets })
        return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
      } catch (error) {
        return facadeToolError(error)
      }
    },
  )

  registerTool(
    'listAnimations',
    'List all active animations',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'List Animations' },
    async () => {
      const result = await dependencies.sendToBrowser('listAnimations', {})
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
    },
  )

  registerTool(
    'setIonToken',
    'Set Cesium Ion access token for loading Ion assets (3D Tiles, imagery, terrain). Must be called before loading private Ion resources.',
    { token: z.string().min(1).max(16 * 1024).describe('Cesium Ion access token') },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Set Ion Token' },
    async params => {
      const result = await dependencies.sendToBrowser('setIonToken', params)
      return { content: [{ type: 'text' as const, text: JSON.stringify(result ?? { success: true }) }] }
    },
  )

  registerTool(
    'geocode',
    '将地址、地标或地名转换为地理坐标（经纬度）。使用 OpenStreetMap Nominatim 免费服务，无需 API Key。',
    {
      address: z.string().min(1).max(500),
      countryCode: z.string().length(2).optional(),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true, title: 'Geocode Address' },
    async ({ address, countryCode }) => {
      const now = Date.now()
      const scheduledAt = Math.max(now, nextGeocodeTime)
      nextGeocodeTime = scheduledAt + 1100
      const wait = scheduledAt - now
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))

      const params = new URLSearchParams({ q: address, format: 'json', addressdetails: '1', limit: '1' })
      if (countryCode) params.set('countrycodes', countryCode)
      const ua = env.OSM_USER_AGENT || 'cesium-mcp-runtime/1.0'
      const fetchOptions: RequestInit & { dispatcher?: object } = {
        headers: { 'User-Agent': ua },
        signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
      }
      let response: Response
      try {
        if (proxyUrl) fetchOptions.dispatcher = proxyDispatcher ??= new ProxyAgent(proxyUrl)
        response = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, fetchOptions)
      } catch (error) {
        const message = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
          ? `Nominatim request timed out after ${GEOCODE_TIMEOUT_MS} ms`
          : `Nominatim request failed: ${error instanceof Error ? error.message : String(error)}`
        return { content: [{ type: 'text' as const, text: JSON.stringify({ success: false, message }) }], isError: true }
      }
      if (!response.ok) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ success: false, message: `Nominatim API error: ${response.status}` }) }], isError: true }
      }
      let data: Array<{ lat: string; lon: string; display_name: string; boundingbox?: [string, string, string, string] }>
      try {
        const bytes = await dependencies.readFetchBodyWithLimit(
          response,
          MAX_GEOCODE_RESPONSE_BYTES,
          `Nominatim response exceeds ${MAX_GEOCODE_RESPONSE_BYTES} bytes`,
        )
        const parsed = JSON.parse(Buffer.from(bytes).toString('utf8')) as unknown
        if (!Array.isArray(parsed)) throw new Error('Expected a JSON array')
        data = parsed as typeof data
      } catch (error) {
        const message = `Invalid Nominatim response: ${error instanceof Error ? error.message : String(error)}`
        return { content: [{ type: 'text' as const, text: JSON.stringify({ success: false, message }) }], isError: true }
      }
      if (!data.length) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ success: false, message: `No results found for: ${address}` }) }] }
      }
      const item = data[0]!
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            success: true,
            longitude: parseFloat(item.lon),
            latitude: parseFloat(item.lat),
            displayName: item.display_name,
            boundingBox: item.boundingbox ? {
              south: parseFloat(item.boundingbox[0]),
              north: parseFloat(item.boundingbox[1]),
              west: parseFloat(item.boundingbox[2]),
              east: parseFloat(item.boundingbox[3]),
            } : undefined,
          }),
        }],
      }
    },
  )

  return () => proxyDispatcher?.destroy()
}
