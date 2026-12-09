import { describe, expect, it } from 'vitest'

import { shapeLayerCapabilitiesResult } from './layer-capability-result.js'

const RESULT = {
  success: true,
  data: {
    capabilities: [
      {
        id: 'bar-3d',
        label: '3D 柱状专题',
        controls: [{ key: 'width', min: 10, max: 100000 }],
      },
      {
        id: 'extruded-polygon',
        label: '3D 拉伸面',
        controls: [{ key: 'maxHeight', min: 10, max: 1000000 }],
      },
    ],
  },
  message: '2 layer capabilities available',
}

describe('shapeLayerCapabilitiesResult', () => {
  it('returns a compact index when no capability id is requested', () => {
    expect(shapeLayerCapabilitiesResult(RESULT)).toEqual({
      success: true,
      data: {
        capabilities: [
          { id: 'bar-3d', label: '3D 柱状专题' },
          { id: 'extruded-polygon', label: '3D 拉伸面' },
        ],
      },
      message: '2 layer capabilities available; request capabilityId for full controls',
    })
  })

  it('returns the full matching capability when an id is requested', () => {
    expect(shapeLayerCapabilitiesResult(RESULT, 'bar-3d')).toEqual({
      success: true,
      data: {
        capabilities: [
          {
            id: 'bar-3d',
            label: '3D 柱状专题',
            controls: [{ key: 'width', min: 10, max: 100000 }],
          },
        ],
      },
      message: "1 layer capability matched 'bar-3d'",
    })
  })
})
