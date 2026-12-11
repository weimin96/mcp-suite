import { describe, expect, it, vi } from 'vitest'
import * as Cesium from 'cesium'

import { LayerManager } from './layer.js'

// Real Cesium resource collections (no WebGL mock or remote tile fetch).
function makeViewer() {
  const imageryLayers = new Cesium.ImageryLayerCollection()
  const viewer = {
    imageryLayers,
    scene: {
      backgroundColor: Cesium.Color.BLACK,
      globe: { baseColor: Cesium.Color.BLACK },
    },
  } as unknown as Cesium.Viewer
  return { viewer, imageryLayers }
}

describe('LayerManager with real Cesium ImageryLayerCollection', () => {
  it('reorders actual imagery while preserving an unmanaged overlay slot', async () => {
    const { viewer, imageryLayers } = makeViewer()
    Object.assign(viewer, { entities: new Cesium.EntityCollection(), dataSources: new Cesium.DataSourceCollection() })
    const provider = () => new Cesium.UrlTemplateImageryProvider({ url: 'https://example.test/{z}/{x}/{y}' })
    imageryLayers.addImageryProvider(provider())
    const manager = new LayerManager(viewer)
    await manager.loadImageryService({ id: 'first', serviceType: 'xyz', url: 'https://example.test/first/{z}/{x}/{y}' })
    await manager.loadImageryService({ id: 'second', serviceType: 'xyz', url: 'https://example.test/second/{z}/{x}/{y}' })
    const unmanaged = imageryLayers.addImageryProvider(provider(), 2)
    await manager.loadImageryService({ id: 'third', serviceType: 'xyz', url: 'https://example.test/third/{z}/{x}/{y}' })
    expect(manager.listOrderedLayers().filter(layer => layer.orderGroup === 'imagery').map(layer => layer.id))
      .toEqual(['third', 'second', 'first'])
    const originalOverlayIndex = imageryLayers.indexOf(unmanaged)
    manager.reorderLayers({ layerIds: ['first', 'third', 'second'] })
    expect(manager.listOrderedLayers().filter(layer => layer.orderGroup === 'imagery').map(layer => layer.id))
      .toEqual(['first', 'third', 'second'])
    expect(imageryLayers.indexOf(unmanaged)).toBe(originalOverlayIndex)
    expect(() => manager.reorderLayers({ layerIds: ['first', 'first'] })).toThrow()
  })

  it('keeps non-session imagery outside MCP clear and above replacement basemaps', async () => {
    const {viewer,imageryLayers}=makeViewer()
    Object.assign(viewer, {entities:new Cesium.EntityCollection(),dataSources:new Cesium.DataSourceCollection()})
    const provider=()=>new Cesium.UrlTemplateImageryProvider({url:'https://example.test/{z}/{x}/{y}'})
    imageryLayers.addImageryProvider(provider())
    const manager=new LayerManager(viewer)
    const overlay=imageryLayers.addImageryProvider(provider(), manager.basemapLayerCount)
    await manager.loadImageryService({id:'same',name:'Session-owned',serviceType:'xyz',url:'https://example.test/user/{z}/{x}/{y}'})
    const user=manager.getCesiumRefs('same')!.imageryLayer!
    manager.setBasemap({basemap:'dark',url:'https://example.test/replaced/{z}/{x}/{y}'})
    expect(imageryLayers.indexOf(overlay)).toBe(1)
    expect(imageryLayers.indexOf(user)).toBe(2)
    expect(manager.listLayers().map(l=>l.name)).toEqual(['Session-owned'])
    manager.clearAll()
    expect(user.isDestroyed()).toBe(true)
    expect(imageryLayers.contains(overlay)).toBe(true)
    expect(manager.listLayers()).toEqual([])
  })

  it('replaces only basemap resources while preserving separately managed business imagery', async () => {
    const { viewer, imageryLayers } = makeViewer()
    const startingBasemap = imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({
      url: 'https://example.com/base/{z}/{x}/{y}.png',
    }))
    const layers = new LayerManager(viewer)
    await layers.loadImageryService({
      id: 'business',
      serviceType: 'xyz',
      url: 'https://example.com/business/{z}/{x}/{y}.png',
    })
    const business = layers.getCesiumRefs('business')!.imageryLayer!
    layers.setBasemap({ basemap: 'dark', url: 'https://example.com/new-base/{z}/{x}/{y}.png' })

    expect(startingBasemap.isDestroyed()).toBe(true)
    expect(business.isDestroyed()).toBe(false)
    expect(imageryLayers.contains(business)).toBe(true)
    expect(imageryLayers.length).toBe(2)
    expect(layers.listLayers().map(layer => layer.id)).toEqual(['business'])

    await layers.loadImageryService({
      id: 'business',
      serviceType: 'xyz',
      url: 'https://example.com/replacement/{z}/{x}/{y}.png',
    })
    const replacement = layers.getCesiumRefs('business')!.imageryLayer!
    expect(business.isDestroyed()).toBe(true)
    expect(imageryLayers.contains(replacement)).toBe(true)
    expect(imageryLayers.length).toBe(2)

    layers.removeLayer('business')
    expect(replacement.isDestroyed()).toBe(true)
    expect(imageryLayers.length).toBe(1)
  })
})

