import * as Cesium from 'cesium'
import type { ScreenshotResult, HighlightParams, MeasureParams, MeasureResult } from '../types'
import { parseColor } from '../utils'
import type { LayerManager } from './layer'

const MAX_SCREENSHOT_DIMENSION = 640

function captureScreenshot(
  canvas: HTMLCanvasElement,
  maxDimension = MAX_SCREENSHOT_DIMENSION,
): { dataUrl: string; width: number; height: number } {
  if (maxDimension <= 0) {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width: canvas.width,
      height: canvas.height,
    }
  }
  const scale = Math.min(1, maxDimension / Math.max(canvas.width, canvas.height))
  if (scale === 1 || typeof document === 'undefined') {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width: canvas.width,
      height: canvas.height,
    }
  }

  const preview = document.createElement('canvas')
  preview.width = Math.max(1, Math.round(canvas.width * scale))
  preview.height = Math.max(1, Math.round(canvas.height * scale))
  const context = preview.getContext('2d')
  if (!context) {
    return {
      dataUrl: canvas.toDataURL('image/png'),
      width: canvas.width,
      height: canvas.height,
    }
  }
  context.drawImage(canvas, 0, 0, preview.width, preview.height)
  return {
    dataUrl: preview.toDataURL('image/png'),
    width: preview.width,
    height: preview.height,
  }
}

/**
 * 地图截图，返回不超过 640 像素长边的 base64 DataURL 预览。
 * 原始尺寸导出由 Runtime 的 exportMapArtifact 负责。
 * 带 5 秒超时保护，防止 postRender 不触发导致 Promise 悬挂
 */
export function screenshot(
  viewer: Cesium.Viewer,
  signal?: AbortSignal,
  maxDimension = MAX_SCREENSHOT_DIMENSION,
): Promise<ScreenshotResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('Screenshot cancelled'))
    }

    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      // 超时后仍尝试直接从 canvas 取图
      try {
        const canvas = viewer.scene.canvas
        resolve(captureScreenshot(canvas, maxDimension))
      } catch {
        reject(new Error('Screenshot timeout: postRender did not fire within 5s'))
      }
    }, 5000)

    viewer.scene.requestRender()
    const removeListener = viewer.scene.postRender.addEventListener(() => {
      if (settled) return
      settled = true
      cleanup()
      const canvas = viewer.scene.canvas
      resolve(captureScreenshot(canvas, maxDimension))
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()

    function cleanup() {
      clearTimeout(timeout)
      removeListener()
      signal?.removeEventListener('abort', onAbort)
    }
  })
}

/**
 * 高亮指定图层的要素（支持备份/恢复原始样式）
 */

// Entity identity keeps highlights isolated across Viewer instances and allows GC cleanup.
const _highlightBackups = new WeakMap<Cesium.Entity, Record<string, any>>()

export function highlight(
  viewer: Cesium.Viewer,
  layerManager: LayerManager,
  params: HighlightParams,
): void {
  const { layerId, featureIndex, color = '#FFFF00', clear } = params

  // 清除模式
  if (clear) {
    if (layerId) {
      const refs = layerManager.getCesiumRefs(layerId)
      if (refs?.dataSource) {
        for (const entity of refs.dataSource.entities.values) {
          restoreEntityStyle(entity)
        }
      }
    } else {
      // 无 layerId → 清除所有已备份的高亮
      // 遍历所有 DataSource 恢复
      const dsColl = viewer.dataSources
      if (dsColl) {
        for (let i = 0; i < dsColl.length; i++) {
          for (const entity of dsColl.get(i).entities.values) {
            restoreEntityStyle(entity)
          }
        }
      }
      // 也恢复 viewer 顶层实体
      for (const entity of viewer.entities.values) {
        restoreEntityStyle(entity)
      }
    }
    return
  }

  if (!layerId) return
  const refs = layerManager.getCesiumRefs(layerId)
  if (!refs?.dataSource) return

  const entities = refs.dataSource.entities.values
  const highlightColor = parseColor(color).withAlpha(0.8)

  if (featureIndex != null && featureIndex < entities.length) {
    const entity = entities[featureIndex]!
    backupAndHighlight(entity, highlightColor)
  } else {
    for (const entity of entities) {
      backupAndHighlight(entity, highlightColor)
    }
  }
}

