import Feature from 'ol/Feature.js'
import GeoJSON from 'ol/format/GeoJSON.js'
import type Geometry from 'ol/geom/Geometry.js'
import { MCP_LAYER_EXPORT_BYTES } from '@openlayers-mcp/contracts'
import { assertEditableTopology, parseFeatureCollection, randomUuidV4, type GeoJsonFeatureCollection } from '@openlayers-mcp/core'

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

export function geometryOf(feature: Feature<Geometry>): Row['geometry'] {
  const geom = feature.getGeometry()
  const original = imports.get(feature)
  return original && geom === original.projected && geom?.getRevision() === original.revision
    ? structuredClone(original.wgs84) : geom ? format.writeGeometryObject(geom, projection) : null
}

// Identify an actual geometry revision, not style/selection changes. A newly
// created feature with the same business ID must never accept an old editor's save.
const versions = new WeakMap<Feature<Geometry>, {geom: Geometry | undefined; revision: number | undefined; token: string}>()
export function geometryVersion(feature: Feature<Geometry>): string {
  const geom = feature.getGeometry(), revision = geom?.getRevision()
  const known = versions.get(feature)
  if (known && known.geom === geom && known.revision === revision) return known.token
  const token = randomUuidV4()
  versions.set(feature,{geom,revision,token})
  return token
}

const EDIT_LIMIT = 1024 * 1024
export function readFeatureGeometry(feature: Feature<Geometry>) {
  const geometry = geometryOf(feature)
  if (new TextEncoder().encode(JSON.stringify(geometry)).byteLength > EDIT_LIMIT)
    throw new RangeError('Geometry exceeds the 1 MiB edit limit; download the layer from the Viewer')
  return {revision:geometryVersion(feature), geometry}
}

// All edits to a domain record invalidate the same optimistic revision.
// Attributes live outside OpenLayers properties so names such as "geometry"
// and "layerId" remain valid and may not mutate the renderer's own fields.
type PropertyEdit = {feature:Feature<Geometry>; expectedRevision:unknown; properties:unknown}
export function preparePropertyReplacements(edits:readonly PropertyEdit[]) {
  const seen=new Set<Feature<Geometry>>()
  const plans=edits.map(({feature,expectedRevision,properties})=>{
    if(seen.has(feature))throw new TypeError('Duplicate feature in property edits')
    seen.add(feature)
    if(geometryVersion(feature)!==expectedRevision)throw new Error('Feature changed; read it again before saving')
    if(properties===undefined)throw new TypeError('Expected a properties object or null')
    const row=parseFeatureCollection({type:'FeatureCollection',features:[{type:'Feature',geometry:null,properties}]},
      {maxFeatures:1,maxSerializedBytes:EDIT_LIMIT}).features[0]!
    const geom=feature.getGeometry(), previous=imports.get(feature), oldVersion=versions.get(feature)!
    const revision=geom?.getRevision()
    const wgs84=previous && previous.projected===geom && previous.revision===revision ? previous.wgs84 : geometryOf(feature)
    return {feature,expectedRevision,previous,oldVersion,record:{properties:structuredClone(row.properties),wgs84,projected:geom,revision},
      version:{geom,revision,token:randomUuidV4()}}
  })
  return () => {
    // Recheck before publication; no validation, cloning or notifications
    // between swaps. Even a synchronous OL listener sees the whole batch.
    for(const p of plans)if(geometryVersion(p.feature)!==p.expectedRevision)throw new Error('Feature changed; read it again before saving')
    for(const p of plans){imports.set(p.feature,p.record);versions.set(p.feature,p.version)}
    try {for(const p of plans)p.feature.changed()}
    catch(error){
      for(const p of plans){
        if(p.previous)imports.set(p.feature,p.previous);else imports.delete(p.feature)
        versions.set(p.feature,p.oldVersion)
      }
      throw error
    }
    return plans.map(p=>p.version.token)
  }
}
export function replaceFeatureProperties(feature: Feature<Geometry>, expectedRevision: unknown, properties: unknown) {
  return {revision:preparePropertyReplacements([{feature,expectedRevision,properties}])()[0]!}
}

