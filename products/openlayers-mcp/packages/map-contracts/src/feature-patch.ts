import { z } from 'zod'

const layerId = z.string().min(1).max(128)
// The same typed feature identity and edit revision the feature tools already use.
const featureId = z.union([z.string().max(1024), z.number().finite()])
const expectedRevision = z.string().uuid()
// An absent key would silently clear every attribute; the tool requires an
// explicit object or null, so the patch does too.
const properties = z.unknown().refine(value => value !== undefined,
  { message: 'properties must be a JSON object or null' })
const geometry = z.union([z.object({ type: z.string() }).passthrough(), z.null()])
export const insertFeatureSchema = z.strictObject({
  type: z.literal('Feature'), id: featureId, geometry, properties: z.unknown().optional(),
})
const address = { layerId, featureId, expectedRevision }

/** One content edit of features inside one existing layer. Every field is
 * whitelisted: a patch can never replace a layer document, change identity,
 * order, style or visibility, or carry an unknown key. Feature data itself is
 * validated by `@openlayers-mcp/core` before it can touch a session.
 * A patch is one revision and therefore one undo step. */
export const featurePatchSchema = z.discriminatedUnion('op', [
  // Replace the whole properties object of one feature (update_feature_properties).
  z.strictObject({ op: z.literal('properties'), ...address, properties }),
  // Apply one literal set/unset attribute edit to 1–100 explicit targets
  // (apply_batch_attributes). The Runtime derives the new attributes with the
  // same pure function the Viewer used, so the delta stays small.
  z.strictObject({
    op: z.literal('attributes'),
    layerId,
    targets: z.array(z.strictObject({ featureId, expectedRevision })).min(1).max(100),
    set: z.unknown().optional(),
    unset: z.array(z.string().max(1024)).min(1).max(64).optional(),
  }),
  // Replace the WGS84 geometry of one feature (replace_feature_geometry).
  z.strictObject({ op: z.literal('geometry'), ...address, geometry }),
  // Add one feature that already carries its final ID (insert_feature).
  z.strictObject({
    op: z.literal('insert'),
    layerId,
    feature: insertFeatureSchema,
  }),
  // Remove one feature (delete_feature).
  z.strictObject({ op: z.literal('delete'), ...address }),
])
export type FeaturePatch = z.infer<typeof featurePatchSchema>
