import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockCesium = vi.hoisted(() => {
  class MockColor {
    red: number
    green: number
    blue: number
    alpha: number

    constructor(red = 1, green = 1, blue = 1, alpha = 1) {
      this.red = red
      this.green = green
      this.blue = blue
      this.alpha = alpha
    }

    withAlpha(alpha: number) {
      return new MockColor(this.red, this.green, this.blue, alpha)
    }

    static fromCssColorString(value: string) {
      return parseColor(value)
    }

    static fromHsl(hue: number, saturation: number, lightness: number, alpha = 1) {
      return new MockColor(hue, saturation, lightness, alpha)
    }
  }

  Object.assign(MockColor, {
    WHITE: new MockColor(1, 1, 1, 1),
    BLACK: new MockColor(0, 0, 0, 1),
  })

  function parseColor(value: string) {
    const named: Record<string, [number, number, number]> = {
      white: [1, 1, 1],
      black: [0, 0, 0],
      red: [1, 0, 0],
      green: [0, 1, 0],
      blue: [0, 0, 1],
    }
    const normalized = value.trim().toLowerCase()
    const namedColor = named[normalized]
    if (namedColor) return new MockColor(namedColor[0], namedColor[1], namedColor[2], 1)
    const hex = normalized.match(/^#?([0-9a-f]{6})$/i)
    if (hex) {
      const n = Number.parseInt(hex[1]!, 16)
      return new MockColor(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1)
    }
    return new MockColor(0.2, 0.4, 0.6, 1)
  }

  class ConstantProperty {
    value: any
    constructor(value: any) {
      this.value = value
    }

    getValue() {
      return this.value
    }
  }

  class ColorMaterialProperty {
    color: any
    constructor(color: any) {
      this.color = color
    }
  }

  class LabelGraphics {
    constructor(options: Record<string, unknown>) {
      Object.assign(this, options)
    }
  }

  class Cartesian2 {
    x: number
    y: number
    constructor(x: number, y: number) {
      this.x = x
      this.y = y
    }
  }

  class BufferMaterial {
    color: any
    outlineColor: any
    outlineWidth: number
    size: number
    width: number
    constructor(options: Record<string, any> = {}) {
      this.color = options.color ?? new MockColor(1, 1, 1, 1)
      this.outlineColor = options.outlineColor ?? new MockColor(1, 1, 1, 1)
      this.outlineWidth = options.outlineWidth ?? 0
      this.size = options.size ?? 1
      this.width = options.width ?? 1
    }
  }

  class BufferElement {
    record: any

    bind(record: any) {
      this.record = record
    }

    getMaterial(result: any) {
      Object.assign(result, this.record.material)
      return result
    }

    setMaterial(material: any) {
      this.record.material = new BufferMaterial(material)
      this.record.setMaterialCalls++
    }
  }

  class BufferPoint extends BufferElement {}
  class BufferPolyline extends BufferElement {}
  class BufferPolygon extends BufferElement {}
  class BufferPointMaterial extends BufferMaterial {}
  class BufferPolylineMaterial extends BufferMaterial {}
  class BufferPolygonMaterial extends BufferMaterial {}

  const mockDsEntities: any[] = []
  const mockAddEntity = vi.fn((entity: any) => entity)
  const mockDataSource = {
    name: '',
    entities: { values: mockDsEntities, add: mockAddEntity },
  }
  const mockKmlDataSource = {
    name: '',
    entities: { values: [] as any[] },
  }
  const mockLoadCzml = vi.fn().mockResolvedValue(mockDataSource)
  const mockLoadKml = vi.fn().mockResolvedValue(mockKmlDataSource)
  const mockLoadGeoJson = vi.fn().mockResolvedValue(mockDataSource)
  const mockTilesetFromUrl = vi.fn()
  const mockTilesetFromIonAssetId = vi.fn()
  class MockImageryProvider {
    constructor(public options: Record<string, unknown>) {}
  }
  const mockArcGisFromUrl = vi.fn(async (url: string) => ({ kind: 'arcgis', url }))
  const mockIonFromAssetId = vi.fn(async (assetId: number) => ({ kind: 'ion', assetId }))

  return {
    MockColor,
    BufferMaterial,
    parseColor,
    mockDsEntities,
    mockAddEntity,
    mockDataSource,
    mockKmlDataSource,
    mockLoadCzml,
    mockLoadKml,
    mockLoadGeoJson,
    mockTilesetFromUrl,
    mockTilesetFromIonAssetId,
    MockImageryProvider,
    mockArcGisFromUrl,
    mockIonFromAssetId,
    ConstantProperty,
    ColorMaterialProperty,
    LabelGraphics,
    Cartesian2,
    BufferPoint,
    BufferPolyline,
    BufferPolygon,
    BufferPointMaterial,
    BufferPolylineMaterial,
    BufferPolygonMaterial,
  }
})

const mockDsEntities = mockCesium.mockDsEntities
const mockDataSource = mockCesium.mockDataSource
const mockKmlDataSource = mockCesium.mockKmlDataSource
const mockLoadCzml = mockCesium.mockLoadCzml
const mockLoadKml = mockCesium.mockLoadKml

vi.mock('cesium', () => ({
  CzmlDataSource: { load: (...args: any[]) => mockCesium.mockLoadCzml(...args) },
  KmlDataSource: { load: (...args: any[]) => mockCesium.mockLoadKml(...args) },
  GeoJsonDataSource: { load: (...args: any[]) => mockCesium.mockLoadGeoJson(...args) },
  Resource: { createIfNeeded: (url: string) => ({
    fetchJson: async () => ({ type: 'FeatureCollection', features: [] }), getUrlComponent: () => url,
  }) },
  ConstantProperty: mockCesium.ConstantProperty,
  ColorMaterialProperty: mockCesium.ColorMaterialProperty,
  LabelGraphics: mockCesium.LabelGraphics,
  Cartesian2: mockCesium.Cartesian2,
  HeightReference: { NONE: 0, CLAMP_TO_GROUND: 1 },
  VerticalOrigin: { BOTTOM: 1 },
  LabelStyle: { FILL_AND_OUTLINE: 1 },
  JulianDate: { now: () => 'now' },
  Color: mockCesium.MockColor,
  BufferPoint: mockCesium.BufferPoint,
  BufferPolyline: mockCesium.BufferPolyline,
  BufferPolygon: mockCesium.BufferPolygon,
  BufferPointMaterial: mockCesium.BufferPointMaterial,
  BufferPolylineMaterial: mockCesium.BufferPolylineMaterial,
  BufferPolygonMaterial: mockCesium.BufferPolygonMaterial,
  Cesium3DTileStyle: class { constructor(public style: Record<string, unknown>) {} },
  Cesium3DTileset: {
    fromUrl: (...args: any[]) => mockCesium.mockTilesetFromUrl(...args),
    fromIonAssetId: (...args: any[]) => mockCesium.mockTilesetFromIonAssetId(...args),
  },
  UrlTemplateImageryProvider: mockCesium.MockImageryProvider,
  WebMapServiceImageryProvider: mockCesium.MockImageryProvider,
  WebMapTileServiceImageryProvider: mockCesium.MockImageryProvider,
  ArcGisMapServerImageryProvider: { fromUrl: (url: string) => mockCesium.mockArcGisFromUrl(url) },
  IonImageryProvider: { fromAssetId: (assetId: number) => mockCesium.mockIonFromAssetId(assetId) },
  default: {},
}))

vi.mock('../utils', () => ({
  parseColor: mockCesium.parseColor,
}))

import { validateCesiumToolOutput } from 'cesium-mcp-contracts'
import { detectGeometryType, LayerManager } from './layer.js'

function makeViewer() {
  const imageryItems: any[] = []
  const imageryLayers = {
    get length() { return imageryItems.length },
    get: vi.fn((index: number) => imageryItems[index]),
    addImageryProvider: vi.fn((provider: unknown) => {
      const layer = {
        provider,
        alpha: 1,
        destroyed: false,
        isDestroyed() { return this.destroyed },
      }
      imageryItems.push(layer)
      return layer
    }),
    remove: vi.fn((layer: any, destroy = true) => {
      const index = imageryItems.indexOf(layer)
      if (index < 0) return false
      imageryItems.splice(index, 1)
      if (destroy) layer.destroyed = true
      return true
    }),
    removeAll: vi.fn(),
    items: imageryItems,
  }
  const primitivesItems: any[] = []
  const primitives = {
    items: primitivesItems,
    add: vi.fn((resource: any) => {
      primitivesItems.push(resource)
      return resource
    }),
    remove: vi.fn((resource: any) => {
      const index = primitivesItems.indexOf(resource)
      if (index < 0) return false
      primitivesItems.splice(index, 1)
      if (!resource.isDestroyed?.()) resource.destroy?.()
      return true
    }),
  }
  return {
    dataSources: {
      add: vi.fn(),
      remove: vi.fn(),
    },
    entities: { remove: vi.fn() },
    scene: {
      primitives,
      camera: { _mock: true },
      canvas: { _mock: true },
      globe: { baseColor: undefined },
      backgroundColor: undefined,
      requestRender: vi.fn(),
    },
    imageryLayers,
    flyTo: vi.fn(),
  } as any
}

function registerLayer(mgr: LayerManager, id: string, color = '#3B82F6') {
  (mgr as any)._layers.push({
    id,
    name: id,
    type: 'test',
    visible: true,
    color,
  })
}

function propertyValue(value: unknown) {
  return {
    getValue: vi.fn(() => value),
  }
}

function makePrimitiveCollection(materials: Array<Record<string, unknown>>) {
  const records = materials.map(material => ({
    material: new mockCesium.BufferMaterial(material),
    setMaterialCalls: 0,
  }))
  return {
    primitiveCount: records.length,
    records,
    get: vi.fn((index: number, element: any) => {
      element.bind(records[index])
      return element
    }),
  }
}

function mock3dTileset() {
  let destroyed = false
  return {
    show: true,
    destroy: vi.fn(() => { destroyed = true }),
    isDestroyed: vi.fn(() => destroyed),
    boundingSphere: { center: { x: 1, y: 2, z: 3 } },
  }
}

describe('3D Tiles / Gaussian Splat transactional resource ownership', () => {
  beforeEach(() => {
    mockCesium.mockTilesetFromUrl.mockReset()
    mockCesium.mockTilesetFromIonAssetId.mockReset()
  })

  it('installs a tileset before removing the previous same-ID resource', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const previous = mock3dTileset()
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(previous).mockResolvedValueOnce(candidate)
    await manager.load3dTiles({ id: 'building', url: 'https://example.com/one.json' })
    expect(viewer.scene.primitives.items).toEqual([previous])
    const add = viewer.scene.primitives.add.getMockImplementation()!
    viewer.scene.primitives.add.mockImplementationOnce((value: any) => {
      expect(previous.isDestroyed()).toBe(false)
      return add(value)
    })
    const info = await manager.load3dTiles({ id: 'building', url: 'https://example.com/two.json' })
    expect(info).toMatchObject({ id: 'building', type: '3D Tiles' })
    expect(previous.isDestroyed()).toBe(true)
    expect(candidate.isDestroyed()).toBe(false)
    expect(viewer.scene.primitives.items).toEqual([candidate])
    expect(manager.getCesiumRefs('building')?.tileset).toBe(candidate)
    expect(manager.layers.map(layer => layer.id)).toEqual(['building'])
    manager.removeLayer('building')
    expect(candidate.isDestroyed()).toBe(true)
  })

  it('retains the old tileset and destroys a candidate if Cesium rejects primitive attachment', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const old = mock3dTileset()
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    await manager.load3dTiles({ id: 'building', url: 'https://example.com/one.json' })
    viewer.scene.primitives.add.mockImplementationOnce(() => { throw new Error('primitive upload failed') })
    await expect(manager.load3dTiles({ id: 'building', url: 'https://example.com/two.json' }))
      .rejects.toThrow('primitive upload failed')
    expect(old.isDestroyed()).toBe(false)
    expect(candidate.isDestroyed()).toBe(true)
    expect(manager.getCesiumRefs('building')?.tileset).toBe(old)
    expect(viewer.scene.primitives.items).toEqual([old])
    expect(manager.layers).toHaveLength(1)
  })

  it('removes a partially attached candidate when Cesium inserts it and then throws', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const old = mock3dTileset()
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    await manager.load3dTiles({ id: 'building', url: 'https://example.com/one.json' })
    const add = viewer.scene.primitives.add.getMockImplementation()!
    viewer.scene.primitives.add.mockImplementationOnce((resource: any) => {
      add(resource)
      throw new Error('partial primitive mount failed')
    })
    await expect(manager.load3dTiles({ id: 'building', url: 'https://example.com/two.json' }))
      .rejects.toThrow('partial primitive mount failed')
    expect(candidate.isDestroyed()).toBe(true)
    expect(old.isDestroyed()).toBe(false)
    expect(viewer.scene.primitives.items).toEqual([old])
  })

  it('rolls back the candidate if cancellation happens during primitive attachment', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const old = mock3dTileset()
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    await manager.load3dTiles({ id: 'building', url: 'https://example.com/one.json' })
    const abort = new AbortController()
    const add = viewer.scene.primitives.add.getMockImplementation()!
    viewer.scene.primitives.add.mockImplementationOnce((value: any) => {
      add(value)
      abort.abort(new DOMException('cancelled', 'AbortError'))
      return value
    })
    await expect(manager.load3dTiles({ id: 'building', url: 'https://example.com/two.json' }, abort.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(old.isDestroyed()).toBe(false)
    expect(candidate.isDestroyed()).toBe(true)
    expect(viewer.scene.primitives.items).toEqual([old])
  })

  it('discards a late tileset result after cancellation while preserving the old layer', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const old = mock3dTileset()
    const late = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(old)
    await manager.load3dTiles({ id: 'building', url: 'https://example.com/one.json' })
    let resolveLate!: (value: unknown) => void
    mockCesium.mockTilesetFromUrl.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve }))
    const abort = new AbortController()
    const pending = manager.load3dTiles({ id: 'building', url: 'https://example.com/two.json' }, abort.signal)
    abort.abort(new DOMException('cancelled', 'AbortError'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    resolveLate(late)
    await Promise.resolve()
    expect(late.isDestroyed()).toBe(true)
    expect(old.isDestroyed()).toBe(false)
    expect(manager.layers[0]?.id).toBe('building')
  })

  it('disposes a candidate when height-offset preparation fails before attachment', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(candidate)
    await expect(manager.load3dTiles({
      id: 'building', url: 'https://example.com/one.json', heightOffset: 100,
    })).rejects.toThrow()
    expect(candidate.isDestroyed()).toBe(true)
    expect(viewer.scene.primitives.items).toHaveLength(0)
    expect(manager.layers).toHaveLength(0)
  })

  it('replaces a hidden Gaussian Splat and treats flyTo failure as non-fatal after commit', async () => {
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    const old = mock3dTileset()
    const candidate = mock3dTileset()
    mockCesium.mockTilesetFromUrl.mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    const first = await manager.addGaussianSplat({ id: 'splat', url: 'https://example.com/one.json' })
    expect(first.visible).toBe(true)
    viewer.flyTo.mockImplementationOnce(() => { throw new Error('no camera destination') })
    const next = await manager.addGaussianSplat({ id: 'splat', url: 'https://example.com/two.json', show: false })
    expect(next).toMatchObject({ type: '3d-gaussian-splat', visible: false })
    expect(old.isDestroyed()).toBe(true)
    expect(candidate.show).toBe(false)
    expect(candidate.isDestroyed()).toBe(false)
    expect(viewer.scene.primitives.items).toEqual([candidate])
    expect(manager.getCesiumRefs('splat')?.tileset).toBe(candidate)
  })
})

