import { describe, expect, it } from 'vitest'

import {
  cross,
  geometryCentroid,
  geometryContainsRing,
  geometryIntersectsRing,
  geometryWithinRing,
  lineIntersectsRing,
  matchesPredicate,
  pointInPolygon,
  pointInRing,
  pointInRingInterior,
  pointOnSegment,
  polygonIntersectsRing,
  ringContainsRing,
  ringsIntersect,
  segmentsIntersect,
  segmentsProperlyIntersect,
} from './predicates'
import type { GeoRing } from './types'

// 单位方格：经度 0..1，纬度 0..1
const SQUARE: GeoRing = [[0, 0], [1, 0], [1, 1], [0, 1]]

describe('基础谓词', () => {
  it('cross 的符号反映绕向', () => {
    expect(cross([0, 0], [1, 0], [0, 1])).toBeGreaterThan(0)
    expect(cross([0, 0], [0, 1], [1, 0])).toBeLessThan(0)
    expect(cross([0, 0], [1, 1], [2, 2])).toBe(0)
  })

  describe('pointOnSegment', () => {
    it('识别线段上的内点、端点与共线但越界点', () => {
      expect(pointOnSegment([0.5, 0], [0, 0], [1, 0])).toBe(true)
      expect(pointOnSegment([0, 0], [0, 0], [1, 0])).toBe(true)
      expect(pointOnSegment([1, 0], [0, 0], [1, 0])).toBe(true)
      // 共线但在延长线上 —— 必须为 false，否则矩形的边会被无限延伸
      expect(pointOnSegment([1.5, 0], [0, 0], [1, 0])).toBe(false)
      expect(pointOnSegment([0.5, 0.0001], [0, 0], [1, 0])).toBe(false)
    })

    it('退化线段（起止同点）只在点重合时为真', () => {
      expect(pointOnSegment([0.5, 0.5], [0.5, 0.5], [0.5, 0.5])).toBe(true)
      expect(pointOnSegment([0.5, 0.6], [0.5, 0.5], [0.5, 0.5])).toBe(false)
    })
  })

  describe('segmentsIntersect', () => {
    it('真交叉为真', () => {
      expect(segmentsIntersect([0, 0], [1, 1], [0, 1], [1, 0])).toBe(true)
    })

    it('端点相接也算相交', () => {
      expect(segmentsIntersect([0, 0], [1, 0], [1, 0], [2, 0])).toBe(true)
    })

    it('共线重叠算相交，共线但分离不算', () => {
      expect(segmentsIntersect([0, 0], [2, 0], [1, 0], [3, 0])).toBe(true)
      expect(segmentsIntersect([0, 0], [1, 0], [2, 0], [3, 0])).toBe(false)
    })

    it('平行分离与交叉延长线都不算相交', () => {
      expect(segmentsIntersect([0, 0], [1, 0], [0, 1], [1, 1])).toBe(false)
      // 延长后会相交，但线段本身不相交
      expect(segmentsIntersect([0, 0], [1, 1], [2, 2], [3, 3])).toBe(false)
    })

    it('退化线段退化为点包含判定', () => {
      expect(segmentsIntersect([0.5, 0.5], [0.5, 0.5], [0, 0], [1, 1])).toBe(true)
      expect(segmentsIntersect([2, 2], [2, 2], [0, 0], [1, 1])).toBe(false)
    })
  })

  describe('segmentsProperlyIntersect', () => {
    it('只有内点互相穿过才算真交叉', () => {
      expect(segmentsProperlyIntersect([0, 0], [1, 1], [0, 1], [1, 0])).toBe(true)
      // 端点相接不是真交叉 —— 这决定了"擦边"是否算越界
      expect(segmentsProperlyIntersect([0, 0], [1, 0], [1, 0], [2, 0])).toBe(false)
      expect(segmentsProperlyIntersect([0, 0], [2, 0], [1, 0], [3, 0])).toBe(false)
    })
  })
})

