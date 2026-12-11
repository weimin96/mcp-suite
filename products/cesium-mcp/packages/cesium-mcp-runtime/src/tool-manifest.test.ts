import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'
import {
  cesiumBrowserToolContracts,
  cesiumBrowserToolsetDefinitions,
  cesiumBrowserToolsetNames,
  cesiumSharedToolNames,
} from 'cesium-mcp-contracts'
import {
  cesiumRuntimeCommandToolNames,
  cesiumRuntimeCoreGeometryToolNames,
  cesiumRuntimeForwardedToolNames,
  cesiumRuntimeMetaToolNames,
  cesiumRuntimeOnlyToolNames,
  cesiumRuntimeAlwaysToolNames,
  cesiumRuntimeSessionToolNames,
  cesiumRuntimeSpecialSharedToolNames,
  cesiumRuntimeToolsetDescriptions,
  cesiumRuntimeToolsets,
  getCesiumRuntimeToolMetadata,
} from './tool-manifest.js'

describe('runtime tool manifest', () => {
  const runtimeSource = readFileSync(new URL('./runtime-app.ts', import.meta.url), 'utf8')
  const cliSource = readFileSync(new URL('./runtime-cli.ts', import.meta.url), 'utf8')
  const registrySource = readFileSync(new URL('./runtime-tool-registry.ts', import.meta.url), 'utf8')
  const specialToolSource = readFileSync(new URL('./runtime-special-tools.ts', import.meta.url), 'utf8')
  const sessionToolSource = readFileSync(new URL('./runtime-session-tools.ts', import.meta.url), 'utf8')
  const workToolSource = readFileSync(new URL('./runtime-work-tools.ts', import.meta.url), 'utf8')
  const builderSource = readFileSync(new URL('./runtime-mcp-builder.ts', import.meta.url), 'utf8')

  it('derives every shared toolset from the canonical contracts package', () => {
    for (const name of cesiumBrowserToolsetNames) {
      const runtimeNames = cesiumRuntimeToolsets[name]
      const sharedNames = cesiumBrowserToolsetDefinitions[name].names

      expect(runtimeNames.slice(0, sharedNames.length)).toEqual(sharedNames)
      if (name !== 'scene') expect(runtimeNames).toHaveLength(sharedNames.length)
    }
  })

  it('derives localized registration metadata from the canonical contracts', () => {
    for (const contract of cesiumBrowserToolContracts) {
      const metadata = getCesiumRuntimeToolMetadata(contract.name, 'en')!
      expect(metadata.description).toBe(contract.description)
      expect(metadata.inputSchema).toBe(contract.inputSchema)
      expect(metadata.outputSchema).toBe(contract.outputSchema)
      expect(metadata.annotations).toEqual({
        title: contract.title,
        readOnlyHint: contract.annotations.readOnlyHint,
        destructiveHint: contract.annotations.destructiveHint,
        idempotentHint: contract.annotations.idempotentHint,
        openWorldHint: contract.annotations.openWorldHint,
      })
    }

    const chineseGaussian = getCesiumRuntimeToolMetadata('load3dGaussianSplat', 'zh-CN')!
    expect(chineseGaussian.description).toContain('高斯泼溅')
    expect(chineseGaussian.parameterDescriptions.url).toContain('tileset.json')
    expect(getCesiumRuntimeToolMetadata('setIonToken', 'en')).toBeUndefined()
  })

  it('reuses canonical toolset descriptions', () => {
    for (const name of cesiumBrowserToolsetNames) {
      expect(cesiumRuntimeToolsetDescriptions[name]).toBe(
        cesiumBrowserToolsetDefinitions[name].description,
      )
    }
    expect(cesiumRuntimeToolsetDescriptions['map-session']).toContain('Thread-scoped map context')
    expect(cesiumRuntimeToolsetDescriptions.deerflow).toContain('DeerFlow')
    expect(cesiumRuntimeToolsets['map-session']).toEqual(cesiumRuntimeSessionToolNames)
    expect(cesiumRuntimeToolsetDescriptions.work).toContain('Work')
    expect(cesiumRuntimeToolsets.work).toEqual([
      'work_list', 'work_get', 'work_save', 'work_open', 'work_share',
    ])
  })

  it('keeps runtime-specific browser and map-session commands explicit', () => {
    expect(cesiumRuntimeOnlyToolNames).toEqual([
      'showMap',
      'setIonToken',
      'addVisualization',
      'manageLayer',
    ])
    expect(cesiumRuntimeAlwaysToolNames).toEqual(['listSessions'])
    expect(cesiumRuntimeToolsets.scene).toEqual([
      ...cesiumBrowserToolsetDefinitions.scene.names,
      'setIonToken',
    ])
    expect(cesiumRuntimeToolsets.deerflow).toEqual(expect.arrayContaining([
      'showMap',
      'addVisualization',
      'manageLayer',
      'getMapContext',
      'addGeoJsonLayer',
      'exportMapArtifact',
    ]))
    expect(cesiumRuntimeCoreGeometryToolNames).toEqual([
      'addMarker', 'addPolyline', 'addPolygon', 'addModel', 'updateEntity', 'removeEntity',
    ])
    expect(cesiumRuntimeToolsets.deerflow).toEqual(expect.arrayContaining([
      ...cesiumRuntimeCoreGeometryToolNames,
    ]))
    for (const name of cesiumRuntimeCoreGeometryToolNames) {
      expect(cesiumBrowserToolsetDefinitions.entity.names).toContain(name)
      expect(cesiumSharedToolNames).toContain(name)
    }
    expect(new Set(cesiumRuntimeToolsets.deerflow).size).toBe(cesiumRuntimeToolsets.deerflow.length)
    expect(cesiumRuntimeToolsets.deerflow).not.toContain('screenshot')
    expect(cesiumRuntimeCommandToolNames).toEqual([
      ...cesiumSharedToolNames,
      'showMap',
      'setIonToken',
      'addVisualization',
      'manageLayer',
      ...cesiumRuntimeSessionToolNames,
      'work_list',
      'work_get',
      'work_save',
      'work_open',
      'work_share',
    ])
  })

  it('keeps MCP discovery tools outside the Cesium command inventory', () => {
    expect(cesiumRuntimeMetaToolNames).toEqual(['list_toolsets', 'enable_toolset'])
    expect(cesiumRuntimeMetaToolNames.some(name => cesiumRuntimeCommandToolNames.includes(name))).toBe(false)
  })

  it('does not publish duplicate command names', () => {
    expect(new Set(cesiumRuntimeCommandToolNames).size).toBe(cesiumRuntimeCommandToolNames.length)
  })

  it('splits shared tools into generic forwarders and explicit special handlers', () => {
    expect(cesiumRuntimeForwardedToolNames).toHaveLength(62)
    expect(new Set([
      ...cesiumRuntimeForwardedToolNames,
      ...cesiumRuntimeSpecialSharedToolNames,
    ])).toEqual(new Set(cesiumSharedToolNames))
  })

  it('keeps only special and runtime-specific commands as concrete registrations', () => {
    const concreteSource = specialToolSource + '\n' + sessionToolSource + '\n' + workToolSource
    const registeredNames = [...concreteSource.matchAll(/(?<!\.)registerTool\(\s*'([^']+)'/g)]
      .map(match => match[1]!)

    expect(new Set(registeredNames).size).toBe(registeredNames.length)
    expect([...registeredNames].sort()).toEqual([
      ...cesiumRuntimeSpecialSharedToolNames,
      ...cesiumRuntimeOnlyToolNames,
      ...cesiumRuntimeSessionToolNames,
      'work_list',
      'work_get',
      'work_save',
      'work_open',
      'work_share',
    ].sort())
    expect(registrySource).toContain('for (const name of cesiumRuntimeForwardedToolNames)')
  })

  it('keeps listSessions always-on outside filtered runtime toolsets', () => {
    for (const name of cesiumRuntimeAlwaysToolNames) {
      expect(sessionToolSource).toMatch(new RegExp(`server\\.registerTool\\(\\s*'${name}'`))
      expect(Object.values(cesiumRuntimeToolsets).flat()).not.toContain(name)
    }
  })

  it('builds shared runtime validation from canonical JSON Schema', () => {
    expect(registrySource).toContain('inputSchema = createMcpInputSchema(jsonSchema)')
    expect(registrySource).toContain(
      "outputSchema = name === 'screenshot' ? undefined : createMcpOutputSchema(metadata.outputSchema)",
    )
  })

  it('matches the concrete MCP discovery registrations', () => {
    for (const name of cesiumRuntimeMetaToolNames) {
      expect(builderSource).toMatch(new RegExp(`server\\.registerTool\\(\\s*'${name}'`))
    }
  })

  it('uses the SDK v2 dual-era serving entries', () => {
    expect(runtimeSource).toContain('createMcpHandler(({ requestInfo }) =>')
    expect(cliSource).toContain('serveStdio(() => buildMcpServer({')
    expect(runtimeSource).not.toContain('@modelcontextprotocol/sdk')
  })
})