function backupAndHighlight(entity: Cesium.Entity, color: Cesium.Color): void {
  // 仅首次备份，避免覆盖原始值
  if (!_highlightBackups.has(entity)) {
    const b: Record<string, any> = {}
    if (entity.polygon) b.polygonMaterial = entity.polygon.material
    if (entity.polyline) { b.polylineMaterial = entity.polyline.material; b.polylineWidth = entity.polyline.width }
    if (entity.point) { b.pointColor = entity.point.color; b.pointPixelSize = entity.point.pixelSize }
    if (entity.billboard) b.billboardColor = entity.billboard.color
    if (entity.model) { b.modelSilhouetteColor = (entity.model as any).silhouetteColor; b.modelSilhouetteSize = (entity.model as any).silhouetteSize }
    if (entity.label) b.labelFillColor = entity.label.fillColor
    if (entity.box) b.boxMaterial = entity.box.material
    if (entity.cylinder) b.cylinderMaterial = entity.cylinder.material
    if (entity.ellipse) b.ellipseMaterial = entity.ellipse.material
    if (entity.rectangle) b.rectangleMaterial = entity.rectangle.material
    if (entity.wall) b.wallMaterial = entity.wall.material
    if (entity.corridor) b.corridorMaterial = entity.corridor.material
    _highlightBackups.set(entity, b)
  }
  applyHighlight(entity, color)
}

function restoreEntityStyle(entity: Cesium.Entity): void {
  const b = _highlightBackups.get(entity)
  if (!b) return
  if (entity.polygon) entity.polygon.material = b.polygonMaterial
  if (entity.polyline) { entity.polyline.material = b.polylineMaterial; entity.polyline.width = b.polylineWidth }
  if (entity.point) { entity.point.color = b.pointColor; entity.point.pixelSize = b.pointPixelSize }
  if (entity.billboard) entity.billboard.color = b.billboardColor
  if (entity.model) { (entity.model as any).silhouetteColor = b.modelSilhouetteColor; (entity.model as any).silhouetteSize = b.modelSilhouetteSize }
  if (entity.label) entity.label.fillColor = b.labelFillColor
  if (entity.box) entity.box.material = b.boxMaterial
  if (entity.cylinder) entity.cylinder.material = b.cylinderMaterial
  if (entity.ellipse) entity.ellipse.material = b.ellipseMaterial
  if (entity.rectangle) entity.rectangle.material = b.rectangleMaterial
  if (entity.wall) entity.wall.material = b.wallMaterial
  if (entity.corridor) entity.corridor.material = b.corridorMaterial
  _highlightBackups.delete(entity)
}

function applyHighlight(entity: Cesium.Entity, color: Cesium.Color): void {
  const mat = new Cesium.ColorMaterialProperty(color)
  const colorProp = new Cesium.ConstantProperty(color)
  if (entity.polygon) {
    entity.polygon.material = mat
  } else if (entity.polyline) {
    entity.polyline.material = mat
    entity.polyline.width = new Cesium.ConstantProperty(3)
  } else if (entity.point) {
    entity.point.color = colorProp
    entity.point.pixelSize = new Cesium.ConstantProperty(16)
  } else if (entity.billboard) {
    entity.billboard.color = colorProp
  } else if (entity.model) {
    ;(entity.model as any).silhouetteColor = colorProp
    ;(entity.model as any).silhouetteSize = new Cesium.ConstantProperty(2)
  } else if (entity.label) {
    entity.label.fillColor = colorProp
  } else if (entity.box) {
    entity.box.material = mat
  } else if (entity.cylinder) {
    entity.cylinder.material = mat
  } else if (entity.ellipse) {
    entity.ellipse.material = mat
  } else if (entity.rectangle) {
    entity.rectangle.material = mat
  } else if (entity.wall) {
    entity.wall.material = mat
  } else if (entity.corridor) {
    entity.corridor.material = mat
  }
}

/**
 * 测量距离或面积
 */
