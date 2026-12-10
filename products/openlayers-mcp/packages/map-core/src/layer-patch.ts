import {
  layerMetadataPatchSchema, type LayerMetadataPatch, type MapSessionSnapshot,
} from '@openlayers-mcp/contracts'

export class LayerPatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LayerPatchError'
  }
}

type Layers = MapSessionSnapshot['layers']

/** Validate (never coerce or drop) the whole patch before it can touch a session. */
export function parseLayerMetadataPatch(value: unknown): LayerMetadataPatch {
  const parsed = layerMetadataPatchSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const path = issue && issue.path.length > 0 ? issue.path.join('.') + ': ' : ''
    throw new LayerPatchError('Invalid layer patch: ' + path + (issue?.message ?? 'invalid fields'))
  }
  return parsed.data
}

/** Apply one validated patch to a layer document. The returned array shares every
 * untouched layer object, so a caller can persist it without rewriting other layers. */
export function applyLayerMetadataPatch(layers: Layers, patch: LayerMetadataPatch): Layers {
  const current = layers.findIndex(layer => layer.id === patch.layerId)
  if (current < 0) throw new LayerPatchError('Layer not found: ' + patch.layerId)
  if (patch.index !== undefined && patch.index >= layers.length)
    throw new LayerPatchError('Layer index exceeds layer count')
  const source = layers[current]!
  const style = { ...source.style }
  if (patch.fieldStyle === null) delete style.fieldStyle
  else if (patch.fieldStyle !== undefined) style.fieldStyle = structuredClone(patch.fieldStyle)
  const target: Layers[number] = {
    ...source,
    ...(patch.visible === undefined ? {} : { visible: patch.visible }),
    ...(patch.name === undefined ? {} : { name: patch.name }),
    style,
  }
  if (patch.opacity !== undefined) {
    // A full snapshot omits the default opacity; a patch to 1 restores that form.
    if (patch.opacity === 1) delete target.opacity
    else target.opacity = patch.opacity
  }
  const next = layers.slice()
  next[current] = target
  if (patch.index !== undefined && patch.index !== current) {
    next.splice(current, 1)
    next.splice(patch.index, 0, target)
  }
  return next
}
