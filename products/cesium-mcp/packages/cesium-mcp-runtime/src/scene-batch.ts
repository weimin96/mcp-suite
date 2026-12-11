import { z } from 'zod'

import type { MapSessionState, SessionLayerState } from './map-session.js'

const layerId = z.string().min(1).max(256)
const alias = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/)
const directSelector = z.union([
  z.strictObject({ id: layerId }),
  z.strictObject({ name: z.string().min(1).max(512) }),
])
const selector = z.union([directSelector, z.strictObject({ alias })])

export const sceneBatchInputFields = {
  expectedRevision: z.number().int().nonnegative()
    .describe('Required current scene revision from getMapContext'),
  aliases: z.array(z.strictObject({ alias, layer: directSelector })).max(32).optional()
    .describe('Optional request-local aliases for layer IDs or exact unique names'),
  operations: z.array(z.discriminatedUnion('op', [
    z.strictObject({
      op: z.literal('setView'),
      longitude: z.number().min(-180).max(180),
      latitude: z.number().min(-90).max(90),
      height: z.number().min(0).max(50_000_000).default(50_000),
      heading: z.number().min(0).max(360).default(0),
      pitch: z.number().min(-90).max(90).default(-45),
      roll: z.number().min(-180).max(180).default(0),
      sceneMode: z.enum(['2D', '3D']).optional(),
    }),
    z.strictObject({ op: z.literal('setLayerVisibility'), layer: selector, visible: z.boolean() }),
    z.strictObject({ op: z.literal('reorderLayers'), layers: z.array(selector).min(2).max(32) }),
  ])).min(1).max(32),
}

type SceneBatchInput = z.output<z.ZodObject<typeof sceneBatchInputFields>>
type DirectSelector = z.infer<typeof directSelector>
type LayerSelector = z.infer<typeof selector>
type OperationResult =
  | { op: 'setView' }
  | { op: 'setLayerVisibility'; layerId: string }
  | { op: 'reorderLayers'; layerCount: number }

export class SceneBatchInputError extends Error {
  constructor(message: string, readonly path: string) {
    super(message)
  }
}

/** Apply only replayable scene metadata to a detached draft. */
export function applySceneBatch(
  draft: MapSessionState,
  input: SceneBatchInput,
  hasAsset: (assetId: string) => boolean,
): OperationResult[] {
  const aliases = new Map<string, SessionLayerState>()

  function resolveDirect(target: DirectSelector, path: string): SessionLayerState {
    const candidates = draft.layers.filter(layer => 'id' in target
      ? layer.id === target.id
      : layer.name === target.name)
    if (!candidates.length) throw new SceneBatchInputError('Layer not found in current scene', path)
    if (candidates.length > 1) throw new SceneBatchInputError('Layer selector is ambiguous; use its ID', path)
    return candidates[0]!
  }

  function resolve(target: LayerSelector, path: string): SessionLayerState {
    if (!('alias' in target)) return resolveDirect(target, path)
    const layer = aliases.get(target.alias)
    if (!layer) throw new SceneBatchInputError('Unknown layer alias', path)
    return layer
  }

  input.aliases?.forEach(({ alias: key, layer }, index) => {
    const path = `aliases.${index}`
    if (aliases.has(key)) throw new SceneBatchInputError('Duplicate layer alias', path)
    aliases.set(key, resolveDirect(layer, `${path}.layer`))
  })

  return input.operations.map((operation, index) => {
    const path = `operations.${index}`
    switch (operation.op) {
      case 'setView': {
        const { longitude, latitude, height, heading, pitch, roll, sceneMode } = operation
        draft.lastView = {
          longitude, latitude, height, heading, pitch, roll,
          sceneMode: sceneMode ?? draft.lastView?.sceneMode ?? '3D',
        }
        return { op: operation.op }
      }
      case 'setLayerVisibility': {
        const layer = resolve(operation.layer, `${path}.layer`)
        const replayable = layer.dataRefId
          ? hasAsset(layer.dataRefId)
          : draft.entities?.some(entity => entity.layerId === layer.id)
        if (!replayable) throw new SceneBatchInputError('Layer has no replayable asset or entity', `${path}.layer`)
        layer.visible = operation.visible
        return { op: operation.op, layerId: layer.id }
      }
      case 'reorderLayers': {
        const selected = new Set<SessionLayerState>()
        const ordered = operation.layers.map((target, targetIndex) => {
          const targetPath = `${path}.layers.${targetIndex}`
          const layer = resolve(target, targetPath)
          if (!layer.dataRefId || !hasAsset(layer.dataRefId)) {
            throw new SceneBatchInputError('Ordering requires an available layer asset', targetPath)
          }
          if (selected.has(layer)) throw new SceneBatchInputError('Duplicate layer in ordering', targetPath)
          selected.add(layer)
          return layer
        })
        let replacement = 0
        draft.layers = draft.layers.map(layer => selected.has(layer) ? ordered[replacement++]! : layer)
        return { op: operation.op, layerCount: ordered.length }
      }
    }
  })
}