describe('detectGeometryType', () => {
  it('keeps existing content and discards a CZML load completed after cancellation', async () => {
    let finish!: (value: any) => void
    mockLoadCzml.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const viewer = makeViewer()
    const manager = new LayerManager(viewer)
    registerLayer(manager, 'existing')
    const controller = new AbortController()
    const pending = manager.loadCzml({ id: 'existing', data: [] }, controller.signal)
    controller.abort()
    finish(mockDataSource)
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(viewer.dataSources.add).not.toHaveBeenCalled()
    expect(manager.layers).toHaveLength(1)
    expect(manager.layers[0]?.type).toBe('test')
  })

  it('should detect Point geometry', () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [{ geometry: { type: 'Point' } }],
    }
    expect(detectGeometryType(geojson)).toBe('点')
  })

  it('should detect MultiPoint geometry', () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [{ geometry: { type: 'MultiPoint' } }],
    }
    expect(detectGeometryType(geojson)).toBe('点')
  })

  it('should detect LineString geometry', () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [{ geometry: { type: 'LineString' } }],
    }
    expect(detectGeometryType(geojson)).toBe('线')
  })

  it('should detect Polygon geometry', () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [{ geometry: { type: 'Polygon' } }],
    }
    expect(detectGeometryType(geojson)).toBe('面')
  })

  it('should detect mixed GeoJSON geometry collections', () => {
    const geojson = {
      type: 'FeatureCollection',
      features: [
        { geometry: { type: 'Point' } },
        { geometry: { type: 'LineString' } },
        { geometry: { type: 'Polygon' } },
      ],
    }
    expect(detectGeometryType(geojson)).toBe('混合')
  })

  it('should return 未知 for empty features', () => {
    expect(detectGeometryType({ features: [] })).toBe('未知')
  })

  it('should return 未知 for no features property', () => {
    expect(detectGeometryType({})).toBe('未知')
  })
})

