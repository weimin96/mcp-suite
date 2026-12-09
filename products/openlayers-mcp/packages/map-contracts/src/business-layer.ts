import { z } from 'zod'
import { featureWorkflowSchemas } from './feature-workflow.js'
import { wfsBusinessSourceSchema } from './remote-vector.js'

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

const live = featureWorkflowSchemas.query_features.shape
export const businessLayerToolSchemas = {
  list_business_sources: z.strictObject({}),
  add_business_layer: z.strictObject({sourceId:businessSourceIdSchema, id:id.optional(), name:name.optional()}),
  // Viewport rows are ephemeral. Do not accept paging, arbitrary endpoints or WFS parameters.
  query_viewport_features: z.strictObject({layerId:live.layerId, bbox:live.bbox, fields:live.fields, filter:live.filter, limit:live.limit}),
  move_layer: z.strictObject({id,index:z.number().int().min(0).max(255)}),
  set_layer_opacity: z.strictObject({id,opacity:z.number().min(0).max(1)}),
  set_layer_field_style: z.strictObject({id,fieldStyle:fieldStyleSchema.nullable()}),
}
export const businessLayerToolWrites = {
  list_business_sources:false,add_business_layer:true,query_viewport_features:false,move_layer:true,set_layer_opacity:true,set_layer_field_style:true,
} satisfies Record<keyof typeof businessLayerToolSchemas,boolean>
export const businessLayerDescriptions = {
  list_business_sources:'List approved catalog entries in the connected Viewer. Returns IDs, display names and kinds, never endpoint URLs or credentials.',
  add_business_layer:'Attach an approved XYZ, tiled WMS, WMTS or WFS source by catalog sourceId only. Rasters are display-only. WFS features are read-only and loaded by the Viewer for its current viewport only.',
  query_viewport_features:'Find currently loaded features of one approved WFS layer in the connected Viewer. Optional exact WGS84 bbox, literal attribute filter and fields; fields:[] for IDs only. Returns at most limit (default 50, max 200); counts and truncation refer to the loaded viewport, never the complete dataset. No network request, edit revision or durable pagination.',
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
export const businessCatalogSchema = z.array(z.discriminatedUnion('kind',[xyz,wms,wmts,wfsBusinessSourceSchema])).max(128)
  .refine(rows=>new Set(rows.map(r=>r.id)).size===rows.length,{message:'Duplicate catalog source ID'})
  .refine(rows=>rows.every(r=>r.kind!=='wms' || !r.styles || r.styles.split(',').length===r.layers.split(',').length),
    {message:'WMS STYLES must match the number of LAYERS'})
export type BusinessSourceDefinition = z.infer<typeof businessCatalogSchema>[number]