describe('点在环内', () => {
  it('区分内部、外部与边界', () => {
    expect(pointInRing([0.5, 0.5], SQUARE)).toBe(true)
    expect(pointInRing([2, 2], SQUARE)).toBe(false)
    // 边界算在内：框选的边压住要素时，用户意图显然是选中
    expect(pointInRing([0.5, 0], SQUARE)).toBe(true)
    expect(pointInRing([0, 0], SQUARE)).toBe(true)
  })

  it('显式闭合的环与未闭合的环结果一致', () => {
    const closed: GeoRing = [...SQUARE, SQUARE[0]!]
    expect(pointInRing([0.5, 0.5], closed)).toBe(true)
    expect(pointInRing([2, 2], closed)).toBe(false)
  })

  it('凹多边形：落在缺口里的点不算在内', () => {
    // 一个 C 形凹多边形
    const concave: GeoRing = [[0, 0], [3, 0], [3, 1], [1, 1], [1, 2], [3, 2], [3, 3], [0, 3]]
    expect(pointInRing([0.5, 1.5], concave)).toBe(true)
    expect(pointInRing([2, 1.5], concave)).toBe(false)
  })

  it('少于 3 个顶点的环返回 false', () => {
    expect(pointInRing([0, 0], [[0, 0], [1, 1]])).toBe(false)
    expect(pointInRing([0, 0], [])).toBe(false)
  })

  it('pointInRingInterior 把边界排除在外，用于挖洞判定', () => {
    expect(pointInRingInterior([0.5, 0.5], SQUARE)).toBe(true)
    expect(pointInRingInterior([0.5, 0], SQUARE)).toBe(false)
    expect(pointInRingInterior([0, 0], SQUARE)).toBe(false)
  })

  it('跨 180° 经线的环不会把短边误判成长边', () => {
    // 经度 170 → -170 的十度宽盒子（跨经线），等价于未解绕的 170..190
    const crossingAntimeridian: GeoRing = [[170, -5], [-170, -5], [-170, 5], [170, 5]]
    expect(pointInRing([180, 0], crossingAntimeridian)).toBe(true)
    expect(pointInRing([175, 0], crossingAntimeridian)).toBe(true)
    // 关键：经度 0 在"绕过去"的一侧，绝不能被判成在内
    expect(pointInRing([0, 0], crossingAntimeridian)).toBe(false)
    expect(pointInRing([-100, 0], crossingAntimeridian)).toBe(false)
  })
})

describe('点在多边形内（含洞）', () => {
  const donut: GeoRing[] = [
    [[0, 0], [10, 0], [10, 10], [0, 10]],
    [[3, 3], [7, 3], [7, 7], [3, 7]],
  ]

  it('环带上的点在内，洞里的点不在内', () => {
    expect(pointInPolygon([1, 1], donut)).toBe(true)
    expect(pointInPolygon([5, 5], donut)).toBe(false)
    expect(pointInPolygon([-1, 5], donut)).toBe(false)
  })

  it('洞的边界算在多边形内，只有严格落在洞内部才被排除', () => {
    expect(pointInPolygon([3, 5], donut)).toBe(true)
    expect(pointInPolygon([5, 5], donut)).toBe(false)
    expect(pointInPolygon([0, 5], donut)).toBe(true)
  })
})

describe('环 × 环', () => {
  it('分离的环不相交', () => {
    expect(ringsIntersect(SQUARE, [[5, 5], [6, 5], [6, 6], [5, 6]])).toBe(false)
  })

  it('一个环整体包住另一个环算相交', () => {
    expect(ringsIntersect(SQUARE, [[0.2, 0.2], [0.4, 0.2], [0.4, 0.4], [0.2, 0.4]])).toBe(true)
  })

  it('两个环互相穿过但不含对方顶点时仍然相交（边相交分支）', () => {
    // 菱形 |x-0.5| + |y-0.5| <= 0.7：顶点全在方格之外；方格的四个角代入得 1.0 > 0.7，
    // 也全在菱形之外。菱形的一条边 y = -x + 1.7 从 (1, 0.7) 切到 (0.7, 1)，
    // 把方格的 (1,1) 角切掉 —— 只查顶点会漏判，必须靠边与边的相交判定命中。
    const diamond: GeoRing = [[1.2, 0.5], [0.5, 1.2], [-0.2, 0.5], [0.5, -0.2]]
    expect(diamond.every(([lng, lat]) => !pointInRing([lng, lat], SQUARE))).toBe(true)
    expect(SQUARE.every(([lng, lat]) => !pointInRing([lng, lat], diamond))).toBe(true)
    expect(ringsIntersect(SQUARE, diamond)).toBe(true)
  })

  it('跨经线的两个环相交判定不会错位', () => {
    const west: GeoRing = [[170, -5], [-170, -5], [-170, 5], [170, 5]]
    const overlapping: GeoRing = [[175, -2], [-175, -2], [-175, 2], [175, 2]]
    expect(ringsIntersect(west, overlapping)).toBe(true)
    // 位于另一侧、地理上很远的环
    const far: GeoRing = [[-10, -2], [10, -2], [10, 2], [-10, 2]]
    expect(ringsIntersect(west, far)).toBe(false)
  })

  describe('ringContainsRing', () => {
    it('完全包含为真，部分越界为假', () => {
      expect(ringContainsRing(SQUARE, [[0.2, 0.2], [0.4, 0.2], [0.4, 0.4], [0.2, 0.4]])).toBe(true)
      expect(ringContainsRing(SQUARE, [[0.5, 0.5], [1.5, 0.5], [1.5, 1.5], [0.5, 1.5]])).toBe(false)
    })

    it('内环贴着外环边界不算包含（真交叉才算越界）', () => {
      expect(ringContainsRing(SQUARE, SQUARE)).toBe(true)
    })
  })
})