/** Actual Cesium PrimitiveCollection ownership; tileset loading is stubbed to
 * avoid network/WebGL, but add/remove/destroy are Cesium's real implementation. */
function makePrimitiveViewer() {
  const primitives = new Cesium.PrimitiveCollection()
  const viewer = {
    imageryLayers: new Cesium.ImageryLayerCollection(),
    scene: { primitives },
    flyTo: vi.fn().mockResolvedValue(true),
  } as unknown as Cesium.Viewer
  return { viewer, primitives }
}

function fakeTileset(): Cesium.Cesium3DTileset {
  let destroyed = false
  return {
    show: true,
    destroy() { destroyed = true },
    isDestroyed() { return destroyed },
  } as unknown as Cesium.Cesium3DTileset
}

describe('LayerManager with real Cesium PrimitiveCollection', () => {
  it('replaces 3D Tiles with actual add/remove/destroy semantics', async () => {
    const old = fakeTileset()
    const candidate = fakeTileset()
    const fromUrl = vi.spyOn(Cesium.Cesium3DTileset, 'fromUrl')
      .mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    try {
      const { viewer, primitives } = makePrimitiveViewer()
      const layers = new LayerManager(viewer)
      await layers.load3dTiles({ id: 'city', url: 'https://example.com/a/tileset.json' })
      expect(primitives.contains(old)).toBe(true)
      expect(old.isDestroyed()).toBe(false)

      await layers.load3dTiles({ id: 'city', url: 'https://example.com/b/tileset.json' })
      expect(primitives.length).toBe(1)
      expect(primitives.contains(candidate)).toBe(true)
      expect(primitives.contains(old)).toBe(false)
      expect(old.isDestroyed()).toBe(true)
      expect(candidate.isDestroyed()).toBe(false)
      expect(layers.getCesiumRefs('city')?.tileset).toBe(candidate)

      layers.removeLayer('city')
      expect(primitives.length).toBe(0)
      expect(candidate.isDestroyed()).toBe(true)
    } finally {
      fromUrl.mockRestore()
    }
  })

  it('does not dispose the old Gaussian Splat if the real primitive collection rejects attachment', async () => {
    const old = fakeTileset()
    const candidate = fakeTileset()
    const fromUrl = vi.spyOn(Cesium.Cesium3DTileset, 'fromUrl')
      .mockResolvedValueOnce(old).mockResolvedValueOnce(candidate)
    try {
      const { viewer, primitives } = makePrimitiveViewer()
      const layers = new LayerManager(viewer)
      await layers.addGaussianSplat({ id: 'scan', url: 'https://example.com/splat-one.json' })
      const spy = vi.spyOn(primitives, 'add').mockImplementationOnce(() => {
        throw new Error('GPU upload refused')
      })
      await expect(layers.addGaussianSplat({ id: 'scan', url: 'https://example.com/splat-two.json' }))
        .rejects.toThrow('GPU upload refused')
      spy.mockRestore()
      expect(primitives.length).toBe(1)
      expect(primitives.contains(old)).toBe(true)
      expect(old.isDestroyed()).toBe(false)
      expect(candidate.isDestroyed()).toBe(true)
      expect(layers.getCesiumRefs('scan')?.tileset).toBe(old)
    } finally {
      fromUrl.mockRestore()
    }
  })
})
