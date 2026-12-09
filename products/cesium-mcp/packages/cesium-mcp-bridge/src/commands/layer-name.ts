import * as Cesium from 'cesium'

/** Discover a human-readable name without turning opaque GeoJSON feature IDs into labels. */
export function geoJsonFeatureName(entity: Cesium.Entity, preferredField?: string): string | undefined {
  const properties = entity.properties
  const fields = properties?.propertyNames ?? []
  const at = (field: string): string | undefined => {
    try {
      const value = properties?.[field]?.getValue(Cesium.JulianDate.now())
      if (typeof value !== 'string' && typeof value !== 'number') return undefined
      const text = String(value).trim()
      if (!text || text.length > 150) return undefined
      // Only explicit labelField may deliberately display an opaque ID.
      if (!preferredField && /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f-]{12,})$/i.test(text)) return undefined
      return text
    } catch {
      return undefined
    }
  }
  if (preferredField) return at(preferredField)

  const canonical = [
    '项目名称', '工程名称', '楼盘名称', '名称',
    'name', 'name_zh', 'name_cn', 'project_name', 'display_name', 'title', 'label',
  ]
  const normalizedField = (field: string) => field.toLowerCase().replace(/[\s_-]/g, '')
  const byPriority = canonical.flatMap(wanted => fields.filter(field => normalizedField(field) === normalizedField(wanted)))
  const bySuffix = fields.filter(field => /(?:名称|name)$/i.test(field) && !byPriority.includes(field))
  for (const field of [...byPriority, ...bySuffix]) {
    const name = at(field)
    if (name) return name
  }
  // GeoJSON often supplies an opaque UUID as both id and name; do not use
  // that as a visible caption when no descriptive property exists.
  const name = entity.name?.trim()
  return name && name !== entity.id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{12,}$/i.test(name)
    ? name : undefined
}
