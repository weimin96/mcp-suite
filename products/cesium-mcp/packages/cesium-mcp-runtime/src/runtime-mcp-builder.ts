import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  TOOLSETS,
  TOOLSET_DESCRIPTIONS,
  applyToolDef,
  createToolState,
  enableToolset,
} from './runtime-tool-registry.js'
import type { RuntimeToolRegistry, RuntimeToolState } from './runtime-tool-registry.js'
import {
  registerSessionListTool,
} from './runtime-session-tools.js'
import type { RuntimeSessionToolDependencies } from './runtime-session-tools.js'

export interface BuildMcpServerOptions {
  toolsets?: Iterable<string>
  dynamicDiscovery?: boolean
  /** Hide explicit browser session routing from tools because the HTTP request is thread-bound. */
  boundSession?: boolean
  /** Register diagnostic fixtures required by the official MCP conformance suite. */
  conformance?: boolean
}

export interface RuntimeMcpBuilderDependencies {
  createServer: () => McpServer
  registerResources: (server: McpServer) => void
  sessionTools: RuntimeSessionToolDependencies
  registry: Pick<RuntimeToolRegistry, 'toolDefs' | 'localeKey'>
}

function registerQuickstartPrompt(server: McpServer): void {
  server.registerPrompt(
    'cesium-quickstart',
    { description: 'Quick reference for using Cesium MCP tools' },
    async () => ({
      messages: [{
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: `Cesium MCP Quick Start Guide:

1. **View**: flyTo / zoomToExtent to navigate, getView to inspect the camera, setSceneMode for 2D/3D
2. **Geometry drawing**: addMarker for a point, addPolyline for an open line/path (2+ coordinate pairs), addPolygon for a closed area (3+ coordinate pairs); updateEntity to edit display properties or replace the full vertex list of a line or simple polygon without changing its ID and removeEntity to delete an entity
3. **Vector datasets**: addGeoJsonLayer for GeoJSON features and multi-feature point/line/polygon collections
4. **Visualization**: addVisualization for heatmap, grid/hex heatmap, flow/OD lines, 3D bars, and pulse points
5. **Layer management**: listLayers + getLayerSchema/getLayerCapabilities to inspect; manageLayer to style, show/hide, remove, or clear
6. **3D & services**: load3dTiles, load3dGaussianSplat, loadTerrain, loadImageryService, loadCzml, loadKml
7. **GIS interaction**: measure/selectByArea, or use getMapContext/getSelection/selectCurrentArea for thread-scoped workflows
8. **Advanced tools**: opt into additional toolsets (entity, camera, animation, scene, geolocation, etc.) for specialized operations

All entity/layer operations return an ID for subsequent updates or removal.`,
        },
      }],
    }),
  )
}

function registerDiscoveryTools(
  server: McpServer,
  state: RuntimeToolState,
  toolDefs: RuntimeToolRegistry['toolDefs'],
  boundSession = false,
): void {
  server.registerTool(
    'list_toolsets',
    {
      description: 'List all available tool groups and their enabled status. Call this to discover additional capabilities before asking the user to configure anything.',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        title: 'List Toolsets',
      },
    },
    async () => {
      const groups = Object.entries(TOOLSETS).map(([name, tools]) => ({
        name,
        description: TOOLSET_DESCRIPTIONS[name] ?? '',
        tools: tools.length,
        enabled: state.enabledSets.has(name),
        toolNames: tools,
      }))
      return { content: [{ type: 'text' as const, text: JSON.stringify(groups, null, 2) }] }
    },
  )

  server.registerTool(
    'enable_toolset',
    {
      description: 'Enable a tool group to make its tools available. Call list_toolsets first to see available groups.',
      inputSchema: z.object({
        toolset: z.string().min(1).max(64).describe('Name of the toolset to enable (e.g. "camera", "animation", "entity-ext")'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
        title: 'Enable Toolset',
      },
    },
    async ({ toolset }) => {
      if (!(toolset in TOOLSETS)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Unknown toolset "${toolset}". Available: ${Object.keys(TOOLSETS).join(', ')}`,
          }],
          isError: true,
        }
      }
      if (state.enabledSets.has(toolset)) {
        return {
          content: [{
            type: 'text' as const,
            text: `Toolset "${toolset}" is already enabled.`,
          }],
        }
      }
      const added = enableToolset(server, state, toolDefs, toolset, boundSession)
      server.sendToolListChanged()
      return {
        content: [{
          type: 'text' as const,
          text: `Enabled toolset "${toolset}" — ${added.length} new tools available: ${added.join(', ')}`,
        }],
      }
    },
  )
}

function registerConformanceTools(server: McpServer): void {
  server.registerTool('test_missing_capability', {
    description: 'MCP conformance fixture for client capability enforcement',
    inputSchema: z.object({}),
  }, async () => ({
    content: [{ type: 'text', text: 'Sampling capability is available' }],
  }))

  server.registerTool('test_streaming_elicitation', {
    description: 'MCP conformance fixture for response stream validation',
    inputSchema: z.object({}),
  }, async () => ({
    content: [{ type: 'text', text: 'Conformance stream completed' }],
  }))

  server.registerTool('test_logging_tool', {
    description: 'MCP conformance fixture for log-level validation',
    inputSchema: z.object({}),
  }, async () => ({
    content: [{ type: 'text', text: 'Conformance logging check completed' }],
  }))
}

export function buildRuntimeMcpServer(
  options: BuildMcpServerOptions,
  dependencies: RuntimeMcpBuilderDependencies,
): McpServer {
  const { toolDefs, localeKey } = dependencies.registry
  const state = createToolState(options.toolsets ?? Object.keys(TOOLSETS))
  const server = dependencies.createServer()
  dependencies.registerResources(server)
  registerQuickstartPrompt(server)

  for (const toolName of state.enabledTools) {
    const definition = toolDefs.get(toolName)
    if (definition) applyToolDef(server, definition, options.boundSession)
  }

  if (options.dynamicDiscovery) registerDiscoveryTools(server, state, toolDefs, options.boundSession)
  registerSessionListTool(server, options.boundSession ?? false, dependencies.sessionTools, localeKey)
  if (options.conformance) {
    registerConformanceTools(server)
  }
  return server
}