describe('LayerManager optional dataRefId', () => {
  beforeEach(() => {
    mockDsEntities.length = 0
    mockCesium.mockAddEntity.mockClear()
    vi.stubGlobal('window', { devicePixelRatio: 1 })
    vi.stubGlobal('document', {
      createElement: () => ({
        getContext: () => ({ beginPath: vi.fn(), arc: vi.fn(), fill: vi.fn(), stroke: vi.fn() }),
      }),
    })
  })

  afterEach(() => vi.unstubAllGlobals())

  it.each([undefined, '', 'natural-data'])('returns valid GeoJSON layer info with dataRefId %s', async (dataRefId) => {
    const mgr = new LayerManager(makeViewer())
    const info = await mgr.addGeoJsonLayer({
      id: 'natural_surface',
      url: 'https://example.com/features.geojson',
      dataRefId,
    })

    expect(validateCesiumToolOutput('addGeoJsonLayer', { success: true, data: info }).valid).toBe(true)
    if (dataRefId === undefined) {
      expect(info).not.toHaveProperty('dataRefId')
      expect(mgr.listLayers()[0]).not.toHaveProperty('dataRefId')
    } else {
      expect(info.dataRefId).toBe(dataRefId)
      expect(mgr.listLayers()[0]?.dataRefId).toBe(dataRefId)
    }
  })

  it('can suppress automatic flyTo for internal state restoration', async () => {
    const viewer = makeViewer()
    const mgr = new LayerManager(viewer)

    await mgr.addGeoJsonLayer({
      id: 'restored-layer',
      url: 'https://example.com/features.geojson',
      dataRefId: 'asset-1',
      autoFlyTo: false,
    })

    expect(viewer.flyTo).not.toHaveBeenCalled()
  })

  it('does not duplicate ground polygons and holes for a simplified map preview', async () => {
    const positions = [{ x: 1 }, { x: 2 }, { x: 3 }]
    mockDsEntities.push({
      polygon: {
        hierarchy: {
          getValue: () => ({
            positions,
            holes: [{ positions: [{ x: 4 }, { x: 5 }, { x: 6 }] }],
          }),
        },
      },
    })
    const manager = new LayerManager(makeViewer())
    await manager.addGeoJsonLayer({
      id: 'large-preview',
      data: { type: 'FeatureCollection', features: [] },
      renderPreview: true,
    })
    expect(mockCesium.mockAddEntity).not.toHaveBeenCalled()
    manager.removeLayer('large-preview')
    await manager.addGeoJsonLayer({
      id: 'ordinary',
      data: { type: 'FeatureCollection', features: [] },
    })
    expect(mockCesium.mockAddEntity).toHaveBeenCalledTimes(2)
  })

  it('omits absent dataRefId when listing other layer types', () => {
    const mgr = new LayerManager(makeViewer())
    registerLayer(mgr, 'other-layer')

    expect(mgr.listLayers()[0]).not.toHaveProperty('dataRefId')
  })

  it('bounds very wide layer schemas and reports truncation', async () => {
    const properties: Record<string, ReturnType<typeof propertyValue>> = {}
    const propertyNames: string[] = []
    for (let index = 0; index < 300; index++) {
      const name = `field_${index}`
      propertyNames.push(name)
      properties[name] = propertyValue(index === 0 ? 'x'.repeat(3000) : index)
    }
    mockDsEntities.push({
      properties: {
        propertyNames,
        ...properties,
      },
    })
    const mgr = new LayerManager(makeViewer())
    await mgr.addGeoJsonLayer({ id: 'wide-schema', data: { type: 'FeatureCollection', features: [] } })

    const schema = mgr.getLayerSchema({ layerId: 'wide-schema' })

    expect(schema.fields).toHaveLength(256)
    expect(schema.truncated).toBe(true)
    expect(schema.fields[0]?.name).toBe('field_0')
    expect(schema.fields[0]?.sample).toBe('x'.repeat(2048))
    expect(schema.fields[0]?.sampleTruncated).toBe(true)
    expect(schema.fields[255]?.name).toBe('field_255')
  })

  it('reports a complete schema when all fields fit the response budget', async () => {
    mockDsEntities.push({
      properties: {
        propertyNames: ['name', 'height'],
        name: propertyValue('tower'),
        height: propertyValue(120),
      },
    })
    const mgr = new LayerManager(makeViewer())
    await mgr.addGeoJsonLayer({ id: 'small-schema', data: { type: 'FeatureCollection', features: [] } })

    const schema = mgr.getLayerSchema({ layerId: 'small-schema' })

    expect(schema.fields).toHaveLength(2)
    expect(schema.truncated).toBe(false)
  })

  it('returns shared style capabilities even for renderer-only layers without a DataSource', () => {
    const mgr = new LayerManager(makeViewer())
    mgr.registerLayer({
      id: 'heatmap-capability',
      name: 'Heatmap',
      type: '热力图',
      visible: true,
      color: '#FF4500',
    })

    const schema = mgr.getLayerSchema({ layerId: 'heatmap-capability' })

    expect(schema.entityCount).toBe(0)
    expect(schema.fields).toEqual([])
    expect(schema.capability?.id).toBe('kernel-heatmap')
    expect(schema.capability?.label).toBe('连续热力')
    expect(schema.capability?.controls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'radius',
        target: 'heatmapStyle',
        min: 1,
        max: 500,
      }),
    ]))
  })

  it('infers source property fields for renderer-only thematic layers', () => {
    const mgr = new LayerManager(makeViewer())
    mgr.registerLayer({
      id: 'bars-schema',
      name: 'Population Bars',
      type: '3D 柱状专题',
      visible: true,
      color: '#22C55E',
    })
    ;(mgr as any)._cesiumRefs.set('bars-schema', {
      thematic: {
        kind: 'bar',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {
                district: 'Futian',
                population: 1550000,
                tags: ['urban', 'core'],
              },
              geometry: { type: 'Point', coordinates: [114.05, 22.54] },
            },
          ],
        },
        options: {},
        featureCount: 1,
      },
    })

    const schema = mgr.getLayerSchema({ layerId: 'bars-schema' })

    expect(schema.entityCount).toBe(1)
    expect(schema.fields).toEqual([
      expect.objectContaining({ name: 'district', type: 'string', sample: 'Futian' }),
      expect.objectContaining({ name: 'population', type: 'number', sample: 1550000 }),
      expect.objectContaining({ name: 'tags', type: 'array', sample: ['urban', 'core'] }),
    ])
    expect(schema.capability?.id).toBe('bar-3d')
  })

  it('bounds managed layer bookkeeping while allowing same-id replacement', () => {
    const mgr = new LayerManager(makeViewer())
    for (let index = 0; index < 256; index++) {
      mgr.registerLayer({
        id: `layer-${index}`,
        name: `Layer ${index}`,
        type: 'test',
        visible: true,
        color: '#000000',
      })
    }

    expect(mgr.layers).toHaveLength(256)
    expect(() => mgr.registerLayer({
      id: 'layer-overflow',
      name: 'Overflow',
      type: 'test',
      visible: true,
      color: '#000000',
    })).toThrow('Managed layer limit reached (256)')

    expect(() => mgr.registerLayer({
      id: 'layer-0',
      name: 'Replacement',
      type: 'test',
      visible: false,
      color: '#FFFFFF',
    })).not.toThrow()
    expect(mgr.layers).toHaveLength(256)
    expect(mgr.layers[0]).toMatchObject({ id: 'layer-0', name: 'Replacement', visible: false })
  })

  it('rejects a new GeoJSON layer before starting its loader when at capacity', async () => {
    const mgr = new LayerManager(makeViewer())
    for (let index = 0; index < 256; index++) {
      mgr.registerLayer({
        id: `layer-${index}`,
        name: `Layer ${index}`,
        type: 'test',
        visible: true,
        color: '#000000',
      })
    }
    mockCesium.mockLoadGeoJson.mockClear()

    await expect(mgr.addGeoJsonLayer({
      id: 'overflow',
      url: 'https://example.com/overflow.geojson',
    })).rejects.toThrow('Managed layer limit reached (256)')
    expect(mockCesium.mockLoadGeoJson).not.toHaveBeenCalled()
  })

  it('rejects oversized reactive layer references', () => {
    const mgr = new LayerManager(makeViewer())
    const layers = Array.from({ length: 257 }, (_, index) => ({
      id: `layer-${index}`,
      name: `Layer ${index}`,
      type: 'test',
      visible: true,
      color: '#000000',
    }))

    expect(() => mgr.setLayersRef(layers)).toThrow('Managed layer limit reached (256)')
  })
})

