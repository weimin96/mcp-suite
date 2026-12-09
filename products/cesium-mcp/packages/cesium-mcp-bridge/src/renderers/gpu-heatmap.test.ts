import { describe, expect, it } from 'vitest'

import { computeHeatmapBounds, prepareHeatmapPoints } from './gpu-heatmap.js'

describe('GPU heatmap data preparation', () => {
  it('extracts Point and MultiPoint coordinates with explicit weights', () => {
    const points = prepareHeatmapPoints({
      type: 'FeatureCollection',
      features: [
        {
          geometry: { type: 'Point', coordinates: [114.05, 22.55] },
          properties: { score: 4 },
        },
        {
          geometry: { type: 'MultiPoint', coordinates: [[114.1, 22.6], [114.2, 22.7]] },
          properties: { score: 2 },
        },
      ],
    }, 'score')

    expect(points).toEqual([
      { longitude: 114.05, latitude: 22.55, weight: 4 },
      { longitude: 114.1, latitude: 22.6, weight: 2 },
      { longitude: 114.2, latitude: 22.7, weight: 2 },
    ])
  })

  it('uses the minimal longitude interval across the antimeridian', () => {
    const bounds = computeHeatmapBounds([
      { longitude: 179.5, latitude: 10, weight: 1 },
      { longitude: -179.5, latitude: 11, weight: 1 },
    ])

    expect(bounds.eastUnwrapped - bounds.westUnwrapped).toBeLessThan(2)
    expect(bounds.west).toBeGreaterThan(bounds.east)
  })

  it('ignores invalid coordinates and clamps negative weights to zero', () => {
    const points = prepareHeatmapPoints({
      features: [
        { geometry: { type: 'Point', coordinates: [120, 91] }, properties: {} },
        { geometry: { type: 'Point', coordinates: [120, 30] }, properties: { weight: -5 } },
      ],
    })

    expect(points).toEqual([{ longitude: 120, latitude: 30, weight: 0 }])
  })
})
