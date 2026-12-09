import { describe, expect, it } from 'vitest'

import {
  EARTH_RADIUS_METERS,
  areaMetric,
  geometryAreaMeters2,
  geometryLengthMeters,
  geometryToRingMeters,
  haversineMeters,
  lengthMetric,
  lineLengthMeters,
  pointToRingMeters,
  pointToSegmentMeters,
  ringPerimeterMeters,
  ringToRingMeters,
  sphericalRingAreaMeters2,
} from './measure'
import type { GeoRing } from './types'

/** 1° 大圆弧长（米），用来把球面公式的期望值写成解析式而不是硬编码常数。 */
const DEGREE_ARC = (Math.PI / 180) * EARTH_RADIUS_METERS

const UNIT_BOX: GeoRing = [[0, 0], [1, 0], [1, 1], [0, 1]]

/** 一个经纬度矩形的解析球面面积：`R² · Δλ · (sin φ北 − sin φ南)`。 */
function exactBoxArea(south: number, north: number, west: number, east: number): number {
  const toRad = Math.PI / 180
  return EARTH_RADIUS_METERS ** 2
    * ((east - west) * toRad)
    * (Math.sin(north * toRad) - Math.sin(south * toRad))
}

describe('haversineMeters', () => {
  it('赤道与子午线上 1° 都等于 R·π/180', () => {
    expect(haversineMeters([0, 0], [0, 1])).toBeCloseTo(DEGREE_ARC, 6)
    expect(haversineMeters([0, 0], [1, 0])).toBeCloseTo(DEGREE_ARC, 6)
  })

  it('同点距离为 0，对称且与方向无关', () => {
    expect(haversineMeters([10, 20], [10, 20])).toBe(0)
    expect(haversineMeters([10, 20], [30, 40]))
      .toBeCloseTo(haversineMeters([30, 40], [10, 20]), 9)
  })

  it('高纬度上同样的经度差距离更短', () => {
    const atEquator = haversineMeters([0, 0], [1, 0])
    const atSixty = haversineMeters([0, 60], [1, 60])
    expect(atSixty).toBeLessThan(atEquator)
    // cos(60°) = 0.5，大圆距离约为赤道的一半
    expect(atSixty / atEquator).toBeCloseTo(0.5, 2)
  })
})

describe('sphericalRingAreaMeters2', () => {
  it('对经纬度矩形给出精确解', () => {
    expect(sphericalRingAreaMeters2(UNIT_BOX)).toBeCloseTo(exactBoxArea(0, 1, 0, 1), -4)
  })

  it('对大矩形同样精确（公式对经纬度矩形是解析等价的）', () => {
    const wide: GeoRing = [[0, 0], [30, 0], [30, 20], [0, 20]]
    expect(sphericalRingAreaMeters2(wide)).toBeCloseTo(exactBoxArea(0, 20, 0, 30), -4)
  })

  it('与绕向无关', () => {
    const reversed: GeoRing = [...UNIT_BOX].reverse()
    expect(sphericalRingAreaMeters2(reversed)).toBeCloseTo(sphericalRingAreaMeters2(UNIT_BOX), 6)
  })

  it('跨经线的多边形按短边计算，不会算出半个地球', () => {
    // 经度 170 → -170，纬度 -5 → 5，解绕后是 170..190 的 20° 宽盒子
    const crossing: GeoRing = [[170, -5], [-170, -5], [-170, 5], [170, 5]]
    const area = sphericalRingAreaMeters2(crossing)
    expect(area).toBeCloseTo(exactBoxArea(-5, 5, 170, 190), -4)
    // 若不按最短路径解绕，这个环会被算成 340° 宽，面积约 4.2e13 m²
    expect(area).toBeLessThan(1e13)
  })

  it('顶点不足 3 个按 0 处理', () => {
    expect(sphericalRingAreaMeters2([])).toBe(0)
    expect(sphericalRingAreaMeters2([[0, 0], [1, 1]])).toBe(0)
  })
})

