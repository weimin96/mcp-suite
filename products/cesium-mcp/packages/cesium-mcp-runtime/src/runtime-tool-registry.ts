import { isControlSessionId } from '@mcp-suite/map-connection/server'
import { registerAppTool } from '@modelcontextprotocol/ext-apps/server'
import { McpServer } from '@modelcontextprotocol/server'
import type {
  AnyToolHandler,
  CallToolResult,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from '@modelcontextprotocol/server'
import { z } from 'zod'
import { normalizeCesiumToolLocale } from 'cesium-mcp-contracts'
import type { JsonSchema } from 'cesium-mcp-contracts'

import {
  cesiumRuntimeCoreGeometryToolNames,
  cesiumRuntimeForwardedToolNames,
  cesiumRuntimeToolsetDescriptions,
  cesiumRuntimeToolsets,
  getCesiumRuntimeToolMetadata,
} from './tool-manifest.js'
import {
  createMcpInputSchema,
  createMcpInputSchemaWithAdvertisedSchema,
  createMcpOutputSchema,
} from './mcp-schema.js'
import { attachStructuredContent, markToolResultError } from './tool-result.js'
import { MAP_SESSION_ID_PATTERN } from './map-session-id.js'

export const TOOLSETS: Readonly<Record<string, readonly string[]>> = cesiumRuntimeToolsets
export const TOOLSET_DESCRIPTIONS: Readonly<Record<string, string>> = cesiumRuntimeToolsetDescriptions

export function readToolsets(value: string | undefined) {
  const configured = value?.trim()
  const all = configured === 'all'
  const sets = all
    ? Object.keys(TOOLSETS)
    : configured
      ? configured.split(',').map(name => name.trim()).filter(name => name in TOOLSETS)
      : ['deerflow']
  return { all, sets: new Set(sets) }
}

export const toolToToolset = new Map<string, string>()
for (const [setName, tools] of Object.entries(TOOLSETS)) {
  if (setName === 'deerflow') continue
  for (const tool of tools) toolToToolset.set(tool, setName)
}
toolToToolset.set('addVisualization', 'deerflow')
toolToToolset.set('manageLayer', 'deerflow')

const RESOURCE_INPUT_META: Readonly<Record<string, Record<string, unknown>>> = {
  addGeoJsonLayer: {
    version: 1,
    argument: 'data',
    mimeTypes: ['application/geo+json'],
    decode: 'json',
    maxBytes: 16 * 1024 * 1024,
  },
  addVisualization: {
    version: 1,
    argument: 'data',
    mimeTypes: ['application/geo+json'],
    decode: 'json',
    maxBytes: 16 * 1024 * 1024,
  },
}

const CESIUM_APP_RESOURCE_URI = 'ui://cesium/viewer'
const MCP_APP_TOOL_NAMES = new Set([
  ...cesiumRuntimeCoreGeometryToolNames,
  'showMap',
  'flyTo',
  'zoomToExtent',
  'setSceneMode',
  'addGeoJsonLayer',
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
  'getSelection',
  'getMapAssetResource',
  'selectCurrentArea',
  'loadAssetLayer',
  'exportMapArtifact',
  'requestMapInteraction',
])

export function toolMeta(name: string, toolset?: string): Record<string, unknown> | undefined {
  const resourceInput = RESOURCE_INPUT_META[name]
  const ui = MCP_APP_TOOL_NAMES.has(name)
    ? {
        resourceUri: CESIUM_APP_RESOURCE_URI,
        visibility: ['model', 'app'],
      }
    : undefined
  if (!toolset && !resourceInput && !ui) return undefined
  return {
    ...(toolset ? { toolset } : {}),
    ...(resourceInput ? { resourceInput } : {}),
    ...(ui ? { ui, 'ui/resourceUri': ui.resourceUri } : {}),
  }
}

export interface StoredToolDefinition {
  name: string
  description: string
  inputSchema: StandardSchemaWithJSON
  boundInputSchema: StandardSchemaWithJSON
  inputJsonSchema: JsonSchema
  outputSchema?: StandardSchemaWithJSON
  outputJsonSchema?: JsonSchema
  annotations: ToolAnnotations
  handler: AnyToolHandler
  invoke: (params: Record<string, unknown>) => Promise<CallToolResult>
}

export interface RuntimeToolState {
  enabledSets: Set<string>
  enabledTools: Set<string>
}

export function applyToolDef(
  server: McpServer,
  definition: StoredToolDefinition,
  boundSession = false,
): void {
  const toolset = toolToToolset.get(definition.name)
  const meta = toolMeta(definition.name, toolset)
  const config = {
    description: definition.description,
    inputSchema: boundSession ? definition.boundInputSchema : definition.inputSchema,
    ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
    annotations: definition.annotations,
    ...(meta ? { _meta: meta } : {}),
  }
  if (MCP_APP_TOOL_NAMES.has(definition.name)) {
    registerAppTool(
      server,
      definition.name,
      config as Parameters<typeof registerAppTool>[2],
      definition.handler as never,
    )
    return
  }
  server.registerTool(definition.name, config, definition.handler as never)
}

function localizeToolSchema(
  schema: JsonSchema,
  parameterDescriptions: Readonly<Record<string, string>> = {},
): JsonSchema {
  const properties = schema.properties && typeof schema.properties === 'object'
    ? schema.properties as Record<string, JsonSchema>
    : {}
  const localizedProperties = Object.fromEntries(
    Object.entries(properties).map(([name, property]) => [
      name,
      parameterDescriptions[name]
        ? { ...property, description: parameterDescriptions[name] }
        : property,
    ]),
  )
  return {
    ...schema,
    properties: localizedProperties,
  }
}

type LegacyToolHandler<Shape extends z.ZodRawShape> = (
  params: z.infer<z.ZodObject<Shape>>,
) => Promise<CallToolResult>

/** Tool handlers capture one Runtime's state, while manifest metadata is shared. */
export function createRuntimeToolRegistry(locale: string | undefined, trustedSession: () => string | undefined) {
  const toolDefs = new Map<string, StoredToolDefinition>()
  const localeKey = normalizeCesiumToolLocale(locale)

  function withBrowserSessionSchema(
    schema: JsonSchema,
    parameterDescriptions: Readonly<Record<string, string>> = {},
  ): JsonSchema {
    const localizedSchema = localizeToolSchema(schema, parameterDescriptions)
    return {
      ...localizedSchema,
      properties: {
        ...(localizedSchema.properties as Record<string, JsonSchema> | undefined),
        sessionId: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          pattern: MAP_SESSION_ID_PATTERN.source,
          description: localeKey === 'zh-CN'
            ? '目标浏览器 session ID（多浏览器路由，可选）'
            : 'Target browser session ID for multi-browser routing (optional)',
        },
      },
    }
  }

  function registerTool<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    inputShape: Shape,
    annotations: ToolAnnotations,
    handler: LegacyToolHandler<Shape>,
    options?: { strictInput?: boolean },
  ): void {
    let inputSchema: StandardSchemaWithJSON
    let boundInputSchema: StandardSchemaWithJSON
    let outputSchema: StandardSchemaWithJSON | undefined
    let outputJsonSchema: JsonSchema | undefined
    let jsonSchema: JsonSchema

    const metadata = getCesiumRuntimeToolMetadata(name, localeKey)
    if (metadata) {
      description = metadata.description
      annotations = metadata.annotations
      const boundJsonSchema = localizeToolSchema(
        metadata.inputSchema,
        metadata.parameterDescriptions,
      )
      jsonSchema = withBrowserSessionSchema(
        metadata.inputSchema,
        metadata.parameterDescriptions,
      )
      inputSchema = createMcpInputSchema(jsonSchema)
      boundInputSchema = createMcpInputSchemaWithAdvertisedSchema(
        inputSchema,
        boundJsonSchema,
      )
      outputJsonSchema = name === 'screenshot' ? undefined : metadata.outputSchema
      outputSchema = name === 'screenshot' ? undefined : createMcpOutputSchema(metadata.outputSchema)
    } else {
      const object = options?.strictInput ? z.strictObject : z.object
      const boundSchema = object(inputShape)
      const schema = object({
        ...inputShape,
        sessionId: z.string().regex(MAP_SESSION_ID_PATTERN).optional().describe(
          localeKey === 'zh-CN'
            ? '目标浏览器 session ID（多浏览器路由，可选）'
            : 'Target browser session ID for multi-browser routing (optional)',
        ),
      })
      jsonSchema = z.toJSONSchema(schema) as JsonSchema
      inputSchema = schema
      boundInputSchema = createMcpInputSchemaWithAdvertisedSchema(
        schema,
        z.toJSONSchema(boundSchema) as JsonSchema,
      )
    }

    const invoke = handler as unknown as (
      params: Record<string, unknown>,
    ) => Promise<CallToolResult>
    const normalizedInvoke = metadata
      ? async (params: Record<string, unknown>) => attachStructuredContent(await invoke(params))
      : async (params: Record<string, unknown>) => markToolResultError(await invoke(params))

    toolDefs.set(name, {
      name,
      description,
      inputSchema,
      boundInputSchema,
      inputJsonSchema: jsonSchema,
      outputSchema,
      outputJsonSchema,
      annotations,
      // Explicit tool arguments come from untrusted callers on both stdio and HTTP.
      // Internal recovery dispatch uses invoke directly with a previously resolved session.
      handler: (async (params: Record<string, unknown>) => {
        if (isControlSessionId(params?.sessionId) && trustedSession() !== params.sessionId) {
          throw new Error('Reserved browser session')
        }
        return normalizedInvoke(params)
      }) as unknown as AnyToolHandler,
      invoke: normalizedInvoke,
    })
  }

  function registerSharedBrowserForwarders(
    sendToBrowser: (action: string, params: Record<string, unknown>) => Promise<unknown>,
  ): void {
    for (const name of cesiumRuntimeForwardedToolNames) {
      registerTool(
        name,
        '',
        {},
        {},
        async params => {
          let result = await sendToBrowser(name, params)
          if (name === 'addGeoJsonLayer' && result && typeof result === 'object' && 'simplifiedPreview' in result) {
            // The Viewer uses this flag for display feedback. The MCP result uses the published bridge envelope.
            const { simplifiedPreview: _preview, ...publicResult } = result
            result = publicResult
          }
          return {
            content: [{
              type: 'text' as const,
              text: JSON.stringify(result ?? { success: true }),
            }],
          }
        },
      )
    }
  }

  return { toolDefs, localeKey, registerTool, registerSharedBrowserForwarders }
}

export type RuntimeToolRegistry = ReturnType<typeof createRuntimeToolRegistry>

export function createToolState(toolsets: Iterable<string>): RuntimeToolState {
  const enabledSets = new Set(toolsets)
  const enabledTools = new Set<string>()
  for (const setName of enabledSets) {
    for (const tool of TOOLSETS[setName] ?? []) enabledTools.add(tool)
  }
  return { enabledSets, enabledTools }
}

export function enableToolset(
  server: McpServer,
  state: RuntimeToolState,
  toolDefs: ReadonlyMap<string, StoredToolDefinition>,
  setName: string,
  boundSession = false,
): string[] {
  const tools = TOOLSETS[setName]
  if (!tools) return []
  const added: string[] = []
  for (const toolName of tools) {
    if (!state.enabledTools.has(toolName)) {
      state.enabledTools.add(toolName)
      const definition = toolDefs.get(toolName)
      if (definition) {
        applyToolDef(server, definition, boundSession)
        added.push(toolName)
      }
    }
  }
  state.enabledSets.add(setName)
  return added
}