describe('折线 × 环 —— 修正顶点法的漏判', () => {
  it('线横穿多边形、两个端点都在外时仍判定相交', () => {
    const vertical: [number, number][] = [[0.5, -5], [0.5, 5]]
    // 顶点法会看漏：没有任何顶点落在方格内
    expect(vertical.every(([lng, lat]) => !pointInRing([lng, lat], SQUARE))).toBe(true)
    expect(lineIntersectsRing(vertical, SQUARE)).toBe(true)
  })

  it('斜切掉一个角：顶点全在外，边相交', () => {
    // y = -x + 0.2：从方格的左边 (0, 0.2) 进、下边 (0.2, 0) 出，切掉 (0,0) 角。
    const cornerCut: [number, number][] = [[-0.5, 0.7], [1.5, -1.3]]
    expect(cornerCut.every(([lng, lat]) => !pointInRing([lng, lat], SQUARE))).toBe(true)
    expect(lineIntersectsRing(cornerCut, SQUARE)).toBe(true)
  })

  it('完全在内部的线相交，完全在外的线不相交', () => {
    expect(lineIntersectsRing([[0.2, 0.2], [0.8, 0.8]], SQUARE)).toBe(true)
    expect(lineIntersectsRing([[5, 5], [6, 6]], SQUARE)).toBe(false)
    expect(lineIntersectsRing([[-2, -2], [-1, -1]], SQUARE)).toBe(false)
  })

  it('单点折线退化为点判定', () => {
    expect(lineIntersectsRing([[0.5, 0.5]], SQUARE)).toBe(true)
    expect(lineIntersectsRing([[9, 9]], SQUARE)).toBe(false)
  })

  it('跨经线的线穿环', () => {
    const crossingAntimeridian: GeoRing = [[170, -5], [-170, -5], [-170, 5], [170, 5]]
    expect(lineIntersectsRing([[160, 0], [-160, 0]], crossingAntimeridian)).toBe(true)
    expect(lineIntersectsRing([[0, 0], [10, 0]], crossingAntimeridian)).toBe(false)
  })
})

describe('多边形（含洞）× 环', () => {
  const donut: GeoRing[] = [
    [[0, 0], [10, 0], [10, 10], [0, 10]],
    [[3, 3], [7, 3], [7, 7], [3, 7]],
  ]

  it('落在实体区域为真，完全落在洞里为假', () => {
    expect(polygonIntersectsRing(donut, [[1, 1], [2, 1], [2, 2], [1, 2]])).toBe(true)
    // 整个环被洞吞掉：外环几何上包住它，但实体区域没被触碰
    expect(polygonIntersectsRing(donut, [[4, 4], [5, 4], [5, 5], [4, 5]])).toBe(false)
  })
})

describe('geometryIntersectsRing 的多形态分派', () => {
  it('覆盖 Point / MultiPoint / LineString / MultiLineString', () => {
    expect(geometryIntersectsRing({ type: 'Point', coordinates: [0.5, 0.5] }, SQUARE)).toBe(true)
    expect(geometryIntersectsRing({ type: 'Point', coordinates: [9, 9] }, SQUARE)).toBe(false)
    expect(geometryIntersectsRing(
      { type: 'MultiPoint', coordinates: [[9, 9], [0.5, 0.5]] },
      SQUARE,
    )).toBe(true)
    expect(geometryIntersectsRing(
      { type: 'LineString', coordinates: [[0.5, -5], [0.5, 5]] },
      SQUARE,
    )).toBe(true)
    expect(geometryIntersectsRing(
      { type: 'MultiLineString', coordinates: [[[9, 9], [10, 10]], [[0.5, -5], [0.5, 5]]] },
      SQUARE,
    )).toBe(true)
  })

  it('覆盖 Polygon / MultiPolygon', () => {
    expect(geometryIntersectsRing(
      { type: 'Polygon', coordinates: [[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]] },
      SQUARE,
    )).toBe(true)
    expect(geometryIntersectsRing(
      {
        type: 'MultiPolygon',
        coordinates: [
          [[[50, 50], [51, 50], [51, 51], [50, 51]]],
          [[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]],
        ],
      },
      SQUARE,
    )).toBe(true)
  })

  it('递归进入 GeometryCollection', () => {
    expect(geometryIntersectsRing(
      {
        type: 'GeometryCollection',
        geometries: [
          { type: 'Point', coordinates: [50, 50] },
          { type: 'LineString', coordinates: [[0.5, -5], [0.5, 5]] },
        ],
      },
      SQUARE,
    )).toBe(true)
    expect(geometryIntersectsRing(
      { type: 'GeometryCollection', geometries: [{ type: 'Point', coordinates: [50, 50] }] },
      SQUARE,
    )).toBe(false)
  })

  it('未知类型与空几何安全返回 false', () => {
    expect(geometryIntersectsRing({ type: 'Sphere' }, SQUARE)).toBe(false)
    expect(geometryIntersectsRing(null, SQUARE)).toBe(false)
    expect(geometryIntersectsRing({ type: 'Point', coordinates: [0.5, 0.5] }, [])).toBe(false)
  })
})