describe('ringPerimeterMeters', () => {
  it('包含首尾闭合边', () => {
    const expected = haversineMeters([0, 0], [1, 0])
      + haversineMeters([1, 0], [1, 1])
      + haversineMeters([1, 1], [0, 1])
      + haversineMeters([0, 1], [0, 0])
    expect(ringPerimeterMeters(UNIT_BOX)).toBeCloseTo(expected, 3)
  })

  it('显式闭合的环与未闭合的环结果一致', () => {
    const closed: GeoRing = [...UNIT_BOX, UNIT_BOX[0]!]
    expect(ringPerimeterMeters(closed)).toBeCloseTo(ringPerimeterMeters(UNIT_BOX), 6)
  })

  it('退化环按 0 或往返距离处理', () => {
    expect(ringPerimeterMeters([])).toBe(0)
    expect(ringPerimeterMeters([[0, 0]])).toBe(0)
    // 两点环视作来回一趟
    expect(ringPerimeterMeters([[0, 0], [2, 0]])).toBeCloseTo(4 * DEGREE_ARC, 3)
  })
})

describe('lineLengthMeters', () => {
  it('折线长度是逐段之和', () => {
    expect(lineLengthMeters([[0, 0], [1, 0], [1, 1]])).toBeCloseTo(2 * DEGREE_ARC, 6)
  })

  it('顶点不足 2 个按 0 处理', () => {
    expect(lineLengthMeters([])).toBe(0)
    expect(lineLengthMeters([[5, 5]])).toBe(0)
  })
})

describe('geometryAreaMeters2', () => {
  const donut = {
    type: 'Polygon',
    coordinates: [
      [[0, 0], [10, 0], [10, 10], [0, 10]],
      [[4, 4], [6, 4], [6, 6], [4, 6]],
    ],
  }

  it('多边形面积扣除洞', () => {
    const outer = exactBoxArea(0, 10, 0, 10)
    const hole = exactBoxArea(4, 6, 4, 6)
    expect(geometryAreaMeters2(donut)).toBeCloseTo(outer - hole, -4)
  })

  it('MultiPolygon 逐面累加', () => {
    // 两个面处在同一纬度带，因此面积相同（球面面积只取决于 Δλ 与 Δφ）
    const single = exactBoxArea(0, 1, 0, 1)
    expect(geometryAreaMeters2({
      type: 'MultiPolygon',
      coordinates: [
        [[[0, 0], [1, 0], [1, 1], [0, 1]]],
        [[[10, 0], [11, 0], [11, 1], [10, 1]]],
      ],
    })).toBeCloseTo(single * 2, 0)
  })

  it('同一经度宽度在高纬度对应更小的面积', () => {
    const atEquator = geometryAreaMeters2({
      type: 'Polygon',
      coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]],
    })
    const atSixty = geometryAreaMeters2({
      type: 'Polygon',
      coordinates: [[[0, 60], [1, 60], [1, 61], [0, 61]]],
    })
    expect(atSixty).toBeLessThan(atEquator)
  })

  it('线与点没有面积', () => {
    expect(geometryAreaMeters2({ type: 'LineString', coordinates: [[0, 0], [1, 1]] })).toBe(0)
    expect(geometryAreaMeters2({ type: 'Point', coordinates: [0, 0] })).toBe(0)
    expect(geometryAreaMeters2(null)).toBe(0)
  })

  it('GeometryCollection 递归求和', () => {
    const single = exactBoxArea(0, 1, 0, 1)
    expect(geometryAreaMeters2({
      type: 'GeometryCollection',
      geometries: [{ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]] }],
    })).toBeCloseTo(single, -4)
  })
})

describe('geometryLengthMeters', () => {
  it('线取折线长，面取外环周长（不计洞）', () => {
    expect(geometryLengthMeters({
      type: 'LineString',
      coordinates: [[0, 0], [1, 0], [1, 1]],
    })).toBeCloseTo(2 * DEGREE_ARC, 6)

    expect(geometryLengthMeters({
      type: 'Polygon',
      coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1]]],
    })).toBeCloseTo(ringPerimeterMeters(UNIT_BOX), 3)
  })

  it('MultiLineString 逐段累加，点类几何为 0', () => {
    expect(geometryLengthMeters({
      type: 'MultiLineString',
      coordinates: [[[0, 0], [1, 0]], [[1, 0], [1, 1]]],
    })).toBeCloseTo(2 * DEGREE_ARC, 6)
    expect(geometryLengthMeters({ type: 'MultiPoint', coordinates: [[0, 0], [1, 1]] })).toBe(0)
    expect(geometryLengthMeters(null)).toBe(0)
  })
})