// Flatten position dimensions only, never properties or other GeoJSON members.
function dimensions(geometry: Row['geometry']): number[] {
  const result: number[] = []
  function coordinates(value: unknown): void {
    if (!Array.isArray(value) || !value.length) return
    if (typeof value[0] === 'number') result.push(value.length)
    else value.forEach(coordinates)
  }
  function visit(g: Row['geometry']): void {
    if (g?.type === 'GeometryCollection') (g.geometries as Row['geometry'][]).forEach(visit)
    else if (g) coordinates(g.coordinates)
  }
  visit(geometry)
  return result
}
function dropsDimensions(previous: Row['geometry'], next: Row['geometry']): boolean {
  if (!previous || !next) return false // explicit null removes the entire geometry
  const from = dimensions(previous), to = dimensions(next)
  const max = from.reduce((n,d)=>Math.max(n,d),2)
  if (max <= 2 || (to.length > 0 && to.every(d => d >= max))) return false
  return from.length !== to.length || from.some((d,i) => (to[i] ?? 0) < d)
}

export function replaceFeatureGeometry(feature: Feature<Geometry>, expectedRevision: unknown, input: unknown, fixedType?: string, allowDimensionLoss = false) {
  if (geometryVersion(feature) !== expectedRevision) throw new Error('Geometry changed; read it again before saving')
  const row = parseFeatureCollection({type:'FeatureCollection',features:[{type:'Feature',geometry:input}]},
    {maxFeatures:1,maxSerializedBytes:EDIT_LIMIT+128}).features[0]!
  if (new TextEncoder().encode(JSON.stringify(row.geometry)).byteLength > EDIT_LIMIT)
    throw new RangeError('Geometry exceeds the 1 MiB edit limit')
  if (fixedType && row.geometry?.type !== fixedType) throw new TypeError('This layer requires ' + fixedType + ' geometry')
  if (!allowDimensionLoss && dropsDimensions(geometryOf(feature),row.geometry))
    throw new Error('Dropping Z/M requires allowDimensionLoss=true; retain all original ordinates or explicitly allow removal')
  // Prepare and validate everything before touching the live source/spatial index.
  assertEditableTopology(row.geometry)
  const wgs84 = structuredClone(row.geometry)
  const projected = wgs84 === null ? undefined : (format.readGeometry(wgs84, projection) ?? undefined)
  if (wgs84 !== null && !projected) throw new TypeError('Unsupported GeoJSON geometry')
  const properties = propertiesOf(feature)
  feature.setGeometry(projected)
  imports.set(feature,{properties,wgs84,projected,revision:projected?.getRevision()})
  versions.delete(feature)
  return {revision:geometryVersion(feature)}
}

export function readLayerFeatures(data: GeoJsonFeatureCollection, layerId: string): Feature<Geometry>[] {
  // OL's source indexes IDs by their string value and silently drops duplicates.
  const reserved = new Set<string>()
  for (const {id} of data.features) {
    if (id === undefined) continue
    if (Object.hasOwn(Object.prototype,String(id))) throw new TypeError('Feature ID reserved by the renderer: '+id)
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

export const MCP_EXPORT_BYTES = MCP_LAYER_EXPORT_BYTES
export function writeLayerFeatures(features: Feature<Geometry>[], maxBytes?: number): GeoJsonFeatureCollection {
  const rows: GeoJsonFeatureCollection['features'] = []
  const out: GeoJsonFeatureCollection = {type:'FeatureCollection', features:rows}
  const bytes = new TextEncoder()
  let size = JSON.stringify(out).length
  if (maxBytes !== undefined && size > maxBytes) throw new RangeError('Layer exceeds MCP export limit; download the full GeoJSON from the Viewer')
  for (const feature of features) {
    const id = feature.getId()
    const row = {
      type:'Feature' as const,
      ...(id === undefined ? {} : {id}),
      properties:structuredClone(propertiesOf(feature)),
      geometry:geometryOf(feature),
    }
    if (maxBytes !== undefined) {
      size += bytes.encode(JSON.stringify(row)).length + (rows.length ? 1 : 0)
      if (size > maxBytes) throw new RangeError('Layer exceeds MCP export limit; download the full GeoJSON from the Viewer')
    }
    rows.push(row)
  }
  return out
}
