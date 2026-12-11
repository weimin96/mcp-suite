import type { Entity } from 'cesium'

interface Geometry {
  type: string
  coordinates?: unknown[]
  geometries?: Geometry[]
}

interface Feature {
  type: 'Feature'
  id?: string | number
  geometry: Geometry | null
  properties: Record<string, unknown> | null
}

export interface GeoJsonAttributes {
  readonly features: readonly Feature[]
  readonly entitiesByFeature: readonly Entity[][]
  readonly indexByEntity: WeakMap<Entity, number>
  readonly originalAssetId?: string
}

function entityCount(geometry: Geometry | null): number {
  switch (geometry?.type) {
    case 'MultiPoint':
    case 'MultiLineString':
      return geometry.coordinates!.length
    case 'GeometryCollection':
      return geometry.geometries!.reduce((total, child) => total + entityCount(child), 0)
    case 'Polygon': {
      const [outer] = geometry.coordinates! as unknown[][]
      return outer?.length ? 1 : 0
    }
    case 'MultiPolygon':
      return (geometry.coordinates! as unknown[][][]).filter(polygon => polygon[0]?.length).length
    default:
      // Cesium also creates an empty entity for an explicit null geometry.
      return 1
  }
}

/** Pair Cesium's ordered input expansion with source ordinals before any style entities are added. */
export function indexGeoJsonAttributes(
  source: Record<string, unknown>,
  entities: readonly Entity[],
  outlines: ReadonlyMap<Entity, readonly Entity[]>,
  originalAssetId?: string,
): GeoJsonAttributes | undefined {
  const features = (source.type === 'FeatureCollection' ? source.features
    : source.type === 'Feature' ? [source] : undefined) as Feature[] | undefined
  if (!features) return undefined

  // IDs assigned by Cesium can be randomly generated or suffixed. A multipart geometry
  // can create multiple entities. Use the datasource's entity objects as lookup keys.
  const indexByEntity = new WeakMap<Entity, number>()
  let offset = 0
  const entitiesByFeature = features.map((feature, index) => {
    const end = offset + entityCount(feature.geometry)
    const members = entities.slice(offset, end)
    offset = end
    for (const member of members) {
      indexByEntity.set(member, index)
      for (const outline of outlines.get(member) ?? []) indexByEntity.set(outline, index)
    }
    return members
  })
  // Refuse to guess when the engine's expansion differs from the pinned Cesium version.
  if (offset !== entities.length) return undefined
  return { features, entitiesByFeature, indexByEntity, originalAssetId }
}