describe('pointToSegmentMeters', () => {
  it('垂足落在线段内部时取垂距', () => {
    const distance = pointToSegmentMeters([0.5, 0.5], [0, 0], [1, 0])
    expect(Math.abs(distance - 0.5 * DEGREE_ARC)).toBeLessThan(1)
  })

  it('垂足落在线段之外时按端点截断', () => {
    // 点远在端点之外，最近点是 (1,0)
    expect(pointToSegmentMeters([3, 0], [0, 0], [1, 0])).toBeCloseTo(2 * DEGREE_ARC, 3)
    expect(pointToSegmentMeters([-3, 0], [0, 0], [1, 0])).toBeCloseTo(3 * DEGREE_ARC, 3)
  })

  it('退化线段退化为点距', () => {
    expect(pointToSegmentMeters([1, 2], [1, 1], [1, 1])).toBeCloseTo(DEGREE_ARC, 3)
  })

  it('点在线上时距离为 0', () => {
    expect(pointToSegmentMeters([0.5, 0], [0, 0], [1, 0])).toBeCloseTo(0, 3)
  })
})

describe('pointToRingMeters', () => {
  it('环外点取到最近边的距离', () => {
    // 最近的边是上边 y = 1
    expect(pointToRingMeters([0.5, 5], UNIT_BOX)).toBeCloseTo(4 * DEGREE_ARC, 3)
  })

  it('环内点返回到边界的距离，而不是 0', () => {
    // 最近的是左右两条边 —— 同样的角距离在经度方向上更短，因为经线随纬度收敛
    const toLeftEdge = haversineMeters([0.5, 0.5], [0, 0.5])
    const toBottomEdge = haversineMeters([0.5, 0.5], [0.5, 0])
    expect(toLeftEdge).toBeLessThan(toBottomEdge)
    expect(pointToRingMeters([0.5, 0.5], UNIT_BOX)).toBeCloseTo(toLeftEdge, 2)
  })

  it('空环返回无穷大', () => {
    expect(pointToRingMeters([0, 0], [])).toBe(Number.POSITIVE_INFINITY)
  })
})

describe('ringToRingMeters', () => {
  it('相交的环距离为 0', () => {
    expect(ringToRingMeters(UNIT_BOX, [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]))
      .toBe(0)
  })

  it('分离的环取最小间隙', () => {
    const far: GeoRing = [[3, 0], [4, 0], [4, 1], [3, 1]]
    // 最近的一对是纬度 1° 上的两个点：同样的 2° 经度差在高纬度对应更短的大圆距离，
    // 比赤道上那一对更近。
    expect(ringToRingMeters(UNIT_BOX, far)).toBeCloseTo(haversineMeters([1, 1], [3, 1]), 2)
    expect(ringToRingMeters(UNIT_BOX, far)).toBeLessThan(2 * DEGREE_ARC)
  })
})

describe('geometryToRingMeters', () => {
  it('点要素等价于点到环的距离', () => {
    const point = { type: 'Point', coordinates: [5, 5] } as const
    expect(geometryToRingMeters(point, UNIT_BOX))
      .toBeCloseTo(pointToRingMeters([5, 5], UNIT_BOX), 3)
  })

  it('多点与折线取全部顶点的最小值', () => {
    // 最近点是 (1.5, 0.5) 到右边界的垂足 (1, 0.5)
    expect(geometryToRingMeters(
      { type: 'MultiPoint', coordinates: [[9, 9], [1.5, 0.5]] },
      UNIT_BOX,
    )).toBeCloseTo(haversineMeters([1.5, 0.5], [1, 0.5]), 2)
  })

  it('递归进入 GeometryCollection，空几何返回无穷大', () => {
    expect(geometryToRingMeters(
      {
        type: 'GeometryCollection',
        geometries: [{ type: 'Point', coordinates: [9, 9] }, { type: 'Point', coordinates: [0.5, 0] }],
      },
      UNIT_BOX,
    )).toBeCloseTo(0, 3)
    expect(geometryToRingMeters(null, UNIT_BOX)).toBe(Number.POSITIVE_INFINITY)
  })
})

describe('量纲换算', () => {
  it('面积在小尺度用 m²，大尺度换 km²', () => {
    expect(areaMetric(500)).toEqual({ value: 500, unit: 'm²' })
    expect(areaMetric(2_500_000)).toEqual({ value: 2.5, unit: 'km²' })
    // 1e6 是切换点，按 1e6 及以上换 km²
    expect(areaMetric(1_000_000)).toEqual({ value: 1, unit: 'km²' })
  })

  it('长度在小尺度用 m，大尺度换 km', () => {
    expect(lengthMetric(500)).toEqual({ value: 500, unit: 'm' })
    expect(lengthMetric(1500)).toEqual({ value: 1.5, unit: 'km' })
    expect(lengthMetric(1000)).toEqual({ value: 1, unit: 'km' })
  })
})