describe('几何是否完全落在环内', () => {
  it('整体在内为真，部分越界为假', () => {
    expect(geometryWithinRing(
      { type: 'LineString', coordinates: [[0.2, 0.2], [0.8, 0.8]] },
      SQUARE,
    )).toBe(true)
    expect(geometryWithinRing(
      { type: 'LineString', coordinates: [[0.2, 0.2], [1.8, 0.8]] },
      SQUARE,
    )).toBe(false)
  })

  it('凹选区：顶点都落在选区内、但边穿出缺口时为假', () => {
    // U 形选区，缺口朝上
    const uShape: GeoRing = [[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3]]
    // 一条横穿的线：两个端点分别在左右两臂内部，但中段跨过了缺口
    expect(geometryWithinRing(
      { type: 'LineString', coordinates: [[0.5, 2], [2.5, 2]] },
      uShape,
    )).toBe(false)
    // 完全在左臂内的线
    expect(geometryWithinRing(
      { type: 'LineString', coordinates: [[0.2, 1.5], [0.8, 2.5]] },
      uShape,
    )).toBe(true)
  })
})

describe('几何是否完全包含环', () => {
  it('面包含环为真，线或点恒为假', () => {
    const big: GeoRing[] = [[[0, 0], [10, 0], [10, 10], [0, 10]]]
    expect(geometryContainsRing({ type: 'Polygon', coordinates: big }, SQUARE)).toBe(true)
    expect(geometryContainsRing(
      { type: 'LineString', coordinates: [[0, 0], [1, 1]] },
      SQUARE,
    )).toBe(false)
  })

  it('环越出多边形边界为假', () => {
    const small: GeoRing[] = [[[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]]]
    expect(geometryContainsRing({ type: 'Polygon', coordinates: small }, SQUARE)).toBe(false)
  })
})

describe('geometryCentroid', () => {
  it('点直接返回自身，折线取顶点均值', () => {
    expect(geometryCentroid({ type: 'Point', coordinates: [3, 4] })).toEqual([3, 4])
    expect(geometryCentroid({ type: 'LineString', coordinates: [[0, 0], [2, 0]] })).toEqual([1, 0])
  })

  it('多边形只取外环顶点，不被洞的顶点带偏', () => {
    expect(geometryCentroid({
      type: 'Polygon',
      coordinates: [
        [[0, 0], [4, 0], [4, 4], [0, 4]],
        [[1, 1], [2, 1], [2, 2], [1, 2]],
      ],
    })).toEqual([2, 2])
  })

  it('空几何返回 null', () => {
    expect(geometryCentroid(null)).toBeNull()
    expect(geometryCentroid({ type: 'Point', coordinates: [] })).toBeNull()
  })
})

describe('matchesPredicate 的口径差异', () => {
  const line = { type: 'LineString', coordinates: [[0.2, 0.2], [1.8, 0.8]] } as const

  it('intersects 命中部分越界的要素，contains 不命中', () => {
    expect(matchesPredicate(line, SQUARE, 'intersects')).toBe(true)
    expect(matchesPredicate(line, SQUARE, 'contains')).toBe(false)
  })

  it('centroid-in 只看质心落点', () => {
    // 质心 (1.0, 0.5) 落在方格右边界上 —— 边界算在内
    expect(matchesPredicate(line, SQUARE, 'centroid-in')).toBe(true)
    const shifted = { type: 'LineString', coordinates: [[5, 5], [6, 6]] } as const
    expect(matchesPredicate(shifted, SQUARE, 'centroid-in')).toBe(false)
  })

  it('null 几何恒不命中', () => {
    expect(matchesPredicate(null, SQUARE, 'intersects')).toBe(false)
  })
})
