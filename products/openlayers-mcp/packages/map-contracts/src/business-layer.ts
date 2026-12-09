import { z } from 'zod'

export const businessSourceIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
const id = z.string().min(1).max(128).refine(v => Boolean(v.trim()))
const name = z.string().trim().min(1).max(200)
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const value = z.union([z.string().max(512), z.number().finite(), z.boolean()])
export const fieldStyleSchema = z.strictObject({
  field: z.string().min(1).max(128),
  categories: z.array(z.strictObject({value, color})).min(1).max(64),
  fallback: color,
}).refine(s => new Set(s.categories.map(c => c.value)).size === s.categories.length,
  {message:'Duplicate category value'})
export type FieldStyle = z.infer<typeof fieldStyleSchema>

export const businessLayerToolSchemas = {
  list_business_sources: z.strictObject({}),
  add_business_layer: z.strictObject({sourceId:businessSourceIdSchema, id:id.optional(), name:name.optional()}),
  move_layer: z.strictObject({id,index:z.number().int().min(0).max(255)}),
  set_layer_opacity: z.strictObject({id,opacity:z.number().min(0).max(1)}),
  set_layer_field_style: z.strictObject({id,fieldStyle:fieldStyleSchema.nullable()}),
}
export const businessLayerToolWrites = {
  list_business_sources:false,add_business_layer:true,move_layer:true,set_layer_opacity:true,set_layer_field_style:true,
} satisfies Record<keyof typeof businessLayerToolSchemas,boolean>
export const businessLayerDescriptions = {
  list_business_sources:'List approved raster sources in the connected Viewer catalog. Returns IDs, display names and kinds, never endpoint URLs or credentials.',
  add_business_layer:'Attach an approved XYZ, tiled WMS or WMTS source by catalog sourceId. Rasters are display-only; no features can be selected, edited, or exported.',
  move_layer:'Move a managed layer to an absolute zero-based index; list_layers is ordered bottom to top. Base maps are not indexed.',
  set_layer_opacity:'Set display opacity (0 = transparent, 1 = opaque) without changing visibility or data.',
  set_layer_field_style:'Style a vector layer by exact typed attribute values. Missing or unmatched values use the fallback color. Specify null to restore the base style.',
} satisfies Record<keyof typeof businessLayerToolSchemas,string>

const endpoint = z.string().min(1).max(2048)
const common = {id:businessSourceIdSchema,name,url:endpoint}
const key = z.string().min(1).max(200).regex(/^[\p{L}\p{N}_.:/ -]+$/u)
const format = z.enum(['image/png','image/jpeg'])
const xyz = z.strictObject({...common,kind:z.literal('xyz'),maxZoom:z.number().int().min(0).max(28).optional()})
const wms = z.strictObject({...common,kind:z.literal('wms'),layers:z.string().min(1).max(512)
  .refine(v=>v.split(',').every(k=>key.safeParse(k).success)),version:z.enum(['1.1.1','1.3.0']),
  format:format.optional(),styles:z.string().max(512).refine(v=>v.split(',').every(k=>k==='' || key.safeParse(k).success)).optional()})
const wmts = z.strictObject({...common,kind:z.literal('wmts'),layer:key,style:key,matrixSet:key,
  matrixIds:z.array(key).min(1).max(29).refine(v=>new Set(v).size===v.length),format:format.optional()})

/** Endpoints are trusted, operator-provided browser configuration only; never command or session data. */
export const businessCatalogSchema = z.array(z.discriminatedUnion('kind',[xyz,wms,wmts])).max(128)
  .refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length,{message:'Duplicate catalog source ID'})
  .refine(rows=>rows.every(r=>r.kind!=='wms' || !r.styles || r.styles.split(',').length===r.layers.split(',').length),
    {message:'WMS STYLES must match the number of LAYERS'})
export type BusinessSourceDefinition = z.infer<typeof businessCatalogSchema>[number]