export function measure(
  viewer: Cesium.Viewer,
  params: MeasureParams,
): MeasureResult {
  const { mode, positions, showOnMap = true, id } = params

  if (positions.length < 2)
    throw new Error('At least 2 positions required')
  if (mode === 'area' && positions.length < 3)
    throw new Error('At least 3 positions required for area measurement')

  const cartoPositions = positions.map(
    ([lon, lat, alt]) => Cesium.Cartographic.fromDegrees(lon, lat, alt ?? 0),
  )

  if (mode === 'distance') {
    const segments: number[] = []
    const segmentCenters: Cesium.Cartographic[] = []
    const geodesic = new Cesium.EllipsoidGeodesic()
    for (let i = 0; i < cartoPositions.length - 1; i++) {
      geodesic.setEndPoints(cartoPositions[i]!, cartoPositions[i + 1]!)
      segments.push(geodesic.surfaceDistance)
      segmentCenters.push(geodesic.interpolateUsingFraction(0.5))
    }
    const totalMeters = segments.reduce((a, b) => a + b, 0)
    const distanceLabel = (meters: number) => meters >= 1000
      ? `${(meters / 1000).toFixed(2)} km`
      : `${meters.toFixed(1)} m`

    if (showOnMap) {
      const cartesians = positions.map(
        ([lon, lat, alt]) => Cesium.Cartesian3.fromDegrees(lon, lat, alt ?? 0),
      )
      const measureId = id ?? `measure_${Date.now()}`
      // Remove annotations from an earlier measurement that reused the same ID.
      for (const entity of [...viewer.entities.values]) {
        if (entity.id?.startsWith(`${measureId}_point_`) || entity.id?.startsWith(`${measureId}_segment_`)) {
          viewer.entities.removeById(entity.id)
        }
      }
      viewer.entities.removeById(measureId)
      viewer.entities.removeById(`${measureId}_label`)
      viewer.entities.add({
        id: measureId,
        polyline: {
          positions: cartesians,
          width: 3,
          material: new Cesium.PolylineDashMaterialProperty({
            color: Cesium.Color.YELLOW,
            dashLength: 16,
          }),
          clampToGround: true,
        },
      })
      // The route total belongs to its final endpoint; intermediate segments have their own labels.
      const end = positions[positions.length - 1]!
      viewer.entities.add({
        id: `${measureId}_label`,
        position: Cesium.Cartesian3.fromDegrees(end[0], end[1], end[2] ?? 0),
        label: {
          text: `总长 ${distanceLabel(totalMeters)}`,
          font: '14px sans-serif',
          fillColor: Cesium.Color.YELLOW,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -46),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
      for (let i = 0; i < positions.length; i++) {
        const last = i === positions.length - 1
        viewer.entities.add({
          id: `${measureId}_point_${i}`,
          position: cartesians[i],
          point: {
            pixelSize: 9,
            color: Cesium.Color.YELLOW,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: i === 0 ? '起点' : last ? '终点' : `${i + 1}`,
            font: '12px sans-serif',
            fillColor: Cesium.Color.YELLOW,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cesium.Cartesian2(0, -15),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        })
      }
      if (segments.length > 1) {
        segmentCenters.forEach((mid, i) => viewer.entities.add({
          id: `${measureId}_segment_${i}`,
          position: Cesium.Cartesian3.fromRadians(mid.longitude, mid.latitude, mid.height),
          label: {
            text: distanceLabel(segments[i]!),
            font: '12px sans-serif',
            fillColor: Cesium.Color.YELLOW,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cesium.Cartesian2(0, -16),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        }))
      }
    }

    return {
      mode: 'distance',
      value: totalMeters >= 1000 ? +(totalMeters / 1000).toFixed(3) : +totalMeters.toFixed(1),
      unit: totalMeters >= 1000 ? 'km' : 'm',
      segments: segments.map(s => +s.toFixed(1)),
      ...(id ? { id } : {}),
    }
  }

  // area mode
  const cartesians = positions.map(
    ([lon, lat, alt]) => Cesium.Cartesian3.fromDegrees(lon, lat, alt ?? 0),
  )
  const areaSqM = computeSphericalArea(cartoPositions)

  if (showOnMap) {
    const measureId = id ?? `measure_${Date.now()}`
    viewer.entities.removeById(measureId)
    viewer.entities.removeById(`${measureId}_label`)
    viewer.entities.add({
      id: measureId,
      polygon: {
        hierarchy: new Cesium.PolygonHierarchy(cartesians),
        material: Cesium.Color.YELLOW.withAlpha(0.3),
        outline: true,
        outlineColor: Cesium.Color.YELLOW,
        outlineWidth: 2,
      },
    })
    // 标注在质心
    const center = Cesium.BoundingSphere.fromPoints(cartesians).center
    const centerCarto = Cesium.Cartographic.fromCartesian(center)
    viewer.entities.add({
      id: `${measureId}_label`,
      position: Cesium.Cartesian3.fromRadians(
        centerCarto.longitude, centerCarto.latitude, centerCarto.height + 50,
      ),
      label: {
        text: areaSqM >= 1e6
          ? `${(areaSqM / 1e6).toFixed(3)} km²`
          : `${areaSqM.toFixed(1)} m²`,
        font: '14px sans-serif',
        fillColor: Cesium.Color.YELLOW,
        outlineColor: Cesium.Color.BLACK,
        outlineWidth: 2,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    })
  }

  return {
    mode: 'area',
    value: areaSqM >= 1e6 ? +(areaSqM / 1e6).toFixed(3) : +areaSqM.toFixed(1),
    unit: areaSqM >= 1e6 ? 'km²' : 'm²',
    ...(id ? { id } : {}),
  }
}

/** Compute spherical polygon area using spherical excess (Girard's theorem) */
function computeSphericalArea(cartoPositions: Cesium.Cartographic[]): number {
  const R = 6371008.8 // mean earth radius in meters
  const n = cartoPositions.length
  if (n < 3) return 0

  // Use the shoelface formula on the sphere
  let sum = 0
  for (let i = 0; i < n; i++) {
    const a = cartoPositions[i]!
    const b = cartoPositions[(i + 1) % n]!
    sum += (b.longitude - a.longitude) * (2 + Math.sin(a.latitude) + Math.sin(b.latitude))
  }
  return Math.abs(sum * R * R / 2)
}
