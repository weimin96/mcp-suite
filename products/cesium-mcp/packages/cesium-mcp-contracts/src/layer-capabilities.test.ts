import { describe, expect, it } from 'vitest'
import {
  cesiumLayerCapabilities,
  cesiumLayerTypeLabel,
  createCesiumLayerStyleJsonSchema,
  getCesiumLayerStyleConstraint,
  resolveCesiumLayerCapability,
  serializeCesiumLayerCapabilities,
} from './layer-capabilities'

describe('Cesium layer capability registry', () => {
  it('resolves every managed layer type to the intended style family', () => {
    expect(resolveCesiumLayerCapability('点')?.id).toBe('point')
    expect(resolveCesiumLayerCapability('线')?.id).toBe('line')
    expect(resolveCesiumLayerCapability('面')?.id).toBe('polygon')
    expect(resolveCesiumLayerCapability('混合')?.id).toBe('mixed')
    expect(resolveCesiumLayerCapability('聚合点')?.id).toBe('cluster')
    expect(resolveCesiumLayerCapability('热力图')?.id).toBe('kernel-heatmap')
    expect(resolveCesiumLayerCapability('网格热力')?.id).toBe('grid-heatmap')
    expect(resolveCesiumLayerCapability('蜂窝热力')?.id).toBe('hex-heatmap')
    expect(resolveCesiumLayerCapability('影像')?.id).toBe('imagery')
    expect(resolveCesiumLayerCapability('标注')?.id).toBe('label')
    expect(resolveCesiumLayerCapability('geojson-primitive')?.id).toBe('primitive')
    expect(resolveCesiumLayerCapability('3D Tiles')?.id).toBe('tiles')
    expect(resolveCesiumLayerCapability('3d-gaussian-splat')?.id).toBe('gaussian')
    expect(resolveCesiumLayerCapability('CZML')?.id).toBe('czml')
    expect(resolveCesiumLayerCapability('KML')?.id).toBe('kml')
    expect(resolveCesiumLayerCapability('轨迹')?.id).toBe('trajectory')
    expect(resolveCesiumLayerCapability('飞线')?.id).toBe('flow-line')
    expect(resolveCesiumLayerCapability('OD 迁徙线')?.id).toBe('od-flow')
    expect(resolveCesiumLayerCapability('3D 柱状专题')?.id).toBe('bar-3d')
    expect(resolveCesiumLayerCapability('动态扩散点')?.id).toBe('pulse-point')
    expect(resolveCesiumLayerCapability('比例符号点')?.id).toBe('proportional-symbol')
    expect(resolveCesiumLayerCapability('3D 拉伸面')?.id).toBe('extruded-polygon')
  })

  it('keeps control keys unique within each layer type and all controls routable', () => {
    const supportedTargets = new Set([
      'layerStyle',
      'imageryStyle',
      'primitiveStyle',
      'labelStyle',
      'tileStyle',
      'heatmapStyle',
      'clusterStyle',
      'trajectoryStyle',
      'flowStyle',
      'barStyle',
      'pulseStyle',
      'symbolStyle',
      'extrusionStyle',
    ])

    for (const capability of cesiumLayerCapabilities) {
      expect(capability.controls.length).toBeGreaterThan(0)
      expect(new Set(capability.controls.map(control => control.key)).size).toBe(capability.controls.length)
      for (const control of capability.controls) {
        expect(supportedTargets.has(control.target)).toBe(true)
        expect(control.label.length).toBeGreaterThan(0)
        expect(control.key.length).toBeGreaterThan(0)
      }
    }
  })

  it('shares numeric constraints with runtime and bridge validation', () => {
    expect(getCesiumLayerStyleConstraint('heatmapStyle', 'radius')).toMatchObject({
      min: 1,
      max: 500,
    })
    expect(getCesiumLayerStyleConstraint('clusterStyle', 'minimumClusterSize')).toMatchObject({
      min: 2,
      max: 100000,
      integer: true,
    })
    expect(getCesiumLayerStyleConstraint('trajectoryStyle', 'glowPower')).toMatchObject({
      min: 0,
      max: 1,
    })
    expect(getCesiumLayerStyleConstraint('flowStyle', 'arcHeight')).toMatchObject({
      min: 0,
      max: 1000000,
    })
    expect(getCesiumLayerStyleConstraint('barStyle', 'maxHeight')).toMatchObject({
      min: 10,
      max: 5000000,
    })
    expect(getCesiumLayerStyleConstraint('pulseStyle', 'pulseScale')).toMatchObject({
      min: 0,
      max: 8,
    })
    expect(getCesiumLayerStyleConstraint('symbolStyle', 'maxPointSize')).toMatchObject({
      min: 1,
      max: 256,
    })
    expect(getCesiumLayerStyleConstraint('extrusionStyle', 'maxHeight')).toMatchObject({
      min: 10,
      max: 5000000,
    })

    const heatmapSchema = createCesiumLayerStyleJsonSchema('heatmapStyle') as {
      properties: Record<string, Record<string, unknown>>
    }
    expect(heatmapSchema.properties.radius).toMatchObject({
      type: 'number',
      minimum: 1,
      maximum: 500,
    })
    expect(heatmapSchema.properties.resolution).toMatchObject({
      type: 'integer',
      minimum: 64,
      maximum: 4096,
    })
    expect(heatmapSchema.properties.gradient).toMatchObject({
      type: 'object',
      minProperties: 2,
      maxProperties: 16,
    })
  })

  it('exposes labels and a script-safe serialized registry', () => {
    expect(cesiumLayerTypeLabel('热力图')).toBe('连续热力')
    expect(cesiumLayerTypeLabel('unknown-layer')).toBe('unknown-layer')
    const serialized = serializeCesiumLayerCapabilities()
    expect(JSON.parse(serialized)).toEqual(cesiumLayerCapabilities)
    expect(serialized).not.toContain('<')
  })
})