describe('LayerManager.loadCzml', () => {
  let viewer: any
  let mgr: LayerManager

  beforeEach(() => {
    viewer = makeViewer()
    mgr = new LayerManager(viewer)
    mockLoadCzml.mockClear()
    mockDsEntities.length = 0
    mockLoadCzml.mockResolvedValue(mockDataSource)
    mockDataSource.name = ''
  })

  it('should load CZML from url', async () => {
    const info = await mgr.loadCzml({ url: 'https://example.com/data.czml' })
    expect(mockLoadCzml).toHaveBeenCalledWith('https://example.com/data.czml', {})
    expect(viewer.dataSources.add).toHaveBeenCalledWith(mockDataSource)
    expect(info.type).toBe('CZML')
    expect(info.name).toBe('CZML (data.czml)')
  })

  it('should load CZML from inline data', async () => {
    const czmlPackets = [
      { id: 'document', name: 'test', version: '1.0' },
      { id: 'point1', position: { cartographicDegrees: [116, 40, 0] } },
    ]
    const info = await mgr.loadCzml({ data: czmlPackets, name: 'Test CZML' })
    expect(mockLoadCzml).toHaveBeenCalledWith(czmlPackets, {})
    expect(info.name).toBe('Test CZML')
  })

  it('should throw if neither data nor url provided', async () => {
    await expect(mgr.loadCzml({})).rejects.toThrow('Either "data" or "url" must be provided')
  })

  it('should pass sourceUri option', async () => {
    await mgr.loadCzml({ url: 'test.czml', sourceUri: 'https://example.com/' })
    expect(mockLoadCzml).toHaveBeenCalledWith('test.czml', { sourceUri: 'https://example.com/' })
  })

  it('should auto-generate id if not provided', async () => {
    const info = await mgr.loadCzml({ url: 'test.czml' })
    expect(info.id).toMatch(/^czml_\d+$/)
  })

  it('should use provided id', async () => {
    const info = await mgr.loadCzml({ id: 'my-czml', url: 'test.czml' })
    expect(info.id).toBe('my-czml')
  })

  it('should register in layers list', async () => {
    await mgr.loadCzml({ id: 'czml1', url: 'test.czml' })
    const layers = mgr.listLayers()
    expect(layers).toHaveLength(1)
    expect(layers[0]!.id).toBe('czml1')
    expect(layers[0]!.type).toBe('CZML')
  })

  it('should flyTo by default', async () => {
    await mgr.loadCzml({ url: 'test.czml' })
    expect(viewer.flyTo).toHaveBeenCalledWith(mockDataSource, { duration: 1.5 })
  })

  it('should skip flyTo when flyTo=false', async () => {
    await mgr.loadCzml({ url: 'test.czml', flyTo: false })
    expect(viewer.flyTo).not.toHaveBeenCalled()
  })

  it('keeps the previous CZML layer when the replacement collection add fails', async () => {
    const previous = { name: 'previous', entities: { values: [] } } as any
    mockLoadCzml.mockResolvedValueOnce(previous)
    await mgr.loadCzml({ id: 'czml1', url: 'previous.czml', flyTo: false })
    const replacement = { name: 'replacement', entities: { values: [] } } as any
    mockLoadCzml.mockResolvedValueOnce(replacement)
    viewer.dataSources.add.mockRejectedValueOnce(new Error('data source insertion failed'))

    await expect(mgr.loadCzml({ id: 'czml1', url: 'replacement.czml', flyTo: false }))
      .rejects.toThrow('data source insertion failed')
    expect(mgr.getCesiumRefs('czml1')?.dataSource).toBe(previous)
    expect(mgr.listLayers()).toHaveLength(1)
    expect(viewer.dataSources.remove).toHaveBeenCalledWith(replacement, true)
    expect(viewer.dataSources.remove).not.toHaveBeenCalledWith(previous, true)
  })

  it('does not register a CZML layer if insertion is cancelled', async () => {
    let resolveAdd!: (value: any) => void
    const controller = new AbortController()
    viewer.dataSources.add.mockImplementationOnce(() => new Promise(resolve => { resolveAdd = resolve }))
    const candidate = { name: 'new', entities: { values: [] } } as any
    mockLoadCzml.mockResolvedValueOnce(candidate)
    const pending = mgr.loadCzml({ id: 'cancelled', url: 'cancelled.czml' }, controller.signal)
    await new Promise(resolve => setTimeout(resolve, 0))
    controller.abort(new DOMException('aborted', 'AbortError'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    resolveAdd(candidate)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(mgr.getCesiumRefs('cancelled')).toBeUndefined()
    expect(viewer.dataSources.remove).toHaveBeenCalledWith(candidate, true)
    expect(mgr.listLayers()).toHaveLength(0)
  })

  it('keeps the previous KML layer when a replacement cannot attach', async () => {
    const previous = { name: 'original', entities: { values: [] } } as any
    const replacement = { name: 'new', entities: { values: [] } } as any
    mockLoadKml.mockResolvedValueOnce(previous)
    await mgr.loadKml({ id: 'kml1', url: 'old.kml', flyTo: false })
    mockLoadKml.mockResolvedValueOnce(replacement)
    viewer.dataSources.add.mockImplementationOnce(() => { throw new Error('attach failed') })
    await expect(mgr.loadKml({ id: 'kml1', url: 'new.kml', flyTo: false })).rejects.toThrow('attach failed')
    expect(mgr.getCesiumRefs('kml1')?.dataSource).toBe(previous)
    expect(viewer.dataSources.remove).not.toHaveBeenCalledWith(previous, true)
    expect(viewer.dataSources.remove).toHaveBeenCalledWith(replacement, true)
  })

  it('should be idempotent (remove existing before adding)', async () => {
    await mgr.loadCzml({ id: 'czml1', url: 'test.czml' })
    await mgr.loadCzml({ id: 'czml1', url: 'test2.czml' })
    const layers = mgr.listLayers()
    expect(layers).toHaveLength(1)
  })
})

describe('LayerManager.loadKml', () => {
  let viewer: any
  let mgr: LayerManager

  beforeEach(() => {
    viewer = makeViewer()
    mgr = new LayerManager(viewer)
    mockLoadKml.mockClear()
    mockKmlDataSource.entities.values.length = 0
    mockLoadKml.mockResolvedValue(mockKmlDataSource)
    mockKmlDataSource.name = ''
  })

  it('should load KML from url', async () => {
    const info = await mgr.loadKml({ url: 'https://example.com/data.kml' })
    expect(mockLoadKml).toHaveBeenCalledWith('https://example.com/data.kml', {
      camera: viewer.scene.camera,
      canvas: viewer.scene.canvas,
    })
    expect(viewer.dataSources.add).toHaveBeenCalledWith(mockKmlDataSource)
    expect(info.type).toBe('KML')
    expect(info.name).toBe('KML (data.kml)')
  })

  it('should load KML from inline data (Blob)', async () => {
    const kmlString = '<?xml version="1.0"?><kml><Document><Placemark><name>Test</name></Placemark></Document></kml>'
    const info = await mgr.loadKml({ data: kmlString, name: 'Inline KML' })
    const call = mockLoadKml.mock.calls[0]!
    expect(call[0]).toBeInstanceOf(Blob)
    expect(info.name).toBe('Inline KML')
  })

  it('should throw if neither data nor url provided', async () => {
    await expect(mgr.loadKml({})).rejects.toThrow('Either "url" or "data" must be provided')
  })

  it('should pass sourceUri and clampToGround options', async () => {
    await mgr.loadKml({ url: 'test.kml', sourceUri: 'https://example.com/', clampToGround: true })
    expect(mockLoadKml).toHaveBeenCalledWith('test.kml', {
      camera: viewer.scene.camera,
      canvas: viewer.scene.canvas,
      sourceUri: 'https://example.com/',
      clampToGround: true,
    })
  })

  it('should auto-generate id if not provided', async () => {
    const info = await mgr.loadKml({ url: 'test.kml' })
    expect(info.id).toMatch(/^kml_\d+$/)
  })

  it('should use provided id', async () => {
    const info = await mgr.loadKml({ id: 'my-kml', url: 'test.kml' })
    expect(info.id).toBe('my-kml')
  })

  it('should register in layers list', async () => {
    await mgr.loadKml({ id: 'kml1', url: 'test.kml' })
    const layers = mgr.listLayers()
    expect(layers).toHaveLength(1)
    expect(layers[0]!.id).toBe('kml1')
    expect(layers[0]!.type).toBe('KML')
  })

  it('should flyTo by default', async () => {
    await mgr.loadKml({ url: 'test.kml' })
    expect(viewer.flyTo).toHaveBeenCalledWith(mockKmlDataSource, { duration: 1.5 })
  })

  it('should skip flyTo when flyTo=false', async () => {
    await mgr.loadKml({ url: 'test.kml', flyTo: false })
    expect(viewer.flyTo).not.toHaveBeenCalled()
  })

  it('should be idempotent (remove existing before adding)', async () => {
    await mgr.loadKml({ id: 'kml1', url: 'test.kml' })
    await mgr.loadKml({ id: 'kml1', url: 'test2.kml' })
    const layers = mgr.listLayers()
    expect(layers).toHaveLength(1)
  })
})

describe('LayerManager.updateLayerStyle', () => {
  let viewer: any
  let mgr: LayerManager

  beforeEach(() => {
    viewer = makeViewer()
    mgr = new LayerManager(viewer)
  })

  it('should update imagery visual properties and reject invalid alpha', () => {
    const imageryLayer = { alpha: 1, brightness: 1, contrast: 1, hue: 0, saturation: 1, gamma: 1 }
    registerLayer(mgr, 'imagery')
    mgr.setCesiumRefs('imagery', { imageryLayer } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'imagery',
      imageryStyle: { alpha: 0.4, brightness: 1.2, hue: 0.5 },
    })).toBe(true)
    expect(imageryLayer.alpha).toBe(0.4)
    expect(imageryLayer.brightness).toBe(1.2)
    expect(imageryLayer.hue).toBe(0.5)

    expect(mgr.updateLayerStyle({
      layerId: 'imagery',
      imageryStyle: { alpha: 2 },
    })).toBe(false)
    expect(imageryLayer.alpha).toBe(0.4)
  })

  it('should tint GeoJSON billboards without replacing image', () => {
    const image = { id: 'original-image' }
    const entity: any = { billboard: { image } }
    const dataSource = { entities: { values: [entity] } }
    registerLayer(mgr, 'geojson', '#3B82F6')
    mgr.setCesiumRefs('geojson', { dataSource, styleEntities: [entity] } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'geojson',
      layerStyle: { color: '#FF0000', opacity: 0.5, pointSize: 12 },
    })).toBe(true)

    expect(entity.billboard.image).toBe(image)
    expect(entity.billboard.color.value.red).toBe(1)
    expect(entity.billboard.color.value.alpha).toBe(0.5)
    expect(entity.billboard.width.value).toBe(24)
    expect(entity.billboard.height.value).toBe(24)
  })

  it('should apply string category styles only to original GeoJSON entities', () => {
    const entity: any = {
      billboard: {},
      properties: { kind: propertyValue('hospital') },
    }
    const helperOutline = { polyline: { material: 'unchanged' } }
    const dataSource = { entities: { values: [entity, helperOutline] } }
    registerLayer(mgr, 'category')
    mgr.setCesiumRefs('category', {
      dataSource,
      styleEntities: [entity],
    } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'category',
      layerStyle: { category: { field: 'kind' } },
    })).toBe(true)

    expect(entity.billboard.color.value.alpha).toBe(0.6)
    expect(helperOutline.polyline.material).toBe('unchanged')
  })

  it('should reject multiple thematic modes before mutating entities', () => {
    const color = { id: 'old-color' }
    const entity = { billboard: { color } }
    const dataSource = { entities: { values: [entity] } }
    registerLayer(mgr, 'geojson')
    mgr.setCesiumRefs('geojson', { dataSource, styleEntities: [entity] } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'geojson',
      layerStyle: { randomColor: true, gradient: ['#000000', '#FFFFFF'] },
    })).toBe(false)
    expect(entity.billboard.color).toBe(color)
  })

  it('should reject thematic styles for CZML or KML data sources', () => {
    const entity = { billboard: {} }
    const dataSource = { entities: { values: [entity] } }
    registerLayer(mgr, 'czml')
    mgr.setCesiumRefs('czml', { dataSource } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'czml',
      layerStyle: { randomColor: true },
    })).toBe(false)
  })

  it('should sync GeoJSON polygon helper outlines', () => {
    const polygonEntity: any = { polygon: {} }
    const outlineEntity: any = { polyline: { material: undefined, width: undefined } }
    const dataSource = { entities: { values: [polygonEntity, outlineEntity] } }
    registerLayer(mgr, 'polygon')
    mgr.setCesiumRefs('polygon', {
      dataSource,
      styleEntities: [polygonEntity],
      polygonOutlines: new Map([[polygonEntity, [outlineEntity]]]),
    } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'polygon',
      layerStyle: { color: '#FF0000', opacity: 0.8, strokeWidth: 7 },
    })).toBe(true)

    expect(outlineEntity.polyline.width.value).toBe(7)
    expect(outlineEntity.polyline.material.color.red).toBe(1)
    expect(outlineEntity.polyline.material.color.alpha).toBe(0.8)
  })

  it('should update GeoJSON polygon height and relative extrusion', () => {
    const polygonEntity: any = { polygon: {} }
    const dataSource = { entities: { values: [polygonEntity] } }
    registerLayer(mgr, 'polygon-height')
    mgr.setCesiumRefs('polygon-height', {
      dataSource,
      styleEntities: [polygonEntity],
    } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'polygon-height',
      layerStyle: { heightOffset: 120, extrudedHeight: 300 },
    })).toBe(true)
    expect(polygonEntity.polygon.height.value).toBe(120)
    expect(polygonEntity.polygon.extrudedHeight.value).toBe(420)
    expect(polygonEntity.polygon.heightReference.value).toBe(0)

    expect(mgr.updateLayerStyle({
      layerId: 'polygon-height',
      layerStyle: { heightOffset: 200 },
    })).toBe(true)
    expect(polygonEntity.polygon.height.value).toBe(200)
    expect(polygonEntity.polygon.extrudedHeight.value).toBe(500)

    expect(mgr.updateLayerStyle({
      layerId: 'polygon-height',
      layerStyle: { heightOffset: 0, extrudedHeight: 0 },
    })).toBe(true)
    expect(polygonEntity.polygon.height.value).toBe(0)
    expect(polygonEntity.polygon.extrudedHeight).toBeUndefined()
    expect(polygonEntity.polygon.heightReference.value).toBe(1)
  })

  it('should reject invalid GeoJSON height styles', () => {
    const polygonEntity: any = { polygon: {} }
    const dataSource = { entities: { values: [polygonEntity] } }
    registerLayer(mgr, 'polygon-height-invalid')
    mgr.setCesiumRefs('polygon-height-invalid', {
      dataSource,
      styleEntities: [polygonEntity],
    } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'polygon-height-invalid',
      layerStyle: { extrudedHeight: -1 },
    })).toBe(false)
    expect(mgr.updateLayerStyle({
      layerId: 'polygon-height-invalid',
      layerStyle: { heightOffset: 1000001 },
    })).toBe(false)
  })

  it('should update GeoJSON Primitive materials through public buffer APIs', () => {
    const pointCollection = makePrimitiveCollection([
      { color: mockCesium.parseColor('#112233'), size: 9 },
    ])
    const polylineCollection = makePrimitiveCollection([
      { color: mockCesium.parseColor('#445566'), width: 4 },
    ])
    const primitive = { points: pointCollection, polylines: polylineCollection }
    registerLayer(mgr, 'primitive')
    mgr.setCesiumRefs('primitive', { primitive } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'primitive',
      primitiveStyle: { color: '#FF0000', opacity: 0.25, outlineWidth: 2 },
    })).toBe(true)

    expect(pointCollection.get).toHaveBeenCalledWith(0, expect.any(Object))
    expect(polylineCollection.get).toHaveBeenCalledWith(0, expect.any(Object))
    expect(pointCollection.records[0]!.material.color.red).toBe(1)
    expect(pointCollection.records[0]!.material.color.alpha).toBe(0.25)
    expect(pointCollection.records[0]!.material.size).toBe(9)
    expect(polylineCollection.records[0]!.material.width).toBe(4)
    expect(pointCollection.records[0]!.setMaterialCalls).toBe(1)
    expect(polylineCollection.records[0]!.setMaterialCalls).toBe(1)
    expect(viewer.scene.requestRender).toHaveBeenCalled()
  })

  it('should reject invalid primitive style before reading collections', () => {
    const pointCollection = makePrimitiveCollection([
      { color: mockCesium.parseColor('#112233'), size: 9 },
    ])
    registerLayer(mgr, 'primitive')
    mgr.setCesiumRefs('primitive', { primitive: { points: pointCollection } } as any)

    expect(mgr.updateLayerStyle({
      layerId: 'primitive',
      primitiveStyle: { outlineWidth: 300 },
    })).toBe(false)

    expect(pointCollection.get).not.toHaveBeenCalled()
    expect(pointCollection.records[0]!.setMaterialCalls).toBe(0)
  })
})

