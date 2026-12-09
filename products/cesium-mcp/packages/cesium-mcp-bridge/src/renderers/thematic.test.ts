import { describe, expect, it, vi } from 'vitest'
import type * as Cesium from 'cesium'

import {
  renderBarChartLayer,
  renderFlowLineLayer,
  renderPulsePointLayer,
  renderProportionalSymbolLayer,
  renderExtrudedPolygonLayer,
} from './thematic.js'

vi.stubGlobal('HTMLCanvasElement', class HTMLCanvasElement {})
vi.stubGlobal('HTMLImageElement', class HTMLImageElement {})
vi.stubGlobal('ImageBitmap', class ImageBitmap {})
vi.stubGlobal('OffscreenCanvas', class OffscreenCanvas {})

function viewerStub() {
  const remove = vi.fn()
  return {
    viewer: {
      scene: {
        preRender: {
          addEventListener: vi.fn().mockReturnValue(remove),
        },
        requestRender: vi.fn(),
      },
    } as unknown as Cesium.Viewer,
    remove,
  }
}

const pointData = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { value: 2 },
      geometry: { type: 'Point', coordinates: [114.05, 22.54] },
    },
    {
      type: 'Feature',
      properties: { value: 8 },
      geometry: { type: 'Point', coordinates: [114.08, 22.57] },
    },
  ],
}

describe('thematic renderers', () => {
  it('builds one batched flow layer and registers a bounded animation callback', () => {
    const { viewer, remove } = viewerStub()
    const rendered = renderFlowLineLayer(viewer, {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'LineString',
          coordinates: [[114.0, 22.5], [114.12, 22.6]],
        },
      }],
    }, {
      color: '#38BDF8',
      width: 3,
      glowPower: 0.3,
      arcHeight: 6000,
      speed: 0.4,
      pointSize: 7,
    })

    expect(rendered.featureCount).toBe(1)
    expect(rendered.primitive.length).toBe(2)
    expect(rendered.bounds.west).toBeLessThan(rendered.bounds.east)
    rendered.cleanup?.()
    expect(remove).toHaveBeenCalledOnce()
  })

  it('batches 3D bars into a single primitive collection', () => {
    const rendered = renderBarChartLayer(pointData, {
      valueField: 'value',
      color: '#22C55E',
      opacity: 0.85,
      width: 600,
      maxHeight: 12000,
    })

    expect(rendered.featureCount).toBe(2)
    expect(rendered.primitive.length).toBe(1)
    expect(rendered.bounds.south).toBeLessThan(rendered.bounds.north)
  })

  it('renders pulse points as static cores plus animated rings with one animation callback', () => {
    const { viewer, remove } = viewerStub()
    const rendered = renderPulsePointLayer(viewer, pointData, {
      valueField: 'value',
      color: '#F43F5E',
      opacity: 0.9,
      pointSize: 9,
      pulseScale: 2,
      speed: 0.8,
    })

    expect(rendered.featureCount).toBe(2)
    expect(rendered.primitive.length).toBe(2)
    rendered.cleanup?.()
    expect(remove).toHaveBeenCalledOnce()
  })

  it('renders proportional symbols as one batched point collection', () => {
    const rendered = renderProportionalSymbolLayer(pointData, {
      valueField: 'value',
      color: '#8B5CF6',
      opacity: 0.85,
      minPointSize: 6,
      maxPointSize: 36,
      outlineWidth: 1,
    })

    expect(rendered.featureCount).toBe(2)
    expect(rendered.primitive.length).toBe(1)
    expect(rendered.bounds.south).toBeLessThan(rendered.bounds.north)
  })

  it('rejects inverted proportional symbol size bounds', () => {
    expect(() => renderProportionalSymbolLayer(pointData, {
      valueField: 'value',
      color: '#8B5CF6',
      opacity: 0.85,
      minPointSize: 40,
      maxPointSize: 20,
      outlineWidth: 1,
    })).toThrow('minPointSize must be less than or equal to maxPointSize')
  })

  it('batches polygon extrusion geometry into one primitive', () => {
    const rendered = renderExtrudedPolygonLayer({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { value: 12 },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [114.0, 22.5],
            [114.1, 22.5],
            [114.1, 22.6],
            [114.0, 22.6],
            [114.0, 22.5],
          ]],
        },
      }],
    }, {
      valueField: 'value',
      color: '#F59E0B',
      opacity: 0.8,
      minHeight: 0,
      maxHeight: 12000,
    })

    expect(rendered.featureCount).toBe(1)
    expect(rendered.primitive.length).toBe(1)
    expect(rendered.bounds.west).toBeLessThan(rendered.bounds.east)
  })

  it('rejects inverted polygon extrusion height bounds', () => {
    expect(() => renderExtrudedPolygonLayer({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { value: 12 },
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [114.0, 22.5],
            [114.1, 22.5],
            [114.1, 22.6],
            [114.0, 22.5],
          ]],
        },
      }],
    }, {
      valueField: 'value',
      color: '#F59E0B',
      opacity: 0.8,
      minHeight: 20000,
      maxHeight: 12000,
    })).toThrow('minHeight must be less than or equal to maxHeight')
  })
})
