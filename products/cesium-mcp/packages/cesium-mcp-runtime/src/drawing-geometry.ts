import { z } from 'zod'
import type { GeoJsonFeatureCollection } from './asset-store.js'

/** Viewer-authored geometry is strictly scoped to one point, path, or polygon.
 * It is not an arbitrary GeoJSON/file upload endpoint. */
const coordinate = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
])
const line = z.array(coordinate).min(2).max(2000)
const polygonRing = z.array(coordinate).min(4).max(2001)
const drawingSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{10,80}$/).optional(),
  color: z.string().regex(/^#[\da-fA-F]{6}$/).optional(),
  geometry: z.discriminatedUnion('type', [
    z.object({ type: z.literal('Point'), coordinates: coordinate }),
    z.object({ type: z.literal('LineString'), coordinates: line }),
    z.object({ type: z.literal('Polygon'), coordinates: z.tuple([polygonRing]) }),
  ]),
}).strict()

export interface ValidDrawing {
  requestId?: string
  name: string
  color: string
  geometry: z.infer<typeof drawingSchema>['geometry']
  geoJson: GeoJsonFeatureCollection
  style: { color: string; opacity: number; pointSize: number; strokeWidth: number; fillOpacity: number }
}

export class DrawingInputError extends Error {}

export function parseViewerDrawing(input: unknown): ValidDrawing {
  const parsed = drawingSchema.safeParse(input)
  if (!parsed.success) throw new DrawingInputError('Invalid point/line/polygon geometry, coordinates, name or color')
  const { geometry } = parsed.data
  if (geometry.type === 'LineString') {
    for (let i = 1; i < geometry.coordinates.length; i++) {
      const before = geometry.coordinates[i - 1]!
      const next = geometry.coordinates[i]!
      if (before[0] === next[0] && before[1] === next[1]) {
        throw new DrawingInputError('LineString contains consecutive duplicate vertices')
      }
    }
  }
  if (geometry.type === 'Polygon') {
    const ring = geometry.coordinates[0]
    const first = ring[0]!
    const last = ring[ring.length - 1]!
    if (first[0] !== last[0] || first[1] !== last[1]) {
      throw new DrawingInputError('Polygon ring must be closed')
    }
    const distinct = new Set(ring.slice(0, -1).map(p => `${p[0]},${p[1]}`))
    if (distinct.size < 3) throw new DrawingInputError('Polygon requires at least 3 different vertices')
    for (let i = 1; i < ring.length; i++) {
      if (ring[i]![0] === ring[i - 1]![0] && ring[i]![1] === ring[i - 1]![1]) {
        throw new DrawingInputError('Polygon contains consecutive duplicate vertices')
      }
    }
  }

  const defaults: Record<ValidDrawing['geometry']['type'], string> = {
    Point: '绘制点',
    LineString: '绘制折线',
    Polygon: '绘制多边形',
  }
  const name = parsed.data.name ?? defaults[geometry.type]
  const color = parsed.data.color ?? '#2563EB'
  return {
    ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
    name,
    color,
    geometry,
    geoJson: {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry, properties: { name, source: 'viewer-drawing' } }],
    },
    style: { color, opacity: 1, pointSize: 10, strokeWidth: 3, fillOpacity: 0.18 },
  }
}

/** Geometry updates do not mutate the layer name/style; those remain managed
 * by the existing layer commands. Geometry type must remain unchanged. */
const editDrawingSchema = z.object({
  expectedAssetId: z.string().min(1).max(256),
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{10,80}$/),
  geometry: drawingSchema.shape.geometry,
}).strict()

export function parseViewerDrawingEdit(input: unknown): z.infer<typeof editDrawingSchema> {
  const parsed = editDrawingSchema.safeParse(input)
  if (!parsed.success) throw new DrawingInputError('Invalid drawing update, expected asset ID or geometry')
  // Share exact geometry validation with drawing creation, including duplicate vertices.
  parseViewerDrawing({ geometry: parsed.data.geometry })
  return parsed.data
}