describe('LayerManager imagery lifecycle', () => {
  beforeEach(() => {
    mockCesium.mockArcGisFromUrl.mockClear()
  })

  it('keeps managed business imagery when switching basemap', async () => {
    const viewer = makeViewer()
    const initialBasemap = viewer.imageryLayers.addImageryProvider({ kind: 'initial-basemap' })
    const mgr = new LayerManager(viewer)

    await mgr.loadImageryService({
      id: 'business-imagery',
      url: 'https://example.com/tiles/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })
    const businessLayer = mgr.getCesiumRefs('business-imagery')?.imageryLayer as any

    mgr.setBasemap({ basemap: 'dark' })

    expect(initialBasemap.isDestroyed()).toBe(true)
    expect(businessLayer.isDestroyed()).toBe(false)
    expect(viewer.imageryLayers.items).toContain(businessLayer)
    expect(mgr.listLayers()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'business-imagery' }),
    ]))
  })

  it('replaces same-id imagery without leaving the previous resource behind', async () => {
    const viewer = makeViewer()
    const mgr = new LayerManager(viewer)

    await mgr.loadImageryService({
      id: 'replace-me',
      url: 'https://example.com/one/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })
    const firstLayer = mgr.getCesiumRefs('replace-me')?.imageryLayer as any

    await mgr.loadImageryService({
      id: 'replace-me',
      url: 'https://example.com/two/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })
    const secondLayer = mgr.getCesiumRefs('replace-me')?.imageryLayer as any

    expect(firstLayer.isDestroyed()).toBe(true)
    expect(secondLayer.isDestroyed()).toBe(false)
    expect(viewer.imageryLayers.items).toEqual([secondLayer])
    expect(mgr.listLayers()).toHaveLength(1)
  })

  it('preserves the previous imagery when adding a replacement fails', async () => {
    const viewer = makeViewer()
    const mgr = new LayerManager(viewer)
    await mgr.loadImageryService({
      id: 'business',
      url: 'https://example.com/previous/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })
    const previous = mgr.getCesiumRefs('business')?.imageryLayer as any
    viewer.imageryLayers.addImageryProvider.mockImplementationOnce(() => {
      throw new Error('collection rejected replacement')
    })
    await expect(mgr.loadImageryService({
      id: 'business',
      url: 'https://example.com/replacement/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })).rejects.toThrow('collection rejected replacement')
    expect(viewer.imageryLayers.items).toEqual([previous])
    expect(previous.isDestroyed()).toBe(false)
    expect(mgr.getCesiumRefs('business')?.imageryLayer).toBe(previous)
  })

  it('removes a newly added imagery resource if cancellation occurs during installation', async () => {
    const viewer = makeViewer()
    const mgr = new LayerManager(viewer)
    await mgr.loadImageryService({
      id: 'business',
      url: 'https://example.com/previous/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    })
    const previous = mgr.getCesiumRefs('business')?.imageryLayer as any
    const controller = new AbortController()
    const add = viewer.imageryLayers.addImageryProvider.getMockImplementation()!
    viewer.imageryLayers.addImageryProvider.mockImplementationOnce((provider: unknown) => {
      const replacement = add(provider)
      controller.abort(new DOMException('aborted', 'AbortError'))
      return replacement
    })
    await expect(mgr.loadImageryService({
      id: 'business',
      url: 'https://example.com/replacement/{z}/{x}/{y}.png',
      serviceType: 'xyz',
    }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(viewer.imageryLayers.items).toEqual([previous])
    expect(previous.isDestroyed()).toBe(false)
    expect(mgr.listLayers()).toEqual([expect.objectContaining({ id: 'business' })])
  })

  it('creates ArcGIS imagery through the initialized async provider factory', async () => {
    const viewer = makeViewer()
    const mgr = new LayerManager(viewer)
    const url = 'https://example.com/arcgis/rest/services/demo/MapServer'

    await mgr.loadImageryService({
      id: 'arcgis',
      url,
      serviceType: 'arcgis_mapserver',
    })

    expect(mockCesium.mockArcGisFromUrl).toHaveBeenCalledWith(url)
    expect(viewer.imageryLayers.items[0]?.provider).toEqual({ kind: 'arcgis', url })
  })
})

describe('LayerManager.clearAll', () => {
  let viewer: any
  let mgr: LayerManager

  beforeEach(() => {
    viewer = makeViewer()
    viewer.entities.values = []
    viewer.entities.removeAll = vi.fn()
    viewer.dataSources.removeAll = vi.fn()
    mgr = new LayerManager(viewer)
    mockLoadCzml.mockClear()
    mockLoadKml.mockClear()
    mockDsEntities.length = 0
    mockLoadCzml.mockResolvedValue(mockDataSource)
    mockLoadKml.mockResolvedValue(mockKmlDataSource)
  })

  it('should return zero counts on empty scene', () => {
    const result = mgr.clearAll()
    expect(result.removedLayers).toBe(0)
    expect(result.removedEntities).toBe(0)
  })

  it('should clear all layers after adding CZML and KML', async () => {
    await mgr.loadCzml({ id: 'czml1', url: 'test.czml' })
    await mgr.loadKml({ id: 'kml1', url: 'test.kml' })
    expect(mgr.listLayers()).toHaveLength(2)

    const result = mgr.clearAll()
    expect(result.removedLayers).toBe(2)
    expect(mgr.listLayers()).toHaveLength(0)
  })

  it('should call viewer.entities.removeAll and viewer.dataSources.removeAll', async () => {
    await mgr.loadCzml({ id: 'czml1', url: 'test.czml' })
    mgr.clearAll()
    expect(viewer.entities.removeAll).toHaveBeenCalled()
    expect(viewer.dataSources.removeAll).toHaveBeenCalledWith(true)
  })

  it('should be idempotent (calling twice is safe)', async () => {
    await mgr.loadCzml({ id: 'czml1', url: 'test.czml' })
    mgr.clearAll()
    const result = mgr.clearAll()
    expect(result.removedLayers).toBe(0)
    expect(result.removedEntities).toBe(0)
  })
})
