import Feature from 'ol/Feature.js'
import GeoJSON from 'ol/format/GeoJSON.js'
import type Geometry from 'ol/geom/Geometry.js'
import type { GeoJsonFeatureCollection } from '@openlayers-mcp/core'

const projection = { dataProjection: 'EPSG:4326', featureProjection: 'EPSG:3857' }
const format = new GeoJSON()
// Domain attributes are not OL properties: a legitimate "geometry" or "layerId"
// attribute must never replace the render geometry or be overwritten by internal IDs.
type Row = GeoJsonFeatureCollection['features'][number]
const imports = new WeakMap<Feature<Geometry>, {
  properties: Row['properties']; wgs84: Row['geometry']; projected: Geometry | undefined; revision: number | undefined
}>()
export function propertiesOf(feature: Feature<Geometry>): Record<string, unknown> | null {
  const imported = imports.get(feature)
  if (imported) return imported.properties ?? null
  const attrs = { ...feature.getProperties() }
  delete attrs[feature.getGeometryName()]
  return Object.keys(attrs).length ? attrs : null
}

export function readLayerFeatures(data: GeoJsonFeatureCollection, layerId: string): Feature<Geometry>[] {
  // OL's source indexes IDs by their string value and silently drops duplicates.
  const reserved = new Set<string>()
  for (const {id} of data.features) {
    if (id === undefined) continue
    if (reserved.has(String(id))) throw new TypeError('Duplicate GeoJSON feature ID: ' + id)
    reserved.add(String(id))
  }
  let fallback = 1
  return data.features.map((row, index) => {
    let id = row.id
    if (id === undefined) {
      id = layerId + ':feature:' + (index + 1)
      while (reserved.has(id)) id = layerId + ':feature:' + fallback++
      reserved.add(id)
    }
    const f = new Feature<Geometry>()
    if (row.geometry !== null) f.setGeometry(format.readGeometry(row.geometry, projection))
    f.setId(id)
    const projected = f.getGeometry()
    // Original WGS84 is the domain record; avoid rounding, clamping and loss
    // of Z/M on untouched data. A real edit/replacement invalidates this copy.
    imports.set(f, { properties: structuredClone(row.properties), wgs84: structuredClone(row.geometry),
      projected, revision: projected?.getRevision() })
    return f
  })
}

export const MCP_EXPORT_BYTES = 1024 * 1024
export function writeLayerFeatures(features: Feature<Geometry>[], maxBytes?: number): GeoJsonFeatureCollection {
  const rows: GeoJsonFeatureCollection['features'] = []
  const out: GeoJsonFeatureCollection = {type:'FeatureCollection', features:rows}
  const bytes = new TextEncoder()
  let size = JSON.stringify(out).length
  if (maxBytes !== undefined && size > maxBytes) throw new RangeError('Layer exceeds MCP export limit; download the full GeoJSON from the Viewer')
  for (const feature of features) {
    const geometry = feature.getGeometry()
    const id = feature.getId()
    const imported = imports.get(feature)
    const row = {
      type:'Feature' as const,
      ...(id === undefined ? {} : {id}),
      properties:structuredClone(propertiesOf(feature)),
      geometry:imported && geometry === imported.projected && geometry?.getRevision() === imported.revision
        ? structuredClone(imported.wgs84)
        : geometry ? format.writeGeometryObject(geometry, projection) : null,
    }
    if (maxBytes !== undefined) {
      size += bytes.encode(JSON.stringify(row)).length + (rows.length ? 1 : 0)
      if (size > maxBytes) throw new RangeError('Layer exceeds MCP export limit; download the full GeoJSON from the Viewer')
    }
    rows.push(row)
  }
  return out
}
